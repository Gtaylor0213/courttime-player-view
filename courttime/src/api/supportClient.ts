const API_BASE_URL = import.meta.env.DEV
  ? ''
  : (import.meta.env.VITE_API_BASE_URL ?? '');

const API_BASE = `${API_BASE_URL}/api/developer`;

// ── Auth helpers ───────────────────────────────────────────

const getPassword = (): string | null => sessionStorage.getItem('support_password');

export const setSupportPassword = (password: string): void => {
  sessionStorage.setItem('support_password', password);
};

export const clearSupportPassword = (): void => {
  sessionStorage.removeItem('support_password');
};

export const isSupportAuthenticated = (): boolean => !!getPassword();

// ── Fetch wrapper ──────────────────────────────────────────

async function supportFetch(endpoint: string, options: RequestInit = {}): Promise<any> {
  const password = getPassword();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };
  if (password) headers['x-developer-password'] = password;

  const response = await fetch(`${API_BASE}${endpoint}`, { ...options, headers });
  return response.json();
}

// ── Auth ───────────────────────────────────────────────────

export async function verifyPassword(password: string): Promise<{ success: boolean; error?: string }> {
  try {
    const response = await fetch(`${API_BASE}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-developer-password': password,
      },
    });
    const data = await response.json();
    if (data.success) setSupportPassword(password);
    return data;
  } catch {
    return { success: false, error: 'Failed to connect to server' };
  }
}

// ── Dashboard ──────────────────────────────────────────────

export async function getDashboardStats() {
  try {
    return await supportFetch('/dashboard');
  } catch {
    return { success: false, error: 'Failed to fetch dashboard' };
  }
}

// ── Users ──────────────────────────────────────────────────

export async function searchUsers(q: string) {
  try {
    return await supportFetch(`/users/search?q=${encodeURIComponent(q)}`);
  } catch {
    return { success: false, error: 'Failed to search users' };
  }
}

export async function searchPlayers(q: string) {
  try {
    return await supportFetch(`/users/search?q=${encodeURIComponent(q)}&type=player`);
  } catch {
    return { success: false, error: 'Failed to search players' };
  }
}

export async function searchAdmins(q: string) {
  try {
    return await supportFetch(`/users/search?q=${encodeURIComponent(q)}&type=admin`);
  } catch {
    return { success: false, error: 'Failed to search admins' };
  }
}

export async function getUserProfile(userId: string) {
  try {
    return await supportFetch(`/users/${userId}`);
  } catch {
    return { success: false, error: 'Failed to fetch user profile' };
  }
}

export async function sendPasswordResetEmail(userId: string) {
  try {
    return await supportFetch(`/users/${userId}/reset-password-email`, { method: 'POST' });
  } catch {
    return { success: false, error: 'Failed to send reset email' };
  }
}

export async function setTemporaryPassword(userId: string, password: string) {
  try {
    return await supportFetch(`/users/${userId}/set-temporary-password`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
  } catch {
    return { success: false, error: 'Failed to set password' };
  }
}

export async function updateUserAccount(
  userId: string,
  data: { email?: string; fullName?: string; phone?: string; userType?: string }
) {
  try {
    return await supportFetch(`/users/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  } catch {
    return { success: false, error: 'Failed to update user' };
  }
}

export async function globalSearch(q: string) {
  try {
    return await supportFetch(`/search?q=${encodeURIComponent(q)}`);
  } catch {
    return { success: false, error: 'Failed to search' };
  }
}

// ── Facilities ─────────────────────────────────────────────

export async function getFacilities() {
  try {
    return await supportFetch('/facilities');
  } catch {
    return { success: false, error: 'Failed to fetch facilities' };
  }
}

export async function getFacility(id: string) {
  try {
    return await supportFetch(`/facilities/${id}`);
  } catch {
    return { success: false, error: 'Failed to fetch facility' };
  }
}

export async function updateFacility(id: string, data: Record<string, any>) {
  try {
    return await supportFetch(`/facilities/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  } catch {
    return { success: false, error: 'Failed to update facility' };
  }
}

export async function getFacilityDeletePreview(id: string) {
  try {
    return await supportFetch(`/facilities/${id}/delete-preview`);
  } catch {
    return { success: false, error: 'Failed to load delete preview' };
  }
}

export async function deleteFacility(id: string) {
  try {
    return await supportFetch(`/facilities/${id}`, { method: 'DELETE' });
  } catch {
    return { success: false, error: 'Failed to delete facility' };
  }
}

// ── Courts ─────────────────────────────────────────────────

export async function getFacilityCourts(facilityId: string) {
  try {
    return await supportFetch(`/facilities/${facilityId}/courts`);
  } catch {
    return { success: false, error: 'Failed to fetch courts' };
  }
}

export async function updateCourt(courtId: string, data: Record<string, any>) {
  try {
    return await supportFetch(`/courts/${courtId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  } catch {
    return { success: false, error: 'Failed to update court' };
  }
}

// ── Members ────────────────────────────────────────────────

export async function getFacilityMembers(facilityId: string, search?: string, status?: string) {
  try {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (status) params.append('status', status);
    return await supportFetch(`/facilities/${facilityId}/members?${params}`);
  } catch {
    return { success: false, error: 'Failed to fetch members' };
  }
}

export async function updateMember(facilityId: string, userId: string, data: Record<string, any>) {
  try {
    return await supportFetch(`/members/${facilityId}/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  } catch {
    return { success: false, error: 'Failed to update member' };
  }
}

export async function toggleMemberAdmin(facilityId: string, userId: string, isAdmin: boolean) {
  try {
    return await supportFetch(`/members/${facilityId}/${userId}/admin`, {
      method: 'PUT',
      body: JSON.stringify({ isAdmin }),
    });
  } catch {
    return { success: false, error: 'Failed to toggle admin' };
  }
}

// ── Bookings ───────────────────────────────────────────────

export async function getFacilityBookings(
  facilityId: string,
  filters?: { status?: string; startDate?: string; endDate?: string }
) {
  try {
    const params = new URLSearchParams();
    if (filters?.status) params.append('status', filters.status);
    if (filters?.startDate) params.append('startDate', filters.startDate);
    if (filters?.endDate) params.append('endDate', filters.endDate);
    return await supportFetch(`/facilities/${facilityId}/bookings?${params}`);
  } catch {
    return { success: false, error: 'Failed to fetch bookings' };
  }
}

export async function updateBookingStatus(bookingId: string, status: string) {
  try {
    return await supportFetch(`/bookings/${bookingId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  } catch {
    return { success: false, error: 'Failed to update booking' };
  }
}

// ── Rules ─────────────────────────────────────────────────

export async function getFacilityRules(facilityId: string) {
  try {
    const response = await fetch(`${API_BASE_URL}/api/rules/facility/${facilityId}/effective`);
    return response.json();
  } catch {
    return { success: false, error: 'Failed to fetch rules' };
  }
}

export async function updateFacilityRule(facilityId: string, ruleCode: string, data: { is_enabled: boolean; rule_config: any }) {
  try {
    const response = await fetch(`${API_BASE_URL}/api/rules/facility/${facilityId}/${ruleCode}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return response.json();
  } catch {
    return { success: false, error: 'Failed to update rule' };
  }
}

// ── Feature Flags ──────────────────────────────────────────

export async function getFacilityFeatureFlags(facilityId: string) {
  try {
    return await supportFetch(`/facilities/${facilityId}/features`);
  } catch {
    return { success: false, error: 'Failed to fetch feature flags' };
  }
}

export async function updateFacilityFeatureFlag(facilityId: string, featureKey: string, enabled: boolean) {
  try {
    return await supportFetch(`/facilities/${facilityId}/features/${featureKey}`, {
      method: 'PATCH',
      body: JSON.stringify({ is_enabled: enabled }),
    });
  } catch {
    return { success: false, error: 'Failed to update feature flag' };
  }
}

// ── Violations ─────────────────────────────────────────────

export async function getFacilityViolations(facilityId: string) {
  try {
    return await supportFetch(`/facilities/${facilityId}/violations`);
  } catch {
    return { success: false, error: 'Failed to fetch violations' };
  }
}

// ── Subscriptions ──────────────────────────────────────────

export async function getSubscriptions(filters?: { status?: string; search?: string }) {
  try {
    const params = new URLSearchParams();
    if (filters?.status) params.append('status', filters.status);
    if (filters?.search) params.append('search', filters.search);
    return await supportFetch(`/subscriptions?${params}`);
  } catch {
    return { success: false, error: 'Failed to fetch subscriptions' };
  }
}

export async function updateSubscription(facilityId: string, data: Record<string, any>) {
  try {
    return await supportFetch(`/subscriptions/${facilityId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  } catch {
    return { success: false, error: 'Failed to update subscription' };
  }
}

export async function getSubscriptionPayments(facilityId: string) {
  try {
    return await supportFetch(`/subscriptions/${facilityId}/payments`);
  } catch {
    return { success: false, error: 'Failed to fetch payments' };
  }
}

// ── Promo Codes ────────────────────────────────────────────

export async function getPromoCodes() {
  try {
    return await supportFetch('/promo-codes');
  } catch {
    return { success: false, error: 'Failed to fetch promo codes' };
  }
}

export async function createPromoCode(data: Record<string, any>) {
  try {
    return await supportFetch('/promo-codes', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  } catch {
    return { success: false, error: 'Failed to create promo code' };
  }
}

export async function updatePromoCode(id: string, data: Record<string, any>) {
  try {
    return await supportFetch(`/promo-codes/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  } catch {
    return { success: false, error: 'Failed to update promo code' };
  }
}

// ── Developer Messaging ───────────────────────────────────

export interface BroadcastFilters {
  recipientType?: 'player' | 'admin';
  audience: 'all' | 'facility' | 'specific';
  facilityId?: string;
  userIds?: string[];
  neverMessagedOnly?: boolean;
  joinedFrom?: string;
  joinedTo?: string;
}

export async function previewDeveloperMessages(filters: BroadcastFilters) {
  try {
    return await supportFetch('/messages/preview', {
      method: 'POST',
      body: JSON.stringify(filters),
    });
  } catch {
    return { success: false, error: 'Failed to preview recipients' };
  }
}

export async function sendDeveloperMessages(filters: BroadcastFilters, messageText: string) {
  try {
    return await supportFetch('/messages/send', {
      method: 'POST',
      body: JSON.stringify({ ...filters, messageText }),
    });
  } catch {
    return { success: false, error: 'Failed to send messages' };
  }
}

export async function getTeamConversations() {
  try {
    return await supportFetch('/messages/conversations');
  } catch {
    return { success: false, error: 'Failed to load conversations' };
  }
}

export async function getTeamConversationMessages(conversationId: string) {
  try {
    return await supportFetch(`/messages/conversations/${conversationId}`);
  } catch {
    return { success: false, error: 'Failed to load conversation' };
  }
}

export async function replyToTeamConversation(conversationId: string, messageText: string) {
  try {
    return await supportFetch(`/messages/conversations/${conversationId}/reply`, {
      method: 'POST',
      body: JSON.stringify({ messageText }),
    });
  } catch {
    return { success: false, error: 'Failed to send reply' };
  }
}

// ── Content reports ────────────────────────────────────────

export async function getContentReports(status: 'open' | 'closed' = 'open') {
  try {
    return await supportFetch(`/content-reports?status=${status}`);
  } catch {
    return { success: false, error: 'Failed to fetch content reports' };
  }
}

export async function resolveContentReport(reportId: string, action: 'remove' | 'dismiss') {
  try {
    return await supportFetch(`/content-reports/${reportId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
  } catch {
    return { success: false, error: 'Failed to update content report' };
  }
}

// ── App launch email ───────────────────────────────────────

export async function getAppLaunchEmail() {
  try {
    return await supportFetch('/app-launch-email');
  } catch {
    return { success: false, error: 'Failed to load the app launch email' };
  }
}

export async function sendAppLaunchTestEmail(email: string, name?: string) {
  try {
    return await supportFetch('/app-launch-email/test', {
      method: 'POST',
      body: JSON.stringify({ email, name }),
    });
  } catch {
    return { success: false, error: 'Failed to reach the server' };
  }
}

export async function startAppLaunchEmailSend(expectedCount: number) {
  try {
    return await supportFetch('/app-launch-email/send', {
      method: 'POST',
      body: JSON.stringify({ expectedCount }),
    });
  } catch {
    return { success: false, error: 'Failed to reach the server' };
  }
}

// ── Newsletters ────────────────────────────────────────────

export type NewsletterAudience =
  | 'all_admins'
  | 'selected_admins'
  | 'all_players'
  | 'selected_players'
  | 'all_clubs'
  | 'selected_clubs';

export interface NewsletterDraft {
  subject: string;
  preheader?: string | null;
  body: string;
  audience: NewsletterAudience;
  /** User ids (selected admins/players) or facility ids (selected clubs). */
  targetIds: string[];
  /** User ids left out of an "all" audience. */
  excludedIds: string[];
}

export interface NewsletterTarget {
  id: string;
  label: string;
  detail: string | null;
}

export async function searchNewsletterPeople(role: 'admins' | 'players', q: string) {
  try {
    return await supportFetch(`/newsletters/people?role=${role}&q=${encodeURIComponent(q)}`);
  } catch {
    return { success: false, error: 'Search failed' };
  }
}

/** Everyone an "all" audience reaches before anyone is left out. */
export async function listNewsletterAudiencePeople(audience: NewsletterAudience) {
  try {
    return await supportFetch(`/newsletters/audience-people?audience=${encodeURIComponent(audience)}`);
  } catch {
    return { success: false, error: 'Failed to load who it goes to' };
  }
}

export async function listNewsletterClubs() {
  try {
    return await supportFetch('/newsletters/clubs');
  } catch {
    return { success: false, error: 'Failed to load clubs' };
  }
}

export async function countNewsletterAudience(audience: NewsletterAudience, targetIds: string[], excludedIds: string[]) {
  try {
    return await supportFetch('/newsletters/count', {
      method: 'POST',
      body: JSON.stringify({ audience, targetIds, excludedIds }),
    });
  } catch {
    return { success: false, error: 'Failed to count recipients' };
  }
}

export async function listNewsletters() {
  try {
    return await supportFetch('/newsletters');
  } catch {
    return { success: false, error: 'Failed to load newsletters' };
  }
}

export async function getNewsletterSummary(id: string) {
  try {
    return await supportFetch(`/newsletters/${id}`);
  } catch {
    return { success: false, error: 'Failed to load the newsletter' };
  }
}

export async function saveNewsletter(draft: NewsletterDraft, id?: string | null) {
  try {
    return await supportFetch(id ? `/newsletters/${id}` : '/newsletters', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(draft),
    });
  } catch {
    return { success: false, error: 'Failed to reach the server' };
  }
}

export async function deleteNewsletterDraft(id: string) {
  try {
    return await supportFetch(`/newsletters/${id}`, { method: 'DELETE' });
  } catch {
    return { success: false, error: 'Failed to reach the server' };
  }
}

export async function sendNewsletterTestEmail(email: string, draft: Omit<NewsletterDraft, 'audience' | 'targetIds' | 'excludedIds'>) {
  try {
    return await supportFetch('/newsletters/test', {
      method: 'POST',
      body: JSON.stringify({ ...draft, email }),
    });
  } catch {
    return { success: false, error: 'Failed to reach the server' };
  }
}

export async function startNewsletterSend(id: string, expectedCount: number) {
  try {
    return await supportFetch(`/newsletters/${id}/send`, {
      method: 'POST',
      body: JSON.stringify({ expectedCount }),
    });
  } catch {
    return { success: false, error: 'Failed to reach the server' };
  }
}
