/**
 * Thin wrappers around the admin / members / strikes / court-config endpoints
 * used by the Admin tab screens. Each function just wraps `api.*` with the
 * exact response shape the server returns (see server/routes/admin.ts,
 * members.ts, strikes.ts, courtConfig.ts) — no extra normalization layer.
 */
import { api } from './client';
import type { EmailBlastJob } from '../../../shared/types';

export type { EmailBlastJob };

// ── Dashboard / Analytics ──

export interface AdminDashboardStats {
  totalBookings: number;
  bookingsChange: number;
  activeMembers: number;
  newMembers: number;
  courtUtilization: number;
  revenueCents: number;
  revenueDollars: string;
  revenueBreakdown: Record<string, number>;
}

export interface AdminRecentActivityItem {
  id: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  userName: string;
  courtName: string;
  status: string;
  createdAt: string;
}

export interface AdminStatusBreakdownRow {
  status: string;
  count: string;
}

export interface AdminAnalytics {
  bookingsTrend: Array<{ date: string; bookings: string | number }>;
  peakHours: Array<{ hour: string | number; bookings: string | number }>;
  courtUsage: Array<{ court_name: string; court_number?: number; bookings: string | number }>;
  memberGrowth: Array<{ date: string; new_members: string | number }>;
  dayOfWeek: Array<{ day_of_week: string | number; bookings: string | number }>;
  heatmap: Array<{ day_of_week: string | number; hour: string | number; bookings: string | number }>;
  statusBreakdown: AdminStatusBreakdownRow[];
  courtUtilization: Array<{ court_name: string; court_number?: number; total_bookings: string | number; total_minutes_booked: string | number }>;
  topBookers: Array<{ member_name: string; email?: string; booking_count: string | number; total_minutes: string | number }>;
}

export function getFullAnalytics(facilityId: string, periodDays: number) {
  return api.get<{ success: boolean; data: Partial<AdminAnalytics> }>(`/api/admin/analytics/${facilityId}?period=${periodDays}`);
}

export function getDashboardStats(facilityId: string) {
  return api.get<{
    success: boolean;
    data: { stats: AdminDashboardStats; recentActivity: AdminRecentActivityItem[] };
  }>(`/api/admin/dashboard/${facilityId}`);
}

export function getAnalytics(facilityId: string, periodDays: number) {
  return api.get<{
    success: boolean;
    data: { statusBreakdown: AdminStatusBreakdownRow[] };
  }>(`/api/admin/analytics/${facilityId}?period=${periodDays}`);
}

// ── Bookings ──

export interface AdminBookingFilters {
  startDate?: string;
  endDate?: string;
  status?: string;
  courtId?: string;
}

export interface AdminBookingRow {
  id: string;
  seriesId: string | null;
  isRecurring: boolean;
  courtId: string;
  courtName: string;
  userId: string;
  userName: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  status: 'confirmed' | 'pending' | 'cancelled' | 'completed' | string;
  bookingType?: string;
  walkInName?: string | null;
  paymentMode?: string | null;
  frontDeskAmountDueCents?: number | null;
  frontDeskCollectedAt?: string | null;
  durationMinutes?: number;
  notes?: string | null;
}

export function getAdminBookings(facilityId: string, filters: AdminBookingFilters) {
  const params = new URLSearchParams();
  if (filters.startDate) params.set('startDate', filters.startDate);
  if (filters.endDate) params.set('endDate', filters.endDate);
  if (filters.status && filters.status !== 'all') params.set('status', filters.status);
  if (filters.courtId && filters.courtId !== 'all') params.set('courtId', filters.courtId);
  return api.get<{ success: boolean; data: { bookings: AdminBookingRow[] } }>(
    `/api/admin/bookings/${facilityId}?${params.toString()}`
  );
}

export function updateBookingStatus(
  bookingId: string,
  status: 'confirmed' | 'cancelled' | 'completed'
) {
  return api.patch(`/api/admin/bookings/${bookingId}/status`, { status });
}

export function collectFrontDeskFee(bookingId: string) {
  return api.post(`/api/bookings/${bookingId}/front-desk-fee/collect`, {});
}

// ── Recurring series (web's BookingManagement series controls) ──
export interface SeriesEditPayload {
  startTime: string;
  endTime: string;
  durationMinutes: number;
  bookingType?: string;
  notes?: string;
}

/** `courtIds` replaces the courts the whole series books. */
export function updateBookingSeries(seriesId: string, data: SeriesEditPayload & { courtIds?: string[] }) {
  return api.patch(`/api/admin/booking-series/${seriesId}`, data);
}

export function deleteBookingSeries(seriesId: string) {
  return api.delete(`/api/admin/booking-series/${seriesId}`);
}

/** `courtChanges` adds or drops courts on just the selected dates. */
export function updateBookingSeriesInstances(
  seriesId: string,
  data: SeriesEditPayload & { bookingIds: string[]; courtChanges?: { add: string[]; remove: string[] } }
) {
  return api.patch(`/api/admin/booking-series/${seriesId}/instances`, data);
}

export function deleteBookingSeriesInstances(seriesId: string, bookingIds: string[]) {
  return api.delete(`/api/admin/booking-series/${seriesId}/instances`, { bookingIds });
}

// ── Members ──

export interface AdminMemberRow {
  userId: string;
  email: string;
  fullName: string;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  streetAddress?: string | null;
  city?: string | null;
  state?: string | null;
  zipCode?: string | null;
  /** Membership start date, `YYYY-MM-DD`. */
  startDate?: string | null;
  membershipType?: string | null;
  status: 'active' | 'pending' | 'suspended' | 'expired' | string;
  isFacilityAdmin: boolean;
  isSubAdmin: boolean;
  isViewOnly: boolean;
  isPaymentLocked: boolean;
  lockoutAmountCents?: number | null;
  lockoutDescription?: string | null;
  suspendedUntil?: string | null;
  memberNumber?: string | null;
}

export function getFacilityMembers(facilityId: string) {
  return api.get<{ success: boolean; members: AdminMemberRow[] }>(`/api/members/${facilityId}`);
}

export function updateMember(
  facilityId: string,
  userId: string,
  updates: Partial<{
    status: string;
    suspendedUntil: string | null;
    membershipType: string;
    memberNumber: string | null;
  }>
) {
  return api.patch<{ success: boolean; member: AdminMemberRow; message?: string }>(
    `/api/members/${facilityId}/${userId}`,
    updates
  );
}

export function setMemberAdmin(facilityId: string, userId: string, isAdmin: boolean) {
  return api.put<{ success: boolean; member: AdminMemberRow; message?: string }>(
    `/api/members/${facilityId}/${userId}/admin`,
    { isAdmin }
  );
}

export function setMemberSubAdmin(facilityId: string, userId: string, isSubAdmin: boolean) {
  return api.put<{ success: boolean; member: AdminMemberRow; message?: string }>(
    `/api/members/${facilityId}/${userId}/sub-admin`,
    { isSubAdmin }
  );
}

export function setMemberViewOnly(facilityId: string, userId: string, isViewOnly: boolean) {
  return api.put<{ success: boolean; member: AdminMemberRow; message?: string }>(
    `/api/members/${facilityId}/${userId}/view-only`,
    { isViewOnly }
  );
}

export function removeMember(facilityId: string, userId: string) {
  return api.delete(`/api/members/${facilityId}/${userId}`);
}

export function setMemberPaymentLockout(facilityId: string, userId: string, isPaymentLocked: boolean) {
  return api.put(`/api/members/${facilityId}/${userId}/payment-lockout`, { isPaymentLocked });
}

export function createLockoutPayment(
  facilityId: string,
  userId: string,
  amountCents: number,
  description: string
) {
  return api.post(`/api/members/${facilityId}/${userId}/lockout-payment`, {
    amountCents,
    description,
  });
}

// ── Strikes ──

export type StrikeType = 'no_show' | 'late_cancel' | 'manual';

export interface AdminStrikeRow {
  id: string;
  user_id: string;
  facility_id: string;
  strike_type: StrikeType;
  strike_reason: string | null;
  issued_at: string;
  revoked: boolean;
  revoked_at: string | null;
  revoke_reason: string | null;
}

export function getStrikesForUser(facilityId: string, userId: string) {
  return api.get<{ success: boolean; strikes: AdminStrikeRow[] }>(
    `/api/strikes/facility/${facilityId}?userId=${userId}`
  );
}

export function issueStrike(
  facilityId: string,
  userId: string,
  strikeType: StrikeType,
  strikeReason: string
) {
  return api.post(`/api/strikes`, { facilityId, userId, strikeType, strikeReason });
}

export function revokeStrike(strikeId: string, revokeReason: string) {
  return api.post(`/api/strikes/${strikeId}/revoke`, { revokeReason });
}

// ── Courts & schedule ──

export interface AdminCourtRow {
  id: string;
  facilityId: string;
  name: string;
  courtNumber: number;
  surfaceType?: string;
  courtType?: string;
  isIndoor: boolean;
  hasLights: boolean;
  isWalkUp: boolean;
  status: 'available' | 'maintenance' | 'closed' | string;
  isAdminOnly?: boolean;
  /** Set on the halves of a split court. */
  parentCourtId?: string | null;
  isSplitCourt?: boolean;
  splitConfiguration?: unknown;
  requirePayment?: boolean;
  bookingAmountCents?: number | null;
  billingMode?: 'hourly' | 'daily' | string | null;
  dailyRateCents?: number | null;
  guestFeeCents?: number | null;
  ballMachineFeeCents?: number | null;
}

export function getFacilityCourts(facilityId: string) {
  return api.get<AdminCourtRow[] | { courts: AdminCourtRow[] }>(
    `/api/facilities/${facilityId}/courts`
  );
}

export interface CreateCourtInput {
  name: string;
  courtNumber: number;
  surfaceType: string;
  courtType: string;
  isIndoor: boolean;
  hasLights: boolean;
  isWalkUp: boolean;
  isAdminOnly?: boolean;
  /** Send `false` to remove a split, or `true` together with splitConfig. Omit to leave the split alone. */
  canSplit?: boolean;
  splitConfig?: { splitNames: string[]; splitType: 'Tennis' | 'Pickleball' };
  requirePayment?: boolean;
  bookingFeeDollars?: string;
  billingMode?: 'hourly' | 'daily';
  dailyRateDollars?: string;
  guestFeeDollars?: string;
  ballMachineFeeDollars?: string;
}

export function createCourt(facilityId: string, input: CreateCourtInput) {
  return api.post<{
    success: boolean;
    requiresPayment?: boolean;
    data?: { court?: AdminCourtRow; checkoutUrl?: string };
    error?: string;
  }>(`/api/admin/courts/${facilityId}`, input);
}

export function updateCourt(courtId: string, updates: Partial<CreateCourtInput & { status: string }>) {
  return api.patch<{ success: boolean; data: { court: AdminCourtRow } }>(
    `/api/admin/courts/${courtId}`,
    updates
  );
}

/** Web's bulk edit and "Set fees for all": the same change applied to every listed court. Omitted keys are left alone. */
export interface BulkCourtUpdates {
  surfaceType?: string;
  courtType?: string;
  isIndoor?: boolean;
  hasLights?: boolean;
  status?: string;
  requirePayment?: boolean;
  bookingAmountCents?: number | null;
  guestFeeCents?: number | null;
  ballMachineFeeCents?: number | null;
}
export function bulkUpdateCourts(courtIds: string[], updates: BulkCourtUpdates) {
  return api.patch<{ success: boolean; data: { updatedCount: number } }>(`/api/admin/courts/bulk-update`, { courtIds, updates });
}

export function deleteCourt(courtId: string) {
  return api.delete(`/api/admin/courts/${courtId}`);
}

export interface CourtScheduleDay {
  day_of_week: number;
  is_open: boolean;
  open_time: string;
  close_time: string;
}

export function getCourtSchedule(courtId: string) {
  return api.get<{ success: boolean; schedule: CourtScheduleDay[]; isDefault: boolean }>(
    `/api/court-config/${courtId}/schedule`
  );
}

export function updateCourtSchedule(courtId: string, schedule: CourtScheduleDay[]) {
  return api.put<{ success: boolean; schedule: CourtScheduleDay[] }>(
    `/api/court-config/${courtId}/schedule`,
    { schedule }
  );
}

// ── Blackouts ──

export interface AdminBlackoutRow {
  id: string;
  court_id: string | null;
  court_name?: string | null;
  /** Two or more chosen courts (court_id is then null), with their names. */
  court_ids?: string[] | null;
  court_names?: string[] | null;
  facility_id: string;
  blackout_type: string;
  title: string;
  description?: string | null;
  start_datetime: string;
  end_datetime: string;
}

export function getFacilityBlackouts(facilityId: string) {
  return api.get<{ success: boolean; blackouts: AdminBlackoutRow[] }>(
    `/api/court-config/facility/${facilityId}/blackouts`
  );
}

export function createBlackout(input: {
  /** The courts to close; empty means every court. */
  courtIds: string[];
  facilityId: string;
  blackoutType: string;
  title: string;
  description?: string;
  startDatetime: string;
  endDatetime: string;
}) {
  return api.post<{ success: boolean; blackout: AdminBlackoutRow }>(
    `/api/court-config/blackouts`,
    input
  );
}

export function updateBlackout(
  blackoutId: string,
  input: { courtIds: string[]; blackoutType: string; title: string; description: string; startDatetime: string; endDatetime: string }
) {
  return api.put<{ success: boolean; blackout: AdminBlackoutRow }>(`/api/court-config/blackouts/${blackoutId}`, input);
}

export function deleteBlackout(blackoutId: string) {
  return api.delete(`/api/court-config/blackouts/${blackoutId}`);
}

// ── Communication ──

/**
 * Starts a background send and returns right away; poll getEmailBlastJob for progress.
 * `duplicate` means the same message went out recently and nothing new was sent —
 * pass allowDuplicate to resend anyway.
 */
export function sendEmailBlast(
  facilityId: string,
  subject: string,
  message: string,
  recipientFilter: string,
  allowDuplicate = false
) {
  return api.post<{ success: boolean; data: { job: EmailBlastJob; duplicate: boolean } }>(
    `/api/admin/email-blast/${facilityId}`,
    { subject, message, recipientFilter, allowDuplicate }
  );
}

export function getEmailBlastJob(facilityId: string, jobId: string) {
  return api.get<{ success: boolean; data: { job: EmailBlastJob } }>(
    `/api/admin/email-blast/${facilityId}/jobs/${jobId}`
  );
}

export function getLatestEmailBlast(facilityId: string) {
  return api.get<{ success: boolean; data: { job: EmailBlastJob | null } }>(
    `/api/admin/email-blast/${facilityId}/latest`
  );
}

// ── Member Payments admin (web's AdminMemberPayments: PaymentsTab + BillingTab) ──

export type PaymentCategory = 'BALL_MACHINE' | 'CLINIC' | 'DRILL' | 'DUES' | 'OTHER';

export interface AdminPaymentItem {
  id: string;
  clubId: string;
  name: string;
  description?: string | null;
  amountCents: number;
  category: PaymentCategory;
  isRecurring: boolean;
  recurringInterval?: 'month' | 'year' | null;
  isActive: boolean;
}

export interface ClubPaymentRow {
  id: string;
  source?: 'connect' | 'settlement' | 'annual_fee' | 'pro_shop' | string;
  memberName?: string | null;
  memberEmail?: string | null;
  itemName?: string | null;
  amountCents: number;
  platformFeeCents?: number | null;
  status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED' | string;
  refundable?: boolean;
  paidAt?: string | null;
  createdAt: string;
}

export interface FacilitySubscription {
  planType?: string;
  status?: string;
  amountCents?: number;
  courtCount?: number;
  currentPeriodEnd?: string | null;
  billingPeriodEnd?: string | null;
  cancelAtPeriodEnd?: boolean;
}

export function getStripeConnectStatus(clubId: string) {
  return api.get(`/api/stripe/connect/status?clubId=${encodeURIComponent(clubId)}`);
}

/** `{ success, data: { url } }` — open in the browser to onboard or update Stripe details. */
export function startStripeOnboarding(clubId: string) {
  return api.get(`/api/stripe/connect?clubId=${encodeURIComponent(clubId)}&format=json`);
}

export function listPaymentItems(clubId: string) {
  return api.get<{ success: boolean; data: AdminPaymentItem[] }>(`/api/payment-items/club/${encodeURIComponent(clubId)}`);
}

export function createPaymentItem(data: {
  clubId: string;
  name: string;
  description?: string;
  amountCents: number;
  category: PaymentCategory;
  isRecurring?: boolean;
  recurringInterval?: 'month' | 'year' | null;
}) {
  return api.post('/api/payment-items', data);
}

export function updatePaymentItem(id: string, data: Partial<Omit<AdminPaymentItem, 'id' | 'clubId'>>) {
  return api.put(`/api/payment-items/${encodeURIComponent(id)}`, data);
}

export function getClubPaymentHistory(clubId: string) {
  return api.get(`/api/payments/history?clubId=${encodeURIComponent(clubId)}`);
}

export function refundConnectPayment(connectPaymentId: string) {
  return api.post(`/api/payments/${encodeURIComponent(connectPaymentId)}/refund`, {});
}

export function getFacilitySubscription(facilityId: string) {
  return api.get(`/api/payments/subscription/${facilityId}`);
}

export function getFacilityBillingHistory(facilityId: string) {
  return api.get(`/api/payments/history/${facilityId}`);
}

export function createBillingPortalSession(facilityId: string, returnUrl: string) {
  return api.post('/api/payments/portal-session', { facilityId, returnUrl });
}

export function createFacilityCheckout(facilityId: string, returnUrl: string) {
  return api.post('/api/payments/facility-checkout', { facilityId, returnUrl });
}

export function cancelFacilitySubscription(facilityId: string) {
  return api.post('/api/payments/cancel-subscription', { facilityId });
}

// ── Court waivers + bulk add (web CourtManagement / CourtWaiverSection) ──
export function getCourtWaiver(courtId: string) {
  return api.get(`/api/admin/courts/${courtId}/waiver`);
}
export function publishCourtWaiver(courtId: string, contentHtml: string) {
  return api.put(`/api/admin/courts/${courtId}/waiver`, { contentHtml });
}
export function removeCourtWaiver(courtId: string) {
  return api.delete(`/api/admin/courts/${courtId}/waiver`);
}
export function getCourtWaiverAcceptance(courtId: string) {
  return api.get(`/api/admin/courts/${courtId}/waiver/acceptance`);
}
export function bulkAddCourts(
  facilityId: string,
  input: { count: number; startingNumber: number } & Partial<CreateCourtInput>
) {
  return api.post(`/api/admin/courts/${facilityId}/bulk`, input);
}

// ── Facility details + locations (web FacilityManagement > Details) ──
export interface FacilityContact {
  name?: string;
  email?: string;
  phone?: string;
}
export interface AdminFacilityDetails {
  id: string;
  name: string;
  type?: string | null;
  facilityType?: string | null;
  description?: string | null;
  primaryLocationLabel?: string | null;
  streetAddress?: string | null;
  city?: string | null;
  state?: string | null;
  zipCode?: string | null;
  phone?: string | null;
  email?: string | null;
  timezone?: string | null;
  logoUrl?: string | null;
  primaryContact?: FacilityContact | null;
  secondaryContacts?: FacilityContact[] | null;
  /** Per-day { open, close, closed }; changing it rewrites every court's schedule. */
  operatingHours?: Record<string, { open: string; close: string; closed: boolean }>;
}
export function getFacilityDetails(facilityId: string) {
  return api.get(`/api/facilities/${facilityId}`);
}
export function updateFacilityDetails(facilityId: string, data: Partial<AdminFacilityDetails>) {
  return api.patch(`/api/admin/facilities/${facilityId}`, data);
}
export interface FacilityLocationRow {
  id: string;
  locationName?: string;
  streetAddress?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  phone?: string | null;
}
export function listFacilityLocations(facilityId: string) {
  return api.get(`/api/facility-locations/${facilityId}`);
}
export function createFacilityLocation(facilityId: string, data: Omit<FacilityLocationRow, 'id'>) {
  return api.post(`/api/facility-locations/${facilityId}`, data);
}
export function updateFacilityLocation(facilityId: string, locationId: string, data: Omit<FacilityLocationRow, 'id'>) {
  return api.patch(`/api/facility-locations/${facilityId}/${locationId}`, data);
}
export function deleteFacilityLocation(facilityId: string, locationId: string) {
  return api.delete(`/api/facility-locations/${facilityId}/${locationId}`);
}

// ── Reports (web AdminReports) ──
export interface TransactionRow {
  id: string;
  date: string;
  member_name: string | null;
  member_email: string | null;
  type: string;
  description: string;
  amount_cents: number;
  status: string;
}
export function getTransactionReport(facilityId: string, params: { start: string; end: string; type: string }) {
  const qs = new URLSearchParams({ start: params.start, end: params.end, type: params.type }).toString();
  return api.get(`/api/reports/transactions/${facilityId}?${qs}`);
}

// ── Ball machine admin (web BallMachineAdmin) ──
export interface BallMachineRow {
  id: string;
  name: string;
  accessCode: string | null;
  instructions: string | null;
  hourlyFeeCents: number | null;
  machineCount: number;
  isActive: boolean;
  sortOrder: number;
}
export interface BallMachineProduct {
  id: string;
  machineId: string | null;
  durationMonths: number;
  priceCents: number;
  isActive: boolean;
}
export interface BallMachinePassHolder {
  id: string;
  userId: string;
  machineId: string | null;
  machineName: string | null;
  fullName: string;
  email: string;
  durationMonths: number;
  priceCentsAtPurchase: number;
  expiresAt: string;
  status: string;
  grantedBy: string | null;
}
export const ballMachineAdmin = {
  machines: (f: string) => api.get(`/api/ball-machine/admin/machines/${f}`),
  createMachine: (f: string, body: { name: string; accessCode?: string; instructions?: string; hourlyFeeCents?: number | null; machineCount?: number }) =>
    api.post(`/api/ball-machine/admin/machines/${f}`, body),
  updateMachine: (f: string, id: string, body: Partial<{ name: string; accessCode: string; instructions: string; hourlyFeeCents: number | null; machineCount: number; isActive: boolean }>) =>
    api.put(`/api/ball-machine/admin/machines/${f}/${id}`, body),
  deactivateMachine: (f: string, id: string) => api.delete(`/api/ball-machine/admin/machines/${f}/${id}`),
  reorderMachines: (f: string, machineIds: string[]) => api.put(`/api/ball-machine/admin/machines/${f}/reorder`, { machineIds }),
  products: (f: string) => api.get(`/api/ball-machine/admin/products/${f}`),
  updateProducts: (f: string, products: Array<{ machineId: string | null; durationMonths: number; priceCents: number; isActive: boolean }>) =>
    api.put(`/api/ball-machine/admin/products/${f}`, { products }),
  passes: (f: string) => api.get(`/api/ball-machine/admin/passes/${f}`),
  grantPass: (f: string, userId: string, machineId: string | null, durationMonths: number) =>
    api.post(`/api/ball-machine/admin/passes/${f}`, { userId, machineId, durationMonths }),
  revokePass: (f: string, passId: string) => api.delete(`/api/ball-machine/admin/passes/${f}/${passId}`),
};

// ── Booking rules (web FacilityRulesTab) ──
export interface RuleDefinitionRow {
  id: string;
  rule_code: string;
  rule_category: string;
  rule_name: string;
  description?: string | null;
  default_config?: Record<string, unknown> | null;
  config_schema?: Record<string, unknown> | null;
  evaluation_order?: number;
}
export interface FacilityRuleRow extends RuleDefinitionRow {
  rule_definition_id: string;
  rule_config?: Record<string, unknown> | null;
  is_enabled: boolean;
}
export const rulesAdmin = {
  definitions: () => api.get('/api/rules/definitions'),
  facilityRules: (f: string) => api.get(`/api/rules/facility/${f}`),
  setRule: (f: string, ruleCode: string, body: { ruleConfig?: Record<string, unknown>; isEnabled: boolean }) =>
    api.put(`/api/rules/facility/${f}/${ruleCode}`, body),
  enableAll: (f: string) => api.post(`/api/rules/facility/${f}/enable-all`, {}),
  disableAll: (f: string) => api.post(`/api/rules/facility/${f}/disable-all`, {}),
  splitPayments: (f: string) => api.get(`/api/rules/facility/${f}/split-court-payments`),
  setSplitPayments: (f: string, enabled: boolean) => api.put(`/api/rules/facility/${f}/split-court-payments`, { enabled }),
};

// ── Annual fees (web AnnualFeesAdmin) ──
export interface AnnualFeeTier { id: string; name: string; amountCents: number; description?: string | null; isActive?: boolean }
export interface AnnualFeeMember { userId: string; fullName: string; email?: string; tierId?: string | null; hasSavedCard?: boolean; cardBrand?: string | null; cardLast4?: string | null }
export const annualFeesAdmin = {
  config: (f: string) => api.get(`/api/annual-fees/config/${f}`),
  setConfig: (f: string, billingMonth: number, billingDay: number) => api.put(`/api/annual-fees/config/${f}`, { billingMonth, billingDay }),
  tiers: (f: string) => api.get(`/api/annual-fees/tiers/${f}`),
  createTier: (f: string, body: { name: string; amountCents: number; description?: string }) => api.post(`/api/annual-fees/tiers/${f}`, body),
  updateTier: (f: string, id: string, body: Partial<{ name: string; amountCents: number; description: string; isActive: boolean }>) => api.patch(`/api/annual-fees/tiers/${f}/${id}`, body),
  deleteTier: (f: string, id: string) => api.delete(`/api/annual-fees/tiers/${f}/${id}`),
  members: (f: string) => api.get(`/api/annual-fees/members/${f}`),
  setMemberTier: (f: string, userId: string, tierId: string | null) => api.patch(`/api/annual-fees/members/${f}/${userId}/tier`, { tierId }),
  preview: (f: string) => api.get(`/api/annual-fees/billing/preview/${f}`),
  run: (f: string) => api.post(`/api/annual-fees/billing/run/${f}`, {}),
  history: (f: string) => api.get(`/api/annual-fees/billing/history/${f}`),
  runRecords: (f: string, runId: string) => api.get(`/api/annual-fees/billing/runs/${runId}/${f}`),
};

// ── Pro Shop admin (web ProShopAdmin) ──
export interface ProShopAdminProduct { id: string; name: string; description?: string | null; category: string; price_cents: number; stock_quantity: number | null; image_data?: string | null; is_active: boolean }
export interface ProShopAdminOrder { id: string; status: string; total_cents: number; created_at: string; member_name?: string | null; member_email?: string | null; is_guest?: boolean; guest_name?: string | null; items?: Array<{ name: string; quantity: number; price_cents: number }> }
export interface ProShopTabRow { user_id: string; member_name: string; member_email?: string; has_card: boolean; unbilled_cents: number }
export interface ProShopMemberRow { id: string; full_name: string; email?: string; has_card: boolean }
export type ProShopProductInput = { name: string; description?: string; category: string; price_cents: number; stock_quantity: number | null; image_data?: string | null; is_active: boolean };
export const proShopAdmin = {
  products: (f: string) => api.get(`/api/pro-shop/admin/products/${f}`),
  createProduct: (f: string, body: ProShopProductInput) => api.post(`/api/pro-shop/admin/products/${f}`, body),
  updateProduct: (productId: string, body: Partial<ProShopProductInput>) => api.patch(`/api/pro-shop/admin/products/${productId}`, body),
  deleteProduct: (productId: string) => api.delete(`/api/pro-shop/admin/products/${productId}`),
  orders: (f: string) => api.get(`/api/pro-shop/admin/orders/${f}`),
  settings: (f: string) => api.get(`/api/pro-shop/admin/settings/${f}`),
  updateSettings: (f: string, body: { tab_billing_day?: number; require_card?: boolean }) => api.patch(`/api/pro-shop/admin/settings/${f}`, body),
  members: (f: string) => api.get(`/api/pro-shop/admin/members/${f}`),
  assign: (f: string, mode: 'charge' | 'tab' | 'cash', user_id: string, items: { product_id: string; quantity: number }[]) =>
    api.post(`/api/pro-shop/admin/assign/${mode}/${f}`, { user_id, items }),
  guestSale: (f: string, body: { guest_name: string; guest_email: string | null; items: { product_id: string; quantity: number }[]; payment_mode: 'cash' | 'stripe' }) =>
    api.post(`/api/pro-shop/admin/guest-sale/${f}`, body),
  tabs: (f: string) => api.get(`/api/pro-shop/admin/tabs/${f}`),
  billTab: (f: string, userId: string) => api.post(`/api/pro-shop/admin/bill-tab/${f}/${userId}`, {}),
  billAll: (f: string) => api.post(`/api/pro-shop/admin/bill-all/${f}`, {}),
};

// ── Club policies: general rules, terms, address whitelist, email templates (web C3d) ──
export interface PolicyVersion { versionNumber: number; contentHtml: string; publishedAt: string; requiredReviewSeconds?: number }
export interface PolicyDoc { currentVersion: PolicyVersion | null; versions: PolicyVersion[] }
export interface PolicyAcceptance { currentVersion?: PolicyVersion | null; accepted: Array<{ userId: string; fullName: string; acceptedAt?: string }>; notAccepted: Array<{ userId: string; fullName: string }> }
export interface WhitelistRow { id: string; address: string; lastName?: string | null; email?: string | null; accountsLimit: number; setupInviteSentAt?: string | null; setupInviteAcceptedAt?: string | null }
export interface EmailTemplateRow { id: string | null; templateType: string; subject: string; bodyHtml: string; isCustom: boolean; label: string; description?: string; availableVariables?: string[]; bodyFormat?: 'html' | 'text' }
export const policiesAdmin = {
  generalRules: (f: string) => api.get(`/api/admin/general-rules/${f}`),
  publishGeneralRules: (f: string, contentHtml: string) => api.put(`/api/admin/general-rules/${f}`, { contentHtml }),
  generalRulesAcceptance: (f: string) => api.get(`/api/admin/general-rules/${f}/acceptance`),
  terms: (f: string) => api.get(`/api/admin/terms/${f}`),
  publishTerms: (f: string, contentHtml: string, requiredReviewSeconds: number) => api.put(`/api/admin/terms/${f}`, { contentHtml, requiredReviewSeconds }),
  termsAcceptance: (f: string) => api.get(`/api/admin/terms/${f}/acceptance`),
  whitelist: (f: string) => api.get(`/api/address-whitelist/${f}`),
  addWhitelist: (f: string, body: { address: string; lastName?: string; email?: string; accountsLimit: number }) => api.post(`/api/address-whitelist/${f}`, body),
  bulkWhitelist: (f: string, addresses: Array<{ address: string; lastName?: string; email?: string; accountsLimit?: number }>) => api.post(`/api/address-whitelist/${f}/bulk`, { addresses }),
  resendPendingInvites: (f: string) => api.post(`/api/address-whitelist/${f}/resend-pending`, {}),
  updateWhitelist: (f: string, id: string, body: { accountsLimit?: number; email?: string }) => api.patch(`/api/address-whitelist/${f}/${id}`, body),
  removeWhitelist: (f: string, id: string) => api.delete(`/api/address-whitelist/${f}/${id}`),
  emailTemplates: (f: string) => api.get(`/api/admin/email-templates/${f}`),
  saveEmailTemplate: (f: string, templateType: string, body: { subject: string; bodyHtml: string }) => api.put(`/api/admin/email-templates/${f}/${templateType}`, body),
  resetEmailTemplate: (f: string, templateType: string) => api.delete(`/api/admin/email-templates/${f}/${templateType}`),
  pickleballGateCode: (f: string) => api.get(`/api/admin/pickleball-gate-code/${f}`),
  savePickleballGateCode: (f: string, gateCode: string | null) => api.put(`/api/admin/pickleball-gate-code/${f}`, { gateCode }),
};
