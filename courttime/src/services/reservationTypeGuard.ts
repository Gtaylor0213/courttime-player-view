import { query } from '../database/connection';
import { isFeatureEnabled } from './featureFlagService';
import { getFacilityReservationTypes } from './facilityReservationTypeService';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';
import {
  defaultFacilityReservationTypes,
  reservationTypesForBooking,
} from '../../shared/constants/reservationTypeConfig';

/**
 * Server-side check that a booking's type is one the club offers.
 *
 * Applies to clubs on the Deer Lake list and to clubs whose admins have edited
 * their list under Court Management. The web and app pickers already limit the
 * choice, but a client that has not loaded the club's list yet (or an older app
 * build) falls back to the standard list and can send a type like `match`
 * ("Fun"). This is the backstop: the type must be on the club's list and
 * offered on every court the booking is on.
 *
 * Deer Lake requires a type; other clubs may still leave it blank.
 *
 * Admin-only types are rejected unless the caller is an admin: `isAdmin` true,
 * or an active admin of this facility. Leave `userId` out (and `isAdmin` false)
 * only for routes that are already admin-gated; pass `isAdmin: true` there.
 *
 * Returns an error message to show the user, or null when the type is fine
 * (including whenever the facility uses the uncustomized standard lists).
 */
export async function checkReservationType(params: {
  facilityId: string | null | undefined;
  bookingType: unknown;
  courtIds: ReadonlyArray<unknown>;
  /** Caller is a club admin (skips the admin-only check). */
  isAdmin?: boolean;
  /** Caller, used to look up facility admin rights when `isAdmin` is false. */
  userId?: string | null;
}): Promise<string | null> {
  const { facilityId } = params;
  if (!facilityId) return null;
  const deerLake = await isFeatureEnabled(facilityId, FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES);
  // If the club's list can't be read, fall back to the flag defaults rather
  // than failing the booking.
  const list =
    (await getFacilityReservationTypes(facilityId).catch((err) => {
      console.error('Reservation type list unavailable, using defaults:', err);
      return null;
    })) ?? defaultFacilityReservationTypes(deerLake ? [FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES] : []);
  if (!deerLake && !list.customized) return null;

  const type = typeof params.bookingType === 'string' ? params.bookingType.trim() : '';
  if (!type) return deerLake ? 'Please select a reservation type.' : null;
  const config = list.types.find((t) => t.key === type);
  if (!config) return "Please select one of this club's reservation types.";

  if (config.adminOnly && !params.isAdmin) {
    const admin = params.userId
      ? await query(
          `SELECT 1 FROM facility_admins WHERE user_id = $1 AND facility_id = $2 AND status = 'active'`,
          [params.userId, facilityId],
        )
      : { rows: [] };
    if (admin.rows.length === 0) {
      return `${config.label} can only be booked by a club admin. Please choose a different reservation type.`;
    }
  }

  const courtIds = [...new Set(params.courtIds.filter((id): id is string => typeof id === 'string' && !!id))];
  if (courtIds.length === 0) return null;
  const result = await query(`SELECT id::text AS id, court_type, name FROM courts WHERE id::text = ANY($1::text[])`, [courtIds]);
  const courts: Array<{ id: string; courtType: string; name: string }> = result.rows.map((r: any) => ({
    id: r.id,
    courtType: r.court_type,
    name: r.name,
  }));
  const allowed = reservationTypesForBooking([config], { isAdmin: true, courts });
  if (allowed.length > 0) return null;

  if (config.courtIds) {
    const offered = new Set(config.courtIds);
    const names = courts.filter((c) => !offered.has(c.id)).map((c) => c.name).filter(Boolean);
    const where = names.length > 0 ? names.join(', ') : 'this court';
    return `${config.label} isn't available on ${where}. Please choose a different reservation type.`;
  }
  const sports = new Set(courts.map((c) => String(c.courtType ?? '').trim().toLowerCase()));
  if (sports.has('tennis') && sports.has('pickleball')) {
    return `${config.label} can't be booked on tennis and pickleball courts together. Please choose a different reservation type.`;
  }
  const sport = sports.has('pickleball') ? 'pickleball' : 'tennis';
  return `${config.label} isn't available on ${sport} courts. Please choose a different reservation type.`;
}

/** Same set of ids, ignoring order and duplicates. */
export function sameCourtSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((id) => sb.has(id));
}
