/**
 * "Share" on a reservation: the message web and the app hand to the device's
 * share options (text, email, WhatsApp, AirDrop…), and when to offer it.
 *
 * The message can be forwarded to anyone, so it only carries where and when.
 * Never add the gate code, the member's notes or other players to it.
 */
import { formatBookingDateYmd } from './bookingCalendar';

export interface ShareableReservation {
  courtName?: string;
  facilityName?: string;
  bookingDate: Date | string;
  startTime: string;
  endTime: string;
}

export interface ReservationShareContent {
  /** Email subject / share sheet title. */
  title: string;
  text: string;
}

function parseTime(time: string): { hours: number; minutes: number } {
  const [hours, minutes] = time.split(':').map(Number);
  return { hours, minutes: minutes || 0 };
}

function formatTime(time: string): string {
  const { hours, minutes } = parseTime(time);
  const period = hours % 24 >= 12 ? 'PM' : 'AM';
  return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${period}`;
}

/** Local midnight of the booking's calendar day (never shifted by the time zone). */
function bookingDay(bookingDate: Date | string): Date {
  const [y, m, d] = formatBookingDateYmd(bookingDate).split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function buildReservationShare(reservation: ShareableReservation): ReservationShareContent {
  const day = bookingDay(reservation.bookingDate);
  const start = formatTime(reservation.startTime);
  const shortDate = day.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const longDate = day.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  const club = reservation.facilityName?.trim();

  return {
    title: `Court reservation: ${shortDate} at ${start}`,
    text: [
      club ? `Court reservation at ${club}` : 'Court reservation',
      '',
      `Court: ${reservation.courtName?.trim() || 'Court'}`,
      `Date: ${longDate}`,
      `Time: ${start} – ${formatTime(reservation.endTime)}`,
    ].join('\n'),
  };
}

/** Only the member who booked it, and only while it is confirmed and not over yet. */
export function canShareReservation(
  reservation: ShareableReservation & { userId: string; status: string },
  currentUserId: string | undefined,
  now: Date = new Date()
): boolean {
  if (!currentUserId || reservation.userId !== currentUserId) return false;
  if (reservation.status !== 'confirmed') return false;

  const start = parseTime(reservation.startTime);
  const end = parseTime(reservation.endTime);
  const startMinutes = start.hours * 60 + start.minutes;
  let endMinutes = end.hours * 60 + end.minutes;
  // Ends at midnight or later ("00:00"): that is the next day.
  if (endMinutes <= startMinutes) endMinutes += 24 * 60;

  const endsAt = bookingDay(reservation.bookingDate);
  endsAt.setHours(0, endMinutes, 0, 0);
  return endsAt > now;
}

/** Opens the default email app with the message filled in and no recipient. */
export function buildShareMailtoUrl({ title, text }: ReservationShareContent): string {
  const body = text.replace(/\n/g, '\r\n');
  return `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}

/** Opens the phone's messages app. iOS wants `&body`, Android `?body`; `?&body` works on both. */
export function buildShareSmsUrl({ text }: ReservationShareContent): string {
  return `sms:?&body=${encodeURIComponent(text)}`;
}
