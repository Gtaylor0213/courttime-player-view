import {
  hasCompleteAddress,
  needsAddressPrompt,
  normalizeUserAddress,
  validateUserAddress,
} from '../userAddress';

const full = { streetAddress: '12 Oak Ln', city: 'Reno', state: 'NV', zipCode: '89501' };

describe('hasCompleteAddress', () => {
  it('is true when all four fields are filled', () => {
    expect(hasCompleteAddress(full)).toBe(true);
  });

  it('is false when any field is missing or blank', () => {
    expect(hasCompleteAddress(null)).toBe(false);
    expect(hasCompleteAddress({ ...full, streetAddress: '' })).toBe(false);
    expect(hasCompleteAddress({ ...full, city: '   ' })).toBe(false);
    expect(hasCompleteAddress({ ...full, state: null })).toBe(false);
    expect(hasCompleteAddress({ ...full, zipCode: undefined })).toBe(false);
  });
});

describe('needsAddressPrompt', () => {
  it('asks players with no address', () => {
    expect(needsAddressPrompt({ userType: 'player' })).toBe(true);
    expect(needsAddressPrompt({ userType: 'player', ...full, zipCode: '' })).toBe(true);
  });

  it('does not ask players who have one', () => {
    expect(needsAddressPrompt({ userType: 'player', ...full })).toBe(false);
  });

  it('never asks admins or signed-out users', () => {
    expect(needsAddressPrompt({ userType: 'admin' })).toBe(false);
    expect(needsAddressPrompt(null)).toBe(false);
  });
});

describe('validateUserAddress', () => {
  it('accepts a full address, including lower-case state and ZIP+4', () => {
    expect(validateUserAddress(full)).toEqual({});
    expect(validateUserAddress({ ...full, state: 'nv', zipCode: '89501-1234' })).toEqual({});
  });

  it('reports every missing field', () => {
    expect(Object.keys(validateUserAddress({})).sort()).toEqual(['city', 'state', 'streetAddress', 'zipCode']);
  });

  it('rejects a state that is not a US code', () => {
    expect(validateUserAddress({ ...full, state: 'Nevada' }).state).toBeDefined();
    expect(validateUserAddress({ ...full, state: 'ZZ' }).state).toBeDefined();
  });

  it('rejects a malformed ZIP', () => {
    expect(validateUserAddress({ ...full, zipCode: '8950' }).zipCode).toBeDefined();
    expect(validateUserAddress({ ...full, zipCode: 'abcde' }).zipCode).toBeDefined();
  });
});

describe('normalizeUserAddress', () => {
  it('trims and upper-cases the state', () => {
    expect(normalizeUserAddress({ streetAddress: ' 12 Oak Ln ', city: ' Reno', state: ' nv ', zipCode: '89501 ' })).toEqual(full);
  });
});
