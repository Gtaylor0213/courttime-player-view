/**
 * API Client
 * Frontend utility for calling backend API
 */

import {
  buildApiRequest,
  unwrapApiPayload,
  extractBulletinPosts,
  parseApiBoolean,
  isStripeConnectReadyFromResponse,
  normalizeBookingCreateResponse,
  normalizeCourtAddResponse,
  type ApiResponse as SharedApiResponse,
} from '../../shared/api/core';
import { isSessionAuthError } from '../../shared/utils/sessionAuth';
import type { BookingWindowInfo } from '../../shared/utils/bookingWindow';
import type { EmailBlastJob } from '../../shared/types';

export {
  unwrapApiPayload,
  extractBulletinPosts,
  parseApiBoolean,
  isStripeConnectReadyFromResponse,
  normalizeBookingCreateResponse,
  normalizeCourtAddResponse,
};

// Dev: always same-origin so Vite can proxy `/api` (ignores stray VITE_API_BASE_URL in .env).
// Production: same-origin by default, or set VITE_API_BASE_URL at build time if API is on another host.
const API_BASE_URL = import.meta.env.DEV
  ? ''
  : (import.meta.env.VITE_API_BASE_URL ?? '');

export type ApiResponse<T = any> = SharedApiResponse<T>;

export interface RecurringSeriesConflict {
  courtId: string;
  courtName: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
}

/** How far a series edit or cancellation reaches. */
export type BookingSeriesScope = 'instance' | 'following' | 'all';

/** Everything the create form collects -- and so everything the edit form offers. */
export interface BookingSeriesRule {
  userId: string;
  courtIds: string[];
  /** 0=Sunday..6=Saturday. */
  weekdays: number[];
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  walkInName?: string | null;
  bookingType?: string | null;
  notes?: string | null;
  maxPlayers?: number | null;
}

export interface BookingSeriesInstance {
  id: string;
  courtId: string;
  courtName?: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  status: string;
}

export interface BookingSeriesDetail {
  id: string;
  facilityId: string;
  createdBy: string;
  status: 'active' | 'cancelled';
  rule: BookingSeriesRule;
  ownerName?: string | null;
  bookedByStaffId?: string | null;
  instances: BookingSeriesInstance[];
}

export interface BookingSeriesWriteResult {
  seriesId?: string;
  /** Set when a 'following' edit split the series. */
  newSeriesId?: string;
  created?: number;
  updated?: number;
  cancelled?: number;
  skippedPast?: number;
  conflicts?: RecurringSeriesConflict[];
}

export interface TermsAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  dataUrl: string;
}

const _rawApiRequest = buildApiRequest({
  baseUrl: API_BASE_URL,
  getToken: () => localStorage.getItem('auth_token'),
});

let sessionExpiryNotified = false;

export function resetSessionExpiryNotification() {
  sessionExpiryNotified = false;
}

function notifySessionExpired() {
  if (!localStorage.getItem('auth_token') || sessionExpiryNotified) return;
  sessionExpiryNotified = true;
  localStorage.removeItem('auth_token');
  window.dispatchEvent(new CustomEvent('auth-session-expired'));
}

// Intercept payment_locked (402) responses and broadcast to the UI so it can redirect.
function apiRequest<T = unknown>(endpoint: string, options?: RequestInit) {
  return _rawApiRequest<T>(endpoint, options).then((result) => {
    if (!result.success && (result as any).error === 'payment_locked') {
      window.dispatchEvent(new CustomEvent('payment-locked', { detail: (result as any).lockout }));
    }
    if (!result.success && isSessionAuthError(result.error)) {
      notifySessionExpired();
    }
    return result;
  });
}

// Auth API
export const authApi = {
  getSetupInvite: async (token: string) => {
    return apiRequest(`/api/auth/setup-invite/${encodeURIComponent(token)}`);
  },

  register: async (data: {
    email: string;
    password: string;
    fullName: string;
    userType?: string;
    selectedFacilities?: string[];
    setupToken?: string;
    phone?: string;
    streetAddress?: string;
    city?: string;
    state?: string;
    zipCode?: string;
    skillLevel?: string;
    ustaRating?: string;
    bio?: string;
    profilePicture?: string;
    notificationPreferences?: {
      emailBookingConfirmations?: boolean;
      smsReminders?: boolean;
      promotionalEmails?: boolean;
      weeklyDigest?: boolean;
      maintenanceUpdates?: boolean;
    };
  }) => {
    return apiRequest('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  login: async (email: string, password: string, setupToken?: string) => {
    return apiRequest('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, setupToken }),
    });
  },

  addFacility: async (userId: string, facilityId: string, membershipType?: string) => {
    return apiRequest('/api/auth/add-facility', {
      method: 'POST',
      body: JSON.stringify({ userId, facilityId, membershipType }),
    });
  },

  getMe: async () => {
    return apiRequest('/api/auth/me');
  },

  getTermsStatus: async () => {
    return apiRequest('/api/auth/terms/status');
  },

  acceptTerms: async (facilityId: string) => {
    return apiRequest('/api/auth/terms/accept', {
      method: 'POST',
      body: JSON.stringify({ facilityId }),
    });
  },

  getGeneralRulesStatus: async () => {
    return apiRequest('/api/auth/general-rules/status');
  },

  acceptGeneralRules: async (facilityId: string) => {
    return apiRequest('/api/auth/general-rules/accept', {
      method: 'POST',
      body: JSON.stringify({ facilityId }),
    });
  },

  forgotPassword: async (email: string) => {
    return apiRequest('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },

  validateResetToken: async (token: string) => {
    return apiRequest(`/api/auth/validate-reset-token?token=${encodeURIComponent(token)}`);
  },

  resetPassword: async (token: string, password: string) => {
    return apiRequest('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, password }),
    });
  },
};

// Facilities API
export const facilitiesApi = {
  getAll: async () => {
    return apiRequest('/api/facilities');
  },

  search: async (query: string) => {
    return apiRequest(`/api/facilities/search?q=${encodeURIComponent(query)}`);
  },

  getById: async (id: string) => {
    return apiRequest(`/api/facilities/${id}`);
  },

  getCourts: async (id: string) => {
    return apiRequest(`/api/facilities/${id}/courts`);
  },

  getTerms: async (id: string) => {
    return apiRequest(`/api/facilities/${id}/terms`);
  },

  getStats: async () => {
    return apiRequest('/api/facilities/stats');
  },

  register: async (data: {
    // Super Admin Account (if creating new user)
    adminEmail?: string;
    adminPassword?: string;
    adminFullName?: string;

    // Facility Information
    facilityName: string;
    facilityType: string;
    primaryLocationLabel?: string;
    streetAddress: string;
    city: string;
    state: string;
    zipCode: string;
    phone: string;
    email: string;
    contactName: string;
    description?: string;
    facilityImage?: string;

    // Contacts
    primaryContact?: {
      name: string;
      email?: string;
      phone?: string;
    };
    secondaryContacts?: Array<{
      name: string;
      email?: string;
      phone?: string;
    }>;
    secondaryLocations?: Array<{
      locationName: string;
      streetAddress: string;
      city: string;
      state: string;
      zipCode: string;
      phone?: string;
    }>;

    // Operating Hours
    operatingHours: Record<string, { open: string; close: string; closed?: boolean }>;
    timezone?: string;

    // Facility Rules
    generalRules: string;
    bookingRules?: Record<string, any>;
    termsAndConditions?: string;
    termsAttachments?: TermsAttachment[];
    requiredReviewSeconds?: number;

    // Restriction settings
    restrictionType: 'account' | 'address';
    maxBookingsPerWeek: string;
    maxBookingDurationHours: string;
    advanceBookingDays: string;

    // Admin restrictions (optional, if different from regular members)
    restrictionsApplyToAdmins?: boolean;
    adminRestrictions?: {
      maxBookingsPerWeek: number;
      maxBookingDurationHours: number;
      advanceBookingDays: number;
    };

    // Peak hours policy (optional) - with slot definitions and selected days
    peakHoursPolicy?: {
      enabled: boolean;
      applyToAdmins: boolean;
      timeSlots: Array<{
        id: string;
        startTime: string;
        endTime: string;
        days: number[];
        appliesToAllCourts?: boolean;
        selectedCourtIds?: string[];
        rules?: {
          maxBookingsPerDay?: number;
          maxBookingsPerWeek?: number;
          maxBookingsPerWeekHousehold?: number;
          maxDurationHours?: number;
        };
      }>;
      maxBookingsPerWeek?: number; // legacy
      maxDurationHours?: number; // legacy
    };

    // Weekend policy (optional)
    weekendPolicy?: {
      enabled: boolean;
      applyToAdmins: boolean;
      maxBookingsPerWeekend: number;
      maxDurationHours: number;
      advanceBookingDays: number;
    };

    // Courts
    courts: Array<{
      name: string;
      courtNumber: number;
      surfaceType: string;
      courtType: string;
      isIndoor: boolean;
      hasLights: boolean;
      isWalkUp?: boolean;
      isAdminOnly?: boolean;
      canSplit?: boolean;
      splitConfig?: {
        splitNames: string[];
        splitType: string;
      };
      operatingSchedule?: Array<{
        day_of_week: number;
        is_open: boolean;
        open_time: string;
        close_time: string;
      }>;
    }>;

    // Admin Invites
    adminInvites?: Array<{ email: string }>;

    // Address Whitelist
    hoaAddresses?: Array<{ streetAddress: string; city?: string; state?: string; zipCode?: string; householdName?: string }>;

    // Rules engine configs
    ruleConfigs?: Array<{
      ruleCode: string;
      isEnabled: boolean;
      ruleConfig: Record<string, any>;
    }>;

    // Admin profile fields
    adminProfilePicture?: string;
    adminSkillLevel?: string;
    adminUstaRating?: string;
    adminBio?: string;

    // Existing user ID (if already logged in)
    existingUserId?: string;
  }) => {
    return apiRequest('/api/facilities/register', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },
};

// Users API
export const usersApi = {
  getById: async (id: string) => {
    return apiRequest(`/api/users/${id}`);
  },

  getWithMemberships: async (id: string) => {
    return apiRequest(`/api/users/${id}/memberships`);
  },

  updateProfile: async (id: string, updates: any) => {
    return apiRequest(`/api/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  deleteAccount: async () => {
    return apiRequest('/api/users/me', {
      method: 'DELETE',
    });
  },
};

// Members API
export const membersApi = {
  getFacilityMembers: async (facilityId: string, search?: string) => {
    const searchParam = search ? `?search=${encodeURIComponent(search)}` : '';
    return apiRequest(`/api/members/${facilityId}${searchParam}`);
  },

  getMemberDetails: async (facilityId: string, userId: string) => {
    return apiRequest(`/api/members/${facilityId}/${userId}`);
  },

  updateMember: async (facilityId: string, userId: string, updates: {
    membershipType?: string;
    status?: 'active' | 'pending' | 'expired' | 'suspended';
    isFacilityAdmin?: boolean;
    isSubAdmin?: boolean;
    isViewOnly?: boolean;
    endDate?: string;
    suspendedUntil?: string | null;
    memberNumber?: string | null;
  }) => {
    return apiRequest(`/api/members/${facilityId}/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  removeMember: async (facilityId: string, userId: string) => {
    return apiRequest(`/api/members/${facilityId}/${userId}`, {
      method: 'DELETE',
    });
  },

  addMember: async (facilityId: string, data: {
    userId: string;
    membershipType?: string;
    isFacilityAdmin?: boolean;
  }) => {
    return apiRequest(`/api/members/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  setAdmin: async (facilityId: string, userId: string, isAdmin: boolean) => {
    return apiRequest(`/api/members/${facilityId}/${userId}/admin`, {
      method: 'PUT',
      body: JSON.stringify({ isAdmin }),
    });
  },

  setSubAdmin: async (facilityId: string, userId: string, isSubAdmin: boolean) => {
    return apiRequest(`/api/members/${facilityId}/${userId}/sub-admin`, {
      method: 'PUT',
      body: JSON.stringify({ isSubAdmin }),
    });
  },

  setViewOnly: async (facilityId: string, userId: string, isViewOnly: boolean) => {
    return apiRequest(`/api/members/${facilityId}/${userId}/view-only`, {
      method: 'PUT',
      body: JSON.stringify({ isViewOnly }),
    });
  },

  setPaymentLockout: async (facilityId: string, userId: string, isPaymentLocked: boolean) => {
    return apiRequest(`/api/members/${facilityId}/${userId}/payment-lockout`, {
      method: 'PUT',
      body: JSON.stringify({ isPaymentLocked }),
    });
  },

  createLockoutPayment: async (facilityId: string, userId: string, amountCents: number, description: string) => {
    return apiRequest(`/api/members/${facilityId}/${userId}/lockout-payment`, {
      method: 'POST',
      body: JSON.stringify({ amountCents, description }),
    });
  },

  getMyPaymentLockout: async () => {
    return apiRequest('/api/members/me/payment-lockout');
  },

  getLockoutInfo: async (facilityId: string) => {
    return apiRequest(`/api/members/${facilityId}/me/lockout-info`);
  },

  saveMyMemberNumber: async (facilityId: string, memberNumber: string) => {
    return apiRequest(`/api/members/${facilityId}/me/member-number`, {
      method: 'POST',
      body: JSON.stringify({ memberNumber }),
    });
  },

  getLockoutCheckoutUrl: async (
    facilityId: string,
    options?: { successUrl?: string; cancelUrl?: string }
  ) => {
    return apiRequest(`/api/members/${facilityId}/me/lockout-checkout`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
    });
  },

  confirmLockoutPayment: async (facilityId: string, sessionId: string) => {
    return apiRequest(`/api/members/${facilityId}/me/lockout-confirm`, {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    });
  },

  isAdmin: async (facilityId: string, userId: string) => {
    return apiRequest(`/api/members/${facilityId}/${userId}/is-admin`);
  },
};

// User preferences (notifications, etc.)
export const userPreferencesApi = {
  getNotifications: async () => {
    return apiRequest('/api/user-preferences/notifications');
  },

  updateNotifications: async (updates: Record<string, boolean>) => {
    return apiRequest('/api/user-preferences/notifications', {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },
};

// Player Profile API
export const playerProfileApi = {
  getProfile: async (userId: string) => {
    return apiRequest(`/api/player-profile/${userId}`);
  },

  updateProfile: async (userId: string, updates: {
    skillLevel?: string;
    ntrpRating?: number;
    playingHand?: string;
    playingStyle?: string;
    preferredCourtSurface?: string;
    bio?: string;
    profileImageUrl?: string;
    yearsPlaying?: number;
    streetAddress?: string;
    city?: string;
    state?: string;
    zipCode?: string;
  }) => {
    return apiRequest(`/api/player-profile/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  requestMembership: async (userId: string, facilityId: string, membershipType?: string, termsAccepted?: boolean) => {
    return apiRequest(`/api/player-profile/${userId}/request-membership`, {
      method: 'POST',
      body: JSON.stringify({ facilityId, membershipType, termsAccepted }),
    });
  },

  getBookings: async (userId: string, upcoming: boolean = true) => {
    return apiRequest(`/api/player-profile/${userId}/bookings?upcoming=${upcoming}`);
  },
};

// Hitting Partner API
export const hittingPartnerApi = {
  getAll: async () => {
    return apiRequest('/api/hitting-partner');
  },

  getByFacility: async (facilityId: string) => {
    return apiRequest(`/api/hitting-partner/facility/${facilityId}`);
  },

  getUserPosts: async (userId: string) => {
    return apiRequest(`/api/hitting-partner/user/${userId}`);
  },

  create: async (data: {
    userId: string;
    facilityId: string;
    skillLevel?: string;
    availability: string;
    playStyle: string[];
    description: string;
    expiresInDays: number;
  }) => {
    return apiRequest('/api/hitting-partner', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  update: async (postId: string, userId: string, updates: {
    availability?: string;
    playStyle?: string[];
    description?: string;
    skillLevel?: string;
    expiresInDays?: number;
  }) => {
    return apiRequest(`/api/hitting-partner/${postId}`, {
      method: 'PATCH',
      body: JSON.stringify({ userId, ...updates }),
    });
  },

  delete: async (postId: string, userId: string) => {
    return apiRequest(`/api/hitting-partner/${postId}?userId=${userId}`, {
      method: 'DELETE',
    });
  },
};

// Bulletin Board API
export const bulletinBoardApi = {
  getPosts: async (facilityId: string) => {
    return apiRequest(`/api/bulletin-board/${facilityId}`);
  },

  getPost: async (postId: string) => {
    const res = await apiRequest(`/api/bulletin-board/post/${postId}`);
    if (!res.success) return res;
    const payload =
      unwrapApiPayload<{ post?: Record<string, unknown> }>(res.data) ??
      (res.data as { post?: Record<string, unknown> } | undefined);
    return {
      ...res,
      post: payload?.post,
    };
  },

  create: async (data: {
    facilityId: string;
    authorId: string;
    title: string;
    content: string;
    category: string;
    isAdminPost?: boolean;
    expiresInDays?: number;
    expiresAfterEvent?: boolean;
    recurrence?: {
      frequency: 'daily' | 'weekly' | 'biweekly';
      endDate?: string;
      occurrenceCount?: number;
    };
    drillStartAt?: string;
    drillCourtId?: string;
    drillMaxParticipants?: number;
    minParticipants?: number;
    cancelIfMinNotMet?: boolean;
    drillGenderRestriction?: 'any' | 'male_only' | 'female_only';
    drillShowParticipants?: boolean;
    requirePayment?: boolean;
    signupAmountCents?: number;
    lessonType?: 'private_lesson' | 'group_clinic' | 'drill' | 'custom';
    lessonTypeLabel?: string;
  }) => {
    return apiRequest('/api/bulletin-board', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  update: async (postId: string, authorId: string, updates: {
    title?: string;
    content?: string;
    category?: string;
  }) => {
    return apiRequest(`/api/bulletin-board/${postId}`, {
      method: 'PATCH',
      body: JSON.stringify({ authorId, ...updates }),
    });
  },

  delete: async (postId: string, authorId: string, isAdmin?: boolean) => {
    const params = isAdmin ? `isAdmin=true` : `authorId=${authorId}`;
    return apiRequest(`/api/bulletin-board/${postId}?${params}`, {
      method: 'DELETE',
    });
  },

  togglePin: async (postId: string, facilityId: string, isPinned: boolean) => {
    return apiRequest(`/api/bulletin-board/${postId}/pin`, {
      method: 'PUT',
      body: JSON.stringify({ facilityId, isPinned }),
    });
  },

  signupForDrill: async (
    postId: string,
    options?: { successUrl?: string; cancelUrl?: string }
  ) => {
    return apiRequest(`/api/bulletin-board/${postId}/signup`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
    });
  },

  confirmSignupPayment: async (sessionId: string) => {
    return apiRequest('/api/bulletin-board/signup/confirm', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    });
  },

  cancelDrillSignup: async (postId: string) => {
    return apiRequest(`/api/bulletin-board/${postId}/signup`, {
      method: 'DELETE',
    });
  },

  adminRemoveDrillSignup: async (postId: string, memberUserId: string) => {
    return apiRequest(`/api/bulletin-board/${postId}/signup/${memberUserId}`, {
      method: 'DELETE',
    });
  },

  sharePost: async (
    postId: string,
    data: { recipientEmail?: string; personalMessage?: string; sendToAllMembers?: boolean }
  ) => {
    return apiRequest(`/api/bulletin-board/${postId}/share`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },
};

// Lessons tab (lessons_tab feature flag). Lessons are bulletin posts; signups,
// payments, and cancellation go through bulletinBoardApi.
export const lessonsApi = {
  getLessons: async (facilityId: string, scope: 'upcoming' | 'past' = 'upcoming') => {
    return apiRequest(`/api/lessons/${facilityId}?scope=${scope}`);
  },
};

export const padelApi = {
  listSessions: async (facilityId: string) => {
    return apiRequest(`/api/padel/sessions/${facilityId}`);
  },
  createSession: async (data: {
    facilityId: string;
    format: 'americano' | 'mexicano';
    sessionDate: string;
    startTime: string;
    durationMinutes: number;
    playerCount: number;
    roundsCount: number;
  }) => {
    return apiRequest('/api/padel/sessions', { method: 'POST', body: JSON.stringify(data) });
  },
  joinSession: async (sessionId: string) => {
    return apiRequest(`/api/padel/sessions/${sessionId}/join`, { method: 'POST' });
  },
  leaveSession: async (sessionId: string) => {
    return apiRequest(`/api/padel/sessions/${sessionId}/leave`, { method: 'POST' });
  },
  startSession: async (sessionId: string) => {
    return apiRequest(`/api/padel/sessions/${sessionId}/start`, { method: 'POST' });
  },
  getSessionDetail: async (sessionId: string) => {
    return apiRequest(`/api/padel/sessions/${sessionId}/detail`);
  },
  getStandings: async (sessionId: string) => {
    return apiRequest(`/api/padel/sessions/${sessionId}/standings`);
  },
  generateNextRound: async (sessionId: string) => {
    return apiRequest(`/api/padel/sessions/${sessionId}/rounds/next`, { method: 'POST' });
  },
  recordMatchScore: async (matchId: string, team1Score: number, team2Score: number) => {
    return apiRequest(`/api/padel/matches/${matchId}/score`, {
      method: 'POST',
      body: JSON.stringify({ team1Score, team2Score }),
    });
  },
  cancelSession: async (sessionId: string) => {
    return apiRequest(`/api/padel/sessions/${sessionId}/cancel`, { method: 'POST' });
  },
  getPricing: async (facilityId: string) => {
    return apiRequest(`/api/padel/pricing/${facilityId}`);
  },
  setPricing: async (facilityId: string, dropInRateCents: number | null) => {
    return apiRequest(`/api/padel/pricing/${facilityId}`, {
      method: 'PATCH',
      body: JSON.stringify({ dropInRateCents }),
    });
  },
};

export const openSpotApi = {
  listOpen: async (facilityId: string) => {
    return apiRequest(`/api/bookings/open?facilityId=${facilityId}`);
  },
  setOpenToMembers: async (bookingId: string, open: boolean, maxPlayers?: number) => {
    return apiRequest(`/api/bookings/${bookingId}/open-spot`, {
      method: 'POST',
      body: JSON.stringify({ open, maxPlayers }),
    });
  },
  claimSpot: async (bookingId: string) => {
    return apiRequest(`/api/bookings/${bookingId}/claim-spot`, { method: 'POST' });
  },
};

// Court Waitlist API
export type {
  WaitlistSettingsDto,
  MyWaitlistEntryDto,
  BookingWaitlistDto,
  WaitlistActivityDto,
} from '../../shared/api/waitlist';
import type {
  WaitlistSettingsDto,
  MyWaitlistEntryDto,
  BookingWaitlistDto,
  WaitlistActivityDto,
} from '../../shared/api/waitlist';

/** Waitlist routes reply `{ success, data }`; hand callers the inner payload. */
async function waitlistRequest<T>(
  endpoint: string,
  options?: RequestInit
): Promise<{ success: boolean; data?: T; error?: string }> {
  const res = await apiRequest(endpoint, options);
  if (!res.success) return { success: false, error: res.error };
  return { success: true, data: unwrapApiPayload<T>(res.data) };
}

export const waitlistApi = {
  getSettings: (facilityId: string) =>
    waitlistRequest<{ settings: WaitlistSettingsDto }>(`/api/waitlist/settings/${facilityId}`),
  updateSettings: (facilityId: string, settings: Partial<WaitlistSettingsDto>) =>
    waitlistRequest<{ settings: WaitlistSettingsDto }>(`/api/waitlist/settings/${facilityId}`, {
      method: 'PATCH',
      body: JSON.stringify(settings),
    }),
  join: (input: {
    facilityId: string;
    courtId: string;
    bookingDate: string;
    startTime: string;
    endTime: string;
    bookingType?: string | null;
  }) =>
    waitlistRequest<{ entry: MyWaitlistEntryDto }>(`/api/waitlist`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  leave: (entryId: string) => waitlistRequest(`/api/waitlist/${entryId}`, { method: 'DELETE' }),
  mine: (facilityId?: string) =>
    waitlistRequest<{ entries: MyWaitlistEntryDto[] }>(
      `/api/waitlist/mine${facilityId ? `?facilityId=${encodeURIComponent(facilityId)}` : ''}`
    ),
  forBooking: (bookingId: string) => waitlistRequest<BookingWaitlistDto>(`/api/waitlist/booking/${bookingId}`),
  adminRemove: (entryId: string) => waitlistRequest(`/api/waitlist/admin/${entryId}`, { method: 'DELETE' }),
  activity: (facilityId: string) =>
    waitlistRequest<{ activity: WaitlistActivityDto[] }>(`/api/waitlist/admin/activity/${facilityId}`),
};

// Booking API
export const bookingApi = {
  getByFacility: async (facilityId: string, date: string) => {
    return apiRequest(`/api/bookings/facility/${facilityId}?date=${date}`);
  },

  getByFacilityRange: async (facilityId: string, startDate: string, endDate: string) => {
    return apiRequest(`/api/bookings/facility/${facilityId}/range?startDate=${startDate}&endDate=${endDate}`);
  },

  lookupFacilityMembers: async (facilityId: string, q: string) => {
    return apiRequest(
      `/api/bookings/facility/${facilityId}/members?q=${encodeURIComponent(q)}`
    );
  },

  getByCourt: async (courtId: string, date: string) => {
    return apiRequest(`/api/bookings/court/${courtId}?date=${date}`);
  },

  getByUser: async (userId: string, upcoming: boolean = true) => {
    return apiRequest(`/api/bookings/user/${userId}?upcoming=${upcoming}`);
  },

  getById: async (bookingId: string) => {
    return apiRequest(`/api/bookings/${bookingId}`);
  },

  create: async (data: {
    courtId: string;
    userId: string;
    facilityId: string;
    bookingDate: string;
    startTime: string;
    endTime: string;
    durationMinutes: number;
    bookingType?: string;
    notes?: string;
    successUrl?: string;
    cancelUrl?: string;
    bringGuest?: boolean;
    addBallMachine?: boolean;
    /** Which named ball machine to claim; omit when the facility has 0 or 1 active machines. */
    machineId?: string;
    guestCount?: number;
    guestNames?: string[];
    provisionalSameRequestBookings?: Array<{
      bookingDate: string;
      courtId: string;
      startTime: string;
      endTime: string;
      durationMinutes?: number;
    }>;
    /** When editing, exclude the original booking from conflict checks */
    excludeBookingId?: string;
    /**
     * Keep a re-created booking attached to its recurring series. Editing one
     * date replaces the row, and without this the date falls out of the series.
     * The server only honors it for a series the caller can manage.
     */
    seriesId?: string | null;
    /** Active facility members sharing an equal pre-payment split. */
    splitParticipantIds?: string[];
    /** University Club Guest Fee: skip Stripe and defer the whole total to the front desk. */
    payAtFrontDesk?: boolean;
    /** General capacity for this booking (e.g. 4 for a padel court). */
    maxPlayers?: number;
    /** Admin-only: guest's actual name for a walk-in booking. */
    walkInName?: string;
  }) => {
    const res = await apiRequest('/api/bookings', {
      method: 'POST',
      body: JSON.stringify(data),
    });
    return normalizeBookingCreateResponse(res);
  },

  // The split-payment routes reply `{ success, data }` / `{ success, checkoutUrl }`, and
  // buildApiRequest hands back the whole body as `.data` — so without this the payload
  // would sit at `res.data.data` and a component reading `res.data.shares` gets undefined
  // (that is exactly what rendered "Split payment: 0 of 0 shares paid" with no Pay button).
  // Unwrap once here so callers can read `res.data.<field>` directly.
  getSplitPayment: async (bookingId: string) => {
    const res = await apiRequest<any>(`/api/bookings/${bookingId}/split-payment`);
    return { ...res, data: unwrapApiPayload<any>(res.data) };
  },

  checkoutSplitPayment: async (bookingId: string, successUrl: string, cancelUrl: string) => {
    const res = await apiRequest<any>(`/api/bookings/${bookingId}/split-payment/checkout`, {
      method: 'POST', body: JSON.stringify({ successUrl, cancelUrl }),
    });
    return { ...res, data: unwrapApiPayload<any>(res.data) };
  },

  declineSplitPayment: async (bookingId: string, reason?: string) =>
    apiRequest(`/api/bookings/${bookingId}/split-payment/decline`, {
      method: 'POST', body: JSON.stringify({ reason }),
    }),

  updateSplitPaymentParticipants: async (bookingId: string, participantIds: string[]) => {
    const res = await apiRequest<any>(`/api/bookings/${bookingId}/split-payment/participants`, {
      method: 'PUT', body: JSON.stringify({ participantIds }),
    });
    return { ...res, data: unwrapApiPayload<any>(res.data) };
  },

  confirmPayment: async (sessionId: string) => {
    const res = await apiRequest('/api/bookings/payment/confirm', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    });
    if (!res.success) return res;
    const payload = unwrapApiPayload<{ bookingId?: string; bookingDate?: string }>(res.data);
    return {
      ...res,
      bookingId: payload?.bookingId,
      bookingDate: payload?.bookingDate,
    };
  },

  reconcilePaidBookings: async () => {
    const res = await apiRequest('/api/bookings/payment/reconcile', { method: 'POST' });
    if (!res.success) return res;
    const payload = unwrapApiPayload<{
      recovered?: Array<{ bookingId: string; bookingDate?: string }>;
      count?: number;
    }>(res.data);
    return {
      ...res,
      recovered: payload?.recovered ?? [],
      count: payload?.count ?? 0,
    };
  },

  createRecurringSeries: async (data: {
    userId: string;
    facilityId: string;
    bookingType?: string;
    notes?: string;
    skipConflicts?: boolean;
    /** Admin-only: guest's actual name for a walk-in booking. */
    walkInName?: string;
    /**
     * What the person actually picked. Stored on the series so it can be
     * loaded back into the edit form; without it only the individual bookings
     * exist and there is nothing to edit.
     */
    rule?: {
      courtIds: string[];
      /** 0=Sunday..6=Saturday. */
      weekdays: number[];
      startDate: string;
      endDate: string;
      startTime: string;
      endTime: string;
      durationMinutes: number;
      maxPlayers?: number | null;
    };
    instances: Array<{
      courtId: string;
      bookingDate: string;
      startTime: string;
      endTime: string;
      durationMinutes: number;
      maxPlayers?: number | null;
    }>;
  }): Promise<
    ApiResponse & {
      seriesId?: string;
      bookings?: Array<{ id: string }>;
      skippedConflicts?: RecurringSeriesConflict[];
      // Never set for series bookings; declared so series results union cleanly
      // with bookingApi.create results in the booking flows.
      requiresPayment?: boolean;
      checkoutUrl?: string;
      booking?: { id?: string };
    }
  > => {
    const res = await apiRequest('/api/bookings/recurring-series', {
      method: 'POST',
      body: JSON.stringify(data),
    });
    if (!res.success) return res;
    // Flatten the payload so seriesId/bookings/skippedConflicts sit beside `success`.
    const inner = unwrapApiPayload<{
      success?: boolean;
      seriesId?: string;
      bookings?: Array<{ id: string }>;
      skippedConflicts?: RecurringSeriesConflict[];
      warnings?: ApiResponse['warnings'];
      error?: string;
    }>(res.data);
    if (!inner || typeof inner !== 'object') return res;
    return { ...res, ...inner, success: res.success && inner.success !== false };
  },

  /** The recurrence rule and every instance, for the series edit form. */
  getSeries: async (seriesId: string): Promise<ApiResponse & { series?: BookingSeriesDetail }> => {
    const res = await apiRequest(`/api/bookings/series/${seriesId}`);
    if (!res.success) return res;
    const inner = unwrapApiPayload<{ series?: BookingSeriesDetail }>(res.data);
    return { ...res, series: inner?.series ?? (res as any).series };
  },

  /**
   * Edit a recurring reservation. `scope` decides how far the change reaches:
   * one date, this date onward (which splits the series), or all of it.
   */
  updateSeries: async (
    seriesId: string,
    data: {
      scope: BookingSeriesScope;
      /** Required for 'following': the date the person clicked. */
      fromDate?: string;
      bookingIds?: string[];
      rule: BookingSeriesRule;
      /** Dates unchecked in the date list. */
      excludeDates?: string[];
      /** 'instance' only: courts added to or dropped from just the selected dates. */
      courtChanges?: { add: string[]; remove: string[] };
      skipConflicts?: boolean;
      includePast?: boolean;
    }
  ): Promise<ApiResponse & BookingSeriesWriteResult> => {
    const res = await apiRequest(`/api/bookings/series/${seriesId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
    // Flatten counts and conflicts up beside `success`, as createRecurringSeries does,
    // so callers read one shape whether the edit succeeded or hit a 409.
    const inner = unwrapApiPayload<BookingSeriesWriteResult & { success?: boolean }>(res.data);
    if (!inner || typeof inner !== 'object') return res;
    return { ...res, ...inner, success: res.success && inner.success !== false };
  },

  cancelSeries: async (
    seriesId: string,
    data: {
      scope: BookingSeriesScope;
      fromDate?: string;
      bookingIds?: string[];
      reason?: string;
      includePast?: boolean;
    }
  ): Promise<ApiResponse & { cancelled?: number }> => {
    return apiRequest(`/api/bookings/series/${seriesId}`, {
      method: 'DELETE',
      body: JSON.stringify(data),
    });
  },

  cancel: async (bookingId: string, userId: string) => {
    return apiRequest(`/api/bookings/${bookingId}?userId=${userId}`, {
      method: 'DELETE',
    });
  },

  validate: async (data: {
    courtId: string;
    userId: string;
    facilityId: string;
    bookingDate: string;
    startTime: string;
    endTime: string;
    durationMinutes: number;
  }) => {
    return apiRequest('/api/bookings/validate', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Court waivers (per-court booking waivers the user must accept)
  getPendingCourtWaivers: async (courtIds: string[]) => {
    return apiRequest(
      `/api/bookings/court-waivers/pending?courtIds=${encodeURIComponent(courtIds.join(','))}`
    );
  },

  acceptCourtWaiver: async (courtId: string) => {
    return apiRequest('/api/bookings/court-waivers/accept', {
      method: 'POST',
      body: JSON.stringify({ courtId }),
    });
  },

  getParticipants: async (bookingId: string) => {
    return apiRequest(`/api/bookings/${bookingId}/participants`);
  },

  addParticipant: async (bookingId: string, userId: string) => {
    return apiRequest(`/api/bookings/${bookingId}/participants`, {
      method: 'POST',
      body: JSON.stringify({ userId }),
    });
  },

  removeParticipant: async (bookingId: string, userId: string) => {
    return apiRequest(`/api/bookings/${bookingId}/participants/${userId}`, {
      method: 'DELETE',
    });
  },

  getSettlement: async (bookingId: string) => {
    return apiRequest(`/api/bookings/${bookingId}/settlement`);
  },

  closeOutSettlement: async (bookingId: string) => {
    return apiRequest(`/api/bookings/${bookingId}/settlement/close-out`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  resolveSettlementCharge: async (
    bookingId: string,
    userId: string,
    resolution: 'cash' | 'waived' | 'retry'
  ) => {
    return apiRequest(`/api/bookings/${bookingId}/settlement/charges/${userId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ resolution }),
    });
  },

  collectFrontDeskFee: async (bookingId: string) => {
    return apiRequest(`/api/bookings/${bookingId}/front-desk-fee/collect`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  updateUnsettled: async (
    bookingId: string,
    data: {
      courtId: string;
      bookingDate: string;
      startTime: string;
      endTime: string;
      durationMinutes: number;
      notes?: string;
      bookingType?: string;
    }
  ) => {
    return apiRequest(`/api/bookings/${bookingId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },
};

// Admin API
export const adminApi = {
  // Dashboard
  getDashboardStats: async (facilityId: string) => {
    return apiRequest(`/api/admin/dashboard/${facilityId}`);
  },

  getRevenue: async (facilityId: string, months = 12, limit = 50) => {
    return apiRequest(`/api/admin/revenue/${facilityId}?months=${months}&limit=${limit}`);
  },

  // Facility Management
  updateFacility: async (facilityId: string, data: {
    name?: string;
    type?: string;
    streetAddress?: string;
    city?: string;
    state?: string;
    zipCode?: string;
    primaryLocationLabel?: string;
    address?: string;
    phone?: string;
    email?: string;
    description?: string;
    operatingHours?: any;
    timezone?: string;
    logoUrl?: string;
    primaryContact?: { name: string; email: string; phone: string };
    secondaryContacts?: Array<{ name: string; email: string; phone: string }>;
    bookingRules?: any;
  }) => {
    return apiRequest(`/api/admin/facilities/${facilityId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  // Court Management
  createCourt: async (facilityId: string, data: {
    name: string;
    courtNumber: number;
    surfaceType: string;
    courtType: string;
    isIndoor: boolean;
    hasLights: boolean;
    isWalkUp?: boolean;
    isAdminOnly?: boolean;
    requirePayment?: boolean;
    bookingAmountCents?: number | null;
    bookingFeeDollars?: string;
    billingMode?: 'hourly' | 'daily';
    dailyRateCents?: number | null;
    dailyRateDollars?: string;
    guestFeeCents?: number | null;
    guestFeeDollars?: string;
    ballMachineFeeCents?: number | null;
    ballMachineFeeDollars?: string;
    canSplit?: boolean;
    splitConfig?: {
      splitNames: string[];
      splitType: string;
    };
    returnUrl?: string;
    paymentSessionId?: string;
    promoCode?: string;
  }) => {
    const res = await apiRequest(`/api/admin/courts/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
    return normalizeCourtAddResponse(res);
  },

  createCourtsBulk: async (facilityId: string, data: {
    count: number;
    startingNumber: number;
    surfaceType: string;
    courtType: string;
    isIndoor: boolean;
    hasLights: boolean;
    isWalkUp?: boolean;
    returnUrl?: string;
    paymentSessionId?: string;
    promoCode?: string;
  }) => {
    const res = await apiRequest(`/api/admin/courts/${facilityId}/bulk`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
    return normalizeCourtAddResponse(res);
  },

  bulkUpdateCourts: async (courtIds: string[], updates: {
    surfaceType?: string;
    courtType?: string;
    isIndoor?: boolean;
    hasLights?: boolean;
    isWalkUp?: boolean;
    isAdminOnly?: boolean;
    status?: string;
    requirePayment?: boolean;
    bookingAmountCents?: number | null;
    billingMode?: 'hourly' | 'daily';
    dailyRateCents?: number | null;
    guestFeeCents?: number | null;
    ballMachineFeeCents?: number | null;
  }) => {
    return apiRequest('/api/admin/courts/bulk-update', {
      method: 'PATCH',
      body: JSON.stringify({ courtIds, updates }),
    });
  },

  updateCourt: async (courtId: string, data: {
    name?: string;
    courtNumber?: number;
    surfaceType?: string;
    courtType?: string;
    isIndoor?: boolean;
    hasLights?: boolean;
    isWalkUp?: boolean;
    isAdminOnly?: boolean;
    requirePayment?: boolean;
    bookingAmountCents?: number | null;
    bookingFeeDollars?: string;
    billingMode?: 'hourly' | 'daily';
    dailyRateCents?: number | null;
    dailyRateDollars?: string;
    guestFeeCents?: number | null;
    guestFeeDollars?: string;
    ballMachineFeeCents?: number | null;
    ballMachineFeeDollars?: string;
    enableGuestFee?: boolean;
    status?: string;
    canSplit?: boolean;
    splitConfig?: {
      splitNames: string[];
      splitType: string;
    };
  }) => {
    if (!courtId) {
      return { success: false, error: 'Court ID is required' };
    }
    return apiRequest(`/api/admin/courts/${courtId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  deleteCourt: async (courtId: string) => {
    if (!courtId) {
      return { success: false, error: 'Court ID is required' };
    }
    return apiRequest(`/api/admin/courts/${courtId}`, {
      method: 'DELETE',
    });
  },

  // Booking Management
  getBookings: async (facilityId: string, filters?: {
    status?: string;
    startDate?: string;
    endDate?: string;
    courtId?: string;
  }) => {
    const params = new URLSearchParams();
    if (filters?.status) params.append('status', filters.status);
    if (filters?.startDate) params.append('startDate', filters.startDate);
    if (filters?.endDate) params.append('endDate', filters.endDate);
    if (filters?.courtId) params.append('courtId', filters.courtId);

    const queryString = params.toString();
    return apiRequest(`/api/admin/bookings/${facilityId}${queryString ? `?${queryString}` : ''}`);
  },

  updateBookingStatus: async (bookingId: string, status: string) => {
    return apiRequest(`/api/admin/bookings/${bookingId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  },

  updateBookingSeries: async (seriesId: string, data: {
    startTime: string;
    endTime: string;
    durationMinutes: number;
    bookingType?: string;
    notes?: string;
  }) => {
    return apiRequest(`/api/admin/booking-series/${seriesId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  deleteBookingSeries: async (seriesId: string) => {
    return apiRequest(`/api/admin/booking-series/${seriesId}`, {
      method: 'DELETE',
    });
  },

  updateBookingSeriesInstances: async (seriesId: string, data: {
    bookingIds: string[];
    startTime: string;
    endTime: string;
    durationMinutes: number;
    bookingType?: string;
    notes?: string;
  }) => {
    return apiRequest(`/api/admin/booking-series/${seriesId}/instances`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  deleteBookingSeriesInstances: async (seriesId: string, bookingIds: string[]) => {
    return apiRequest(`/api/admin/booking-series/${seriesId}/instances`, {
      method: 'DELETE',
      body: JSON.stringify({ bookingIds }),
    });
  },

  // Analytics
  getAnalytics: async (facilityId: string, period?: number) => {
    return apiRequest(`/api/admin/analytics/${facilityId}?period=${period || 30}`);
  },

  // Email Blast
  // Starts a background send; poll getEmailBlastJob for progress. `duplicate` means the
  // same message went out recently and nothing new was sent (pass allowDuplicate to resend).
  sendEmailBlast: async (
    facilityId: string,
    data: { subject: string; message: string; recipientFilter: string; allowDuplicate?: boolean }
  ) => {
    return apiRequest<{ success: boolean; data: { job: EmailBlastJob; duplicate: boolean } }>(
      `/api/admin/email-blast/${facilityId}`,
      { method: 'POST', body: JSON.stringify(data) }
    );
  },

  getEmailBlastJob: async (facilityId: string, jobId: string) => {
    return apiRequest<{ success: boolean; data: { job: EmailBlastJob } }>(
      `/api/admin/email-blast/${facilityId}/jobs/${jobId}`
    );
  },

  getLatestEmailBlast: async (facilityId: string) => {
    return apiRequest<{ success: boolean; data: { job: EmailBlastJob | null } }>(
      `/api/admin/email-blast/${facilityId}/latest`
    );
  },

  // Email Templates
  getEmailTemplates: async (facilityId: string) => {
    return apiRequest(`/api/admin/email-templates/${facilityId}`);
  },

  upsertEmailTemplate: async (facilityId: string, templateType: string, data: {
    subject: string;
    bodyHtml: string;
  }) => {
    return apiRequest(`/api/admin/email-templates/${facilityId}/${templateType}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  resetEmailTemplate: async (facilityId: string, templateType: string) => {
    return apiRequest(`/api/admin/email-templates/${facilityId}/${templateType}`, {
      method: 'DELETE',
    });
  },

  previewEmailTemplate: async (facilityId: string, templateType: string, data: {
    subject: string;
    bodyHtml: string;
  }) => {
    return apiRequest(`/api/admin/email-templates/${facilityId}/${templateType}/preview`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Glen Abbey Pickleball Gate Code (shown under Court in booking confirmation emails)
  getPickleballGateCode: async (facilityId: string) => {
    return apiRequest(`/api/admin/pickleball-gate-code/${facilityId}`);
  },

  updatePickleballGateCode: async (facilityId: string, gateCode: string | null) => {
    return apiRequest(`/api/admin/pickleball-gate-code/${facilityId}`, {
      method: 'PUT',
      body: JSON.stringify({ gateCode }),
    });
  },

  // Reservation types (Court Management): the club's whole list, in order
  saveReservationTypes: async (facilityId: string, types: unknown[]) => {
    return apiRequest(`/api/admin/reservation-types/${facilityId}`, {
      method: 'PUT',
      body: JSON.stringify({ types }),
    });
  },

  resetReservationTypes: async (facilityId: string) => {
    return apiRequest(`/api/admin/reservation-types/${facilityId}/reset`, { method: 'POST' });
  },

  // Terms & Conditions
  getTerms: async (facilityId: string) => {
    return apiRequest(`/api/admin/terms/${facilityId}`);
  },

  publishTerms: async (
    facilityId: string,
    contentHtml: string,
    requiredReviewSeconds: number = 0,
    attachments: TermsAttachment[] = []
  ) => {
    return apiRequest(`/api/admin/terms/${facilityId}`, {
      method: 'PUT',
      body: JSON.stringify({ contentHtml, requiredReviewSeconds, attachments }),
    });
  },

  getTermsAcceptanceSummary: async (facilityId: string) => {
    return apiRequest(`/api/admin/terms/${facilityId}/acceptance`);
  },

  // General Rules
  getGeneralRules: async (facilityId: string) => {
    return apiRequest(`/api/admin/general-rules/${facilityId}`);
  },

  publishGeneralRules: async (facilityId: string, contentHtml: string) => {
    return apiRequest(`/api/admin/general-rules/${facilityId}`, {
      method: 'PUT',
      body: JSON.stringify({ contentHtml }),
    });
  },

  getGeneralRulesAcceptanceSummary: async (facilityId: string) => {
    return apiRequest(`/api/admin/general-rules/${facilityId}/acceptance`);
  },

  // Court Waivers
  getCourtWaiver: async (courtId: string) => {
    return apiRequest(`/api/admin/courts/${courtId}/waiver`);
  },

  publishCourtWaiver: async (courtId: string, contentHtml: string) => {
    return apiRequest(`/api/admin/courts/${courtId}/waiver`, {
      method: 'PUT',
      body: JSON.stringify({ contentHtml }),
    });
  },

  removeCourtWaiver: async (courtId: string) => {
    return apiRequest(`/api/admin/courts/${courtId}/waiver`, {
      method: 'DELETE',
    });
  },

  getCourtWaiverAcceptanceSummary: async (courtId: string) => {
    return apiRequest(`/api/admin/courts/${courtId}/waiver/acceptance`);
  },
};

// Court Config API
export const courtConfigApi = {
  /** Per-court operating window for one calendar day (merged with facility defaults on the server). */
  getFacilityDayOperating: async (facilityId: string, dateYmd: string) => {
    const qs = new URLSearchParams({ date: dateYmd });
    return apiRequest(`/api/court-config/facility/${facilityId}?${qs.toString()}`);
  },

  getAvailability: async (courtId: string, dateYmd: string) => {
    const qs = new URLSearchParams({ date: dateYmd });
    return apiRequest(`/api/court-config/${courtId}/availability?${qs.toString()}`);
  },

  getSchedule: async (courtId: string) => {
    return apiRequest(`/api/court-config/${courtId}/schedule`);
  },

  updateSchedule: async (courtId: string, schedule: Array<{
    day_of_week: number;
    is_open?: boolean;
    open_time?: string;
    close_time?: string;
    prime_time_start?: string | null;
    prime_time_end?: string | null;
    prime_time_max_duration?: number;
    min_duration?: number;
    max_duration?: number;
  }>) => {
    return apiRequest(`/api/court-config/${courtId}/schedule`, {
      method: 'PUT',
      body: JSON.stringify({ schedule }),
    });
  },

  getFacilityBlackouts: async (facilityId: string, options?: {
    startDate?: string;
    endDate?: string;
    includeExpired?: boolean;
  }) => {
    const params = new URLSearchParams();
    if (options?.startDate) params.append('startDate', options.startDate);
    if (options?.endDate) params.append('endDate', options.endDate);
    if (options?.includeExpired) params.append('includeExpired', 'true');
    const qs = params.toString();
    return apiRequest(`/api/court-config/facility/${facilityId}/blackouts${qs ? `?${qs}` : ''}`);
  },

  createBlackout: async (data: {
    /** The courts to close; empty or omitted means every court. */
    courtIds?: string[];
    facilityId: string;
    blackoutType?: string;
    title?: string;
    description?: string;
    startDatetime: string;
    endDatetime: string;
    recurrenceRule?: string | null;
    createdBy?: string;
  }) => {
    return apiRequest('/api/court-config/blackouts', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  updateBlackout: async (blackoutId: string, data: {
    courtIds?: string[];
    blackoutType?: string;
    title?: string;
    description?: string;
    startDatetime?: string;
    endDatetime?: string;
    recurrenceRule?: string | null;
  }) => {
    return apiRequest(`/api/court-config/blackouts/${blackoutId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  deleteBlackout: async (blackoutId: string) => {
    return apiRequest(`/api/court-config/blackouts/${blackoutId}`, {
      method: 'DELETE',
    });
  },
};

// Rules API
export const rulesApi = {
  getDefinitions: async (category?: string) => {
    const qs = category ? `?category=${encodeURIComponent(category)}` : '';
    return apiRequest(`/api/rules/definitions${qs}`);
  },

  getFacilityRules: async (facilityId: string) => {
    return apiRequest(`/api/rules/facility/${facilityId}`);
  },

  getEffectiveRules: async (facilityId: string) => {
    return apiRequest(`/api/rules/facility/${facilityId}/effective`);
  },

  /** Days-in-advance window enforced for the signed-in member (null limit = no limit). */
  getBookingWindow: async (facilityId: string) => {
    return apiRequest<BookingWindowInfo & { success: boolean }>(`/api/rules/booking-window/${facilityId}`);
  },

  configureRule: async (facilityId: string, data: {
    ruleCode: string;
    isEnabled: boolean;
    severity?: string;
    ruleConfig?: Record<string, any>;
    customMessage?: string;
  }) => {
    return apiRequest(`/api/rules/facility/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  updateRule: async (facilityId: string, ruleCode: string, data: {
    isEnabled?: boolean;
    severity?: string;
    ruleConfig?: Record<string, any>;
    customMessage?: string;
  }) => {
    return apiRequest(`/api/rules/facility/${facilityId}/${ruleCode}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  deleteRule: async (facilityId: string, ruleCode: string) => {
    return apiRequest(`/api/rules/facility/${facilityId}/${ruleCode}`, {
      method: 'DELETE',
    });
  },

  bulkUpdate: async (facilityId: string, rules: Array<{
    ruleCode: string;
    isEnabled: boolean;
    severity?: string;
    ruleConfig?: Record<string, any>;
    customMessage?: string;
  }>) => {
    return apiRequest(`/api/rules/facility/${facilityId}/bulk`, {
      method: 'POST',
      body: JSON.stringify({ rules }),
    });
  },

  enableAll: async (facilityId: string) => {
    return apiRequest(`/api/rules/facility/${facilityId}/enable-all`, {
      method: 'POST',
    });
  },

  disableAll: async (facilityId: string) => {
    return apiRequest(`/api/rules/facility/${facilityId}/disable-all`, {
      method: 'POST',
    });
  },

  // Replies `{ success, enabled }`; buildApiRequest nests the whole body under `.data`,
  // so unwrap once and let callers read `res.data.enabled`.
  getSplitCourtPaymentsEnabled: async (facilityId: string) => {
    const res = await apiRequest<any>(`/api/rules/facility/${facilityId}/split-court-payments`);
    return { ...res, data: unwrapApiPayload<any>(res.data) };
  },

  setSplitCourtPaymentsEnabled: async (facilityId: string, enabled: boolean) =>
    apiRequest(`/api/rules/facility/${facilityId}/split-court-payments`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
};

// Strikes API
export const strikesApi = {
  getByFacility: async (facilityId: string, options?: { activeOnly?: boolean; userId?: string }) => {
    const params = new URLSearchParams();
    if (options?.activeOnly) params.append('activeOnly', 'true');
    if (options?.userId) params.append('userId', options.userId);
    const qs = params.toString();
    return apiRequest(`/api/strikes/facility/${facilityId}${qs ? `?${qs}` : ''}`);
  },

  getByUser: async (userId: string, facilityId?: string) => {
    const qs = facilityId ? `?facilityId=${facilityId}` : '';
    return apiRequest(`/api/strikes/user/${userId}${qs}`);
  },

  issue: async (data: {
    userId: string;
    facilityId: string;
    strikeType: 'no_show' | 'late_cancel' | 'manual';
    strikeReason?: string;
    relatedBookingId?: string;
    issuedBy?: string;
    expiresAt?: string | null;
  }) => {
    return apiRequest('/api/strikes', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  revoke: async (strikeId: string, data: { revokedBy: string; revokeReason?: string }) => {
    return apiRequest(`/api/strikes/${strikeId}/revoke`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  delete: async (strikeId: string) => {
    return apiRequest(`/api/strikes/${strikeId}`, {
      method: 'DELETE',
    });
  },

  checkLockout: async (userId: string, facilityId?: string) => {
    const qs = facilityId ? `?facilityId=${facilityId}` : '';
    return apiRequest(`/api/strikes/check/${userId}${qs}`);
  },
};

// Address Whitelist API
export const addressWhitelistApi = {
  getAll: async (facilityId: string) => {
    return apiRequest(`/api/address-whitelist/${facilityId}`);
  },

  getWithMembers: async (facilityId: string) => {
    return apiRequest(`/api/address-whitelist/${facilityId}/with-members`);
  },

  add: async (
    facilityId: string,
    address: string,
    accountsLimit?: number,
    lastName?: string,
    email?: string
  ) => {
    return apiRequest(`/api/address-whitelist/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify({ address, accountsLimit, lastName, email }),
    });
  },

  remove: async (facilityId: string, addressId: string) => {
    return apiRequest(`/api/address-whitelist/${facilityId}/${addressId}`, {
      method: 'DELETE',
    });
  },

  updateLimit: async (facilityId: string, addressId: string, accountsLimit: number) => {
    return apiRequest(`/api/address-whitelist/${facilityId}/${addressId}`, {
      method: 'PATCH',
      body: JSON.stringify({ accountsLimit }),
    });
  },

  update: async (
    facilityId: string,
    addressId: string,
    updates: { accountsLimit?: number; email?: string | null }
  ) => {
    return apiRequest(`/api/address-whitelist/${facilityId}/${addressId}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  check: async (facilityId: string, address: string, lastName?: string) => {
    const qs = lastName ? `?lastName=${encodeURIComponent(lastName)}` : '';
    return apiRequest(`/api/address-whitelist/${facilityId}/check/${encodeURIComponent(address)}${qs}`);
  },

  getCount: async (facilityId: string, address: string, lastName?: string) => {
    const qs = lastName ? `?lastName=${encodeURIComponent(lastName)}` : '';
    return apiRequest(`/api/address-whitelist/${facilityId}/count/${encodeURIComponent(address)}${qs}`);
  },

  bulkAdd: async (
    facilityId: string,
    addresses: Array<{ address: string; lastName?: string; accountsLimit?: number; email?: string }>
  ) => {
    return apiRequest(`/api/address-whitelist/${facilityId}/bulk`, {
      method: 'POST',
      body: JSON.stringify({ addresses }),
    });
  },

  resendPending: async (facilityId: string) => {
    return apiRequest(`/api/address-whitelist/${facilityId}/resend-pending`, {
      method: 'POST',
    });
  },
};

// Messages API
export const messagesApi = {
  // Get all conversations for a user within a facility
  getConversations: async (facilityId: string, userId: string) => {
    return apiRequest(`/api/messages/conversations/${facilityId}/${userId}`);
  },

  // Search facility members the signed-in user can message
  getDirectory: async (facilityId: string, search?: string) => {
    const searchParam = search ? `?search=${encodeURIComponent(search)}` : '';
    return apiRequest(`/api/messages/directory/${facilityId}${searchParam}`);
  },

  // Look up a single messageable member (used for ?recipientId= deep links)
  getDirectoryMember: async (facilityId: string, userId: string) => {
    return apiRequest(`/api/messages/directory/${facilityId}/${userId}`);
  },

  // Get all messages in a conversation
  getMessages: async (conversationId: string) => {
    return apiRequest(`/api/messages/${conversationId}`);
  },

  // Send a new message or create a conversation
  sendMessage: async (senderId: string, recipientId: string, facilityId: string, messageText: string) => {
    return apiRequest('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ senderId, recipientId, facilityId, messageText }),
    });
  },

  // Send the same message to several members, each as its own 1:1 conversation
  sendBulkMessage: async (facilityId: string, recipientIds: string[], messageText: string) => {
    return apiRequest('/api/messages/bulk', {
      method: 'POST',
      body: JSON.stringify({ facilityId, recipientIds, messageText }),
    });
  },

  // Send a message into an existing conversation (used for group conversations)
  sendToConversation: async (conversationId: string, messageText: string) => {
    return apiRequest('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ conversationId, messageText }),
    });
  },

  // Mark all messages in a conversation as read
  markAsRead: async (conversationId: string, userId: string) => {
    return apiRequest(`/api/messages/${conversationId}/read`, {
      method: 'PATCH',
      body: JSON.stringify({ userId }),
    });
  },

  /** Delete a message you sent */
  deleteMessage: async (messageId: string, userId: string) => {
    return apiRequest(`/api/messages/message/${messageId}`, {
      method: 'DELETE',
      body: JSON.stringify({ userId }),
    });
  },

  // Create a group conversation (max 30 members, including the creator)
  createGroup: async (facilityId: string, name: string, memberIds: string[]) => {
    return apiRequest('/api/messages/groups', {
      method: 'POST',
      body: JSON.stringify({ facilityId, name, memberIds }),
    });
  },

  // List a group's members
  getGroupMembers: async (conversationId: string) => {
    return apiRequest(`/api/messages/groups/${conversationId}/members`);
  },

  // Add members to a group (creator or facility admin only)
  addGroupMembers: async (conversationId: string, userIds: string[]) => {
    return apiRequest(`/api/messages/groups/${conversationId}/members`, {
      method: 'POST',
      body: JSON.stringify({ userIds }),
    });
  },

  // Remove a member from a group, or leave it yourself
  removeGroupMember: async (conversationId: string, userId: string) => {
    return apiRequest(`/api/messages/groups/${conversationId}/members/${userId}`, {
      method: 'DELETE',
    });
  },

  // Rename a group (creator or facility admin only)
  renameGroup: async (conversationId: string, name: string) => {
    return apiRequest(`/api/messages/groups/${conversationId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
  },

  // Delete a group entirely (creator or facility admin only)
  deleteGroup: async (conversationId: string) => {
    return apiRequest(`/api/messages/groups/${conversationId}`, {
      method: 'DELETE',
    });
  },
};

// Player Level Groups API (admin skill tiers; player_level_groups feature flag)
export interface LevelGroupMember {
  userId: string;
  fullName: string;
  skillLevel: string | null;
  isFacilityAdmin: boolean;
}

export interface LevelGroup {
  id: string;
  name: string;
  sortPosition: number;
  isVisibleToPlayers: boolean;
  members: LevelGroupMember[];
}

export interface LevelGroupBoard {
  groups: LevelGroup[];
  unassigned: LevelGroupMember[];
}

export interface MyLevelGroup {
  group: { id: string; name: string; rank: number; totalGroups: number } | null;
  members: { userId: string; fullName: string; skillLevel: string | null }[];
}

export const playerLevelGroupsApi = {
  /** Full admin board: tiers with members, plus the unassigned pool. */
  getBoard: async (facilityId: string) => {
    const res = await apiRequest(`/api/player-level-groups/${facilityId}`);
    return { ...res, board: unwrapApiPayload<LevelGroupBoard>(res.data) };
  },

  /** Player-facing: the caller's own tier, when the admin has made it visible. */
  getMine: async (facilityId: string) => {
    const res = await apiRequest(`/api/player-level-groups/${facilityId}/me`);
    return { ...res, mine: unwrapApiPayload<MyLevelGroup>(res.data) };
  },

  createGroup: async (facilityId: string, name: string) => {
    return apiRequest(`/api/player-level-groups/${facilityId}/groups`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  },

  /** Rewrite the tier order, top (strongest) tier first. */
  reorderGroups: async (facilityId: string, groupIds: string[]) => {
    return apiRequest(`/api/player-level-groups/${facilityId}/groups/order`, {
      method: 'PUT',
      body: JSON.stringify({ groupIds }),
    });
  },

  updateGroup: async (
    facilityId: string,
    groupId: string,
    updates: { name?: string; isVisibleToPlayers?: boolean }
  ) => {
    return apiRequest(`/api/player-level-groups/${facilityId}/groups/${groupId}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  deleteGroup: async (facilityId: string, groupId: string) => {
    return apiRequest(`/api/player-level-groups/${facilityId}/groups/${groupId}`, {
      method: 'DELETE',
    });
  },

  /**
   * Move players into a tier (or out to the unassigned pool with groupId null).
   * `position` is the index they land at; omit to append.
   */
  assign: async (
    facilityId: string,
    userIds: string[],
    groupId: string | null,
    position?: number
  ) => {
    return apiRequest(`/api/player-level-groups/${facilityId}/assignments`, {
      method: 'PUT',
      body: JSON.stringify({ userIds, groupId, position }),
    });
  },

  /** Start a group chat with the tier's current members. */
  createConversation: async (facilityId: string, groupId: string) => {
    const res = await apiRequest(
      `/api/player-level-groups/${facilityId}/groups/${groupId}/conversation`,
      { method: 'POST' }
    );
    return { ...res, conversationId: unwrapApiPayload<{ conversationId: string }>(res.data)?.conversationId };
  },
};

// Notifications API
export const notificationsApi = {
  // Get all notifications for a user
  getNotifications: async (userId: string) => {
    return apiRequest(`/api/notifications/${userId}`);
  },

  // Whether the current user has signed in to the mobile app on any device
  getAppInstalled: async () => {
    return apiRequest<{ installed: boolean }>('/api/notifications/app-installed');
  },

  // Get unread count for a user
  getUnreadCount: async (userId: string) => {
    return apiRequest(`/api/notifications/${userId}/unread-count`);
  },

  // Mark a notification as read
  markAsRead: async (notificationId: string) => {
    return apiRequest(`/api/notifications/${notificationId}/read`, {
      method: 'PATCH',
    });
  },

  // Mark all notifications as read for a user
  markAllAsRead: async (userId: string) => {
    return apiRequest(`/api/notifications/${userId}/read-all`, {
      method: 'PATCH',
    });
  },

  // Create a notification (for testing or admin use)
  create: async (data: {
    userId: string;
    title: string;
    message: string;
    type: string;
    actionUrl?: string;
    priority?: 'low' | 'medium' | 'high';
  }) => {
    return apiRequest('/api/notifications', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Delete a notification
  delete: async (notificationId: string) => {
    return apiRequest(`/api/notifications/${notificationId}`, {
      method: 'DELETE',
    });
  },
};

// Households API
export const householdsApi = {
  getByFacility: async (facilityId: string) => {
    return apiRequest(`/api/households/facility/${facilityId}`);
  },

  getById: async (householdId: string) => {
    return apiRequest(`/api/households/${householdId}`);
  },

  getByUser: async (userId: string, facilityId?: string) => {
    const qs = facilityId ? `?facilityId=${facilityId}` : '';
    return apiRequest(`/api/households/user/${userId}${qs}`);
  },

  create: async (data: {
    facilityId: string;
    streetAddress: string;
    city?: string;
    state?: string;
    zipCode?: string;
    householdName?: string;
    maxMembers?: number;
    maxActiveReservations?: number;
    primeTimeMaxPerWeek?: number;
    hoaAddressId?: string;
  }) => {
    return apiRequest('/api/households', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  update: async (householdId: string, data: {
    householdName?: string;
    maxMembers?: number;
    maxActiveReservations?: number;
    primeTimeMaxPerWeek?: number;
  }) => {
    return apiRequest(`/api/households/${householdId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  delete: async (householdId: string, force?: boolean) => {
    const qs = force ? '?force=true' : '';
    return apiRequest(`/api/households/${householdId}${qs}`, {
      method: 'DELETE',
    });
  },

  addMember: async (householdId: string, data: {
    userId: string;
    isPrimary?: boolean;
    addedBy?: string;
  }) => {
    return apiRequest(`/api/households/${householdId}/members`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  updateMember: async (householdId: string, userId: string, data: {
    isPrimary?: boolean;
    verificationStatus?: 'pending' | 'verified' | 'rejected';
    verifiedBy?: string;
  }) => {
    return apiRequest(`/api/households/${householdId}/members/${userId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  removeMember: async (householdId: string, userId: string) => {
    return apiRequest(`/api/households/${householdId}/members/${userId}`, {
      method: 'DELETE',
    });
  },

  getBookings: async (householdId: string, includePast?: boolean) => {
    const qs = includePast ? '?includePast=true' : '';
    return apiRequest(`/api/households/${householdId}/bookings${qs}`);
  },

  autoCreate: async (facilityId: string) => {
    return apiRequest('/api/households/auto-create', {
      method: 'POST',
      body: JSON.stringify({ facilityId }),
    });
  },
};

// Payments API
export const paymentsApi = {
  validatePromo: async (
    code: string,
    options?: { courtCount?: number; baseAmountCents?: number } | number
  ) => {
    const resolved =
      typeof options === 'number' ? { courtCount: options } : options;
    return apiRequest('/api/payments/validate-promo', {
      method: 'POST',
      body: JSON.stringify({
        code,
        courtCount: resolved?.courtCount,
        baseAmountCents: resolved?.baseAmountCents,
      }),
    });
  },

  createCheckoutSession: async (data: {
    facilityName: string;
    courtCount: number;
    amountCents?: number;
    promoCode?: string;
    successUrl: string;
    cancelUrl: string;
  }) => {
    return apiRequest('/api/payments/create-checkout-session', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  verifySession: async (sessionId: string) => {
    return apiRequest('/api/payments/verify-session', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    });
  },

  getSubscription: async (facilityId: string) => {
    return apiRequest(`/api/payments/subscription/${facilityId}`);
  },

  getPaymentHistory: async (facilityId: string) => {
    return apiRequest(`/api/payments/history/${facilityId}`);
  },

  createFacilityCheckout: async (facilityId: string, returnUrl: string) => {
    return apiRequest('/api/payments/facility-checkout', {
      method: 'POST',
      body: JSON.stringify({ facilityId, returnUrl }),
    });
  },

  confirmCourtAddPayment: async (sessionId: string, facilityId?: string) => {
    return apiRequest('/api/payments/court-add/confirm', {
      method: 'POST',
      body: JSON.stringify({ sessionId, facilityId }),
    });
  },

  createPortalSession: async (facilityId: string, returnUrl: string) => {
    return apiRequest('/api/payments/portal-session', {
      method: 'POST',
      body: JSON.stringify({ facilityId, returnUrl }),
    });
  },

  cancelSubscription: async (facilityId: string) => {
    return apiRequest('/api/payments/cancel-subscription', {
      method: 'POST',
      body: JSON.stringify({ facilityId }),
    });
  },
};

// ============================================================
// Stripe Connect (member → club payments) — NEW
// ============================================================

export type PaymentCategory = 'BALL_MACHINE' | 'CLINIC' | 'DRILL' | 'DUES' | 'OTHER';
export type ConnectPaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';
export type ClubPaymentSource = 'connect' | 'settlement' | 'annual_fee' | 'pro_shop';

export interface PaymentItem {
  id: string;
  clubId: string;
  name: string;
  description: string | null;
  amountCents: number;
  category: PaymentCategory;
  isRecurring: boolean;
  recurringInterval: 'month' | 'year' | null;
  stripePriceId: string | null;
  isActive: boolean;
  createdAt: string;
}

export interface ConnectPayment {
  id: string;
  clubId: string;
  memberId: string;
  paymentItemId: string;
  amountCents: number;
  platformFeeCents: number;
  status: ConnectPaymentStatus;
  stripePaymentIntentId: string | null;
  stripeCheckoutSessionId: string | null;
  paidAt: string | null;
  createdAt: string;
  itemName?: string;
  itemCategory?: PaymentCategory;
  memberName?: string;
  memberEmail?: string;
  source?: ClubPaymentSource;
  refundable?: boolean;
}

export const stripeConnectApi = {
  // Returns { url } to send the admin to Stripe-hosted Express onboarding.
  startOnboarding: async (clubId: string) => {
    return apiRequest(
      `/api/stripe/connect?clubId=${encodeURIComponent(clubId)}&format=json`
    );
  },
  // Refresh + return the connected-account onboarding status.
  getStatus: async (clubId: string) => {
    return apiRequest(`/api/stripe/connect/status?clubId=${encodeURIComponent(clubId)}`);
  },
};

export const paymentItemsApi = {
  list: async (clubId: string) => {
    return apiRequest(`/api/payment-items/club/${encodeURIComponent(clubId)}`);
  },
  create: async (data: {
    clubId: string;
    name: string;
    description?: string;
    amountCents: number;
    category: PaymentCategory;
    isRecurring?: boolean;
    recurringInterval?: 'month' | 'year' | null;
  }) => {
    return apiRequest('/api/payment-items', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },
  update: async (
    id: string,
    data: Partial<{
      name: string;
      description: string | null;
      amountCents: number;
      category: PaymentCategory;
      isRecurring: boolean;
      recurringInterval: 'month' | 'year' | null;
      isActive: boolean;
    }>
  ) => {
    return apiRequest(`/api/payment-items/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },
};

export interface SavedPaymentMethod {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

export const connectPaymentsApi = {
  checkout: async (data: {
    paymentItemId: string;
    successUrl?: string;
    cancelUrl?: string;
  }) => {
    return apiRequest('/api/payments/checkout', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },
  getPaymentMethod: async (clubId: string) => {
    return apiRequest<SavedPaymentMethod | null>(
      `/api/payments/payment-method?clubId=${encodeURIComponent(clubId)}`
    );
  },
  setupCheckout: async (data: {
    clubId: string;
    successUrl?: string;
    cancelUrl?: string;
  }) => {
    return apiRequest('/api/payments/setup-checkout', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },
  syncSetupSession: async (data: { clubId: string; sessionId: string }) => {
    return apiRequest('/api/payments/sync-setup-session', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },
  removePaymentMethod: async (clubId: string) => {
    return apiRequest(`/api/payments/payment-method?clubId=${encodeURIComponent(clubId)}`, {
      method: 'DELETE',
    });
  },
  // Admin — all payments for the club.
  clubHistory: async (clubId: string) => {
    return apiRequest(`/api/payments/history?clubId=${encodeURIComponent(clubId)}`);
  },
  // Admin — refund a paid Connect charge.
  refund: async (connectPaymentId: string) => {
    return apiRequest(`/api/payments/${encodeURIComponent(connectPaymentId)}/refund`, {
      method: 'POST',
    });
  },
  // Member — their own payments (optionally filtered by club).
  myHistory: async (clubId?: string) => {
    const qs = clubId ? `?clubId=${encodeURIComponent(clubId)}` : '';
    return apiRequest(`/api/payments/my-history${qs}`);
  },
};

// Secondary Facility Locations API
export const facilityLocationsApi = {
  getAll: async (facilityId: string) => {
    return apiRequest(`/api/facility-locations/${facilityId}`);
  },

  add: async (facilityId: string, data: {
    locationName: string;
    streetAddress: string;
    city: string;
    state: string;
    zipCode: string;
    phone?: string;
  }) => {
    return apiRequest(`/api/facility-locations/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  update: async (facilityId: string, locationId: string, data: {
    locationName?: string;
    streetAddress?: string;
    city?: string;
    state?: string;
    zipCode?: string;
    phone?: string;
  }) => {
    return apiRequest(`/api/facility-locations/${facilityId}/${locationId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  remove: async (facilityId: string, locationId: string) => {
    return apiRequest(`/api/facility-locations/${facilityId}/${locationId}`, {
      method: 'DELETE',
    });
  },
};

export const proShopApi = {
  getShopProducts: (facilityId: string) =>
    apiRequest(`/api/pro-shop/products/${facilityId}`),

  createCheckout: (facilityId: string, items: { product_id: string; quantity: number }[]) =>
    apiRequest(`/api/pro-shop/checkout/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),

  getMyOrders: (facilityId: string) =>
    apiRequest(`/api/pro-shop/my-orders/${facilityId}`),

  adminGetProducts: (facilityId: string) =>
    apiRequest(`/api/pro-shop/admin/products/${facilityId}`),

  adminCreateProduct: (facilityId: string, data: Record<string, any>) =>
    apiRequest(`/api/pro-shop/admin/products/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  adminUpdateProduct: (productId: string, data: Record<string, any>) =>
    apiRequest(`/api/pro-shop/admin/products/${productId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  adminDeleteProduct: (productId: string) =>
    apiRequest(`/api/pro-shop/admin/products/${productId}`, {
      method: 'DELETE',
    }),

  adminGetOrders: (facilityId: string) =>
    apiRequest(`/api/pro-shop/admin/orders/${facilityId}`),

  adminGetSettings: (facilityId: string) =>
    apiRequest(`/api/pro-shop/admin/settings/${facilityId}`),

  adminUpdateSettings: (facilityId: string, data: { tab_billing_day?: number; require_card?: boolean }) =>
    apiRequest(`/api/pro-shop/admin/settings/${facilityId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  adminGetMembers: (facilityId: string) =>
    apiRequest(`/api/pro-shop/admin/members/${facilityId}`),

  adminAssignCharge: (facilityId: string, userId: string, items: { product_id: string; quantity: number }[]) =>
    apiRequest(`/api/pro-shop/admin/assign/charge/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify({ user_id: userId, items }),
    }),

  adminAssignTab: (facilityId: string, userId: string, items: { product_id: string; quantity: number }[]) =>
    apiRequest(`/api/pro-shop/admin/assign/tab/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify({ user_id: userId, items }),
    }),

  adminAssignCash: (facilityId: string, userId: string, items: { product_id: string; quantity: number }[]) =>
    apiRequest(`/api/pro-shop/admin/assign/cash/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify({ user_id: userId, items }),
    }),

  adminGetTabs: (facilityId: string) =>
    apiRequest(`/api/pro-shop/admin/tabs/${facilityId}`),

  adminBillTab: (facilityId: string, userId: string) =>
    apiRequest(`/api/pro-shop/admin/bill-tab/${facilityId}/${userId}`, { method: 'POST' }),

  adminBillAll: (facilityId: string) =>
    apiRequest(`/api/pro-shop/admin/bill-all/${facilityId}`, { method: 'POST' }),

  adminGuestSale: (
    facilityId: string,
    guestName: string,
    guestEmail: string | null,
    items: { product_id: string; quantity: number }[],
    paymentMode: 'cash' | 'stripe' = 'cash'
  ) =>
    apiRequest(`/api/pro-shop/admin/guest-sale/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify({ guest_name: guestName, guest_email: guestEmail, items, payment_mode: paymentMode }),
    }),

  getMyTab: (facilityId: string) =>
    apiRequest(`/api/pro-shop/my-tab/${facilityId}`),

  getMyCard: (facilityId: string) =>
    apiRequest(`/api/pro-shop/my-card/${facilityId}`),
};

/** Blocking members and reporting offensive content. */
export const moderationApi = {
  listBlocked: () => apiRequest('/api/moderation/blocks'),
  block: (userId: string) =>
    apiRequest('/api/moderation/blocks', { method: 'POST', body: JSON.stringify({ userId }) }),
  unblock: (userId: string) => apiRequest(`/api/moderation/blocks/${userId}`, { method: 'DELETE' }),
  report: (body: {
    contentType: 'message' | 'bulletin_post' | 'hitting_partner_post' | 'user';
    contentId: string;
    reason: 'spam' | 'harassment' | 'inappropriate' | 'other';
    details?: string;
    facilityId?: string | null;
  }) => apiRequest('/api/moderation/reports', { method: 'POST', body: JSON.stringify(body) }),
  // Club admin review queue
  listFacilityReports: (facilityId: string, status: 'open' | 'closed' = 'open') =>
    apiRequest(`/api/moderation/reports/facility/${facilityId}?status=${status}`),
  resolveReport: (reportId: string, action: 'remove' | 'dismiss') =>
    apiRequest(`/api/moderation/reports/${reportId}/resolve`, { method: 'POST', body: JSON.stringify({ action }) }),
};

export const reportingApi = {
  getTransactions: (
    facilityId: string,
    params: { start: string; end: string; type?: string }
  ) => {
    const qs = new URLSearchParams({ start: params.start, end: params.end, type: params.type ?? 'all' });
    return apiRequest(`/api/reports/transactions/${facilityId}?${qs}`);
  },
};

export const annualFeesApi = {
  getConfig: (facilityId: string) =>
    apiRequest(`/api/annual-fees/config/${facilityId}`),

  saveConfig: (facilityId: string, billingMonth: number, billingDay: number) =>
    apiRequest(`/api/annual-fees/config/${facilityId}`, {
      method: 'PUT',
      body: JSON.stringify({ billingMonth, billingDay }),
    }),

  getTiers: (facilityId: string) =>
    apiRequest(`/api/annual-fees/tiers/${facilityId}`),

  createTier: (facilityId: string, data: { name: string; amountCents: number; description?: string }) =>
    apiRequest(`/api/annual-fees/tiers/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateTier: (facilityId: string, tierId: string, data: Record<string, any>) =>
    apiRequest(`/api/annual-fees/tiers/${facilityId}/${tierId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteTier: (facilityId: string, tierId: string) =>
    apiRequest(`/api/annual-fees/tiers/${facilityId}/${tierId}`, {
      method: 'DELETE',
    }),

  getMembers: (facilityId: string) =>
    apiRequest(`/api/annual-fees/members/${facilityId}`),

  assignMemberTier: (facilityId: string, userId: string, tierId: string | null) =>
    apiRequest(`/api/annual-fees/members/${facilityId}/${userId}/tier`, {
      method: 'PATCH',
      body: JSON.stringify({ tierId }),
    }),

  previewBilling: (facilityId: string) =>
    apiRequest(`/api/annual-fees/billing/preview/${facilityId}`),

  runBilling: (facilityId: string) =>
    apiRequest(`/api/annual-fees/billing/run/${facilityId}`, { method: 'POST' }),

  getBillingHistory: (facilityId: string) =>
    apiRequest(`/api/annual-fees/billing/history/${facilityId}`),

  getBillingRunRecords: (facilityId: string, runId: string) =>
    apiRequest(`/api/annual-fees/billing/runs/${runId}/${facilityId}`),
};

// St. Marlow Ball Machine (st_marlow_ball_machine feature flag). Members buy
// time-based passes here; the per-hour rate is charged through bookingApi.create.
//
// Every /api/ball-machine route replies `{ success, data }`, and buildApiRequest
// hands back the whole body as `.data` — so without this the payload would sit at
// `res.data.data`. Unwrap once here so callers can read `res.data.<field>`.
async function ballMachineRequest<T = any>(endpoint: string, options?: RequestInit) {
  const res = await apiRequest<any>(endpoint, options);
  return { ...res, data: unwrapApiPayload<T>(res.data) };
}

export const ballMachineApi = {
  getStatus: (facilityId: string) =>
    ballMachineRequest(`/api/ball-machine/status/${facilityId}`),

  getAccessCode: (facilityId: string, machineId: string) =>
    ballMachineRequest(`/api/ball-machine/access-code/${facilityId}/${machineId}`),

  purchasePass: (
    facilityId: string,
    machineId: string | null,
    durationMonths: number,
    urls?: { successUrl?: string; cancelUrl?: string }
  ) =>
    ballMachineRequest(`/api/ball-machine/purchase/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify({ machineId, durationMonths, ...urls }),
    }),

  confirmPurchase: (sessionId: string) =>
    ballMachineRequest('/api/ball-machine/purchase/confirm', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    }),

  // Admin — machines
  getMachines: (facilityId: string) =>
    ballMachineRequest(`/api/ball-machine/admin/machines/${facilityId}`),

  createMachine: (
    facilityId: string,
    data: {
      name: string;
      accessCode?: string | null;
      instructions?: string | null;
      hourlyFeeCents?: number | null;
      machineCount?: number;
    }
  ) =>
    ballMachineRequest(`/api/ball-machine/admin/machines/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateMachine: (
    facilityId: string,
    machineId: string,
    data: {
      name?: string;
      accessCode?: string | null;
      instructions?: string | null;
      hourlyFeeCents?: number | null;
      machineCount?: number;
      isActive?: boolean;
    }
  ) =>
    ballMachineRequest(`/api/ball-machine/admin/machines/${facilityId}/${machineId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  deactivateMachine: (facilityId: string, machineId: string) =>
    ballMachineRequest(`/api/ball-machine/admin/machines/${facilityId}/${machineId}`, {
      method: 'DELETE',
    }),

  reorderMachines: (facilityId: string, machineIds: string[]) =>
    ballMachineRequest(`/api/ball-machine/admin/machines/${facilityId}/reorder`, {
      method: 'PUT',
      body: JSON.stringify({ machineIds }),
    }),

  // Admin — pricing
  getProducts: (facilityId: string) =>
    ballMachineRequest(`/api/ball-machine/admin/products/${facilityId}`),

  updateProducts: (
    facilityId: string,
    products: { machineId: string | null; durationMonths: number; priceCents: number; isActive: boolean }[]
  ) =>
    ballMachineRequest(`/api/ball-machine/admin/products/${facilityId}`, {
      method: 'PUT',
      body: JSON.stringify({ products }),
    }),

  // Admin — passes
  getPassHolders: (facilityId: string) =>
    ballMachineRequest(`/api/ball-machine/admin/passes/${facilityId}`),

  grantPass: (facilityId: string, userId: string, machineId: string | null, durationMonths: number) =>
    ballMachineRequest(`/api/ball-machine/admin/passes/${facilityId}`, {
      method: 'POST',
      body: JSON.stringify({ userId, machineId, durationMonths }),
    }),

  revokePass: (facilityId: string, passId: string) =>
    ballMachineRequest(`/api/ball-machine/admin/passes/${facilityId}/${passId}`, {
      method: 'DELETE',
    }),
};
