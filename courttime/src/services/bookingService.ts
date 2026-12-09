import { query, transaction } from '../database/connection';
import {
  rulesEngine,
  EvaluationResult,
  RuleResult,
  BookingRequest,
  ProvisionalBookingSlice
} from './rulesEngine';
import {
  parseStoredFacilityBookingRules,
  resolveDailyIndividualFromBookingRules,
  resolveWeeklyIndividualFromBookingRules,
  resolveDailyHouseholdFromBookingRules,
  resolveWeeklyHouseholdFromBookingRules
} from './rulesEngine/RuleContext';
import type { FacilityRuleConfig } from './rulesEngine/types';
import { sendStrikeIssuedEmail, sendLockoutEmail } from './emailService';
import { notificationService } from './notificationService';
import { buildTermsAcceptanceBookingBlocker } from './termsService';
import { buildGeneralRulesAcceptanceBookingBlocker } from './generalRulesService';
import { buildCourtWaiverBookingBlocker } from './courtWaiverService';
import { isFacilityAdmin as isFacilityAdminBroad } from './memberService';
import {
  seedBookingOwnerParticipant,
  shouldUsePostPlaySettlement,
} from './bookingSettlementService';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';
import { normalizeWeekdays } from '../../shared/utils/recurrence';
import { isFeatureEnabled } from './featureFlagService';
import { loadCourtPaymentSettings, computeBookingFeeTotalCents } from './courtPaymentSettings';

/**
 * Serialize booking creates per user + facility so concurrent multi-court POSTs
 * (e.g. Promise.all from Quick Reserve) each see prior rows after commits.
 */
const bookingCreationTail = new Map<string, Promise<unknown>>();

function enqueueBookingCreation<T>(
  userId: string,
  facilityId: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = `${userId}:${facilityId}`;
  const prev = bookingCreationTail.get(key) ?? Promise.resolve();
  const run = prev.then(() => fn());
  bookingCreationTail.set(key, run.then(() => undefined, () => undefined));
  return run;
}

function mondayWeekBoundsYmd(bookingDateYmd: string): { weekStart: string; weekEnd: string } {
  const [wy, wm, wd] = bookingDateYmd.split('-').map(Number);
  const weekStartDate = new Date(wy, wm - 1, wd, 12, 0, 0, 0);
  const dow = weekStartDate.getDay();
  const diffToMonday = dow === 0 ? -6 : 1 - dow;
  weekStartDate.setDate(weekStartDate.getDate() + diffToMonday);
  weekStartDate.setHours(0, 0, 0, 0);
  const weekEndDate = new Date(weekStartDate);
  weekEndDate.setDate(weekStartDate.getDate() + 6);
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { weekStart: fmt(weekStartDate), weekEnd: fmt(weekEndDate) };
}

async function isFacilityAdminUser(userId: string, facilityId: string): Promise<boolean> {
  const result = await query(
    `SELECT
       COALESCE(
         (
           SELECT fm.is_facility_admin
           FROM facility_memberships fm
           WHERE fm.user_id = $1 AND fm.facility_id = $2
           LIMIT 1
         ),
         false
       ) OR EXISTS(
         SELECT 1
         FROM facility_admins fa
         WHERE fa.user_id = $1
           AND fa.facility_id = $2
           AND fa.status = 'active'
       ) AS "isFacilityAdmin"`,
    [userId, facilityId]
  );
  return !!result.rows[0]?.isFacilityAdmin;
}

/** Sub-admins are exempt from booking rules (like facility admins) but have no other admin access. */
async function isSubAdminUser(userId: string, facilityId: string): Promise<boolean> {
  const result = await query(
    `SELECT COALESCE(is_sub_admin, false) AS "isSubAdmin"
     FROM facility_memberships
     WHERE user_id = $1 AND facility_id = $2
     LIMIT 1`,
    [userId, facilityId]
  );
  return !!result.rows[0]?.isSubAdmin;
}

/** Provisional slices not yet persisted (avoids double-count with DB after sequential creates). */
async function countProvisionalsNotInDb(
  userId: string,
  facilityId: string,
  prov: ProvisionalBookingSlice[],
  predicate: (p: ProvisionalBookingSlice) => boolean
): Promise<number> {
  const relevant = prov.filter(predicate);
  let n = 0;
  for (const p of relevant) {
    const r = await query(
      `SELECT 1 FROM bookings
       WHERE user_id = $1 AND facility_id = $2 AND booking_date = $3::date
         AND court_id = $4 AND start_time = $5 AND end_time = $6
         AND status != 'cancelled'
       LIMIT 1`,
      [userId, facilityId, p.bookingDate, p.courtId, p.startTime, p.endTime]
    );
    if (r.rows.length === 0) n++;
  }
  return n;
}

/**
 * DB-backed caps from facilities.booking_rules (safety net if the rules engine path misses limits).
 */
async function assertHardBookingRuleCaps(bookingData: {
  userId: string;
  facilityId: string;
  bookingDate: string;
  provisionalSameRequestBookings?: ProvisionalBookingSlice[];
  excludeBookingId?: string;
}): Promise<BookingResult | null> {
  const facRow = await query(
    `SELECT booking_rules AS "bookingRules" FROM facilities WHERE id = $1`,
    [bookingData.facilityId]
  );
  const { bookingRulesRaw, simplifiedBookingRules } = parseStoredFacilityBookingRules(
    facRow.rows[0]?.bookingRules
  );
  if (await isFacilityAdminUser(bookingData.userId, bookingData.facilityId)) {
    return null;
  }
  if (await isSubAdminUser(bookingData.userId, bookingData.facilityId)) {
    return null;
  }

  let acc002ForCaps: FacilityRuleConfig[] | undefined;
  try {
    const acc002Res = await query(
      `SELECT frc.rule_config AS "ruleConfig"
       FROM facility_rule_configs frc
       INNER JOIN booking_rule_definitions brd ON brd.id = frc.rule_definition_id
       WHERE frc.facility_id = $1 AND brd.rule_code = 'ACC-002' AND frc.is_enabled = true
       LIMIT 1`,
      [bookingData.facilityId]
    );
    if (acc002Res.rows.length > 0) {
      const rc = acc002Res.rows[0].ruleConfig;
      acc002ForCaps = [
        {
          id: '',
          facilityId: bookingData.facilityId,
          ruleDefinitionId: '',
          ruleCode: 'ACC-002',
          ruleCategory: 'account',
          ruleName: 'Max Reservations Per Week',
          ruleConfig: typeof rc === 'string' ? JSON.parse(rc) : rc,
          isEnabled: true,
          priority: 0
        }
      ];
    }
  } catch {
    acc002ForCaps = undefined;
  }

  const facilityLike = { bookingRulesRaw, simplifiedBookingRules, rules: acc002ForCaps };
  const prov = bookingData.provisionalSameRequestBookings ?? [];
  const day = bookingData.bookingDate;
  const { weekStart, weekEnd } = mondayWeekBoundsYmd(bookingData.bookingDate);
  const provInWeek = await countProvisionalsNotInDb(
    bookingData.userId,
    bookingData.facilityId,
    prov,
    (p) => p.bookingDate >= weekStart && p.bookingDate <= weekEnd
  );

  const excludeId = bookingData.excludeBookingId || null;

  const userWeekRes = await query(
    `SELECT COUNT(*)::int AS c FROM bookings
     WHERE user_id = $1 AND facility_id = $2
       AND booking_date >= $3::date AND booking_date <= $4::date
       AND status != 'cancelled'
       AND ($5::uuid IS NULL OR id != $5)`,
    [bookingData.userId, bookingData.facilityId, weekStart, weekEnd, excludeId]
  );
  const userWeekCount = Number(userWeekRes.rows[0]?.c ?? 0) + provInWeek;

  const provisionalForDay = await countProvisionalsNotInDb(
    bookingData.userId,
    bookingData.facilityId,
    prov,
    (p) => p.bookingDate === day
  );

  const userDayRes = await query(
    `SELECT COUNT(*)::int AS c FROM bookings
     WHERE user_id = $1 AND facility_id = $2 AND booking_date = $3::date AND status != 'cancelled'
       AND ($4::uuid IS NULL OR id != $4)`,
    [bookingData.userId, bookingData.facilityId, day, excludeId]
  );
  const userDayCount = Number(userDayRes.rows[0]?.c ?? 0) + provisionalForDay;

  const dailyInd = resolveDailyIndividualFromBookingRules(facilityLike);
  if (dailyInd.enabled && dailyInd.limit > 0 && userDayCount >= dailyInd.limit) {
    const v = {
      ruleCode: 'SIMPLE-DAY-USER',
      ruleName: 'Courts Per Day (Individual)',
      passed: false as const,
      severity: 'error' as const,
      message: `You have reached your daily booking limit of ${dailyInd.limit}`
    };
    return {
      success: false,
      error: v.message,
      ruleViolations: [v],
      warnings: [],
      isPrimeTime: false
    };
  }

  const weeklyInd = resolveWeeklyIndividualFromBookingRules(facilityLike);
  if (weeklyInd.enabled && weeklyInd.limit > 0 && userWeekCount >= weeklyInd.limit) {
    const v = {
      ruleCode: 'SIMPLE-WEEK-USER',
      ruleName: 'Courts Per Week (Individual)',
      passed: false as const,
      severity: 'error' as const,
      message: `You have reached your weekly booking limit of ${weeklyInd.limit}`
    };
    return {
      success: false,
      error: v.message,
      ruleViolations: [v],
      warnings: [],
      isPrimeTime: false
    };
  }

  const hh = await query(
    `SELECT hg.id AS id FROM household_groups hg
     INNER JOIN household_members hm ON hm.household_id = hg.id
     WHERE hm.user_id = $1 AND hg.facility_id = $2
     LIMIT 1`,
    [bookingData.userId, bookingData.facilityId]
  );
  const householdId = hh.rows[0]?.id as string | undefined;

  const dailyHh = resolveDailyHouseholdFromBookingRules(facilityLike);
  const weeklyHh = resolveWeeklyHouseholdFromBookingRules(facilityLike);

  if (householdId) {
    const hhDayRes = await query(
      `SELECT COUNT(*)::int AS c FROM bookings b
       INNER JOIN household_members hm ON b.user_id = hm.user_id
       WHERE hm.household_id = $1 AND b.facility_id = $2
         AND b.booking_date = $3::date AND b.status != 'cancelled'
         AND ($4::uuid IS NULL OR b.id != $4)`,
      [householdId, bookingData.facilityId, day, excludeId]
    );
    const householdDayCount = Number(hhDayRes.rows[0]?.c ?? 0) + provisionalForDay;

    if (dailyHh.enabled && dailyHh.limit > 0 && householdDayCount >= dailyHh.limit) {
      const v = {
        ruleCode: 'SIMPLE-DAY-HOUSEHOLD',
        ruleName: 'Courts Per Day (Household)',
        passed: false as const,
        severity: 'error' as const,
        message: `Your household has reached its daily booking limit of ${dailyHh.limit}`
      };
      return {
        success: false,
        error: v.message,
        ruleViolations: [v],
        warnings: [],
        isPrimeTime: false
      };
    }

    const hhWeekRes = await query(
      `SELECT COUNT(*)::int AS c FROM bookings b
       INNER JOIN household_members hm ON b.user_id = hm.user_id
       WHERE hm.household_id = $1 AND b.facility_id = $2
         AND b.booking_date >= $3::date AND b.booking_date <= $4::date
         AND b.status != 'cancelled'
         AND ($5::uuid IS NULL OR b.id != $5)`,
      [householdId, bookingData.facilityId, weekStart, weekEnd, excludeId]
    );
    const householdWeekCount = Number(hhWeekRes.rows[0]?.c ?? 0) + provInWeek;

    if (weeklyHh.enabled && weeklyHh.limit > 0 && householdWeekCount >= weeklyHh.limit) {
      const v = {
        ruleCode: 'SIMPLE-WEEK-HOUSEHOLD',
        ruleName: 'Courts Per Week (Household)',
        passed: false as const,
        severity: 'error' as const,
        message: `Your household has reached its weekly booking limit of ${weeklyHh.limit}`
      };
      return {
        success: false,
        error: v.message,
        ruleViolations: [v],
        warnings: [],
        isPrimeTime: false
      };
    }
  } else if (dailyHh.enabled || weeklyHh.enabled) {
    // Household limits are configured but this user is not in household_groups yet:
    // enforce against this member only so caps are not silently ignored.
    if (dailyHh.enabled && dailyHh.limit > 0 && userDayCount >= dailyHh.limit) {
      const v = {
        ruleCode: 'SIMPLE-DAY-HOUSEHOLD',
        ruleName: 'Courts Per Day (Household)',
        passed: false as const,
        severity: 'error' as const,
        message: `Your household has reached its daily booking limit of ${dailyHh.limit}. Add members under Households to share this cap across everyone at your address.`
      };
      return {
        success: false,
        error: v.message,
        ruleViolations: [v],
        warnings: [],
        isPrimeTime: false
      };
    }
    if (weeklyHh.enabled && weeklyHh.limit > 0 && userWeekCount >= weeklyHh.limit) {
      const v = {
        ruleCode: 'SIMPLE-WEEK-HOUSEHOLD',
        ruleName: 'Courts Per Week (Household)',
        passed: false as const,
        severity: 'error' as const,
        message: `Your household has reached its weekly booking limit of ${weeklyHh.limit}. Add members under Households to share this cap across everyone at your address.`
      };
      return {
        success: false,
        error: v.message,
        ruleViolations: [v],
        warnings: [],
        isPrimeTime: false
      };
    }
  }

  return null;
}

export interface Booking {
  id: string;
  seriesId?: string | null;
  courtId: string;
  userId: string;
  facilityId: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  status: 'confirmed' | 'pending' | 'cancelled' | 'completed';
  settlementStatus?:
    | 'not_applicable'
    | 'unsettled'
    | 'settling'
    | 'settled'
    | 'cancelled_unpaid';
  bookingType?: string;
  notes?: string;
  /** Member claimed the ball machine on this booking. */
  addBallMachine?: boolean;
  /** Non-null when a St. Marlow pass covered the machine, so no hourly fee applies. */
  ballMachinePassId?: string | null;
  /** Which named machine was claimed; null when the facility has no named machines configured. */
  ballMachineId?: string | null;
  paymentMode?: 'single_payer' | 'split';
  paymentDeadlineAt?: string | null;
  /** General capacity for this booking (e.g. 4 for a padel court). */
  maxPlayers?: number | null;
  /** Host is advertising open spots on this booking to other club members. */
  openToMembers?: boolean;
  /** Non-null when this booking was created as part of a Padel Social Play session. */
  padelSessionId?: string | null;
  createdAt: string;
  updatedAt: string;
  /** Non-null when an admin/staff member created this booking on someone else's behalf. */
  bookedByStaffId?: string | null;
  /** Guest's actual name for a walk-in booking (user_id is the booking admin, not the guest). */
  walkInName?: string | null;
  // Joined data
  courtName?: string;
  userName?: string;
  userEmail?: string;
  bookedByStaffName?: string | null;
}

/**
 * Get bookings for a specific facility and date
 */
export async function getBookingsByFacilityAndDate(
  facilityId: string,
  bookingDate: string
): Promise<Booking[]> {
  try {
    const result = await query(
      `SELECT
        b.id,
        b.series_id as "seriesId",
        b.court_id as "courtId",
        b.user_id as "userId",
        b.facility_id as "facilityId",
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time as "startTime",
        b.end_time as "endTime",
        b.duration_minutes as "durationMinutes",
        b.status,
        b.settlement_status as "settlementStatus",
        b.payment_mode as "paymentMode",
        b.front_desk_amount_due_cents as "frontDeskAmountDueCents",
        b.front_desk_collected_at as "frontDeskCollectedAt",
        b.booking_type as "bookingType",
        b.notes,
        COALESCE(b.add_ball_machine, false) as "addBallMachine",
        b.ball_machine_pass_id as "ballMachinePassId",
        b.ball_machine_id as "ballMachineId",
        b.bulletin_post_id as "bulletinPostId",
        b.created_at as "createdAt",
        b.updated_at as "updatedAt",
        b.booked_by_staff_id as "bookedByStaffId",
        b.walk_in_name as "walkInName",
        c.name as "courtName",
        u.full_name as "userName",
        u.email as "userEmail",
        staff.full_name as "bookedByStaffName"
      FROM bookings b
      JOIN courts c ON b.court_id = c.id
      JOIN users u ON b.user_id = u.id
      LEFT JOIN users staff ON b.booked_by_staff_id = staff.id
      WHERE b.facility_id = $1
        AND b.booking_date = $2
        AND b.status != 'cancelled'
      ORDER BY b.start_time`,
      [facilityId, bookingDate]
    );

    return result.rows;
  } catch (error) {
    console.error('Error fetching bookings:', error);
    return [];
  }
}

export async function getBookingsByFacilityAndDateRange(
  facilityId: string,
  startDate: string,
  endDate: string
): Promise<Booking[]> {
  try {
    const result = await query(
      `SELECT
        b.id,
        b.series_id as "seriesId",
        b.court_id as "courtId",
        b.user_id as "userId",
        b.facility_id as "facilityId",
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time as "startTime",
        b.end_time as "endTime",
        b.duration_minutes as "durationMinutes",
        b.status,
        b.settlement_status as "settlementStatus",
        b.payment_mode as "paymentMode",
        b.front_desk_amount_due_cents as "frontDeskAmountDueCents",
        b.front_desk_collected_at as "frontDeskCollectedAt",
        b.booking_type as "bookingType",
        b.notes,
        COALESCE(b.add_ball_machine, false) as "addBallMachine",
        b.ball_machine_pass_id as "ballMachinePassId",
        b.ball_machine_id as "ballMachineId",
        b.bulletin_post_id as "bulletinPostId",
        b.created_at as "createdAt",
        b.updated_at as "updatedAt",
        b.booked_by_staff_id as "bookedByStaffId",
        b.walk_in_name as "walkInName",
        c.name as "courtName",
        u.full_name as "userName",
        u.email as "userEmail",
        staff.full_name as "bookedByStaffName"
      FROM bookings b
      JOIN courts c ON b.court_id = c.id
      JOIN users u ON b.user_id = u.id
      LEFT JOIN users staff ON b.booked_by_staff_id = staff.id
      WHERE b.facility_id = $1
        AND b.booking_date >= $2
        AND b.booking_date <= $3
        AND b.status != 'cancelled'
      ORDER BY b.booking_date, b.start_time`,
      [facilityId, startDate, endDate]
    );

    return result.rows;
  } catch (error) {
    console.error('Error fetching bookings by range:', error);
    return [];
  }
}

/**
 * Get bookings for a specific court and date
 */
export async function getBookingsByCourtAndDate(
  courtId: string,
  bookingDate: string
): Promise<Booking[]> {
  try {
    const result = await query(
      `SELECT
        b.id,
        b.series_id as "seriesId",
        b.court_id as "courtId",
        b.user_id as "userId",
        b.facility_id as "facilityId",
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time as "startTime",
        b.end_time as "endTime",
        b.duration_minutes as "durationMinutes",
        b.status,
        b.settlement_status as "settlementStatus",
        b.payment_mode as "paymentMode",
        b.front_desk_amount_due_cents as "frontDeskAmountDueCents",
        b.front_desk_collected_at as "frontDeskCollectedAt",
        b.booking_type as "bookingType",
        b.notes,
        COALESCE(b.add_ball_machine, false) as "addBallMachine",
        b.ball_machine_pass_id as "ballMachinePassId",
        b.ball_machine_id as "ballMachineId",
        b.created_at as "createdAt",
        b.updated_at as "updatedAt",
        c.name as "courtName",
        u.full_name as "userName",
        u.email as "userEmail"
      FROM bookings b
      JOIN courts c ON b.court_id = c.id
      JOIN users u ON b.user_id = u.id
      WHERE b.court_id = $1
        AND b.booking_date = $2
        AND b.status != 'cancelled'
      ORDER BY b.start_time`,
      [courtId, bookingDate]
    );

    return result.rows;
  } catch (error) {
    console.error('Error fetching bookings:', error);
    return [];
  }
}

/**
 * Get bookings for a specific user
 */
export async function getBookingsByUser(
  userId: string,
  upcoming: boolean = true
): Promise<Booking[]> {
  try {
    const query_text = upcoming
      ? `SELECT
          b.id,
          b.series_id as "seriesId",
          b.court_id as "courtId",
          b.user_id as "userId",
          b.facility_id as "facilityId",
          TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
          b.start_time as "startTime",
          b.end_time as "endTime",
          b.duration_minutes as "durationMinutes",
          b.status,
          b.settlement_status as "settlementStatus",
          b.payment_mode as "paymentMode",
          b.front_desk_amount_due_cents as "frontDeskAmountDueCents",
          b.front_desk_collected_at as "frontDeskCollectedAt",
          b.booking_type as "bookingType",
          b.notes,
          COALESCE(b.add_ball_machine, false) as "addBallMachine",
          b.ball_machine_pass_id as "ballMachinePassId",
          b.ball_machine_id as "ballMachineId",
          b.max_players as "maxPlayers",
          COALESCE(b.open_to_members, false) as "openToMembers",
          b.created_at as "createdAt",
          b.updated_at as "updatedAt",
          c.name as "courtName",
          f.name as "facilityName"
        FROM bookings b
        JOIN courts c ON b.court_id = c.id
        JOIN facilities f ON b.facility_id = f.id
        WHERE (b.user_id = $1 OR EXISTS (
          SELECT 1 FROM booking_participants bp
           WHERE bp.booking_id = b.id AND bp.user_id = $1
        ))
          AND (b.booking_date > CURRENT_DATE
               OR (b.booking_date = CURRENT_DATE AND b.end_time > CURRENT_TIME))
          AND b.status != 'cancelled'
        ORDER BY b.booking_date, b.start_time`
      : `SELECT
          b.id,
          b.series_id as "seriesId",
          b.court_id as "courtId",
          b.user_id as "userId",
          b.facility_id as "facilityId",
          TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
          b.start_time as "startTime",
          b.end_time as "endTime",
          b.duration_minutes as "durationMinutes",
          b.status,
          b.settlement_status as "settlementStatus",
          b.payment_mode as "paymentMode",
          b.front_desk_amount_due_cents as "frontDeskAmountDueCents",
          b.front_desk_collected_at as "frontDeskCollectedAt",
          b.booking_type as "bookingType",
          b.notes,
          COALESCE(b.add_ball_machine, false) as "addBallMachine",
          b.ball_machine_pass_id as "ballMachinePassId",
          b.ball_machine_id as "ballMachineId",
          b.max_players as "maxPlayers",
          COALESCE(b.open_to_members, false) as "openToMembers",
          b.created_at as "createdAt",
          b.updated_at as "updatedAt",
          c.name as "courtName",
          f.name as "facilityName"
        FROM bookings b
        JOIN courts c ON b.court_id = c.id
        JOIN facilities f ON b.facility_id = f.id
        WHERE (b.user_id = $1 OR EXISTS (
          SELECT 1 FROM booking_participants bp
           WHERE bp.booking_id = b.id AND bp.user_id = $1
        ))
          AND (b.booking_date < CURRENT_DATE
               OR (b.booking_date = CURRENT_DATE AND b.end_time <= CURRENT_TIME))
          AND b.status != 'cancelled'
        ORDER BY b.booking_date DESC, b.start_time DESC`;

    const result = await query(query_text, [userId]);
    return result.rows;
  } catch (error) {
    console.error('Error fetching user bookings:', error);
    return [];
  }
}

/**
 * Extended booking result with rule information
 */
export interface BookingResult {
  success: boolean;
  booking?: Booking;
  error?: string;
  ruleViolations?: RuleResult[];
  warnings?: RuleResult[];
  isPrimeTime?: boolean;
  requiresPayment?: boolean;
  checkoutUrl?: string;
}

export type PendingCourtBookingPayload = {
  courtId: string;
  userId: string;
  facilityId: string;
  seriesId?: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  bookingType?: string;
  activityType?: string;
  notes?: string;
  isPrimeTime?: boolean;
  bringGuest?: boolean;
  guestNames?: string[];
  addBallMachine?: boolean;
  /** Set when a St. Marlow ball machine pass already covers the machine for this booking. */
  ballMachinePassId?: string | null;
  /** The specific machine resolved pre-payment; null when the facility has no named machines. */
  ballMachineId?: string | null;
};

function sameMemberId(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function normalizeTimeForDb(time: string): string {
  const part = time.includes('T') ? time.split('T')[1]! : time;
  const m = part.trim().match(/(\d{1,2}):(\d{2})/);
  if (!m) return time;
  return `${m[1].padStart(2, '0')}:${m[2]}:00`;
}

/** Parse pending_booking JSONB from connect_payments (camelCase or legacy snake_case). */
export function parsePendingCourtBooking(raw: unknown): PendingCourtBookingPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const courtId = String(r.courtId ?? r.court_id ?? '');
  const userId = String(r.userId ?? r.user_id ?? '');
  const facilityId = String(r.facilityId ?? r.facility_id ?? '');
  const bookingDate = String(r.bookingDate ?? r.booking_date ?? '').slice(0, 10);
  const startTime = normalizeTimeForDb(String(r.startTime ?? r.start_time ?? ''));
  const endTime = normalizeTimeForDb(String(r.endTime ?? r.end_time ?? ''));
  let durationMinutes = Number(r.durationMinutes ?? r.duration_minutes ?? 0);
  if (!durationMinutes && startTime && endTime) {
    const [sh, sm] = startTime.split(':').map(Number);
    const [eh, em] = endTime.split(':').map(Number);
    durationMinutes = eh * 60 + em - (sh * 60 + sm);
  }
  if (!courtId || !userId || !facilityId || !bookingDate || !startTime || !endTime) return null;
  return {
    courtId,
    userId,
    facilityId,
    bookingDate,
    startTime,
    endTime,
    durationMinutes: durationMinutes > 0 ? durationMinutes : 30,
    seriesId: r.seriesId ? String(r.seriesId) : undefined,
    bookingType: r.bookingType ? String(r.bookingType) : undefined,
    activityType: r.activityType ? String(r.activityType) : undefined,
    notes: r.notes ? String(r.notes) : undefined,
    isPrimeTime: r.isPrimeTime === true || r.is_prime_time === true,
    bringGuest: r.bringGuest === true || r.bring_guest === true,
    guestNames: Array.isArray(r.guestNames)
      ? r.guestNames.map(String)
      : Array.isArray(r.guest_names)
        ? (r.guest_names as unknown[]).map(String)
        : undefined,
    addBallMachine: r.addBallMachine === true || r.add_ball_machine === true,
    ballMachinePassId: r.ballMachinePassId
      ? String(r.ballMachinePassId)
      : r.ball_machine_pass_id
        ? String(r.ball_machine_pass_id)
        : null,
    ballMachineId: r.ballMachineId
      ? String(r.ballMachineId)
      : r.ball_machine_id
        ? String(r.ball_machine_id)
        : null,
  };
}

export interface RecurringSeriesRequest {
  userId: string;
  bookedByStaffId?: string | null;
  walkInName?: string | null;
  facilityId: string;
  bookingType?: string;
  notes?: string;
  /** Book the non-conflicting instances and skip the ones that conflict. */
  skipConflicts?: boolean;
  /** Facility admins/staff always bypass booking rules, even when booking for someone else. */
  skipRulesValidation?: boolean;
  /**
   * The recurrence the person chose (courts, weekdays, range, time). Stored on
   * booking_series so the series can be loaded back into an edit form -- without
   * it there is nothing to edit but the individual bookings. Optional only so an
   * older client that still posts bare instances keeps working; those series get
   * their rule inferred from the instances below.
   */
  rule?: {
    courtIds?: string[];
    weekdays?: Array<number | string>;
    startDate?: string;
    endDate?: string;
    startTime?: string;
    endTime?: string;
    durationMinutes?: number;
    maxPlayers?: number | null;
  };
  instances: Array<{
    courtId: string;
    bookingDate: string;
    startTime: string;
    endTime: string;
    durationMinutes: number;
    /** Court capacity (4 on a padel court). */
    maxPlayers?: number | null;
  }>;
}

export interface RecurringSeriesConflict {
  courtId: string;
  courtName: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
}

/**
 * Validate a booking without creating it
 */
export async function validateBooking(bookingData: {
  courtId: string;
  userId: string;
  facilityId: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  bookingType?: string;
  activityType?: string;
  /** Earlier instances in the same multi-create/recurring request (not in DB yet) */
  provisionalSameRequestBookings?: ProvisionalBookingSlice[];
  /** Booking being replaced (edit); excluded from conflict/quota checks */
  excludeBookingId?: string;
}): Promise<EvaluationResult> {
  const termsBlocker = await buildTermsAcceptanceBookingBlocker(
    bookingData.userId,
    bookingData.facilityId
  );
  if (termsBlocker) {
    return {
      allowed: false,
      results: [termsBlocker],
      blockers: [termsBlocker],
      warnings: [],
      isPrimeTime: false,
    };
  }

  const rulesBlocker = await buildGeneralRulesAcceptanceBookingBlocker(
    bookingData.userId,
    bookingData.facilityId
  );
  if (rulesBlocker) {
    return {
      allowed: false,
      results: [rulesBlocker],
      blockers: [rulesBlocker],
      warnings: [],
      isPrimeTime: false,
    };
  }

  const waiverBlocker = await buildCourtWaiverBookingBlocker(
    bookingData.userId,
    bookingData.courtId
  );
  if (waiverBlocker) {
    return {
      allowed: false,
      results: [waiverBlocker],
      blockers: [waiverBlocker],
      warnings: [],
      isPrimeTime: false,
    };
  }

  const walkUpCourt = await query(
    `SELECT 1 FROM courts WHERE id = $1 AND is_walk_up = true`,
    [bookingData.courtId]
  );
  if (walkUpCourt.rows.length > 0) {
    const blocker = {
      ruleCode: 'COURT-WALKUP-ONLY',
      ruleName: 'Walk-up only court',
      message: 'This is a walk-up only court and cannot be booked online.',
      severity: 'error' as const,
      passed: false,
    };
    return {
      allowed: false,
      results: [blocker],
      blockers: [blocker],
      warnings: [],
      isPrimeTime: false,
    };
  }

  const adminOnlyCourt = await query(
    `SELECT 1 FROM courts WHERE id = $1 AND is_admin_only = true`,
    [bookingData.courtId]
  );
  if (adminOnlyCourt.rows.length > 0) {
    const bypass =
      (await isFacilityAdminUser(bookingData.userId, bookingData.facilityId)) ||
      (await isSubAdminUser(bookingData.userId, bookingData.facilityId));
    if (!bypass) {
      const blocker = {
        ruleCode: 'COURT-ADMIN-ONLY',
        ruleName: 'Admin only court',
        message: 'This is an admin-only court, please book a different court.',
        severity: 'error' as const,
        passed: false,
      };
      return {
        allowed: false,
        results: [blocker],
        blockers: [blocker],
        warnings: [],
        isPrimeTime: false,
      };
    }
  }

  const hardCap = await assertHardBookingRuleCaps({
    userId: bookingData.userId,
    facilityId: bookingData.facilityId,
    bookingDate: bookingData.bookingDate,
    provisionalSameRequestBookings: bookingData.provisionalSameRequestBookings,
    excludeBookingId: bookingData.excludeBookingId,
  });
  if (hardCap?.ruleViolations?.length) {
    const blockers = hardCap.ruleViolations;
    return {
      allowed: false,
      results: blockers,
      blockers,
      warnings: [],
      isPrimeTime: false
    };
  }

  const request: BookingRequest = {
    userId: bookingData.userId,
    courtId: bookingData.courtId,
    facilityId: bookingData.facilityId,
    bookingDate: bookingData.bookingDate,
    startTime: bookingData.startTime,
    endTime: bookingData.endTime,
    durationMinutes: bookingData.durationMinutes,
    bookingType: bookingData.bookingType,
    activityType: bookingData.activityType,
    provisionalSameRequestBookings: bookingData.provisionalSameRequestBookings,
    excludeBookingId: bookingData.excludeBookingId,
  };

  return rulesEngine.validate(request);
}

/**
 * Create a new booking with rule validation
 */
export async function createBooking(bookingData: {
  courtId: string;
  userId: string;
  /** Non-null when an admin/staff member is creating this booking on someone else's behalf. */
  bookedByStaffId?: string | null;
  /** Guest's actual name for a walk-in booking. */
  walkInName?: string | null;
  facilityId: string;
  seriesId?: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  bookingType?: string;
  activityType?: string;
  notes?: string;
  bulletinPostId?: string;
  skipRulesValidation?: boolean;  // For admin override
  skipPaymentCheck?: boolean; // After Stripe payment or admin override
  bringGuest?: boolean;
  guestNames?: string[];
  addBallMachine?: boolean;
  /** Pre-resolved pass coverage; set when finalizing a booking after Stripe checkout. */
  ballMachinePassId?: string | null;
  /** Which named machine the client wants; ignored/auto-resolved when the facility has 0 or 1 active machines. */
  ballMachineId?: string | null;
  provisionalSameRequestBookings?: ProvisionalBookingSlice[];
  successUrl?: string;
  cancelUrl?: string;
  /** Booking being replaced (edit); excluded from conflict/quota checks */
  excludeBookingId?: string;
  /** Split-payment callers insert directly as 'pending' so the slot is never briefly 'confirmed' and unpaid. Default 'confirmed'. */
  initialStatus?: 'confirmed' | 'pending';
  paymentMode?: 'single_payer' | 'split';
  paymentDeadlineAt?: Date | null;
  /** University Club Guest Fee: skip Stripe and defer the whole total to the front desk. Re-verified server-side. */
  payAtFrontDesk?: boolean;
  /** General capacity for this booking (e.g. 4 for a padel court). */
  maxPlayers?: number;
  /** Non-null when created as part of a Padel Social Play session. */
  padelSessionId?: string;
}): Promise<BookingResult> {
  return enqueueBookingCreation(bookingData.userId, bookingData.facilityId, () =>
    createBookingCore(bookingData)
  );
}

async function createBookingCore(bookingData: {
  courtId: string;
  userId: string;
  bookedByStaffId?: string | null;
  walkInName?: string | null;
  facilityId: string;
  seriesId?: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  bookingType?: string;
  activityType?: string;
  notes?: string;
  bulletinPostId?: string;
  skipRulesValidation?: boolean;
  skipPaymentCheck?: boolean;
  bringGuest?: boolean;
  guestNames?: string[];
  addBallMachine?: boolean;
  /** Pre-resolved pass coverage; set when finalizing a booking after Stripe checkout. */
  ballMachinePassId?: string | null;
  /** Which named machine the client wants; ignored/auto-resolved when the facility has 0 or 1 active machines. */
  ballMachineId?: string | null;
  provisionalSameRequestBookings?: ProvisionalBookingSlice[];
  successUrl?: string;
  cancelUrl?: string;
  excludeBookingId?: string;
  initialStatus?: 'confirmed' | 'pending';
  paymentMode?: 'single_payer' | 'split';
  paymentDeadlineAt?: Date | null;
  payAtFrontDesk?: boolean;
  maxPlayers?: number;
  padelSessionId?: string;
}): Promise<BookingResult> {
  try {
    // Only honor excludeBookingId when it is an active booking owned by this user
    // at this facility (prevents using another member's id to bypass conflicts).
    if (bookingData.excludeBookingId) {
      const owned = await query(
        `SELECT id FROM bookings
         WHERE id = $1
           AND user_id = $2
           AND facility_id = $3
           AND status != 'cancelled'`,
        [bookingData.excludeBookingId, bookingData.userId, bookingData.facilityId]
      );
      if (owned.rows.length === 0) {
        bookingData.excludeBookingId = undefined;
      }
    }

    const termsBlocker = await buildTermsAcceptanceBookingBlocker(
      bookingData.userId,
      bookingData.facilityId
    );
    if (termsBlocker) {
      return {
        success: false,
        error: termsBlocker.message,
        ruleViolations: [termsBlocker],
      };
    }

    const rulesBlocker = await buildGeneralRulesAcceptanceBookingBlocker(
      bookingData.userId,
      bookingData.facilityId
    );
    if (rulesBlocker) {
      return {
        success: false,
        error: rulesBlocker.message,
        ruleViolations: [rulesBlocker],
      };
    }

    const waiverBlocker = await buildCourtWaiverBookingBlocker(
      bookingData.userId,
      bookingData.courtId
    );
    if (waiverBlocker) {
      return {
        success: false,
        error: waiverBlocker.message,
        ruleViolations: [waiverBlocker],
      };
    }

    const walkUpCourt = await query(
      `SELECT name FROM courts WHERE id = $1 AND is_walk_up = true`,
      [bookingData.courtId]
    );
    if (walkUpCourt.rows.length > 0) {
      return {
        success: false,
        error: 'This is a walk-up only court and cannot be booked online.'
      };
    }

    // Declared here so both the rules block and payment block can access them
    let isPrimeTime = false;
    let warnings: RuleResult[] = [];

    // Evaluate booking rules (unless skipped for admin override)
    if (!bookingData.skipRulesValidation) {
      const evaluation = await validateBooking({
        courtId: bookingData.courtId,
        userId: bookingData.userId,
        facilityId: bookingData.facilityId,
        bookingDate: bookingData.bookingDate,
        startTime: bookingData.startTime,
        endTime: bookingData.endTime,
        durationMinutes: bookingData.durationMinutes,
        bookingType: bookingData.bookingType,
        activityType: bookingData.activityType,
        provisionalSameRequestBookings: bookingData.provisionalSameRequestBookings,
        excludeBookingId: bookingData.excludeBookingId,
      });

      if (!evaluation.allowed) {
        return {
          success: false,
          error: evaluation.blockers[0]?.message || 'Booking not allowed due to rule violations',
          ruleViolations: evaluation.blockers,
          warnings: evaluation.warnings,
          isPrimeTime: evaluation.isPrimeTime
        };
      }

      isPrimeTime = evaluation.isPrimeTime;
      warnings = evaluation.warnings;
    }

    let settlementStatus: 'not_applicable' | 'unsettled' = 'not_applicable';

    // Which physical machine this booking claims. null means the facility has no
    // named machines configured — every call below then falls back to the legacy
    // per-court fee + facility-wide lock, unchanged from before this feature shipped.
    // A live pass (exact-machine or all-machines) makes the hourly fee $0 for this
    // booking. Both are resolved once here and pinned onto the row below so
    // post-play settlement and any later edit can't re-decide (or re-charge for a
    // session the pass already covered).
    // When finalizing after Stripe checkout, both decisions were already made
    // pre-payment, so trust the values carried through pending_booking rather than
    // re-resolving (the machine picked pre-checkout must be the one that's booked).
    let ballMachineId: string | null = bookingData.ballMachineId ?? null;
    // Substituted into court fee calculations once a machine is resolved; stays
    // `undefined` (not `null`) otherwise so computeBookingFeeTotalCents/
    // courtBookingNeedsPayment keep reading the legacy court field unchanged.
    let ballMachineFeeCentsOverride: number | null | undefined = undefined;
    let ballMachinePassId: string | null = bookingData.ballMachinePassId ?? null;
    if (!bookingData.skipPaymentCheck && bookingData.addBallMachine) {
      const { resolveSelectedMachine, resolveBallMachineCoverage } = await import('./ballMachineService');
      const { machine } = await resolveSelectedMachine(bookingData.facilityId, bookingData.ballMachineId ?? null);
      ballMachineId = machine?.id ?? null;
      if (machine) ballMachineFeeCentsOverride = machine.hourlyFeeCents;
      const coverage = await resolveBallMachineCoverage(
        bookingData.facilityId,
        bookingData.userId,
        ballMachineId,
        bookingData.addBallMachine
      );
      ballMachinePassId = coverage.passId;
    }

    let paymentMode: 'single_payer' | 'split' | 'front_desk' = bookingData.paymentMode || 'single_payer';
    let frontDeskAmountDueCents: number | null = null;

    if (!bookingData.skipPaymentCheck) {
      let usedFrontDesk = false;

      // University Club Guest Fee: member chose to skip Stripe and pay the whole
      // total at the front desk instead. Only honored when a guest fee actually
      // applies and the facility has opted in — never trust the client alone.
      if (bookingData.payAtFrontDesk) {
        const courtRow = await loadCourtPaymentSettings(bookingData.courtId);
        const hasGuestFee = Boolean(bookingData.bringGuest && courtRow?.guest_fee_cents);
        const frontDeskEnabled =
          hasGuestFee &&
          (await isFeatureEnabled(bookingData.facilityId, FEATURE_FLAGS.UNIVERSITY_CLUB_GUEST_FEE));

        if (frontDeskEnabled) {
          usedFrontDesk = true;
          paymentMode = 'front_desk';
          frontDeskAmountDueCents = computeBookingFeeTotalCents(courtRow, {
            durationMinutes: bookingData.durationMinutes,
            bringGuest: true,
            addBallMachine: bookingData.addBallMachine && !ballMachinePassId,
            ballMachineFeeCentsOverride,
          });
        }
      }

      if (usedFrontDesk) {
        // Falls through to the normal insert path below, same as a free booking.
      } else {
      const postPlay = await shouldUsePostPlaySettlement(
        bookingData.facilityId,
        bookingData.courtId,
        {
          bringGuest: bookingData.bringGuest,
          // Covered by a pass ⇒ contributes $0, so it must not force a checkout.
          addBallMachine: bookingData.addBallMachine && !ballMachinePassId,
          ballMachineFeeCentsOverride,
        }
      );

      if (postPlay.usePostPlay) {
        // Stripe only required when there will actually be something to charge
        if (postPlay.needsPayment) {
          const { syncConnectOnboardingStatus } = await import('./stripeConnectService');
          const stripeStatus = await syncConnectOnboardingStatus(bookingData.facilityId);
          if (!stripeStatus.onboarded && !stripeStatus.chargesEnabled) {
            return {
              success: false,
              error: 'This court requires payment but the club has not finished Stripe setup yet',
            };
          }
        }
        settlementStatus = 'unsettled';
      } else if (postPlay.needsPayment) {
        const { syncConnectOnboardingStatus, createCourtBookingCheckoutSession } = await import(
          './stripeConnectService'
        );
        const stripeStatus = await syncConnectOnboardingStatus(bookingData.facilityId);
        if (!stripeStatus.onboarded && !stripeStatus.chargesEnabled) {
          return {
            success: false,
            error: 'This court requires payment but the club has not finished Stripe setup yet',
          };
        }
        const base =
          bookingData.successUrl?.replace(/\?.*$/, '').replace(/\/calendar$/, '') ||
          (process.env.NODE_ENV !== 'production'
            ? process.env.DEV_APP_URL || 'http://localhost:5173'
            : process.env.APP_URL || 'http://localhost:5173');
        const { url } = await createCourtBookingCheckoutSession({
          memberId: bookingData.userId,
          pendingBooking: {
            courtId: bookingData.courtId,
            userId: bookingData.userId,
            facilityId: bookingData.facilityId,
            seriesId: bookingData.seriesId,
            bookingDate: bookingData.bookingDate,
            startTime: bookingData.startTime,
            endTime: bookingData.endTime,
            durationMinutes: bookingData.durationMinutes,
            bookingType: bookingData.bookingType,
            activityType: bookingData.activityType,
            notes: bookingData.notes,
            isPrimeTime: isPrimeTime || false,
            bringGuest: bookingData.bringGuest || false,
            guestNames: bookingData.guestNames,
            addBallMachine: bookingData.addBallMachine || false,
            ballMachinePassId,
            ballMachineId,
          },
          successUrl:
            bookingData.successUrl ||
            `${base}/calendar?bookingPaymentSuccess=1&session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: bookingData.cancelUrl || `${base}/calendar?bookingPaymentCancelled=1`,
        });
        return {
          success: true,
          requiresPayment: true,
          checkoutUrl: url,
          warnings: warnings || [],
          isPrimeTime: isPrimeTime || false,
        };
      }
      }
    }

    // Atomically check conflicts and insert to prevent double-booking under concurrency.
    // The FOR UPDATE lock on the court row serializes concurrent booking attempts for the same court.
    let newBooking: any;
    try {
      newBooking = await transaction(async (client) => {
        await client.query(
          `SELECT id FROM courts WHERE id = $1 FOR UPDATE`,
          [bookingData.courtId]
        );

        const conflicts = await client.query(
          `SELECT id FROM bookings
           WHERE court_id = $1
             AND booking_date = $2
             AND status != 'cancelled'
             AND ($5::uuid IS NULL OR id != $5)
             AND (
               (start_time <= $3 AND end_time > $3)
               OR (start_time < $4 AND end_time >= $4)
               OR (start_time >= $3 AND end_time <= $4)
             )`,
          [
            bookingData.courtId,
            bookingData.bookingDate,
            bookingData.startTime,
            bookingData.endTime,
            bookingData.excludeBookingId || null,
          ]
        );
        if (conflicts.rows.length > 0) {
          throw Object.assign(new Error('Time slot is already booked'), { code: 'BOOKING_CONFLICT' });
        }

        // The ball machine is a shared resource, so the court lock above doesn't
        // serialize claims on it — take a machine-scoped lock too, then count overlaps.
        // A resolved ballMachineId means the facility has named machines: lock and
        // count against that one specific machine. Otherwise (legacy facility, no
        // named machines) fall back to the old facility-wide config lock, unchanged.
        if (bookingData.addBallMachine) {
          if (ballMachineId) {
            const { countOverlappingMachineClaimsForMachine, lockMachine } = await import(
              './ballMachineService'
            );
            const { machineCount } = await lockMachine(ballMachineId, client);
            const claimed = await countOverlappingMachineClaimsForMachine(
              {
                facilityId: bookingData.facilityId,
                machineId: ballMachineId,
                bookingDate: bookingData.bookingDate,
                startTime: bookingData.startTime,
                endTime: bookingData.endTime,
                excludeBookingId: bookingData.excludeBookingId,
              },
              client
            );
            if (claimed >= machineCount) {
              throw Object.assign(
                new Error(
                  machineCount === 1
                    ? 'That ball machine is already reserved for that time.'
                    : `All ${machineCount} of that ball machine are already reserved for that time.`
                ),
                { code: 'BOOKING_CONFLICT' }
              );
            }
          } else {
            const { countOverlappingMachineClaims, lockMachineConfig } = await import(
              './ballMachineService'
            );
            const { machineCount } = await lockMachineConfig(bookingData.facilityId, client);
            const claimed = await countOverlappingMachineClaims(
              {
                facilityId: bookingData.facilityId,
                bookingDate: bookingData.bookingDate,
                startTime: bookingData.startTime,
                endTime: bookingData.endTime,
                excludeBookingId: bookingData.excludeBookingId,
              },
              client
            );
            if (claimed >= machineCount) {
              throw Object.assign(
                new Error(
                  machineCount === 1
                    ? 'The ball machine is already reserved for that time.'
                    : `All ${machineCount} ball machines are already reserved for that time.`
                ),
                { code: 'BOOKING_CONFLICT' }
              );
            }
          }
        }

        const splitAvailability = await client.query(
          `SELECT check_split_court_availability($1, $2::date, $3::time, $4::time) as available`,
          [bookingData.courtId, bookingData.bookingDate, bookingData.startTime, bookingData.endTime]
        );
        if (!splitAvailability.rows[0]?.available) {
          // When editing, the function may see the booking being replaced — verify excluding it
          if (bookingData.excludeBookingId) {
            const related = await client.query(
              `SELECT b.id FROM bookings b
               WHERE b.id != $5
                 AND b.status != 'cancelled'
                 AND b.booking_date = $2
                 AND (
                   b.court_id = $1
                   OR b.court_id IN (
                     SELECT id FROM courts WHERE parent_court_id = $1 OR id = (
                       SELECT parent_court_id FROM courts WHERE id = $1
                     )
                   )
                   OR b.court_id IN (
                     SELECT id FROM courts WHERE parent_court_id = (
                       SELECT parent_court_id FROM courts WHERE id = $1
                     ) AND parent_court_id IS NOT NULL
                   )
                 )
                 AND (
                   (start_time <= $3 AND end_time > $3)
                   OR (start_time < $4 AND end_time >= $4)
                   OR (start_time >= $3 AND end_time <= $4)
                 )`,
              [
                bookingData.courtId,
                bookingData.bookingDate,
                bookingData.startTime,
                bookingData.endTime,
                bookingData.excludeBookingId,
              ]
            );
            if (related.rows.length > 0) {
              throw Object.assign(
                new Error('A related parent or split court is already booked at this time'),
                { code: 'BOOKING_CONFLICT' }
              );
            }
          } else {
            throw Object.assign(
              new Error('A related parent or split court is already booked at this time'),
              { code: 'BOOKING_CONFLICT' }
            );
          }
        }

        const ins = await client.query(
          `INSERT INTO bookings (
            series_id, court_id, user_id, facility_id, booking_date,
            start_time, end_time, duration_minutes, booking_type,
            activity_type, notes, bulletin_post_id, status, is_prime_time,
            bring_guest, add_ball_machine, settlement_status, ball_machine_pass_id,
            payment_mode, payment_deadline_at, front_desk_amount_due_cents, guest_names,
            max_players, padel_session_id, booked_by_staff_id, walk_in_name, ball_machine_id
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27)
          RETURNING
            id,
            series_id as "seriesId",
            court_id as "courtId",
            user_id as "userId",
            facility_id as "facilityId",
            TO_CHAR(booking_date, 'YYYY-MM-DD') as "bookingDate",
            start_time as "startTime",
            end_time as "endTime",
            duration_minutes as "durationMinutes",
            status,
            settlement_status as "settlementStatus",
            booking_type as "bookingType",
            activity_type as "activityType",
            notes,
            is_prime_time as "isPrimeTime",
            add_ball_machine as "addBallMachine",
            ball_machine_pass_id as "ballMachinePassId",
            ball_machine_id as "ballMachineId",
            payment_mode as "paymentMode",
            payment_deadline_at as "paymentDeadlineAt",
            front_desk_amount_due_cents as "frontDeskAmountDueCents",
            guest_names as "guestNames",
            max_players as "maxPlayers",
            padel_session_id as "padelSessionId",
            booked_by_staff_id as "bookedByStaffId",
            walk_in_name as "walkInName",
            created_at as "createdAt",
            updated_at as "updatedAt"`,
          [
            bookingData.seriesId || null,
            bookingData.courtId,
            bookingData.userId,
            bookingData.facilityId,
            bookingData.bookingDate,
            bookingData.startTime,
            bookingData.endTime,
            bookingData.durationMinutes,
            bookingData.bookingType || null,
            bookingData.activityType || null,
            bookingData.notes || null,
            bookingData.bulletinPostId || null,
            bookingData.initialStatus || 'confirmed',
            isPrimeTime,
            bookingData.bringGuest || false,
            bookingData.addBallMachine || false,
            settlementStatus,
            ballMachinePassId,
            paymentMode,
            bookingData.paymentDeadlineAt || null,
            frontDeskAmountDueCents,
            bookingData.bringGuest && bookingData.guestNames?.length ? bookingData.guestNames : null,
            bookingData.maxPlayers ?? null,
            bookingData.padelSessionId ?? null,
            bookingData.bookedByStaffId || null,
            bookingData.walkInName || null,
            ballMachineId,
          ]
        );
        return ins.rows[0];
      });
    } catch (txErr: any) {
      if (txErr.code === 'BOOKING_CONFLICT') {
        return { success: false, error: txErr.message };
      }
      throw txErr;
    }

    if (settlementStatus === 'unsettled' && newBooking?.id) {
      await seedBookingOwnerParticipant(newBooking.id, bookingData.userId, bookingData.userId);
    }

    return {
      success: true,
      booking: newBooking,
      warnings,
      isPrimeTime,
    };
  } catch (error) {
    console.error('Error creating booking:', error);
    return {
      success: false,
      error: 'Failed to create booking'
    };
  }
}

/**
 * Create a court booking after Stripe Connect checkout completes.
 */
export async function finalizeBookingAfterPayment(params: {
  connectPaymentId: string;
  memberId: string;
}): Promise<{ bookingId: string; bookingDate?: string } | null> {
  const paymentResult = await query(
    `SELECT id, member_id, booking_id, pending_booking, status
     FROM connect_payments
     WHERE id = $1`,
    [params.connectPaymentId]
  );
  const payment = paymentResult.rows[0];
  if (!payment) return null;
  if (!sameMemberId(payment.member_id, params.memberId)) {
    throw new Error('This payment does not belong to your account');
  }
  if (payment.booking_id) {
    const existing = await query(
      `SELECT TO_CHAR(booking_date, 'YYYY-MM-DD') as "bookingDate" FROM bookings WHERE id = $1`,
      [payment.booking_id]
    );
    return {
      bookingId: payment.booking_id,
      bookingDate: existing.rows[0]?.bookingDate,
    };
  }

  const pending = parsePendingCourtBooking(payment.pending_booking);
  if (!pending) {
    throw new Error('Paid booking details are missing. Please contact the club.');
  }

  const existingBooking = await query(
    `SELECT id FROM bookings
     WHERE court_id = $1 AND booking_date = $2 AND user_id = $3
       AND start_time = $4 AND end_time = $5 AND status != 'cancelled'
     LIMIT 1`,
    [pending.courtId, pending.bookingDate, pending.userId, pending.startTime, pending.endTime]
  );
  if (existingBooking.rows.length > 0) {
    const bookingId = existingBooking.rows[0].id;
    await query(
      `UPDATE bookings SET connect_payment_id = $1 WHERE id = $2`,
      [params.connectPaymentId, bookingId]
    );
    await query(
      `UPDATE connect_payments SET booking_id = $1, pending_booking = NULL WHERE id = $2`,
      [bookingId, params.connectPaymentId]
    );
    return { bookingId, bookingDate: pending.bookingDate };
  }

  const coreResult = await createBookingCore({
    ...pending,
    userId: payment.member_id,
    skipRulesValidation: true,
    skipPaymentCheck: true,
  });
  if (!coreResult.success || !coreResult.booking?.id) {
    throw new Error(coreResult.error || 'Could not create booking after payment');
  }

  await query(
    `UPDATE bookings SET connect_payment_id = $1 WHERE id = $2`,
    [params.connectPaymentId, coreResult.booking.id]
  );
  await query(
    `UPDATE connect_payments SET booking_id = $1, pending_booking = NULL WHERE id = $2`,
    [coreResult.booking.id, params.connectPaymentId]
  );

  return { bookingId: coreResult.booking.id, bookingDate: pending.bookingDate };
}

/**
 * Create bookings for any PAID court-checkout rows that never got a reservation (recovery).
 */
export async function reconcilePaidCourtBookingsWithoutReservation(
  memberId: string
): Promise<Array<{ bookingId: string; bookingDate?: string; connectPaymentId: string }>> {
  const payments = await query(
    `SELECT id
       FROM connect_payments
      WHERE member_id = $1
        AND status = 'PAID'
        AND booking_id IS NULL
        AND pending_booking IS NOT NULL
      ORDER BY paid_at DESC NULLS LAST, created_at DESC
      LIMIT 10`,
    [memberId]
  );

  const recovered: Array<{ bookingId: string; bookingDate?: string; connectPaymentId: string }> = [];
  for (const row of payments.rows) {
    try {
      const result = await finalizeBookingAfterPayment({
        connectPaymentId: row.id,
        memberId,
      });
      if (result?.bookingId) {
        recovered.push({ ...result, connectPaymentId: row.id });
      }
    } catch (err) {
      console.error('reconcilePaidCourtBookingsWithoutReservation failed for', row.id, err);
    }
  }
  return recovered;
}

function formatTime12h(time: string): string {
  const [h, m] = time.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, '0')} ${period}`;
}

function describeSeriesConflict(c: RecurringSeriesConflict): string {
  const day = new Date(`${c.bookingDate}T12:00:00`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric'
  });
  return `${c.courtName} on ${day} at ${formatTime12h(c.startTime)}`;
}

/**
 * Recover a weekly rule from a bare instance list, for clients that post
 * instances without one. The dates a client expanded are the dates it meant,
 * so the weekdays and range read straight back off them.
 */
function inferRuleFromInstances(
  instances: RecurringSeriesRequest['instances']
): {
  courtIds: string[];
  weekdays: number[];
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
} {
  const dates = [...new Set(instances.map((i) => i.bookingDate))].sort();
  const first = instances[0];
  return {
    courtIds: [...new Set(instances.map((i) => i.courtId))],
    weekdays: [
      ...new Set(
        dates.map((d) => {
          const [y, m, day] = d.split('-').map(Number);
          return new Date(y, m - 1, day).getDay();
        })
      ),
    ].sort((a, b) => a - b),
    startDate: dates[0],
    endDate: dates[dates.length - 1],
    startTime: first?.startTime,
    endTime: first?.endTime,
    durationMinutes: first?.durationMinutes,
  };
}

export type RecurringSeriesResult = BookingResult & {
  seriesId?: string;
  bookings?: Booking[];
  conflicts?: RecurringSeriesConflict[];
  skippedConflicts?: RecurringSeriesConflict[];
};

export async function createRecurringBookingSeries(
  payload: RecurringSeriesRequest
): Promise<RecurringSeriesResult> {
  return enqueueBookingCreation(payload.userId, payload.facilityId, () =>
    createRecurringBookingSeriesCore(payload)
  );
}

async function createRecurringBookingSeriesCore(
  payload: RecurringSeriesRequest
): Promise<RecurringSeriesResult> {
  try {
    const blockers: RuleResult[] = [];
    const warnings: RuleResult[] = [];
    const priorInThisRequest: ProvisionalBookingSlice[] = [];

    // Terms acceptance always applies, even for admin-created bookings that skip booking rules.
    const termsBlocker = await buildTermsAcceptanceBookingBlocker(payload.userId, payload.facilityId);
    if (termsBlocker) {
      return {
        success: false,
        error: termsBlocker.message,
        ruleViolations: [termsBlocker],
      };
    }

    // General Rules acceptance always applies, even for admin-created bookings that skip booking rules.
    const rulesBlocker = await buildGeneralRulesAcceptanceBookingBlocker(payload.userId, payload.facilityId);
    if (rulesBlocker) {
      return {
        success: false,
        error: rulesBlocker.message,
        ruleViolations: [rulesBlocker],
      };
    }

    for (const instance of payload.instances) {
      const walkUpCourt = await query(
        `SELECT 1 FROM courts WHERE id = $1 AND is_walk_up = true`,
        [instance.courtId]
      );
      if (walkUpCourt.rows.length > 0) {
        return {
          success: false,
          error: 'This is a walk-up only court and cannot be booked online.'
        };
      }

      // Court waiver acceptance always applies, even for admin-created bookings that skip booking rules.
      const waiverBlocker = await buildCourtWaiverBookingBlocker(payload.userId, instance.courtId);
      if (waiverBlocker) {
        return {
          success: false,
          error: waiverBlocker.message,
          ruleViolations: [waiverBlocker],
        };
      }

      if (!payload.skipRulesValidation) {
        const validation = await validateBooking({
          courtId: instance.courtId,
          userId: payload.userId,
          facilityId: payload.facilityId,
          bookingDate: instance.bookingDate,
          startTime: instance.startTime,
          endTime: instance.endTime,
          durationMinutes: instance.durationMinutes,
          bookingType: payload.bookingType,
          provisionalSameRequestBookings:
            priorInThisRequest.length > 0 ? [...priorInThisRequest] : undefined
        });

        if (!validation.allowed) {
          blockers.push(...validation.blockers);
        }
        if (validation.warnings?.length) {
          warnings.push(...validation.warnings);
        }
      }

      priorInThisRequest.push({
        bookingDate: instance.bookingDate,
        courtId: instance.courtId,
        startTime: instance.startTime,
        endTime: instance.endTime,
        durationMinutes: instance.durationMinutes
      });
    }

    if (blockers.length > 0) {
      return {
        success: false,
        error: blockers[0]?.message || 'Recurring booking failed validation',
        ruleViolations: blockers,
        warnings
      };
    }

    // Conflict check and inserts share one transaction so concurrent bookings
    // cannot steal a slot between validation and insert.
    const created = await transaction<{
      seriesId?: string;
      rows?: Booking[];
      conflicts?: RecurringSeriesConflict[];
      skippedConflicts?: RecurringSeriesConflict[];
      allConflicted?: boolean;
    }>(async (client) => {
      // Lock the court rows (sorted for a stable order) to serialize concurrent
      // booking attempts across the whole series.
      const courtIds = [...new Set(payload.instances.map((i) => i.courtId))].sort();
      const courtRows = await client.query(
        `SELECT id, name FROM courts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
        [courtIds]
      );
      const courtNames = new Map<string, string>(
        courtRows.rows.map((r: { id: string; name: string }) => [r.id, r.name])
      );

      // First pass: find every instance that conflicts with an existing booking
      // or a parent/split court, so the caller can see the full list at once.
      const conflictInstances: RecurringSeriesConflict[] = [];
      const bookableInstances: typeof payload.instances = [];

      for (const instance of payload.instances) {
        const conflicts = await client.query(
          `SELECT id FROM bookings
           WHERE court_id = $1 AND booking_date = $2 AND status != 'cancelled'
             AND (
               (start_time <= $3 AND end_time > $3)
               OR (start_time < $4 AND end_time >= $4)
               OR (start_time >= $3 AND end_time <= $4)
             )`,
          [instance.courtId, instance.bookingDate, instance.startTime, instance.endTime]
        );

        let hasConflict = conflicts.rows.length > 0;
        if (!hasConflict) {
          const splitAvailability = await client.query(
            `SELECT check_split_court_availability($1, $2::date, $3::time, $4::time) as available`,
            [instance.courtId, instance.bookingDate, instance.startTime, instance.endTime]
          );
          hasConflict = !splitAvailability.rows[0]?.available;
        }

        if (hasConflict) {
          conflictInstances.push({
            courtId: instance.courtId,
            courtName: courtNames.get(instance.courtId) || 'Court',
            bookingDate: instance.bookingDate,
            startTime: instance.startTime,
            endTime: instance.endTime
          });
        } else {
          bookableInstances.push(instance);
        }
      }

      if (conflictInstances.length > 0 && !payload.skipConflicts) {
        // Nothing has been inserted yet, so returning here books nothing.
        return { conflicts: conflictInstances };
      }
      if (bookableInstances.length === 0) {
        return { conflicts: conflictInstances, allConflicted: true };
      }

      // An older client may post instances with no rule; derive one from them so
      // every series is editable, however it was created.
      const inferred = inferRuleFromInstances(payload.instances);
      const rule = {
        courtIds: payload.rule?.courtIds?.length ? payload.rule.courtIds : inferred.courtIds,
        weekdays: normalizeWeekdays(
          payload.rule?.weekdays?.length ? payload.rule.weekdays : inferred.weekdays
        ),
        startDate: payload.rule?.startDate || inferred.startDate,
        endDate: payload.rule?.endDate || inferred.endDate,
        startTime: payload.rule?.startTime || inferred.startTime,
        endTime: payload.rule?.endTime || inferred.endTime,
        durationMinutes: payload.rule?.durationMinutes ?? inferred.durationMinutes,
        maxPlayers:
          payload.rule?.maxPlayers ?? payload.instances.find((i) => i.maxPlayers != null)?.maxPlayers ?? null,
      };

      const seriesResult = await client.query(
        `INSERT INTO booking_series (
           facility_id, created_by, user_id, booked_by_staff_id, walk_in_name,
           notes, court_ids, weekdays, start_date, end_date,
           start_time, end_time, duration_minutes, booking_type, max_players, status
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7::uuid[],$8::smallint[],$9,$10,$11,$12,$13,$14,$15,'active')
         RETURNING id`,
        [
          payload.facilityId,
          payload.bookedByStaffId || payload.userId,
          payload.userId,
          payload.bookedByStaffId || null,
          payload.walkInName || null,
          payload.notes || null,
          rule.courtIds,
          rule.weekdays,
          rule.startDate,
          rule.endDate,
          rule.startTime,
          rule.endTime,
          rule.durationMinutes,
          payload.bookingType || null,
          rule.maxPlayers,
        ]
      );

      const seriesId = seriesResult.rows[0].id as string;
      const rows: Booking[] = [];

      for (const instance of bookableInstances) {
        const insert = await client.query(
          `INSERT INTO bookings (
             series_id, court_id, user_id, facility_id, booking_date,
             start_time, end_time, duration_minutes, booking_type,
             notes, status, is_prime_time, booked_by_staff_id, walk_in_name,
             max_players
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'confirmed', false, $11, $12, $13)
           RETURNING
             id,
             series_id as "seriesId",
             court_id as "courtId",
             user_id as "userId",
             facility_id as "facilityId",
             TO_CHAR(booking_date, 'YYYY-MM-DD') as "bookingDate",
             start_time as "startTime",
             end_time as "endTime",
             duration_minutes as "durationMinutes",
             status,
             booking_type as "bookingType",
             notes,
             booked_by_staff_id as "bookedByStaffId",
             walk_in_name as "walkInName",
             created_at as "createdAt",
             updated_at as "updatedAt"`,
          [
            seriesId,
            instance.courtId,
            payload.userId,
            payload.facilityId,
            instance.bookingDate,
            instance.startTime,
            instance.endTime,
            instance.durationMinutes,
            payload.bookingType || null,
            payload.notes || null,
            payload.bookedByStaffId || null,
            payload.walkInName || null,
            instance.maxPlayers ?? rule.maxPlayers
          ]
        );
        rows.push(insert.rows[0]);
      }

      return { seriesId, rows, skippedConflicts: conflictInstances };
    });

    if (created.conflicts && !created.seriesId) {
      const details = created.conflicts.map(describeSeriesConflict).join('; ');
      return {
        success: false,
        error: created.allConflicted
          ? `Every requested date conflicts with an existing reservation: ${details}. No reservations were created.`
          : `There is a conflict with an existing reservation: ${details}. No reservations were created.`,
        conflicts: created.conflicts,
        warnings
      };
    }

    return {
      success: true,
      seriesId: created.seriesId,
      bookings: created.rows,
      skippedConflicts: created.skippedConflicts?.length ? created.skippedConflicts : undefined,
      warnings
    };
  } catch (error) {
    console.error('Error creating recurring booking series:', error);
    return {
      success: false,
      error: 'Failed to create recurring booking series'
    };
  }
}

/**
 * Create booking with admin override (bypasses rules)
 */
export async function createBookingWithOverride(
  bookingData: {
    courtId: string;
    userId: string;
    facilityId: string;
    bookingDate: string;
    startTime: string;
    endTime: string;
    durationMinutes: number;
    bookingType?: string;
    activityType?: string;
    notes?: string;
  },
  override: {
    adminUserId: string;
    reason: string;
    overriddenRules?: string[];
  }
): Promise<BookingResult> {
  const adminId = override.adminUserId;
  const overrideReason = override.reason;
  try {
    const termsBlocker = await buildTermsAcceptanceBookingBlocker(
      bookingData.userId,
      bookingData.facilityId
    );
    if (termsBlocker) {
      return {
        success: false,
        error: termsBlocker.message,
        ruleViolations: [termsBlocker],
      };
    }

    const rulesBlocker = await buildGeneralRulesAcceptanceBookingBlocker(
      bookingData.userId,
      bookingData.facilityId
    );
    if (rulesBlocker) {
      return {
        success: false,
        error: rulesBlocker.message,
        ruleViolations: [rulesBlocker],
      };
    }

    // No court-waiver blocker here: waivers are accepted per booking by the
    // member themselves, which an admin-created booking can never satisfy.
    // An admin override is an explicit bypass of booking rules.

    const walkUpCourt = await query(
      `SELECT 1 FROM courts WHERE id = $1 AND is_walk_up = true`,
      [bookingData.courtId]
    );
    if (walkUpCourt.rows.length > 0) {
      return {
        success: false,
        error: 'This is a walk-up only court and cannot be booked online.'
      };
    }

    const request: BookingRequest = {
      userId: bookingData.userId,
      courtId: bookingData.courtId,
      facilityId: bookingData.facilityId,
      bookingDate: bookingData.bookingDate,
      startTime: bookingData.startTime,
      endTime: bookingData.endTime,
      durationMinutes: bookingData.durationMinutes,
      bookingType: bookingData.bookingType,
      activityType: bookingData.activityType
    };

    // Evaluate with override
    const evaluation = await rulesEngine.evaluateWithOverride(request, {
      adminId,
      reason: overrideReason,
      timestamp: new Date()
    });

    // Check for direct time slot conflicts
    const conflicts = await query(
      `SELECT id FROM bookings
       WHERE court_id = $1
         AND booking_date = $2
         AND status != 'cancelled'
         AND (
           (start_time <= $3 AND end_time > $3)
           OR (start_time < $4 AND end_time >= $4)
           OR (start_time >= $3 AND end_time <= $4)
         )`,
      [bookingData.courtId, bookingData.bookingDate, bookingData.startTime, bookingData.endTime]
    );

    if (conflicts.rows.length > 0) {
      return {
        success: false,
        error: 'Time slot is already booked'
      };
    }

    // Check split court parent/child conflicts
    const splitAvailability = await query(
      `SELECT check_split_court_availability($1, $2::date, $3::time, $4::time) as available`,
      [bookingData.courtId, bookingData.bookingDate, bookingData.startTime, bookingData.endTime]
    );

    if (!splitAvailability.rows[0]?.available) {
      return {
        success: false,
        error: 'A related parent or split court is already booked at this time'
      };
    }

    // Build override info
    const ruleOverrides = evaluation.blockers.map(b => b.ruleCode);

    // Insert the booking with override info
    const result = await query(
      `INSERT INTO bookings (
        series_id, court_id, user_id, facility_id, booking_date,
        start_time, end_time, duration_minutes, booking_type,
        activity_type, notes, status, is_prime_time,
        rule_overrides, override_reason, overridden_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'confirmed', $12, $13, $14, $15)
      RETURNING
        id,
        series_id as "seriesId",
        court_id as "courtId",
        user_id as "userId",
        facility_id as "facilityId",
        TO_CHAR(booking_date, 'YYYY-MM-DD') as "bookingDate",
        start_time as "startTime",
        end_time as "endTime",
        duration_minutes as "durationMinutes",
        status,
        booking_type as "bookingType",
        activity_type as "activityType",
        notes,
        is_prime_time as "isPrimeTime",
        created_at as "createdAt",
        updated_at as "updatedAt"`,
      [
        null,
        bookingData.courtId,
        bookingData.userId,
        bookingData.facilityId,
        bookingData.bookingDate,
        bookingData.startTime,
        bookingData.endTime,
        bookingData.durationMinutes,
        bookingData.bookingType || null,
        bookingData.activityType || null,
        bookingData.notes || null,
        evaluation.isPrimeTime,
        JSON.stringify(ruleOverrides),
        overrideReason,
        adminId
      ]
    );

    return {
      success: true,
      booking: result.rows[0],
      warnings: evaluation.warnings,
      isPrimeTime: evaluation.isPrimeTime
    };
  } catch (error) {
    console.error('Error creating booking with override:', error);
    return {
      success: false,
      error: 'Failed to create booking'
    };
  }
}

/**
 * Cancellation result with rule information
 */
export interface CancellationResult {
  success: boolean;
  error?: string;
  isLateCancel?: boolean;
  strikeIssued?: boolean;
  message?: string;
}

/**
 * Cancel a booking with rule evaluation
 */
export async function cancelBooking(
  bookingId: string,
  userId: string,
  reason?: string
): Promise<CancellationResult> {
  try {
    // Get booking details first
    const bookingResult = await query(
      `SELECT
        b.id,
        b.facility_id as "facilityId",
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time as "startTime",
        b.end_time as "endTime",
        b.user_id as "userId",
        b.settlement_status as "settlementStatus",
        b.payment_mode as "paymentMode",
        b.status
      FROM bookings b
      WHERE b.id = $1`,
      [bookingId]
    );

    if (bookingResult.rows.length === 0) {
      return {
        success: false,
        error: 'Booking not found'
      };
    }

    // Distinguish "already gone" from "never existed" — an expired split hold gets
    // auto-cancelled in the background, so a stale open page would otherwise report
    // the misleading "Booking not found" when the member hits Cancel.
    if (bookingResult.rows[0].status === 'cancelled') {
      return {
        success: false,
        error: 'This reservation has already been cancelled'
      };
    }

    const booking = bookingResult.rows[0];
    const isOwner = booking.userId === userId;
    // Checks the facility_admins table (invited admins) as well as the
    // facility_memberships.is_facility_admin flag and platform super-admin
    // status — matching ensureFacilityAdmin's broader definition. A check
    // against facility_admins alone previously rejected admins whose access
    // only lives on their membership row (e.g. the facility's original
    // owner-admin in some records), which silently blocked cancellation.
    const isFacilityAdmin = isOwner ? false : await isFacilityAdminBroad(booking.facilityId, userId);

    // Anyone splitting a still-unpaid reservation can back out of it. The hold is
    // all-or-nothing, so one participant pulling out unwinds the whole thing and
    // refunds everyone — identical to declining, just reached from the Cancel button.
    const isSplitParticipant =
      !isOwner && !isFacilityAdmin && booking.paymentMode === 'split'
        ? (await query(
            `SELECT 1 FROM booking_payment_shares WHERE booking_id = $1 AND user_id = $2 LIMIT 1`,
            [bookingId, userId]
          )).rows.length > 0
        : false;

    if (!isOwner && !isFacilityAdmin && !isSplitParticipant) {
      return {
        success: false,
        error: 'Booking not found or unauthorized'
      };
    }

    // A held split-payment reservation isn't a "member bailed on a confirmed booking" —
    // it's an unresolved hold. Skip late-cancel/strike evaluation entirely and instead
    // unwind it: cancel, refund anyone who already paid their share, notify everyone.
    if (booking.paymentMode === 'split') {
      // The freed slot goes to the court waitlist (if the club uses one) in the same transaction.
      const { releaseBookingSlot } = await import('./waitlistService');
      await releaseBookingSlot(bookingId, async (client) => {
        await client.query(
          `UPDATE bookings SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [bookingId]
        );
        await client.query(
          `UPDATE booking_payment_shares SET status = 'cancelled', updated_at = NOW() WHERE booking_id = $1 AND status = 'pending'`,
          [bookingId]
        );
      });
      const { refundSplitPaymentShares } = await import('./stripeConnectService');
      const { notifySplitBookingCancelled } = await import('./splitCourtPaymentService');
      const { failed } = await refundSplitPaymentShares(bookingId);
      await notifySplitBookingCancelled(bookingId, 'cancelled', true);
      return {
        success: true,
        message: failed > 0 ? 'Cancelled; some refunds need manual follow-up' : undefined,
      };
    }

    // Evaluate cancellation rules
    const cancellationEval = await rulesEngine.evaluateCancellation({
      bookingId,
      userId: booking.userId,
      facilityId: booking.facilityId,
      reason
    });

    if (!cancellationEval.allowed) {
      return {
        success: false,
        error: cancellationEval.message || 'Cancellation is not allowed'
      };
    }

    // Calculate minutes before start (use facility timezone for accurate comparison)
    const facilityTzResult = await query('SELECT timezone FROM facilities WHERE id = $1', [booking.facilityId]);
    const facilityTz = facilityTzResult.rows[0]?.timezone || 'America/New_York';
    const { getFacilityLocalNow } = await import('./rulesEngine/RuleContext');
    const now = getFacilityLocalNow(facilityTz);
    // Create bookingStart using local components (same approach as combineDateAndTime)
    // so the comparison with facility-local "now" is accurate
    const [bYear, bMonth, bDay] = booking.bookingDate.split('-').map(Number);
    const [bHour, bMin] = booking.startTime.split(':').map(Number);
    const bookingStart = new Date(bYear, bMonth - 1, bDay, bHour, bMin, 0);
    const minutesBeforeStart = Math.floor((bookingStart.getTime() - now.getTime()) / 60000);

    // Update booking status; unsettled post-play bookings never charged
    const nextSettlement =
      booking.settlementStatus === 'unsettled' || booking.settlementStatus === 'settling'
        ? 'cancelled_unpaid'
        : booking.settlementStatus;
    // Cancel and hand the slot to the court waitlist (if the club uses one) in
    // one transaction under the court lock, so nobody can book it in between.
    const { releaseBookingSlot, isWaitlistBookingStrikeExempt } = await import('./waitlistService');
    await releaseBookingSlot(bookingId, (client) =>
      client.query(
        `UPDATE bookings
         SET status = 'cancelled',
             settlement_status = COALESCE($2, settlement_status),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [bookingId, nextSettlement ?? null]
      )
    );

    // A reservation the waitlist booked gets no automatic late-cancel strike
    // within the grace period (see isWaitlistLateCancelExempt).
    const strikeWillBeIssued =
      cancellationEval.strikeWillBeIssued &&
      !(await isWaitlistBookingStrikeExempt(bookingId, facilityTz).catch(() => false));

    // Record cancellation
    const cancellationId = await recordCancellation(
      bookingId,
      booking.userId,
      booking.facilityId,
      bookingStart,
      minutesBeforeStart,
      cancellationEval.isLateCancel,
      reason
    );

    // Issue strike if late cancel
    let strikeId: string | undefined;
    if (strikeWillBeIssued) {
      strikeId = await issueStrike(
        booking.userId,
        booking.facilityId,
        'late_cancel',
        `Late cancellation: canceled ${minutesBeforeStart} minutes before start`,
        bookingId
      );

      // Update cancellation with strike ID
      if (strikeId) {
        await query(
          `UPDATE booking_cancellations
           SET strike_issued = true, strike_id = $1
           WHERE id = $2`,
          [strikeId, cancellationId]
        );
      }
    }

    return {
      success: true,
      isLateCancel: cancellationEval.isLateCancel,
      strikeIssued: strikeWillBeIssued,
      message: cancellationEval.message
    };
  } catch (error) {
    console.error('Error cancelling booking:', error);
    return {
      success: false,
      error: 'Failed to cancel booking'
    };
  }
}

/**
 * Get booking by ID
 */
export async function getBookingById(bookingId: string): Promise<Booking | null> {
  try {
    const result = await query(
      `SELECT
        b.id,
        b.series_id as "seriesId",
        b.court_id as "courtId",
        b.user_id as "userId",
        b.facility_id as "facilityId",
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time as "startTime",
        b.end_time as "endTime",
        b.duration_minutes as "durationMinutes",
        b.status,
        b.settlement_status as "settlementStatus",
        b.payment_mode as "paymentMode",
        b.front_desk_amount_due_cents as "frontDeskAmountDueCents",
        b.front_desk_collected_at as "frontDeskCollectedAt",
        b.booking_type as "bookingType",
        b.notes,
        COALESCE(b.add_ball_machine, false) as "addBallMachine",
        b.ball_machine_pass_id as "ballMachinePassId",
        b.ball_machine_id as "ballMachineId",
        b.max_players as "maxPlayers",
        COALESCE(b.open_to_members, false) as "openToMembers",
        b.created_at as "createdAt",
        b.updated_at as "updatedAt",
        c.name as "courtName",
        u.full_name as "userName",
        u.email as "userEmail"
      FROM bookings b
      JOIN courts c ON b.court_id = c.id
      JOIN users u ON b.user_id = u.id
      WHERE b.id = $1`,
      [bookingId]
    );

    return result.rows.length > 0 ? result.rows[0] : null;
  } catch (error) {
    console.error('Error fetching booking:', error);
    return null;
  }
}

// =====================================================
// HELPER FUNCTIONS FOR RULES ENGINE
// =====================================================

/**
 * Record a booking cancellation
 */
async function recordCancellation(
  bookingId: string,
  userId: string,
  facilityId: string,
  bookingStartTime: Date,
  minutesBeforeStart: number,
  isLateCancel: boolean,
  reason?: string
): Promise<string | undefined> {
  try {
    const result = await query(
      `INSERT INTO booking_cancellations (
        booking_id, user_id, facility_id, booking_start_time,
        minutes_before_start, is_late_cancel, cancel_reason
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING id`,
      [bookingId, userId, facilityId, bookingStartTime, minutesBeforeStart, isLateCancel, reason]
    );
    return result.rows[0]?.id;
  } catch (error) {
    console.error('Failed to record cancellation:', error);
    return undefined;
  }
}

/**
 * Issue a strike to a user
 */
async function issueStrike(
  userId: string,
  facilityId: string,
  strikeType: 'no_show' | 'late_cancel' | 'violation' | 'manual',
  reason: string,
  relatedBookingId?: string,
  relatedRuleId?: string,
  issuedBy?: string,
  expiresInDays?: number
): Promise<string | undefined> {
  try {
    const expiresAt = expiresInDays
      ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000)
      : null;

    const result = await query(
      `INSERT INTO account_strikes (
        user_id, facility_id, strike_type, strike_reason,
        related_booking_id, related_rule_id, issued_by, expires_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id`,
      [userId, facilityId, strikeType, reason, relatedBookingId, relatedRuleId, issuedBy, expiresAt]
    );

    const strikeId = result.rows[0]?.id;

    // Fire-and-forget: send email + in-app notification
    if (strikeId) {
      sendStrikeNotifications(userId, facilityId, strikeType, reason, expiresAt?.toISOString() ?? null).catch((err) => console.error('Strike notification error:', err));
    }

    return strikeId;
  } catch (error) {
    console.error('Failed to issue strike:', error);
    return undefined;
  }
}

/**
 * Send email + in-app notifications after a strike is issued
 */
async function sendStrikeNotifications(
  userId: string,
  facilityId: string,
  strikeType: string,
  reason: string,
  expiresAt: string | null
): Promise<void> {
  try {
    // Fetch user email + name
    const userResult = await query(
      'SELECT email, full_name as "fullName" FROM users WHERE id = $1',
      [userId]
    );
    const user = userResult.rows[0];
    if (!user) return;

    // Fetch facility name
    const facilityResult = await query(
      'SELECT name FROM facilities WHERE id = $1',
      [facilityId]
    );
    const facilityName = facilityResult.rows[0]?.name || 'your facility';

    // Send email notification
    await sendStrikeIssuedEmail(user.email, user.fullName, strikeType, reason, facilityId, facilityName, expiresAt, userId);

    // Create in-app notification
    await notificationService.notifyStrikeIssued(userId, facilityName, strikeType, reason);

    // Check if user is now locked out (strike count >= threshold)
    const configResult = await query(
      `SELECT rule_config FROM facility_rule_configs frc
       JOIN booking_rule_definitions brd ON frc.rule_definition_id = brd.id
       WHERE frc.facility_id = $1 AND brd.rule_code = 'ACC-009' AND frc.is_enabled = true`,
      [facilityId]
    );
    const config = configResult.rows[0]?.rule_config || { strike_threshold: 3, strike_window_days: 30, lockout_days: 7 };
    const threshold = config.strike_threshold || 3;
    const windowDays = config.strike_window_days || 30;
    const lockoutDays = config.lockout_days || 7;

    const activeResult = await query(
      `SELECT COUNT(*) as count FROM account_strikes
       WHERE user_id = $1 AND facility_id = $2
         AND revoked = false
         AND issued_at > CURRENT_TIMESTAMP - INTERVAL '1 day' * $3`,
      [userId, facilityId, windowDays]
    );
    const activeCount = parseInt(activeResult.rows[0].count);

    if (activeCount >= threshold) {
      const lockoutEndsAt = new Date(Date.now() + lockoutDays * 24 * 60 * 60 * 1000).toISOString();
      await sendLockoutEmail(user.email, user.fullName, facilityId, facilityName, lockoutEndsAt, userId);
      await notificationService.notifyAccountLockedOut(userId, facilityName, lockoutEndsAt);
    }
  } catch (error) {
    console.error('Failed to send strike notifications:', error);
  }
}

/**
 * Get user's active strikes
 */
export async function getUserStrikes(
  userId: string,
  facilityId: string
): Promise<Array<{
  id: string;
  strikeType: string;
  strikeReason: string;
  issuedAt: Date;
  expiresAt?: Date;
}>> {
  try {
    const result = await query(
      `SELECT
        id,
        strike_type as "strikeType",
        strike_reason as "strikeReason",
        issued_at as "issuedAt",
        expires_at as "expiresAt"
      FROM account_strikes
      WHERE user_id = $1
        AND facility_id = $2
        AND revoked = false
        AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
      ORDER BY issued_at DESC`,
      [userId, facilityId]
    );
    return result.rows;
  } catch (error) {
    console.error('Failed to get user strikes:', error);
    return [];
  }
}

/**
 * Mark a booking as no-show
 */
export async function markNoShow(
  bookingId: string,
  markedBy: string,
  reason?: string
): Promise<{ success: boolean; strikeId?: string; error?: string }> {
  try {
    // Get booking details
    const bookingResult = await query(
      `SELECT user_id as "userId", facility_id as "facilityId" FROM bookings WHERE id = $1`,
      [bookingId]
    );

    if (bookingResult.rows.length === 0) {
      return { success: false, error: 'Booking not found' };
    }

    const userId = bookingResult.rows[0].userId;
    const facilityId = bookingResult.rows[0].facilityId;

    // Update booking
    await query(
      `UPDATE bookings
       SET no_show_marked = true, status = 'completed', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [bookingId]
    );

    // Issue strike
    const strikeId = await issueStrike(
      userId,
      facilityId,
      'no_show',
      reason || 'Did not show up for reservation',
      bookingId,
      undefined,
      markedBy
    );

    return { success: true, strikeId };
  } catch (error) {
    console.error('Failed to mark no-show:', error);
    return { success: false, error: 'Failed to mark no-show' };
  }
}

/**
 * Check in for a booking
 */
export async function checkInBooking(
  bookingId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    // Verify booking exists, is confirmed, and facility/court/member are all active
    const bookingCheck = await query(
      `SELECT b.id, b.user_id, b.facility_id, b.court_id,
              f.status as facility_status, f.name as facility_name,
              c.status as court_status, c.name as court_name,
              fm.status as member_status
       FROM bookings b
       JOIN facilities f ON b.facility_id = f.id
       JOIN courts c ON b.court_id = c.id
       LEFT JOIN facility_memberships fm ON b.user_id = fm.user_id AND b.facility_id = fm.facility_id
       WHERE b.id = $1 AND b.status = 'confirmed'`,
      [bookingId]
    );

    if (bookingCheck.rows.length === 0) {
      return { success: false, error: 'Booking not found or not confirmed' };
    }

    const booking = bookingCheck.rows[0];

    if (booking.facility_status === 'suspended' || booking.facility_status === 'closed') {
      return { success: false, error: `${booking.facility_name} is currently ${booking.facility_status} and check-ins are not available.` };
    }
    if (booking.court_status === 'maintenance' || booking.court_status === 'closed') {
      return { success: false, error: `${booking.court_name} is currently ${booking.court_status === 'maintenance' ? 'under maintenance' : 'closed'}.` };
    }
    if (booking.member_status === 'suspended') {
      return { success: false, error: 'Your membership is currently suspended. Please contact the facility.' };
    }

    const result = await query(
      `UPDATE bookings
       SET checked_in = true, checked_in_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'confirmed'
       RETURNING id`,
      [bookingId]
    );

    if (result.rows.length === 0) {
      return { success: false, error: 'Booking not found or not confirmed' };
    }

    return { success: true };
  } catch (error) {
    console.error('Failed to check in booking:', error);
    return { success: false, error: 'Failed to check in' };
  }
}

/**
 * Host-only: advertise (or withdraw) open spots on an existing booking to
 * other club members ("need 1 more for Tuesday 6pm"). Generic fill-a-spot,
 * not specific to Padel Social Play.
 */
export async function setBookingOpenToMembers(
  bookingId: string,
  userId: string,
  open: boolean,
  maxPlayers?: number
): Promise<{ success: boolean; error?: string }> {
  const result = await query(
    `UPDATE bookings
     SET open_to_members = $3,
         max_players = COALESCE($4, max_players),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND user_id = $2 AND status = 'confirmed'
     RETURNING id`,
    [bookingId, userId, open, maxPlayers ?? null]
  );

  if (result.rows.length === 0) {
    return { success: false, error: 'Booking not found, not confirmed, or not owned by this member' };
  }
  return { success: true };
}

/**
 * A club member claims an open spot on someone else's booking. Adds them to
 * booking_participants (the existing "who's on this booking" ledger) and
 * notifies the host, mirroring bulletinBoardService's drill-signup pattern.
 */
export async function claimOpenSpot(
  bookingId: string,
  userId: string
): Promise<{ success: boolean; error?: string }> {
  const bookingResult = await query(
    `SELECT b.id, b.user_id as "hostUserId", b.facility_id as "facilityId",
            b.max_players as "maxPlayers", b.booking_date as "bookingDate",
            b.start_time as "startTime", c.name as "courtName",
            u.full_name as "hostName"
     FROM bookings b
     JOIN courts c ON b.court_id = c.id
     JOIN users u ON b.user_id = u.id
     WHERE b.id = $1 AND b.open_to_members = true AND b.status = 'confirmed'`,
    [bookingId]
  );

  if (bookingResult.rows.length === 0) {
    return { success: false, error: 'This booking is not open to new players' };
  }
  const booking = bookingResult.rows[0];

  if (booking.hostUserId === userId) {
    return { success: false, error: 'You are already the host of this booking' };
  }

  const membershipCheck = await query(
    `SELECT 1 FROM facility_memberships WHERE user_id = $1 AND facility_id = $2 AND status = 'active' LIMIT 1`,
    [userId, booking.facilityId]
  );
  if (membershipCheck.rows.length === 0) {
    return { success: false, error: 'Only club members can claim an open spot' };
  }

  return transaction(async client => {
    const countResult = await client.query(
      `SELECT COUNT(*)::int as count FROM booking_participants WHERE booking_id = $1`,
      [bookingId]
    );
    const claimedSoFar = countResult.rows[0].count as number;
    const maxPlayers = booking.maxPlayers as number | null;
    // +1 accounts for the host, who isn't a booking_participants row.
    if (maxPlayers != null && claimedSoFar + 1 >= maxPlayers) {
      return { success: false, error: 'This spot has already been filled' };
    }

    const insert = await client.query(
      `INSERT INTO booking_participants (booking_id, user_id, added_by)
       VALUES ($1, $2, $2)
       ON CONFLICT (booking_id, user_id) DO NOTHING
       RETURNING id`,
      [bookingId, userId]
    );
    if (insert.rows.length === 0) {
      return { success: false, error: 'You have already claimed a spot on this booking' };
    }

    // If the booking is now full, stop advertising it.
    const newCount = claimedSoFar + 1;
    if (maxPlayers != null && newCount + 1 >= maxPlayers) {
      await client.query(`UPDATE bookings SET open_to_members = false WHERE id = $1`, [bookingId]);
    }

    return { success: true };
  }).then(async result => {
    if (result.success) {
      const claimant = await query(`SELECT full_name FROM users WHERE id = $1`, [userId]);
      const claimantName = claimant.rows[0]?.full_name || 'A member';
      await notificationService.createNotification(
        booking.hostUserId,
        'Spot filled',
        `${claimantName} joined your ${booking.courtName} booking on ${booking.bookingDate} at ${booking.startTime}`,
        'booking_open_spot_claimed',
        { actionUrl: '/my-reservations' }
      );
    }
    return result;
  });
}
