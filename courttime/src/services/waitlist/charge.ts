/**
 * Off-session charge of a member's saved card for a court the waitlist booked,
 * on the club's connected Stripe account (same shape as the post-play
 * close-out charge in bookingSettlementService).
 *
 * The idempotency key is the waitlist entry id, so retrying after a crash
 * returns the first attempt's result instead of charging twice.
 */

import { getStripe } from '../stripeClient';

export interface ChargeRequest {
  waitlistEntryId: string;
  bookingId: string;
  facilityId: string;
  amountCents: number;
  platformFeeCents: number;
  stripeAccountId: string;
  customerId: string;
  paymentMethodId: string;
  description: string;
}

export type ChargeResult =
  | { ok: true; paymentIntentId: string }
  | { ok: false; reason: string; paymentIntentId?: string };

export type Charger = (req: ChargeRequest) => Promise<ChargeResult>;

export function describeChargeFailure(err: any): string {
  const code = err?.code || err?.raw?.code;
  const decline = err?.decline_code || err?.raw?.decline_code;
  if (code === 'authentication_required') {
    return 'Your bank asked to approve this charge in person, so your saved card could not be charged automatically.';
  }
  if (code === 'card_declined' || decline) {
    return 'Your saved card was declined.';
  }
  if (code === 'expired_card') return 'Your saved card has expired.';
  return 'Your saved card could not be charged.';
}

export const stripeCharger: Charger = async (req) => {
  const stripe = getStripe();
  if (!stripe) return { ok: false, reason: 'Payments are not available right now.' };
  try {
    const pi = await stripe.paymentIntents.create(
      {
        amount: req.amountCents,
        currency: 'usd',
        customer: req.customerId,
        payment_method: req.paymentMethodId,
        off_session: true,
        confirm: true,
        application_fee_amount: req.platformFeeCents > 0 ? req.platformFeeCents : undefined,
        description: req.description,
        metadata: {
          booking_id: req.bookingId,
          facility_id: req.facilityId,
          waitlist_entry_id: req.waitlistEntryId,
          source: 'court_waitlist',
        },
      },
      { stripeAccount: req.stripeAccountId, idempotencyKey: `court-waitlist-${req.waitlistEntryId}` }
    );
    if (pi.status === 'succeeded' || pi.status === 'processing') {
      return { ok: true, paymentIntentId: pi.id };
    }
    return {
      ok: false,
      paymentIntentId: pi.id,
      reason:
        pi.status === 'requires_action'
          ? describeChargeFailure({ code: 'authentication_required' })
          : 'Your saved card could not be charged.',
    };
  } catch (err: any) {
    return {
      ok: false,
      reason: describeChargeFailure(err),
      paymentIntentId: err?.raw?.payment_intent?.id ?? err?.payment_intent?.id,
    };
  }
};

/** Refund a charge whose hold was cancelled while the card was being charged. */
export async function refundWaitlistCharge(paymentIntentId: string, stripeAccountId: string): Promise<boolean> {
  const stripe = getStripe();
  if (!stripe) return false;
  try {
    await stripe.refunds.create({ payment_intent: paymentIntentId }, { stripeAccount: stripeAccountId });
    return true;
  } catch (err) {
    console.error('[court-waitlist] refund failed for', paymentIntentId, err);
    return false;
  }
}
