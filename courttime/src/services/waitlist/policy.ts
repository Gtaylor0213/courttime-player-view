/**
 * Production rules for the Court Waitlist: who may join or be auto-booked,
 * and how a freed paid court is paid for.
 *
 * Eligibility re-runs everything a normal booking checks (validateBooking:
 * advance window, account and household caps, peak-hour limits, membership
 * suspension, blackouts, terms/waivers) plus three checks that ordinary
 * bookings enforce elsewhere or not at all, because nobody is at a screen
 * when the waitlist books:
 *   - the payment lockout (normally HTTP middleware),
 *   - the strike lockout (ACC-009; normally only the calendar UI blocks it),
 *   - overlapping reservations (ACC-004; a member who booked another court for
 *     the same time must not be booked and charged for a second one).
 */

import { query } from '../../database/connection';
import { validateBooking } from '../bookingService';
import { checkReservationType } from '../reservationTypeGuard';
import { isFeatureEnabled } from '../featureFlagService';
import { getFacilityLocalNow } from '../rulesEngine/RuleContext';
import {
  loadCourtPaymentSettings,
  computeBookingFeeTotalCents,
  courtBookingNeedsPayment,
} from '../courtPaymentSettings';
import { FEATURE_FLAGS } from '../../../shared/constants/featureFlags';
import { evaluateStrikeLockout, parseStrikeRuleConfig } from '../../../shared/utils/strikeLockout';
import {
  normalizeWaitlistSettings,
  formatWaitlistTime,
  type WaitlistSettings,
} from '../../../shared/utils/courtWaitlist';
import type { Eligibility, PaymentPlan, PromotionPolicy, WaitlistEntryRow } from './promotionEngine';

export async function loadWaitlistSettings(facilityId: string): Promise<WaitlistSettings> {
  const [enabled, row] = await Promise.all([
    isFeatureEnabled(facilityId, FEATURE_FLAGS.COURT_WAITLIST),
    query(
      `SELECT waitlist_max_per_slot AS "maxPerSlot",
              waitlist_allow_multiple AS "allowMultiple"
       FROM facilities WHERE id = $1`,
      [facilityId]
    ),
  ]);
  return normalizeWaitlistSettings({ ...(row.rows[0] ?? {}), enabled });
}

export async function facilityLocalNow(facilityId: string): Promise<Date> {
  const r = await query(`SELECT timezone FROM facilities WHERE id = $1`, [facilityId]);
  return getFacilityLocalNow(r.rows[0]?.timezone || 'America/New_York');
}

type SlotRequest = Pick<
  WaitlistEntryRow,
  'facilityId' | 'courtId' | 'userId' | 'bookingDate' | 'startTime' | 'endTime' | 'durationMinutes' | 'bookingType'
>;

async function paymentLockBlocker(userId: string, facilityId: string): Promise<Eligibility | null> {
  const r = await query(
    `SELECT COALESCE(is_payment_locked, false) AS locked
     FROM facility_memberships WHERE user_id = $1 AND facility_id = $2`,
    [userId, facilityId]
  );
  if (r.rows[0]?.locked) {
    return {
      ok: false,
      ruleCode: 'PAYMENT-LOCK',
      reason: 'Your account at this club is on hold for an unpaid balance.',
    };
  }
  return null;
}

async function strikeLockoutBlocker(userId: string, facilityId: string): Promise<Eligibility | null> {
  const configResult = await query(
    `SELECT frc.rule_config
     FROM facility_rule_configs frc
     JOIN booking_rule_definitions brd ON frc.rule_definition_id = brd.id
     WHERE frc.facility_id = $1 AND brd.rule_code = 'ACC-009' AND frc.is_enabled = true
     LIMIT 1`,
    [facilityId]
  );
  if (configResult.rows.length === 0) return null;
  const config = parseStrikeRuleConfig(configResult.rows[0].rule_config);
  const strikes = await query(
    `SELECT issued_at AS "issuedAt", expires_at AS "expiresAt", revoked
     FROM account_strikes
     WHERE user_id = $1 AND facility_id = $2
       AND revoked = false
       AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
       AND issued_at > CURRENT_TIMESTAMP - INTERVAL '1 day' * $3`,
    [userId, facilityId, config.strike_window_days]
  );
  const lockout = evaluateStrikeLockout(strikes.rows, config);
  if (!lockout.isLockedOut) return null;
  const ends = lockout.lockoutEndsAt ? new Date(lockout.lockoutEndsAt).toLocaleDateString('en-US') : null;
  return {
    ok: false,
    ruleCode: 'ACC-009',
    reason: `Your account is locked after ${lockout.activeStrikes} strikes${ends ? ` until ${ends}` : ''}.`,
  };
}

async function overlapBlocker(slot: SlotRequest, excludeBookingId?: string): Promise<Eligibility | null> {
  const r = await query(
    `SELECT c.name AS "courtName", TO_CHAR(b.start_time, 'HH24:MI') AS "startTime"
     FROM bookings b
     JOIN courts c ON c.id = b.court_id
     WHERE b.user_id = $1 AND b.facility_id = $2
       AND b.booking_date = $3::date
       AND b.status <> 'cancelled'
       AND b.start_time < $5::time AND b.end_time > $4::time
       AND ($6::uuid IS NULL OR b.id <> $6::uuid)
     ORDER BY b.start_time
     LIMIT 1`,
    [slot.userId, slot.facilityId, slot.bookingDate, slot.startTime, slot.endTime, excludeBookingId ?? null]
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    ok: false,
    ruleCode: 'ACC-004',
    reason: `You already have ${row.courtName} at ${formatWaitlistTime(row.startTime)} at that time.`,
  };
}

/**
 * Could this member book this slot right now if it were open? Used when they
 * join and again when the slot frees up.
 */
export async function checkWaitlistEligibility(
  slot: SlotRequest,
  ctx: { excludeBookingId?: string } = {}
): Promise<Eligibility> {
  const paymentLock = await paymentLockBlocker(slot.userId, slot.facilityId);
  if (paymentLock) return paymentLock;

  const strikeLock = await strikeLockoutBlocker(slot.userId, slot.facilityId);
  if (strikeLock) return strikeLock;

  const overlap = await overlapBlocker(slot, ctx.excludeBookingId);
  if (overlap) return overlap;

  const typeError = await checkReservationType({
    facilityId: slot.facilityId,
    bookingType: slot.bookingType ?? undefined,
    courtIds: [slot.courtId],
    isAdmin: false,
    userId: slot.userId,
  });
  if (typeError) return { ok: false, ruleCode: 'RES-TYPE', reason: typeError };

  const evaluation = await validateBooking({
    courtId: slot.courtId,
    userId: slot.userId,
    facilityId: slot.facilityId,
    bookingDate: slot.bookingDate,
    startTime: slot.startTime,
    endTime: slot.endTime,
    durationMinutes: slot.durationMinutes,
    bookingType: slot.bookingType ?? undefined,
    excludeBookingId: ctx.excludeBookingId,
  });
  if (!evaluation.allowed) {
    const blocker = evaluation.blockers[0];
    return {
      ok: false,
      ruleCode: blocker?.ruleCode || 'RULES',
      reason: blocker?.message || 'A booking rule does not allow this reservation.',
    };
  }
  return { ok: true, isPrimeTime: !!evaluation.isPrimeTime };
}

async function savedCard(userId: string, facilityId: string) {
  const r = await query(
    `SELECT stripe_customer_id AS "customerId",
            stripe_default_payment_method_id AS "paymentMethodId",
            card_last4 AS "last4"
     FROM facility_memberships WHERE user_id = $1 AND facility_id = $2`,
    [userId, facilityId]
  );
  const row = r.rows[0];
  if (!row?.customerId || !row?.paymentMethodId || !row?.last4) return null;
  return row as { customerId: string; paymentMethodId: string; last4: string };
}

export const NO_SAVED_CARD_REASON =
  "This court needs payment and you don't have a saved card on file with the club.";
export const CLUB_PAYMENTS_NOT_READY_REASON = "The club hasn't finished setting up court payments.";

/** How a waitlist booking on this court would be paid for, or why it can't be. */
export async function planWaitlistPayment(slot: SlotRequest): Promise<PaymentPlan> {
  const court = await loadCourtPaymentSettings(slot.courtId);
  const needsPayment = courtBookingNeedsPayment(court);
  const postPlay = await isFeatureEnabled(slot.facilityId, FEATURE_FLAGS.POST_PLAY_SETTLEMENT);

  if (!needsPayment) return postPlay ? { kind: 'post_play' } : { kind: 'free' };

  if (!court?.stripe_account_id || !court?.stripe_onboarded) {
    return { kind: 'unavailable', ruleCode: 'PAYMENT-SETUP', reason: CLUB_PAYMENTS_NOT_READY_REASON };
  }
  const card = await savedCard(slot.userId, slot.facilityId);
  if (!card) return { kind: 'unavailable', ruleCode: 'NO-SAVED-CARD', reason: NO_SAVED_CARD_REASON };

  // Post-play clubs charge the saved card at close-out; nothing to charge now.
  if (postPlay) return { kind: 'post_play' };

  const amountCents = computeBookingFeeTotalCents(court, { durationMinutes: slot.durationMinutes });
  const platformFeePercent = Number(court.platform_fee_percent ?? 0);
  return {
    kind: 'prepay',
    amountCents,
    platformFeeCents: Math.max(0, Math.round((amountCents * platformFeePercent) / 100)),
    stripeAccountId: court.stripe_account_id,
    customerId: card.customerId,
    paymentMethodId: card.paymentMethodId,
  };
}

export const productionPolicy: PromotionPolicy = {
  settings: loadWaitlistSettings,
  now: facilityLocalNow,
  checkEligibility: (entry, ctx) => checkWaitlistEligibility(entry, ctx),
  planPayment: (entry) => planWaitlistPayment(entry),
};
