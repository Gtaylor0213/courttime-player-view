/**
 * Court Waitlist: rules shared by the server, the website and the app.
 *
 * Times are club-local wall-clock values, the same as bookings
 * (booking_date YYYY-MM-DD + start_time HH:MM[:SS]). "now" is passed in as a
 * Date whose local fields hold the club's wall-clock time (what
 * getFacilityLocalNow returns on the server).
 */

export type WaitlistEntryStatus =
  | 'waiting'
  | 'promoting'
  | 'promoted'
  | 'skipped'
  | 'left'
  | 'expired';

export const WAITLIST_LIVE_STATUSES: readonly WaitlistEntryStatus[] = ['waiting', 'promoting'];

export interface WaitlistSettings {
  enabled: boolean;
  /** Most people allowed in line for one slot. */
  maxPerSlot: number;
  /** Whether a member may wait for more than one slot at a time. */
  allowMultiple: boolean;
}

export const WAITLIST_DEFAULTS: WaitlistSettings = {
  enabled: false,
  maxPerSlot: 3,
  allowMultiple: true,
};

export const WAITLIST_MAX_PER_SLOT_LIMIT = 20;

/**
 * A reservation the waitlist booked can be cancelled without an automatic
 * late-cancel strike for this long after it was booked.
 */
export const WAITLIST_STRIKE_GRACE_MINUTES = 60;

function toNumber(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value.trim()) : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Clamp settings from the DB or an admin form to safe values. */
export function normalizeWaitlistSettings(raw: Partial<Record<keyof WaitlistSettings, unknown>> | null | undefined): WaitlistSettings {
  const r = raw ?? {};
  const max = toNumber(r.maxPerSlot);
  return {
    enabled: r.enabled === true,
    maxPerSlot:
      max == null ? WAITLIST_DEFAULTS.maxPerSlot : Math.min(WAITLIST_MAX_PER_SLOT_LIMIT, Math.max(1, Math.floor(max))),
    allowMultiple: typeof r.allowMultiple === 'boolean' ? r.allowMultiple : WAITLIST_DEFAULTS.allowMultiple,
  };
}

/** Validates an admin's settings form; returns an error message or null. */
export function validateWaitlistSettingsInput(input: {
  maxPerSlot?: unknown;
}): string | null {
  if (input.maxPerSlot !== undefined) {
    const n = toNumber(input.maxPerSlot);
    if (n == null || !Number.isInteger(n) || n < 1 || n > WAITLIST_MAX_PER_SLOT_LIMIT) {
      return `Waitlist size must be a whole number from 1 to ${WAITLIST_MAX_PER_SLOT_LIMIT}.`;
    }
  }
  return null;
}

function parseYmd(ymd: string): [number, number, number] {
  const [y, m, d] = ymd.slice(0, 10).split('-').map(Number);
  return [y, m, d];
}

function parseHm(time: string): [number, number] {
  const [h, m] = time.split(':').map(Number);
  return [h || 0, m || 0];
}

/** The slot's start as a club-local wall-clock Date (comparable with getFacilityLocalNow). */
export function slotStartLocal(bookingDate: string, startTime: string): Date {
  const [y, m, d] = parseYmd(bookingDate);
  const [h, mi] = parseHm(startTime);
  return new Date(y, m - 1, d, h, mi, 0, 0);
}

export function minutesUntilSlotStart(nowLocal: Date, bookingDate: string, startTime: string): number {
  return Math.floor((slotStartLocal(bookingDate, startTime).getTime() - nowLocal.getTime()) / 60000);
}

/**
 * True once the slot has started. Members can join, and the waitlist keeps
 * auto-booking, right up to the start time; after that the line is over.
 */
export function hasWaitlistSlotStarted(nowLocal: Date, bookingDate: string, startTime: string): boolean {
  return slotStartLocal(bookingDate, startTime).getTime() <= nowLocal.getTime();
}

function toMinutes(time: string): number {
  const [h, m] = parseHm(time);
  return h * 60 + m;
}

/** Half-open overlap: 10:00–11:00 and 11:00–12:00 do not overlap. */
export function timeWindowsOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return toMinutes(aStart) < toMinutes(bEnd) && toMinutes(bStart) < toMinutes(aEnd);
}

/**
 * Late-cancel grace for a reservation the waitlist booked: no automatic
 * late-cancel strike if the member cancels within WAITLIST_STRIKE_GRACE_MINUTES
 * of being booked, or if they were booked already inside the late-cancel
 * window (they never had a fair chance to cancel early).
 */
export function isWaitlistLateCancelExempt(params: {
  promotedAt: Date | string | null | undefined;
  cancelledAt: Date;
  slotStart: Date;
  lateCancelWindowMinutes: number;
}): boolean {
  if (!params.promotedAt) return false;
  const promotedAt = new Date(params.promotedAt);
  if (Number.isNaN(promotedAt.getTime())) return false;
  const sinceBooked = (params.cancelledAt.getTime() - promotedAt.getTime()) / 60000;
  if (sinceBooked <= WAITLIST_STRIKE_GRACE_MINUTES) return true;
  const bookedBeforeStart = (params.slotStart.getTime() - promotedAt.getTime()) / 60000;
  return bookedBeforeStart <= params.lateCancelWindowMinutes;
}

export function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

/** "You're 2nd in line" */
export function waitlistPositionLabel(position: number): string {
  return position <= 1 ? "You're next in line" : `You're ${ordinal(position)} in line`;
}

/** Button label for a taken slot, e.g. "Join Waitlist · 2 waiting". */
export function joinWaitlistButtonLabel(waitingCount: number): string {
  return waitingCount > 0 ? `Join Waitlist · ${waitingCount} waiting` : 'Join Waitlist';
}

export function formatWaitlistTime(time: string): string {
  const [h, m] = parseHm(time);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

export function formatWaitlistDate(bookingDate: string): string {
  const [y, m, d] = parseYmd(bookingDate);
  return new Date(y, m - 1, d, 12).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

/** "Sat, Dec 13, 10:00 AM – 11:00 AM" */
export function formatWaitlistSlot(bookingDate: string, startTime: string, endTime: string): string {
  return `${formatWaitlistDate(bookingDate)}, ${formatWaitlistTime(startTime)} – ${formatWaitlistTime(endTime)}`;
}

export function waitlistPromotedMessage(courtName: string, bookingDate: string, startTime: string, endTime: string): {
  title: string;
  message: string;
} {
  return {
    title: "You're off the waitlist",
    message: `Good news — you're off the waitlist. ${courtName} is booked for you on ${formatWaitlistSlot(bookingDate, startTime, endTime)}.`,
  };
}

export function waitlistSkippedMessage(
  courtName: string,
  bookingDate: string,
  startTime: string,
  endTime: string,
  reason: string
): { title: string; message: string } {
  return {
    title: 'Waitlist spot passed over',
    message: `${courtName} opened up for ${formatWaitlistSlot(bookingDate, startTime, endTime)}, but we couldn't book it for you: ${reason} You've been taken off this waitlist.`,
  };
}

/** Status line for "My Reservations → Waitlists". */
export function waitlistStatusLabel(status: WaitlistEntryStatus, position: number | null): string {
  switch (status) {
    case 'waiting':
      return position ? waitlistPositionLabel(position) : 'Waiting';
    case 'promoting':
      return 'Booking it for you…';
    case 'promoted':
      return 'Booked for you';
    case 'skipped':
      return 'Passed over';
    case 'left':
      return 'Left';
    case 'expired':
      return 'Expired';
    default:
      return status;
  }
}
