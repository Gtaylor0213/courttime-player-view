import { describe, expect, it } from 'vitest';
import {
  runPromotion,
  STARTED_EXPIRED_REASON,
  type Eligibility,
  type FreedSlot,
  type PaymentPlan,
  type PromotionPolicy,
  type PromotionStore,
  type WaitlistEntryRow,
} from '../waitlist/promotionEngine';
import { WAITLIST_DEFAULTS, timeWindowsOverlap, type WaitlistSettings } from '../../../shared/utils/courtWaitlist';

/** In-memory court: bookings and waitlist entries, enough to model the engine's reads and writes. */
function makeStore(bookings: Array<{ courtId: string; startTime: string; endTime: string }>, entries: WaitlistEntryRow[]) {
  const calls: string[] = [];
  const state = {
    bookings: [...bookings],
    entries: entries.map((e) => ({ ...e })),
    skipped: [] as Array<{ id: string; reason: string; ruleCode: string; event: string }>,
    inserted: [] as Array<{ entryId: string; status: string; settlement: string; isPrimeTime: boolean }>,
  };
  const store: PromotionStore = {
    async lockCourts() {
      calls.push('lockCourts');
    },
    async listCandidates(slot: FreedSlot) {
      return state.entries
        .filter(
          (e) =>
            e.status === 'waiting' &&
            e.courtId === slot.courtId &&
            e.bookingDate === slot.bookingDate &&
            timeWindowsOverlap(e.startTime, e.endTime, slot.startTime, slot.endTime)
        )
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    },
    async isWindowFree(entry) {
      return !state.bookings.some(
        (b) => b.courtId === entry.courtId && timeWindowsOverlap(b.startTime, b.endTime, entry.startTime, entry.endTime)
      );
    },
    async lockMember(userId) {
      calls.push(`lockMember:${userId}`);
    },
    async insertBooking(entry, opts) {
      state.bookings.push({ courtId: entry.courtId, startTime: entry.startTime, endTime: entry.endTime });
      state.inserted.push({ entryId: entry.id, ...opts });
      return `booking-for-${entry.id}`;
    },
    async markPromoted(entry, _bookingId, opts) {
      state.entries.find((e) => e.id === entry.id)!.status = opts.holding ? 'promoting' : 'promoted';
    },
    async markSkipped(entry, reason, ruleCode, event) {
      state.entries.find((e) => e.id === entry.id)!.status = 'skipped';
      state.skipped.push({ id: entry.id, reason, ruleCode, event });
    },
    async markExpired(entry) {
      state.entries.find((e) => e.id === entry.id)!.status = 'expired';
    },
  };
  return { store, state, calls };
}

function entry(id: string, userId: string, startTime = '10:00:00', endTime = '11:00:00', createdAt = id): WaitlistEntryRow {
  return {
    id,
    facilityId: 'club',
    courtId: 'court-1',
    userId,
    bookingDate: '2026-12-20',
    startTime,
    endTime,
    durationMinutes: 60,
    bookingType: null,
    status: 'waiting',
    createdAt,
  };
}

function makePolicy(opts: {
  settings?: Partial<WaitlistSettings>;
  /** Club-local now; default is days before the slot. */
  now?: Date;
  eligibility?: Record<string, Eligibility>;
  plans?: Record<string, PaymentPlan>;
}): PromotionPolicy {
  return {
    settings: async () => ({ ...WAITLIST_DEFAULTS, enabled: true, ...opts.settings }),
    now: async () => opts.now ?? new Date(2026, 11, 15, 9, 0),
    checkEligibility: async (e) => opts.eligibility?.[e.userId] ?? { ok: true, isPrimeTime: false },
    planPayment: async (e) => opts.plans?.[e.userId] ?? { kind: 'free' },
  };
}

const slot: FreedSlot = {
  facilityId: 'club',
  courtId: 'court-1',
  bookingDate: '2026-12-20',
  startTime: '10:00:00',
  endTime: '11:00:00',
};

describe('runPromotion', () => {
  it('books the slot for the first person in line (normal promotion)', async () => {
    const { store, state } = makeStore([], [entry('a', 'ann'), entry('b', 'bob')]);
    const outcome = await runPromotion(store, makePolicy({}), slot);

    expect(outcome.promoted.map((p) => p.entry.userId)).toEqual(['ann']);
    expect(state.inserted).toEqual([{ entryId: 'a', status: 'confirmed', settlement: 'not_applicable', isPrimeTime: false }]);
    expect(state.entries.map((e) => e.status)).toEqual(['promoted', 'waiting']);
    expect(outcome.skipped).toEqual([]);
  });

  it('skips an ineligible member with the reason and books the next one', async () => {
    const { store, state } = makeStore([], [entry('a', 'ann'), entry('b', 'bob')]);
    const outcome = await runPromotion(
      store,
      makePolicy({
        eligibility: { ann: { ok: false, ruleCode: 'ACC-002', reason: 'You already have 2 reservations this week.' } },
      }),
      slot
    );

    expect(state.skipped).toEqual([
      { id: 'a', reason: 'You already have 2 reservations this week.', ruleCode: 'ACC-002', event: 'skipped' },
    ]);
    expect(outcome.promoted.map((p) => p.entry.userId)).toEqual(['bob']);
    expect(state.entries.map((e) => e.status)).toEqual(['skipped', 'promoted']);
  });

  it('skips a member with no saved card for a paid court and books the next one', async () => {
    const { store, state } = makeStore([], [entry('a', 'ann'), entry('b', 'bob')]);
    const outcome = await runPromotion(
      store,
      makePolicy({ plans: { ann: { kind: 'unavailable', ruleCode: 'NO-SAVED-CARD', reason: 'No card.' } } }),
      slot
    );

    expect(state.skipped).toEqual([{ id: 'a', reason: 'No card.', ruleCode: 'NO-SAVED-CARD', event: 'payment_failed' }]);
    expect(outcome.promoted.map((p) => p.entry.userId)).toEqual(['bob']);
  });

  it('puts a prepaid court on a pending hold until the card is charged', async () => {
    const prepay: PaymentPlan = {
      kind: 'prepay',
      amountCents: 2000,
      platformFeeCents: 100,
      stripeAccountId: 'acct_1',
      customerId: 'cus_1',
      paymentMethodId: 'pm_1',
    };
    const { store, state } = makeStore([], [entry('a', 'ann'), entry('b', 'bob')]);
    const outcome = await runPromotion(store, makePolicy({ plans: { ann: prepay } }), slot);

    expect(state.inserted[0]).toMatchObject({ entryId: 'a', status: 'pending' });
    expect(state.entries.map((e) => e.status)).toEqual(['promoting', 'waiting']);
    expect(outcome.promoted[0].plan).toEqual(prepay);
  });

  it('books post-play clubs as unsettled', async () => {
    const { store, state } = makeStore([], [entry('a', 'ann')]);
    await runPromotion(store, makePolicy({ plans: { ann: { kind: 'post_play' } } }), slot);
    expect(state.inserted[0]).toMatchObject({ status: 'confirmed', settlement: 'unsettled' });
  });

  it('still auto-books minutes before the start time', async () => {
    const { store } = makeStore([], [entry('a', 'ann')]);
    const outcome = await runPromotion(store, makePolicy({ now: new Date(2026, 11, 20, 9, 55) }), slot);
    expect(outcome.promoted).toHaveLength(1);
  });

  it('once the reservation has started, entries expire and nothing is booked', async () => {
    const { store, state } = makeStore([], [entry('a', 'ann'), entry('b', 'bob')]);
    const outcome = await runPromotion(store, makePolicy({ now: new Date(2026, 11, 20, 10, 0) }), slot);

    expect(outcome.promoted).toEqual([]);
    expect(outcome.expired.map((e) => e.id)).toEqual(['a', 'b']);
    expect(state.inserted).toEqual([]);
    expect(state.bookings).toEqual([]);
    expect(STARTED_EXPIRED_REASON).toMatch(/started/);
  });

  it('does nothing (not even a lock) when the club has the waitlist off', async () => {
    const { store, state, calls } = makeStore([], [entry('a', 'ann')]);
    const outcome = await runPromotion(store, makePolicy({ settings: { enabled: false } }), slot);
    expect(outcome.promoted).toEqual([]);
    expect(calls).toEqual([]);
    expect(state.entries[0].status).toBe('waiting');
  });

  it('leaves people waiting when their window is still blocked by another reservation', async () => {
    // Freed 10–11, but Ann wants 10–12 and 11–12 is still booked.
    const { store, state } = makeStore(
      [{ courtId: 'court-1', startTime: '11:00:00', endTime: '12:00:00' }],
      [entry('a', 'ann', '10:00:00', '12:00:00'), entry('b', 'bob', '10:00:00', '11:00:00')]
    );
    const outcome = await runPromotion(store, makePolicy({}), slot);
    expect(outcome.promoted.map((p) => p.entry.userId)).toEqual(['bob']);
    expect(state.entries[0].status).toBe('waiting');
  });

  it('fills two shorter windows from one longer freed reservation, first in first out', async () => {
    const freed: FreedSlot = { ...slot, startTime: '10:00:00', endTime: '12:00:00' };
    const { store, state } = makeStore(
      [],
      [
        entry('a', 'ann', '10:00:00', '11:00:00', '1'),
        entry('b', 'bob', '11:00:00', '12:00:00', '2'),
        entry('c', 'cat', '10:00:00', '11:00:00', '3'),
      ]
    );
    const outcome = await runPromotion(store, makePolicy({}), freed);
    expect(outcome.promoted.map((p) => p.entry.userId)).toEqual(['ann', 'bob']);
    expect(state.entries.find((e) => e.id === 'c')!.status).toBe('waiting');
  });

  it('locks each member before checking their caps', async () => {
    const { store, calls } = makeStore([], [entry('a', 'ann')]);
    await runPromotion(store, makePolicy({}), slot);
    expect(calls).toEqual(['lockCourts', 'lockMember:ann']);
  });
});
