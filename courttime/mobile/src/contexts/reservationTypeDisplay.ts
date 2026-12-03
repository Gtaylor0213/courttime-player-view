/**
 * The context object behind ReservationTypesProvider, kept apart from the
 * provider (which pulls in the API client and offline cache) so calendar and
 * sheet components can read the club's type names and colors cheaply.
 */
import { createContext, useContext } from 'react';
import type { FacilityReservationTypes } from '../../../shared/constants/reservationTypeConfig';

export interface ReservationTypesContextValue {
  /** The club's list, or its flag defaults until that loads. */
  reservationTypes: FacilityReservationTypes;
  refreshReservationTypes: () => Promise<void>;
}

export const ReservationTypesContext = createContext<ReservationTypesContextValue | null>(null);

/**
 * The selected club's types for showing a booking's label and color, or null
 * outside the provider (the built-in names and colors are used then).
 */
export function useReservationTypeDisplayList(): FacilityReservationTypes | null {
  return useContext(ReservationTypesContext)?.reservationTypes ?? null;
}
