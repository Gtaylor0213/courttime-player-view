import { getPool, query as dbQuery } from '../database/connection';
import { Notification } from '../contexts/NotificationContext';

export interface DBNotification {
  id: string;
  user_id: string;
  title: string;
  message: string;
  type: string;
  is_read: boolean;
  action_url?: string;
  created_at: Date;
  priority?: 'low' | 'medium' | 'high';
  related_booking_id?: string;
}

export interface BookingPushContext {
  bookingId: string;
  facilityId: string;
  bookingDate: string;
  courtId?: string;
}

export interface MessagePushContext {
  conversationId: string;
  facilityId: string;
  messageId?: string;
  senderId?: string;
  /** Group conversations deep-link by conversationId — there's no single "other" party. */
  isGroup?: boolean;
}

function buildBookingPushData(
  pushContext?: BookingPushContext,
  options?: { includeCourtId?: boolean }
): Record<string, string> | undefined {
  if (!pushContext) return undefined;

  return {
    bookingId: pushContext.bookingId,
    facilityId: pushContext.facilityId,
    bookingDate: pushContext.bookingDate,
    ...(options?.includeCourtId && pushContext.courtId ? { courtId: pushContext.courtId } : {}),
  };
}

function buildBookingActionUrl(pushContext?: BookingPushContext): string {
  if (!pushContext?.facilityId) {
    return '/my-reservations';
  }

  const params = new URLSearchParams({ facilityId: pushContext.facilityId });
  return `/my-reservations?${params.toString()}`;
}

function buildMessageActionUrl(pushContext?: MessagePushContext): string {
  const params = new URLSearchParams();
  if (pushContext?.facilityId) {
    params.set('facilityId', pushContext.facilityId);
  }
  if (pushContext?.isGroup) {
    if (pushContext?.conversationId) {
      params.set('conversationId', pushContext.conversationId);
    }
  } else if (pushContext?.senderId) {
    params.set('recipientId', pushContext.senderId);
  }

  const qs = params.toString();
  return qs ? `/messages?${qs}` : '/messages';
}

function buildMessagePushData(pushContext?: MessagePushContext): Record<string, string> | undefined {
  if (!pushContext) return undefined;

  return {
    conversationId: pushContext.conversationId,
    facilityId: pushContext.facilityId,
    ...(pushContext.messageId ? { messageId: pushContext.messageId } : {}),
    ...(pushContext.senderId ? { senderId: pushContext.senderId } : {}),
  };
}

function getMessagePreview(messageText: string): string {
  const normalized = messageText.trim().replace(/\s+/g, ' ');
  if (normalized.length <= 140) return normalized;
  return `${normalized.slice(0, 137)}...`;
}

/** Default in-app destination when a notification row has no stored action_url. */
function defaultActionUrlForType(dbType: string): string | undefined {
  switch (dbType) {
    case 'booking_confirmed':
    case 'booking_cancelled':
    case 'booking_reminder':
    case 'court_change':
    case 'booking_open_spot_claimed':
    case 'waitlist_promoted':
    case 'waitlist_skipped':
      return '/my-reservations';
    case 'padel_session_full':
    case 'padel_round_ready':
      return '/padel';
    case 'message':
      return '/messages';
    case 'payment':
      return '/payments';
    case 'announcement':
    case 'drill_signup_confirmed':
    case 'drill_waitlist':
    case 'drill_waitlist_promoted':
      return '/bulletin-board';
    case 'weather':
      return '/calendar';
    case 'strike_issued':
    case 'strike_revoked':
    case 'account_lockout':
      return '/profile';
    case 'membership_request':
      return '/admin/members?status=pending';
    default:
      return undefined;
  }
}

export const notificationService = {
  // Get all notifications for a user
  async getNotifications(userId: string): Promise<Notification[]> {
    const query = `
      SELECT
        id,
        user_id,
        title,
        message,
        type,
        is_read,
        action_url,
        created_at
      FROM notifications
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 50
    `;

    try {
      const pool = getPool();
      const result = await pool.query(query, [userId]);

      return result.rows.map((row: any) => ({
        id: row.id,
        type: this.mapDatabaseTypeToNotificationType(row.type),
        title: row.title,
        message: row.message,
        timestamp: new Date(row.created_at),
        read: row.is_read,
        actionUrl: row.action_url || defaultActionUrlForType(row.type),
        priority: this.inferPriority(row.type)
      }));
    } catch (error) {
      console.error('Error fetching notifications:', error);
      throw error;
    }
  },

  // Get unread count
  async getUnreadCount(userId: string): Promise<number> {
    const query = `
      SELECT COUNT(*) as count
      FROM notifications
      WHERE user_id = $1 AND is_read = false
    `;

    try {
      const pool = getPool();
      const result = await pool.query(query, [userId]);
      return parseInt(result.rows[0].count);
    } catch (error) {
      console.error('Error fetching unread count:', error);
      throw error;
    }
  },

  // Mark notification as read
  async markAsRead(notificationId: string): Promise<void> {
    const query = `
      UPDATE notifications
      SET is_read = true
      WHERE id = $1
    `;

    try {
      const pool = getPool();
      await pool.query(query, [notificationId]);
    } catch (error) {
      console.error('Error marking notification as read:', error);
      throw error;
    }
  },

  // Mark all notifications as read for a user
  async markAllAsRead(userId: string): Promise<void> {
    const query = `
      UPDATE notifications
      SET is_read = true
      WHERE user_id = $1 AND is_read = false
    `;

    try {
      const pool = getPool();
      await pool.query(query, [userId]);
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      throw error;
    }
  },

  // Create a new notification
  async createNotification(
    userId: string,
    title: string,
    message: string,
    type: string,
    options?: {
      actionUrl?: string;
      priority?: 'low' | 'medium' | 'high';
      /** Merged into Expo push `data` (string values only). */
      pushData?: Record<string, string>;
    }
  ): Promise<string> {
    const query = `
      INSERT INTO notifications (user_id, title, message, type, action_url)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, created_at
    `;

    try {
      const pool = getPool();
      const result = await pool.query(query, [
        userId,
        title,
        message,
        type,
        options?.actionUrl || null
      ]);

      const notificationId = result.rows[0].id as string;
      const notificationCreatedAt = new Date(result.rows[0].created_at).toISOString();

      // Fire-and-forget: send push notification to user's registered devices
      sendPushNotifications(userId, title, message, type, {
        notificationId,
        notificationCreatedAt,
        pushData: options?.pushData,
      }).catch(() => {});

      return notificationId;
    } catch (error) {
      console.error('Error creating notification:', error);
      throw error;
    }
  },

  // Delete a notification
  async deleteNotification(notificationId: string): Promise<void> {
    const query = `
      DELETE FROM notifications
      WHERE id = $1
    `;

    try {
      const pool = getPool();
      await pool.query(query, [notificationId]);
    } catch (error) {
      console.error('Error deleting notification:', error);
      throw error;
    }
  },

  // Strike & lockout notification helpers
  async notifyStrikeIssued(
    userId: string,
    facilityName: string,
    strikeType: string,
    reason: string
  ): Promise<string> {
    const typeLabel = strikeType === 'no_show' ? 'No Show'
      : strikeType === 'late_cancel' ? 'Late Cancellation'
      : 'Manual Strike';
    const title = `Strike Issued - ${facilityName}`;
    const message = `You received a ${typeLabel} strike at ${facilityName}: ${reason}`;

    return this.createNotification(
      userId,
      title,
      message,
      'strike_issued',
      { actionUrl: '/profile', priority: 'high' }
    );
  },

  async notifyStrikeRevoked(
    userId: string,
    facilityName: string,
    revokeReason?: string
  ): Promise<string> {
    const title = `Strike Removed - ${facilityName}`;
    const message = revokeReason
      ? `A strike on your account at ${facilityName} has been removed: ${revokeReason}`
      : `A strike on your account at ${facilityName} has been removed.`;

    return this.createNotification(
      userId,
      title,
      message,
      'strike_revoked',
      { actionUrl: '/profile', priority: 'medium' }
    );
  },

  async notifyAccountLockedOut(
    userId: string,
    facilityName: string,
    lockoutEndsAt?: string | null
  ): Promise<string> {
    const title = `Account Locked Out - ${facilityName}`;
    const endsNote = lockoutEndsAt
      ? ` until ${new Date(lockoutEndsAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`
      : '';
    const message = `Your booking privileges at ${facilityName} have been suspended${endsNote}. Contact the facility administrator for more information.`;

    return this.createNotification(
      userId,
      title,
      message,
      'account_lockout',
      { actionUrl: '/profile', priority: 'high' }
    );
  },

  // Helper: Map database type to frontend type
  mapDatabaseTypeToNotificationType(dbType: string): Notification['type'] {
    const typeMap: Record<string, Notification['type']> = {
      'booking_confirmed': 'reservation_confirmed',
      'booking_cancelled': 'reservation_cancelled',
      'booking_reminder': 'reservation_reminder',
      'waitlist_promoted': 'reservation_confirmed',
      'court_change': 'court_change',
      'message': 'facility_announcement',
      'payment': 'payment_received',
      'announcement': 'facility_announcement',
      'weather': 'weather_alert',
      'strike_issued': 'facility_announcement',
      'strike_revoked': 'facility_announcement',
      'account_lockout': 'facility_announcement'
    };

    return typeMap[dbType] || 'facility_announcement';
  },

  // Helper: Infer priority from type
  inferPriority(type: string): 'low' | 'medium' | 'high' {
    if (type.includes('confirmed') || type.includes('reminder')) {
      return 'high';
    }
    if (type.includes('cancelled') || type.includes('change')) {
      return 'medium';
    }
    return 'low';
  },

  // Helper: Format date
  formatDate(date: Date): string {
    const now = new Date();
    const bookingDate = new Date(date);
    const diffDays = Math.floor((bookingDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Tomorrow';
    if (diffDays === -1) return 'Yesterday';

    return bookingDate.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric'
    });
  },

  // Helper: Format time range
  formatTimeRange(startTime: Date, endTime: Date): string {
    const start = new Date(startTime);
    const end = new Date(endTime);

    const formatTime = (date: Date) => {
      return date.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
      });
    };

    return `${formatTime(start)} - ${formatTime(end)}`;
  },

  // Notification creation helpers for common scenarios
  async notifyBookingConfirmed(
    userId: string,
    facilityName: string,
    courtName: string,
    startTime: Date,
    endTime: Date,
    pushContext?: BookingPushContext,
    gateCode?: string | null
  ): Promise<string> {
    const title = 'Court Reservation Confirmed';
    const message = `Your ${courtName} booking at ${facilityName} has been confirmed for ${this.formatDate(startTime)} at ${this.formatTimeRange(startTime, endTime)}.${gateCode ? ` Gate code: ${gateCode}` : ''}`;

    return this.createNotification(
      userId,
      title,
      message,
      'booking_confirmed',
      {
        actionUrl: buildBookingActionUrl(pushContext),
        priority: 'high',
        pushData: buildBookingPushData(pushContext, { includeCourtId: true }),
      }
    );
  },

  /** Glen Abbey Pickleball Gate Code flag: the club's gate code for a new booking. */
  async notifyGateCode(
    userId: string,
    facilityName: string,
    courtName: string,
    startTime: Date,
    gateCode: string,
    pushContext?: BookingPushContext
  ): Promise<string> {
    const title = `Gate Code: ${gateCode}`;
    const message = `Use gate code ${gateCode} for your ${courtName} booking at ${facilityName} on ${this.formatDate(startTime)}.`;

    return this.createNotification(
      userId,
      title,
      message,
      'booking_confirmed',
      {
        actionUrl: buildBookingActionUrl(pushContext),
        priority: 'high',
        pushData: buildBookingPushData(pushContext, { includeCourtId: true }),
      }
    );
  },

  /** Court Waitlist: the court opened up and was booked for the member. */
  async notifyWaitlistPromoted(
    userId: string,
    title: string,
    message: string,
    pushContext: BookingPushContext
  ): Promise<string> {
    return this.createNotification(userId, title, message, 'waitlist_promoted', {
      actionUrl: buildBookingActionUrl(pushContext),
      priority: 'high',
      pushData: buildBookingPushData(pushContext, { includeCourtId: true }),
    });
  },

  /** Court Waitlist: the court opened up but the member could not be booked (or the entry ended). */
  async notifyWaitlistUpdate(
    userId: string,
    title: string,
    message: string,
    facilityId: string
  ): Promise<string> {
    return this.createNotification(userId, title, message, 'waitlist_skipped', {
      actionUrl: buildBookingActionUrl({ bookingId: '', facilityId, bookingDate: '' }),
      priority: 'medium',
      pushData: { facilityId },
    });
  },

  async notifyBookingCancelled(
    userId: string,
    facilityName: string,
    courtName: string,
    startTime: Date,
    reason?: string,
    pushContext?: BookingPushContext
  ): Promise<string> {
    const title = 'Reservation Cancelled';
    const message = `Your ${courtName} booking at ${facilityName} for ${this.formatDate(startTime)} has been cancelled${reason ? `: ${reason}` : '.'}.`;

    return this.createNotification(
      userId,
      title,
      message,
      'booking_cancelled',
      {
        actionUrl: buildBookingActionUrl(pushContext),
        priority: 'medium',
        pushData: buildBookingPushData(pushContext),
      }
    );
  },

  async notifyBookingReminder(
    userId: string,
    facilityName: string,
    /** A court name, or a phrase such as "3 courts" when several start together. */
    courtName: string,
    /** Start time as the member reads it at the club, e.g. "6:00 PM". */
    startTimeLabel: string,
    pushContext?: BookingPushContext
  ): Promise<string> {
    const title = 'Court time starting soon';
    const message = `Your booking for ${courtName} at ${facilityName} starts at ${startTimeLabel}.`;

    return this.createNotification(
      userId,
      title,
      message,
      'booking_reminder',
      {
        actionUrl: buildBookingActionUrl(pushContext),
        priority: 'high',
        pushData: buildBookingPushData(pushContext, { includeCourtId: true }),
      }
    );
  },

  async notifyCourtChange(
    userId: string,
    facilityName: string,
    oldCourtName: string,
    newCourtName: string,
    startTime: Date,
    pushContext?: BookingPushContext
  ): Promise<string> {
    const title = 'Court Assignment Changed';
    const message = `Your reservation at ${facilityName} for ${this.formatDate(startTime)} has been moved from ${oldCourtName} to ${newCourtName}.`;

    return this.createNotification(
      userId,
      title,
      message,
      'court_change',
      {
        actionUrl: buildBookingActionUrl(pushContext),
        priority: 'medium',
        pushData: buildBookingPushData(pushContext, { includeCourtId: true }),
      }
    );
  },

  async notifyMessageReceived(
    userId: string,
    senderName: string,
    messageText: string,
    pushContext: MessagePushContext
  ): Promise<string> {
    const title = `New message from ${senderName}`;
    const message = getMessagePreview(messageText);

    return this.createNotification(
      userId,
      title,
      message,
      'message',
      {
        actionUrl: buildMessageActionUrl(pushContext),
        priority: 'medium',
        pushData: buildMessagePushData(pushContext),
      }
    );
  },

  async notifyPaymentReceived(
    userId: string,
    amount: number,
    facilityName: string
  ): Promise<string> {
    const title = 'Payment Processed';
    const message = `Payment of $${amount.toFixed(2)} has been processed for your court reservation at ${facilityName}.`;

    return this.createNotification(
      userId,
      title,
      message,
      'payment',
      { actionUrl: '/payments', priority: 'low' }
    );
  },

  async notifyFacilityAnnouncement(
    userIds: string[],
    title: string,
    message: string
  ): Promise<string[]> {
    const notifications = await Promise.all(
      userIds.map(userId =>
        this.createNotification(
          userId,
          title,
          message,
          'announcement',
          { actionUrl: '/bulletin-board', priority: 'low' }
        )
      )
    );
    return notifications;
  },

  async notifyWeatherAlert(
    userIds: string[],
    title: string,
    message: string
  ): Promise<string[]> {
    const notifications = await Promise.all(
      userIds.map(userId =>
        this.createNotification(
          userId,
          title,
          message,
          'weather',
          { actionUrl: '/calendar', priority: 'medium' }
        )
      )
    );
    return notifications;
  }
};

/**
 * Send push notifications to all registered devices for a user via Expo Push API.
 * Fire-and-forget — failures are logged but don't block notification creation.
 */
function sanitizePushData(extra?: Record<string, string>): Record<string, string> {
  if (!extra) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (v != null && v !== '') out[k] = String(v);
  }
  return out;
}

async function sendPushNotifications(
  userId: string,
  title: string,
  body: string,
  type: string,
  options?: {
    notificationId: string;
    notificationCreatedAt: string;
    pushData?: Record<string, string>;
  }
): Promise<void> {
  try {
    // Honor user notification preferences before pushing
    const { getNotificationPreferences, preferenceKeyForType } = await import('./userPreferencesService');
    const { MANDATORY_PUSH_NOTIFICATION_TYPES } = await import('./userPreferencesService');
    const prefs = await getNotificationPreferences(userId);
    const isMandatory = MANDATORY_PUSH_NOTIFICATION_TYPES.has(type);
    if (!isMandatory && !prefs.pushEnabled) return;
    const prefKey = preferenceKeyForType(type);
    if (!isMandatory && prefKey && !prefs[prefKey]) return;

    const result = await dbQuery(
      `SELECT push_token FROM user_push_tokens WHERE user_id = $1`,
      [userId]
    );

    if (result.rows.length === 0) return;

    const dataPayload: Record<string, string> = {
      type,
      notificationId: options?.notificationId ?? '',
      notificationCreatedAt: options?.notificationCreatedAt ?? '',
      ...sanitizePushData(options?.pushData),
    };

    const messages = result.rows
      .filter((row: any) => row.push_token.startsWith('ExponentPushToken['))
      .map((row: any) => ({
        to: row.push_token,
        sound: 'default' as const,
        title,
        body,
        data: dataPayload,
      }));

    if (messages.length === 0) return;

    // Expo Push API accepts batches of up to 100
    const chunks: typeof messages[] = [];
    for (let i = 0; i < messages.length; i += 100) {
      chunks.push(messages.slice(i, i + 100));
    }

    for (const chunk of chunks) {
      await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(chunk),
      });
    }
  } catch (error) {
    console.error('Push notification error:', error);
  }
}
