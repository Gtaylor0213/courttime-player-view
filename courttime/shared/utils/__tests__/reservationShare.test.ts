import { describe, expect, it } from 'vitest';
import {
  buildReservationShare,
  buildShareMailtoUrl,
  buildShareSmsUrl,
  canShareReservation,
} from '../reservationShare';

const booking = {
  userId: 'u1',
  status: 'confirmed',
  courtName: 'Court 1',
  facilityName: 'Demo Club',
  bookingDate: '2026-10-02',
  startTime: '18:00:00',
  endTime: '19:30:00',
};

describe('buildReservationShare', () => {
  it('says where and when', () => {
    expect(buildReservationShare(booking)).toEqual({
      title: 'Court reservation: Fri, Oct 2 at 6:00 PM',
      text: [
        'Court reservation at Demo Club',
        '',
        'Court: Court 1',
        'Date: Friday, October 2, 2026',
        'Time: 6:00 PM – 7:30 PM',
      ].join('\n'),
    });
  });

  it('never includes the gate code, notes or people', () => {
    const full = {
      ...booking,
      gateCode: '4821#',
      notes: 'Private note',
      userName: 'Pat Player',
      userEmail: 'pat@example.com',
    };
    expect(buildReservationShare(full)).toEqual(buildReservationShare(booking));
  });

  it('keeps the calendar day of a timestamp and copes with missing names', () => {
    const { text } = buildReservationShare({
      bookingDate: '2026-10-02T00:00:00.000Z',
      startTime: '12:00',
      endTime: '24:00',
    });
    expect(text).toContain('Court reservation\n');
    expect(text).toContain('Date: Friday, October 2, 2026');
    expect(text).toContain('Time: 12:00 PM – 12:00 AM');
  });
});

describe('canShareReservation', () => {
  const before = new Date(2026, 9, 2, 19, 0);

  it('is for the member who booked it', () => {
    expect(canShareReservation(booking, 'u1', before)).toBe(true);
    expect(canShareReservation(booking, 'u2', before)).toBe(false);
    expect(canShareReservation(booking, undefined, before)).toBe(false);
  });

  it('needs a confirmed booking that is not over', () => {
    expect(canShareReservation({ ...booking, status: 'pending' }, 'u1', before)).toBe(false);
    expect(canShareReservation({ ...booking, status: 'cancelled' }, 'u1', before)).toBe(false);
    expect(canShareReservation(booking, 'u1', new Date(2026, 9, 2, 19, 30))).toBe(false);
  });

  it('treats a midnight end as the end of that day', () => {
    const late = new Date(2026, 9, 2, 23, 30);
    expect(canShareReservation({ ...booking, endTime: '00:00:00' }, 'u1', late)).toBe(true);
    expect(canShareReservation({ ...booking, endTime: '24:00:00' }, 'u1', late)).toBe(true);
  });
});

describe('share links', () => {
  it('keep every character of the message, line breaks included', () => {
    const content = buildReservationShare({ ...booking, facilityName: 'Smith & Sons #1 Club?' });

    const mail = new URL(buildShareMailtoUrl(content));
    expect(mail.searchParams.get('subject')).toBe(content.title);
    expect(mail.searchParams.get('body')).toBe(content.text.replace(/\n/g, '\r\n'));

    const sms = buildShareSmsUrl(content);
    expect(sms.startsWith('sms:?&body=')).toBe(true);
    expect(decodeURIComponent(sms.slice('sms:?&body='.length))).toBe(content.text);
  });
});
