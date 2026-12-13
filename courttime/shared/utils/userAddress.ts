/**
 * Player home address: the four fields web sign-up requires
 * (street, city, state, ZIP). Shared so app sign-up, the app's
 * "add your address" gate and web's prompt agree on what "complete" means.
 */

export const US_STATE_CODES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID',
  'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO',
  'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA',
  'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
] as const;

export interface UserAddressInput {
  streetAddress?: string | null;
  city?: string | null;
  state?: string | null;
  zipCode?: string | null;
}

export type UserAddressField = 'streetAddress' | 'city' | 'state' | 'zipCode';

const blank = (v?: string | null) => !v || !v.trim();

/** True when all four address fields have something in them. */
export function hasCompleteAddress(user: UserAddressInput | null | undefined): boolean {
  if (!user) return false;
  return !blank(user.streetAddress) && !blank(user.city) && !blank(user.state) && !blank(user.zipCode);
}

/**
 * Field-level errors for an address a player typed in. Empty object = valid.
 * State must be a two-letter US code; ZIP must be 5 digits (ZIP+4 allowed).
 */
export function validateUserAddress(address: UserAddressInput): Partial<Record<UserAddressField, string>> {
  const errors: Partial<Record<UserAddressField, string>> = {};
  if (blank(address.streetAddress)) errors.streetAddress = 'Street address is required';
  if (blank(address.city)) errors.city = 'City is required';

  const state = (address.state || '').trim().toUpperCase();
  if (!state) errors.state = 'State is required';
  else if (!(US_STATE_CODES as readonly string[]).includes(state)) errors.state = 'Use a two-letter state, like GA';

  const zip = (address.zipCode || '').trim();
  if (!zip) errors.zipCode = 'ZIP code is required';
  else if (!/^\d{5}(-\d{4})?$/.test(zip)) errors.zipCode = 'Enter a 5-digit ZIP code';

  return errors;
}

/** Trimmed copy ready to send to the server (state upper-cased). */
export function normalizeUserAddress(address: UserAddressInput): Required<Record<UserAddressField, string>> {
  return {
    streetAddress: (address.streetAddress || '').trim(),
    city: (address.city || '').trim(),
    state: (address.state || '').trim().toUpperCase(),
    zipCode: (address.zipCode || '').trim(),
  };
}

/**
 * Whether to stop a signed-in user and ask for their address. Players only:
 * club admin accounts were never asked for one at sign-up.
 */
export function needsAddressPrompt(
  user: (UserAddressInput & { userType?: string }) | null | undefined
): boolean {
  if (!user || user.userType !== 'player') return false;
  return !hasCompleteAddress(user);
}
