import express from 'express';
import crypto from 'crypto';
import {
  getDashboardStats,
  searchUsers,
  getUserFullProfile,
  setUserPassword,
  getFacilityDetail,
  getFacilityViolations,
  getFacilityBookings,
  updateBookingStatus,
  getFacilityMembers,
  updateMember,
  toggleMemberAdmin,
  getFacilityCourts,
  updateCourt,
  updateFacility,
  getFacilityDeletePreview,
  deleteFacility,
  getAllSubscriptions,
  updateSubscription,
  getSubscriptionPayments,
  getPromoCodes,
  createPromoCode,
  updatePromoCode,
  globalSearch,
  updateUserAccount,
} from '../../src/services/supportService';
import { getFacilityFeatureFlags, setFeatureFlag } from '../../src/services/featureFlagService';
import { requestPasswordReset } from '../../src/services/passwordResetService';
import { query } from '../../src/database/connection';
import {
  resolveAudience,
  sendBroadcastThrottled,
  listTeamConversations,
  getTeamConversationMessages,
  replyToTeamConversation,
  BroadcastFilters,
} from '../../src/services/developerMessagingService';
import { ModerationError, listContentReports, resolveContentReport } from '../../src/services/moderationService';
import {
  AppLaunchEmailBusyError,
  getAppLaunchEmailSummary,
  startAppLaunchEmail,
} from '../../src/services/appLaunchEmailService';
import { APP_LAUNCH_EMAIL_SUBJECT, buildAppLaunchEmailHtml } from '../../src/services/appLaunchEmailTemplate';
import { sendAppLaunchEmail, sendNewsletterEmail } from '../../src/services/emailService';
import {
  NewsletterError,
  countNewsletterAudience,
  createNewsletter,
  deleteNewsletter,
  getNewsletterSummary,
  listNewsletterAudiencePeople,
  listNewsletterClubs,
  listNewsletters,
  searchNewsletterPeople,
  startNewsletterSend,
  updateNewsletter,
  validateNewsletterInput,
} from '../../src/services/newsletterService';

const router = express.Router();

function secretsMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

// Support authentication middleware
const supportAuth = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const password = req.headers['x-developer-password'] as string;
  const envPassword = process.env.SUPPORT_PASSWORD || process.env.DEVELOPER_PASSWORD;

  if (!envPassword) {
    console.warn('SUPPORT_PASSWORD not set in environment');
    return res.status(503).json({
      success: false,
      error: 'Support console is not configured'
    });
  }

  if (!secretsMatch(password, envPassword)) {
    return res.status(401).json({
      success: false,
      error: 'Invalid password'
    });
  }

  next();
};

router.use(supportAuth);

// ── Verify Password ────────────────────────────────────────

router.post('/verify', (_req, res) => {
  res.json({ success: true, message: 'Password verified' });
});

// ── Dashboard ──────────────────────────────────────────────

router.get('/dashboard', async (_req, res) => {
  try {
    const stats = await getDashboardStats();
    res.json({ success: true, data: stats });
  } catch (error: any) {
    console.error('[Support] Dashboard error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Users ──────────────────────────────────────────────────

router.get('/users/search', async (req, res) => {
  try {
    const q = (req.query.q as string) || '';
    if (q.length < 2) {
      return res.json({ success: true, data: [] });
    }
    const userType = req.query.type as string | undefined;
    const users = await searchUsers(q, userType);
    res.json({ success: true, data: users });
  } catch (error: any) {
    console.error('[Support] User search error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/users/:userId', async (req, res) => {
  try {
    const profile = await getUserFullProfile(req.params.userId);
    if (!profile) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    res.json({ success: true, data: profile });
  } catch (error: any) {
    console.error('[Support] User profile error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/users/:userId/reset-password-email', async (req, res) => {
  try {
    // Look up user email
    const userResult = await query(
      'SELECT email FROM users WHERE id = $1',
      [req.params.userId]
    );
    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    await requestPasswordReset(userResult.rows[0].email);
    res.json({ success: true, message: 'Password reset email sent' });
  } catch (error: any) {
    console.error('[Support] Password reset email error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/users/:userId/set-temporary-password', async (req, res) => {
  try {
    const { password } = req.body;
    if (!password || password.length < 8) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 8 characters'
      });
    }

    const updated = await setUserPassword(req.params.userId, password);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    res.json({ success: true, message: 'Temporary password set successfully' });
  } catch (error: any) {
    console.error('[Support] Set password error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/users/:userId', async (req, res) => {
  try {
    const { email, fullName, phone, userType } = req.body;
    const updated = await updateUserAccount(req.params.userId, {
      email,
      fullName,
      phone,
      userType,
    });
    if (!updated) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error('[Support] User update error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Global Search ──────────────────────────────────────────

router.get('/search', async (req, res) => {
  try {
    const q = (req.query.q as string) || '';
    const results = await globalSearch(q);
    res.json({ success: true, data: results });
  } catch (error: any) {
    console.error('[Support] Search error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Subscriptions ──────────────────────────────────────────

router.get('/subscriptions', async (req, res) => {
  try {
    const { status, search } = req.query;
    const subscriptions = await getAllSubscriptions({
      status: status as string | undefined,
      search: search as string | undefined,
    });
    res.json({ success: true, data: subscriptions });
  } catch (error: any) {
    console.error('[Support] Subscriptions list error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/subscriptions/:facilityId', async (req, res) => {
  try {
    const updated = await updateSubscription(req.params.facilityId, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Subscription not found' });
    }
    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error('[Support] Subscription update error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/subscriptions/:facilityId/payments', async (req, res) => {
  try {
    const payments = await getSubscriptionPayments(req.params.facilityId);
    res.json({ success: true, data: payments });
  } catch (error: any) {
    console.error('[Support] Subscription payments error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Promo Codes ────────────────────────────────────────────

router.get('/promo-codes', async (_req, res) => {
  try {
    const codes = await getPromoCodes();
    res.json({ success: true, data: codes });
  } catch (error: any) {
    console.error('[Support] Promo codes error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/promo-codes', async (req, res) => {
  try {
    const { code, description, discountType, discountValue, trialMonths, maxUses, isInternal } = req.body;
    if (!code?.trim()) {
      return res.status(400).json({ success: false, error: 'Code is required' });
    }
    const created = await createPromoCode({
      code,
      description,
      discountType,
      discountValue,
      trialMonths,
      maxUses,
      isInternal,
    });
    res.json({ success: true, data: created });
  } catch (error: any) {
    console.error('[Support] Promo code create error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/promo-codes/:id', async (req, res) => {
  try {
    const updated = await updatePromoCode(req.params.id, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Promo code not found' });
    }
    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error('[Support] Promo code update error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Facilities ─────────────────────────────────────────────

router.get('/facilities', async (_req, res) => {
  try {
    const result = await query('SELECT * FROM facilities ORDER BY name');
    res.json({ success: true, data: result.rows });
  } catch (error: any) {
    console.error('[Support] Facilities list error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/facilities/:id', async (req, res) => {
  try {
    const facility = await getFacilityDetail(req.params.id);
    if (!facility) {
      return res.status(404).json({ success: false, error: 'Facility not found' });
    }
    res.json({ success: true, data: facility });
  } catch (error: any) {
    console.error('[Support] Facility detail error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/facilities/:id', async (req, res) => {
  try {
    const updated = await updateFacility(req.params.id, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Facility not found' });
    }
    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error('[Support] Facility update error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/facilities/:id/delete-preview', async (req, res) => {
  try {
    const preview = await getFacilityDeletePreview(req.params.id);
    if (!preview) {
      return res.status(404).json({ success: false, error: 'Facility not found' });
    }
    res.json({ success: true, data: preview });
  } catch (error: any) {
    console.error('[Support] Facility delete preview error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.delete('/facilities/:id', async (req, res) => {
  try {
    const deleted = await deleteFacility(req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Facility not found' });
    }
    res.json({ success: true, data: deleted, message: `Facility "${deleted.facilityName}" deleted` });
  } catch (error: any) {
    console.error('[Support] Facility delete error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Courts ─────────────────────────────────────────────────

router.get('/facilities/:id/courts', async (req, res) => {
  try {
    const courts = await getFacilityCourts(req.params.id);
    res.json({ success: true, data: courts });
  } catch (error: any) {
    console.error('[Support] Courts list error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/courts/:courtId', async (req, res) => {
  try {
    const updated = await updateCourt(req.params.courtId, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Court not found' });
    }
    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error('[Support] Court update error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Members ────────────────────────────────────────────────

router.get('/facilities/:id/members', async (req, res) => {
  try {
    const { search, status } = req.query;
    const members = await getFacilityMembers(
      req.params.id,
      search as string | undefined,
      status as string | undefined
    );
    res.json({ success: true, data: members });
  } catch (error: any) {
    console.error('[Support] Members list error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/members/:facilityId/:userId', async (req, res) => {
  try {
    const updated = await updateMember(req.params.facilityId, req.params.userId, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Member not found' });
    }
    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error('[Support] Member update error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/members/:facilityId/:userId/admin', async (req, res) => {
  try {
    const { isAdmin } = req.body;
    const updated = await toggleMemberAdmin(req.params.facilityId, req.params.userId, isAdmin);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Member not found' });
    }
    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error('[Support] Admin toggle error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Bookings ───────────────────────────────────────────────

router.get('/facilities/:id/bookings', async (req, res) => {
  try {
    const { status, startDate, endDate } = req.query;
    const bookings = await getFacilityBookings(
      req.params.id,
      status as string | undefined,
      startDate as string | undefined,
      endDate as string | undefined
    );
    res.json({ success: true, data: bookings });
  } catch (error: any) {
    console.error('[Support] Bookings list error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/bookings/:bookingId/status', async (req, res) => {
  try {
    const { status } = req.body;
    const updated = await updateBookingStatus(req.params.bookingId, status);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }
    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error('[Support] Booking status error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Feature Flags ──────────────────────────────────────────

router.get('/facilities/:id/features', async (req, res) => {
  try {
    const flags = await getFacilityFeatureFlags(req.params.id);
    res.json({ success: true, data: flags });
  } catch (error: any) {
    console.error('[Support] Feature flags get error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/facilities/:id/features/:key', async (req, res) => {
  try {
    const { is_enabled } = req.body;
    if (typeof is_enabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'is_enabled must be a boolean' });
    }
    await setFeatureFlag(req.params.id, req.params.key, is_enabled, 'support');
    res.json({ success: true });
  } catch (error: any) {
    console.error('[Support] Feature flag update error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Violations ─────────────────────────────────────────────

router.get('/facilities/:id/violations', async (req, res) => {
  try {
    const violations = await getFacilityViolations(req.params.id);
    res.json({ success: true, data: violations });
  } catch (error: any) {
    console.error('[Support] Violations error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── App launch email (one-time, every account) ─────────────

router.get('/app-launch-email', async (_req, res) => {
  try {
    const summary = await getAppLaunchEmailSummary();
    res.json({
      success: true,
      data: { ...summary, subject: APP_LAUNCH_EMAIL_SUBJECT, previewHtml: buildAppLaunchEmailHtml('Alex Morgan') },
    });
  } catch (error: any) {
    console.error('[Support] App launch email summary error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// A copy to one address, outside the tracking table (doesn't count as sent).
router.post('/app-launch-email/test', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Enter a valid email address' });
    }
    const result = await sendAppLaunchEmail(email, String(req.body?.name || '').trim() || null);
    if (!result.success) return res.status(502).json({ success: false, error: result.error || 'Send failed' });
    res.json({ success: true });
  } catch (error: any) {
    console.error('[Support] App launch test email error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/app-launch-email/send', async (req, res) => {
  try {
    const expectedCount = Number(req.body?.expectedCount);
    if (!Number.isInteger(expectedCount) || expectedCount <= 0) {
      return res.status(400).json({ success: false, error: 'expectedCount is required' });
    }
    const job = await startAppLaunchEmail(expectedCount);
    res.status(202).json({ success: true, data: { job } });
  } catch (error: any) {
    const status = error instanceof AppLaunchEmailBusyError ? 409 : 400;
    res.status(status).json({ success: false, error: error.message });
  }
});

// ── Newsletters (branded emails to club admins or every account) ──

function sendNewsletterError(res: express.Response, error: any, label: string) {
  if (error instanceof NewsletterError) {
    return res.status(error.status).json({ success: false, error: error.message });
  }
  console.error(`[Support] ${label} error:`, error);
  res.status(500).json({ success: false, error: error.message });
}

router.get('/newsletters', async (_req, res) => {
  try {
    res.json({ success: true, data: await listNewsletters() });
  } catch (error: any) {
    sendNewsletterError(res, error, 'List newsletters');
  }
});

router.post('/newsletters', async (req, res) => {
  try {
    res.status(201).json({ success: true, data: await createNewsletter(req.body) });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Create newsletter');
  }
});

// A copy of what's in the editor to one address; doesn't need saving and doesn't count as sent.
router.post('/newsletters/test', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Enter a valid email address' });
    }
    const content = validateNewsletterInput({ ...req.body, audience: 'all_admins', targetIds: [], excludedIds: [] });
    const result = await sendNewsletterEmail(email, content);
    if (!result.success) return res.status(502).json({ success: false, error: result.error || 'Send failed' });
    res.json({ success: true });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Newsletter test email');
  }
});

// Picker search: club admins or players the matching "all" audience would reach.
router.get('/newsletters/people', async (req, res) => {
  try {
    const role = req.query.role === 'admins' ? 'admins' : 'players';
    res.json({ success: true, data: await searchNewsletterPeople(role, String(req.query.q || '')) });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Newsletter people search');
  }
});

// Everyone an "all" audience reaches, for unchecking people to leave out.
router.get('/newsletters/audience-people', async (req, res) => {
  try {
    res.json({ success: true, data: await listNewsletterAudiencePeople(req.query.audience as any) });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Newsletter audience people');
  }
});

router.get('/newsletters/clubs', async (_req, res) => {
  try {
    res.json({ success: true, data: await listNewsletterClubs() });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Newsletter clubs');
  }
});

// How many addresses the editor's current audience would reach (saved or not).
router.post('/newsletters/count', async (req, res) => {
  try {
    res.json({ success: true, data: { count: await countNewsletterAudience(req.body) } });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Newsletter audience count');
  }
});

router.get('/newsletters/:id', async (req, res) => {
  try {
    res.json({ success: true, data: await getNewsletterSummary(req.params.id) });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Newsletter summary');
  }
});

router.put('/newsletters/:id', async (req, res) => {
  try {
    res.json({ success: true, data: await updateNewsletter(req.params.id, req.body) });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Update newsletter');
  }
});

router.delete('/newsletters/:id', async (req, res) => {
  try {
    await deleteNewsletter(req.params.id);
    res.json({ success: true });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Delete newsletter');
  }
});

router.post('/newsletters/:id/send', async (req, res) => {
  try {
    const expectedCount = Number(req.body?.expectedCount);
    if (!Number.isInteger(expectedCount) || expectedCount <= 0) {
      return res.status(400).json({ success: false, error: 'expectedCount is required' });
    }
    const job = await startNewsletterSend(req.params.id, expectedCount);
    res.status(202).json({ success: true, data: { job } });
  } catch (error: any) {
    sendNewsletterError(res, error, 'Start newsletter send');
  }
});

// ── Developer Messaging ────────────────────────────────────

router.post('/messages/preview', async (req, res) => {
  try {
    const filters = req.body as BroadcastFilters;
    const recipients = await resolveAudience(filters);
    res.json({
      success: true,
      data: { count: recipients.length, sample: recipients.slice(0, 25) },
    });
  } catch (error: any) {
    console.error('[Support] Message preview error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/messages/send', async (req, res) => {
  try {
    const { messageText, ...filters } = req.body as BroadcastFilters & { messageText: string };
    if (!messageText || !messageText.trim()) {
      return res.status(400).json({ success: false, error: 'Message text is required' });
    }

    const recipients = await resolveAudience(filters);
    if (recipients.length === 0) {
      return res.status(400).json({ success: false, error: 'No recipients match the selected filters' });
    }

    res.json({ success: true, data: { queued: recipients.length } });

    sendBroadcastThrottled(recipients, messageText).catch((err) => {
      console.error('[Support] Broadcast send error:', err);
    });
  } catch (error: any) {
    console.error('[Support] Message send error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/messages/conversations', async (_req, res) => {
  try {
    const conversations = await listTeamConversations();
    res.json({ success: true, data: conversations });
  } catch (error: any) {
    console.error('[Support] List conversations error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/messages/conversations/:conversationId', async (req, res) => {
  try {
    const messages = await getTeamConversationMessages(req.params.conversationId);
    res.json({ success: true, data: messages });
  } catch (error: any) {
    console.error('[Support] Get conversation error:', error);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/messages/conversations/:conversationId/reply', async (req, res) => {
  try {
    const { messageText } = req.body;
    if (!messageText || !messageText.trim()) {
      return res.status(400).json({ success: false, error: 'Message text is required' });
    }
    await replyToTeamConversation(req.params.conversationId, messageText.trim());
    res.json({ success: true });
  } catch (error: any) {
    console.error('[Support] Reply error:', error);
    res.status(400).json({ success: false, error: error.message });
  }
});

// ── Content reports (App Store Guideline 1.2) ──────────────
// The CourtTime team's queue: every report, including private messages that
// club admins never see.

router.get('/content-reports', async (req, res) => {
  try {
    const reports = await listContentReports({ status: req.query.status === 'closed' ? 'closed' : 'open' });
    res.json({ success: true, data: reports });
  } catch (error: any) {
    console.error('[Support] List content reports error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/content-reports/:reportId/resolve', async (req, res) => {
  try {
    await resolveContentReport({
      reportId: req.params.reportId,
      action: req.body?.action,
      resolvedBy: null,
    });
    res.json({ success: true });
  } catch (error: any) {
    if (error instanceof ModerationError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    console.error('[Support] Resolve content report error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
