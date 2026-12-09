/**
 * Court Waitlist API (mounted at /api/waitlist, requireAuth).
 *
 * Members:
 *   GET    /settings/:facilityId          is the waitlist on, and its limits
 *   POST   /                              join { facilityId, courtId, bookingDate, startTime, endTime, bookingType? }
 *   DELETE /:entryId                      leave
 *   GET    /mine?facilityId=              my waitlists (position, status)
 *   GET    /booking/:bookingId            count + my entry for a reservation (admins also get the list)
 * Club admins:
 *   PATCH  /settings/:facilityId          { enabled?, maxPerSlot?, allowMultiple? }
 *   DELETE /admin/:entryId                remove someone from a waitlist
 *   GET    /admin/activity/:facilityId    promotions, skips and other events
 *
 * Not behind requireNotPaymentLocked: a locked member must still be able to
 * see and leave their waitlists. Joining checks the payment lock itself.
 */

import express from 'express';
import { query } from '../../src/database/connection';
import { ensureFacilityAdmin, isFacilityAdminUser } from '../middleware/facilityAdmin';
import {
  WaitlistError,
  adminRemoveEntry,
  getBookingWaitlist,
  getEntryFacilityId,
  getWaitlistSettings,
  joinWaitlist,
  leaveWaitlist,
  listMyWaitlists,
  listWaitlistActivity,
  updateWaitlistSettings,
} from '../../src/services/waitlistService';

const router = express.Router();

function sendError(res: express.Response, err: unknown, next: express.NextFunction) {
  if (err instanceof WaitlistError) {
    return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  }
  return next(err);
}

async function isMemberOrAdmin(facilityId: string, userId: string): Promise<boolean> {
  const r = await query(
    `SELECT 1 FROM facility_memberships WHERE facility_id = $1 AND user_id = $2 LIMIT 1`,
    [facilityId, userId]
  );
  if (r.rows.length > 0) return true;
  return isFacilityAdminUser(facilityId, userId);
}

router.get('/settings/:facilityId', async (req, res, next) => {
  try {
    const settings = await getWaitlistSettings(req.params.facilityId);
    res.json({ success: true, data: { settings } });
  } catch (err) {
    sendError(res, err, next);
  }
});

router.patch('/settings/:facilityId', async (req, res, next) => {
  try {
    const { facilityId } = req.params;
    if (!(await ensureFacilityAdmin(facilityId, req.user?.userId, res))) return;
    const { enabled, maxPerSlot, allowMultiple } = req.body || {};
    const settings = await updateWaitlistSettings(facilityId, req.user!.userId, {
      enabled,
      maxPerSlot,
      allowMultiple,
    });
    res.json({ success: true, data: { settings } });
  } catch (err) {
    sendError(res, err, next);
  }
});

router.get('/mine', async (req, res, next) => {
  try {
    const facilityId = typeof req.query.facilityId === 'string' && req.query.facilityId ? req.query.facilityId : undefined;
    const entries = await listMyWaitlists(req.user!.userId, facilityId);
    res.json({ success: true, data: { entries } });
  } catch (err) {
    sendError(res, err, next);
  }
});

router.get('/booking/:bookingId', async (req, res, next) => {
  try {
    const b = await query(`SELECT facility_id AS "facilityId" FROM bookings WHERE id::text = $1`, [req.params.bookingId]);
    const facilityId = b.rows[0]?.facilityId as string | undefined;
    if (!facilityId) return res.status(404).json({ success: false, error: 'Reservation not found' });
    const userId = req.user!.userId;
    if (!(await isMemberOrAdmin(facilityId, userId))) {
      return res.status(403).json({ success: false, error: 'Not a member of this club' });
    }
    const isAdmin = await isFacilityAdminUser(facilityId, userId);
    const view = await getBookingWaitlist(req.params.bookingId, userId, isAdmin);
    res.json({ success: true, data: view });
  } catch (err) {
    sendError(res, err, next);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const { facilityId, courtId, bookingDate, startTime, endTime, bookingType } = req.body || {};
    if (!facilityId || !courtId || !bookingDate || !startTime || !endTime) {
      return res.status(400).json({
        success: false,
        error: 'facilityId, courtId, bookingDate, startTime and endTime are required',
      });
    }
    const userId = req.user!.userId;
    if (!(await isMemberOrAdmin(String(facilityId), userId))) {
      return res.status(403).json({ success: false, error: 'Not a member of this club' });
    }
    const entry = await joinWaitlist({
      userId,
      facilityId: String(facilityId),
      courtId: String(courtId),
      bookingDate: String(bookingDate),
      startTime: String(startTime),
      endTime: String(endTime),
      bookingType: typeof bookingType === 'string' ? bookingType : null,
    });
    res.status(201).json({ success: true, data: { entry } });
  } catch (err) {
    sendError(res, err, next);
  }
});

router.delete('/admin/:entryId', async (req, res, next) => {
  try {
    const facilityId = await getEntryFacilityId(req.params.entryId);
    if (!facilityId) return res.status(404).json({ success: false, error: 'Waitlist entry not found' });
    if (!(await ensureFacilityAdmin(facilityId, req.user?.userId, res))) return;
    await adminRemoveEntry(req.user!.userId, req.params.entryId);
    res.json({ success: true });
  } catch (err) {
    sendError(res, err, next);
  }
});

router.get('/admin/activity/:facilityId', async (req, res, next) => {
  try {
    const { facilityId } = req.params;
    if (!(await ensureFacilityAdmin(facilityId, req.user?.userId, res))) return;
    const limit = Number(req.query.limit) || 100;
    const activity = await listWaitlistActivity(facilityId, limit);
    res.json({ success: true, data: { activity } });
  } catch (err) {
    sendError(res, err, next);
  }
});

router.delete('/:entryId', async (req, res, next) => {
  try {
    await leaveWaitlist(req.user!.userId, req.params.entryId);
    res.json({ success: true });
  } catch (err) {
    sendError(res, err, next);
  }
});

export default router;
