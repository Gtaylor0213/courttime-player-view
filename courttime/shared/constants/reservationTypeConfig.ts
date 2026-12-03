/**
 * Per-club reservation types.
 *
 * A club's list starts as the defaults its feature flags give (Deer Lake,
 * Medlock, BHR, or the standard six). Once an admin edits it under Court
 * Management, the saved list replaces the defaults: types can be renamed,
 * recolored from the palette below, added, deleted, made admin-only, and
 * limited to particular courts.
 *
 * A type's `key` is what bookings store in `booking_type`, so it never changes
 * after the type is created. A deleted type moves to `retired`: no longer
 * offered, but existing bookings still show its label and color.
 */
import { FEATURE_FLAGS } from './featureFlags';
import { unwrapApiPayload } from '../api/core';
import {
  BOOKING_TYPES,
  BHR_RESERVATION_TYPE_KEYS,
  DEER_LAKE_RESERVATION_TYPE_KEYS,
  MEDLOCK_RESERVATION_TYPE_KEYS,
  RESERVATION_LABEL_TYPE_KEYS,
  isAdminOnlyReservationType,
  reservationTypeKeysForCourts,
  type BookingTypeKey,
  type BookingTypeRNColors,
} from './bookingTypes';

export interface ReservationTypeColor {
  /** Palette id, e.g. `green-100`. Stored on the type. */
  id: string;
  /** Web badge classes (background, text, border). */
  color: string;
  /** Web background class only. */
  bgColor: string;
  /** Same colors as hex, for the app. */
  rn: BookingTypeRNColors;
}

const paletteIdOf = (bgColor: string) => bgColor.replace(/^bg-/, '');

const HUE_ORDER = [
  'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal',
  'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose', 'gray',
];

/**
 * Every color the built-in reservation types already use, one swatch each,
 * ordered by hue then shade. This is the palette admins pick from.
 */
export const RESERVATION_TYPE_COLORS: readonly ReservationTypeColor[] = (() => {
  const byId = new Map<string, ReservationTypeColor>();
  for (const t of Object.values(BOOKING_TYPES)) {
    const id = paletteIdOf(t.bgColor);
    if (!byId.has(id)) byId.set(id, { id, color: t.color, bgColor: t.bgColor, rn: t.rn });
  }
  const rank = (id: string) => {
    const [hue, shade] = id.split('-');
    const h = HUE_ORDER.indexOf(hue);
    return (h === -1 ? HUE_ORDER.length : h) * 1000 + Number(shade || 0);
  };
  return [...byId.values()].sort((a, b) => rank(a.id) - rank(b.id));
})();

const COLOR_BY_ID = new Map(RESERVATION_TYPE_COLORS.map((c) => [c.id, c]));

export function reservationTypeColor(id: string | null | undefined): ReservationTypeColor | undefined {
  return id ? COLOR_BY_ID.get(id) : undefined;
}

export function isReservationTypeColorId(id: unknown): id is string {
  return typeof id === 'string' && COLOR_BY_ID.has(id);
}

const FALLBACK_COLOR_ID = paletteIdOf(BOOKING_TYPES.other.bgColor);

/** Palette id a built-in type is shown in; gray for anything unknown. */
export function builtInReservationTypeColorId(key: string): string {
  const t = BOOKING_TYPES[key as BookingTypeKey];
  return t ? paletteIdOf(t.bgColor) : FALLBACK_COLOR_ID;
}

export function isBuiltInReservationTypeKey(key: string): key is BookingTypeKey {
  return Object.prototype.hasOwnProperty.call(BOOKING_TYPES, key);
}

export interface ReservationTypeConfig {
  /** Stored on bookings. Built-in key (`match`, `general_tennis`) or a custom `c_…` key. */
  key: string;
  label: string;
  /** A `RESERVATION_TYPE_COLORS` id. */
  colorId: string;
  /** Only club admins may book it. */
  adminOnly: boolean;
  /**
   * Courts it is offered on; null means every court. With null, Deer Lake's
   * sport-named types still keep to their sport (tennis types on tennis courts).
   */
  courtIds: string[] | null;
}

export interface FacilityReservationTypes {
  /** False while the club is still on the defaults its feature flags give. */
  customized: boolean;
  /** Offered types, in the club's order. */
  types: ReservationTypeConfig[];
  /** Deleted types: not offered, kept so old bookings still show their label and color. */
  retired: ReservationTypeConfig[];
}

/** The built-in key list a club's feature flags select (Deer Lake > Medlock > BHR > standard). */
export function defaultReservationTypeKeys(enabledFeatures: readonly string[]): readonly BookingTypeKey[] {
  if (enabledFeatures.includes(FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES)) return DEER_LAKE_RESERVATION_TYPE_KEYS;
  if (enabledFeatures.includes(FEATURE_FLAGS.MEDLOCK_RESERVATION_TYPES)) return MEDLOCK_RESERVATION_TYPE_KEYS;
  if (enabledFeatures.includes(FEATURE_FLAGS.BHR_RESERVATION_TYPES)) return BHR_RESERVATION_TYPE_KEYS;
  return RESERVATION_LABEL_TYPE_KEYS;
}

export function builtInReservationType(key: BookingTypeKey): ReservationTypeConfig {
  return {
    key,
    label: BOOKING_TYPES[key].label,
    colorId: builtInReservationTypeColorId(key),
    adminOnly: isAdminOnlyReservationType(key),
    courtIds: null,
  };
}

/** The list a club has before any admin edits it — what the feature flags give. */
export function defaultFacilityReservationTypes(enabledFeatures: readonly string[]): FacilityReservationTypes {
  return {
    customized: false,
    types: defaultReservationTypeKeys(enabledFeatures).map(builtInReservationType),
    retired: [],
  };
}

/**
 * The list to use on a client: the club's saved list once it has loaded, the
 * flag defaults until then (the same list clients showed before clubs could
 * edit theirs).
 */
export function resolveFacilityReservationTypes(
  loaded: FacilityReservationTypes | null | undefined,
  enabledFeatures: readonly string[],
): FacilityReservationTypes {
  return loaded ?? defaultFacilityReservationTypes(enabledFeatures);
}

/**
 * Whether a booking must carry a type. Deer Lake always required one; a club
 * that has customized its list is held to its list too, but still may leave the
 * type blank unless it is on the Deer Lake list.
 */
export function reservationTypeRequired(enabledFeatures: readonly string[]): boolean {
  return enabledFeatures.includes(FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES);
}

export interface ReservationTypeCourt {
  id?: string | null;
  courtType?: string | null;
}

/**
 * The types to offer for a booking: admin-only types only for admins, and
 * only types offered on every selected court. A type limited to some courts
 * needs every selected court in its list; an all-courts type follows the
 * sport rule (Deer Lake's tennis types stay off pickleball courts and back).
 * With no courts chosen yet, court limits filter nothing.
 */
export function reservationTypesForBooking(
  types: readonly ReservationTypeConfig[],
  opts: { isAdmin: boolean; courts: ReadonlyArray<ReservationTypeCourt | null | undefined> },
): ReservationTypeConfig[] {
  const courts = opts.courts.filter((c): c is ReservationTypeCourt => !!c);
  const courtIds = courts.map((c) => c.id).filter((id): id is string => !!id);
  const sportFit = new Set<string>(
    reservationTypeKeysForCourts(types.map((t) => t.key as BookingTypeKey), courts.map((c) => c.courtType)),
  );
  return types.filter((t) => {
    if (t.adminOnly && !opts.isAdmin) return false;
    if (t.courtIds) return courtIds.every((id) => t.courtIds!.includes(id));
    return sportFit.has(t.key);
  });
}

function normalizeTypeKey(type: string): string {
  return type.toLowerCase().replace(/\s+/g, '_');
}

function findType(list: FacilityReservationTypes | null | undefined, type: string): ReservationTypeConfig | undefined {
  if (!list) return undefined;
  const norm = normalizeTypeKey(type);
  return (
    list.types.find((t) => t.key === type || t.key === norm) ??
    list.retired.find((t) => t.key === type || t.key === norm)
  );
}

export interface ReservationTypeDisplay {
  label: string;
  color: ReservationTypeColor;
}

/**
 * Label and colors for a booking's type: the club's own (current or retired)
 * first, then the built-in ones, then gray with the raw value as the label.
 */
export function reservationTypeDisplay(
  list: FacilityReservationTypes | null | undefined,
  type: string | null | undefined,
): ReservationTypeDisplay {
  const other = COLOR_BY_ID.get(FALLBACK_COLOR_ID)!;
  if (!type) return { label: 'Other', color: other };
  const own = findType(list, type);
  if (own) return { label: own.label, color: COLOR_BY_ID.get(own.colorId) ?? other };
  const builtIn = BOOKING_TYPES[normalizeTypeKey(type) as BookingTypeKey];
  if (builtIn) return { label: builtIn.label, color: COLOR_BY_ID.get(paletteIdOf(builtIn.bgColor)) ?? other };
  return { label: type, color: other };
}

export const reservationTypeLabel = (list: FacilityReservationTypes | null | undefined, type: string | null | undefined) =>
  reservationTypeDisplay(list, type).label;
export const reservationTypeBadgeClass = (list: FacilityReservationTypes | null | undefined, type: string | null | undefined) =>
  reservationTypeDisplay(list, type).color.color;
export const reservationTypeBgClass = (list: FacilityReservationTypes | null | undefined, type: string | null | undefined) =>
  reservationTypeDisplay(list, type).color.bgColor;
export const reservationTypeRNColors = (list: FacilityReservationTypes | null | undefined, type: string | null | undefined) =>
  reservationTypeDisplay(list, type).color.rn;

/** Most characters a type label may have. */
export const RESERVATION_TYPE_LABEL_MAX = 40;

/** Parse the API payload; null when it is not a usable list. */
export function parseFacilityReservationTypes(raw: unknown): FacilityReservationTypes | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const parseList = (v: unknown): ReservationTypeConfig[] | null => {
    if (!Array.isArray(v)) return null;
    const out: ReservationTypeConfig[] = [];
    for (const item of v) {
      if (!item || typeof item !== 'object') continue;
      const t = item as Record<string, unknown>;
      if (typeof t.key !== 'string' || !t.key || typeof t.label !== 'string') continue;
      out.push({
        key: t.key,
        label: t.label,
        colorId: typeof t.colorId === 'string' ? t.colorId : builtInReservationTypeColorId(t.key),
        adminOnly: t.adminOnly === true,
        courtIds: Array.isArray(t.courtIds) ? t.courtIds.filter((id): id is string => typeof id === 'string') : null,
      });
    }
    return out;
  };
  const types = parseList(r.types);
  if (!types) return null;
  return { customized: r.customized === true, types, retired: parseList(r.retired) ?? [] };
}

/**
 * The list from an API-client result. The client puts the server's whole body
 * (`{ success, data }`) under `data`, so the list is one level further in.
 */
export function reservationTypesFromApiResult(res: unknown): FacilityReservationTypes | null {
  const r = res as { success?: boolean; data?: unknown } | null | undefined;
  return r?.success ? parseFacilityReservationTypes(unwrapApiPayload(r.data)) : null;
}
