import { describe, expect, it } from 'vitest';
import {
  WAITLIST_DEFAULTS,
  hasWaitlistSlotStarted,
  isWaitlistLateCancelExempt,
  joinWaitlistButtonLabel,
  minutesUntilSlotStart,
  normalizeWaitlistSettings,
  timeWindowsOverlap,
  validateWaitlistSettingsInput,
  waitlistPositionLabel,
  waitlistPromotedMessage,
} from '../courtWaitlist';

describe('court waitlist settings', () => {
  it('defaults to off, 3 per slot, multiple waitlists allowed', () => {
    expect(normalizeWaitlistSettings(null)).toEqual(WAITLIST_DEFAULTS);
    expect(WAITLIST_DEFAULTS).toEqual({ enabled: false, maxPerSlot: 3, allowMultiple: true });
  });

  it('reads numeric strings from Postgres NUMERIC columns and clamps', () => {
    expect(normalizeWaitlistSettings({ enabled: true, maxPerSlot: '5', allowMultiple: false })).toEqual({
      enabled: true,
      maxPerSlot: 5,
      allowMultiple: false,
    });
    expect(normalizeWaitlistSettings({ maxPerSlot: 0 })).toMatchObject({ maxPerSlot: 1 });
    expect(normalizeWaitlistSettings({ maxPerSlot: 99 })).toMatchObject({ maxPerSlot: 20 });
  });

  it('validates the admin form', () => {
    expect(validateWaitlistSettingsInput({ maxPerSlot: 3 })).toBeNull();
    expect(validateWaitlistSettingsInput({ maxPerSlot: 0 })).toMatch(/1 to 20/);
    expect(validateWaitlistSettingsInput({ maxPerSlot: 2.5 })).toMatch(/whole number/);
  });
});

describe('start time', () => {
  const now = new Date(2026, 11, 20, 8, 0); // club-local 8:00 AM on Dec 20

  it('counts minutes to the start in club-local time', () => {
    expect(minutesUntilSlotStart(now, '2026-12-20', '10:00:00')).toBe(120);
  });

  it('stays open right up until the reservation starts', () => {
    expect(hasWaitlistSlotStarted(now, '2026-12-20', '08:01')).toBe(false);
    expect(hasWaitlistSlotStarted(new Date(2026, 11, 20, 7, 59, 59), '2026-12-20', '08:00')).toBe(false);
  });

  it('closes at the start time', () => {
    expect(hasWaitlistSlotStarted(now, '2026-12-20', '08:00')).toBe(true);
    expect(hasWaitlistSlotStarted(now, '2026-12-20', '07:59')).toBe(true);
  });
});

describe('time windows', () => {
  it('touching windows do not overlap', () => {
    expect(timeWindowsOverlap('10:00', '11:00', '11:00', '12:00')).toBe(false);
    expect(timeWindowsOverlap('10:00', '11:30', '11:00', '12:00')).toBe(true);
    expect(timeWindowsOverlap('09:00', '13:00', '10:00', '11:00')).toBe(true);
  });
});

describe('late-cancel grace for waitlist bookings', () => {
  const slotStart = new Date('2026-12-20T15:00:00Z');

  it('is exempt within 60 minutes of being auto-booked', () => {
    expect(
      isWaitlistLateCancelExempt({
        promotedAt: '2026-12-18T12:00:00Z',
        cancelledAt: new Date('2026-12-18T12:45:00Z'),
        slotStart,
        lateCancelWindowMinutes: 120,
      })
    ).toBe(true);
  });

  it('is exempt when booked already inside the late-cancel window', () => {
    expect(
      isWaitlistLateCancelExempt({
        promotedAt: '2026-12-20T14:00:00Z',
        cancelledAt: new Date('2026-12-20T14:50:00Z'),
        slotStart,
        lateCancelWindowMinutes: 120,
      })
    ).toBe(true);
  });

  it('is not exempt when booked well ahead and cancelled late', () => {
    expect(
      isWaitlistLateCancelExempt({
        promotedAt: '2026-12-18T12:00:00Z',
        cancelledAt: new Date('2026-12-20T14:30:00Z'),
        slotStart,
        lateCancelWindowMinutes: 120,
      })
    ).toBe(false);
  });

  it('is never exempt for an ordinary booking', () => {
    expect(
      isWaitlistLateCancelExempt({ promotedAt: null, cancelledAt: new Date(), slotStart, lateCancelWindowMinutes: 120 })
    ).toBe(false);
  });
});

describe('labels', () => {
  it('shows the waiting count on the join button', () => {
    expect(joinWaitlistButtonLabel(0)).toBe('Join Waitlist');
    expect(joinWaitlistButtonLabel(2)).toBe('Join Waitlist · 2 waiting');
  });

  it('shows the position', () => {
    expect(waitlistPositionLabel(1)).toBe("You're next in line");
    expect(waitlistPositionLabel(2)).toBe("You're 2nd in line");
    expect(waitlistPositionLabel(3)).toBe("You're 3rd in line");
    expect(waitlistPositionLabel(11)).toBe("You're 11th in line");
  });

  it('uses the requested wording for the promotion notice', () => {
    const { message } = waitlistPromotedMessage('Court 3', '2026-12-20', '10:00:00', '11:00:00');
    expect(message).toBe("Good news — you're off the waitlist. Court 3 is booked for you on Sun, Dec 20, 10:00 AM – 11:00 AM.");
  });
});
