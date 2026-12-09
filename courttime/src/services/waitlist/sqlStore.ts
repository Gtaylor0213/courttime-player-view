/**
 * Postgres implementation of PromotionStore, bound to one transaction's client.
 *
 * Courts are locked per "court tree": a parent court and all of its split
 * courts. Booking the parent conflicts with any split court and vice versa,
 * so the whole tree is locked (ordered by id, so two promotions can't
 * deadlock) before any availability is read.
 */

import type { PoolClient } from 'pg';
import type { FreedSlot, PromotionStore, SkipEvent, WaitlistEntryRow } from './promotionEngine';

export const ENTRY_COLUMNS = `
  w.id,
  w.facility_id AS "facilityId",
  w.court_id AS "courtId",
  w.user_id AS "userId",
  TO_CHAR(w.booking_date, 'YYYY-MM-DD') AS "bookingDate",
  TO_CHAR(w.start_time, 'HH24:MI:SS') AS "startTime",
  TO_CHAR(w.end_time, 'HH24:MI:SS') AS "endTime",
  w.duration_minutes AS "durationMinutes",
  w.booking_type AS "bookingType",
  w.status,
  w.created_at AS "createdAt"`;

/** Courts in the same tree as $1: its root (parent, or itself) and every split court of that root. */
const COURT_TREE_SQL = `
  SELECT c.id FROM courts c
  WHERE c.id = COALESCE((SELECT parent_court_id FROM courts WHERE id = $1), $1)
     OR c.parent_court_id = COALESCE((SELECT parent_court_id FROM courts WHERE id = $1), $1)`;

/**
 * Live bookings that block a window on court $1: on the court itself, its
 * parent, or its own split courts (siblings of a split court don't conflict,
 * matching check_split_court_availability).
 */
export const BLOCKING_BOOKINGS_SQL = `
  SELECT b.id, b.user_id AS "userId", b.court_id AS "courtId"
  FROM bookings b
  WHERE b.status <> 'cancelled'
    AND b.booking_date = $2::date
    AND b.start_time < $4::time
    AND b.end_time > $3::time
    AND (
      b.court_id = $1
      OR b.court_id = (SELECT parent_court_id FROM courts WHERE id = $1)
      OR b.court_id IN (SELECT id FROM courts WHERE parent_court_id = $1)
    )`;

/** A pool client or the module-level query helper. */
export type Queryable = { query: (text: string, params?: any[]) => Promise<any> };

export async function logWaitlistEvent(
  client: Queryable,
  params: {
    waitlistId: string;
    facilityId: string;
    event: 'joined' | 'left' | 'removed_by_admin' | 'promoted' | 'skipped' | 'payment_failed' | 'expired';
    reason?: string | null;
    ruleCode?: string | null;
    bookingId?: string | null;
    actorUserId?: string | null;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO reservation_waitlist_events
       (waitlist_id, facility_id, event, reason, rule_code, booking_id, actor_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      params.waitlistId,
      params.facilityId,
      params.event,
      params.reason ?? null,
      params.ruleCode ?? null,
      params.bookingId ?? null,
      params.actorUserId ?? null,
    ]
  );
}

export async function lockCourtTree(client: Queryable, courtId: string): Promise<void> {
  await client.query(
    `SELECT id FROM courts WHERE id IN (${COURT_TREE_SQL}) ORDER BY id FOR UPDATE`,
    [courtId]
  );
}

export function createSqlPromotionStore(client: PoolClient): PromotionStore {
  return {
    async lockCourts(slot: FreedSlot) {
      await lockCourtTree(client, slot.courtId);
    },

    async listCandidates(slot: FreedSlot) {
      const r = await client.query(
        `SELECT ${ENTRY_COLUMNS}
         FROM reservation_waitlist w
         WHERE w.status = 'waiting'
           AND w.facility_id = $5
           AND w.court_id IN (${COURT_TREE_SQL})
           AND w.booking_date = $2::date
           AND w.start_time < $4::time
           AND w.end_time > $3::time
         ORDER BY w.created_at, w.id
         FOR UPDATE OF w`,
        [slot.courtId, slot.bookingDate, slot.startTime, slot.endTime, slot.facilityId]
      );
      return r.rows as WaitlistEntryRow[];
    },

    async isWindowFree(entry: WaitlistEntryRow) {
      const r = await client.query(`${BLOCKING_BOOKINGS_SQL} LIMIT 1`, [
        entry.courtId,
        entry.bookingDate,
        entry.startTime,
        entry.endTime,
      ]);
      return r.rows.length === 0;
    },

    async lockMember(userId: string, facilityId: string) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `court-waitlist-member:${facilityId}:${userId}`,
      ]);
    },

    async insertBooking(entry, opts) {
      const r = await client.query(
        `INSERT INTO bookings (
           court_id, user_id, facility_id, booking_date, start_time, end_time,
           duration_minutes, booking_type, status, is_prime_time, settlement_status,
           payment_mode, waitlist_entry_id
         )
         VALUES ($1, $2, $3, $4::date, $5::time, $6::time, $7, $8, $9, $10, $11, 'single_payer', $12)
         RETURNING id`,
        [
          entry.courtId,
          entry.userId,
          entry.facilityId,
          entry.bookingDate,
          entry.startTime,
          entry.endTime,
          entry.durationMinutes,
          entry.bookingType,
          opts.status,
          opts.isPrimeTime,
          opts.settlement,
          entry.id,
        ]
      );
      const bookingId = r.rows[0].id as string;
      if (opts.settlement === 'unsettled') {
        // Same as seedBookingOwnerParticipant, but on this transaction's client.
        await client.query(
          `INSERT INTO booking_participants (booking_id, user_id, added_by)
           VALUES ($1, $2, $2)
           ON CONFLICT (booking_id, user_id) DO NOTHING`,
          [bookingId, entry.userId]
        );
      }
      return bookingId;
    },

    async markPromoted(entry, bookingId, opts) {
      await client.query(
        `UPDATE reservation_waitlist
         SET status = $2::varchar,
             promoted_booking_id = $3,
             promoted_at = NOW(),
             resolved_at = CASE WHEN $2::varchar = 'promoted' THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE id = $1`,
        [entry.id, opts.holding ? 'promoting' : 'promoted', bookingId]
      );
      if (!opts.holding) {
        await logWaitlistEvent(client, {
          waitlistId: entry.id,
          facilityId: entry.facilityId,
          event: 'promoted',
          bookingId,
        });
      }
    },

    async markSkipped(entry, reason: string, ruleCode: string, event: SkipEvent) {
      await client.query(
        `UPDATE reservation_waitlist
         SET status = 'skipped', skip_reason = $2, skip_rule_code = $3,
             resolved_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [entry.id, reason, ruleCode]
      );
      await logWaitlistEvent(client, {
        waitlistId: entry.id,
        facilityId: entry.facilityId,
        event,
        reason,
        ruleCode,
      });
    },

    async markExpired(entry, reason: string) {
      await client.query(
        `UPDATE reservation_waitlist
         SET status = 'expired', skip_reason = $2, skip_rule_code = 'WAITLIST-STARTED',
             resolved_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [entry.id, reason]
      );
      await logWaitlistEvent(client, {
        waitlistId: entry.id,
        facilityId: entry.facilityId,
        event: 'expired',
        reason,
        ruleCode: 'WAITLIST-STARTED',
      });
    },
  };
}
