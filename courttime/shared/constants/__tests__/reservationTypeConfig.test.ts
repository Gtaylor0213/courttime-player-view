import { describe, expect, it } from 'vitest';
import { FEATURE_FLAGS } from '../featureFlags';
import { BOOKING_TYPES } from '../bookingTypes';
import {
  RESERVATION_TYPE_COLORS,
  defaultFacilityReservationTypes,
  parseFacilityReservationTypes,
  reservationTypesFromApiResult,
  reservationTypeDisplay,
  reservationTypeLabel,
  reservationTypesForBooking,
  type FacilityReservationTypes,
} from '../reservationTypeConfig';

const keys = (list: { key: string }[]) => list.map((t) => t.key);

describe('reservation type palette', () => {
  it('has one swatch for every color the built-in types use', () => {
    const used = new Set(Object.values(BOOKING_TYPES).map((t) => t.bgColor.replace(/^bg-/, '')));
    expect(new Set(RESERVATION_TYPE_COLORS.map((c) => c.id))).toEqual(used);
    expect(RESERVATION_TYPE_COLORS.length).toBe(used.size);
  });
});

describe('defaultFacilityReservationTypes', () => {
  it('gives the standard six with no flags', () => {
    const list = defaultFacilityReservationTypes([]);
    expect(list.customized).toBe(false);
    expect(keys(list.types)).toEqual(['match', 'league_match', 't2_match', 'lesson', 'group_lesson', 'ball_machine']);
    expect(list.types[0]).toMatchObject({ label: 'Fun', colorId: 'green-100', adminOnly: false, courtIds: null });
  });

  it("gives Deer Lake's list with its admin-only types marked", () => {
    const list = defaultFacilityReservationTypes([FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES]);
    expect(list.types[0].key).toBe('general_tennis');
    expect(list.types.find((t) => t.key === 'maintenance')?.adminOnly).toBe(true);
    expect(list.types.find((t) => t.key === 'general_tennis')?.adminOnly).toBe(false);
  });

  it('follows Medlock and BHR', () => {
    expect(keys(defaultFacilityReservationTypes([FEATURE_FLAGS.MEDLOCK_RESERVATION_TYPES]).types)).toContain('team_practice');
    expect(keys(defaultFacilityReservationTypes([FEATURE_FLAGS.BHR_RESERVATION_TYPES]).types)).toContain('party');
  });
});

describe('reservationTypesForBooking', () => {
  const deerLake = defaultFacilityReservationTypes([FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES]).types;

  it('hides admin-only types from members', () => {
    expect(keys(reservationTypesForBooking(deerLake, { isAdmin: false, courts: [] }))).not.toContain('maintenance');
    expect(keys(reservationTypesForBooking(deerLake, { isAdmin: true, courts: [] }))).toContain('maintenance');
  });

  it("keeps Deer Lake's sport rule for all-courts types", () => {
    const onTennis = keys(reservationTypesForBooking(deerLake, { isAdmin: true, courts: [{ id: 'c1', courtType: 'Tennis' }] }));
    expect(onTennis).toContain('general_tennis');
    expect(onTennis).not.toContain('general_pickleball');
  });

  it('offers a court-limited type only when every selected court is on its list', () => {
    const types = [
      { key: 'match', label: 'Fun', colorId: 'green-100', adminOnly: false, courtIds: null },
      { key: 'c_bm', label: 'Ball Machine', colorId: 'orange-100', adminOnly: false, courtIds: ['c1', 'c2'] },
    ];
    const pick = (...ids: string[]) =>
      keys(reservationTypesForBooking(types, { isAdmin: false, courts: ids.map((id) => ({ id, courtType: 'Tennis' })) }));
    expect(pick('c1')).toEqual(['match', 'c_bm']);
    expect(pick('c1', 'c2')).toEqual(['match', 'c_bm']);
    expect(pick('c1', 'c3')).toEqual(['match']);
    expect(pick()).toEqual(['match', 'c_bm']);
  });

  it('lets a court limit override the sport rule', () => {
    const types = [{ key: 'general_tennis', label: 'General Tennis', colorId: 'green-300', adminOnly: false, courtIds: ['p1'] }];
    expect(
      keys(reservationTypesForBooking(types, { isAdmin: false, courts: [{ id: 'p1', courtType: 'Pickleball' }] })),
    ).toEqual(['general_tennis']);
  });
});

describe('reservationTypeDisplay', () => {
  const list: FacilityReservationTypes = {
    customized: true,
    types: [
      { key: 'match', label: 'Open Play', colorId: 'sky-300', adminOnly: false, courtIds: null },
      { key: 'c_junior', label: 'Junior Clinic', colorId: 'rose-300', adminOnly: false, courtIds: null },
    ],
    retired: [{ key: 'c_old', label: 'Old Type', colorId: 'red-800', adminOnly: false, courtIds: null }],
  };

  it("uses the club's name and color, retired types included", () => {
    expect(reservationTypeDisplay(list, 'match')).toMatchObject({ label: 'Open Play', color: { id: 'sky-300' } });
    expect(reservationTypeDisplay(list, 'c_junior').color.rn.bg).toBe(BOOKING_TYPES.team_pickleball_lesson.rn.bg);
    expect(reservationTypeLabel(list, 'c_old')).toBe('Old Type');
  });

  it('falls back to built-in labels, then the raw value', () => {
    expect(reservationTypeLabel(list, 'lesson')).toBe('Lesson');
    expect(reservationTypeLabel(null, 'Ball Machine')).toBe('Ball Machine');
    expect(reservationTypeLabel(list, 'Match, Lesson')).toBe('Match, Lesson');
    expect(reservationTypeDisplay(list, 'whatever').color.id).toBe('gray-100');
    expect(reservationTypeLabel(list, undefined)).toBe('Other');
  });
});

describe('parseFacilityReservationTypes', () => {
  it('reads the API payload and rejects junk', () => {
    expect(parseFacilityReservationTypes(null)).toBeNull();
    expect(parseFacilityReservationTypes({ types: 'x' })).toBeNull();
    const parsed = parseFacilityReservationTypes({
      customized: true,
      types: [{ key: 'c_a', label: 'A', colorId: 'blue-100', adminOnly: true, courtIds: ['c1'] }, { label: 'no key' }],
    });
    expect(parsed).toEqual({
      customized: true,
      types: [{ key: 'c_a', label: 'A', colorId: 'blue-100', adminOnly: true, courtIds: ['c1'] }],
      retired: [],
    });
  });
});

describe('reservationTypesFromApiResult', () => {
  const list = { customized: true, types: [{ key: 'match', label: 'Open Play', colorId: 'green-100', adminOnly: false, courtIds: null }], retired: [] };

  it('reads the list from under the API client wrapper', () => {
    // apiRequest returns { success, data: <server body> }; the server body is { success, data: list }.
    expect(reservationTypesFromApiResult({ success: true, data: { success: true, data: list } })).toEqual(list);
  });

  it('is null for a failed request', () => {
    expect(reservationTypesFromApiResult({ success: false, error: 'nope' })).toBeNull();
    expect(reservationTypesFromApiResult(undefined)).toBeNull();
  });
});
