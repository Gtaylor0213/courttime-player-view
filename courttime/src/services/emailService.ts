/**
 * Centralized Email Service
 * Sends transactional emails via Resend API
 * Supports per-facility custom templates with fallback to defaults
 */

import { query } from '../database/connection';
import { buildBulletinPostAppUrl } from '../../shared/utils/bulletinPostDisplay';
import {
  EMAIL_TEMPLATE_TYPES,
  renderTemplate,
  wrapInEmailLayout,
  insertGateCodeLine,
} from './emailTemplateDefaults';
import { getActiveGateCode } from './gateCodeService';
import { buildBookingCalendarButtons } from './bookingCalendarLinkService';
import { APP_LAUNCH_EMAIL_SUBJECT, buildAppLaunchEmailHtml } from './appLaunchEmailTemplate';
import { buildNewsletterEmailHtml, type NewsletterContent } from '../../shared/utils/newsletterEmail';

const RESEND_API_URL = 'https://api.resend.com/emails';

export interface EmailSendResult {
  success: boolean;
  status: number | null;
  error?: string;
  response?: unknown;
}

/** Which preference column gates this send (each can be toggled independently). */
export type TransactionalEmailCategory = 'general' | 'booking' | 'membership_request' | 'strike';

async function shouldSendTransactionalEmail(
  userId: string | undefined,
  category: TransactionalEmailCategory
): Promise<boolean> {
  if (!userId) return true;
  const prefs = await import('./userPreferencesService');
  switch (category) {
    case 'strike':
      return true;
    case 'booking':
      return prefs.isEmailBookingConfirmationsEnabled(userId);
    case 'membership_request':
      return prefs.isEmailMembershipRequestAlertsEnabled(userId);
    default:
      return prefs.isEmailNotificationsEnabled(userId);
  }
}

/**
 * Send an email via Resend
 */
async function sendEmail(
  to: string,
  subject: string,
  html: string,
  userId?: string,
  category: TransactionalEmailCategory = 'general',
  from?: string
): Promise<EmailSendResult> {
  if (!(await shouldSendTransactionalEmail(userId, category))) {
    return { success: true, status: null };
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('RESEND_API_KEY is not set - skipping email');
    return {
      success: false,
      status: null,
      error: 'RESEND_API_KEY is not set',
    };
  }

  const fromEmail = from || process.env.RESEND_FROM_EMAIL || 'CourtTime <onboarding@resend.dev>';

  try {
    const response = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [to],
        subject,
        html,
      }),
    });

    const rawBody = await response.text();
    let parsedBody: any = null;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedBody = rawBody;
    }

    // Always log the complete response payload to aid debugging.
    console.log('Resend API response:', {
      to,
      subject,
      status: response.status,
      ok: response.ok,
      body: parsedBody,
    });

    if (!response.ok) {
      const resendError =
        parsedBody?.message ||
        parsedBody?.error?.message ||
        parsedBody?.error ||
        `Resend request failed with status ${response.status}`;

      return {
        success: false,
        status: response.status,
        error: resendError,
        response: parsedBody,
      };
    }

    return {
      success: true,
      status: response.status,
      response: parsedBody,
    };
  } catch (error) {
    console.error('Failed to send email:', error);
    return {
      success: false,
      status: null,
      error: error instanceof Error ? error.message : 'Unknown email send error',
    };
  }
}

/**
 * Load a custom template from the database for a facility
 * Returns null if no custom template exists
 */
export async function getTemplateForFacility(
  facilityId: string,
  templateType: string
): Promise<{ subject: string; bodyHtml: string; isEnabled: boolean } | null> {
  try {
    const result = await query(
      `SELECT subject, body_html as "bodyHtml", is_enabled as "isEnabled"
       FROM email_templates
       WHERE facility_id = $1 AND template_type = $2`,
      [facilityId, templateType]
    );
    return result.rows[0] || null;
  } catch (error) {
    console.error('Error loading email template:', error);
    return null;
  }
}

/**
 * Send a templated email — loads custom template if available, otherwise uses default
 */
async function sendTemplatedEmail(
  to: string,
  facilityId: string,
  facilityName: string,
  templateType: string,
  variables: Record<string, string>,
  userId?: string,
  category: TransactionalEmailCategory = 'general',
  transformBodyTemplate?: (bodyTemplate: string) => string
): Promise<boolean> {
  if (!(await shouldSendTransactionalEmail(userId, category))) {
    return true;
  }

  const defaults = EMAIL_TEMPLATE_TYPES[templateType];
  if (!defaults) {
    console.error(`Unknown template type: ${templateType}`);
    return false;
  }

  // Try to load custom template
  const custom = await getTemplateForFacility(facilityId, templateType);

  const subjectTemplate = custom?.subject || defaults.defaultSubject;
  const baseBodyTemplate = custom?.bodyHtml || defaults.defaultBody;
  const bodyTemplate = transformBodyTemplate ? transformBodyTemplate(baseBodyTemplate) : baseBodyTemplate;

  const renderedSubject = renderTemplate(subjectTemplate, variables);
  const renderedBody = renderTemplate(bodyTemplate, variables);
  const fullHtml = wrapInEmailLayout(renderedBody, facilityName);

  const result = await sendEmail(to, renderedSubject, fullHtml, userId, category);
  return result.success;
}

// =====================================================
// BOOKING EMAILS
// =====================================================

/**
 * Send booking confirmation email
 */
export async function sendBookingConfirmationEmail(
  email: string,
  fullName: string,
  facilityId: string,
  facilityName: string,
  courtName: string,
  bookingDate: string,
  startTime: string,
  endTime: string,
  bookingType: string,
  userId?: string,
  bookingId?: string
): Promise<boolean> {
  // Glen Abbey Pickleball Gate Code flag: adds a "Gate Code:" line under Court
  // and add-to-calendar buttons (the event notes carry the code).
  const gateCode = await getActiveGateCode(facilityId);
  const calendarButtons = gateCode && bookingId ? await buildBookingCalendarButtons(bookingId) : '';
  return sendTemplatedEmail(
    email,
    facilityId,
    facilityName,
    'booking_confirmation',
    {
      playerName: fullName,
      facilityName,
      courtName,
      date: bookingDate,
      startTime,
      endTime,
      bookingType,
    },
    userId,
    'booking',
    gateCode ? (tpl) => `${insertGateCodeLine(tpl, gateCode)}${calendarButtons ? `\n${calendarButtons}` : ''}` : undefined
  );
}

/**
 * Reminder email for a club using the gate code flag, so the code is at hand
 * shortly before play. Other clubs get the push / in-app reminder only.
 */
export async function sendBookingReminderEmail(
  email: string,
  fullName: string,
  facilityId: string,
  facilityName: string,
  courtName: string,
  bookingDate: string,
  startTime: string,
  endTime: string,
  gateCode: string,
  userId?: string
): Promise<boolean> {
  return sendTemplatedEmail(
    email,
    facilityId,
    facilityName,
    'booking_reminder',
    { playerName: fullName, facilityName, courtName, date: bookingDate, startTime, endTime, hoursUntil: '1' },
    userId,
    'booking',
    // The default wording reads "in 1 hours"; the exact start time is clearer.
    (tpl) => insertGateCodeLine(tpl.replace('in {{hoursUntil}} hours', 'at {{startTime}}'), gateCode)
  );
}

/**
 * Send booking cancellation email
 */
export async function sendBookingCancellationEmail(
  email: string,
  fullName: string,
  facilityId: string,
  facilityName: string,
  courtName: string,
  bookingDate: string,
  startTime: string,
  reason: string,
  userId?: string
): Promise<boolean> {
  return sendTemplatedEmail(
    email,
    facilityId,
    facilityName,
    'booking_cancellation',
    {
      playerName: fullName,
      facilityName,
      courtName,
      date: bookingDate,
      startTime,
      reason,
    },
    userId,
    'booking'
  );
}

/**
 * Court Waitlist: the court opened up and was booked for the member.
 * Uses the booking email preference, like a booking confirmation.
 */
export async function sendWaitlistPromotedEmail(params: {
  email: string;
  fullName: string;
  facilityId: string;
  facilityName: string;
  courtName: string;
  date: string;
  startTime: string;
  endTime: string;
  amountLine: string;
  userId?: string;
  bookingId?: string;
}): Promise<boolean> {
  const gateCode = await getActiveGateCode(params.facilityId);
  const calendarButtons = gateCode && params.bookingId ? await buildBookingCalendarButtons(params.bookingId) : '';
  return sendTemplatedEmail(
    params.email,
    params.facilityId,
    params.facilityName,
    'waitlist_promoted',
    {
      playerName: params.fullName,
      facilityName: params.facilityName,
      courtName: params.courtName,
      date: params.date,
      startTime: params.startTime,
      endTime: params.endTime,
      amountLine: params.amountLine,
    },
    params.userId,
    'booking',
    gateCode ? (tpl) => `${insertGateCodeLine(tpl, gateCode)}${calendarButtons ? `\n${calendarButtons}` : ''}` : undefined
  );
}

/** Court Waitlist: the court opened up but could not be booked for the member. */
export async function sendWaitlistSkippedEmail(params: {
  email: string;
  fullName: string;
  facilityId: string;
  facilityName: string;
  courtName: string;
  date: string;
  startTime: string;
  endTime: string;
  reason: string;
  userId?: string;
}): Promise<boolean> {
  return sendTemplatedEmail(
    params.email,
    params.facilityId,
    params.facilityName,
    'waitlist_skipped',
    {
      playerName: params.fullName,
      facilityName: params.facilityName,
      courtName: params.courtName,
      date: params.date,
      startTime: params.startTime,
      endTime: params.endTime,
      reason: params.reason,
    },
    params.userId,
    'booking'
  );
}

// =====================================================
// STRIKE EMAILS
// =====================================================

function formatStrikeType(strikeType: string): string {
  switch (strikeType) {
    case 'no_show': return 'No Show';
    case 'late_cancel': return 'Late Cancellation';
    case 'manual': return 'Manual Strike';
    case 'violation': return 'Violation';
    default: return strikeType;
  }
}

/**
 * Send email when a strike is issued
 */
export async function sendStrikeIssuedEmail(
  email: string,
  fullName: string,
  strikeType: string,
  reason: string,
  facilityId: string,
  facilityName: string,
  expiresAt?: string | null,
  userId?: string
): Promise<boolean> {
  const typeLabel = formatStrikeType(strikeType);
  const expiryDate = expiresAt
    ? `This strike expires on ${new Date(expiresAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}.`
    : '';

  return sendTemplatedEmail(
    email,
    facilityId,
    facilityName,
    'strike_issued',
    {
      playerName: fullName,
      facilityName,
      strikeType: typeLabel,
      strikeReason: reason,
      expiryDate,
    },
    userId,
    'strike'
  );
}

/**
 * Send email when a strike is revoked
 */
export async function sendStrikeRevokedEmail(
  email: string,
  fullName: string,
  facilityId: string,
  facilityName: string,
  revokeReason?: string,
  userId?: string
): Promise<boolean> {
  return sendTemplatedEmail(
    email,
    facilityId,
    facilityName,
    'strike_revoked',
    {
      playerName: fullName,
      facilityName,
      revokeReason: revokeReason ? `Reason: ${revokeReason}` : '',
    },
    userId,
    'strike'
  );
}

/**
 * Send email when account is locked out due to strikes
 */
export async function sendLockoutEmail(
  email: string,
  fullName: string,
  facilityId: string,
  facilityName: string,
  lockoutEndsAt?: string | null,
  userId?: string
): Promise<boolean> {
  const lockoutEndDate = lockoutEndsAt
    ? `Your booking privileges will be restored on ${new Date(lockoutEndsAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}.`
    : 'Please contact your facility administrator for more information.';

  return sendTemplatedEmail(
    email,
    facilityId,
    facilityName,
    'account_lockout',
    {
      playerName: fullName,
      facilityName,
      lockoutEndDate,
    },
    userId,
    'strike'
  );
}

// =====================================================
// ANNOUNCEMENT EMAIL (not templated - admin composes directly)
// =====================================================

/**
 * Send announcement/blast email from admin to facility members
 */
export async function sendAnnouncementEmail(
  email: string,
  fullName: string,
  subject: string,
  messageBody: string,
  facilityName: string,
  userId?: string
): Promise<EmailSendResult> {
  const htmlMessage = messageBody.replace(/\n/g, '<br>');
  const bodyContent = `
    <p style="color: #374151; margin-top: 0;">Hi ${fullName},</p>
    <div style="color: #374151; line-height: 1.6;">${htmlMessage}</div>
  `;
  const fullHtml = wrapInEmailLayout(bodyContent, facilityName);

  return sendEmail(email, `${subject} - ${facilityName}`, fullHtml, userId, 'general');
}

/**
 * The one-time app launch announcement. Follows the member's general email
 * switch: when it's off this resolves with success and a null status (skipped).
 * Without a userId (a test send to an address) nothing is checked.
 */
export async function sendAppLaunchEmail(
  email: string,
  fullName: string | null,
  userId?: string
): Promise<EmailSendResult> {
  return sendEmail(email, APP_LAUNCH_EMAIL_SUBJECT, buildAppLaunchEmailHtml(fullName), userId, 'general');
}

/** A support-console newsletter; skipped (status null) when the member has email notifications off. */
export async function sendNewsletterEmail(
  email: string,
  content: NewsletterContent,
  userId?: string
): Promise<EmailSendResult> {
  // Newsletters can go out from their own subdomain (NEWSLETTER_FROM_EMAIL, e.g.
  // news.courttimeapp.com), which has Resend open/click tracking on, so
  // transactional email on the main domain stays untracked.
  return sendEmail(
    email,
    content.subject.trim(),
    buildNewsletterEmailHtml(content),
    userId,
    'general',
    process.env.NEWSLETTER_FROM_EMAIL || undefined
  );
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Email active facility admins when a player requests membership (separate pref from booking email).
 */
export async function sendMembershipRequestAdminEmail(
  adminEmail: string,
  adminUserId: string,
  requesterName: string,
  requesterEmail: string,
  facilityName: string,
  facilityId: string,
  membershipType: string
): Promise<EmailSendResult> {
  const appUrl = (process.env.APP_URL || 'http://localhost:5173').replace(/\/$/, '');
  const manageUrl = `${appUrl}/admin/members?facilityId=${encodeURIComponent(facilityId)}&status=pending`;
  const safeName = escapeHtml(requesterName || 'A player');
  const safeEmail = escapeHtml(requesterEmail || '');
  const safeFacility = escapeHtml(facilityName || 'your facility');
  const safeType = escapeHtml(membershipType || 'Full');

  const bodyContent = `
    <p style="color: #374151; margin-top: 0;"><strong>${safeName}</strong>${safeEmail ? ` (${safeEmail})` : ''} has requested to join <strong>${safeFacility}</strong>.</p>
    <p style="color: #374151;">Membership type: <strong>${safeType}</strong></p>
    <p style="color: #374151;">Review pending members in the admin console to approve or decline.</p>
    <p style="margin: 24px 0 0;">
      <a href="${manageUrl}" style="display: inline-block; background-color: #16a34a; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 8px; font-weight: 600;">Open members</a>
    </p>
    <p style="color: #6b7280; font-size: 13px; margin-top: 24px;">If the button does not work, copy this link: ${escapeHtml(manageUrl)}</p>
  `;
  const fullHtml = wrapInEmailLayout(bodyContent, facilityName);
  return sendEmail(adminEmail, `New membership request — ${facilityName}`, fullHtml, adminUserId, 'membership_request');
}

/** Where member reports of offensive content are sent for review. */
const MODERATION_EMAIL = process.env.MODERATION_EMAIL || 'reidbissell@courttimeapp.com';

/**
 * Tell the CourtTime team a member reported content, so it can be reviewed
 * and acted on promptly (App Store Guideline 1.2).
 */
export async function sendContentReportEmail(report: {
  reportId: string;
  contentType: string;
  reason: string;
  details?: string | null;
  contentSnapshot?: string | null;
  reporterName: string;
  reporterEmail: string;
  reportedUserName?: string | null;
  reportedUserId?: string | null;
  facilityName?: string | null;
}): Promise<EmailSendResult> {
  const row = (label: string, value?: string | null) =>
    value ? `<p style="color: #374151; margin: 4px 0;"><strong>${label}:</strong> ${escapeHtml(value)}</p>` : '';
  const bodyContent = `
    <p style="color: #374151; margin-top: 0;">A member reported content on CourtTime. Review it and respond within 24 hours.</p>
    ${row('Type', report.contentType.replace(/_/g, ' '))}
    ${row('Reason', report.reason)}
    ${row('Reported member', report.reportedUserName ? `${report.reportedUserName} (${report.reportedUserId ?? 'unknown id'})` : report.reportedUserId)}
    ${row('Reported by', `${report.reporterName} (${report.reporterEmail})`)}
    ${row('Facility', report.facilityName)}
    ${row('Reporter notes', report.details)}
    ${report.contentSnapshot ? `<p style="color: #374151; margin: 12px 0 4px;"><strong>Reported content:</strong></p><blockquote style="margin: 0; padding: 12px; background: #f3f4f6; border-radius: 8px; color: #111827; white-space: pre-wrap;">${escapeHtml(report.contentSnapshot)}</blockquote>` : ''}
    <p style="color: #6b7280; font-size: 13px; margin-top: 24px;">Report ID: ${escapeHtml(report.reportId)}</p>
  `;
  const fullHtml = wrapInEmailLayout(bodyContent, 'CourtTime');
  return sendEmail(MODERATION_EMAIL, `Content report: ${report.reason} (${report.contentType.replace(/_/g, ' ')})`, fullHtml);
}

/**
 * Email a bulletin board post to someone (member/admin share).
 */
export async function sendBulletinPostShareEmail(
  recipientEmail: string,
  facilityName: string,
  subject: string,
  plainTextBody: string,
  shareUrl: string,
  postTitle: string,
  postTypeLabel: string,
  eventLabel: string,
  locationLabel: string,
  description: string,
  senderName?: string,
  personalMessage?: string,
  recipientUserId?: string
): Promise<EmailSendResult> {
  const safeFacility = escapeHtml(facilityName || 'your club');
  const safeTitle = escapeHtml(postTitle);
  const safeType = escapeHtml(postTypeLabel);
  const safeEvent = escapeHtml(eventLabel);
  const safeLocation = escapeHtml(locationLabel);
  const safeDescription = escapeHtml(description).replace(/\n/g, '<br>');
  const safeSender = senderName ? escapeHtml(senderName) : '';
  const safePersonal = personalMessage ? escapeHtml(personalMessage).replace(/\n/g, '<br>') : '';
  const safeUrl = escapeHtml(shareUrl);
  // The share URL carries the post id; offer the same post as an app deep link.
  let appLinkHtml = '';
  try {
    const postId = new URL(shareUrl).searchParams.get('postId');
    if (postId) {
      const safeAppUrl = escapeHtml(buildBulletinPostAppUrl(postId));
      appLinkHtml = `<p style="color: #6b7280; font-size: 13px; margin-top: 8px;">Have the CourtTime app? <a href="${safeAppUrl}" style="color: #16a34a;">Open this post in the app</a>.</p>`;
    }
  } catch {
    /* not a URL we can parse; skip the app link */
  }

  const intro = safeSender
    ? `<p style="color: #374151; margin-top: 0;"><strong>${safeSender}</strong> shared a bulletin board post with you from <strong>${safeFacility}</strong>.</p>`
    : `<p style="color: #374151; margin-top: 0;">Someone shared a bulletin board post with you from <strong>${safeFacility}</strong>.</p>`;

  const bodyContent = `
    ${intro}
    ${safePersonal ? `<p style="color: #374151; font-style: italic;">${safePersonal}</p>` : ''}
    <div style="background-color: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px; margin: 20px 0;">
      <h3 style="margin: 0 0 12px; color: #111827; font-size: 18px;">${safeTitle}</h3>
      <p style="margin: 4px 0; color: #374151;"><strong>Type:</strong> ${safeType}</p>
      ${safeEvent ? `<p style="margin: 4px 0; color: #374151;"><strong>When:</strong> ${safeEvent}</p>` : ''}
      ${safeLocation ? `<p style="margin: 4px 0; color: #374151;"><strong>Where:</strong> ${safeLocation}</p>` : ''}
      ${safeDescription ? `<p style="margin: 12px 0 0; color: #374151; line-height: 1.6;">${safeDescription}</p>` : ''}
    </div>
    <p style="margin: 24px 0 0;">
      <a href="${safeUrl}" style="display: inline-block; background-color: #16a34a; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 8px; font-weight: 600;">View bulletin post</a>
    </p>
    <p style="color: #6b7280; font-size: 13px; margin-top: 24px;">If the button does not work, copy this link: ${safeUrl}</p>
    ${appLinkHtml}
  `;
  const html = wrapInEmailLayout(bodyContent, facilityName);
  return sendEmail(recipientEmail, subject, html, recipientUserId, 'general');
}

/**
 * Send bulletin event cancellation email when minimum participants are not met
 */
export async function sendBulletinMinParticipantsNotMetEmail(
  email: string,
  fullName: string,
  facilityName: string,
  eventTitle: string,
  eventType: string,
  eventDateTimeLabel: string,
  minParticipants: number,
  registeredParticipants: number,
  userId?: string
): Promise<EmailSendResult> {
  const bodyContent = `
    <p style="color: #374151; margin-top: 0;">Hi ${fullName},</p>
    <p style="color: #374151;">${eventType} <strong>${eventTitle}</strong> will not be taking place because the minimum participant count was not met.</p>
    <div style="background-color: #fffbeb; border: 1px solid #fcd34d; border-radius: 8px; padding: 16px; margin: 20px 0;">
      <p style="margin: 4px 0; color: #374151;"><strong>Scheduled Time:</strong> ${eventDateTimeLabel}</p>
      <p style="margin: 4px 0; color: #374151;"><strong>Minimum Participants:</strong> ${minParticipants}</p>
      <p style="margin: 4px 0; color: #374151;"><strong>Registered Participants:</strong> ${registeredParticipants}</p>
    </div>
    <p style="color: #6b7280; font-size: 14px;">If you paid to sign up for this event, your card will be refunded.</p>
    <p style="color: #6b7280; font-size: 14px;">Please check the bulletin board for future postings.</p>
  `;
  const html = wrapInEmailLayout(bodyContent, facilityName);
  return sendEmail(email, `${eventType} Cancelled - ${eventTitle}`, html, userId, 'booking');
}
