import { describe, expect, it, vi } from 'vitest';

vi.mock('../../database/connection', () => ({ query: vi.fn(), transaction: vi.fn() }));
vi.mock('../featureFlagService', () => ({ getFacilityFeatureFlags: vi.fn() }));

import { newReservationTypeKey, normalizeReservationTypeInput } from '../facilityReservationTypeService';

const opts = { existingKeys: new Set(['c_junior_clinic']), courtIds: new Set(['c1', 'c2']) };
const type = (over: Record<string, unknown> = {}) => ({ label: 'Junior Clinic', colorId: 'sky-300', ...over });

describe('newReservationTypeKey', () => {
  it('slugs the label and avoids taken keys', () => {
    expect(newReservationTypeKey('Junior Clinic!', new Set())).toBe('c_junior_clinic');
    expect(newReservationTypeKey('Junior Clinic', new Set(['c_junior_clinic', 'c_junior_clinic_2']))).toBe('c_junior_clinic_3');
    expect(newReservationTypeKey('🎾', new Set())).toBe('c_type');
    expect(newReservationTypeKey('x'.repeat(80), new Set()).length).toBeLessThanOrEqual(50);
  });
});

describe('normalizeReservationTypeInput', () => {
  it('keeps keys, gives new types a fresh key that skips retired ones', () => {
    const out = normalizeReservationTypeInput(
      [{ key: 'match', label: ' Open   Play ', colorId: 'green-100' }, type()],
      opts,
    );
    expect(out).toEqual([
      { key: 'match', label: 'Open Play', colorId: 'green-100', adminOnly: false, courtIds: null },
      { key: 'c_junior_clinic_2', label: 'Junior Clinic', colorId: 'sky-300', adminOnly: false, courtIds: null },
    ]);
  });

  it('keeps court limits to this club', () => {
    expect(normalizeReservationTypeInput([type({ courtIds: ['c1', 'c1'] })], opts)[0].courtIds).toEqual(['c1']);
    expect(() => normalizeReservationTypeInput([type({ courtIds: [] })], opts)).toThrow('Pick at least one court');
    expect(() => normalizeReservationTypeInput([type({ courtIds: ['elsewhere'] })], opts)).toThrow("isn't at this club");
  });

  it('rejects bad input', () => {
    expect(() => normalizeReservationTypeInput([], opts)).toThrow('at least one');
    expect(() => normalizeReservationTypeInput([type({ label: ' ' })], opts)).toThrow('needs a name');
    expect(() => normalizeReservationTypeInput([type({ colorId: 'hotpink' })], opts)).toThrow('Pick a color');
    expect(() => normalizeReservationTypeInput([type(), type({ label: 'junior clinic' })], opts)).toThrow('two types named');
    expect(() => normalizeReservationTypeInput([type({ key: 'made_up' })], opts)).toThrow('unknown type id');
    expect(() => normalizeReservationTypeInput([type({ label: 'x'.repeat(41) })], opts)).toThrow('too long');
  });
});
