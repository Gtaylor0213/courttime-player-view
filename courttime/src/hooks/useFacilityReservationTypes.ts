import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  parseFacilityReservationTypes,
  resolveFacilityReservationTypes,
  type FacilityReservationTypes,
} from '../../shared/constants/reservationTypeConfig';

/**
 * A club's reservation types (Court Management), shared by every picker and
 * calendar on the page: one fetch per club, refreshed when a component mounts
 * and the copy is over a minute old, and updated at once when an admin saves.
 */

const REFRESH_AFTER_MS = 60_000;
const cache = new Map<string, { data: FacilityReservationTypes; at: number }>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Put a list the server just returned (after an admin save) in front of every view. */
export function setFacilityReservationTypes(facilityId: string, data: FacilityReservationTypes) {
  cache.set(facilityId, { data, at: Date.now() });
  notify();
}

function load(facilityId: string): Promise<void> {
  const pending = inflight.get(facilityId);
  if (pending) return pending;
  const p = fetch(`/api/facilities/${encodeURIComponent(facilityId)}/reservation-types`)
    .then((r) => r.json())
    .then((res) => {
      const data = res?.success ? parseFacilityReservationTypes(res.data) : null;
      if (data) setFacilityReservationTypes(facilityId, data);
    })
    .catch(() => {
      // Keep whatever we had; callers fall back to the flag defaults.
    })
    .finally(() => inflight.delete(facilityId));
  inflight.set(facilityId, p);
  return p;
}

/**
 * The club's list, or the defaults its feature flags give until the list has
 * loaded (the same list the pickers showed before clubs could edit theirs).
 */
export function useFacilityReservationTypes(
  facilityId: string | null | undefined,
  enabledFeatures: readonly string[],
): FacilityReservationTypes {
  return useFacilityReservationTypesState(facilityId, enabledFeatures).list;
}

/** Same, plus whether the club's own list has arrived (editors wait for it). */
export function useFacilityReservationTypesState(
  facilityId: string | null | undefined,
  enabledFeatures: readonly string[],
): { list: FacilityReservationTypes; loaded: boolean } {
  const entry = useSyncExternalStore(subscribe, () => (facilityId ? cache.get(facilityId) : undefined));

  useEffect(() => {
    if (!facilityId) return;
    const cached = cache.get(facilityId);
    if (!cached || Date.now() - cached.at > REFRESH_AFTER_MS) void load(facilityId);
  }, [facilityId]);

  const data = entry?.data;
  const list = useMemo(() => resolveFacilityReservationTypes(data, enabledFeatures), [data, enabledFeatures]);
  return { list, loaded: !!data };
}
