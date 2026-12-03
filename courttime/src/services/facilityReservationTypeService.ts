import { query, transaction } from '../database/connection';
import { getFacilityFeatureFlags } from './featureFlagService';
import {
  RESERVATION_TYPE_LABEL_MAX,
  defaultFacilityReservationTypes,
  isBuiltInReservationTypeKey,
  isReservationTypeColorId,
  reservationTypeLabel,
  type FacilityReservationTypes,
  type ReservationTypeConfig,
} from '../../shared/constants/reservationTypeConfig';

/** Thrown for input the admin can fix; the message is shown to them. */
export class ReservationTypeInputError extends Error {
  status = 400;
}

async function enabledFlags(facilityId: string): Promise<string[]> {
  const rows = await getFacilityFeatureFlags(facilityId);
  return rows.filter((r) => r.is_enabled).map((r) => r.feature_key);
}

function rowToConfig(row: any): ReservationTypeConfig {
  return {
    key: row.type_key,
    label: row.label,
    colorId: row.color_id,
    adminOnly: row.admin_only === true,
    courtIds: Array.isArray(row.court_ids) ? row.court_ids.map(String) : null,
  };
}

/**
 * A club's reservation types: its saved list once an admin has edited it,
 * otherwise the defaults its feature flags give. Null when there is no such
 * facility.
 */
export async function getFacilityReservationTypes(facilityId: string): Promise<FacilityReservationTypes | null> {
  const facility = await query(
    `SELECT reservation_types_customized AS customized FROM facilities WHERE id = $1`,
    [facilityId],
  );
  if (facility.rows.length === 0) return null;
  const rows = (
    await query(
      `SELECT type_key, label, color_id, admin_only, court_ids, deleted_at
         FROM facility_reservation_types
        WHERE facility_id = $1
        ORDER BY sort_order, created_at`,
      [facilityId],
    )
  ).rows;
  const retired = rows.filter((r: any) => r.deleted_at).map(rowToConfig);
  if (facility.rows[0].customized === true) {
    return { customized: true, types: rows.filter((r: any) => !r.deleted_at).map(rowToConfig), retired };
  }
  return { ...defaultFacilityReservationTypes(await enabledFlags(facilityId)), retired };
}

/** The label a booking's type shows at this club (for emails). */
export async function getReservationTypeLabelForFacility(
  facilityId: string,
  bookingType: string | null | undefined,
): Promise<string> {
  const list = await getFacilityReservationTypes(facilityId).catch(() => null);
  return reservationTypeLabel(list, bookingType);
}

export interface ReservationTypeInput {
  key?: unknown;
  label?: unknown;
  colorId?: unknown;
  adminOnly?: unknown;
  courtIds?: unknown;
}

/** `Junior Clinic!` → `c_junior_clinic`; `_2`, `_3`… when taken. */
export function newReservationTypeKey(label: string, taken: ReadonlySet<string>): string {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'type';
  const base = `c_${slug}`;
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}_${n}`;
  return key;
}

/**
 * Check an admin's list and turn it into configs, giving new types a key.
 * `existingKeys` are every key the club has stored (retired ones too), so a
 * new type never takes over an old booking's key.
 */
export function normalizeReservationTypeInput(
  input: unknown,
  opts: { existingKeys: ReadonlySet<string>; courtIds: ReadonlySet<string> },
): ReservationTypeConfig[] {
  if (!Array.isArray(input)) throw new ReservationTypeInputError('Send the list of reservation types.');
  if (input.length === 0) throw new ReservationTypeInputError('Keep at least one reservation type.');
  if (input.length > 60) throw new ReservationTypeInputError('A club can have at most 60 reservation types.');

  const taken = new Set<string>(opts.existingKeys);
  const seenKeys = new Set<string>();
  const seenLabels = new Set<string>();
  const out: ReservationTypeConfig[] = [];

  for (const raw of input as ReservationTypeInput[]) {
    const label = typeof raw?.label === 'string' ? raw.label.trim().replace(/\s+/g, ' ') : '';
    if (!label) throw new ReservationTypeInputError('Every reservation type needs a name.');
    if (label.length > RESERVATION_TYPE_LABEL_MAX) {
      throw new ReservationTypeInputError(`"${label}" is too long. Keep names to ${RESERVATION_TYPE_LABEL_MAX} characters.`);
    }
    const labelKey = label.toLowerCase();
    if (seenLabels.has(labelKey)) throw new ReservationTypeInputError(`There are two types named "${label}".`);
    seenLabels.add(labelKey);

    if (!isReservationTypeColorId(raw.colorId)) {
      throw new ReservationTypeInputError(`Pick a color for "${label}".`);
    }

    let courtIds: string[] | null = null;
    if (raw.courtIds != null) {
      if (!Array.isArray(raw.courtIds)) throw new ReservationTypeInputError(`Pick the courts for "${label}".`);
      courtIds = [...new Set(raw.courtIds.map(String))];
      if (courtIds.length === 0) throw new ReservationTypeInputError(`Pick at least one court for "${label}".`);
      if (courtIds.some((id) => !opts.courtIds.has(id))) {
        throw new ReservationTypeInputError(`"${label}" lists a court that isn't at this club.`);
      }
    }

    let key: string;
    if (typeof raw.key === 'string' && raw.key) {
      if (!opts.existingKeys.has(raw.key) && !isBuiltInReservationTypeKey(raw.key)) {
        throw new ReservationTypeInputError(`"${label}" has an unknown type id.`);
      }
      key = raw.key;
    } else {
      key = newReservationTypeKey(label, taken);
    }
    if (seenKeys.has(key)) throw new ReservationTypeInputError(`"${label}" is listed twice.`);
    seenKeys.add(key);
    taken.add(key);

    out.push({ key, label, colorId: raw.colorId, adminOnly: raw.adminOnly === true, courtIds });
  }
  return out;
}

/**
 * Save a club's whole list in order. Types left out are retired, not removed,
 * so bookings that used them keep their label and color.
 */
export async function saveFacilityReservationTypes(
  facilityId: string,
  input: unknown,
): Promise<FacilityReservationTypes> {
  await transaction(async (client) => {
    const facility = await client.query(`SELECT id FROM facilities WHERE id = $1 FOR UPDATE`, [facilityId]);
    if (facility.rows.length === 0) throw new ReservationTypeInputError('Facility not found.');

    const existing = await client.query(
      `SELECT type_key FROM facility_reservation_types WHERE facility_id = $1`,
      [facilityId],
    );
    const courts = await client.query(`SELECT id::text AS id FROM courts WHERE facility_id = $1`, [facilityId]);
    const types = normalizeReservationTypeInput(input, {
      existingKeys: new Set(existing.rows.map((r: any) => r.type_key)),
      courtIds: new Set(courts.rows.map((r: any) => r.id)),
    });

    for (const [i, t] of types.entries()) {
      await client.query(
        `INSERT INTO facility_reservation_types
           (facility_id, type_key, label, color_id, admin_only, court_ids, sort_order, deleted_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7, NULL, NOW())
         ON CONFLICT (facility_id, type_key) DO UPDATE SET
           label = EXCLUDED.label,
           color_id = EXCLUDED.color_id,
           admin_only = EXCLUDED.admin_only,
           court_ids = EXCLUDED.court_ids,
           sort_order = EXCLUDED.sort_order,
           deleted_at = NULL,
           updated_at = NOW()`,
        [facilityId, t.key, t.label, t.colorId, t.adminOnly, t.courtIds, i],
      );
    }
    await client.query(
      `UPDATE facility_reservation_types
          SET deleted_at = NOW(), updated_at = NOW()
        WHERE facility_id = $1 AND deleted_at IS NULL AND NOT (type_key = ANY($2::text[]))`,
      [facilityId, types.map((t) => t.key)],
    );
    await client.query(`UPDATE facilities SET reservation_types_customized = TRUE WHERE id = $1`, [facilityId]);
  });
  return (await getFacilityReservationTypes(facilityId))!;
}

/**
 * Go back to the defaults the club's feature flags give. Edits to built-in
 * types are dropped; the club's own types are retired, so bookings that used
 * them still show their label and color.
 */
export async function resetFacilityReservationTypes(facilityId: string): Promise<FacilityReservationTypes | null> {
  await transaction(async (client) => {
    const rows = await client.query(
      `SELECT type_key FROM facility_reservation_types WHERE facility_id = $1`,
      [facilityId],
    );
    const builtIn = rows.rows.map((r: any) => r.type_key).filter(isBuiltInReservationTypeKey);
    if (builtIn.length > 0) {
      await client.query(
        `DELETE FROM facility_reservation_types WHERE facility_id = $1 AND type_key = ANY($2::text[])`,
        [facilityId, builtIn],
      );
    }
    await client.query(
      `UPDATE facility_reservation_types
          SET deleted_at = COALESCE(deleted_at, NOW()), updated_at = NOW()
        WHERE facility_id = $1`,
      [facilityId],
    );
    await client.query(`UPDATE facilities SET reservation_types_customized = FALSE WHERE id = $1`, [facilityId]);
  });
  return getFacilityReservationTypes(facilityId);
}
