/**
 * Court Waitlist promotion: the part that decides who gets a freed court.
 *
 * It runs inside the caller's database transaction, after the courts involved
 * are locked with the same `SELECT … FROM courts FOR UPDATE` that every booking
 * create and move takes. While that transaction is open a direct booker for the
 * same court waits on the lock, then sees the waitlist's booking and gets
 * "Time slot is already booked", so the slot cannot be double-booked.
 *
 * Database access and the business rules are passed in (PromotionStore /
 * PromotionPolicy) so the order of decisions can be tested without a database.
 */

import { hasWaitlistSlotStarted, type WaitlistSettings } from '../../../shared/utils/courtWaitlist';

export interface FreedSlot {
  facilityId: string;
  courtId: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
}

export interface WaitlistEntryRow {
  id: string;
  facilityId: string;
  courtId: string;
  userId: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  bookingType: string | null;
  status: string;
  createdAt: string | Date;
}

export type Eligibility =
  | { ok: true; isPrimeTime: boolean }
  | { ok: false; reason: string; ruleCode: string };

export type PaymentPlan =
  | { kind: 'free' }
  /** Post-play settlement club: booked unsettled, charged at staff close-out. */
  | { kind: 'post_play' }
  /** Prepaid court: booked as a pending hold, then the saved card is charged off-session. */
  | {
      kind: 'prepay';
      amountCents: number;
      platformFeeCents: number;
      stripeAccountId: string;
      customerId: string;
      paymentMethodId: string;
    }
  | { kind: 'unavailable'; reason: string; ruleCode: string };

export type SkipEvent = 'skipped' | 'payment_failed';

export interface PromotionStore {
  /** Lock the slot's court and any parent/split courts, in a fixed order. */
  lockCourts(slot: FreedSlot): Promise<void>;
  /** Waiting entries whose window overlaps the slot on the same court family, oldest first (row-locked). */
  listCandidates(slot: FreedSlot): Promise<WaitlistEntryRow[]>;
  /** No live booking on the entry's court, its parent or its split courts overlaps the entry's window. */
  isWindowFree(entry: WaitlistEntryRow): Promise<boolean>;
  /** Serialize promotions for one member so two can't both pass a cap. */
  lockMember(userId: string, facilityId: string): Promise<void>;
  insertBooking(
    entry: WaitlistEntryRow,
    opts: { status: 'confirmed' | 'pending'; settlement: 'not_applicable' | 'unsettled'; isPrimeTime: boolean }
  ): Promise<string>;
  markPromoted(entry: WaitlistEntryRow, bookingId: string, opts: { holding: boolean }): Promise<void>;
  markSkipped(entry: WaitlistEntryRow, reason: string, ruleCode: string, event: SkipEvent): Promise<void>;
  markExpired(entry: WaitlistEntryRow, reason: string): Promise<void>;
}

export interface PromotionPolicy {
  settings(facilityId: string): Promise<WaitlistSettings>;
  /** Club-local wall-clock now (getFacilityLocalNow). */
  now(facilityId: string): Promise<Date>;
  checkEligibility(entry: WaitlistEntryRow, ctx: { excludeBookingId?: string }): Promise<Eligibility>;
  planPayment(entry: WaitlistEntryRow): Promise<PaymentPlan>;
}

export interface PromotionOutcome {
  slot: FreedSlot;
  /**
   * Usually one. A freed 10–12 reservation can fill both a 10–11 and an
   * 11–12 waitlist window; same-window people behind the first are not
   * promoted because the new booking now blocks their window.
   */
  promoted: Array<{ entry: WaitlistEntryRow; bookingId: string; plan: PaymentPlan }>;
  skipped: Array<{ entry: WaitlistEntryRow; reason: string; ruleCode: string; event: SkipEvent }>;
  expired: WaitlistEntryRow[];
}

export const STARTED_EXPIRED_REASON = 'The reservation started before the court opened up.';

export function emptyOutcome(slot: FreedSlot): PromotionOutcome {
  return { slot, promoted: [], skipped: [], expired: [] };
}

/**
 * Give the freed slot to the first eligible person in line (first in, first
 * out). Each promotion inserts a booking in this transaction, so anyone later
 * in line for an overlapping window finds it taken and keeps waiting. People
 * who fail a rule, have no saved card for a paid court, etc.
 * are marked skipped (with the reason) and taken off the list; entries whose
 * start time has passed are expired. Entries whose window is still blocked by some
 * other reservation are left waiting.
 *
 * `excludeBookingId` is the reservation being released, so the rule checks
 * (which read through a separate connection) don't count it for its owner.
 */
export async function runPromotion(
  store: PromotionStore,
  policy: PromotionPolicy,
  slot: FreedSlot,
  opts: { excludeBookingId?: string } = {}
): Promise<PromotionOutcome> {
  const outcome = emptyOutcome(slot);
  const settings = await policy.settings(slot.facilityId);
  if (!settings.enabled) return outcome;

  await store.lockCourts(slot);
  const candidates = await store.listCandidates(slot);
  if (candidates.length === 0) return outcome;

  const now = await policy.now(slot.facilityId);

  for (const entry of candidates) {
    if (hasWaitlistSlotStarted(now, entry.bookingDate, entry.startTime)) {
      await store.markExpired(entry, STARTED_EXPIRED_REASON);
      outcome.expired.push(entry);
      continue;
    }

    if (!(await store.isWindowFree(entry))) continue;

    await store.lockMember(entry.userId, entry.facilityId);

    const eligibility = await policy.checkEligibility(entry, { excludeBookingId: opts.excludeBookingId });
    if (!eligibility.ok) {
      await store.markSkipped(entry, eligibility.reason, eligibility.ruleCode, 'skipped');
      outcome.skipped.push({ entry, reason: eligibility.reason, ruleCode: eligibility.ruleCode, event: 'skipped' });
      continue;
    }

    const plan = await policy.planPayment(entry);
    if (plan.kind === 'unavailable') {
      await store.markSkipped(entry, plan.reason, plan.ruleCode, 'payment_failed');
      outcome.skipped.push({ entry, reason: plan.reason, ruleCode: plan.ruleCode, event: 'payment_failed' });
      continue;
    }

    const holding = plan.kind === 'prepay';
    const bookingId = await store.insertBooking(entry, {
      status: holding ? 'pending' : 'confirmed',
      settlement: plan.kind === 'post_play' ? 'unsettled' : 'not_applicable',
      isPrimeTime: eligibility.isPrimeTime,
    });
    await store.markPromoted(entry, bookingId, { holding });
    outcome.promoted.push({ entry, bookingId, plan });
  }

  return outcome;
}
