import express from 'express';
import {
  getBookingsByFacilityAndDate,
  getBookingsByFacilityAndDateRange,
  getBookingsByCourtAndDate,
  getBookingsByUser,
  createBooking,
  cancelBooking,
  getBookingById,
  validateBooking,
  createBookingWithOverride,
  markNoShow,
  checkInBooking,
  createRecurringBookingSeries,
  setBookingOpenToMembers,
  claimOpenSpot
} from '../../src/services/bookingService';
import {
  getBookingSeries,
  canManageSeries,
  updateBookingSeries,
  cancelBookingSeries,
  parseCourtChanges,
} from '../../src/services/bookingSeriesService';
import {
  acceptCourtWaiverForUser,
  getPendingCourtWaiversForUser,
} from '../../src/services/courtWaiverService';
import {
  listBookingParticipants,
  addBookingParticipant,
  removeBookingParticipant,
  previewSettlement,
  closeOutBooking,
  resolveSettlementCharge,
  listSettlementCharges,
  updateUnsettledBooking,
  markFrontDeskFeeCollected,
} from '../../src/services/bookingSettlementService';
import { notificationService } from '../../src/services/notificationService';
import { sendBookingConfirmationEmail, sendBookingCancellationEmail } from '../../src/services/emailService';
import { getActiveGateCode } from '../../src/services/gateCodeService';
import { isFeatureEnabled } from '../../src/services/featureFlagService';
import { checkReservationType, sameCourtSet } from '../../src/services/reservationTypeGuard';
import { getReservationTypeLabelForFacility } from '../../src/services/facilityReservationTypeService';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';
import { createSplitCourtReservation, checkoutSplitPayment, getSplitPaymentSummary, declineSplitPayment, updateSplitPaymentParticipants } from '../../src/services/splitCourtPaymentService';
import { query as dbQuery, getPool } from '../../src/database/connection';
import {
  bookingWithDetailsToCalendarDetails,
  buildIcsEventContent,
  buildIcsFilename,
} from '../../shared/utils/bookingCalendar';
import { getFacilityLocalNow } from '../../src/services/rulesEngine/RuleContext';
import { combineDateAndTime } from '../../src/services/rulesEngine/utils/timeUtils';
const pool = { query: (text: string, params?: any[]) => getPool().query(text, params) };

const router = express.Router();

/**
 * GET /api/bookings/facility/:facilityId/range
 * Get bookings for a facility across a date range (for week/month views)
 */
router.get('/facility/:facilityId/range', async (req, res, next) => {
  try {
    const { facilityId } = req.params;
    const { startDate, endDate } = req.query;

    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        error: 'startDate and endDate parameters are required'
      });
    }

    const bookings = await getBookingsByFacilityAndDateRange(
      facilityId,
      startDate as string,
      endDate as string
    );

    res.json({ success: true, bookings });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/facility/:facilityId/members?q=
 * Lightweight member lookup for reservation roster (any facility member)
 */
router.get('/facility/:facilityId/members', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const { facilityId } = req.params;
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length < 2) {
      return res.json({ success: true, members: [] });
    }

    const membership = await dbQuery(
      `SELECT 1 FROM facility_memberships
       WHERE user_id = $1 AND facility_id = $2 AND status = 'active'
       LIMIT 1`,
      [userId, facilityId]
    );
    const admin = await dbQuery(
      `SELECT 1 FROM facility_admins
       WHERE user_id = $1 AND facility_id = $2 AND status = 'active'
       LIMIT 1`,
      [userId, facilityId]
    );
    if (membership.rows.length === 0 && admin.rows.length === 0) {
      return res.status(403).json({ success: false, error: 'Not a member of this facility' });
    }

    const result = await dbQuery(
      `SELECT u.id AS "userId", u.full_name AS "fullName", u.email
       FROM facility_memberships fm
       JOIN users u ON u.id = fm.user_id
       WHERE fm.facility_id = $1
         AND fm.status = 'active'
         AND (
           u.full_name ILIKE $2
           OR u.email ILIKE $2
         )
       ORDER BY u.full_name ASC
       LIMIT 12`,
      [facilityId, `%${q}%`]
    );
    res.json({ success: true, members: result.rows });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/facility/:facilityId
 * Get bookings for a facility on a specific date
 */
router.get('/facility/:facilityId', async (req, res, next) => {
  try {
    const { facilityId } = req.params;
    const { date } = req.query;

    if (!date) {
      return res.status(400).json({
        success: false,
        error: 'Date parameter is required'
      });
    }

    const bookings = await getBookingsByFacilityAndDate(facilityId, date as string);

    res.json({
      success: true,
      bookings
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/court-waivers/pending?courtIds=a,b,c
 * Court waivers the authenticated user must accept before booking these courts
 */
router.get('/court-waivers/pending', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const courtIds = String(req.query.courtIds || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    if (courtIds.length === 0) {
      return res.status(400).json({ success: false, error: 'courtIds parameter is required' });
    }

    const pending = await getPendingCourtWaiversForUser(userId, courtIds);
    res.json({ success: true, data: { pending } });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/court-waivers/accept
 * Record the authenticated user's acceptance of a court's current waiver
 */
router.post('/court-waivers/accept', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const { courtId } = req.body;
    if (!courtId || typeof courtId !== 'string') {
      return res.status(400).json({ success: false, error: 'courtId is required' });
    }

    const accepted = await acceptCourtWaiverForUser(userId, courtId, req.ip || null);
    res.json({ success: true, data: accepted });
  } catch (error: any) {
    if (error?.message === 'This court has no waiver to accept') {
      return res.status(400).json({ success: false, error: error.message });
    }
    next(error);
  }
});

/**
 * GET /api/bookings/court/:courtId
 * Get bookings for a specific court on a specific date
 */
router.get('/court/:courtId', async (req, res, next) => {
  try {
    const { courtId } = req.params;
    const { date } = req.query;

    if (!date) {
      return res.status(400).json({
        success: false,
        error: 'Date parameter is required'
      });
    }

    const bookings = await getBookingsByCourtAndDate(courtId, date as string);

    res.json({
      success: true,
      bookings
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/user/:userId
 * Get bookings for a specific user
 */
router.get('/user/:userId', async (req, res, next) => {
  try {
    const { userId } = req.params;
    const { upcoming } = req.query;
    const callerUserId = req.user?.userId;

    if (callerUserId !== userId && req.user?.userType !== 'admin') {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const bookings = await getBookingsByUser(
      userId,
      upcoming === 'true' || upcoming === undefined
    );

    res.json({
      success: true,
      bookings
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/:bookingId/calendar.ics
 * Inline ICS for Apple Calendar / Outlook (Content-Disposition: inline opens Calendar.app on Safari).
 */
router.get('/:bookingId/calendar.ics', async (req, res, next) => {
  try {
    const { bookingId } = req.params;
    const callerUserId = req.user?.userId;
    const booking = await getBookingById(bookingId);

    if (!booking) {
      return res.status(404).send('Booking not found');
    }

    if (booking.userId !== callerUserId && req.user?.userType !== 'admin') {
      return res.status(403).send('Access denied');
    }

    let facilityName = '';
    if (booking.facilityId) {
      const facilityRow = await dbQuery('SELECT name FROM facilities WHERE id = $1', [
        booking.facilityId,
      ]);
      facilityName = facilityRow.rows[0]?.name || '';
    }

    const gateCode =
      booking.userId === callerUserId && booking.status === 'confirmed' && booking.facilityId
        ? await getActiveGateCode(booking.facilityId)
        : null;

    const details = bookingWithDetailsToCalendarDetails(
      {
        courtName: booking.courtName,
        facilityName,
        bookingDate: booking.bookingDate,
        startTime: booking.startTime,
        endTime: booking.endTime,
        bookingType: booking.bookingType,
        notes: booking.notes,
        gateCode,
      },
      { facilityName }
    );

    const ics = buildIcsEventContent(details);
    const filename = buildIcsFilename(details);

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.send(ics);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/open?facilityId=
 * Browse bookings the host has advertised as open to other club members
 * ("need 1 more for Tuesday 6pm"), with spots still remaining. Requires
 * active membership (or admin) at the facility -- not public/cross-club.
 * Registered before /:bookingId so "open" isn't swallowed as a booking id.
 */
router.get('/open', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const facilityId = typeof req.query.facilityId === 'string' ? req.query.facilityId : '';
    if (!facilityId) {
      return res.status(400).json({ success: false, error: 'facilityId is required' });
    }

    const membership = await dbQuery(
      `SELECT 1 FROM facility_memberships WHERE user_id = $1 AND facility_id = $2 AND status = 'active'
       UNION
       SELECT 1 FROM facility_admins WHERE user_id = $1 AND facility_id = $2 AND status = 'active'
       LIMIT 1`,
      [userId, facilityId]
    );
    if (membership.rows.length === 0) {
      return res.status(403).json({ success: false, error: 'Not a member of this facility' });
    }

    const result = await dbQuery(
      `SELECT
        b.id, b.court_id as "courtId", c.name as "courtName",
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time as "startTime", b.end_time as "endTime",
        b.max_players as "maxPlayers", b.booking_type as "bookingType",
        b.user_id as "hostUserId", u.full_name as "hostName",
        1 + COALESCE((SELECT COUNT(*) FROM booking_participants bp WHERE bp.booking_id = b.id), 0) as "claimedCount"
       FROM bookings b
       JOIN courts c ON b.court_id = c.id
       JOIN users u ON b.user_id = u.id
       WHERE b.facility_id = $1
         AND b.open_to_members = true
         AND b.status = 'confirmed'
         AND b.booking_date >= CURRENT_DATE
       ORDER BY b.booking_date ASC, b.start_time ASC`,
      [facilityId]
    );

    res.json({ success: true, bookings: result.rows });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/:bookingId
 * Get a specific booking by ID
 */
router.get('/:bookingId', async (req, res, next) => {
  try {
    const { bookingId } = req.params;

    const booking = await getBookingById(bookingId);

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: 'Booking not found'
      });
    }

    // Glen Abbey Pickleball Gate Code: only the member the booking belongs to gets
    // the code (the paid flow fetches the booking here after Stripe checkout).
    const gateCode =
      booking.userId === req.user?.userId && booking.status === 'confirmed'
        ? await getActiveGateCode(booking.facilityId)
        : null;

    res.json({
      success: true,
      booking,
      ...(gateCode ? { gateCode } : {}),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings
 * Create a new booking
 */
router.post('/', async (req, res, next) => {
  try {
    const {
      courtId,
      userId,
      facilityId,
      bookingDate,
      startTime,
      endTime,
      durationMinutes,
      bookingType,
      notes,
      bringGuest,
      addBallMachine,
      machineId,
      guestNames,
      provisionalSameRequestBookings,
      successUrl,
      cancelUrl,
      excludeBookingId,
      splitParticipantIds,
      payAtFrontDesk,
      maxPlayers,
      walkInName,
      seriesId,
    } = req.body;

    // Validation
    if (!courtId || !facilityId || !bookingDate || !startTime || !endTime || !durationMinutes) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields'
      });
    }

    const callerUserId = req.user?.userId;
    if (!callerUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const reservationTypeError = await checkReservationType({
      facilityId,
      bookingType,
      courtIds: [courtId],
      isAdmin: req.user?.userType === 'admin', userId: req.user?.userId,
    });
    if (reservationTypeError) {
      return res.status(400).json({ success: false, error: reservationTypeError });
    }

    const isAdminCaller = req.user?.userType === 'admin';
    // Admins may book on behalf of another user; regular users always book as themselves
    const effectiveUserId = isAdminCaller ? (userId || callerUserId) : callerUserId;

    // Reject bookings from view-only members (skip check for admins)
    if (!isAdminCaller) {
      const membershipCheck = await dbQuery(
        `SELECT is_view_only FROM facility_memberships WHERE user_id = $1 AND facility_id = $2`,
        [effectiveUserId, facilityId]
      );
      if (membershipCheck.rows[0]?.is_view_only) {
        return res.status(403).json({
          success: false,
          error: 'View-only members cannot make bookings'
        });
      }
    }

    // Editing one date of a recurring reservation re-creates the booking. Without
    // carrying the series across, that date silently falls out of the series and
    // can never be edited with it again. Only honored for a series the caller may
    // actually manage, so a client cannot graft a booking onto someone else's.
    let attachToSeriesId: string | undefined;
    if (typeof seriesId === 'string' && seriesId) {
      const targetSeries = await getBookingSeries(seriesId);
      if (targetSeries && (await canManageSeries(targetSeries, callerUserId))) {
        attachToSeriesId = seriesId;
      }
    }

    const result = Array.isArray(splitParticipantIds) && splitParticipantIds.length > 0
      ? await createSplitCourtReservation({
          courtId, userId: effectiveUserId, facilityId, bookingDate, startTime, endTime, durationMinutes,
          bookingType, notes, participantIds: splitParticipantIds.filter((id: unknown) => typeof id === 'string'),
          successUrl: typeof successUrl === 'string' ? successUrl : undefined,
          cancelUrl: typeof cancelUrl === 'string' ? cancelUrl : undefined,
        })
      : await createBooking({
      courtId,
      userId: effectiveUserId,
      // Derived from the authenticated session, never the client payload, so a
      // booking always records the actual staff member who created it.
      bookedByStaffId: isAdminCaller ? callerUserId : null,
      // Facility admins/staff always bypass booking rules, even when booking on
      // behalf of another member — the rules engine's own bypass only looks at
      // the target user's admin status, which misses "admin books for a member".
      skipRulesValidation: isAdminCaller,
      // Only admins can book a walk-in guest on someone else's behalf.
      walkInName: isAdminCaller && typeof walkInName === 'string' && walkInName.trim()
        ? walkInName.trim()
        : null,
      facilityId,
      bookingDate,
      startTime,
      endTime,
      durationMinutes,
      bookingType,
      notes,
      bringGuest: bringGuest === true,
      addBallMachine: addBallMachine === true,
      ballMachineId: typeof machineId === 'string' && machineId ? machineId : null,
      guestNames: Array.isArray(guestNames)
        ? guestNames.filter((n: unknown) => typeof n === 'string' && n.trim())
        : undefined,
      maxPlayers: typeof maxPlayers === 'number' && maxPlayers > 0 ? maxPlayers : undefined,
      provisionalSameRequestBookings: Array.isArray(provisionalSameRequestBookings)
        ? provisionalSameRequestBookings
        : undefined,
      successUrl: typeof successUrl === 'string' ? successUrl : undefined,
      cancelUrl: typeof cancelUrl === 'string' ? cancelUrl : undefined,
      excludeBookingId: typeof excludeBookingId === 'string' ? excludeBookingId : undefined,
      seriesId: attachToSeriesId,
      payAtFrontDesk: payAtFrontDesk === true,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }

    if (result.requiresPayment && result.checkoutUrl) {
      return res.json({
        success: true,
        requiresPayment: true,
        checkoutUrl: result.checkoutUrl,
        warnings: result.warnings,
        isPrimeTime: result.isPrimeTime,
      });
    }

    // Glen Abbey Pickleball Gate Code: returned so the web/app can pop it up
    // (and put it in calendar notes) right after booking.
    let gateCode: string | null = null;

    // A split reservation is only a held slot until every member pays.
    if (result.booking?.status !== 'pending') {
      gateCode = await getActiveGateCode(facilityId);
      try {
      // Get booking details for notification
      const facilityQuery = await pool.query('SELECT name FROM facilities WHERE id = $1', [facilityId]);
      const courtQuery = await pool.query('SELECT name FROM courts WHERE id = $1', [courtId]);

      const facilityName = facilityQuery.rows[0]?.name || 'Your facility';
      const courtName = courtQuery.rows[0]?.name || 'Court';

      // Create the start and end datetime objects
      const startDateTime = new Date(`${bookingDate}T${startTime}`);
      const endDateTime = new Date(`${bookingDate}T${endTime}`);

      const created = result.booking;
      await notificationService.notifyBookingConfirmed(
        effectiveUserId,
        facilityName,
        courtName,
        startDateTime,
        endDateTime,
        created?.id
          ? {
              bookingId: created.id,
              facilityId,
              bookingDate,
              courtId,
            }
          : undefined,
        gateCode
      );

      if (gateCode) {
        // Separate notification so the code shows on the member's phone (push)
        // and in their notification list.
        await notificationService.notifyGateCode(
          effectiveUserId,
          facilityName,
          courtName,
          startDateTime,
          gateCode,
          created?.id ? { bookingId: created.id, facilityId, bookingDate, courtId } : undefined
        );
      }

      // Send confirmation email (fire-and-forget)
      const userQuery = await pool.query(
        'SELECT email, full_name as "fullName" FROM users WHERE id = $1',
        [effectiveUserId]
      );
      const userInfo = userQuery.rows[0];
      if (userInfo) {
        const dateFormatted = new Date(`${bookingDate}T00:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        const startFormatted = new Date(`${bookingDate}T${startTime}`).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
        const endFormatted = new Date(`${bookingDate}T${endTime}`).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
        // The club's name for the type ("General Tennis"), not the stored key.
        const typeLabel = bookingType ? await getReservationTypeLabelForFacility(facilityId, bookingType) : 'General';
        sendBookingConfirmationEmail(
          userInfo.email, userInfo.fullName, facilityId, facilityName,
          courtName, dateFormatted, startFormatted, endFormatted, typeLabel,
          effectiveUserId, created?.id
        ).catch(err => console.error('Error sending booking confirmation email:', err));
      }
      } catch (notificationError) {
      console.error('Error creating booking notification:', notificationError);
      // Don't fail the booking if notification fails
      }
    }

    res.status(201).json(gateCode ? { ...result, gateCode } : result);
  } catch (error) {
    next(error);
  }
});

/** Get payment progress for a split reservation (owner and participants only). */
router.get('/:bookingId/split-payment', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });
    res.json({ success: true, data: await getSplitPaymentSummary(req.params.bookingId, userId) });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message || 'Could not load split payment' });
  }
});

/** Start (or resume) Checkout for the caller's own split share. */
router.post('/:bookingId/split-payment/checkout', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });
    const successUrl = typeof req.body?.successUrl === 'string' ? req.body.successUrl : '';
    const cancelUrl = typeof req.body?.cancelUrl === 'string' ? req.body.cancelUrl : '';
    if (!successUrl || !cancelUrl) return res.status(400).json({ success: false, error: 'successUrl and cancelUrl are required' });
    const result = await checkoutSplitPayment({ bookingId: req.params.bookingId, userId, successUrl, cancelUrl });
    res.json({ success: true, checkoutUrl: result.url });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message || 'Could not start payment' });
  }
});

/** Organizer changes who is splitting the fee while the hold is still open. */
router.put('/:bookingId/split-payment/participants', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });
    const participantIds = Array.isArray(req.body?.participantIds)
      ? req.body.participantIds.filter((id: unknown) => typeof id === 'string')
      : [];
    const result = await updateSplitPaymentParticipants({
      bookingId: req.params.bookingId,
      actorUserId: userId,
      participantIds,
    });
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message || 'Could not update who is splitting this reservation' });
  }
});

/** A participant declines their share — cancels the whole hold and refunds anyone already paid. */
router.post('/:bookingId/split-payment/decline', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : undefined;
    await declineSplitPayment(req.params.bookingId, userId, reason);
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message || 'Could not decline this payment share' });
  }
});

/**
 * POST /api/bookings/payment/reconcile
 * Recover reservations for PAID court checkouts that never created a booking row.
 */
router.post('/payment/reconcile', async (req, res, next) => {
  try {
    const userId = (req as any).user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const { reconcilePaidCourtBookingsWithoutReservation } = await import(
      '../../src/services/bookingService'
    );
    const recovered = await reconcilePaidCourtBookingsWithoutReservation(userId);
    return res.json({
      success: true,
      data: { recovered, count: recovered.length },
      message:
        recovered.length > 0
          ? `Recovered ${recovered.length} paid court reservation(s)`
          : 'No paid reservations needed recovery',
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/payment/confirm
 * Complete a paid court booking after Stripe Checkout redirect.
 */
router.post('/payment/confirm', async (req, res, next) => {
  try {
    const sessionId = String(req.body?.sessionId || '');
    const userId = (req as any).user?.userId;
    if (!sessionId) {
      return res.status(400).json({ success: false, error: 'sessionId is required' });
    }
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const { confirmCourtBookingCheckout } = await import('../../src/services/stripeConnectService');
    const result = await confirmCourtBookingCheckout({ sessionId, memberId: userId });
    return res.json({
      success: true,
      data: result,
      message: 'Court booking confirmed after payment',
    });
  } catch (error: any) {
    if (
      error?.message?.includes('not belong') ||
      error?.message?.includes('not completed') ||
      error?.message?.includes('not found')
    ) {
      return res.status(400).json({ success: false, error: error.message });
    }
    next(error);
  }
});

/**
 * POST /api/bookings/recurring-series
 * Create recurring bookings as a grouped series
 */
router.post('/recurring-series', async (req, res, next) => {
  try {
    const { userId, facilityId, bookingType, notes, instances, skipConflicts, walkInName, rule } = req.body;
    const callerUserId = req.user?.userId;
    if (!callerUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const isAdminCaller = req.user?.userType === 'admin';
    const effectiveUserId = isAdminCaller ? (userId || callerUserId) : callerUserId;

    if (!effectiveUserId || !facilityId || !Array.isArray(instances) || instances.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields for recurring series'
      });
    }

    if (!isAdminCaller) {
      const playerRecurringEnabled = await isFeatureEnabled(facilityId, FEATURE_FLAGS.PLAYER_RECURRING_BOOKINGS);
      if (!playerRecurringEnabled) {
        return res.status(403).json({
          success: false,
          error: 'Recurring bookings are not enabled for players at this facility'
        });
      }
    }

    const missing = instances.some((i: any) =>
      !i.courtId || !i.bookingDate || !i.startTime || !i.endTime || !i.durationMinutes
    );
    if (missing) {
      return res.status(400).json({
        success: false,
        error: 'Each recurring instance must include courtId, bookingDate, startTime, endTime, and durationMinutes'
      });
    }

    const reservationTypeError = await checkReservationType({
      facilityId,
      bookingType,
      courtIds: instances.map((i: any) => i.courtId),
      isAdmin: req.user?.userType === 'admin', userId: req.user?.userId,
    });
    if (reservationTypeError) {
      return res.status(400).json({ success: false, error: reservationTypeError });
    }

    const result = await createRecurringBookingSeries({
      userId: effectiveUserId,
      bookedByStaffId: isAdminCaller ? callerUserId : null,
      walkInName: isAdminCaller && typeof walkInName === 'string' && walkInName.trim()
        ? walkInName.trim()
        : null,
      facilityId,
      bookingType,
      notes,
      skipConflicts: skipConflicts === true,
      skipRulesValidation: isAdminCaller,
      rule: rule && typeof rule === 'object' ? rule : undefined,
      instances
    });

    if (!result.success) {
      // 409 lets the client offer "book the rest anyway" for conflicts.
      return res.status(result.conflicts?.length ? 409 : 400).json(result);
    }

    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/series/:seriesId
 * The recurrence rule plus every instance, for the edit form to open with.
 */
router.get('/series/:seriesId', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const series = await getBookingSeries(req.params.seriesId);
    if (!series) {
      return res.status(404).json({ success: false, error: 'Recurring reservation not found' });
    }
    if (!(await canManageSeries(series, actorUserId))) {
      return res.status(403).json({ success: false, error: 'Not authorized to view this recurring reservation' });
    }
    res.json({ success: true, series });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/bookings/series/:seriesId
 * Edit a recurring reservation at instance / following / all scope. Every field
 * the create form collects can change here, including the weekdays, the date
 * range, the courts and who it is booked for.
 */
router.patch('/series/:seriesId', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const isAdminCaller = req.user?.userType === 'admin';
    const { scope, fromDate, bookingIds, rule, excludeDates, courtChanges, skipConflicts, includePast } =
      req.body || {};

    if (!['instance', 'following', 'all'].includes(String(scope))) {
      return res.status(400).json({
        success: false,
        error: "scope must be one of 'instance', 'following', or 'all'",
      });
    }
    if (!rule || typeof rule !== 'object') {
      return res.status(400).json({ success: false, error: 'rule is required' });
    }

    // Only re-check the type when this edit changes the type or the courts, so
    // a time change on an older series is not blocked by its existing type.
    const existingSeries = await getBookingSeries(req.params.seriesId);
    if (existingSeries) {
      const nextType = rule.bookingType ?? existingSeries.rule.bookingType;
      const changes = parseCourtChanges(courtChanges);
      const nextCourtIds = [
        ...(Array.isArray(rule.courtIds) ? rule.courtIds.map(String) : existingSeries.rule.courtIds),
        ...(changes?.add ?? []),
      ];
      if (
        (nextType || '') !== (existingSeries.rule.bookingType || '') ||
        !sameCourtSet(nextCourtIds, existingSeries.rule.courtIds)
      ) {
        const reservationTypeError = await checkReservationType({
          facilityId: existingSeries.facilityId,
          bookingType: nextType,
          courtIds: nextCourtIds,
          // An unchanged type was already allowed (an admin may have set it),
          // so moving courts doesn't trip the admin-only check.
          isAdmin: req.user?.userType === 'admin' || (nextType || '') === (existingSeries.rule.bookingType || ''),
          userId: req.user?.userId,
        });
        if (reservationTypeError) {
          return res.status(400).json({ success: false, error: reservationTypeError });
        }
      }
    }

    const result = await updateBookingSeries({
      seriesId: req.params.seriesId,
      actorUserId,
      scope,
      fromDate,
      bookingIds,
      rule: {
        ...rule,
        // An admin can move a series to another member; a player cannot hand
        // their recurring court time to someone else.
        userId: isAdminCaller ? rule.userId : actorUserId,
      },
      excludeDates: Array.isArray(excludeDates) ? excludeDates : undefined,
      courtChanges: parseCourtChanges(courtChanges),
      skipConflicts: skipConflicts === true,
      skipRulesValidation: isAdminCaller,
      // Rewriting dates that already happened is staff-only housekeeping.
      includePast: isAdminCaller && includePast === true,
    });

    if (!result.success) {
      // 409 lets the client offer "apply to the rest anyway", matching create.
      return res.status(result.conflicts?.length ? 409 : 400).json(result);
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/bookings/series/:seriesId
 * Cancel a recurring reservation at instance / following / all scope.
 */
router.delete('/series/:seriesId', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const isAdminCaller = req.user?.userType === 'admin';
    const { scope, fromDate, bookingIds, reason, includePast } = req.body || {};

    if (!['instance', 'following', 'all'].includes(String(scope))) {
      return res.status(400).json({
        success: false,
        error: "scope must be one of 'instance', 'following', or 'all'",
      });
    }

    const result = await cancelBookingSeries({
      seriesId: req.params.seriesId,
      actorUserId,
      scope,
      fromDate,
      bookingIds: Array.isArray(bookingIds) ? bookingIds : undefined,
      reason,
      includePast: isAdminCaller && includePast === true,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/bookings/:bookingId
 * Cancel a booking
 */
router.delete('/:bookingId', async (req, res, next) => {
  try {
    const { bookingId } = req.params;
    const { reason } = req.query;
    const callerUserId = req.user?.userId;

    if (!callerUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    // Get booking details before cancelling
    const booking = await getBookingById(bookingId);

    const result = await cancelBooking(bookingId, callerUserId, reason as string);

    if (!result.success) {
      return res.status(400).json(result);
    }

    // Create notification for booking cancellation
    if (booking) {
      try {
        const notificationRecipientId = booking.userId || callerUserId;
        const facilityQuery = await pool.query('SELECT name FROM facilities WHERE id = $1', [booking.facilityId]);
        const courtQuery = await pool.query('SELECT name FROM courts WHERE id = $1', [booking.courtId]);

        const facilityName = facilityQuery.rows[0]?.name || 'Your facility';
        const courtName = courtQuery.rows[0]?.name || 'Court';

        const startDateTime = new Date(`${booking.bookingDate}T${booking.startTime}`);

        await notificationService.notifyBookingCancelled(
          notificationRecipientId,
          facilityName,
          courtName,
          startDateTime,
          'Cancelled by user',
          {
            bookingId,
            facilityId: booking.facilityId,
            bookingDate: booking.bookingDate,
          }
        );

        // Send cancellation email (fire-and-forget)
        const userQuery = await pool.query(
          'SELECT email, full_name as "fullName" FROM users WHERE id = $1',
          [notificationRecipientId]
        );
        const userInfo = userQuery.rows[0];
        if (userInfo) {
          const dateFormatted = new Date(`${booking.bookingDate}T00:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
          const startFormatted = new Date(`${booking.bookingDate}T${booking.startTime}`).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
          sendBookingCancellationEmail(
            userInfo.email, userInfo.fullName, booking.facilityId, facilityName,
            courtName, dateFormatted, startFormatted, (reason as string) || 'Cancelled by user',
            notificationRecipientId
          ).catch(err => console.error('Error sending cancellation email:', err));
        }
      } catch (notificationError) {
        console.error('Error creating cancellation notification:', notificationError);
        // Don't fail the cancellation if notification fails
      }
    }

    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/validate
 * Pre-validate a booking without creating it
 */
router.post('/validate', async (req, res, next) => {
  try {
    const {
      courtId,
      userId,
      facilityId,
      bookingDate,
      startTime,
      endTime,
      durationMinutes,
      bookingType
    } = req.body;

    // Validation
    if (!courtId || !userId || !facilityId || !bookingDate || !startTime || !endTime || !durationMinutes) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields'
      });
    }

    const result = await validateBooking({
      courtId,
      userId,
      facilityId,
      bookingDate,
      startTime,
      endTime,
      durationMinutes,
      bookingType
    });

    res.json({
      success: true,
      validation: result
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/admin-override
 * Create a booking with admin override (bypasses rules)
 */
router.post('/admin-override', async (req, res, next) => {
  try {
    const callerUserId = req.user?.userId;
    if (!callerUserId || req.user?.userType !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }

    const {
      courtId,
      userId,
      facilityId,
      bookingDate,
      startTime,
      endTime,
      durationMinutes,
      bookingType,
      notes,
      overrideReason,
      overrideRules
    } = req.body;

    // Validation
    if (!courtId || !userId || !facilityId || !bookingDate || !startTime || !endTime || !durationMinutes) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields'
      });
    }

    const reservationTypeError = await checkReservationType({
      facilityId,
      bookingType,
      courtIds: [courtId],
      isAdmin: req.user?.userType === 'admin', userId: req.user?.userId,
    });
    if (reservationTypeError) {
      return res.status(400).json({ success: false, error: reservationTypeError });
    }

    if (!overrideReason) {
      return res.status(400).json({
        success: false,
        error: 'Admin override requires overrideReason'
      });
    }

    // Verify caller is an admin of the target facility
    const adminCheck = await dbQuery(
      `SELECT 1 FROM facility_admins WHERE user_id = $1 AND facility_id = $2 AND status = 'active'`,
      [callerUserId, facilityId]
    );
    if (adminCheck.rows.length === 0) {
      return res.status(403).json({ success: false, error: 'Not an admin of this facility' });
    }

    const result = await createBookingWithOverride(
      {
        courtId,
        userId,
        facilityId,
        bookingDate,
        startTime,
        endTime,
        durationMinutes,
        bookingType,
        notes
      },
      {
        adminUserId: callerUserId,
        reason: overrideReason,
        overriddenRules: overrideRules || []
      }
    );

    if (!result.success) {
      return res.status(400).json(result);
    }

    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/:bookingId/no-show
 * Mark a booking as no-show and issue strike
 */
router.post('/:bookingId/no-show', async (req, res, next) => {
  try {
    const callerUserId = req.user?.userId;
    if (!callerUserId || req.user?.userType !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }

    const { bookingId } = req.params;
    const { reason } = req.body;

    const result = await markNoShow(bookingId, callerUserId, reason);

    if (!result.success) {
      return res.status(400).json(result);
    }

    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/:bookingId/check-in
 * Check in to a booking
 */
router.post('/:bookingId/check-in', async (req, res, next) => {
  try {
    const { bookingId } = req.params;
    const callerUserId = req.user?.userId;
    if (!callerUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const bookingForAuth = await getBookingById(bookingId);
    if (!bookingForAuth) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }
    if (bookingForAuth.userId !== callerUserId && req.user?.userType !== 'admin') {
      const adminRow = await dbQuery(
        `SELECT 1 FROM facility_admins WHERE user_id = $1 AND facility_id = $2 AND status = 'active'`,
        [callerUserId, bookingForAuth.facilityId]
      );
      if (adminRow.rows.length === 0) {
        return res.status(403).json({ success: false, error: 'Not authorized to check in this booking' });
      }
    }

    const result = await checkInBooking(bookingId);

    if (!result.success) {
      return res.status(400).json(result);
    }

    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/upcoming/:userId
 * Get upcoming bookings with rule warnings
 */
router.get('/upcoming/:userId', async (req, res, next) => {
  try {
    const { userId } = req.params;
    const { facilityId, limit } = req.query;
    const callerUserId = req.user?.userId;

    if (callerUserId !== userId && req.user?.userType !== 'admin') {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    // Booking times are stored as facility-local wall-clock values, so "upcoming" can't be
    // decided in SQL against CURRENT_DATE/CURRENT_TIME (server/DB session time is UTC) — a
    // facility behind UTC would have today's not-yet-finished bookings excluded as soon as
    // the UTC clock passed their local end time. Pull a generously buffered window (a full
    // day covers every real-world UTC offset) and do the actual comparison per-booking in JS
    // using that facility's own timezone, same as the cancellation-eligibility check in
    // admin.ts's PATCH /bookings/:bookingId/status.
    let query = `
      SELECT
        b.id,
        b.court_id     as "courtId",
        b.user_id      as "userId",
        b.facility_id  as "facilityId",
        TO_CHAR(b.booking_date, 'YYYY-MM-DD') as "bookingDate",
        b.start_time   as "startTime",
        b.end_time     as "endTime",
        b.duration_minutes as "durationMinutes",
        b.status,
        b.booking_type as "bookingType",
        b.notes,
        b.is_prime_time as "isPrimeTime",
        b.rule_overrides as "ruleOverrides",
        b.created_at   as "createdAt",
        b.updated_at   as "updatedAt",
        c.name as "courtName",
        f.name as "facilityName",
        COALESCE(f.timezone, 'America/New_York') as "timezone"
      FROM bookings b
      JOIN courts c ON b.court_id = c.id
      JOIN facilities f ON b.facility_id = f.id
      WHERE b.user_id = $1
        AND b.status != 'cancelled'
        AND b.booking_date >= CURRENT_DATE - INTERVAL '1 day'
    `;
    const params: any[] = [userId];

    if (facilityId) {
      params.push(facilityId);
      query += ` AND b.facility_id = $${params.length}`;
    }

    query += ` ORDER BY b.booking_date ASC, b.start_time ASC`;

    const result = await pool.query(query, params);

    // Cancellation is always allowed until reservation end under simplified policy.
    const bookingsWithInfo = result.rows
      .map((b: any) => {
        const facilityNow = getFacilityLocalNow(b.timezone);
        const startDateTime = combineDateAndTime(b.bookingDate, b.startTime);
        const endDateTime = combineDateAndTime(b.bookingDate, b.endTime);
        const hoursUntilStart = (startDateTime.getTime() - facilityNow.getTime()) / (1000 * 60 * 60);

        return {
          ...b,
          isUpcoming: endDateTime.getTime() > facilityNow.getTime(),
          hoursUntilStart: Math.round(hoursUntilStart * 10) / 10,
          canCancelWithoutPenalty: true,
          checkInAvailable: hoursUntilStart <= 0.5 && hoursUntilStart >= -0.5 // 30 min window
        };
      })
      .filter((b: any) => b.isUpcoming);

    const limited = limit
      ? bookingsWithInfo.slice(0, parseInt(limit as string))
      : bookingsWithInfo;

    res.json({
      success: true,
      bookings: limited.map(({ isUpcoming, ...b }: any) => b)
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/bookings/:bookingId/participants
 */
router.get('/:bookingId/participants', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const booking = await getBookingById(req.params.bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }
    const participants = await listBookingParticipants(req.params.bookingId);
    res.json({ success: true, participants, settlementStatus: booking.settlementStatus });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/:bookingId/participants
 * Body: { userId }
 */
router.post('/:bookingId/participants', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const memberUserId = req.body?.userId;
    if (!memberUserId) {
      return res.status(400).json({ success: false, error: 'userId is required' });
    }
    const participants = await addBookingParticipant({
      bookingId: req.params.bookingId,
      userId: memberUserId,
      actorUserId,
    });
    res.json({ success: true, participants });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message || 'Failed to add participant' });
  }
});

/**
 * DELETE /api/bookings/:bookingId/participants/:userId
 */
router.delete('/:bookingId/participants/:userId', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const participants = await removeBookingParticipant({
      bookingId: req.params.bookingId,
      userId: req.params.userId,
      actorUserId,
    });
    res.json({ success: true, participants });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message || 'Failed to remove participant' });
  }
});

/**
 * GET /api/bookings/:bookingId/settlement
 * Staff preview of close-out split + existing charge rows
 */
router.get('/:bookingId/settlement', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const preview = await previewSettlement(req.params.bookingId, actorUserId);
    const charges = await listSettlementCharges(req.params.bookingId);
    res.json({ success: true, preview, charges });
  } catch (error: any) {
    const status = error.message?.includes('admin') ? 403 : 400;
    res.status(status).json({ success: false, error: error.message || 'Failed to load settlement' });
  }
});

/**
 * POST /api/bookings/:bookingId/settlement/close-out
 * Staff close-out: charge all members on the roster
 */
router.post('/:bookingId/settlement/close-out', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const result = await closeOutBooking({
      bookingId: req.params.bookingId,
      actorUserId,
    });
    res.json({ success: true, ...result });
  } catch (error: any) {
    const status = error.message?.includes('admin') ? 403 : 400;
    res.status(status).json({ success: false, error: error.message || 'Close-out failed' });
  }
});

/**
 * POST /api/bookings/:bookingId/settlement/charges/:userId/resolve
 * Body: { resolution: 'cash' | 'waived' | 'retry' }
 */
router.post('/:bookingId/settlement/charges/:userId/resolve', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const resolution = req.body?.resolution;
    if (!['cash', 'waived', 'retry'].includes(resolution)) {
      return res.status(400).json({
        success: false,
        error: 'resolution must be cash, waived, or retry',
      });
    }
    const result = await resolveSettlementCharge({
      bookingId: req.params.bookingId,
      userId: req.params.userId,
      actorUserId,
      resolution,
    });
    res.json({ success: true, ...result });
  } catch (error: any) {
    const status = error.message?.includes('admin') ? 403 : 400;
    res.status(status).json({ success: false, error: error.message || 'Resolve failed' });
  }
});

/**
 * POST /api/bookings/:bookingId/front-desk-fee/collect
 * University Club Guest Fee: staff marks the front-desk-deferred fee as collected.
 */
router.post('/:bookingId/front-desk-fee/collect', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const result = await markFrontDeskFeeCollected({
      bookingId: req.params.bookingId,
      actorUserId,
    });
    res.json({ success: true, ...result });
  } catch (error: any) {
    const status = error.message?.includes('admin') ? 403 : 400;
    res.status(status).json({ success: false, error: error.message || 'Could not mark fee collected' });
  }
});

/**
 * PATCH /api/bookings/:bookingId
 * In-place update for unsettled post-play bookings (court/time move without re-payment)
 */
router.patch('/:bookingId', async (req, res, next) => {
  try {
    const actorUserId = req.user?.userId;
    if (!actorUserId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const { courtId, bookingDate, startTime, endTime, durationMinutes, notes, bookingType } = req.body || {};
    if (!courtId || !bookingDate || !startTime || !endTime || !durationMinutes) {
      return res.status(400).json({
        success: false,
        error: 'courtId, bookingDate, startTime, endTime, and durationMinutes are required',
      });
    }
    // Only re-check the type when this edit changes the type or the court, so
    // moving an older booking is not blocked by its existing type.
    const existing = await dbQuery(
      `SELECT facility_id, court_id, booking_type FROM bookings WHERE id::text = $1`,
      [req.params.bookingId]
    );
    const current = existing.rows[0];
    if (current) {
      const nextType = bookingType ?? current.booking_type;
      if ((nextType || '') !== (current.booking_type || '') || String(courtId) !== String(current.court_id)) {
        const reservationTypeError = await checkReservationType({
          facilityId: current.facility_id,
          bookingType: nextType,
          courtIds: [courtId],
          // An unchanged type was already allowed (an admin may have set it),
          // so moving courts doesn't trip the admin-only check.
          isAdmin: req.user?.userType === 'admin' || (nextType || '') === (current.booking_type || ''),
          userId: req.user?.userId,
        });
        if (reservationTypeError) {
          return res.status(400).json({ success: false, error: reservationTypeError });
        }
      }
    }
    const result = await updateUnsettledBooking({
      bookingId: req.params.bookingId,
      actorUserId,
      courtId,
      bookingDate,
      startTime,
      endTime,
      durationMinutes: Number(durationMinutes),
      notes,
      bookingType,
    });
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/:bookingId/open-spot
 * Host toggles whether their booking is advertised as open to other members.
 */
router.post('/:bookingId/open-spot', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const { open, maxPlayers } = req.body || {};
    if (typeof open !== 'boolean') {
      return res.status(400).json({ success: false, error: 'open (boolean) is required' });
    }
    const result = await setBookingOpenToMembers(
      req.params.bookingId,
      userId,
      open,
      maxPlayers != null ? Number(maxPlayers) : undefined
    );
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/bookings/:bookingId/claim-spot
 * A club member claims an open spot on someone else's booking.
 */
router.post('/:bookingId/claim-spot', async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const result = await claimOpenSpot(req.params.bookingId, userId);
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

export default router;
