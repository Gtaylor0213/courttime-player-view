/**
 * Court Waitlist in the app — the reservation sheet box (join / leave / admin
 * list) and the My Reservations "Waitlists" section, against the same
 * /api/waitlist routes web uses.
 */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockAuth = { user: { id: 'u2', adminFacilities: [] as string[] }, facilityId: 'f1' };
jest.mock('../src/contexts/AuthContext', () => ({ useAuth: jest.fn(() => mockAuth) }));
const mockFlags = { enabled: new Set<string>() };
jest.mock('../src/contexts/FeatureFlagContext', () => ({
  useFeatureFlags: () => ({
    isFeatureEnabled: (k: string) => mockFlags.enabled.has(k),
    refreshFlags: jest.fn(),
  }),
}));
jest.mock('../src/utils/alert', () => ({ showAlert: jest.fn(), showApiErrorAlert: jest.fn() }));
jest.mock('../src/utils/bookingCalendar', () => ({
  addBookingToCalendarWithFeedback: jest.fn(),
  bookingWithDetailsToCalendarDetails: jest.fn(() => ({})),
}));
jest.mock('../src/utils/payments', () => ({
  formatCentsAsUsd: (c: number) => `$${(c / 100).toFixed(2)}`,
  openStripeCheckout: jest.fn(() => Promise.resolve(true)),
}));

import { api } from '../src/api/client';
import { ReservationWaitlistBox } from '../src/components/ReservationWaitlistBox';
import { MyWaitlistsSection } from '../src/components/MyWaitlistsSection';
import { ReservationSheet } from '../src/components/ReservationSheet';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';

const reservation = {
  id: 'b1',
  facilityId: 'f1',
  courtId: 'c1',
  bookingDate: '2099-10-02',
  startTime: '18:00:00',
  endTime: '19:00:00',
  bookingType: 'open_play',
  status: 'confirmed',
};

const myEntry = {
  id: 'w1',
  facilityId: 'f1',
  facilityName: 'Demo Club',
  courtId: 'c1',
  courtName: 'Court 1',
  bookingDate: '2099-10-02',
  startTime: '18:00',
  endTime: '19:00',
  bookingType: null,
  status: 'waiting' as const,
  position: 2,
  waitingCount: 3,
  skipReason: null,
  promotedBookingId: null,
  createdAt: '2099-09-30T12:00:00Z',
  resolvedAt: null,
};

function allText(tree: renderer.ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((n) => {
      const c = n.props.children;
      return Array.isArray(c) ? c.map(String).join('') : String(c ?? '');
    })
    .join(' ')
    .replace(/\s+/g, ' ');
}

function pressButton(tree: renderer.ReactTestRenderer, title: string) {
  const btn = tree.root.find((n) => n.props.title === title && typeof n.props.onPress === 'function');
  return act(async () => {
    btn.props.onPress();
    await Promise.resolve();
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

let getSpy: ReturnType<typeof jest.spyOn>;
let postSpy: ReturnType<typeof jest.spyOn>;
let deleteSpy: ReturnType<typeof jest.spyOn>;

/** Routes reply `{ success, data }`, which the client wraps once more. */
function envelope(data: unknown) {
  return { success: true, data: { success: true, data } };
}

beforeEach(() => {
  getSpy = jest.spyOn(api, 'get');
  postSpy = jest.spyOn(api, 'post');
  deleteSpy = jest.spyOn(api, 'delete');
  mockFlags.enabled = new Set();
  mockAuth.user = { id: 'u2', adminFacilities: [] };
});
afterEach(() => {
  getSpy.mockRestore();
  postSpy.mockRestore();
  deleteSpy.mockRestore();
});

async function renderBox(props: Partial<React.ComponentProps<typeof ReservationWaitlistBox>> = {}) {
  let tree: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(
      <ReservationWaitlistBox
        reservation={reservation}
        isOwnReservation={false}
        isFacilityAdmin={false}
        isPast={false}
        {...props}
      />
    );
  });
  await flush();
  return tree!;
}

describe('ReservationWaitlistBox', () => {
  it('renders nothing when the club has the waitlist off', async () => {
    getSpy.mockImplementation(async () => envelope({ enabled: false, waitingCount: 0, myEntry: null }));
    const tree = await renderBox();
    expect(tree.toJSON()).toBeNull();
  });

  it('offers "Join Waitlist" with the current count and joins that exact slot', async () => {
    let joined = false;
    getSpy.mockImplementation(async (url: string) => {
      expect(url).toBe('/api/waitlist/booking/b1');
      return envelope({ enabled: true, waitingCount: joined ? 3 : 2, myEntry: joined ? myEntry : null });
    });
    postSpy.mockImplementation(async () => {
      joined = true;
      return envelope({ entry: { ...myEntry, position: 3 } });
    });

    const tree = await renderBox();
    expect(allText(tree)).toContain('2 waiting');
    await pressButton(tree, 'Join Waitlist · 2 waiting');
    await flush();

    expect(postSpy).toHaveBeenCalledWith('/api/waitlist', {
      facilityId: 'f1',
      courtId: 'c1',
      bookingDate: '2099-10-02',
      startTime: '18:00:00',
      endTime: '19:00:00',
      bookingType: 'open_play',
    });
    expect(allText(tree)).toContain("You're 2nd in line");
  });

  it('shows the member their place in line and lets them leave', async () => {
    let left = false;
    getSpy.mockImplementation(async () =>
      envelope({ enabled: true, waitingCount: left ? 2 : 3, myEntry: left ? null : myEntry })
    );
    deleteSpy.mockImplementation(async () => envelope({}));

    const tree = await renderBox();
    expect(allText(tree)).toContain("You're 2nd in line");
    left = true;
    await pressButton(tree, 'Leave waitlist');
    await flush();

    expect(deleteSpy).toHaveBeenCalledWith('/api/waitlist/w1');
    expect(allText(tree)).toContain('Join Waitlist · 2 waiting');
  });

  it('gives no join button on a reservation that has started, or to its holder', async () => {
    getSpy.mockImplementation(async () => envelope({ enabled: true, waitingCount: 2, myEntry: null }));
    const past = await renderBox({ isPast: true });
    expect(allText(past)).not.toContain('Join Waitlist');

    const own = await renderBox({ isOwnReservation: true });
    expect(allText(own)).not.toContain('Join Waitlist');
    expect(allText(own)).toContain('2 people are waiting for this court');
  });

  it('lists who is waiting for an admin', async () => {
    getSpy.mockImplementation(async () =>
      envelope({
        enabled: true,
        waitingCount: 2,
        myEntry: null,
        entries: [
          { id: 'w1', userId: 'a', fullName: 'Ada Lovelace', email: null, bookingDate: '2099-10-02', startTime: '18:00', endTime: '19:00', status: 'waiting', position: 1, createdAt: '2099-09-30T12:00:00Z' },
          { id: 'w2', userId: 'b', fullName: 'Ben Hur', email: null, bookingDate: '2099-10-02', startTime: '18:00', endTime: '19:00', status: 'promoting', position: 2, createdAt: '2099-09-30T13:00:00Z' },
        ],
      })
    );
    const tree = await renderBox({ isOwnReservation: true, isFacilityAdmin: true });
    const text = allText(tree);
    expect(text).toContain('1. Ada Lovelace');
    expect(text).toContain('2. Ben Hur');
    expect(text).toContain('booking now');
    // Only someone still waiting can be removed.
    expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Remove Ada Lovelace from the waitlist' && typeof n.props.onPress === 'function').length).toBeGreaterThan(0);
    expect(tree.root.findAll((n) => n.props.accessibilityLabel === 'Remove Ben Hur from the waitlist')).toHaveLength(0);
  });
});

describe('ReservationSheet waitlist', () => {
  const sheetBooking = {
    ...reservation,
    userId: 'u1',
    durationMinutes: 60,
    status: 'confirmed' as const,
    courtName: 'Court 1',
    facilityName: 'Demo Club',
    userName: 'Someone Else',
    userEmail: '',
  };

  function routeSheet() {
    getSpy.mockImplementation(async (url: string) => {
      if (url === '/api/waitlist/booking/b1') return envelope({ enabled: true, waitingCount: 1, myEntry: null });
      if (url === '/api/bookings/b1') return { success: true, data: { booking: sheetBooking } };
      return { success: false, error: 'n/a' };
    });
  }

  async function renderSheet() {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<ReservationSheet booking={sheetBooking as any} visible onClose={() => {}} />);
    });
    await flush();
    await flush();
    return tree!;
  }

  it('shows the join button on another member’s reservation when the flag is on', async () => {
    mockFlags.enabled = new Set([FEATURE_FLAGS.COURT_WAITLIST]);
    routeSheet();
    const tree = await renderSheet();
    expect(allText(tree)).toContain('Join Waitlist · 1 waiting');
  });

  it('never asks for the waitlist when the flag is off', async () => {
    routeSheet();
    const tree = await renderSheet();
    expect(allText(tree)).not.toContain('Waitlist');
    expect(getSpy.mock.calls.some((call: unknown[]) => String(call[0]).startsWith('/api/waitlist'))).toBe(false);
  });
});

describe('MyWaitlistsSection', () => {
  async function renderSection() {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MyWaitlistsSection />);
    });
    await flush();
    return tree!;
  }

  it('is hidden when the member is on no waitlists', async () => {
    getSpy.mockImplementation(async () => envelope({ entries: [] }));
    const tree = await renderSection();
    expect(tree.toJSON()).toBeNull();
  });

  it('lists each waitlist with its place in line, and Leave takes the member off', async () => {
    let entries: unknown[] = [
      myEntry,
      { ...myEntry, id: 'w9', status: 'skipped', position: null, skipReason: 'No saved card on file.' },
    ];
    getSpy.mockImplementation(async (url: string) => {
      expect(url).toBe('/api/waitlist/mine');
      return envelope({ entries });
    });
    deleteSpy.mockImplementation(async () => envelope({}));

    const tree = await renderSection();
    const text = allText(tree);
    expect(text).toContain('Waitlists');
    expect(text).toContain('2nd in line');
    expect(text).toContain('3 waiting');
    expect(text).toContain('No saved card on file.');
    // Only the live entry can be left.
    expect(tree.root.findAll((n) => n.props.title === 'Leave' && typeof n.props.onPress === 'function')).toHaveLength(1);

    entries = [];
    await pressButton(tree, 'Leave');
    await flush();
    expect(deleteSpy).toHaveBeenCalledWith('/api/waitlist/w1');
    expect(tree.toJSON()).toBeNull();
  });
});
