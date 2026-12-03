/**
 * Reservation Types Context
 *
 * The selected club's reservation types, as its admins set them under Court
 * Management on the web: names, colors, admin-only, and which courts each is
 * offered on. Until the list loads (or when it can't), the defaults the club's
 * feature flags give are used, the same list the app showed before clubs could
 * edit theirs. The last good list is cached so an offline member still sees
 * the club's names and colors.
 */

import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { api } from '../api/client';
import { unwrapApiPayload } from '../../../shared/api/core';
import {
  parseFacilityReservationTypes,
  resolveFacilityReservationTypes,
  type FacilityReservationTypes,
} from '../../../shared/constants/reservationTypeConfig';
import { getStaleCachedData, setCachedData } from '../utils/offlineCache';
import { useAuth } from './AuthContext';
import { useFeatureFlags } from './FeatureFlagContext';
import { ReservationTypesContext, type ReservationTypesContextValue } from './reservationTypeDisplay';

export { useReservationTypeDisplayList } from './reservationTypeDisplay';

export function reservationTypesCacheKey(facilityId: string): string {
  return `reservation_types_${facilityId}`;
}

export function ReservationTypesProvider({ children }: { children: React.ReactNode }) {
  const { facilityId, isAuthenticated } = useAuth();
  const { enabledFeatures } = useFeatureFlags();
  const [loaded, setLoaded] = useState<FacilityReservationTypes | null>(null);
  /** A slow response for the previous club must not land on the one now selected. */
  const resolvingRef = useRef<string | null>(null);

  const resolve = useCallback(async (target: string | null) => {
    resolvingRef.current = target;
    const isCurrent = () => resolvingRef.current === target;
    if (!target) {
      setLoaded(null);
      return;
    }
    const cacheKey = reservationTypesCacheKey(target);
    const cached = await getStaleCachedData<FacilityReservationTypes>(cacheKey);
    if (!isCurrent()) return;
    setLoaded(cached ? parseFacilityReservationTypes(cached) : null);

    const res = await api.get(`/api/facilities/${target}/reservation-types`);
    if (!isCurrent()) return;
    const parsed = res.success ? parseFacilityReservationTypes(unwrapApiPayload<unknown>(res.data)) : null;
    if (parsed) {
      setLoaded(parsed);
      await setCachedData(cacheKey, parsed);
    }
  }, []);

  const refreshReservationTypes = useCallback(async () => {
    await resolve(facilityId ?? null);
  }, [facilityId, resolve]);

  useEffect(() => {
    if (!isAuthenticated) {
      resolvingRef.current = null;
      setLoaded(null);
      return;
    }
    void resolve(facilityId ?? null);
  }, [facilityId, isAuthenticated, resolve]);

  // An admin can change the list on the web while the app is backgrounded.
  useEffect(() => {
    if (!isAuthenticated) return;
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') void refreshReservationTypes();
    });
    return () => subscription.remove();
  }, [isAuthenticated, refreshReservationTypes]);

  const reservationTypes = useMemo(
    () => resolveFacilityReservationTypes(loaded, enabledFeatures),
    [loaded, enabledFeatures],
  );

  const value = useMemo(
    () => ({ reservationTypes, refreshReservationTypes }),
    [reservationTypes, refreshReservationTypes],
  );

  return <ReservationTypesContext.Provider value={value}>{children}</ReservationTypesContext.Provider>;
}

const noRefresh = async () => {};

/**
 * The selected club's types, for pickers. Outside the provider (screens
 * rendered on their own) it falls back to the flag defaults.
 */
export function useReservationTypes(): ReservationTypesContextValue {
  const ctx = useContext(ReservationTypesContext);
  const { enabledFeatures } = useFeatureFlags();
  const flagKey = enabledFeatures.join(',');
  const fallback = useMemo(
    () => ({ reservationTypes: resolveFacilityReservationTypes(null, flagKey ? flagKey.split(',') : []), refreshReservationTypes: noRefresh }),
    [flagKey],
  );
  return ctx ?? fallback;
}
