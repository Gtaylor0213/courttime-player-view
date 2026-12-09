/**
 * Admin API Routes
 * Handles admin-specific operations for facility management
 */

import express from 'express';
import { checkReservationType, sameCourtSet } from '../../src/services/reservationTypeGuard';
import { query } from '../../src/database/connection';
import { validateBooking } from '../../src/services/bookingService';
import {
  getBookingSeries,
  updateBookingSeries,
  cancelBookingSeries,
  parseCourtChanges,
} from '../../src/services/bookingSeriesService';
import {
  findDuplicateEmailBlast,
  getEmailBlastJob,
  getLatestEmailBlastJob,
  startEmailBlast,
} from '../../src/services/emailBlastService';
import { FacilityLogoError, normalizeFacilityLogo } from '../../src/services/facilityLogo';
import { EMAIL_TEMPLATE_TYPES, renderTemplate, renderPlainTextBody, wrapInEmailLayout, getSampleVariables, insertGateCodeLine, buildCalendarButtonsHtml } from '../../src/services/emailTemplateDefaults';
import { getGateCodeSettings, getActiveGateCode, setGateCode } from '../../src/services/gateCodeService';
import {
  ReservationTypeInputError,
  resetFacilityReservationTypes,
  saveFacilityReservationTypes,
} from '../../src/services/facilityReservationTypeService';
import { buildSetupInviteCtaHtml } from '../../src/services/memberSetupInviteService';
import {
  createSplitCourt,
  planSplitCourtChanges,
  deleteCourt,
  updateCourtsBulk,
  assertPaidCourtConfig,
} from '../../src/services/courtService';
import {
  initiateCourtAddPayment,
  finalizeCourtAddPayment,
} from '../../src/services/courtAddService';
import { syncFacilitySubscriptionCourts } from '../../src/services/paymentService';
import { inviteAdmin, getFacilityAdmins, removeAdmin } from '../../src/services/adminService';
import {
  getCurrentTermsVersion,
  getTermsAcceptanceSummaryForFacility,
  getTermsVersionHistory,
  publishTermsVersion
} from '../../src/services/termsService';
import {
  getCurrentGeneralRulesVersion,
  getGeneralRulesAcceptanceSummaryForFacility,
  getGeneralRulesVersionHistory,
  publishGeneralRulesVersion
} from '../../src/services/generalRulesService';
import {
  getCurrentCourtWaiver,
  getCourtWaiverAcceptanceSummary,
  publishCourtWaiver,
  removeCourtWaiver,
} from '../../src/services/courtWaiverService';
import { isFeatureEnabled } from '../../src/services/featureFlagService';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';
import { replaceAllCourtOperatingConfigsForFacility } from '../../src/services/courtOperatingConfigSync';
import {
  getFacilityRevenueReport,
  getFacilityRevenueThisMonth,
} from '../../src/services/facilityRevenueService';
import { facilityOperatingHoursScheduleFingerprint } from '../../shared/utils/operatingHours';
import {
  applyAdvanceRuleToBookingRules,
  normalizeAdvanceDays,
  upsertAcc005Rule,
} from '../../src/services/advanceRuleSync';
import {
  isFacilityAdminUser,
  facilityIdForCourt,
  facilityIdForBooking,
  facilityIdForSeries,
  facilityIdForAdminRecord,
} from '../middleware/facilityAdmin';

const router = express.Router();

async function requireFacilityAdmin(
  facilityId: string,
  userId: string | undefined
): Promise<boolean> {
  return isFacilityAdminUser(facilityId, userId);
}

/**
 * Every route in this router is an admin operation. Authorize by resolving the
 * target facility from the route param and confirming the authenticated caller
 * administers it. Registered per param name via router.param so it runs before
 * the matched handler. The one param-less route (/courts/bulk-update) guards
 * itself inline.
 */
function guardParam(resolve: (value: string) => Promise<string | null>) {
  return async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
    value: string
  ): Promise<void> => {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }
      const facilityId = await resolve(value);
      if (!facilityId) {
        res.status(404).json({ success: false, error: 'Resource not found' });
        return;
      }
      if (!(await isFacilityAdminUser(facilityId, userId))) {
        res.status(403).json({ success: false, error: 'Facility admin access required' });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

router.param('facilityId', guardParam(async (id) => id));
router.param('courtId', guardParam(facilityIdForCourt));
router.param('bookingId', guardParam(facilityIdForBooking));
router.param('seriesId', guardParam(facilityIdForSeries));
router.param('adminId', guardParam(facilityIdForAdminRecord));

function toDurationMinutes(value: any, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  // Legacy/admin UI may provide hour-like values (e.g. "2") in the minutes field.
  return n <= 12 ? Math.round(n * 60) : Math.round(n);
}

function normalizeBookingRulesPayload(bookingRules: any): any {
  if (!bookingRules || typeof bookingRules !== 'object') return bookingRules;

  const toBoolean = (value: any, fallback: boolean): boolean => {
    if (value === undefined || value === null) return fallback;
    return !!value;
  };
  const toNumber = (value: any, fallback: number): number => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const pickNumber = (primary: any, secondary: any, fallback: number): number => {
    const tryNum = (v: any): number | undefined => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    return tryNum(primary) ?? tryNum(secondary) ?? fallback;
  };
  const firstPositiveWeeklyLimit = (...candidates: any[]): number => {
    for (const v of candidates) {
      if (v === undefined || v === null || v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    return 0;
  };
  const pickEnabled = (preferred: any, legacyEnabled: any, legacyUnlimited: any, fallback: boolean): boolean => {
    if (preferred !== undefined && preferred !== null) return !!preferred;
    if (legacyEnabled !== undefined && legacyEnabled !== null) return !!legacyEnabled;
    if (legacyUnlimited !== undefined && legacyUnlimited !== null) return !legacyUnlimited;
    return fallback;
  };

  const existingDaysInAdvance = bookingRules.daysInAdvance || {};
  const existingMaxReservationDuration = bookingRules.maxReservationDuration || {};
  const existingMaxReservationDurationByCourtType = bookingRules.maxReservationDurationByCourtType || {};
  const existingUserLimits = bookingRules.userLimits || {};
  const existingPerWeekIndividual = existingUserLimits.perWeekIndividual || {};
  const existingPerWeekHousehold = existingUserLimits.perWeekHousehold || {};
  const existingPerDayIndividual = existingUserLimits.perDayIndividual || {};
  const existingPerDayHousehold = existingUserLimits.perDayHousehold || {};

  const maxReservationDurationEnabled = pickEnabled(
    bookingRules.maxReservationDurationEnabled,
    existingMaxReservationDuration.enabled,
    bookingRules.maxBookingDurationUnlimited,
    false
  );
  const maxDurationFallbackRaw = pickNumber(existingMaxReservationDuration.limit, bookingRules.maxBookingDurationHours, 2);
  const maxDurationFallback = maxDurationFallbackRaw > 0
    ? Math.round(maxDurationFallbackRaw * (maxDurationFallbackRaw <= 12 ? 60 : 1))
    : 120;
  const maxReservationDurationLimit = toDurationMinutes(
    bookingRules.maxReservationDurationMinutes,
    maxDurationFallback
  );

  const maxReservationDurationByCourtTypeEnabled = pickEnabled(
    bookingRules.maxReservationDurationByCourtTypeEnabled,
    existingMaxReservationDurationByCourtType.enabled,
    undefined,
    false
  );
  const maxReservationDurationTennisMinutes = toDurationMinutes(
    bookingRules.maxReservationDurationTennisMinutes ?? existingMaxReservationDurationByCourtType.tennisMinutes,
    maxReservationDurationLimit
  );
  const maxReservationDurationPickleballMinutes = toDurationMinutes(
    bookingRules.maxReservationDurationPickleballMinutes ?? existingMaxReservationDurationByCourtType.pickleballMinutes,
    maxReservationDurationLimit
  );

  const merged: Record<string, any> = {
    ...bookingRules,
    restrictionType: bookingRules.restrictionType === 'address' ? 'address' : 'account',
    restrictionsApplyToAdmins: false,
    peakHoursApplyToAdmins: false,
    weekendPolicyApplyToAdmins: false,
    daysInAdvance: {
      enabled: pickEnabled(
        bookingRules.daysInAdvanceEnabled,
        existingDaysInAdvance.enabled,
        bookingRules.advanceBookingDaysUnlimited,
        false
      ),
      limit: pickNumber(bookingRules.daysInAdvance, bookingRules.advanceBookingDays, toNumber(existingDaysInAdvance.limit, 14)),
    },
    maxReservationDuration: {
      enabled: maxReservationDurationEnabled,
      limit: maxReservationDurationLimit,
    },
    maxReservationDurationByCourtType: {
      enabled: maxReservationDurationByCourtTypeEnabled,
      tennisMinutes: maxReservationDurationTennisMinutes,
      pickleballMinutes: maxReservationDurationPickleballMinutes,
    },
    userLimits: {
      perWeekIndividual: {
        // Same argument order as daysInAdvance / maxReservationDuration: flat toggle, nested
        // fallback, then "unlimited" flag (inverted by pickEnabled). Do not pass nested `enabled`
        // as the unlimited slot — that inverted it and flipped weekly caps off on every save.
        enabled: pickEnabled(
          bookingRules.courtsPerWeekUserEnabled,
          existingPerWeekIndividual.enabled,
          bookingRules.maxBookingsPerWeekUnlimited,
          false
        ),
        limit:
          firstPositiveWeeklyLimit(
            bookingRules.courtsPerWeekUser,
            existingPerWeekIndividual.limit,
            bookingRules.maxBookingsPerWeek
          ) || toNumber(existingPerWeekIndividual.limit, 0),
      },
      perWeekHousehold: {
        enabled: toBoolean(bookingRules.courtsPerWeekHouseholdEnabled, toBoolean(existingPerWeekHousehold.enabled, false)),
        limit: pickNumber(
          bookingRules.courtsPerWeekHousehold,
          bookingRules.maxBookingsPerWeekHousehold,
          toNumber(existingPerWeekHousehold.limit, 0)
        ),
      },
      perDayIndividual: {
        enabled: toBoolean(bookingRules.courtsPerDayUserEnabled, toBoolean(existingPerDayIndividual.enabled, false)),
        limit: toNumber(
          bookingRules.courtsPerDayUser !== undefined ? bookingRules.courtsPerDayUser : existingPerDayIndividual.limit,
          0
        ),
      },
      perDayHousehold: {
        enabled: toBoolean(bookingRules.courtsPerDayHouseholdEnabled, toBoolean(existingPerDayHousehold.enabled, false)),
        limit: toNumber(
          bookingRules.courtsPerDayHousehold !== undefined ? bookingRules.courtsPerDayHousehold : existingPerDayHousehold.limit,
          0
        ),
      },
    },
    hasPeakHours: !!bookingRules.hasPeakHours,
    peakHoursSlots: Array.isArray(bookingRules.peakHoursSlots) ? bookingRules.peakHoursSlots : [],
  };

  // Mirror nested weekly cap into flat keys on every save so DB JSON and player enforcement stay aligned.
  const ind = merged.userLimits?.perWeekIndividual;
  if (ind) {
    merged.courtsPerWeekUser = String(Number(ind.limit) || 0);
    merged.courtsPerWeekUserEnabled = !!ind.enabled;
    merged.maxBookingsPerWeek = String(Number(ind.limit) || 0);
    merged.maxBookingsPerWeekUnlimited = !ind.enabled;
  }

  const dayInd = merged.userLimits?.perDayIndividual;
  if (dayInd) {
    merged.courtsPerDayUser = String(Number(dayInd.limit) || 0);
    merged.courtsPerDayUserEnabled = !!dayInd.enabled;
    merged.maxBookingsPerDayUnlimited = !dayInd.enabled;
  }

  const dayHh = merged.userLimits?.perDayHousehold;
  if (dayHh) {
    merged.courtsPerDayHousehold = String(Number(dayHh.limit) || 0);
    merged.courtsPerDayHouseholdEnabled = !!dayHh.enabled;
  }

  const weekHh = merged.userLimits?.perWeekHousehold;
  if (weekHh) {
    merged.courtsPerWeekHousehold = String(Number(weekHh.limit) || 0);
    merged.courtsPerWeekHouseholdEnabled = !!weekHh.enabled;
    merged.maxBookingsPerWeekHousehold = String(Number(weekHh.limit) || 0);
    merged.maxBookingsPerWeekHouseholdUnlimited = !weekHh.enabled;
  }

  // Mirror max reservation duration into legacy flat keys on every save (same idea as weekly caps).
  // Player Club Info and older readers use maxBookingDurationHours / maxBookingDurationUnlimited;
  // without this, facilities.booking_rules keeps stale hours while nested maxReservationDuration
  // (and CRT-005) reflect the real cap.
  const mrd = merged.maxReservationDuration;
  if (mrd && typeof mrd === 'object') {
    merged.maxReservationDurationEnabled = !!mrd.enabled;
    merged.maxBookingDurationUnlimited = !mrd.enabled;
    if (mrd.enabled && typeof mrd.limit === 'number' && mrd.limit > 0) {
      merged.maxReservationDurationMinutes = String(Math.round(mrd.limit));
      const hours = mrd.limit / 60;
      merged.maxBookingDurationHours =
        Number.isInteger(hours) ? String(hours) : String(Math.round(hours * 100) / 100);
    }
  }

  // Mirror max-duration-by-court-type into flat keys on every save (same idea as maxReservationDuration).
  const mrdByType = merged.maxReservationDurationByCourtType;
  if (mrdByType && typeof mrdByType === 'object') {
    merged.maxReservationDurationByCourtTypeEnabled = !!mrdByType.enabled;
    merged.maxReservationDurationTennisMinutes = String(Math.round(mrdByType.tennisMinutes) || 0);
    merged.maxReservationDurationPickleballMinutes = String(Math.round(mrdByType.pickleballMinutes) || 0);
  }

  // Mirror days in advance into every key Club Info / web admin / the engine fallback read, and
  // keep a usable limit so an enabled rule with a blank box doesn't diverge between stores.
  applyAdvanceRuleToBookingRules(
    merged,
    !!merged.daysInAdvance?.enabled,
    normalizeAdvanceDays(merged.daysInAdvance?.limit)
  );

  delete merged.adminRestrictions;

  return merged;
}

/**
 * GET /api/admin/dashboard/:facilityId
 * Get dashboard statistics for a facility
 */
router.get('/dashboard/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;

    // Get total bookings for this month
    const bookingsResult = await query(`
      SELECT COUNT(*) as total_bookings
      FROM bookings
      WHERE facility_id = $1
        AND booking_date >= DATE_TRUNC('month', CURRENT_DATE)
        AND booking_date < DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
        AND status != 'cancelled'
    `, [facilityId]);

    // Get bookings from last month for comparison
    const lastMonthBookingsResult = await query(`
      SELECT COUNT(*) as total_bookings
      FROM bookings
      WHERE facility_id = $1
        AND booking_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
        AND booking_date < DATE_TRUNC('month', CURRENT_DATE)
        AND status != 'cancelled'
    `, [facilityId]);

    // Get active members count
    const membersResult = await query(`
      SELECT COUNT(*) as active_members
      FROM facility_memberships
      WHERE facility_id = $1
        AND status = 'active'
    `, [facilityId]);

    // Get members from last month for comparison
    const lastMonthMembersResult = await query(`
      SELECT COUNT(*) as active_members
      FROM facility_memberships
      WHERE facility_id = $1
        AND status = 'active'
        AND start_date < DATE_TRUNC('month', CURRENT_DATE)
    `, [facilityId]);

    // Get court utilization (bookings vs available slots)
    const utilizationResult = await query(`
      SELECT
        COUNT(DISTINCT c.id) as total_courts,
        COUNT(b.id) as total_bookings
      FROM courts c
      LEFT JOIN bookings b ON c.id = b.court_id
        AND b.booking_date >= DATE_TRUNC('month', CURRENT_DATE)
        AND b.booking_date < DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
        AND b.status != 'cancelled'
      WHERE c.facility_id = $1
        AND c.status = 'available'
    `, [facilityId]);

    // Get recent activity (last 10 bookings)
    const recentActivityResult = await query(`
      SELECT
        b.id,
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time as "startTime",
        b.end_time as "endTime",
        u.full_name as "userName",
        c.name as "courtName",
        b.status,
        b.created_at as "createdAt"
      FROM bookings b
      JOIN users u ON b.user_id = u.id
      JOIN courts c ON b.court_id = c.id
      WHERE b.facility_id = $1
      ORDER BY b.created_at DESC
      LIMIT 10
    `, [facilityId]);

    const { revenueCents, breakdown: revenueBreakdown } = await getFacilityRevenueThisMonth(facilityId);

    const totalBookings = parseInt(bookingsResult.rows[0]?.total_bookings || 0);
    const lastMonthBookings = parseInt(lastMonthBookingsResult.rows[0]?.total_bookings || 0);
    const bookingsChange = lastMonthBookings > 0
      ? Math.round(((totalBookings - lastMonthBookings) / lastMonthBookings) * 100)
      : 0;

    const activeMembers = parseInt(membersResult.rows[0]?.active_members || 0);
    const lastMonthMembers = parseInt(lastMonthMembersResult.rows[0]?.active_members || 0);
    const newMembers = Math.max(0, activeMembers - lastMonthMembers);

    const totalCourts = parseInt(utilizationResult.rows[0]?.total_courts || 0);
    const totalSlots = totalCourts * 30 * 12; // Approximate: courts * days * hours per day
    const bookedSlots = parseInt(utilizationResult.rows[0]?.total_bookings || 0);
    const utilization = totalSlots > 0 ? Math.round((bookedSlots / totalSlots) * 100) : 0;

    res.json({
      success: true,
      data: {
        stats: {
          totalBookings,
          bookingsChange,
          activeMembers,
          newMembers,
          courtUtilization: utilization,
          revenueCents,
          revenueDollars: (revenueCents / 100).toFixed(2),
          revenueBreakdown: {
            courtBooking: revenueBreakdown.courtBooking,
            bulletinSignup: revenueBreakdown.bulletinSignup,
            paymentItem: revenueBreakdown.paymentItem,
          },
        },
        recentActivity: recentActivityResult.rows
      }
    });
  } catch (error: any) {
    console.error('Error fetching dashboard stats:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * GET /api/admin/revenue/:facilityId
 * Revenue totals and transaction log for a facility.
 * Query params: months (default 12), limit (default 50)
 */
router.get('/revenue/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const months = Math.min(24, Math.max(1, parseInt(String(req.query.months ?? '12'))));
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '50'))));

    const { totals, monthly, transactions } = await getFacilityRevenueReport(facilityId, months, limit);

    res.json({
      success: true,
      data: {
        totals,
        monthly,
        transactions,
      }
    });
  } catch (error: any) {
    console.error('Error fetching revenue:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PATCH /api/admin/facilities/:facilityId
 * Update facility information
 */
router.patch('/facilities/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const {
      name,
      type,
      address,
      primaryLocationLabel,
      streetAddress,
      city,
      state,
      zipCode,
      phone,
      email,
      description,
      operatingHours,
      timezone,
      primaryContact,
      secondaryContacts,
      bookingRules
    } = req.body;

    let logoUrl: string | null | undefined;
    try {
      logoUrl = await normalizeFacilityLogo(req.body.logoUrl);
    } catch (error) {
      if (error instanceof FacilityLogoError) {
        return res.status(400).json({ success: false, error: error.message });
      }
      throw error;
    }

    let priorOperatingHoursFingerprint: string | undefined;
    if (operatingHours !== undefined) {
      const priorHoursRow = await query(
        `SELECT operating_hours FROM facilities WHERE id = $1`,
        [facilityId]
      );
      priorOperatingHoursFingerprint = facilityOperatingHoursScheduleFingerprint(
        priorHoursRow.rows[0]?.operating_hours
      );
    }

    if (
      bookingRules?.maxReservationDurationByCourtTypeEnabled === true &&
      !(await isFeatureEnabled(facilityId, FEATURE_FLAGS.COURT_TYPE_MAX_DURATION))
    ) {
      return res.status(403).json({ success: false, error: 'Max duration by court type is not enabled for this facility' });
    }

    const normalizedBookingRules = normalizeBookingRulesPayload(bookingRules);
    // Extract generalRules from bookingRules if provided
    const generalRules = normalizedBookingRules?.generalRules ?? null;
    const serializedBookingRules = normalizedBookingRules ? JSON.stringify(normalizedBookingRules) : null;

    const result = await query(`
      UPDATE facilities
      SET
        name = COALESCE($1, name),
        type = COALESCE($2, type),
        address = COALESCE($3, address),
        phone = COALESCE($4, phone),
        email = COALESCE($5, email),
        description = COALESCE($6, description),
        operating_hours = COALESCE($7, operating_hours),
        street_address = COALESCE($8, street_address),
        city = COALESCE($9, city),
        state = COALESCE($10, state),
        zip_code = COALESCE($11, zip_code),
        logo_url = COALESCE($12, logo_url),
        timezone = COALESCE($13, timezone),
        general_rules = COALESCE($14, general_rules),
        booking_rules = COALESCE($15, booking_rules),
        primary_location_label = COALESCE($16, primary_location_label),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $17
      RETURNING
        id,
        name,
        type,
        address,
        primary_location_label as "primaryLocationLabel",
        street_address as "streetAddress",
        city,
        state,
        zip_code as "zipCode",
        phone,
        email,
        description,
        operating_hours as "operatingHours",
        timezone,
        logo_url as "logoUrl",
        general_rules as "generalRules",
        created_at as "createdAt",
        updated_at as "updatedAt"
    `, [name, type, address, phone, email, description, operatingHours, streetAddress, city, state, zipCode, logoUrl, timezone, generalRules, serializedBookingRules, primaryLocationLabel, facilityId]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Facility not found'
      });
    }

    // Save contacts to facility_contacts table
    if (primaryContact) {
      try {
        const existing = await query(
          `SELECT id FROM facility_contacts WHERE facility_id = $1 AND is_primary = true LIMIT 1`,
          [facilityId]
        );
        if (existing.rows.length > 0) {
          await query(
            `UPDATE facility_contacts SET name = $1, email = $2, phone = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4`,
            [primaryContact.name, primaryContact.email, primaryContact.phone, existing.rows[0].id]
          );
        } else {
          await query(
            `INSERT INTO facility_contacts (facility_id, name, email, phone, is_primary, role, is_active) VALUES ($1, $2, $3, $4, true, 'Primary Contact', true)`,
            [facilityId, primaryContact.name, primaryContact.email, primaryContact.phone]
          );
        }
      } catch (contactErr) {
        console.error('Error saving primary contact:', contactErr);
      }
    }

    if (secondaryContacts && Array.isArray(secondaryContacts)) {
      try {
        // Remove old secondary contacts and replace
        await query(`DELETE FROM facility_contacts WHERE facility_id = $1 AND is_primary = false`, [facilityId]);
        for (const contact of secondaryContacts) {
          if (contact.name || contact.email || contact.phone) {
            await query(
              `INSERT INTO facility_contacts (facility_id, name, email, phone, is_primary, is_active) VALUES ($1, $2, $3, $4, false, true)`,
              [facilityId, contact.name, contact.email, contact.phone]
            );
          }
        }
      } catch (secErr) {
        console.error('Error saving secondary contacts:', secErr);
      }
    }

    // Save booking rules to facility_rules table (legacy storage for restriction type, peak hours, weekend policy)
    if (normalizedBookingRules) {
      try {
        // Upsert restriction type only (new simplified rules use facilities.booking_rules JSON)
        const bookingLimitConfig = JSON.stringify({
          restriction_type: normalizedBookingRules.restrictionType || 'account',
        });

        const existingLimit = await query(
          `SELECT id FROM facility_rules WHERE facility_id = $1 AND rule_type = 'booking_limit' LIMIT 1`,
          [facilityId]
        );
        if (existingLimit.rows.length > 0) {
          await query(`UPDATE facility_rules SET rule_config = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
            [bookingLimitConfig, existingLimit.rows[0].id]);
        } else {
          await query(
            `INSERT INTO facility_rules (facility_id, rule_type, rule_name, rule_description, rule_config)
             VALUES ($1, 'booking_limit', 'Default Booking Limits', 'Default booking limits', $2)`,
            [facilityId, bookingLimitConfig]
          );
        }

        // Keep CRT-005 in sync immediately when admin saves settings.
        const crt005Def = await query(
          `SELECT id FROM booking_rule_definitions WHERE rule_code = 'CRT-005' LIMIT 1`
        );
        if (crt005Def.rows.length > 0) {
          const crt005RuleDefinitionId = crt005Def.rows[0].id;
          const maxDurationEnabled = !!normalizedBookingRules.maxReservationDuration?.enabled;
          const maxDurationMinutes = toDurationMinutes(normalizedBookingRules.maxReservationDuration?.limit, 120);
          const maxDurationByCourtType = normalizedBookingRules.maxReservationDurationByCourtType;

          if (maxDurationEnabled) {
            await query(
              `INSERT INTO facility_rule_configs (facility_id, rule_definition_id, rule_config, is_enabled)
               VALUES ($1, $2, $3::jsonb, true)
               ON CONFLICT (facility_id, rule_definition_id)
               DO UPDATE SET
                 rule_config = EXCLUDED.rule_config,
                 is_enabled = true,
                 updated_at = CURRENT_TIMESTAMP`,
              [
                facilityId,
                crt005RuleDefinitionId,
                JSON.stringify({
                  max_duration_minutes: maxDurationMinutes,
                  max_duration_by_court_type: maxDurationByCourtType && typeof maxDurationByCourtType === 'object'
                    ? {
                        enabled: !!maxDurationByCourtType.enabled,
                        tennisMinutes: Number(maxDurationByCourtType.tennisMinutes) || 0,
                        pickleballMinutes: Number(maxDurationByCourtType.pickleballMinutes) || 0,
                      }
                    : undefined,
                })
              ]
            );
          } else {
            await query(
              `DELETE FROM facility_rule_configs
               WHERE facility_id = $1 AND rule_definition_id = $2`,
              [facilityId, crt005RuleDefinitionId]
            );
          }
        }

        // Keep ACC-005 (days in advance) in sync server-side too, so enforcement can't lag
        // Club Info if the client's follow-up rules sync fails.
        await upsertAcc005Rule(
          facilityId,
          !!normalizedBookingRules.daysInAdvance?.enabled,
          normalizeAdvanceDays(normalizedBookingRules.daysInAdvance?.limit)
        );

        // Keep ACC-002 (weekly + daily caps) in sync from normalized booking rules so enforcement matches admin saves
        // even if the client bulk rules API is skipped or fails.
        const acc002Def = await query(
          `SELECT id FROM booking_rule_definitions WHERE rule_code = 'ACC-002' LIMIT 1`
        );
        if (acc002Def.rows.length > 0) {
          const acc002RuleDefinitionId = acc002Def.rows[0].id;
          const weeklyEnabled = !!normalizedBookingRules.userLimits?.perWeekIndividual?.enabled;
          const weeklyLimit = Number(normalizedBookingRules.userLimits?.perWeekIndividual?.limit) || 1;
          const dayInd = normalizedBookingRules.userLimits?.perDayIndividual;
          const dailyEnabled = !!dayInd?.enabled && (Number(dayInd.limit) || 0) > 0;
          const dailyLimit = Math.max(1, Number(dayInd?.limit) || 1);

          const weeklyOn = weeklyEnabled && weeklyLimit > 0;

          const prevRow = await query(
            `SELECT rule_config AS "ruleConfig" FROM facility_rule_configs
             WHERE facility_id = $1 AND rule_definition_id = $2`,
            [facilityId, acc002RuleDefinitionId]
          );
          let prevCfg: Record<string, unknown> = {};
          const rawPrev = prevRow.rows[0]?.ruleConfig;
          if (rawPrev && typeof rawPrev === 'object') {
            prevCfg = rawPrev as Record<string, unknown>;
          } else if (typeof rawPrev === 'string') {
            try {
              prevCfg = JSON.parse(rawPrev) as Record<string, unknown>;
            } catch {
              prevCfg = {};
            }
          }

          if (!weeklyOn && !dailyEnabled) {
            await query(
              `DELETE FROM facility_rule_configs
               WHERE facility_id = $1 AND rule_definition_id = $2`,
              [facilityId, acc002RuleDefinitionId]
            );
          } else {
            const nextCfg: Record<string, unknown> = { ...prevCfg };
            if (weeklyOn) {
              nextCfg.max_per_week = weeklyLimit;
              nextCfg.window_type = 'calendar_week';
              nextCfg.include_canceled = false;
            } else {
              delete nextCfg.max_per_week;
            }
            nextCfg.max_per_day_enabled = dailyEnabled;
            nextCfg.max_per_day = dailyEnabled ? dailyLimit : 0;

            await query(
              `INSERT INTO facility_rule_configs (facility_id, rule_definition_id, rule_config, is_enabled)
               VALUES ($1, $2, $3::jsonb, true)
               ON CONFLICT (facility_id, rule_definition_id)
               DO UPDATE SET
                 rule_config = EXCLUDED.rule_config,
                 is_enabled = true,
                 updated_at = CURRENT_TIMESTAMP`,
              [facilityId, acc002RuleDefinitionId, JSON.stringify(nextCfg)]
            );
          }
        }

        // Peak policy in facility_rule_configs must match facilities.booking_rules so enforcement works
        // even if the admin client's /api/rules/.../bulk call fails or is blocked.
        const truthyUnlimitedPeak = (v: any) =>
          v === true || v === 1 || (typeof v === 'string' && v.toLowerCase() === 'true');
        const buildPeakWindowsForEngine = (br: any) => {
          const slots = Array.isArray(br.peakHoursSlots) ? br.peakHoursSlots : [];
          return slots.map((slot: any) => {
            const slotRules = slot.rules ?? {};
            const g = (c: string, s: string) => slotRules[c] ?? slotRules[s];
            const u = (x: any) => truthyUnlimitedPeak(x);
            const maxDay = g('maxBookingsPerDayUnlimited', 'max_bookings_per_day_unlimited');
            const valDay = g('maxBookingsPerDay', 'max_bookings_per_day');
            const maxDayH = g('maxBookingsPerDayHouseholdUnlimited', 'max_bookings_per_day_household_unlimited');
            const valDayH = g('maxBookingsPerDayHousehold', 'max_bookings_per_day_household');
            const maxW = g('maxBookingsPerWeekUnlimited', 'max_bookings_per_week_unlimited');
            const valW = g('maxBookingsPerWeek', 'max_bookings_per_week');
            const maxWH = g('maxBookingsPerWeekHouseholdUnlimited', 'max_bookings_per_week_household_unlimited');
            const valWH = g('maxBookingsPerWeekHousehold', 'max_bookings_per_week_household');
            const maxD = g('maxDurationUnlimited', 'max_duration_unlimited');
            const valD = g('maxDurationHours', 'max_duration_hours');
            return {
              id: slot.id,
              days: Array.isArray(slot.days) ? slot.days : [],
              start_time: slot.startTime ?? slot.start_time ?? '17:00',
              end_time: slot.endTime ?? slot.end_time ?? '20:00',
              applies_to_all_courts: slot.appliesToAllCourts !== false && slot.applies_to_all_courts !== false,
              selected_court_ids:
                slot.appliesToAllCourts === false || slot.applies_to_all_courts === false
                  ? (slot.selectedCourtIds || slot.selected_court_ids || [])
                  : [],
              rules: {
                max_bookings_per_day: u(maxDay) ? -1 : (parseInt(String(valDay), 10) || 1),
                max_bookings_per_day_household: u(maxDayH) ? -1 : (parseInt(String(valDayH), 10) || 1),
                max_bookings_per_week: u(maxW) ? -1 : (parseInt(String(valW), 10) || 2),
                max_bookings_per_week_household: u(maxWH) ? -1 : (parseInt(String(valWH), 10) || 2),
                max_duration_hours: u(maxD) ? -1 : (parseFloat(String(valD)) || 1.5),
              },
            };
          });
        };
        const upsertFacilityRuleByCode = async (
          ruleCode: string,
          config: Record<string, unknown>,
          enabled: boolean
        ) => {
          const def = await query(
            `SELECT id FROM booking_rule_definitions WHERE rule_code = $1 LIMIT 1`,
            [ruleCode]
          );
          if (def.rows.length === 0) return;
          const ruleDefinitionId = def.rows[0].id;
          if (!enabled) {
            await query(
              `DELETE FROM facility_rule_configs WHERE facility_id = $1 AND rule_definition_id = $2`,
              [facilityId, ruleDefinitionId]
            );
            return;
          }
          await query(
            `INSERT INTO facility_rule_configs (facility_id, rule_definition_id, rule_config, is_enabled)
             VALUES ($1, $2, $3::jsonb, true)
             ON CONFLICT (facility_id, rule_definition_id)
             DO UPDATE SET
               rule_config = EXCLUDED.rule_config,
               is_enabled = true,
               updated_at = CURRENT_TIMESTAMP`,
            [facilityId, ruleDefinitionId, JSON.stringify(config)]
          );
        };

        const peakRestNorm = normalizedBookingRules.peakHoursRestrictions || {};
        const aggWeekUnlimited = truthyUnlimitedPeak(peakRestNorm.maxBookingsUnlimited);
        const aggDurUnlimited = truthyUnlimitedPeak(peakRestNorm.maxDurationUnlimited);
        const aggWeekLimit = parseInt(String(peakRestNorm.maxBookingsPerWeek ?? 2), 10) || 2;
        const aggDurHours = parseFloat(String(peakRestNorm.maxDurationHours ?? 1.5)) || 1.5;

        if (!normalizedBookingRules.hasPeakHours) {
          await upsertFacilityRuleByCode('CRT-001', {}, false);
          await upsertFacilityRuleByCode('ACC-010', {}, false);
          await upsertFacilityRuleByCode('CRT-002', {}, false);
        } else {
          const peakWindows = buildPeakWindowsForEngine(normalizedBookingRules);
          await upsertFacilityRuleByCode('CRT-001', { peak_windows: peakWindows }, true);
          await upsertFacilityRuleByCode(
            'ACC-010',
            { max_prime_per_week: aggWeekLimit, window_type: 'calendar_week' },
            !aggWeekUnlimited
          );
          await upsertFacilityRuleByCode(
            'CRT-002',
            { max_minutes_prime: Math.round(aggDurHours * 60) },
            !aggDurUnlimited
          );
        }

        // Remove legacy policy rows from this section
        await query(`DELETE FROM facility_rules WHERE facility_id = $1 AND rule_type IN ('peak_hours', 'weekend_policy')`, [facilityId]);
      } catch (rulesErr) {
        console.error('Error saving facility rules:', rulesErr);
      }
    }

    if (operatingHours !== undefined) {
      const nextFp = facilityOperatingHoursScheduleFingerprint(operatingHours);
      if (priorOperatingHoursFingerprint !== nextFp) {
        try {
          await replaceAllCourtOperatingConfigsForFacility(facilityId, operatingHours);
        } catch (syncErr: any) {
          console.error('Court schedule sync from facility operating hours failed:', syncErr);
          return res.status(500).json({
            success: false,
            error:
              syncErr?.message ||
              'Failed to update court schedules from facility hours. Try again, or set hours per court under Court Management.',
          });
        }
      }
    }

    res.json({
      success: true,
      data: {
        facility: result.rows[0]
      }
    });
  } catch (error: any) {
    console.error('Error updating facility:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * PATCH /api/admin/courts/bulk-update
 * Bulk update multiple courts with shared property changes
 * NOTE: Must be defined BEFORE /courts/:courtId to avoid matching 'bulk-update' as courtId
 */
router.patch('/courts/bulk-update', async (req, res) => {
  try {
    const { courtIds, updates } = req.body;

    if (!Array.isArray(courtIds) || courtIds.length === 0) {
      return res.status(400).json({ success: false, error: 'courtIds must be a non-empty array' });
    }

    if (!updates || typeof updates !== 'object') {
      return res.status(400).json({ success: false, error: 'updates object is required' });
    }

    // Authorize: caller must administer the facility that owns every court in the batch.
    const userId = req.user?.userId;
    for (const courtId of courtIds) {
      const facilityId = await facilityIdForCourt(String(courtId));
      if (!facilityId) {
        return res.status(404).json({ success: false, error: `Court not found: ${courtId}` });
      }
      if (!(await isFacilityAdminUser(facilityId, userId))) {
        return res.status(403).json({ success: false, error: 'Facility admin access required' });
      }
    }

    const updatedCount = await updateCourtsBulk(courtIds, updates);

    res.json({
      success: true,
      data: { updatedCount },
      message: `${updatedCount} courts updated`,
    });
  } catch (error: any) {
    console.error('Error bulk updating courts:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PATCH /api/admin/courts/:courtId
 * Update court information
 */
router.patch('/courts/:courtId', async (req, res) => {
  try {
    const { courtId } = req.params;
    const {
      name,
      courtNumber,
      surfaceType,
      courtType,
      isIndoor,
      hasLights,
      isWalkUp,
      isAdminOnly,
      requirePayment,
      require_payment,
      bookingAmountCents,
      booking_amount_cents,
      bookingFeeDollars,
      billingMode: rawBillingMode,
      dailyRateCents,
      dailyRateDollars,
      guestFeeCents: rawGuestFeeCents,
      guestFeeDollars,
      ballMachineFeeCents: rawBallMachineFeeCents,
      ballMachineFeeDollars,
      status: rawStatus,
      canSplit,
      splitConfig
    } = req.body;

    // Normalize legacy status values to match DB constraint
    const statusMap: Record<string, string> = { active: 'available', inactive: 'closed' };
    const status = rawStatus ? (statusMap[rawStatus] || rawStatus) : rawStatus;

    const courtFacility = await query(
      `SELECT facility_id, require_payment, booking_amount_cents, billing_mode, daily_rate_cents
       FROM courts WHERE id = $1`,
      [courtId]
    );
    if (courtFacility.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Court not found' });
    }
    const existingCourt = courtFacility.rows[0];
    const facilityIdForCourt = existingCourt.facility_id;
    const wasPaid = Boolean(existingCourt.require_payment);

    const wantsPayment =
      requirePayment !== undefined || require_payment !== undefined
        ? Boolean(requirePayment ?? require_payment)
        : undefined;
    let amountCents: number | null | undefined;
    if (bookingAmountCents != null) amountCents = parseInt(String(bookingAmountCents), 10);
    else if (booking_amount_cents != null) amountCents = parseInt(String(booking_amount_cents), 10);
    else if (bookingFeeDollars != null && bookingFeeDollars !== '') {
      amountCents = Math.round(parseFloat(String(bookingFeeDollars)) * 100);
    }

    let dailyAmountCents: number | null | undefined;
    if (dailyRateCents != null) dailyAmountCents = parseInt(String(dailyRateCents), 10);
    else if (dailyRateDollars != null && dailyRateDollars !== '') {
      dailyAmountCents = Math.round(parseFloat(String(dailyRateDollars)) * 100);
    }
    let billingMode: 'hourly' | 'daily' | undefined;
    if (rawBillingMode === 'hourly' || rawBillingMode === 'daily') {
      billingMode = rawBillingMode;
      if (billingMode === 'daily' && !(await isFeatureEnabled(facilityIdForCourt, FEATURE_FLAGS.COURT_DAILY_BILLING))) {
        return res.status(403).json({ success: false, error: 'Daily court billing is not enabled for this facility' });
      }
    }

    if (isAdminOnly === true && !(await isFeatureEnabled(facilityIdForCourt, FEATURE_FLAGS.ADMIN_ONLY_COURTS))) {
      return res.status(403).json({ success: false, error: 'Admin only courts are not enabled for this facility' });
    }

    if (wantsPayment !== undefined && wantsPayment) {
      const effectiveBillingMode = billingMode ?? existingCourt.billing_mode ?? 'hourly';
      const effectiveAmountCents =
        amountCents ??
        (existingCourt.booking_amount_cents != null
          ? parseInt(String(existingCourt.booking_amount_cents), 10)
          : null);
      const effectiveDailyRateCents =
        dailyAmountCents ??
        (existingCourt.daily_rate_cents != null
          ? parseInt(String(existingCourt.daily_rate_cents), 10)
          : null);
      await assertPaidCourtConfig(facilityIdForCourt, true, effectiveAmountCents, {
        requireStripe: !wasPaid,
        billingMode: effectiveBillingMode,
        dailyRateCents: effectiveDailyRateCents,
      });
    }

    // Guest fee: explicit null means "clear it", undefined means "leave unchanged"
    let guestFeeValue: number | null | undefined;
    if (rawGuestFeeCents != null && rawGuestFeeCents !== '') {
      guestFeeValue = parseInt(String(rawGuestFeeCents), 10);
    } else if (guestFeeDollars != null && guestFeeDollars !== '') {
      guestFeeValue = Math.round(parseFloat(String(guestFeeDollars)) * 100);
    } else if (rawGuestFeeCents === null || guestFeeDollars === '') {
      guestFeeValue = null;
    }
    let ballMachineFeeValue: number | null | undefined;
    if (rawBallMachineFeeCents != null && rawBallMachineFeeCents !== '') {
      ballMachineFeeValue = parseInt(String(rawBallMachineFeeCents), 10);
    } else if (ballMachineFeeDollars != null && ballMachineFeeDollars !== '') {
      ballMachineFeeValue = Math.round(parseFloat(String(ballMachineFeeDollars)) * 100);
    } else if (rawBallMachineFeeCents === null || ballMachineFeeDollars === '') {
      ballMachineFeeValue = null;
    }
    const normalizedSplitNames: string[] = Array.isArray(splitConfig?.splitNames)
      ? splitConfig.splitNames.map((n: unknown) => String(n || '').trim()).filter((n: string) => n.length > 0)
      : [];
    const shouldSplit = Boolean(canSplit) && normalizedSplitNames.length > 0;
    const splitType = (splitConfig?.splitType === 'Tennis' || splitConfig?.splitType === 'Dual')
      ? splitConfig.splitType
      : 'Pickleball';
    const splitConfiguration = shouldSplit
      ? JSON.stringify({ splitInto: normalizedSplitNames, splitType })
      : null;
    // Only an explicit instruction changes the split: on with names, or off. "On" without names
    // (a client that has the toggle but not the names) says nothing about the halves, and used to
    // delete them — along with every booking on them, since bookings cascade with their court.
    const updateSplitFields = shouldSplit || canSplit === false;

    let splitPlan: ReturnType<typeof planSplitCourtChanges> | null = null;
    if (updateSplitFields) {
      const children = await query<{ id: string; name: string }>(
        `SELECT id, name FROM courts WHERE parent_court_id = $1`,
        [courtId]
      );
      // Halves that are still wanted are kept as they are, so their bookings survive the save.
      splitPlan = planSplitCourtChanges(children.rows, shouldSplit ? normalizedSplitNames : []);
      if (splitPlan.removeIds.length > 0) {
        const booked = await query<{ name: string; count: string }>(
          `SELECT c.name, COUNT(*) AS count
           FROM bookings b JOIN courts c ON c.id = b.court_id
           WHERE b.court_id = ANY($1::uuid[]) AND b.status <> 'cancelled' AND b.booking_date >= CURRENT_DATE - INTERVAL '1 day'
           GROUP BY c.name ORDER BY c.name`,
          [splitPlan.removeIds]
        );
        if (booked.rows.length > 0) {
          const detail = booked.rows.map((r) => `${r.name} (${r.count})`).join(', ');
          return res.status(409).json({
            success: false,
            error: `These split courts still have upcoming reservations: ${detail}. Cancel or move them before removing the split.`,
          });
        }
        await query(`DELETE FROM courts WHERE id = ANY($1::uuid[])`, [splitPlan.removeIds]);
      }
    }

    const result = await query(`
      UPDATE courts
      SET
        name = COALESCE($1, name),
        court_number = COALESCE($2, court_number),
        surface_type = COALESCE($3, surface_type),
        court_type = COALESCE($4, court_type),
        is_indoor = COALESCE($5, is_indoor),
        has_lights = COALESCE($6, has_lights),
        is_walk_up = COALESCE($7, is_walk_up),
        is_admin_only = COALESCE($21, is_admin_only),
        require_payment = COALESCE($8, require_payment),
        booking_amount_cents = CASE
          WHEN $8 = true THEN COALESCE($9, booking_amount_cents)
          WHEN $8 = false THEN NULL
          ELSE booking_amount_cents
        END,
        billing_mode = CASE WHEN $8 = false THEN 'hourly' ELSE COALESCE($19, billing_mode) END,
        daily_rate_cents = CASE WHEN $8 = false THEN NULL ELSE COALESCE($20, daily_rate_cents) END,
        guest_fee_cents = CASE
          WHEN $14::boolean THEN $15::integer
          ELSE guest_fee_cents
        END,
        ball_machine_fee_cents = CASE
          WHEN $17::boolean THEN $18::integer
          ELSE ball_machine_fee_cents
        END,
        status = COALESCE($10, status),
        is_split_court = CASE WHEN $16::boolean THEN $11 ELSE is_split_court END,
        split_configuration = CASE WHEN $16::boolean THEN $12 ELSE split_configuration END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $13
      RETURNING
        id,
        facility_id as "facilityId",
        name,
        court_number as "courtNumber",
        surface_type as "surfaceType",
        court_type as "courtType",
        is_indoor as "isIndoor",
        has_lights as "hasLights",
        is_walk_up as "isWalkUp",
        is_admin_only as "isAdminOnly",
        COALESCE(require_payment, false) as "requirePayment",
        booking_amount_cents as "bookingAmountCents",
        billing_mode as "billingMode",
        daily_rate_cents as "dailyRateCents",
        guest_fee_cents as "guestFeeCents",
        ball_machine_fee_cents as "ballMachineFeeCents",
        status,
        parent_court_id as "parentCourtId",
        split_configuration as "splitConfiguration",
        is_split_court as "isSplitCourt",
        created_at as "createdAt",
        updated_at as "updatedAt"
    `, [
      name,
      courtNumber,
      surfaceType,
      courtType,
      isIndoor,
      hasLights,
      isWalkUp,
      wantsPayment,
      wantsPayment ? amountCents ?? null : null,
      status,
      shouldSplit,
      splitConfiguration,
      courtId,
      guestFeeValue !== undefined,
      guestFeeValue ?? null,
      updateSplitFields,
      ballMachineFeeValue !== undefined,
      ballMachineFeeValue ?? null,
      billingMode ?? null,
      dailyAmountCents ?? null,
      isAdminOnly,
    ]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Court not found'
      });
    }

    if (splitPlan && shouldSplit) {
      if (splitPlan.keepIds.length > 0) {
        await query(`UPDATE courts SET court_type = $1, updated_at = CURRENT_TIMESTAMP WHERE id = ANY($2::uuid[]) AND court_type IS DISTINCT FROM $1`, [
          splitType,
          splitPlan.keepIds,
        ]);
      }
      if (splitPlan.addSplitNames.length > 0) {
        await createSplitCourt(courtId, {
          splitNames: splitPlan.addSplitNames,
          splitType,
          surfaceType,
        });
        // createSplitCourt records only the names it was given; restore the full list.
        await query(`UPDATE courts SET split_configuration = $1 WHERE id = $2`, [splitConfiguration, courtId]);
      }
    }

    if (rawStatus !== undefined) {
      const syncResult = await syncFacilitySubscriptionCourts(facilityIdForCourt);
      if (!syncResult.success) {
        console.error('Failed to sync subscription courts after court status update:', syncResult.error);
      }
    }

    res.json({
      success: true,
      data: {
        court: result.rows[0]
      }
    });
  } catch (error: any) {
    console.error('Error updating court:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * DELETE /api/admin/courts/:courtId
 * Permanently remove a court (and cascade-related bookings/config per DB constraints).
 */
router.delete('/courts/:courtId', async (req, res) => {
  try {
    const { courtId } = req.params;
    const courtRow = await query<{ facility_id: string }>(
      `SELECT facility_id FROM courts WHERE id = $1`,
      [courtId]
    );
    if (courtRow.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Court not found',
      });
    }
    const facilityId = courtRow.rows[0].facility_id;

    const removed = await deleteCourt(courtId);
    if (!removed) {
      return res.status(404).json({
        success: false,
        error: 'Court not found',
      });
    }

    const syncResult = await syncFacilitySubscriptionCourts(facilityId);
    if (!syncResult.success) {
      console.error('Failed to sync subscription courts after court delete:', syncResult.error);
    }

    res.json({ success: true });
  } catch (error: any) {
    console.error('Error deleting court:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

/**
 * POST /api/admin/courts/:facilityId
 * Create a single court
 */
router.post('/courts/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const userId = (req as any).user?.userId as string | undefined;

    if (!(await requireFacilityAdmin(facilityId, userId))) {
      return res.status(403).json({ success: false, error: 'Facility admin access required' });
    }

    const {
      name,
      courtNumber,
      surfaceType,
      courtType,
      isIndoor,
      hasLights,
      isWalkUp,
      isAdminOnly,
      requirePayment,
      require_payment,
      bookingAmountCents,
      booking_amount_cents,
      bookingFeeDollars,
      billingMode: rawBillingModeCreate,
      dailyRateCents: dailyRateCentsCreate,
      dailyRateDollars: dailyRateDollarsCreate,
      guestFeeCents: rawGuestFeeCentsCreate,
      guestFeeDollars: guestFeeDollarsCreate,
      ballMachineFeeCents: rawBallMachineFeeCentsCreate,
      ballMachineFeeDollars: ballMachineFeeDollarsCreate,
      canSplit,
      splitConfig,
      returnUrl,
      paymentSessionId,
      promoCode,
    } = req.body;

    if (paymentSessionId) {
      const finalized = await finalizeCourtAddPayment(paymentSessionId);
      if (!finalized.success) {
        return res.status(400).json({ success: false, error: finalized.error || 'Payment could not be verified' });
      }
      const court = finalized.courts?.[0];
      return res.json({
        success: true,
        data: { court },
        message: finalized.alreadyFinalized ? 'Court already created' : 'Court created successfully',
      });
    }

    if (!name) {
      return res.status(400).json({ success: false, error: 'Court name is required' });
    }

    const wantsPayment = Boolean(requirePayment ?? require_payment);
    let amountCents: number | null = null;
    if (bookingAmountCents != null) amountCents = parseInt(String(bookingAmountCents), 10);
    else if (booking_amount_cents != null) amountCents = parseInt(String(booking_amount_cents), 10);
    else if (bookingFeeDollars != null && bookingFeeDollars !== '') {
      amountCents = Math.round(parseFloat(String(bookingFeeDollars)) * 100);
    }

    const billingModeCreate: 'hourly' | 'daily' =
      rawBillingModeCreate === 'daily' ? 'daily' : 'hourly';
    if (billingModeCreate === 'daily' && !(await isFeatureEnabled(facilityId, FEATURE_FLAGS.COURT_DAILY_BILLING))) {
      return res.status(403).json({ success: false, error: 'Daily court billing is not enabled for this facility' });
    }
    if (isAdminOnly === true && !(await isFeatureEnabled(facilityId, FEATURE_FLAGS.ADMIN_ONLY_COURTS))) {
      return res.status(403).json({ success: false, error: 'Admin only courts are not enabled for this facility' });
    }
    let dailyAmountCentsCreate: number | null = null;
    if (dailyRateCentsCreate != null) dailyAmountCentsCreate = parseInt(String(dailyRateCentsCreate), 10);
    else if (dailyRateDollarsCreate != null && dailyRateDollarsCreate !== '') {
      dailyAmountCentsCreate = Math.round(parseFloat(String(dailyRateDollarsCreate)) * 100);
    }

    await assertPaidCourtConfig(facilityId, wantsPayment, amountCents, {
      billingMode: billingModeCreate,
      dailyRateCents: dailyAmountCentsCreate,
    });

    let guestFeeCreate: number | null = null;
    if (rawGuestFeeCentsCreate != null && rawGuestFeeCentsCreate !== '') {
      guestFeeCreate = parseInt(String(rawGuestFeeCentsCreate), 10);
    } else if (guestFeeDollarsCreate != null && guestFeeDollarsCreate !== '') {
      guestFeeCreate = Math.round(parseFloat(String(guestFeeDollarsCreate)) * 100);
    }

    let ballMachineFeeCreate: number | null = null;
    if (rawBallMachineFeeCentsCreate != null && rawBallMachineFeeCentsCreate !== '') {
      ballMachineFeeCreate = parseInt(String(rawBallMachineFeeCentsCreate), 10);
    } else if (ballMachineFeeDollarsCreate != null && ballMachineFeeDollarsCreate !== '') {
      ballMachineFeeCreate = Math.round(parseFloat(String(ballMachineFeeDollarsCreate)) * 100);
    }

    const normalizedSplitNames: string[] = Array.isArray(splitConfig?.splitNames)
      ? splitConfig.splitNames.map((n: unknown) => String(n || '').trim()).filter((n: string) => n.length > 0)
      : [];
    const shouldSplit = Boolean(canSplit) && normalizedSplitNames.length > 0;
    const splitType = (splitConfig?.splitType === 'Tennis' || splitConfig?.splitType === 'Dual')
      ? splitConfig.splitType
      : 'Pickleball';

    const effectiveReturnUrl =
      typeof returnUrl === 'string' && returnUrl.trim()
        ? returnUrl.trim()
        : `${req.protocol}://${req.get('host')}/admin/courts`;

    const result = await initiateCourtAddPayment(
      facilityId,
      {
        type: 'single',
        court: {
          name,
          courtNumber: courtNumber != null ? Number(courtNumber) : 1,
          surfaceType: surfaceType || 'Hard',
          courtType: courtType || 'Tennis',
          isIndoor: isIndoor || false,
          hasLights: hasLights || false,
          isWalkUp: isWalkUp || false,
          isAdminOnly: isAdminOnly || false,
          requirePayment: wantsPayment,
          bookingAmountCents: wantsPayment ? amountCents : null,
          billingMode: wantsPayment ? billingModeCreate : 'hourly',
          dailyRateCents: wantsPayment && billingModeCreate === 'daily' ? dailyAmountCentsCreate : null,
          guestFeeCents: guestFeeCreate,
          ballMachineFeeCents: ballMachineFeeCreate,
        },
        split: shouldSplit
          ? {
              canSplit: true,
              splitNames: normalizedSplitNames,
              splitType,
            }
          : undefined,
      },
      effectiveReturnUrl,
      typeof promoCode === 'string' && promoCode.trim() ? promoCode.trim() : undefined
    );

    if (result.error) {
      return res.status(400).json({ success: false, error: result.error });
    }

    if (result.requiresPayment) {
      return res.json({
        success: true,
        requiresPayment: true,
        data: {
          checkoutUrl: result.checkoutUrl,
          sessionId: result.sessionId,
          pendingId: result.pendingId,
        },
      });
    }

    const court = result.courts?.[0];
    res.json({ success: true, data: { court } });
  } catch (error: any) {
    console.error('Error creating court:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/courts/:facilityId/bulk
 * Bulk create courts with shared properties
 */
router.post('/courts/:facilityId/bulk', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const userId = (req as any).user?.userId as string | undefined;

    if (!(await requireFacilityAdmin(facilityId, userId))) {
      return res.status(403).json({ success: false, error: 'Facility admin access required' });
    }

    const {
      count,
      startingNumber,
      surfaceType,
      courtType,
      isIndoor,
      hasLights,
      isWalkUp,
      returnUrl,
      paymentSessionId,
      promoCode,
    } = req.body;

    if (paymentSessionId) {
      const finalized = await finalizeCourtAddPayment(paymentSessionId);
      if (!finalized.success) {
        return res.status(400).json({ success: false, error: finalized.error || 'Payment could not be verified' });
      }
      return res.json({
        success: true,
        data: { courts: finalized.courts },
        message: finalized.alreadyFinalized ? 'Courts already created' : `${finalized.courts?.length || 0} courts created`,
      });
    }

    const courtCount = parseInt(count);
    if (isNaN(courtCount) || courtCount < 1 || courtCount > 50) {
      return res.status(400).json({ success: false, error: 'Count must be between 1 and 50' });
    }

    const effectiveReturnUrl =
      typeof returnUrl === 'string' && returnUrl.trim()
        ? returnUrl.trim()
        : `${req.protocol}://${req.get('host')}/admin/courts`;

    const result = await initiateCourtAddPayment(
      facilityId,
      {
        type: 'bulk',
        bulk: {
          count: courtCount,
          startingNumber: parseInt(startingNumber) || 1,
          surfaceType: surfaceType || 'Hard',
          courtType: courtType || 'Tennis',
          isIndoor: isIndoor || false,
          hasLights: hasLights || false,
          isWalkUp: isWalkUp || false,
        },
      },
      effectiveReturnUrl,
      typeof promoCode === 'string' && promoCode.trim() ? promoCode.trim() : undefined
    );

    if (result.error) {
      return res.status(400).json({ success: false, error: result.error });
    }

    if (result.requiresPayment) {
      return res.json({
        success: true,
        requiresPayment: true,
        data: {
          checkoutUrl: result.checkoutUrl,
          sessionId: result.sessionId,
          pendingId: result.pendingId,
        },
      });
    }

    res.json({
      success: true,
      data: { courts: result.courts },
      message: `${result.courts?.length || 0} courts created`,
    });
  } catch (error: any) {
    console.error('Error bulk creating courts:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/bookings/:facilityId
 * Get all bookings for a facility with filters
 */
router.get('/bookings/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const { status, startDate, endDate, courtId } = req.query;

    const seedConditions: string[] = ['sb.facility_id = $1'];
    const outerConditions: string[] = ['b.facility_id = $1'];

    const params: any[] = [facilityId];
    let paramCount = 1;

    if (status && status !== 'all') {
      paramCount++;
      seedConditions.push(`sb.status = $${paramCount}`);
      outerConditions.push(`b.status = $${paramCount}`);
      params.push(status);
    }

    if (startDate) {
      paramCount++;
      seedConditions.push(`sb.booking_date >= $${paramCount}`);
      params.push(startDate);
    }

    if (endDate) {
      paramCount++;
      seedConditions.push(`sb.booking_date <= $${paramCount}`);
      params.push(endDate);
    }

    if (courtId && courtId !== 'all') {
      paramCount++;
      seedConditions.push(`sb.court_id = $${paramCount}`);
      outerConditions.push(`b.court_id = $${paramCount}`);
      params.push(courtId);
    }

    const queryText = `
      WITH seed_bookings AS (
        SELECT sb.id, sb.series_id as "seriesId"
        FROM bookings sb
        WHERE ${seedConditions.join(' AND ')}
      ),
      matched_series AS (
        SELECT DISTINCT "seriesId"
        FROM seed_bookings
        WHERE "seriesId" IS NOT NULL
      ),
      matched_singletons AS (
        SELECT id
        FROM seed_bookings
        WHERE "seriesId" IS NULL
      )
      SELECT
        b.id,
        b.series_id as "seriesId",
        (b.series_id IS NOT NULL) as "isRecurring",
        CASE
          WHEN b.series_id IS NULL THEN 1
          ELSE COUNT(*) OVER (PARTITION BY b.series_id)
        END as "seriesSize",
        b.court_id as "courtId",
        b.user_id as "userId",
        b.facility_id as "facilityId",
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time as "startTime",
        b.end_time as "endTime",
        b.duration_minutes as "durationMinutes",
        b.status,
        b.booking_type as "bookingType",
        b.notes,
        b.created_at as "createdAt",
        b.updated_at as "updatedAt",
        bs.created_by as "seriesCreatedBy",
        bs.created_at as "seriesCreatedAt",
        c.name as "courtName",
        c.court_number as "courtNumber",
        u.full_name as "userName",
        u.email as "userEmail",
        b.booked_by_staff_id as "bookedByStaffId",
        staff.full_name as "bookedByStaffName",
        b.walk_in_name as "walkInName",
        b.payment_mode as "paymentMode",
        b.payment_deadline_at as "paymentDeadlineAt",
        b.front_desk_amount_due_cents as "frontDeskAmountDueCents",
        b.front_desk_collected_at as "frontDeskCollectedAt",
        b.guest_names as "guestNames",
        (SELECT COUNT(*) FROM booking_payment_shares s WHERE s.booking_id = b.id) as "splitShareCount",
        (SELECT COUNT(*) FROM booking_payment_shares s WHERE s.booking_id = b.id AND s.status = 'paid') as "splitSharesPaid"
      FROM bookings b
      LEFT JOIN booking_series bs ON b.series_id = bs.id
      JOIN courts c ON b.court_id = c.id
      JOIN users u ON b.user_id = u.id
      LEFT JOIN users staff ON b.booked_by_staff_id = staff.id
      WHERE ${outerConditions.join(' AND ')}
        AND (
          (b.series_id IS NOT NULL AND b.series_id IN (SELECT "seriesId" FROM matched_series))
          OR (b.series_id IS NULL AND b.id IN (SELECT id FROM matched_singletons))
        )
      ORDER BY COALESCE(b.series_id::text, b.id::text), b.booking_date DESC, b.start_time DESC
    `;

    const result = await query(queryText, params);

    res.json({
      success: true,
      data: {
        bookings: result.rows
      }
    });
  } catch (error: any) {
    console.error('Error fetching bookings:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * PATCH /api/admin/bookings/:bookingId/status
 * Update booking status (cancel, confirm, etc.)
 */
router.patch('/bookings/:bookingId/status', async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { status } = req.body;

    if (!['confirmed', 'cancelled', 'completed'].includes(status)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid status. Must be: confirmed, cancelled, or completed'
      });
    }

    if (status === 'cancelled') {
      const existing = await query(`
        SELECT
          TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
          b.end_time as "endTime",
          COALESCE(f.timezone, 'America/New_York') as timezone
        FROM bookings b
        JOIN facilities f ON f.id = b.facility_id
        WHERE b.id = $1
      `, [bookingId]);

      if (existing.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Booking not found'
        });
      }

      const booking = existing.rows[0];
      const { getFacilityLocalNow } = await import('../../src/services/rulesEngine/RuleContext');
      const now = getFacilityLocalNow(booking.timezone);
      const [year, month, day] = booking.bookingDate.split('-').map(Number);
      const [hour, minute] = booking.endTime.split(':').map(Number);
      const reservationEnd = new Date(year, month - 1, day, hour, minute, 0);

      if (now > reservationEnd) {
        return res.status(400).json({
          success: false,
          error: 'This reservation has already ended and cannot be cancelled'
        });
      }

      // Split-payment holds need refund handling the raw UPDATE below doesn't do —
      // route them through cancelBooking, which refunds any already-paid shares.
      const modeRow = await query(
        `SELECT payment_mode as "paymentMode" FROM bookings WHERE id = $1`,
        [bookingId]
      );
      if (modeRow.rows[0]?.paymentMode === 'split') {
        const { cancelBooking } = await import('../../src/services/bookingService');
        const adminUserId = req.user?.userId;
        const cancelResult = await cancelBooking(bookingId, adminUserId || '', 'Cancelled by facility admin');
        if (!cancelResult.success) {
          return res.status(400).json({ success: false, error: cancelResult.error });
        }
        const updated = await query(
          `SELECT id, court_id as "courtId", user_id as "userId", facility_id as "facilityId",
                  TO_CHAR(booking_date, 'YYYY-MM-DD') as "bookingDate", start_time as "startTime", end_time as "endTime",
                  status, updated_at as "updatedAt"
             FROM bookings WHERE id = $1`,
          [bookingId]
        );
        return res.json({ success: true, data: { booking: updated.rows[0] } });
      }
    }

    const updateSql = `
      UPDATE bookings
      SET
        status = $1,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
      RETURNING
        id,
        court_id as "courtId",
        user_id as "userId",
        facility_id as "facilityId",
        TO_CHAR(booking_date, 'YYYY-MM-DD') as "bookingDate",
        start_time as "startTime",
        end_time as "endTime",
        status,
        updated_at as "updatedAt"
    `;
    // A cancellation hands the slot to the court waitlist in the same transaction.
    const result =
      status === 'cancelled'
        ? await (await import('../../src/services/waitlistService')).releaseBookingSlot(bookingId, (client) =>
            client.query(updateSql, [status, bookingId])
          )
        : await query(updateSql, [status, bookingId]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Booking not found'
      });
    }

    res.json({
      success: true,
      data: {
        booking: result.rows[0]
      }
    });
  } catch (error: any) {
    console.error('Error updating booking status:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * Recurring series endpoints.
 *
 * These predate the scoped series API on /api/bookings/series/:seriesId and are
 * still what the admin Bookings list and the mobile admin tab call. They now
 * delegate to the same service, so every surface shares one set of rules:
 * edits are transactional, and removals are real cancellations (the member is
 * notified and emailed) rather than the row deletes these used to do.
 */

/** Map a service result onto the {success, error} shape these callers expect. */
function sendSeriesResult(res: express.Response, result: { success: boolean; error?: string; conflicts?: unknown[] }) {
  if (!result.success) {
    return res.status(Array.isArray(result.conflicts) && result.conflicts.length ? 409 : 400).json(result);
  }
  return res.json(result);
}

/**
 * PATCH /api/admin/booking-series/:seriesId
 * Retime every date in a recurring series (all-or-nothing). `courtIds`, when
 * sent, replaces the courts the series books: added courts get the upcoming
 * dates, dropped courts have theirs cancelled.
 */
router.patch('/booking-series/:seriesId', async (req, res) => {
  const { seriesId } = req.params;
  const { startTime, endTime, durationMinutes, bookingType, notes, courtIds } = req.body;

  if (!startTime || !endTime || !durationMinutes) {
    return res.status(400).json({
      success: false,
      error: 'startTime, endTime, and durationMinutes are required'
    });
  }

  try {
    const series = await getBookingSeries(seriesId);
    if (!series) {
      return res.status(404).json({ success: false, error: 'Series not found or empty' });
    }

    const nextType = bookingType ?? series.rule.bookingType;
    const nextCourtIds: string[] = Array.isArray(courtIds) ? courtIds.map(String) : series.rule.courtIds;
    if ((nextType || '') !== (series.rule.bookingType || '') || !sameCourtSet(nextCourtIds, series.rule.courtIds)) {
      const reservationTypeError = await checkReservationType({
        facilityId: series.facilityId,
        bookingType: nextType,
        courtIds: nextCourtIds,
        isAdmin: req.user?.userType === 'admin' || (nextType || '') === (series.rule.bookingType || ''),
        userId: req.user?.userId,
      });
      if (reservationTypeError) {
        return res.status(400).json({ success: false, error: reservationTypeError });
      }
    }

    // Only the time and courts change here; the rest of the rule is carried through as-is.
    const result = await updateBookingSeries({
      seriesId,
      actorUserId: (req as any).user?.userId,
      scope: 'all',
      rule: {
        ...series.rule,
        courtIds: Array.isArray(courtIds) ? courtIds.map(String) : series.rule.courtIds,
        startTime,
        endTime,
        durationMinutes: Number(durationMinutes),
        bookingType: bookingType ?? series.rule.bookingType,
        notes: notes ?? series.rule.notes,
      },
      skipRulesValidation: true,
    });
    return sendSeriesResult(res, result);
  } catch (error: any) {
    console.error('Error updating booking series:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/admin/booking-series/:seriesId
 * Cancel every remaining date in a recurring series.
 */
router.delete('/booking-series/:seriesId', async (req, res) => {
  try {
    const result = await cancelBookingSeries({
      seriesId: req.params.seriesId,
      actorUserId: (req as any).user?.userId,
      scope: 'all',
      reason: 'Recurring reservation cancelled by staff',
      includePast: true,
    });
    return sendSeriesResult(res, result);
  } catch (error: any) {
    console.error('Error cancelling booking series:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PATCH /api/admin/booking-series/:seriesId/instances
 * Retime selected dates in a recurring series, leaving the rule alone.
 * `courtChanges` ({ add, remove }) adds or drops courts on just those dates.
 */
router.patch('/booking-series/:seriesId/instances', async (req, res) => {
  const { seriesId } = req.params;
  const { bookingIds, startTime, endTime, durationMinutes, bookingType, notes, courtChanges } = req.body;

  if (!Array.isArray(bookingIds) || bookingIds.length === 0) {
    return res.status(400).json({ success: false, error: 'bookingIds is required' });
  }
  if (!startTime || !endTime || !durationMinutes) {
    return res.status(400).json({ success: false, error: 'startTime, endTime, and durationMinutes are required' });
  }

  try {
    const series = await getBookingSeries(seriesId);
    if (!series) {
      return res.status(404).json({ success: false, error: 'Series not found or empty' });
    }

    const nextType = bookingType ?? series.rule.bookingType;
    const addedCourtIds = parseCourtChanges(courtChanges)?.add ?? [];
    if ((nextType || '') !== (series.rule.bookingType || '') || addedCourtIds.length > 0) {
      const reservationTypeError = await checkReservationType({
        facilityId: series.facilityId,
        bookingType: nextType,
        courtIds: [...series.rule.courtIds, ...addedCourtIds],
        isAdmin: req.user?.userType === 'admin' || (nextType || '') === (series.rule.bookingType || ''),
        userId: req.user?.userId,
      });
      if (reservationTypeError) {
        return res.status(400).json({ success: false, error: reservationTypeError });
      }
    }

    const result = await updateBookingSeries({
      seriesId,
      actorUserId: (req as any).user?.userId,
      scope: 'instance',
      bookingIds,
      rule: {
        ...series.rule,
        startTime,
        endTime,
        durationMinutes: Number(durationMinutes),
        bookingType: bookingType ?? series.rule.bookingType,
        notes: notes ?? series.rule.notes,
      },
      courtChanges: parseCourtChanges(courtChanges),
      skipRulesValidation: true,
      includePast: true,
    });
    return sendSeriesResult(res, result);
  } catch (error: any) {
    console.error('Error updating selected series instances:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/admin/booking-series/:seriesId/instances
 * Cancel selected dates in a recurring series.
 */
router.delete('/booking-series/:seriesId/instances', async (req, res) => {
  const { bookingIds } = req.body;

  if (!Array.isArray(bookingIds) || bookingIds.length === 0) {
    return res.status(400).json({ success: false, error: 'bookingIds is required' });
  }

  try {
    const result = await cancelBookingSeries({
      seriesId: req.params.seriesId,
      actorUserId: (req as any).user?.userId,
      scope: 'instance',
      bookingIds,
      reason: 'Recurring reservation date cancelled by staff',
      includePast: true,
    });
    return sendSeriesResult(res, result);
  } catch (error: any) {
    console.error('Error cancelling selected series instances:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/analytics/:facilityId
 * Get analytics data for a facility
 */
router.get('/analytics/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const { period = '30' } = req.query; // Days to analyze
    const periodInt = parseInt(period as string);

    // Bookings over time
    const bookingsTrendResult = await query(`
      SELECT
        DATE(booking_date) as date,
        COUNT(*) as bookings
      FROM bookings
      WHERE facility_id = $1
        AND booking_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
        AND status != 'cancelled'
      GROUP BY DATE(booking_date)
      ORDER BY date
    `, [facilityId]);

    // Peak hours
    const peakHoursResult = await query(`
      SELECT
        EXTRACT(HOUR FROM start_time) as hour,
        COUNT(*) as bookings
      FROM bookings
      WHERE facility_id = $1
        AND booking_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
        AND status != 'cancelled'
      GROUP BY EXTRACT(HOUR FROM start_time)
      ORDER BY bookings DESC
    `, [facilityId]);

    // Court usage
    const courtUsageResult = await query(`
      SELECT
        c.name as court_name,
        c.court_number as court_number,
        COUNT(b.id) as bookings
      FROM courts c
      LEFT JOIN bookings b ON c.id = b.court_id
        AND b.booking_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
        AND b.status != 'cancelled'
      WHERE c.facility_id = $1
      GROUP BY c.id, c.name, c.court_number
      ORDER BY bookings DESC
    `, [facilityId]);

    // Member growth
    const memberGrowthResult = await query(`
      SELECT
        DATE(start_date) as date,
        COUNT(*) as new_members
      FROM facility_memberships
      WHERE facility_id = $1
        AND start_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
      GROUP BY DATE(start_date)
      ORDER BY date
    `, [facilityId]);

    // Day of week analysis
    const dayOfWeekResult = await query(`
      SELECT
        EXTRACT(DOW FROM booking_date) as day_of_week,
        COUNT(*) as bookings
      FROM bookings
      WHERE facility_id = $1
        AND booking_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
        AND status != 'cancelled'
      GROUP BY EXTRACT(DOW FROM booking_date)
      ORDER BY day_of_week
    `, [facilityId]);

    // Hourly heatmap by day of week
    const heatmapResult = await query(`
      SELECT
        EXTRACT(DOW FROM booking_date) as day_of_week,
        EXTRACT(HOUR FROM start_time) as hour,
        COUNT(*) as bookings
      FROM bookings
      WHERE facility_id = $1
        AND booking_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
        AND status != 'cancelled'
      GROUP BY EXTRACT(DOW FROM booking_date), EXTRACT(HOUR FROM start_time)
      ORDER BY day_of_week, hour
    `, [facilityId]);

    // Booking status breakdown
    const statusBreakdownResult = await query(`
      SELECT
        status,
        COUNT(*) as count
      FROM bookings
      WHERE facility_id = $1
        AND booking_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
      GROUP BY status
      ORDER BY count DESC
    `, [facilityId]);

    // Court utilization details (hours booked vs available)
    const courtUtilizationResult = await query(`
      SELECT
        c.name as court_name,
        c.court_number,
        COUNT(b.id) as total_bookings,
        COALESCE(SUM(b.duration_minutes), 0) as total_minutes_booked
      FROM courts c
      LEFT JOIN bookings b ON c.id = b.court_id
        AND b.booking_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
        AND b.status NOT IN ('cancelled')
      WHERE c.facility_id = $1
      GROUP BY c.id, c.name, c.court_number
      ORDER BY c.court_number
    `, [facilityId]);

    // Top bookers (members with most bookings)
    const topBookersResult = await query(`
      SELECT
        u.full_name as member_name,
        u.email,
        COUNT(b.id) as booking_count,
        COALESCE(SUM(b.duration_minutes), 0) as total_minutes
      FROM bookings b
      JOIN users u ON b.user_id = u.id
      WHERE b.facility_id = $1
        AND b.booking_date >= CURRENT_DATE - INTERVAL '${periodInt} days'
        AND b.status != 'cancelled'
      GROUP BY u.id, u.full_name, u.email
      ORDER BY booking_count DESC
      LIMIT 10
    `, [facilityId]);

    res.json({
      success: true,
      data: {
        bookingsTrend: bookingsTrendResult.rows,
        peakHours: peakHoursResult.rows,
        courtUsage: courtUsageResult.rows,
        memberGrowth: memberGrowthResult.rows,
        dayOfWeek: dayOfWeekResult.rows,
        heatmap: heatmapResult.rows,
        statusBreakdown: statusBreakdownResult.rows,
        courtUtilization: courtUtilizationResult.rows,
        topBookers: topBookersResult.rows
      }
    });
  } catch (error: any) {
    console.error('Error fetching analytics:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * POST /api/admin/email-blast/:facilityId
 * Send email blast to facility members
 */
router.post('/email-blast/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const { subject, message, recipientFilter, allowDuplicate } = req.body;

    if (!subject || !message) {
      return res.status(400).json({
        success: false,
        error: 'Subject and message are required'
      });
    }

    // Get facility name
    const facilityResult = await query(
      'SELECT name FROM facilities WHERE id = $1',
      [facilityId]
    );

    if (facilityResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Facility not found'
      });
    }

    const facilityName = facilityResult.rows[0].name;

    // Get members with their emails
    let membersQuery = `
      SELECT
        u.id as "userId",
        u.email,
        u.full_name as "fullName",
        fm.status,
        fm.membership_type as "membershipType"
      FROM facility_memberships fm
      JOIN users u ON fm.user_id = u.id
      WHERE fm.facility_id = $1
    `;

    const params: any[] = [facilityId];

    // Apply filter
    if (recipientFilter && recipientFilter !== 'all') {
      if (['active', 'pending', 'suspended', 'expired'].includes(recipientFilter)) {
        membersQuery += ' AND fm.status = $2';
        params.push(recipientFilter);
      } else {
        // Filter by membership type
        membersQuery += ' AND fm.membership_type = $2';
        params.push(recipientFilter);
      }
    }

    const membersResult = await query(membersQuery, params);
    const recipients = membersResult.rows;

    if (recipients.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No recipients match the selected filter'
      });
    }

    // Unless the admin confirmed a resend, hand back the earlier blast instead of
    // emailing everyone twice (e.g. after a phone dropped the first request).
    if (!allowDuplicate) {
      const existing = findDuplicateEmailBlast(facilityId, subject, message);
      if (existing) {
        return res.json({ success: true, data: { job: existing, duplicate: true } });
      }
    }

    // Sending takes minutes for a big club, so it runs in the background and
    // the client polls GET /email-blast/:facilityId/jobs/:jobId for progress.
    const job = startEmailBlast({ facilityId, facilityName, subject, message, recipients });
    res.status(202).json({ success: true, data: { job, duplicate: false } });
  } catch (error: any) {
    console.error('Error sending email blast:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * GET /api/admin/email-blast/:facilityId/latest
 * The facility's most recent email blast (sending or finished), or null
 */
router.get('/email-blast/:facilityId/latest', (req, res) => {
  res.json({ success: true, data: { job: getLatestEmailBlastJob(req.params.facilityId) } });
});

/**
 * GET /api/admin/email-blast/:facilityId/jobs/:jobId
 * Progress of one email blast
 */
router.get('/email-blast/:facilityId/jobs/:jobId', (req, res) => {
  const job = getEmailBlastJob(req.params.facilityId, req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: 'Email blast not found' });
  }
  res.json({ success: true, data: { job } });
});

// =====================================================
// EMAIL TEMPLATE MANAGEMENT
// =====================================================

/**
 * GET /api/admin/email-templates/:facilityId
 * Get all email templates for a facility (custom + defaults for missing types)
 */
router.get('/email-templates/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;

    // Get all custom templates for this facility
    const result = await query(
      `SELECT id, facility_id as "facilityId", template_type as "templateType",
              subject, body_html as "bodyHtml", is_enabled as "isEnabled",
              created_at as "createdAt", updated_at as "updatedAt"
       FROM email_templates
       WHERE facility_id = $1`,
      [facilityId]
    );

    const customTemplates = result.rows;
    const customMap = new Map(customTemplates.map(t => [t.templateType, t]));

    // Build complete list with defaults for any missing types. Templates for a
    // club feature (e.g. the court waitlist) are listed only while it is on.
    const flaggedTypes = Object.values(EMAIL_TEMPLATE_TYPES).filter((c) => c.featureFlag);
    const enabledFlags = new Set<string>();
    for (const config of flaggedTypes) {
      if (config.featureFlag && !enabledFlags.has(config.featureFlag) &&
          (await isFeatureEnabled(facilityId, config.featureFlag))) {
        enabledFlags.add(config.featureFlag);
      }
    }
    const templates = Object.entries(EMAIL_TEMPLATE_TYPES)
      .filter(([, config]) => !config.featureFlag || enabledFlags.has(config.featureFlag))
      .map(([type, config]) => {
      const custom = customMap.get(type);
      return {
        id: custom?.id || null,
        templateType: type,
        subject: custom?.subject || config.defaultSubject,
        bodyHtml: custom?.bodyHtml || config.defaultBody,
        isEnabled: true,
        isCustom: !!custom,
        label: config.label,
        description: config.description,
        availableVariables: config.availableVariables,
        bodyFormat: config.bodyFormat || 'html',
      };
    });

    res.json({ success: true, templates });
  } catch (error: any) {
    console.error('Error fetching email templates:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/admin/email-templates/:facilityId/:templateType
 * Upsert (create or update) a custom email template
 */
router.put('/email-templates/:facilityId/:templateType', async (req, res) => {
  try {
    const { facilityId, templateType } = req.params;
    const { subject, bodyHtml } = req.body;

    if (!EMAIL_TEMPLATE_TYPES[templateType]) {
      return res.status(400).json({ success: false, error: 'Invalid template type' });
    }

    if (!subject || !bodyHtml) {
      return res.status(400).json({ success: false, error: 'Subject and body are required' });
    }

    const result = await query(
      `INSERT INTO email_templates (facility_id, template_type, subject, body_html, is_enabled)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (facility_id, template_type)
       DO UPDATE SET subject = $3, body_html = $4, is_enabled = true, updated_at = CURRENT_TIMESTAMP
       RETURNING id, template_type as "templateType", subject, body_html as "bodyHtml", is_enabled as "isEnabled"`,
      [facilityId, templateType, subject, bodyHtml]
    );

    res.json({ success: true, template: result.rows[0] });
  } catch (error: any) {
    console.error('Error saving email template:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/admin/email-templates/:facilityId/:templateType
 * Reset a template to default (delete the custom template row)
 */
router.delete('/email-templates/:facilityId/:templateType', async (req, res) => {
  try {
    const { facilityId, templateType } = req.params;

    await query(
      'DELETE FROM email_templates WHERE facility_id = $1 AND template_type = $2',
      [facilityId, templateType]
    );

    res.json({ success: true, message: 'Template reset to default' });
  } catch (error: any) {
    console.error('Error resetting email template:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/email-templates/:facilityId/:templateType/preview
 * Preview a template with sample data
 */
router.post('/email-templates/:facilityId/:templateType/preview', async (req, res) => {
  try {
    const { templateType } = req.params;
    const { subject, bodyHtml } = req.body;

    const config = EMAIL_TEMPLATE_TYPES[templateType];
    if (!config) {
      return res.status(400).json({ success: false, error: 'Invalid template type' });
    }

    const sampleVars = getSampleVariables(templateType);
    const renderedSubject = renderTemplate(subject || config.defaultSubject, sampleVars);

    let renderedBody: string;
    if (config.bodyFormat === 'plainText') {
      renderedBody = renderPlainTextBody(bodyHtml || config.defaultBody, sampleVars);
      // The setup invite's Create Account / Log In buttons are structural, not part of
      // the editable text — append sample ones so the preview matches the real send.
      if (templateType === 'member_setup_invite') {
        renderedBody += buildSetupInviteCtaHtml(
          'https://app.courttime.com/register?setupToken=sample',
          'https://app.courttime.com/login?setupToken=sample'
        );
      }
    } else {
      let bodyTemplate = bodyHtml || config.defaultBody;
      if (templateType === 'booking_confirmation') {
        const gateCode = await getActiveGateCode(req.params.facilityId);
        bodyTemplate = insertGateCodeLine(bodyTemplate, gateCode);
        if (gateCode) bodyTemplate += `\n${buildCalendarButtonsHtml('#', '#')}`;
      } else if (templateType === 'booking_reminder') {
        bodyTemplate = insertGateCodeLine(bodyTemplate, await getActiveGateCode(req.params.facilityId));
      }
      renderedBody = renderTemplate(bodyTemplate, sampleVars);
    }

    const renderedHtml = wrapInEmailLayout(renderedBody, sampleVars.facilityName || 'Your Facility');

    res.json({ success: true, renderedSubject, renderedHtml });
  } catch (error: any) {
    console.error('Error previewing email template:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/pickleball-gate-code/:facilityId
 * Glen Abbey Pickleball Gate Code flag state + the current code.
 */
router.get('/pickleball-gate-code/:facilityId', async (req, res) => {
  try {
    const data = await getGateCodeSettings(req.params.facilityId);
    res.json({ success: true, data });
  } catch (error: any) {
    console.error('Error fetching pickleball gate code:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/admin/pickleball-gate-code/:facilityId
 * Body: { gateCode: string | null } — blank clears it (no line in the email).
 */
router.put('/pickleball-gate-code/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const { enabled } = await getGateCodeSettings(facilityId);
    if (!enabled) {
      return res.status(403).json({ success: false, error: 'Pickleball gate code is not enabled for this facility' });
    }
    const gateCode = await setGateCode(facilityId, req.body?.gateCode);
    res.json({ success: true, data: { enabled, gateCode } });
  } catch (error: any) {
    console.error('Error saving pickleball gate code:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/admin/reservation-types/:facilityId
 * Body: { types: [{ key?, label, colorId, adminOnly, courtIds: string[] | null }] }
 * Saves the club's whole list in order; types left out are retired.
 */
router.put('/reservation-types/:facilityId', async (req, res) => {
  try {
    const data = await saveFacilityReservationTypes(req.params.facilityId, req.body?.types);
    res.json({ success: true, data });
  } catch (error: any) {
    if (error instanceof ReservationTypeInputError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    console.error('Error saving reservation types:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/reservation-types/:facilityId/reset
 * Back to the defaults the club's feature flags give.
 */
router.post('/reservation-types/:facilityId/reset', async (req, res) => {
  try {
    const data = await resetFacilityReservationTypes(req.params.facilityId);
    res.json({ success: true, data });
  } catch (error: any) {
    console.error('Error resetting reservation types:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// =====================================================
// ADMIN MANAGEMENT
// =====================================================

/**
 * GET /api/admin/admins/:facilityId
 * Get all admins for a facility
 */
router.get('/admins/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const admins = await getFacilityAdmins(facilityId);
    res.json({ success: true, data: admins });
  } catch (error: any) {
    console.error('Error fetching facility admins:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/admins/:facilityId/invite
 * Invite a new admin to a facility via email
 */
router.post('/admins/:facilityId/invite', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const { email, invitedBy } = req.body;

    if (!email || !invitedBy) {
      return res.status(400).json({ success: false, error: 'Email and invitedBy are required' });
    }

    const invitation = await inviteAdmin(facilityId, email, invitedBy);
    res.json({ success: true, data: invitation });
  } catch (error: any) {
    console.error('Error inviting admin:', error);
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/admin/admins/:adminId
 * Remove an admin from a facility
 */
router.delete('/admins/:adminId', async (req, res) => {
  try {
    const { adminId } = req.params;
    const { removedBy } = req.body;

    await removeAdmin(adminId, removedBy);
    res.json({ success: true });
  } catch (error: any) {
    console.error('Error removing admin:', error);
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/terms/:facilityId
 * Get current and historical Terms & Conditions versions for a facility
 */
router.get('/terms/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const [currentVersion, versions] = await Promise.all([
      getCurrentTermsVersion(facilityId),
      getTermsVersionHistory(facilityId),
    ]);

    res.json({
      success: true,
      data: {
        currentVersion,
        versions,
      }
    });
  } catch (error: any) {
    console.error('Error fetching Terms & Conditions:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/admin/terms/:facilityId
 * Publish a new Terms & Conditions version for a facility
 */
router.put('/terms/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const { contentHtml, requiredReviewSeconds, attachments } = req.body;

    if (!contentHtml || typeof contentHtml !== 'string' || !contentHtml.trim()) {
      return res.status(400).json({ success: false, error: 'contentHtml is required' });
    }

    const normalizedRequiredReviewSeconds = Number.isFinite(Number(requiredReviewSeconds))
      ? Math.floor(Number(requiredReviewSeconds))
      : 0;
    if (normalizedRequiredReviewSeconds < 0) {
      return res.status(400).json({ success: false, error: 'requiredReviewSeconds must be 0 or greater' });
    }

    if (attachments != null && !Array.isArray(attachments)) {
      return res.status(400).json({ success: false, error: 'attachments must be an array when provided' });
    }

    const createdBy = req.user?.userId;
    const version = await publishTermsVersion(
      facilityId,
      contentHtml,
      createdBy,
      normalizedRequiredReviewSeconds,
      attachments || []
    );

    res.json({
      success: true,
      data: {
        version
      },
      message: 'Terms & Conditions published successfully'
    });
  } catch (error: any) {
    console.error('Error publishing Terms & Conditions:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/terms/:facilityId/acceptance
 * Get acceptance summary for the currently published Terms & Conditions
 */
router.get('/terms/:facilityId/acceptance', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const summary = await getTermsAcceptanceSummaryForFacility(facilityId);

    res.json({
      success: true,
      data: summary
    });
  } catch (error: any) {
    console.error('Error fetching Terms acceptance summary:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/general-rules/:facilityId
 * Get current and historical General Rules versions for a facility
 */
router.get('/general-rules/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const [currentVersion, versions] = await Promise.all([
      getCurrentGeneralRulesVersion(facilityId),
      getGeneralRulesVersionHistory(facilityId),
    ]);

    res.json({
      success: true,
      data: {
        currentVersion,
        versions,
      }
    });
  } catch (error: any) {
    console.error('Error fetching General Rules:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/admin/general-rules/:facilityId
 * Publish a new General Rules version for a facility
 */
router.put('/general-rules/:facilityId', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const { contentHtml } = req.body;

    if (!contentHtml || typeof contentHtml !== 'string' || !contentHtml.trim()) {
      return res.status(400).json({ success: false, error: 'contentHtml is required' });
    }

    const createdBy = req.user?.userId;
    const version = await publishGeneralRulesVersion(facilityId, contentHtml, createdBy);

    res.json({
      success: true,
      data: {
        version
      },
      message: 'General Rules published successfully'
    });
  } catch (error: any) {
    console.error('Error publishing General Rules:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/general-rules/:facilityId/acceptance
 * Get acceptance summary for the currently published General Rules
 */
router.get('/general-rules/:facilityId/acceptance', async (req, res) => {
  try {
    const { facilityId } = req.params;
    const summary = await getGeneralRulesAcceptanceSummaryForFacility(facilityId);

    res.json({
      success: true,
      data: summary
    });
  } catch (error: any) {
    console.error('Error fetching General Rules acceptance summary:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/courts/:courtId/waiver
 * Current waiver for a court (null when the court has no waiver)
 */
router.get('/courts/:courtId/waiver', async (req, res) => {
  try {
    const { courtId } = req.params;
    const currentVersion = await getCurrentCourtWaiver(courtId);
    res.json({ success: true, data: { currentVersion } });
  } catch (error: any) {
    console.error('Error fetching court waiver:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/admin/courts/:courtId/waiver
 * Publish a new waiver version for a court; all members must re-accept
 */
router.put('/courts/:courtId/waiver', async (req, res) => {
  try {
    const { courtId } = req.params;
    const { contentHtml } = req.body;

    if (!contentHtml || typeof contentHtml !== 'string' || !contentHtml.trim()) {
      return res.status(400).json({ success: false, error: 'contentHtml is required' });
    }

    const facilityId = await facilityIdForCourt(courtId);
    if (!facilityId || !(await isFeatureEnabled(facilityId, FEATURE_FLAGS.COURT_WAIVERS))) {
      return res.status(403).json({
        success: false,
        error: 'The Court Waivers feature is not enabled for this facility',
      });
    }

    const version = await publishCourtWaiver(courtId, contentHtml, req.user?.userId);
    res.json({
      success: true,
      data: { version },
      message: 'Court waiver published successfully'
    });
  } catch (error: any) {
    console.error('Error publishing court waiver:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/admin/courts/:courtId/waiver
 * Remove the court's waiver (bookings no longer require acceptance)
 */
router.delete('/courts/:courtId/waiver', async (req, res) => {
  try {
    const { courtId } = req.params;
    await removeCourtWaiver(courtId);
    res.json({ success: true, message: 'Court waiver removed' });
  } catch (error: any) {
    console.error('Error removing court waiver:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/courts/:courtId/waiver/acceptance
 * Acceptance summary for the court's current waiver
 */
router.get('/courts/:courtId/waiver/acceptance', async (req, res) => {
  try {
    const { courtId } = req.params;
    const summary = await getCourtWaiverAcceptanceSummary(courtId);
    res.json({ success: true, data: summary });
  } catch (error: any) {
    console.error('Error fetching court waiver acceptance summary:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
