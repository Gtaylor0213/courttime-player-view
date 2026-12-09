/**
 * Court Waitlist against a real Postgres: row locks, transactions and races
 * can't be tested with a mocked database.
 *
 * Skipped unless TEST_DATABASE_URL is set, and it refuses anything that isn't
 * on this machine: the DATABASE_URL in .env is production. The test DROPS and
 * recreates the public schema of that database.
 *
 *   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54329/courttime_test \
 *     npx vitest run src/services/__tests__/waitlist.integration.test.ts
 *
 * Any throwaway local Postgres 14+ works (e.g. `npx embedded-postgres`, a
 * Homebrew postgresql@16, or Docker).
 */

import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_URL = process.env.TEST_DATABASE_URL;
const isLocal = (url: string) => {
  try {
    return ['localhost', '127.0.0.1', '::1'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};
if (TEST_URL && !isLocal(TEST_URL)) {
  throw new Error('TEST_DATABASE_URL must point at a local throwaway database (localhost / 127.0.0.1).');
}

vi.mock('../../database/connection', async () => {
  const pg = await import('pg');
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 20 });
  return {
    getPool: () => pool,
    query: (text: string, params?: unknown[]) => pool.query(text, params as any[]),
    getClient: () => pool.connect(),
    closePool: () => pool.end(),
    transaction: async <T>(cb: (client: any) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await cb(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
});

// Not under test here: acceptance blockers and push/in-app notifications.
vi.mock('../termsService', () => ({ buildTermsAcceptanceBookingBlocker: async () => null }));
vi.mock('../generalRulesService', () => ({ buildGeneralRulesAcceptanceBookingBlocker: async () => null }));
vi.mock('../courtWaiverService', () => ({ buildCourtWaiverBookingBlocker: async () => null }));
vi.mock('../notificationService', () => ({
  notificationService: { createNotification: async () => 'n', notifyWaitlistPromoted: async () => 'n', notifyWaitlistUpdate: async () => 'n' },
}));

import { query, closePool } from '../../database/connection';
import { createBooking } from '../bookingService';
import {
  __setWaitlistDepsForTests,
  flushWaitlistWork,
  joinWaitlist,
  leaveWaitlist,
  promoteFreedSlot,
  releaseBookingSlot,
  runWaitlistSweep,
  WaitlistError,
  type WaitlistNotifier,
} from '../waitlistService';
import { loadWaitlistSettings } from '../waitlist/policy';
import type { Eligibility, PaymentPlan, PromotionPolicy } from '../waitlist/promotionEngine';
import type { ChargeRequest, ChargeResult } from '../waitlist/charge';

const FIXTURE_SQL = `
DROP SCHEMA IF EXISTS public CASCADE;
CREATE SCHEMA public;
CREATE OR REPLACE FUNCTION public.uuid_generate_v4() RETURNS uuid AS 'SELECT gen_random_uuid()' LANGUAGE sql;

CREATE TABLE facilities (
  id VARCHAR(50) PRIMARY KEY, name TEXT NOT NULL, timezone TEXT DEFAULT 'America/New_York',
  status TEXT DEFAULT 'active', stripe_account_id TEXT, stripe_onboarded BOOLEAN DEFAULT false,
  platform_fee_percent NUMERIC DEFAULT 0, updated_at TIMESTAMP DEFAULT NOW()
);
CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email TEXT, full_name TEXT);
CREATE TABLE courts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), facility_id VARCHAR(50) REFERENCES facilities(id),
  name TEXT, parent_court_id UUID REFERENCES courts(id), is_walk_up BOOLEAN DEFAULT false,
  is_admin_only BOOLEAN DEFAULT false, require_payment BOOLEAN DEFAULT false, booking_amount_cents INT,
  billing_mode TEXT, daily_rate_cents INT, guest_fee_cents INT, ball_machine_fee_cents INT
);
CREATE TABLE facility_features (
  facility_id VARCHAR(50), feature_key TEXT, is_enabled BOOLEAN, updated_at TIMESTAMP, updated_by TEXT,
  PRIMARY KEY (facility_id, feature_key)
);
CREATE TABLE facility_memberships (
  user_id UUID, facility_id VARCHAR(50), is_payment_locked BOOLEAN DEFAULT false,
  stripe_customer_id TEXT, stripe_default_payment_method_id TEXT, card_last4 TEXT,
  PRIMARY KEY (user_id, facility_id)
);
CREATE TABLE connect_payments (
  id VARCHAR(64) PRIMARY KEY DEFAULT replace(gen_random_uuid()::text, '-', ''),
  club_id VARCHAR(50), member_id UUID, payment_item_id VARCHAR(64), amount_cents INT NOT NULL,
  platform_fee_cents INT NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','FAILED','REFUNDED')),
  stripe_payment_intent_id TEXT, stripe_checkout_session_id TEXT, paid_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(), pending_booking JSONB, booking_id UUID
);
CREATE TABLE bookings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), series_id UUID, court_id UUID NOT NULL REFERENCES courts(id),
  user_id UUID NOT NULL REFERENCES users(id), facility_id VARCHAR(50) NOT NULL REFERENCES facilities(id),
  booking_date DATE NOT NULL, start_time TIME NOT NULL, end_time TIME NOT NULL, duration_minutes INT NOT NULL,
  status VARCHAR(20) DEFAULT 'confirmed' CHECK (status IN ('confirmed','pending','cancelled','completed')),
  booking_type VARCHAR(50), activity_type TEXT, notes TEXT, bulletin_post_id UUID, is_prime_time BOOLEAN DEFAULT false,
  bring_guest BOOLEAN DEFAULT false, add_ball_machine BOOLEAN DEFAULT false,
  settlement_status VARCHAR(30) DEFAULT 'not_applicable', ball_machine_pass_id UUID,
  payment_mode VARCHAR(20) DEFAULT 'single_payer', payment_deadline_at TIMESTAMPTZ,
  front_desk_amount_due_cents INT, guest_names TEXT[], max_players INT, padel_session_id UUID,
  booked_by_staff_id UUID, walk_in_name TEXT, ball_machine_id UUID, connect_payment_id VARCHAR(64),
  created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW()
);
CREATE TABLE booking_participants (booking_id UUID, user_id UUID, added_by UUID, PRIMARY KEY (booking_id, user_id));

CREATE OR REPLACE FUNCTION check_split_court_availability(
  p_court_id UUID, p_booking_date DATE, p_start_time TIME, p_end_time TIME
) RETURNS BOOLEAN AS $$
DECLARE v_parent UUID; v_n INTEGER;
BEGIN
  SELECT parent_court_id INTO v_parent FROM courts WHERE id = p_court_id;
  IF v_parent IS NOT NULL THEN
    SELECT COUNT(*) INTO v_n FROM bookings WHERE court_id = v_parent AND booking_date = p_booking_date
      AND status != 'cancelled' AND start_time < p_end_time AND end_time > p_start_time;
    IF v_n > 0 THEN RETURN false; END IF;
  END IF;
  SELECT COUNT(*) INTO v_n FROM bookings b JOIN courts c ON b.court_id = c.id
    WHERE c.parent_court_id = p_court_id AND b.booking_date = p_booking_date AND b.status != 'cancelled'
      AND b.start_time < p_end_time AND b.end_time > p_start_time;
  RETURN v_n = 0;
END; $$ LANGUAGE plpgsql;
`;

const CLUB = 'test-club';
const DATE = '2026-12-20';
let court1: string;
let court2: string;
const users: Record<string, string> = {};

// ── Test doubles for the parts that need the full app (rules engine, Stripe) ──
let eligibilityByUser: Record<string, Eligibility> = {};
let planByUser: Record<string, PaymentPlan> = {};
let clubNow = new Date(2026, 11, 15, 9, 0); // club-local; days before the slot
let eligibilityDelayMs = 0;
let realOverlapCheck = false;
const charges: ChargeRequest[] = [];
let chargeResultByUser: Record<string, ChargeResult> = {};
const notices: Array<{ kind: string; userId: string; detail?: string }> = [];

const policy: PromotionPolicy = {
  settings: loadWaitlistSettings, // the real one: flag row + facilities columns
  now: async () => clubNow,
  async checkEligibility(entry, ctx) {
    if (eligibilityDelayMs) await new Promise((r) => setTimeout(r, eligibilityDelayMs));
    if (realOverlapCheck) {
      const r = await query(
        `SELECT 1 FROM bookings WHERE user_id = $1 AND booking_date = $2 AND status <> 'cancelled'
           AND start_time < $4 AND end_time > $3 AND ($5::uuid IS NULL OR id <> $5::uuid) LIMIT 1`,
        [entry.userId, entry.bookingDate, entry.startTime, entry.endTime, ctx.excludeBookingId ?? null]
      );
      if (r.rows.length) return { ok: false, ruleCode: 'ACC-004', reason: 'You already have a court at that time.' };
    }
    return eligibilityByUser[entry.userId] ?? { ok: true, isPrimeTime: false };
  },
  planPayment: async (entry) => planByUser[entry.userId] ?? { kind: 'free' },
};

const notifier: WaitlistNotifier = {
  async promoted(entry, _bookingId, amountCents) {
    notices.push({ kind: 'promoted', userId: entry.userId, detail: amountCents ? String(amountCents) : undefined });
  },
  async skipped(entry, reason) {
    notices.push({ kind: 'skipped', userId: entry.userId, detail: reason });
  },
  async ended(entry, title) {
    notices.push({ kind: 'ended', userId: entry.userId, detail: title });
  },
};

const prepay: PaymentPlan = {
  kind: 'prepay',
  amountCents: 2500,
  platformFeeCents: 125,
  stripeAccountId: 'acct_test',
  customerId: 'cus_test',
  paymentMethodId: 'pm_test',
};

async function book(userKey: string, courtId = court1, start = '10:00', end = '11:00'): Promise<string> {
  const r = await query(
    `INSERT INTO bookings (court_id, user_id, facility_id, booking_date, start_time, end_time, duration_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, 60) RETURNING id`,
    [courtId, users[userKey], CLUB, DATE, start, end]
  );
  return r.rows[0].id;
}

async function addToWaitlist(userKey: string, courtId = court1, start = '10:00', end = '11:00') {
  return joinWaitlist({ userId: users[userKey], facilityId: CLUB, courtId, bookingDate: DATE, startTime: start, endTime: end });
}

function cancel(bookingId: string) {
  return releaseBookingSlot(bookingId, (client) =>
    client.query(`UPDATE bookings SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [bookingId])
  );
}

async function liveBookings(courtId = court1) {
  const r = await query(
    `SELECT b.user_id AS "userId", b.status, TO_CHAR(b.start_time, 'HH24:MI') AS start
     FROM bookings b WHERE b.court_id = $1 AND b.booking_date = $2 AND b.status <> 'cancelled'
     ORDER BY b.start_time`,
    [courtId, DATE]
  );
  return r.rows as Array<{ userId: string; status: string; start: string }>;
}

async function entryStatus(userKey: string, courtId = court1) {
  const r = await query(
    `SELECT status, skip_reason AS "skipReason" FROM reservation_waitlist
     WHERE user_id = $1 AND court_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [users[userKey], courtId]
  );
  return r.rows[0] as { status: string; skipReason: string | null } | undefined;
}

async function events() {
  const r = await query(`SELECT event, rule_code AS "ruleCode" FROM reservation_waitlist_events ORDER BY created_at, id`);
  return r.rows as Array<{ event: string; ruleCode: string | null }>;
}

describe.skipIf(!TEST_URL)('court waitlist on a real Postgres', () => {
  beforeAll(async () => {
    await query(FIXTURE_SQL);
    const migration = readFileSync(
      path.resolve(__dirname, '../../database/migrations/120_court_waitlist.sql'),
      'utf8'
    );
    await query(`INSERT INTO facilities (id, name) VALUES ('${CLUB}', 'Test Club')`);
    await query(migration); // applied verbatim, flag row seeded OFF
    const flag = await query(`SELECT is_enabled FROM facility_features WHERE facility_id = $1 AND feature_key = 'court_waitlist'`, [CLUB]);
    expect(flag.rows[0].is_enabled).toBe(false);

    const c = await query(
      `INSERT INTO courts (facility_id, name) VALUES ($1, 'Court 1'), ($1, 'Court 2') RETURNING id, name`,
      [CLUB]
    );
    court1 = c.rows.find((r: any) => r.name === 'Court 1').id;
    court2 = c.rows.find((r: any) => r.name === 'Court 2').id;
    for (const key of ['holder', 'ann', 'bob', 'cat', 'direct']) {
      const u = await query(`INSERT INTO users (email, full_name) VALUES ($1, $2) RETURNING id`, [`${key}@test`, key]);
      users[key] = u.rows[0].id;
    }
    __setWaitlistDepsForTests({
      policy,
      notifier,
      charger: async (req) => {
        charges.push(req);
        const userId = (await query(`SELECT user_id FROM bookings WHERE id = $1`, [req.bookingId])).rows[0].user_id;
        return chargeResultByUser[userId] ?? { ok: true, paymentIntentId: `pi_${req.waitlistEntryId}` };
      },
    });
  });

  afterAll(async () => {
    __setWaitlistDepsForTests(null);
    await closePool();
  });

  beforeEach(async () => {
    await flushWaitlistWork();
    await query(`TRUNCATE reservation_waitlist_events, reservation_waitlist, booking_participants, connect_payments, bookings CASCADE`);
    await query(
      `INSERT INTO facility_features (facility_id, feature_key, is_enabled) VALUES ($1, 'court_waitlist', true)
       ON CONFLICT (facility_id, feature_key) DO UPDATE SET is_enabled = true`,
      [CLUB]
    );
    await query(`UPDATE facilities SET waitlist_max_per_slot = 3, waitlist_allow_multiple = true WHERE id = $1`, [CLUB]);
    eligibilityByUser = {};
    planByUser = {};
    chargeResultByUser = {};
    clubNow = new Date(2026, 11, 15, 9, 0);
    eligibilityDelayMs = 0;
    realOverlapCheck = false;
    charges.length = 0;
    notices.length = 0;
  });

  // ── Normal promotion ──

  it('books the cancelled slot for the first person in line and takes them off the list', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    await addToWaitlist('bob');

    await cancel(held);
    await flushWaitlistWork();

    expect(await liveBookings()).toEqual([{ userId: users.ann, status: 'confirmed', start: '10:00' }]);
    expect(await entryStatus('ann')).toMatchObject({ status: 'promoted' });
    expect(await entryStatus('bob')).toMatchObject({ status: 'waiting' });
    expect(notices).toEqual([{ kind: 'promoted', userId: users.ann, detail: undefined }]);
    const wb = await query(`SELECT waitlist_entry_id FROM bookings WHERE user_id = $1`, [users.ann]);
    expect(wb.rows[0].waitlist_entry_id).toBeTruthy();
    expect((await events()).map((e) => e.event)).toEqual(['joined', 'joined', 'promoted']);
  });

  it('does nothing when the club has the waitlist turned off', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    await query(`UPDATE facility_features SET is_enabled = false WHERE facility_id = $1 AND feature_key = 'court_waitlist'`, [CLUB]);

    await cancel(held);
    await flushWaitlistWork();
    expect(await liveBookings()).toEqual([]);
  });

  // ── Skip: ineligible member ──

  it('skips an ineligible member, tells them why, and books the next person', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    await addToWaitlist('bob');
    eligibilityByUser[users.ann] = { ok: false, ruleCode: 'ACC-002', reason: 'You already have 2 reservations this week.' };

    await cancel(held);
    await flushWaitlistWork();

    expect(await liveBookings()).toEqual([{ userId: users.bob, status: 'confirmed', start: '10:00' }]);
    expect(await entryStatus('ann')).toEqual({ status: 'skipped', skipReason: 'You already have 2 reservations this week.' });
    expect(notices).toEqual([
      { kind: 'skipped', userId: users.ann, detail: 'You already have 2 reservations this week.' },
      { kind: 'promoted', userId: users.bob, detail: undefined },
    ]);
    expect(await events()).toContainEqual({ event: 'skipped', ruleCode: 'ACC-002' });
  });

  // ── Skip: failed payment ──

  it('charges the saved card for a paid court and confirms the booking', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    planByUser[users.ann] = prepay;

    await cancel(held);
    await flushWaitlistWork();

    expect(await liveBookings()).toEqual([{ userId: users.ann, status: 'confirmed', start: '10:00' }]);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ amountCents: 2500, platformFeeCents: 125, stripeAccountId: 'acct_test' });
    const pay = await query(`SELECT status, stripe_payment_intent_id AS pi, booking_id FROM connect_payments`);
    expect(pay.rows).toHaveLength(1);
    expect(pay.rows[0]).toMatchObject({ status: 'PAID' });
    expect(await entryStatus('ann')).toMatchObject({ status: 'promoted' });
    expect(notices).toEqual([{ kind: 'promoted', userId: users.ann, detail: '2500' }]);
  });

  it('when the charge fails, releases the hold, notifies the member, and books the next person', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    await addToWaitlist('bob');
    planByUser[users.ann] = prepay;
    planByUser[users.bob] = prepay;
    chargeResultByUser[users.ann] = { ok: false, reason: 'Your saved card was declined.' };

    await cancel(held);
    await flushWaitlistWork();

    expect(await liveBookings()).toEqual([{ userId: users.bob, status: 'confirmed', start: '10:00' }]);
    expect(await entryStatus('ann')).toEqual({ status: 'skipped', skipReason: 'Your saved card was declined.' });
    expect(await entryStatus('bob')).toMatchObject({ status: 'promoted' });
    const pays = await query(`SELECT status FROM connect_payments ORDER BY created_at`);
    expect(pays.rows.map((r: any) => r.status)).toEqual(['FAILED', 'PAID']);
    expect(notices).toEqual([
      { kind: 'skipped', userId: users.ann, detail: 'Your saved card was declined.' },
      { kind: 'promoted', userId: users.bob, detail: '2500' },
    ]);
    expect(await events()).toContainEqual({ event: 'payment_failed', ruleCode: 'PAYMENT-FAILED' });
  });

  it('skips a member with no saved card on a paid court', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    await addToWaitlist('bob');
    // The card was removed after Ann joined.
    planByUser[users.ann] = { kind: 'unavailable', ruleCode: 'NO-SAVED-CARD', reason: 'No saved card.' };

    await cancel(held);
    await flushWaitlistWork();

    expect(await liveBookings()).toEqual([{ userId: users.bob, status: 'confirmed', start: '10:00' }]);
    expect(await entryStatus('ann')).toEqual({ status: 'skipped', skipReason: 'No saved card.' });
  });

  // ── Up to the start time (no cutoff) ──

  it('a cancellation minutes before the start still books the next person', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    clubNow = new Date(2026, 11, 20, 9, 50); // 10 minutes before a 10:00 start

    await cancel(held);
    await flushWaitlistWork();

    expect(await liveBookings()).toEqual([{ userId: users.ann, status: 'confirmed', start: '10:00' }]);
    expect(await entryStatus('ann')).toMatchObject({ status: 'promoted' });
  });

  it('once the reservation has started, a freed court is not auto-booked and the line ends', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    clubNow = new Date(2026, 11, 20, 10, 0);

    await cancel(held);
    await flushWaitlistWork();

    expect(await liveBookings()).toEqual([]);
    expect(await entryStatus('ann')).toMatchObject({ status: 'expired' });
    expect(notices[0]).toMatchObject({ kind: 'ended', userId: users.ann });
  });

  it('members can join until the start time, and not after', async () => {
    await book('holder');
    clubNow = new Date(2026, 11, 20, 9, 59);
    await expect(addToWaitlist('ann')).resolves.toBeTruthy();
    clubNow = new Date(2026, 11, 20, 10, 0);
    await expect(addToWaitlist('bob')).rejects.toMatchObject({ code: 'STARTED' });
  });

  it('the sweep ends entries once the start time passes without the court opening', async () => {
    await book('holder');
    await addToWaitlist('ann');

    clubNow = new Date(2026, 11, 20, 9, 59);
    await runWaitlistSweep();
    await flushWaitlistWork();
    expect(await entryStatus('ann')).toMatchObject({ status: 'waiting' });

    clubNow = new Date(2026, 11, 20, 10, 0);
    await runWaitlistSweep();
    await flushWaitlistWork();
    expect(await entryStatus('ann')).toMatchObject({ status: 'expired' });
    expect(notices).toEqual([{ kind: 'ended', userId: users.ann, detail: 'Waitlist ended' }]);
  });

  // ── Simultaneous cancel and book ──

  it('a direct booking at the moment of cancellation never double-books: the waitlist always wins', async () => {
    // Slow the waitlist's rule check so the direct booker arrives while the
    // cancel transaction still holds the court lock.
    eligibilityDelayMs = 25;
    for (let i = 0; i < 15; i++) {
      await query(`TRUNCATE reservation_waitlist_events, reservation_waitlist, bookings CASCADE`);
      const held = await book('holder');
      await addToWaitlist('ann');

      const cancelling = cancel(held);
      await new Promise((r) => setTimeout(r, 5));
      const direct = createBooking({
        courtId: court1, userId: users.direct, facilityId: CLUB, bookingDate: DATE,
        startTime: '10:00', endTime: '11:00', durationMinutes: 60, skipRulesValidation: true, skipPaymentCheck: true,
      });
      const [, directResult] = await Promise.all([cancelling, direct]);
      await flushWaitlistWork();

      expect(directResult.success).toBe(false);
      expect(await liveBookings()).toEqual([{ userId: users.ann, status: 'confirmed', start: '10:00' }]);
    }
  });

  it('a direct booking racing a cancellation, started in either order, never double-books', async () => {
    for (let i = 0; i < 20; i++) {
      await query(`TRUNCATE reservation_waitlist_events, reservation_waitlist, bookings CASCADE`);
      const held = await book('holder');
      await addToWaitlist('ann');
      const direct = () =>
        createBooking({
          courtId: court1, userId: users.direct, facilityId: CLUB, bookingDate: DATE,
          startTime: '10:00', endTime: '11:00', durationMinutes: 60, skipRulesValidation: true, skipPaymentCheck: true,
        });
      await Promise.all(i % 2 ? [cancel(held), direct()] : [direct(), cancel(held)]);
      await flushWaitlistWork();

      const live = await liveBookings();
      expect(live).toHaveLength(1);
    }
  });

  it('two releases of the same slot at once promote exactly one person', async () => {
    for (let i = 0; i < 10; i++) {
      await query(`TRUNCATE reservation_waitlist_events, reservation_waitlist, bookings CASCADE`);
      const held = await book('holder');
      await addToWaitlist('ann');
      await addToWaitlist('bob');
      await query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [held]);
      const slot = { facilityId: CLUB, courtId: court1, bookingDate: DATE, startTime: '10:00:00', endTime: '11:00:00' };
      await Promise.all([promoteFreedSlot(slot), promoteFreedSlot(slot), runWaitlistSweep()]);
      await flushWaitlistWork();

      expect(await liveBookings()).toEqual([{ userId: users.ann, status: 'confirmed', start: '10:00' }]);
      expect(await entryStatus('bob')).toMatchObject({ status: 'waiting' });
    }
  });

  it('a member waiting on two courts at the same time is booked once when both free up together', async () => {
    realOverlapCheck = true;
    const h1 = await book('holder', court1);
    const h2 = await book('bob', court2);
    await addToWaitlist('ann', court1);
    await addToWaitlist('ann', court2);

    await Promise.all([cancel(h1), cancel(h2)]);
    await flushWaitlistWork();

    const annBookings = await query(`SELECT court_id FROM bookings WHERE user_id = $1 AND status <> 'cancelled'`, [users.ann]);
    expect(annBookings.rows).toHaveLength(1);
    const statuses = [(await entryStatus('ann', court1))!.status, (await entryStatus('ann', court2))!.status].sort();
    expect(statuses).toEqual(['promoted', 'skipped']);
  });

  // ── Joining ──

  it('join rules: slot must be taken, not by you, not twice, and not over the limit', async () => {
    await expect(addToWaitlist('ann')).rejects.toMatchObject({ code: 'SLOT_OPEN' });

    await book('holder');
    await expect(addToWaitlist('holder')).rejects.toMatchObject({ code: 'ALREADY_HOLDER' });

    await addToWaitlist('ann');
    await expect(addToWaitlist('ann')).rejects.toMatchObject({ code: 'ALREADY_WAITING' });

    await query(`UPDATE facilities SET waitlist_max_per_slot = 2 WHERE id = $1`, [CLUB]);
    await addToWaitlist('bob');
    await expect(addToWaitlist('cat')).rejects.toMatchObject({ code: 'FULL' });
  });

  it('refuses to join when the member could not book it now', async () => {
    await book('holder');
    eligibilityByUser[users.ann] = { ok: false, ruleCode: 'ACC-009', reason: 'Your account is locked after 3 strikes.' };
    const err = await addToWaitlist('ann').catch((e) => e);
    expect(err).toBeInstanceOf(WaitlistError);
    expect(err.message).toBe('Your account is locked after 3 strikes.');
  });

  it('one waitlist at a time when the club says so', async () => {
    await book('holder', court1);
    await book('holder', court2, '12:00', '13:00');
    await query(`UPDATE facilities SET waitlist_allow_multiple = false WHERE id = $1`, [CLUB]);
    await addToWaitlist('ann', court1);
    await expect(addToWaitlist('ann', court2, '12:00', '13:00')).rejects.toMatchObject({ code: 'ONE_AT_A_TIME' });
  });

  it('shows position and lets a member leave; the next person moves up', async () => {
    const held = await book('holder');
    const a = await addToWaitlist('ann');
    const b = await addToWaitlist('bob');
    expect([a.position, b.position, b.waitingCount]).toEqual([1, 2, 2]);

    await leaveWaitlist(users.ann, a.id);
    await cancel(held);
    await flushWaitlistWork();
    expect(await liveBookings()).toEqual([{ userId: users.bob, status: 'confirmed', start: '10:00' }]);
    expect(await entryStatus('ann')).toMatchObject({ status: 'left' });
  });

  it('the sweep books a slot that was freed by a path that did not report it', async () => {
    const held = await book('holder');
    await addToWaitlist('ann');
    await query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [held]);

    await runWaitlistSweep();
    await flushWaitlistWork();
    expect(await liveBookings()).toEqual([{ userId: users.ann, status: 'confirmed', start: '10:00' }]);
  });
});
