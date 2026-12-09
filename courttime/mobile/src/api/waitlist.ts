/**
 * Court waitlist calls — same routes as web `waitlistApi` (src/api/client.ts).
 * Every route replies `{ success, data }`; these hand back the inner payload.
 */
import { unwrapApiPayload } from '../../../shared/api/core';
import type {
  BookingWaitlistDto,
  MyWaitlistEntryDto,
  WaitlistActivityDto,
  WaitlistSettingsDto,
} from '../../../shared/api/waitlist';
import { api } from './client';

export type {
  BookingWaitlistDto,
  MyWaitlistEntryDto,
  WaitlistActivityDto,
  WaitlistSettingsDto,
};

export interface WaitlistResult<T> {
  success: boolean;
  data?: T;
  error?: string;
}

async function unwrap<T>(
  call: Promise<{ success: boolean; data?: unknown; error?: string }>
): Promise<WaitlistResult<T>> {
  const res = await call;
  if (!res.success) return { success: false, error: res.error };
  return { success: true, data: unwrapApiPayload<T>(res.data) };
}

export const waitlistEndpoints = {
  getSettings: (facilityId: string) =>
    unwrap<{ settings: WaitlistSettingsDto }>(api.get(`/api/waitlist/settings/${facilityId}`)),
  updateSettings: (facilityId: string, settings: Partial<WaitlistSettingsDto>) =>
    unwrap<{ settings: WaitlistSettingsDto }>(
      api.patch(`/api/waitlist/settings/${facilityId}`, settings)
    ),
  join: (input: {
    facilityId: string;
    courtId: string;
    bookingDate: string;
    startTime: string;
    endTime: string;
    bookingType?: string | null;
  }) => unwrap<{ entry: MyWaitlistEntryDto }>(api.post('/api/waitlist', input)),
  leave: (entryId: string) => unwrap<unknown>(api.delete(`/api/waitlist/${entryId}`)),
  mine: (facilityId?: string) =>
    unwrap<{ entries: MyWaitlistEntryDto[] }>(
      api.get(
        `/api/waitlist/mine${facilityId ? `?facilityId=${encodeURIComponent(facilityId)}` : ''}`
      )
    ),
  forBooking: (bookingId: string) =>
    unwrap<BookingWaitlistDto>(api.get(`/api/waitlist/booking/${bookingId}`)),
  adminRemove: (entryId: string) =>
    unwrap<unknown>(api.delete(`/api/waitlist/admin/${entryId}`)),
  activity: (facilityId: string) =>
    unwrap<{ activity: WaitlistActivityDto[] }>(
      api.get(`/api/waitlist/admin/activity/${facilityId}`)
    ),
};
