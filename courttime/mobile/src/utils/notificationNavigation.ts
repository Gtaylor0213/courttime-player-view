import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Href } from 'expo-router';
import type { NotificationResponse } from 'expo-notifications';

const LAST_HANDLED_NOTIFICATION_RESPONSE_KEY = 'courttime:lastHandledNotificationResponse';
const RECENTLY_HANDLED_RESPONSE_WINDOW_MS = 2 * 60 * 1000;
const MAX_STARTUP_NOTIFICATION_AGE_MS = 48 * 60 * 60 * 1000;

const BOOKING_PUSH_TYPES = new Set([
  'booking_confirmed',
  'booking_cancelled',
  'booking_reminder',
  'court_change',
  'reservation_confirmed',
  'reservation_cancelled',
  'reservation_reminder',
  // Split-payment and open-spot events refer to a booking on the calendar.
  'split_payment_requested',
  'split_payment_cancelled',
  'booking_open_spot_claimed',
  // Court waitlist: booked for the member, or passed over.
  'waitlist_promoted',
  'waitlist_skipped',
]);

const PROFILE_PUSH_TYPES = new Set([
  'strike_issued',
  'strike_revoked',
  'account_lockout',
  'account_locked_out',
]);

const COMMUNITY_PUSH_TYPES = new Set([
  'announcement',
  'drill_signup_confirmed',
  'drill_waitlist',
  'drill_waitlist_promoted',
  'weather',
]);

type NotificationData = Record<string, unknown> | undefined;
type StoredHandledNotificationResponse = {
  key: string;
  handledAt: number;
};

export type NotificationRouter = {
  push: (href: Href) => void;
};

function asNonEmptyString(value: unknown): string | undefined {
  if (value == null) return undefined;
  const next = String(value).trim();
  return next.length > 0 ? next : undefined;
}

/**
 * In-app notification rows carry a web-style actionUrl (e.g. "/admin/members?facilityId=x&status=pending")
 * and a coarse display type, so derive the push-style data (type + facilityId etc.) from the URL.
 */
export function getNotificationRowHref(row: { type?: string | null; actionUrl?: string | null }): Href {
  const data: Record<string, unknown> = { type: row.type ?? undefined };
  const actionUrl = asNonEmptyString(row.actionUrl);
  if (actionUrl) {
    const [path, query = ''] = actionUrl.split('?');
    const search = new URLSearchParams(query.split('#')[0]);
    for (const key of ['facilityId', 'bookingDate', 'bookingId', 'conversationId']) {
      const value = asNonEmptyString(search.get(key));
      if (value) data[key] = value;
    }
    if (path.startsWith('/admin/members')) data.type = 'membership_request';
  }
  return getNotificationHref(data);
}

export function getNotificationHref(raw: NotificationData): Href {
  if (!raw || typeof raw !== 'object') {
    return '/(tabs)/community';
  }

  const type = asNonEmptyString(raw.type) ?? '';
  const facilityId = asNonEmptyString(raw.facilityId);
  const bookingDate = asNonEmptyString(raw.bookingDate);
  const bookingId = asNonEmptyString(raw.bookingId);
  const conversationId = asNonEmptyString(raw.conversationId);

  if (BOOKING_PUSH_TYPES.has(type)) {
    return {
      pathname: '/(tabs)/book',
      params: {
        ...(facilityId ? { facilityId } : {}),
        ...(bookingDate ? { bookingDate } : {}),
        ...(bookingId ? { bookingId } : {}),
      },
    };
  }

  if (type === 'message') {
    if (facilityId || conversationId) {
      return {
        pathname: '/(tabs)/messages',
        params: {
          ...(facilityId ? { facilityId } : {}),
          ...(conversationId ? { conversationId } : {}),
        },
      };
    }

    return '/(tabs)/messages';
  }

  if (PROFILE_PUSH_TYPES.has(type)) {
    return '/(tabs)/profile';
  }

  if (type === 'membership_request') {
    return {
      pathname: '/(tabs)/admin',
      params: {
        ...(facilityId ? { facilityId } : {}),
        status: 'pending',
      },
    };
  }

  if (type === 'payment') {
    return '/payments';
  }

  if (type === 'content_report') {
    return '/admin/content-reports';
  }

  if (type === 'padel_session_full' || type.startsWith('padel_')) {
    return '/padel';
  }

  if (COMMUNITY_PUSH_TYPES.has(type)) {
    return '/(tabs)/community';
  }

  return '/(tabs)/community';
}

export function navigateFromNotificationData(router: NotificationRouter, raw: NotificationData) {
  router.push(getNotificationHref(raw));
}

export function getNotificationData(response: NotificationResponse | null | undefined): NotificationData {
  const data = response?.notification?.request?.content?.data;
  return data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function getNotificationTimestamp(response: NotificationResponse | null | undefined): number | null {
  const data = getNotificationData(response);
  const fromPayload = parseTimestamp(data?.notificationCreatedAt);
  if (fromPayload != null) return fromPayload;
  return parseTimestamp(response?.notification?.date);
}

async function readStoredHandledNotificationResponse(): Promise<StoredHandledNotificationResponse | null> {
  const raw = await AsyncStorage.getItem(LAST_HANDLED_NOTIFICATION_RESPONSE_KEY);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<StoredHandledNotificationResponse>;
    if (typeof parsed.key !== 'string' || typeof parsed.handledAt !== 'number') {
      await AsyncStorage.removeItem(LAST_HANDLED_NOTIFICATION_RESPONSE_KEY);
      return null;
    }
    return parsed as StoredHandledNotificationResponse;
  } catch {
    await AsyncStorage.removeItem(LAST_HANDLED_NOTIFICATION_RESPONSE_KEY);
    return null;
  }
}

export function getNotificationResponseKey(response: NotificationResponse | null | undefined): string | null {
  const data = getNotificationData(response);
  const notificationId = asNonEmptyString(data?.notificationId);
  if (notificationId) {
    return notificationId;
  }

  const requestIdentifier = response?.notification?.request?.identifier;
  if (typeof requestIdentifier !== 'string' || requestIdentifier.length === 0) {
    return null;
  }

  const actionIdentifier =
    typeof response?.actionIdentifier === 'string' && response.actionIdentifier.length > 0
      ? response.actionIdentifier
      : 'default';

  return `${actionIdentifier}:${requestIdentifier}`;
}

export async function wasNotificationResponseHandledRecently(
  response: NotificationResponse | null | undefined
): Promise<boolean> {
  const key = getNotificationResponseKey(response);
  if (!key) return false;

  const stored = await readStoredHandledNotificationResponse();
  if (!stored) return false;

  const stillFresh = Date.now() - stored.handledAt < RECENTLY_HANDLED_RESPONSE_WINDOW_MS;
  if (!stillFresh) {
    await AsyncStorage.removeItem(LAST_HANDLED_NOTIFICATION_RESPONSE_KEY);
    return false;
  }

  return stored.key === key;
}

export function isStartupNotificationResponseFresh(
  response: NotificationResponse | null | undefined,
  now = Date.now()
): boolean {
  const timestamp = getNotificationTimestamp(response);
  if (timestamp == null) return true;
  return now - timestamp <= MAX_STARTUP_NOTIFICATION_AGE_MS;
}

export async function markNotificationResponseHandled(
  response: NotificationResponse | null | undefined
): Promise<void> {
  const key = getNotificationResponseKey(response);
  if (!key) return;
  await AsyncStorage.setItem(
    LAST_HANDLED_NOTIFICATION_RESPONSE_KEY,
    JSON.stringify({ key, handledAt: Date.now() } satisfies StoredHandledNotificationResponse)
  );
}
