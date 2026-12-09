/**
 * Court Waitlist service: join / leave / list, admin views and settings, the
 * hooks that run when a reservation leaves a slot, and the one-minute sweep.
 *
 * How a freed slot is filled:
 *   1. The code that cancels / removes / moves a reservation calls
 *      releaseBookingSlot (the change and the promotion share one transaction
 *      that holds the court lock) or, where the change has its own transaction,
 *      releaseSlotsAfterCommit right after it commits.
 *   2. runPromotion (waitlist/promotionEngine.ts) books it for the first
 *      eligible person in line, skipping anyone who now fails a rule.
 *   3. After commit, finishPromotion sends notifications and, for a prepaid
 *      court, charges the saved card; a failed charge releases the hold and
 *      runs the next person, again under the court lock.
 *   4. The sweep expires entries once the start time passes, finishes charges interrupted by
 *      a restart, and promotes any free slot a code path didn't report.
 */

import type { PoolClient } from 'pg';
import { query, transaction } from '../database/connection';
import { notificationService } from './notificationService';
import { setFeatureFlag } from './featureFlagService';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';
import { formatCentsAsUsd } from '../../shared/utils/money';
import {
  formatWaitlistDate,
  formatWaitlistTime,
  formatWaitlistSlot,
  hasWaitlistSlotStarted,
  isWaitlistLateCancelExempt,
  slotStartLocal,
  validateWaitlistSettingsInput,
  waitlistPromotedMessage,
  waitlistSkippedMessage,
  type WaitlistSettings,
} from '../../shared/utils/courtWaitlist';
import {
  runPromotion,
  emptyOutcome,
  STARTED_EXPIRED_REASON,
  type FreedSlot,
  type PaymentPlan,
  type PromotionOutcome,
  type PromotionPolicy,
  type WaitlistEntryRow,
} from './waitlist/promotionEngine';
import {
  BLOCKING_BOOKINGS_SQL,
  ENTRY_COLUMNS,
  createSqlPromotionStore,
  lockCourtTree,
  logWaitlistEvent,
} from './waitlist/sqlStore';
import { loadWaitlistSettings, productionPolicy } from './waitlist/policy';
import { stripeCharger, refundWaitlistCharge, type Charger } from './waitlist/charge';

// =====================================================
// Dependencies (swappable in tests)
// =====================================================

export interface WaitlistNotifier {
  promoted(entry: WaitlistEntryRow, bookingId: string, amountCents: number | null): Promise<void>;
  skipped(entry: WaitlistEntryRow, reason: string): Promise<void>;
  /** Entry ended without a booking (start time passed, admin removal, waitlist turned off). In-app + push only. */
  ended(entry: WaitlistEntryRow, title: string, message: string): Promise<void>;
}

interface WaitlistDeps {
  policy: PromotionPolicy;
  charger: Charger;
  notifier: WaitlistNotifier;
}

async function loadNotifyContext(entry: WaitlistEntryRow) {
  const r = await query(
    `SELECT u.email, u.full_name AS "fullName", f.name AS "facilityName", c.name AS "courtName"
     FROM users u, facilities f, courts c
     WHERE u.id = $1 AND f.id = $2 AND c.id = $3`,
    [entry.userId, entry.facilityId, entry.courtId]
  );
  return r.rows[0] as { email: string; fullName: string; facilityName: string; courtName: string } | undefined;
}

const productionNotifier: WaitlistNotifier = {
  async promoted(entry, bookingId, amountCents) {
    const ctx = await loadNotifyContext(entry);
    if (!ctx) return;
    const { title, message } = waitlistPromotedMessage(ctx.courtName, entry.bookingDate, entry.startTime, entry.endTime);
    await notificationService
      .notifyWaitlistPromoted(entry.userId, title, message, {
        bookingId,
        facilityId: entry.facilityId,
        bookingDate: entry.bookingDate,
        courtId: entry.courtId,
      })
      .catch((err) => console.error('[court-waitlist] promoted notification failed:', err));
    const { sendWaitlistPromotedEmail } = await import('./emailService');
    sendWaitlistPromotedEmail({
      email: ctx.email,
      fullName: ctx.fullName,
      facilityId: entry.facilityId,
      facilityName: ctx.facilityName,
      courtName: ctx.courtName,
      date: formatWaitlistDate(entry.bookingDate),
      startTime: formatWaitlistTime(entry.startTime),
      endTime: formatWaitlistTime(entry.endTime),
      amountLine: amountCents ? `Your saved card was charged ${formatCentsAsUsd(amountCents)}.` : '',
      userId: entry.userId,
      bookingId,
    }).catch((err) => console.error('[court-waitlist] promoted email failed:', err));
  },

  async skipped(entry, reason) {
    const ctx = await loadNotifyContext(entry);
    if (!ctx) return;
    const { title, message } = waitlistSkippedMessage(
      ctx.courtName,
      entry.bookingDate,
      entry.startTime,
      entry.endTime,
      reason
    );
    await notificationService
      .notifyWaitlistUpdate(entry.userId, title, message, entry.facilityId)
      .catch((err) => console.error('[court-waitlist] skipped notification failed:', err));
    const { sendWaitlistSkippedEmail } = await import('./emailService');
    sendWaitlistSkippedEmail({
      email: ctx.email,
      fullName: ctx.fullName,
      facilityId: entry.facilityId,
      facilityName: ctx.facilityName,
      courtName: ctx.courtName,
      date: formatWaitlistDate(entry.bookingDate),
      startTime: formatWaitlistTime(entry.startTime),
      endTime: formatWaitlistTime(entry.endTime),
      reason,
      userId: entry.userId,
    }).catch((err) => console.error('[court-waitlist] skipped email failed:', err));
  },

  async ended(entry, title, message) {
    await notificationService
      .notifyWaitlistUpdate(entry.userId, title, message, entry.facilityId)
      .catch((err) => console.error('[court-waitlist] update notification failed:', err));
  },
};

const defaultDeps: WaitlistDeps = {
  policy: productionPolicy,
  charger: stripeCharger,
  notifier: productionNotifier,
};
let deps: WaitlistDeps = defaultDeps;

/** Tests only: replace the rules, the card charger or the notifier. */
export function __setWaitlistDepsForTests(overrides: Partial<WaitlistDeps> | null): void {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
}

/** Background follow-ups (notifications, charges) still running; tests await them. */
const pendingWork = new Set<Promise<unknown>>();
function track(p: Promise<unknown>): void {
  const tracked = p.catch((err) => console.error('[court-waitlist] background step failed:', err));
  pendingWork.add(tracked);
  tracked.finally(() => pendingWork.delete(tracked));
}
export async function flushWaitlistWork(): Promise<void> {
  while (pendingWork.size > 0) {
    await Promise.all([...pendingWork]);
  }
}

// =====================================================
// Errors
// =====================================================

export class WaitlistError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'WaitlistError';
  }
}

// =====================================================
// Release hooks (called by every path that frees a slot)
// =====================================================

interface BookingSlotRow extends FreedSlot {
  bookingId: string;
}

async function loadBookingSlot(bookingId: string, client?: { query: (text: string, params?: any[]) => Promise<any> }): Promise<BookingSlotRow | null> {
  const r = await (client ?? { query }).query(
    `SELECT id AS "bookingId", facility_id AS "facilityId", court_id AS "courtId",
            TO_CHAR(booking_date, 'YYYY-MM-DD') AS "bookingDate",
            TO_CHAR(start_time, 'HH24:MI:SS') AS "startTime",
            TO_CHAR(end_time, 'HH24:MI:SS') AS "endTime"
     FROM bookings WHERE id = $1`,
    [bookingId]
  );
  return (r.rows[0] as BookingSlotRow) ?? null;
}

/**
 * Run promotion inside an open transaction. A failure here must never undo
 * the caller's cancellation, so it runs behind a savepoint; anything it
 * misses is picked up by the sweep within a minute.
 */
export async function promoteWithinTransaction(
  client: PoolClient,
  slot: FreedSlot,
  opts: { excludeBookingId?: string } = {}
): Promise<PromotionOutcome> {
  await client.query('SAVEPOINT court_waitlist_promotion');
  try {
    const outcome = await runPromotion(createSqlPromotionStore(client), deps.policy, slot, opts);
    await client.query('RELEASE SAVEPOINT court_waitlist_promotion');
    return outcome;
  } catch (err) {
    console.error('[court-waitlist] promotion failed; the sweep will retry:', err);
    await client.query('ROLLBACK TO SAVEPOINT court_waitlist_promotion');
    await client.query('RELEASE SAVEPOINT court_waitlist_promotion');
    return emptyOutcome(slot);
  }
}

/**
 * Change a reservation (cancel it, move it…) and hand its old slot to the
 * waitlist in the same transaction. The court tree is locked first, the same
 * lock a direct booking takes, so nobody can book the slot in between.
 */
export async function releaseBookingSlot<T>(
  bookingId: string,
  mutate: (client: PoolClient) => Promise<T>
): Promise<T> {
  const slot = await loadBookingSlot(bookingId);
  if (!slot) return transaction(mutate);
  let outcome: PromotionOutcome | null = null;
  const result = await transaction(async (client) => {
    await lockCourtTree(client, slot.courtId);
    const value = await mutate(client);
    outcome = await promoteWithinTransaction(client, slot, { excludeBookingId: bookingId });
    return value;
  });
  if (outcome) track(finishPromotion(outcome));
  return result;
}

/** Hand a freed slot to the waitlist in its own transaction (and finish it). */
export async function promoteFreedSlot(
  slot: FreedSlot,
  opts: { excludeBookingId?: string } = {}
): Promise<PromotionOutcome> {
  let outcome: PromotionOutcome = emptyOutcome(slot);
  await transaction(async (client) => {
    outcome = await promoteWithinTransaction(client, slot, opts);
  });
  await finishPromotion(outcome);
  return outcome;
}

/**
 * For code that frees slots inside its own transaction (series edits, account
 * deletion, expired split holds…): call after it commits. Never throws.
 */
export function releaseSlotsAfterCommit(slots: Array<FreedSlot & { bookingId?: string }>): void {
  for (const s of slots) {
    if (!s?.courtId || !s.facilityId || !s.bookingDate || !s.startTime || !s.endTime) continue;
    track(
      promoteFreedSlot(
        {
          facilityId: s.facilityId,
          courtId: s.courtId,
          bookingDate: String(s.bookingDate).slice(0, 10),
          startTime: s.startTime,
          endTime: s.endTime,
        },
        { excludeBookingId: s.bookingId }
      )
    );
  }
}

/** Same, by booking id (reads the booking's current court/time). */
export function releaseBookingsAfterCommit(bookingIds: string[]): void {
  for (const id of bookingIds) {
    track(
      loadBookingSlot(id).then((slot) => {
        if (slot) return promoteFreedSlot(slot, { excludeBookingId: id });
        return null;
      })
    );
  }
}

// =====================================================
// After commit: notifications and prepaid charges
// =====================================================

const STARTED_TITLE = 'Waitlist ended';

function startedMessage(entry: WaitlistEntryRow): string {
  return `The court you were waiting for on ${formatWaitlistSlot(entry.bookingDate, entry.startTime, entry.endTime)} didn't open up before it started, so your waitlist spot has ended.`;
}

async function finishPromotion(outcome: PromotionOutcome): Promise<void> {
  for (const s of outcome.skipped) {
    await deps.notifier.skipped(s.entry, s.reason).catch((err) => console.error(err));
  }
  for (const entry of outcome.expired) {
    await deps.notifier.ended(entry, STARTED_TITLE, startedMessage(entry)).catch((err) => console.error(err));
  }
  for (const p of outcome.promoted) {
    if (p.plan.kind === 'prepay') {
      await settlePrepaidHold(p.entry, p.bookingId, p.plan);
    } else {
      await deps.notifier.promoted(p.entry, p.bookingId, null).catch((err) => console.error(err));
    }
  }
}

type PrepayPlan = Extract<PaymentPlan, { kind: 'prepay' }>;

async function ensurePendingPayment(entry: WaitlistEntryRow, bookingId: string, plan: PrepayPlan) {
  const existing = await query(
    `SELECT id, status, amount_cents AS "amountCents", platform_fee_cents AS "platformFeeCents"
     FROM connect_payments WHERE booking_id = $1 AND status IN ('PENDING', 'PAID')
     ORDER BY created_at DESC LIMIT 1`,
    [bookingId]
  );
  if (existing.rows[0]) return existing.rows[0] as { id: string; status: string; amountCents: number; platformFeeCents: number };
  const ins = await query(
    `INSERT INTO connect_payments
       (club_id, member_id, payment_item_id, amount_cents, platform_fee_cents, status, booking_id)
     VALUES ($1, $2, NULL, $3, $4, 'PENDING', $5)
     RETURNING id, status, amount_cents AS "amountCents", platform_fee_cents AS "platformFeeCents"`,
    [entry.facilityId, entry.userId, plan.amountCents, plan.platformFeeCents, bookingId]
  );
  return ins.rows[0] as { id: string; status: string; amountCents: number; platformFeeCents: number };
}

/**
 * Charge the saved card for a prepaid hold. Success confirms the booking;
 * failure releases the hold and offers the slot to the next person.
 */
async function settlePrepaidHold(entry: WaitlistEntryRow, bookingId: string, plan: PrepayPlan): Promise<void> {
  const payment = await ensurePendingPayment(entry, bookingId, plan);
  const charge =
    payment.status === 'PAID'
      ? { ok: true as const, paymentIntentId: '' }
      : await deps.charger({
          waitlistEntryId: entry.id,
          bookingId,
          facilityId: entry.facilityId,
          // The amount recorded before the first attempt, so a retry is identical.
          amountCents: Number(payment.amountCents),
          platformFeeCents: Number(payment.platformFeeCents),
          stripeAccountId: plan.stripeAccountId,
          customerId: plan.customerId,
          paymentMethodId: plan.paymentMethodId,
          description: `Court reservation from waitlist (${bookingId})`,
        });

  if (charge.ok) {
    const confirmed = await transaction(async (client) => {
      if (charge.paymentIntentId) {
        await client.query(
          `UPDATE connect_payments
           SET status = 'PAID', stripe_payment_intent_id = $2, paid_at = NOW()
           WHERE id = $1`,
          [payment.id, charge.paymentIntentId]
        );
      }
      const b = await client.query(
        `UPDATE bookings SET status = 'confirmed', connect_payment_id = $2, updated_at = NOW()
         WHERE id = $1 AND status = 'pending'
         RETURNING id`,
        [bookingId, payment.id]
      );
      if (b.rows.length === 0) return false;
      await client.query(
        `UPDATE reservation_waitlist
         SET status = 'promoted', resolved_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status = 'promoting'`,
        [entry.id]
      );
      await logWaitlistEvent(client, {
        waitlistId: entry.id,
        facilityId: entry.facilityId,
        event: 'promoted',
        bookingId,
      });
      return true;
    });
    if (confirmed) {
      await deps.notifier.promoted(entry, bookingId, Number(payment.amountCents)).catch((err) => console.error(err));
      return;
    }
    // The hold was cancelled while the card was being charged: give the money back.
    const refunded = charge.paymentIntentId
      ? await refundWaitlistCharge(charge.paymentIntentId, plan.stripeAccountId)
      : false;
    await query(`UPDATE connect_payments SET status = $2 WHERE id = $1`, [payment.id, refunded ? 'REFUNDED' : 'PAID']);
    const reason = refunded
      ? 'The reservation was cancelled while your card was being charged, so the charge was refunded.'
      : 'The reservation was cancelled while your card was being charged. The club will refund you.';
    await query(
      `UPDATE reservation_waitlist
       SET status = 'skipped', skip_reason = $2, skip_rule_code = 'HOLD-CANCELLED', resolved_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'promoting'`,
      [entry.id, reason]
    );
    await logWaitlistEvent({ query }, {
      waitlistId: entry.id,
      facilityId: entry.facilityId,
      event: 'payment_failed',
      reason,
      ruleCode: 'HOLD-CANCELLED',
      bookingId,
    });
    await deps.notifier.skipped(entry, reason).catch((err) => console.error(err));
    return;
  }

  await releaseHoldAndPromoteNext(entry, bookingId, charge.reason, {
    paymentId: payment.id,
    paymentIntentId: charge.paymentIntentId,
  });
}

/**
 * A prepaid hold could not be paid for: release it, mark the member skipped,
 * and offer the slot to the next person, all under the court lock.
 */
async function releaseHoldAndPromoteNext(
  entry: WaitlistEntryRow,
  bookingId: string,
  reason: string,
  payment: { paymentId?: string; paymentIntentId?: string } = {}
): Promise<void> {
  const slot: FreedSlot = {
    facilityId: entry.facilityId,
    courtId: entry.courtId,
    bookingDate: entry.bookingDate,
    startTime: entry.startTime,
    endTime: entry.endTime,
  };
  let next: PromotionOutcome | null = null;
  await transaction(async (client) => {
    await lockCourtTree(client, entry.courtId);
    if (payment.paymentId) {
      await client.query(
        `UPDATE connect_payments SET status = 'FAILED', stripe_payment_intent_id = COALESCE($2, stripe_payment_intent_id)
         WHERE id = $1 AND status = 'PENDING'`,
        [payment.paymentId, payment.paymentIntentId ?? null]
      );
    }
    await client.query(
      `UPDATE bookings SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND status = 'pending'`,
      [bookingId]
    );
    await client.query(
      `UPDATE reservation_waitlist
       SET status = 'skipped', skip_reason = $2, skip_rule_code = 'PAYMENT-FAILED', resolved_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'promoting'`,
      [entry.id, reason]
    );
    await logWaitlistEvent(client, {
      waitlistId: entry.id,
      facilityId: entry.facilityId,
      event: 'payment_failed',
      reason,
      ruleCode: 'PAYMENT-FAILED',
      bookingId,
    });
    next = await promoteWithinTransaction(client, slot, { excludeBookingId: bookingId });
  });
  await deps.notifier.skipped(entry, reason).catch((err) => console.error(err));
  if (next) await finishPromotion(next);
}

// =====================================================
// Members: join, leave, list
// =====================================================

export interface JoinWaitlistInput {
  userId: string;
  facilityId: string;
  courtId: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  bookingType?: string | null;
}

function normalizeTime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:00`;
}

function minutesOf(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

export async function joinWaitlist(input: JoinWaitlistInput): Promise<MyWaitlistEntry> {
  const settings = await deps.policy.settings(input.facilityId);
  if (!settings.enabled) throw new WaitlistError("This club doesn't use a court waitlist.", 403, 'DISABLED');

  const bookingDate = typeof input.bookingDate === 'string' ? input.bookingDate.slice(0, 10) : '';
  const startTime = normalizeTime(input.startTime);
  const endTime = normalizeTime(input.endTime);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate) || !startTime || !endTime || minutesOf(endTime) <= minutesOf(startTime)) {
    throw new WaitlistError('Choose a valid date and time.');
  }
  const durationMinutes = minutesOf(endTime) - minutesOf(startTime);

  const court = await query(`SELECT id FROM courts WHERE id = $1 AND facility_id = $2`, [input.courtId, input.facilityId]);
  if (court.rows.length === 0) throw new WaitlistError('Court not found.', 404);

  const now = await deps.policy.now(input.facilityId);
  if (hasWaitlistSlotStarted(now, bookingDate, startTime)) {
    throw new WaitlistError('This reservation has already started.', 400, 'STARTED');
  }

  const slot = {
    facilityId: input.facilityId,
    courtId: input.courtId,
    userId: input.userId,
    bookingDate,
    startTime,
    endTime,
    durationMinutes,
    bookingType: input.bookingType?.trim() || null,
  };

  // Read once without locks for clear messages, then re-check under the lock.
  const blockingNow = await query(BLOCKING_BOOKINGS_SQL, [slot.courtId, bookingDate, startTime, endTime]);
  if (blockingNow.rows.length === 0) {
    throw new WaitlistError('This time is open, so you can book it now.', 409, 'SLOT_OPEN');
  }
  if (blockingNow.rows.some((b: any) => b.userId === input.userId)) {
    throw new WaitlistError('You already have this court at this time.', 409, 'ALREADY_HOLDER');
  }

  const asEntry: WaitlistEntryRow = { ...slot, id: '', status: 'new', createdAt: new Date() };
  const eligibility = await deps.policy.checkEligibility(asEntry, {});
  if (!eligibility.ok) throw new WaitlistError(eligibility.reason, 400, eligibility.ruleCode);
  const plan = await deps.policy.planPayment(asEntry);
  if (plan.kind === 'unavailable') throw new WaitlistError(plan.reason, 400, plan.ruleCode);

  const entryId = await transaction(async (client) => {
    await lockCourtTree(client, slot.courtId);
    const blocking = await client.query(BLOCKING_BOOKINGS_SQL, [slot.courtId, bookingDate, startTime, endTime]);
    if (blocking.rows.length === 0) {
      throw new WaitlistError('This time just opened up, so you can book it now.', 409, 'SLOT_OPEN');
    }
    if (blocking.rows.some((b: any) => b.userId === input.userId)) {
      throw new WaitlistError('You already have this court at this time.', 409, 'ALREADY_HOLDER');
    }
    const mine = await client.query(
      `SELECT court_id AS "courtId", TO_CHAR(booking_date, 'YYYY-MM-DD') AS "bookingDate",
              TO_CHAR(start_time, 'HH24:MI:SS') AS "startTime", TO_CHAR(end_time, 'HH24:MI:SS') AS "endTime"
       FROM reservation_waitlist
       WHERE user_id = $1 AND facility_id = $2 AND status IN ('waiting', 'promoting')`,
      [input.userId, input.facilityId]
    );
    if (
      mine.rows.some(
        (r: any) =>
          r.courtId === slot.courtId && r.bookingDate === bookingDate && r.startTime === startTime && r.endTime === endTime
      )
    ) {
      throw new WaitlistError("You're already on this waitlist.", 409, 'ALREADY_WAITING');
    }
    if (!settings.allowMultiple && mine.rows.length > 0) {
      throw new WaitlistError(
        'This club allows one waitlist at a time. Leave your other waitlist first (My Reservations → Waitlists).',
        409,
        'ONE_AT_A_TIME'
      );
    }
    const count = await client.query(
      `SELECT COUNT(*)::int AS n FROM reservation_waitlist
       WHERE court_id = $1 AND booking_date = $2::date AND start_time = $3::time AND end_time = $4::time
         AND status IN ('waiting', 'promoting')`,
      [slot.courtId, bookingDate, startTime, endTime]
    );
    if (count.rows[0].n >= settings.maxPerSlot) {
      throw new WaitlistError(
        `This waitlist is full (${settings.maxPerSlot} ${settings.maxPerSlot === 1 ? 'person' : 'people'}).`,
        409,
        'FULL'
      );
    }
    const ins = await client.query(
      `INSERT INTO reservation_waitlist
         (facility_id, court_id, user_id, booking_date, start_time, end_time, duration_minutes, booking_type, blocking_booking_id)
       VALUES ($1, $2, $3, $4::date, $5::time, $6::time, $7, $8, $9)
       RETURNING id`,
      [
        slot.facilityId,
        slot.courtId,
        slot.userId,
        bookingDate,
        startTime,
        endTime,
        durationMinutes,
        slot.bookingType,
        blocking.rows[0].id,
      ]
    );
    const id = ins.rows[0].id as string;
    await logWaitlistEvent(client, {
      waitlistId: id,
      facilityId: slot.facilityId,
      event: 'joined',
      actorUserId: input.userId,
    });
    return id;
  });

  const entry = await getMyEntry(input.userId, entryId);
  if (!entry) throw new WaitlistError('Could not join the waitlist.', 500);
  return entry;
}

export async function leaveWaitlist(userId: string, entryId: string): Promise<void> {
  const r = await query(
    `UPDATE reservation_waitlist
     SET status = 'left', resolved_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status = 'waiting'
     RETURNING id, facility_id AS "facilityId"`,
    [entryId, userId]
  );
  if (r.rows.length === 0) {
    const current = await query(`SELECT status FROM reservation_waitlist WHERE id = $1 AND user_id = $2`, [entryId, userId]);
    if (current.rows[0]?.status === 'promoting') {
      throw new WaitlistError("We're booking this court for you right now. Cancel the reservation instead if you can't make it.", 409);
    }
    throw new WaitlistError("You're not on this waitlist.", 404);
  }
  await logWaitlistEvent({ query }, {
    waitlistId: entryId,
    facilityId: r.rows[0].facilityId,
    event: 'left',
    actorUserId: userId,
  });
}

export interface MyWaitlistEntry {
  id: string;
  facilityId: string;
  facilityName: string;
  courtId: string;
  courtName: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  bookingType: string | null;
  status: string;
  position: number | null;
  waitingCount: number;
  skipReason: string | null;
  promotedBookingId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

const MY_ENTRY_SELECT = `
  SELECT ${ENTRY_COLUMNS},
         f.name AS "facilityName",
         c.name AS "courtName",
         w.skip_reason AS "skipReason",
         w.promoted_booking_id AS "promotedBookingId",
         w.resolved_at AS "resolvedAt",
         CASE WHEN w.status = 'waiting' THEN (
           SELECT COUNT(*)::int + 1 FROM reservation_waitlist o
           WHERE o.court_id = w.court_id AND o.booking_date = w.booking_date
             AND o.start_time = w.start_time AND o.end_time = w.end_time
             AND o.status IN ('waiting', 'promoting')
             AND (o.created_at, o.id) < (w.created_at, w.id)
         ) END AS position,
         (
           SELECT COUNT(*)::int FROM reservation_waitlist o
           WHERE o.court_id = w.court_id AND o.booking_date = w.booking_date
             AND o.start_time = w.start_time AND o.end_time = w.end_time
             AND o.status IN ('waiting', 'promoting')
         ) AS "waitingCount"
  FROM reservation_waitlist w
  JOIN facilities f ON f.id = w.facility_id
  JOIN courts c ON c.id = w.court_id`;

async function getMyEntry(userId: string, entryId: string): Promise<MyWaitlistEntry | null> {
  const r = await query(`${MY_ENTRY_SELECT} WHERE w.id = $1 AND w.user_id = $2`, [entryId, userId]);
  return (r.rows[0] as MyWaitlistEntry) ?? null;
}

/**
 * The member's live waitlists plus ones that ended in the last 14 days (so a
 * "passed over" or "booked for you" result stays visible for a while).
 */
export async function listMyWaitlists(userId: string, facilityId?: string): Promise<MyWaitlistEntry[]> {
  const r = await query(
    `${MY_ENTRY_SELECT}
     WHERE w.user_id = $1
       AND ($2::varchar IS NULL OR w.facility_id = $2)
       AND (
         w.status IN ('waiting', 'promoting')
         OR (w.resolved_at > NOW() - INTERVAL '14 days' AND w.booking_date >= CURRENT_DATE - 1)
       )
     ORDER BY (w.status IN ('waiting', 'promoting')) DESC, w.booking_date, w.start_time, w.created_at`,
    [userId, facilityId ?? null]
  );
  return r.rows as MyWaitlistEntry[];
}

export interface BookingWaitlistView {
  enabled: boolean;
  waitingCount: number;
  myEntry: MyWaitlistEntry | null;
  /** Only for club admins. */
  entries?: Array<{
    id: string;
    userId: string;
    fullName: string;
    email: string | null;
    bookingDate: string;
    startTime: string;
    endTime: string;
    status: string;
    position: number | null;
    createdAt: string;
  }>;
}

/**
 * Waitlist for a reservation: everyone waiting for a window that overlaps it
 * on its court (or its parent/split courts).
 */
export async function getBookingWaitlist(
  bookingId: string,
  viewerUserId: string,
  viewerIsAdmin: boolean
): Promise<BookingWaitlistView> {
  const slot = await loadBookingSlot(bookingId);
  if (!slot) throw new WaitlistError('Reservation not found.', 404);
  const settings = await deps.policy.settings(slot.facilityId);
  const rows = await query(
    `SELECT w.id, w.user_id AS "userId", u.full_name AS "fullName", u.email,
            TO_CHAR(w.booking_date, 'YYYY-MM-DD') AS "bookingDate",
            TO_CHAR(w.start_time, 'HH24:MI:SS') AS "startTime",
            TO_CHAR(w.end_time, 'HH24:MI:SS') AS "endTime",
            w.status, w.created_at AS "createdAt",
            CASE WHEN w.status = 'waiting' THEN (
              SELECT COUNT(*)::int + 1 FROM reservation_waitlist o
              WHERE o.court_id = w.court_id AND o.booking_date = w.booking_date
                AND o.start_time = w.start_time AND o.end_time = w.end_time
                AND o.status IN ('waiting', 'promoting')
                AND (o.created_at, o.id) < (w.created_at, w.id)
            ) END AS position
     FROM reservation_waitlist w
     JOIN users u ON u.id = w.user_id
     WHERE w.status IN ('waiting', 'promoting')
       AND w.booking_date = $2::date
       AND w.start_time < $4::time AND w.end_time > $3::time
       AND (
         w.court_id = $1
         OR w.court_id = (SELECT parent_court_id FROM courts WHERE id = $1)
         OR w.court_id IN (SELECT id FROM courts WHERE parent_court_id = $1)
       )
     ORDER BY w.created_at, w.id`,
    [slot.courtId, slot.bookingDate, slot.startTime, slot.endTime]
  );
  const mine = rows.rows.find((r: any) => r.userId === viewerUserId);
  const view: BookingWaitlistView = {
    enabled: settings.enabled,
    waitingCount: rows.rows.length,
    myEntry: mine ? await getMyEntry(viewerUserId, mine.id) : null,
  };
  if (viewerIsAdmin) view.entries = rows.rows;
  return view;
}

// =====================================================
// Admins
// =====================================================

export async function getEntryFacilityId(entryId: string): Promise<string | null> {
  const r = await query(`SELECT facility_id AS "facilityId" FROM reservation_waitlist WHERE id = $1`, [entryId]);
  return r.rows[0]?.facilityId ?? null;
}

export async function adminRemoveEntry(adminUserId: string, entryId: string): Promise<void> {
  const r = await query(
    `UPDATE reservation_waitlist w
     SET status = 'left', skip_reason = 'Removed by a club admin', resolved_at = NOW(), updated_at = NOW()
     WHERE w.id = $1 AND w.status = 'waiting'
     RETURNING ${ENTRY_COLUMNS}`,
    [entryId]
  );
  const entry = r.rows[0] as WaitlistEntryRow | undefined;
  if (!entry) throw new WaitlistError('That person is no longer waiting.', 404);
  await logWaitlistEvent({ query }, {
    waitlistId: entryId,
    facilityId: entry.facilityId,
    event: 'removed_by_admin',
    actorUserId: adminUserId,
  });
  const ctx = await loadNotifyContext(entry).catch(() => undefined);
  track(
    deps.notifier.ended(
      entry,
      'Removed from a waitlist',
      `A club admin removed you from the waitlist for ${ctx?.courtName ?? 'a court'} on ${formatWaitlistSlot(entry.bookingDate, entry.startTime, entry.endTime)}.`
    )
  );
}

export async function getWaitlistSettings(facilityId: string): Promise<WaitlistSettings> {
  return loadWaitlistSettings(facilityId);
}

export async function updateWaitlistSettings(
  facilityId: string,
  adminUserId: string,
  input: { enabled?: unknown; maxPerSlot?: unknown; allowMultiple?: unknown }
): Promise<WaitlistSettings> {
  const error = validateWaitlistSettingsInput(input);
  if (error) throw new WaitlistError(error);
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new WaitlistError('enabled must be true or false.');
  }
  if (input.allowMultiple !== undefined && typeof input.allowMultiple !== 'boolean') {
    throw new WaitlistError('allowMultiple must be true or false.');
  }
  const before = await loadWaitlistSettings(facilityId);
  await query(
    `UPDATE facilities
     SET waitlist_max_per_slot = COALESCE($2, waitlist_max_per_slot),
         waitlist_allow_multiple = COALESCE($3, waitlist_allow_multiple),
         updated_at = NOW()
     WHERE id = $1`,
    [
      facilityId,
      input.maxPerSlot === undefined ? null : Number(input.maxPerSlot),
      input.allowMultiple === undefined ? null : input.allowMultiple,
    ]
  );
  if (typeof input.enabled === 'boolean' && input.enabled !== before.enabled) {
    await setFeatureFlag(facilityId, FEATURE_FLAGS.COURT_WAITLIST, input.enabled, adminUserId);
    if (!input.enabled) await endEntriesForDisabledClubs(facilityId);
  }
  return loadWaitlistSettings(facilityId);
}

export interface WaitlistActivityRow {
  id: string;
  event: string;
  reason: string | null;
  ruleCode: string | null;
  createdAt: string;
  bookingId: string | null;
  memberName: string;
  courtName: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  actorName: string | null;
}

export async function listWaitlistActivity(facilityId: string, limit = 100): Promise<WaitlistActivityRow[]> {
  const r = await query(
    `SELECT e.id, e.event, e.reason, e.rule_code AS "ruleCode", e.created_at AS "createdAt",
            e.booking_id AS "bookingId",
            u.full_name AS "memberName", c.name AS "courtName",
            TO_CHAR(w.booking_date, 'YYYY-MM-DD') AS "bookingDate",
            TO_CHAR(w.start_time, 'HH24:MI:SS') AS "startTime",
            TO_CHAR(w.end_time, 'HH24:MI:SS') AS "endTime",
            a.full_name AS "actorName"
     FROM reservation_waitlist_events e
     JOIN reservation_waitlist w ON w.id = e.waitlist_id
     JOIN users u ON u.id = w.user_id
     JOIN courts c ON c.id = w.court_id
     LEFT JOIN users a ON a.id = e.actor_user_id
     WHERE e.facility_id = $1
     ORDER BY e.created_at DESC
     LIMIT $2`,
    [facilityId, Math.min(500, Math.max(1, limit))]
  );
  return r.rows as WaitlistActivityRow[];
}

// =====================================================
// Late-cancel grace
// =====================================================

/**
 * True when a late cancellation of this booking must not earn a strike
 * because the waitlist booked it (see isWaitlistLateCancelExempt).
 */
export async function isWaitlistBookingStrikeExempt(
  bookingId: string,
  facilityTimezone: string,
  lateCancelWindowMinutes = 24 * 60
): Promise<boolean> {
  const r = await query(
    `SELECT w.promoted_at AS "promotedAt",
            TO_CHAR(b.booking_date, 'YYYY-MM-DD') AS "bookingDate",
            TO_CHAR(b.start_time, 'HH24:MI') AS "startTime"
     FROM bookings b
     JOIN reservation_waitlist w ON w.id = b.waitlist_entry_id
     WHERE b.id = $1`,
    [bookingId]
  );
  const row = r.rows[0];
  if (!row?.promotedAt) return false;
  // promoted_at is an absolute instant; compare it with absolute "now" and an
  // absolute slot start (club wall-clock shifted by the same offset as now).
  const { getFacilityLocalNow } = await import('./rulesEngine/RuleContext');
  const realNow = new Date();
  const localNow = getFacilityLocalNow(facilityTimezone);
  const offsetMs = realNow.getTime() - localNow.getTime();
  const slotStart = new Date(slotStartLocal(row.bookingDate, row.startTime).getTime() + offsetMs);
  return isWaitlistLateCancelExempt({
    promotedAt: row.promotedAt,
    cancelledAt: realNow,
    slotStart,
    lateCancelWindowMinutes,
  });
}

// =====================================================
// Sweep (every minute from server/index.ts)
// =====================================================

async function endEntriesForDisabledClubs(onlyFacilityId?: string): Promise<number> {
  const r = await query(
    `UPDATE reservation_waitlist w
     SET status = 'expired', skip_reason = 'The club turned off the waitlist.', skip_rule_code = 'WAITLIST-OFF',
         resolved_at = NOW(), updated_at = NOW()
     WHERE w.status = 'waiting'
       AND ($1::varchar IS NULL OR w.facility_id = $1)
       AND NOT EXISTS (
         SELECT 1 FROM facility_features ff
         WHERE ff.facility_id = w.facility_id AND ff.feature_key = 'court_waitlist' AND ff.is_enabled = true
       )
     RETURNING ${ENTRY_COLUMNS}`,
    [onlyFacilityId ?? null]
  );
  for (const entry of r.rows as WaitlistEntryRow[]) {
    await logWaitlistEvent({ query }, {
      waitlistId: entry.id,
      facilityId: entry.facilityId,
      event: 'expired',
      reason: 'The club turned off the waitlist.',
      ruleCode: 'WAITLIST-OFF',
    });
    track(
      deps.notifier.ended(
        entry,
        'Waitlist closed',
        `The club turned off its court waitlist, so you're no longer waiting for ${formatWaitlistSlot(entry.bookingDate, entry.startTime, entry.endTime)}.`
      )
    );
  }
  return r.rows.length;
}

/** Entries still waiting when the start time arrives (the court never opened up). */
async function expireStartedEntries(): Promise<number> {
  const r = await query(
    `SELECT ${ENTRY_COLUMNS}
     FROM reservation_waitlist w
     WHERE w.status = 'waiting'`
  );
  const byFacility = new Map<string, WaitlistEntryRow[]>();
  for (const e of r.rows as WaitlistEntryRow[]) {
    const list = byFacility.get(e.facilityId) ?? [];
    list.push(e);
    byFacility.set(e.facilityId, list);
  }
  let expired = 0;
  for (const [facilityId, entries] of byFacility) {
    const now = await deps.policy.now(facilityId);
    for (const entry of entries) {
      if (!hasWaitlistSlotStarted(now, entry.bookingDate, entry.startTime)) continue;
      const reason = STARTED_EXPIRED_REASON;
      const upd = await query(
        `UPDATE reservation_waitlist
         SET status = 'expired', skip_reason = $2, skip_rule_code = 'WAITLIST-STARTED', resolved_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status = 'waiting' RETURNING id`,
        [entry.id, reason]
      );
      if (upd.rows.length === 0) continue;
      expired++;
      await logWaitlistEvent({ query }, {
        waitlistId: entry.id,
        facilityId,
        event: 'expired',
        reason,
        ruleCode: 'WAITLIST-STARTED',
      });
      track(deps.notifier.ended(entry, STARTED_TITLE, startedMessage(entry)));
    }
  }
  return expired;
}

/** Charges interrupted by a restart: retry with the same idempotency key. */
async function resumeStuckCharges(): Promise<number> {
  const r = await query(
    `SELECT ${ENTRY_COLUMNS}, w.promoted_booking_id AS "bookingId"
     FROM reservation_waitlist w
     WHERE w.status = 'promoting' AND w.updated_at < NOW() - INTERVAL '5 minutes'
     LIMIT 20`
  );
  for (const row of r.rows as Array<WaitlistEntryRow & { bookingId: string | null }>) {
    if (!row.bookingId) continue;
    const plan = await deps.policy.planPayment(row);
    if (plan.kind === 'prepay') {
      await settlePrepaidHold(row, row.bookingId, plan);
    } else {
      const reason = plan.kind === 'unavailable' ? plan.reason : 'The payment could not be completed.';
      await releaseHoldAndPromoteNext(row, row.bookingId, reason);
    }
  }
  return r.rows.length;
}

/** Safety net: waiting entries whose window is free (a release path we didn't hook). */
async function promoteUnreportedFreeSlots(): Promise<number> {
  const r = await query(
    `SELECT DISTINCT w.facility_id AS "facilityId", w.court_id AS "courtId",
            TO_CHAR(w.booking_date, 'YYYY-MM-DD') AS "bookingDate",
            TO_CHAR(w.start_time, 'HH24:MI:SS') AS "startTime",
            TO_CHAR(w.end_time, 'HH24:MI:SS') AS "endTime"
     FROM reservation_waitlist w
     JOIN facility_features ff
       ON ff.facility_id = w.facility_id AND ff.feature_key = 'court_waitlist' AND ff.is_enabled = true
     WHERE w.status = 'waiting'
       AND w.booking_date >= CURRENT_DATE - 1
       AND NOT EXISTS (
         SELECT 1 FROM bookings b
         WHERE b.status <> 'cancelled'
           AND b.booking_date = w.booking_date
           AND b.start_time < w.end_time AND b.end_time > w.start_time
           AND (
             b.court_id = w.court_id
             OR b.court_id = (SELECT parent_court_id FROM courts WHERE id = w.court_id)
             OR b.court_id IN (SELECT id FROM courts WHERE parent_court_id = w.court_id)
           )
       )
     LIMIT 50`
  );
  for (const slot of r.rows as FreedSlot[]) {
    await promoteFreedSlot(slot);
  }
  return r.rows.length;
}

let sweepRunning = false;

export async function runWaitlistSweep(): Promise<{ expired: number; resumed: number; promotedSlots: number }> {
  if (sweepRunning) return { expired: 0, resumed: 0, promotedSlots: 0 };
  sweepRunning = true;
  try {
    const off = await endEntriesForDisabledClubs();
    const expired = (await expireStartedEntries()) + off;
    const resumed = await resumeStuckCharges();
    const promotedSlots = await promoteUnreportedFreeSlots();
    return { expired, resumed, promotedSlots };
  } finally {
    sweepRunning = false;
  }
}
