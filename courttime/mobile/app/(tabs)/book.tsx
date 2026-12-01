/**
 * Book Court Tab
 * Calendar date picker → court selector → time slot grid → booking details → confirm
 */

import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  RefreshControl,
  Modal,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  LayoutAnimation,
  useWindowDimensions,
  Switch,
} from 'react-native';
import type { LayoutChangeEvent } from 'react-native';
import { showAlert, showApiErrorAlert } from '../../src/utils/alert';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { hapticSuccess, hapticError } from '../../src/utils/haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { MiniCalendar } from '../../src/components/MiniCalendar';
import { CourtCalendarGrid } from '../../src/components/CourtCalendarGrid';
import { ReservationSheet } from '../../src/components/ReservationSheet';
import { EditBookingModal } from '../../src/components/EditBookingModal';
import { QuickReserveSheet } from '../../src/components/QuickReserveSheet';
import { filterCourtsByType, getCourtTypes } from '../../../shared/utils/courtTypeFilter';
import { ScheduleOverview } from '../../src/components/ScheduleOverview';
import { TimePicker, PICKER_HEIGHT } from '../../src/components/TimePicker';
import { useAuth } from '../../src/contexts/AuthContext';
import { api, paymentApi } from '../../src/api/client';
import { courtBookingCheckoutUrls } from '../../../shared/utils/mobileCheckoutUrls';
import {
  courtGuestFeeCents,
  courtBallMachineFeeCents,
  courtRequiresPayment,
  formatCentsAsUsd,
  openStripeCheckout,
  scaleHourlyFeeCents,
} from '../../src/utils/payments';
import { Colors, Gradients, Spacing, FontSize, BorderRadius, TouchTarget, FontFamily, Shadows } from '../../src/constants/theme';
import type { Court } from '../../src/types/database';
import { sortCourtsForDisplay } from '../../../shared/utils/courtDisplayOrder';
import { createRouteErrorBoundary } from '../../src/components/RouteErrorBoundary';
import { Button } from '../../src/components/Button';
import { Input } from '../../src/components/Input';
import { Card } from '../../src/components/Card';
import type { BookingWithDetails } from '../../src/types/database';
import { OfflineBanner } from '../../src/components/OfflineBanner';
import { EmptyState } from '../../src/components/EmptyState';
import { useOfflineApi } from '../../src/hooks/useOfflineApi';
import {
  offerAddBookingToCalendar,
  fetchBookingCalendarDetails,
  addBookingToCalendarWithFeedback,
  bookingWithDetailsToCalendarDetails,
} from '../../src/utils/bookingCalendar';
import { maybeAskForReview } from '../../src/utils/reviewPrompt';
import { userFacingApiMessage, type ApiFailureShape } from '../../src/utils/apiUserMessages';
import {
  BHR_RESERVATION_TYPE_KEYS,
  MEDLOCK_RESERVATION_TYPE_KEYS,
  DEER_LAKE_RESERVATION_TYPE_KEYS,
  reservationTypeKeysForCourts,
  reservationTypeKeysForRole,
  RESERVATION_LABEL_TYPE_KEYS,
  getBookingTypeLabel,
  type BookingTypeKey,
} from '../../../shared/constants/bookingTypes';
import { fetchStrikeLockout, type StrikeLockoutStatus } from '../../../shared/utils/strikeLockout';
import { StrikeLockoutBanner } from '../../src/components/StrikeLockoutBanner';
import { BookingWindowBanner } from '../../src/components/BookingWindowBanner';
import {
  bookingWindowBlockedMessage,
  cutoffFromWindowInfo,
  endsAfterBookingCutoff,
  formatHourLabel,
  isDateFullyLockedByCutoff,
  type BookingWindowInfo,
} from '../../../shared/utils/bookingWindow';
import { useFeatureFlags } from '../../src/contexts/FeatureFlagContext';
import { ballMachineEndpoints } from '../../src/api/endpoints';
import {
  CourtWaiverAcceptanceModal,
  useCourtWaiverGate,
} from '../../src/components/CourtWaiverGate';
import {
  SplitPaymentPicker,
  type SplitPaymentMember,
} from '../../src/components/SplitPaymentPicker';
import { FEATURE_FLAGS } from '../../../shared/constants/featureFlags';
import {
  expandWeeklyDates,
  normalizeWeekdays,
  singleDateRule,
  WEEKDAY_NAMES,
} from '../../../shared/utils/recurrence';
import {
  buildTimeSlotsFromAvailability,
  parseHHMMToMinutes,
  formatMinutesAsHHMM,
  type CourtAvailabilityData,
  type TimeSlot,
} from '../../../shared/utils/courtAvailability';

export const ErrorBoundary = createRouteErrorBoundary('Book');

type BookModalKind = 'booking' | 'violations' | null;

function paramString(v: string | string[] | undefined): string | undefined {
  if (v == null) return undefined;
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.length > 0 ? s : undefined;
}

function formatTimeForToast(startHHMM: string): string {
  if (!startHHMM || !startHHMM.includes(':')) return startHHMM || '';
  const [hStr, mStr] = startHHMM.split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr || '0', 10);
  if (Number.isNaN(h) || Number.isNaN(m)) return startHHMM;
  const d = new Date(1970, 0, 1, h, m, 0, 0);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

type AvailabilityResponse = CourtAvailabilityData;

function computeAvailableEndTimesHHMM(slots: TimeSlot[], startHHMM: string): string[] {
  const startMin = parseHHMMToMinutes(startHHMM);
  const slotDur =
    slots.length >= 2
      ? parseHHMMToMinutes(slots[1].startTime) - parseHHMMToMinutes(slots[0].startTime)
      : 30;
  const lastSlot = slots[slots.length - 1];
  const closeMin = lastSlot ? parseHHMMToMinutes(lastSlot.endTime) : startMin + 120;
  let maxEnd = closeMin;
  for (const slot of slots) {
    const slotMin = parseHHMMToMinutes(slot.startTime);
    if (slotMin > startMin && !slot.available) {
      maxEnd = slotMin;
      break;
    }
  }
  const ends: string[] = [];
  for (let m = startMin + slotDur; m <= maxEnd; m += slotDur) {
    ends.push(formatMinutesAsHHMM(m));
  }
  return ends;
}

interface RuleViolation {
  ruleCode: string;
  ruleName: string;
  message: string;
  severity?: string;
}

/** Web caps guests at 3 per booking; keep the two in step. */
type BallMachineOption = { id: string; name?: string; isActive?: boolean };

const MAX_GUESTS = 3;
const GUEST_COUNT_OPTIONS = [0, 1, 2, 3] as const;

function bookingTypeLabel(typeKey: string): string {
  return getBookingTypeLabel(typeKey);
}

/** Dimmed overlay visible above the booking sheet */
const BOOKING_MODAL_OVERLAY_TOP = 24;
/** Minimum sheet height so time pickers + confirm button remain usable on small phones */
const BOOKING_MODAL_MIN_HEIGHT = 360;
/** Gap left under the day grid, which otherwise runs to the bottom of the screen. */
const DAY_GRID_TRAILING_SPACE = Spacing.xs;

export default function BookCourtScreen() {
  const { height: windowHeight } = useWindowDimensions();
  /** Bottom edge of the Book scroll area in window coords, so the month overview can stretch down to it. */
  const screenRootRef = useRef<View>(null);
  const [scrollAreaBottomY, setScrollAreaBottomY] = useState<number | null>(null);
  /** Book scroll area height, and where the day grid starts inside it: the grid fills the space between. */
  const [screenRootHeight, setScreenRootHeight] = useState<number | null>(null);
  const [gridTopY, setGridTopY] = useState<number | null>(null);
  const onScreenRootLayout = useCallback((e: LayoutChangeEvent) => {
    setScreenRootHeight(e.nativeEvent.layout.height);
    screenRootRef.current?.measureInWindow((_x, y, _w, h) => {
      if (Number.isFinite(y) && Number.isFinite(h) && h > 0) setScrollAreaBottomY(y + h);
    });
  }, []);
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{
    facilityId?: string;
    bookingDate?: string;
    bookingId?: string;
    bookingPaymentSuccess?: string;
    bookingPaymentCancelled?: string;
    splitPaymentSuccess?: string;
    session_id?: string;
  }>();
  const { user, facilityId, facilities, setFacilityId, selectedBookDate, setSelectedBookDate, refreshTermsStatus } = useAuth();
  const { bannerState, lastCachedAt, retryConnectivity } = useOfflineApi();
  const { isFeatureEnabled, flagsLoaded, flagsUnknown, refreshFlags } = useFeatureFlags();
  const waiverGate = useCourtWaiverGate();
  const facilityList = facilities ?? [];
  const currentFacilityName = facilityList.find(f => f.id === facilityId)?.name;
  /** Avoid applying slot results from a stale availability request after the user picks another court on the grid. */
  const selectedCourtIdRef = useRef<string | null>(null);
  const [courts, setCourts] = useState<Court[]>([]);
  /** False until the first court list comes back, so the grid shows loading instead of "No courts available". */
  const [courtsLoaded, setCourtsLoaded] = useState(false);
  // Web's court-type filter above the calendar (null = all courts).
  const [courtTypeFilter, setCourtTypeFilter] = useState<string | null>(null);
  const courtTypes = useMemo(() => getCourtTypes(courts), [courts]);
  const visibleCourts = useMemo(() => filterCourtsByType(courts, courtTypeFilter), [courts, courtTypeFilter]);
  const [editingBooking, setEditingBooking] = useState<BookingWithDetails | null>(null);
  const [showQuickReserve, setShowQuickReserve] = useState(false);
  const [selectedDate, setSelectedDate] = useState(selectedBookDate || getTodayString());
  const [selectedCourt, setSelectedCourt] = useState<Court | null>(null);
  // Days-in-advance window the server enforces for this member. The cutoff rolls forward
  // on the hour, so refetch at each top of the hour as well as per selected day.
  const [bookingWindow, setBookingWindow] = useState<BookingWindowInfo | null>(null);
  const [bookingWindowHourTick, setBookingWindowHourTick] = useState(0);
  useEffect(() => {
    const timer = setTimeout(
      () => setBookingWindowHourTick((t) => t + 1),
      3600000 - (Date.now() % 3600000) + 2000
    );
    return () => clearTimeout(timer);
  }, [bookingWindowHourTick]);
  useEffect(() => {
    if (!facilityId) {
      setBookingWindow(null);
      return;
    }
    let cancelled = false;
    void api.get(`/api/rules/booking-window/${facilityId}`).then((res) => {
      if (cancelled) return;
      const data = res.success ? (res.data as BookingWindowInfo | undefined) : undefined;
      setBookingWindow(data ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [facilityId, selectedDate, bookingWindowHourTick]);
  const bookingCutoff = cutoffFromWindowInfo(bookingWindow);
  const bookingCutoffMessage =
    bookingCutoff && bookingWindow?.maxDaysAhead != null
      ? bookingWindowBlockedMessage(bookingWindow.maxDaysAhead, bookingCutoff)
      : null;
  const selectedDateFullyLocked = isDateFullyLockedByCutoff(selectedDate, bookingCutoff);
  const bookingWindowNotice = !bookingCutoff
    ? null
    : selectedDateFullyLocked
      ? `This date isn't open for booking yet. ${bookingCutoffMessage}`
      : selectedDate === bookingCutoff.cutoffYmd
        ? `Times on this day open hour by hour. Right now reservations must end by ${formatHourLabel(bookingCutoff.cutoffTime)}; later times unlock each hour.`
        : null;
  /** Grid rows starting at or after this time aren't open yet. */
  const gridLockedFromTime = !bookingCutoff
    ? null
    : selectedDateFullyLocked
      ? '00:00'
      : selectedDate === bookingCutoff.cutoffYmd
        ? bookingCutoff.cutoffTime
        : null;
  const endsAfterCutoff = (startTime: string, endTime: string) =>
    endsAfterBookingCutoff(selectedDate, startTime, endTime, bookingCutoff);
  const [timeSlots, setTimeSlots] = useState<TimeSlot[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [strikeLockout, setStrikeLockout] = useState<StrikeLockoutStatus | null>(null);
  const [booking, setBooking] = useState(false);
  const [quickReserving, setQuickReserving] = useState(false);
  const [calendarExpanded, setCalendarExpanded] = useState(false);
  const [topInfoExpanded, setTopInfoExpanded] = useState(false);
  /** When the day grid has a finger down, disable the outer Book ScrollView so it does not steal vertical drags. */
  const [calendarScrollLocked, setCalendarScrollLocked] = useState(false);
  const bookScrollRef = useRef<ScrollView>(null);
  const onCalendarInteractionLock = useCallback((locked: boolean) => {
    // Native prop first: waiting on this screen's re-render lets the page scroll steal the drag.
    (bookScrollRef.current as any)?.setNativeProps?.({ scrollEnabled: !locked });
    setCalendarScrollLocked(locked);
  }, []);

  const onRequestTodayForGrid = useCallback(() => {
    setSelectedDate(getTodayString());
    setSelectedCourt(null);
  }, []);

  // Booking / rule violations: single modal kind so only one native Modal is active
  const [modalKind, setModalKind] = useState<BookModalKind>(null);
  const [selectedSlot, setSelectedSlot] = useState<TimeSlot | null>(null);
  const [bookingType, setBookingType] = useState('match');
  const [bookingNotes, setBookingNotes] = useState('');
  const [modalStartTime, setModalStartTime] = useState('');
  const [modalEndTime, setModalEndTime] = useState('');
  const [additionalCourtIds, setAdditionalCourtIds] = useState<string[]>([]);
  const [additionalCourtsExpanded, setAdditionalCourtsExpanded] = useState(false);
  const [recurringBookingExpanded, setRecurringBookingExpanded] = useState(false);
  const [recurringBookingEnabled, setRecurringBookingEnabled] = useState(false);
  const [recurringDays, setRecurringDays] = useState<string[]>([]);
  const [recurringEndDate, setRecurringEndDate] = useState('');
  // Web collects a guest count (0-3) and a name per guest; mobile sent only a
  // bringGuest boolean, so admins saw nameless guests on the reservation.
  const [guestCount, setGuestCount] = useState(0);
  const [guestNames, setGuestNames] = useState<string[]>([]);
  /** Day is the default; the overview is an alternative behind week_month_view. */
  const [calendarViewMode, setCalendarViewMode] = useState<'day' | 'overview'>('day');
  const [splitPayment, setSplitPayment] = useState(false);
  const [splitMembers, setSplitMembers] = useState<SplitPaymentMember[]>([]);
  const bringGuest = guestCount > 0;
  const [addBallMachine, setAddBallMachine] = useState(false);
  /**
   * Named machines, for facilities with more than one. With 2+ active machines
   * the server rejects a booking that does not say which — "Choose which ball
   * machine to add" — so the picker is required, not cosmetic.
   */
  const [ballMachines, setBallMachines] = useState<BallMachineOption[]>([]);
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(null);

  // Rule violations modal payload (shown when modalKind === 'violations')
  const [violations, setViolations] = useState<RuleViolation[]>([]);
  const [warnings, setWarnings] = useState<RuleViolation[]>([]);
  const isAdmin = user?.adminFacilities?.includes(facilityId || '') || false;
  // Mirrors web (BookingWizard / QuickReservePopup): admins always have these,
  // members get them only where the facility has turned the flag on.
  const canBookAdditionalCourts = isAdmin || isFeatureEnabled(FEATURE_FLAGS.PLAYER_MULTIPLE_COURTS);
  const canUseRecurring = isAdmin || isFeatureEnabled(FEATURE_FLAGS.PLAYER_RECURRING_BOOKINGS);
  // Reservation type list, same precedence as web's BookingWizard: Deer Lake's
  // list replaces the standard one, BHR's appends "Party" to it.
  const universityClubGuestFee = isFeatureEnabled(FEATURE_FLAGS.UNIVERSITY_CLUB_GUEST_FEE);
  const weekMonthViewEnabled = isFeatureEnabled(FEATURE_FLAGS.WEEK_MONTH_VIEW);
  const splitCourtPaymentsEnabled = isFeatureEnabled(FEATURE_FLAGS.SPLIT_COURT_PAYMENTS);
  const postPlaySettlementEnabled = isFeatureEnabled(FEATURE_FLAGS.POST_PLAY_SETTLEMENT);
  const deerLakeReservationTypes = isFeatureEnabled(FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES);
  const bhrReservationTypes = isFeatureEnabled(FEATURE_FLAGS.BHR_RESERVATION_TYPES);
  // Deer Lake: members only see the types open to everyone; admins get them all.
  const baseReservationTypeKeys = deerLakeReservationTypes
    ? reservationTypeKeysForRole(DEER_LAKE_RESERVATION_TYPE_KEYS, isAdmin)
    : isFeatureEnabled(FEATURE_FLAGS.MEDLOCK_RESERVATION_TYPES)
      ? MEDLOCK_RESERVATION_TYPE_KEYS
      : bhrReservationTypes
        ? BHR_RESERVATION_TYPE_KEYS
        : RESERVATION_LABEL_TYPE_KEYS;
  // Deer Lake: tennis courts only offer tennis types, pickleball courts only
  // pickleball types; a mixed selection keeps the types that fit both.
  const reservationTypeKeys = useMemo(() => {
    const ids = selectedCourt ? [selectedCourt.id, ...additionalCourtIds.filter((id) => id !== selectedCourt.id)] : [];
    return reservationTypeKeysForCourts(
      baseReservationTypeKeys,
      ids.map((id) => courts.find((c) => c.id === id)?.courtType ?? (id === selectedCourt?.id ? selectedCourt?.courtType : undefined)),
    );
  }, [baseReservationTypeKeys, selectedCourt, additionalCourtIds, courts]);
  // The 'match' default is not in Deer Lake's list. Without this the chip row
  // would show nothing selected while still sending a type the facility does
  // not use — and the required-type check below would wave it through.
  useEffect(() => {
    if (bookingType && !reservationTypeKeys.includes(bookingType as BookingTypeKey)) {
      setBookingType('');
    }
  }, [reservationTypeKeys, bookingType]);
  const [selectedCalendarBooking, setSelectedCalendarBooking] = useState<BookingWithDetails | null>(null);
  const [courtLoadError, setCourtLoadError] = useState<ApiFailureShape | null>(null);
  const showingDayGrid = !!facilityId && !courtLoadError && !(weekMonthViewEnabled && calendarViewMode === 'overview');

  function getTodayString() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  useEffect(() => {
    const fid = paramString(params.facilityId);
    const bdate = paramString(params.bookingDate);
    if (fid && facilityList.some(f => f.id === fid)) {
      setFacilityId(fid);
    }
    if (bdate && /^\d{4}-\d{2}-\d{2}$/.test(bdate)) {
      setSelectedBookDate(bdate);
      setSelectedDate(bdate);
      setSelectedCourt(null);
      router.setParams({ bookingDate: undefined });
    }
  }, [params.facilityId, params.bookingDate, facilityList, setFacilityId, setSelectedBookDate]);

  useEffect(() => {
    if (selectedBookDate && selectedBookDate !== selectedDate) {
      setSelectedDate(selectedBookDate);
      setSelectedCourt(null);
    }
  }, [selectedBookDate]);

  // Opening the Book tab always lands on today, not the day last viewed. A
  // deep link carrying its own bookingDate (push notification) still wins; the
  // effect above consumes and clears that param, so it only wins once.
  const deepLinkBookingDateRef = useRef<string | undefined>(undefined);
  deepLinkBookingDateRef.current = paramString(params.bookingDate);
  const selectedDateRef = useRef(selectedDate);
  selectedDateRef.current = selectedDate;
  useFocusEffect(
    useCallback(() => {
      if (deepLinkBookingDateRef.current) return;
      const today = getTodayString();
      if (selectedDateRef.current === today) return;
      setSelectedDate(today);
      setSelectedCourt(null);
    }, [])
  );

  useEffect(() => {
    if (!user?.id) return;
    void refreshTermsStatus();
  }, [user?.id, facilityId, refreshTermsStatus]);

  useEffect(() => {
    setSelectedBookDate(selectedDate);
  }, [selectedDate, setSelectedBookDate]);

  useEffect(() => {
    selectedCourtIdRef.current = selectedCourt?.id ?? null;
  }, [selectedCourt?.id]);

  useEffect(() => {
    if (modalKind !== null) {
      return;
    }
    setSelectedSlot(null);
    setBookingType('match');
    setBookingNotes('');
    setModalStartTime('');
    setModalEndTime('');
    setAdditionalCourtIds([]);
    setAdditionalCourtsExpanded(false);
    setRecurringBookingExpanded(false);
    setRecurringBookingEnabled(false);
    setRecurringDays([]);
    setRecurringEndDate('');
    setGuestCount(0);
    setGuestNames([]);
    setSplitPayment(false);
    setSplitMembers([]);
    setAddBallMachine(false);
  }, [modalKind]);

  useEffect(() => {
    if (!facilityId) {
      setBallMachines([]);
      return;
    }
    let cancelled = false;
    void ballMachineEndpoints
      .status(facilityId)
      .then((res) => {
        if (cancelled) return;
        const payload = res.success ? (res.data as { machines?: unknown }) : null;
        setBallMachines(Array.isArray(payload?.machines) ? (payload.machines as BallMachineOption[]) : []);
      })
      .catch(() => {
        if (!cancelled) setBallMachines([]);
      });
    return () => {
      cancelled = true;
    };
  }, [facilityId]);

  const activeBallMachines = useMemo(
    () => ballMachines.filter((m) => m.isActive !== false),
    [ballMachines]
  );

  // 0 machines: legacy facility, no picker. 1: auto-selected. 2+: must choose.
  useEffect(() => {
    if (activeBallMachines.length === 1) {
      setSelectedMachineId(activeBallMachines[0]!.id);
    } else if (!activeBallMachines.some((m) => m.id === selectedMachineId)) {
      setSelectedMachineId(null);
    }
  }, [activeBallMachines, selectedMachineId]);

  const primaryCourtGuestFee = selectedCourt ? courtGuestFeeCents(selectedCourt) : null;
  const primaryCourtBallMachineFee = selectedCourt ? courtBallMachineFeeCents(selectedCourt) : null;
  const selectedCourtRequiresPayment = selectedCourt ? courtRequiresPayment(selectedCourt) : false;
  const bookingCheckoutUrls = courtBookingCheckoutUrls();

  // ── Fetch courts ──
  const fetchCourts = useCallback(async () => {
    if (!facilityId) {
      setCourts([]);
      setCourtLoadError(null);
      return;
    }
    console.log('[book] fetch courts', {
      facilityId,
      selectedDate,
      courtsUrl: `/api/facilities/${facilityId}/courts`,
      bookingsUrl: `/api/bookings/facility/${facilityId}?date=${selectedDate}`,
      courtConfigFacilityUrl: `/api/court-config/facility/${facilityId}?date=${selectedDate}`,
    });
    const res = await api.get(`/api/facilities/${facilityId}/courts`);
    console.log('[book] courts response', {
      success: res.success,
      errorCategory: res.errorCategory,
      error: res.error,
      hasData: Boolean(res.data),
    });
    if (res.success && res.data) {
      const courtList = Array.isArray(res.data) ? res.data : res.data.courts || [];
      const availableish = courtList.filter((c: Court) => {
        const status = String(c.status || '').toLowerCase();
        return status === '' || status === 'available' || status === 'active';
      });
      const sorted = sortCourtsForDisplay(
        availableish.map((c: any) => ({
          ...c,
          courtType: c.courtType ?? c.court_type,
          courtNumber: c.courtNumber ?? c.court_number,
          parentCourtId: c.parentCourtId ?? c.parent_court_id ?? null,
        }))
      );
      setCourts(sorted.filter((c: any) => !c.isWalkUp) as Court[]);
      setCourtLoadError(null);
    } else {
      setCourts([]);
      setCourtLoadError(res);
    }
    setCourtsLoaded(true);
  }, [facilityId, selectedDate]);

  // ── Fetch time slots ──
  const fetchTimeSlots = useCallback(async () => {
    if (!selectedCourt) {
      setTimeSlots([]);
      return;
    }

    const courtId = selectedCourt.id;
    const res = await api.get(`/api/court-config/${courtId}/availability?date=${selectedDate}`);
    console.log('[book] fetch slot availability', {
      selectedDate,
      url: `/api/court-config/${courtId}/availability?date=${selectedDate}`,
      success: res.success,
      errorCategory: res.errorCategory,
      error: res.error,
      hasData: Boolean(res.data),
    });

    if (selectedCourtIdRef.current !== courtId) {
      return;
    }

    if (res.success && res.data) {
      const data = res.data as AvailabilityResponse;
      setTimeSlots(buildTimeSlotsFromAvailability(data, selectedDate, getTodayString()));
    } else {
      setTimeSlots([]);
    }
  }, [selectedCourt, selectedDate]);

  useEffect(() => {
    fetchCourts();
  }, [fetchCourts]);

  useEffect(() => {
    setSelectedCourt(null);
  }, [facilityId]);

  useEffect(() => {
    if (!user?.id || !facilityId) {
      setStrikeLockout(null);
      return;
    }
    let cancelled = false;
    fetchStrikeLockout((path) => api.get(path), user.id, facilityId).then((status) => {
      if (!cancelled) setStrikeLockout(status);
    });
    return () => {
      cancelled = true;
    };
  }, [user?.id, facilityId]);

  useEffect(() => {
    fetchTimeSlots();
  }, [fetchTimeSlots]);

  /** Bumped after a booking is made, changed or cancelled so the day grid reloads in place. */
  const [gridRefreshKey, setGridRefreshKey] = useState(0);
  const refreshBookedSlots = useCallback(() => {
    setGridRefreshKey((k) => k + 1);
    void fetchTimeSlots();
  }, [fetchTimeSlots]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await fetchCourts();
    await fetchTimeSlots();
    setRefreshing(false);
  }, [fetchCourts, fetchTimeSlots]);

  // Complete paid court booking after Stripe redirect
  useEffect(() => {
    const paymentSuccess = paramString(params.bookingPaymentSuccess);
    const sessionId = paramString(params.session_id);
    if (paymentSuccess !== '1' || !user?.id) return;

    let cancelled = false;

    const finish = async (message: string, bookingDate?: string, bookingId?: string) => {
      if (cancelled) return;
      if (bookingDate && /^\d{4}-\d{2}-\d{2}$/.test(bookingDate)) {
        setSelectedDate(bookingDate);
        setSelectedBookDate(bookingDate);
      }
      hapticSuccess();
      const calendarDetails = bookingId
        ? await fetchBookingCalendarDetails(bookingId, currentFacilityName)
        : null;
      offerAddBookingToCalendar(message, calendarDetails, { alertTitle: 'Payment received' });
      void fetchCourts();
      void fetchTimeSlots();
    };

    void (async () => {
      if (!sessionId || sessionId === '{CHECKOUT_SESSION_ID}') {
        const reconcile = await paymentApi.bookings.reconcilePaidBookings();
        if (!cancelled && reconcile.success && reconcile.count && reconcile.count > 0) {
          const firstRecovered = reconcile.recovered?.[0];
          await finish(
            reconcile.count > 1
              ? `${reconcile.count} paid court reservations are on your calendar.`
              : 'Your paid court reservation is on your calendar.',
            firstRecovered?.bookingDate,
            reconcile.count === 1 ? firstRecovered?.bookingId : undefined
          );
        } else if (!cancelled) {
          showAlert('Payment received', 'Refreshing your calendar…');
          void fetchCourts();
        }
        return;
      }

      const response = await paymentApi.bookings.confirmPayment(sessionId);
      if (cancelled) return;
      if (response.success) {
        const bookingDate = (response as { bookingDate?: string }).bookingDate;
        const confirmedBookingId = (response as { bookingId?: string }).bookingId;
        if (confirmedBookingId) {
          await finish('Your paid court reservation is confirmed.', bookingDate, confirmedBookingId);
          return;
        }
        const reconcile = await paymentApi.bookings.reconcilePaidBookings();
        if (reconcile.success && reconcile.count && reconcile.count > 0) {
          const firstRecovered = reconcile.recovered?.[0];
          await finish(
            'Your paid court reservation is on your calendar.',
            firstRecovered?.bookingDate,
            reconcile.count === 1 ? firstRecovered?.bookingId : undefined
          );
        } else {
          showAlert(
            'Payment received',
            'Your reservation is processing. Pull to refresh if it does not appear.'
          );
        }
      } else {
        showAlert(
          'Payment',
          response.error || 'Could not confirm your reservation yet. Pull to refresh.'
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [params.bookingPaymentSuccess, params.session_id, user?.id, fetchCourts, fetchTimeSlots, setSelectedBookDate, currentFacilityName]);

  // ── Handle calendar grid booking selection ──
  /** Load slot list for this court before opening the modal so TimePickers include the dragged range. */
  async function handleCalendarGridSelection(court: Court, startTime: string, endTime: string) {
    if (bookingCutoffMessage && endsAfterCutoff(startTime, endTime)) {
      showAlert('Not open yet', bookingCutoffMessage);
      return;
    }
    try {
      const start5 = startTime.slice(0, 5);
      const end5 = endTime.slice(0, 5);

      const res = await api.get(`/api/court-config/${court.id}/availability?date=${selectedDate}`);

      let slots: TimeSlot[] = [];
      if (!res.success) {
        showApiErrorAlert(res, 'Could not load open times');
        return;
      }

      if (res.data) {
        slots = buildTimeSlotsFromAvailability(res.data as AvailabilityResponse, selectedDate, getTodayString());
      }

      const starts = slots.filter((s) => s.available).map((s) => s.startTime.slice(0, 5));
      if (starts.length === 0) {
        showAlert(
          'Unavailable',
          'Could not load open times for this court. Pull down to refresh and try again.'
        );
        return;
      }

      let pickStart = start5;
      if (!starts.includes(start5)) {
        const target = parseHHMMToMinutes(start5);
        const future = starts
          .filter((s) => parseHHMMToMinutes(s) >= target)
          .sort((a, b) => parseHHMMToMinutes(a) - parseHHMMToMinutes(b));
        pickStart = future[0] ?? starts[0];
      }

      const endOpts = computeAvailableEndTimesHHMM(slots, pickStart);
      let pickEnd = end5;
      if (endOpts.length === 0) {
        pickEnd = formatMinutesAsHHMM(parseHHMMToMinutes(pickStart) + 30);
      } else if (!endOpts.includes(end5)) {
        const targetEnd = parseHHMMToMinutes(end5);
        const atOrBefore = endOpts.filter((e) => parseHHMMToMinutes(e) <= targetEnd);
        pickEnd =
          atOrBefore.length > 0 ? atOrBefore[atOrBefore.length - 1]! : endOpts[endOpts.length - 1]!;
      }
      if (parseHHMMToMinutes(pickEnd) <= parseHHMMToMinutes(pickStart) && endOpts.length > 0) {
        pickEnd = endOpts[0]!;
      }

      selectedCourtIdRef.current = court.id;
      setTimeSlots(slots);
      setSelectedCourt(court);
      setSelectedSlot({
        startTime: pickStart + ':00',
        endTime: pickEnd + ':00',
        available: true,
      });
      setModalStartTime(pickStart);
      setModalEndTime(pickEnd);
      setBookingType('match');
      setBookingNotes('');
      setAdditionalCourtIds([]);
      setAdditionalCourtsExpanded(false);
      setRecurringBookingExpanded(false);
      setRecurringBookingEnabled(false);
      setRecurringDays([]);
      setRecurringEndDate('');
      setModalKind('booking');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      showAlert('Booking', `Could not open booking from the calendar. ${message}`);
    }
  }

  // ── Quick Reserve (autofill soonest available slot like web) ──
  // Back from Stripe after paying a split share (see splitPaymentCheckoutUrls).
  useEffect(() => {
    if (!params.splitPaymentSuccess) return;
    router.setParams({ splitPaymentSuccess: undefined, session_id: undefined } as never);
    showAlert('Payment received', 'Your share of this reservation is paid.');
    fetchCourts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.splitPaymentSuccess]);

  async function handleQuickReserve() {
    if (!facilityId || courts.length === 0) {
      showAlert('Quick Reserve', 'No courts are available to reserve right now.');
      return;
    }

    setQuickReserving(true);

    const today = getTodayString();

    try {
      const availabilityResults = await Promise.all(
        courts.map(async (court) => {
          const res = await api.get(`/api/court-config/${court.id}/availability?date=${today}`);
          return { court, res };
        })
      );

      type Candidate = { court: Court; startTime: string; endTime: string };
      const candidates: Candidate[] = [];

      for (const { court, res } of availabilityResults) {
        if (!res.success || !res.data) continue;

        const data = res.data as AvailabilityResponse;
        // Same slot computation the calendar grid uses (correctly handles
        // booked/past slots), so Quick Reserve agrees with what's on screen.
        const slots = buildTimeSlotsFromAvailability(data, today, today);
        const slotDur = data.slotDuration || 30;
        const slotsNeeded = Math.ceil(60 / slotDur); // Quick Reserve defaults to 1 hour

        for (let i = 0; i + slotsNeeded <= slots.length; i++) {
          const window = slots.slice(i, i + slotsNeeded);
          const contiguous =
            window.every((s) => s.available) &&
            window.every((s, idx) => idx === 0 || s.startTime === window[idx - 1].endTime);

          if (contiguous) {
            candidates.push({
              court,
              startTime: window[0].startTime,
              endTime: window[window.length - 1].endTime,
            });
            break; // earliest valid slot for this court found
          }
        }
      }

      if (candidates.length === 0) {
        showAlert('Quick Reserve', 'No open 1-hour slots are available today.');
        return;
      }

      candidates.sort((a, b) => a.startTime.localeCompare(b.startTime));
      const best = candidates[0];

      setSelectedDate(today);
      setCalendarExpanded(false);
      setSelectedCourt(best.court);
      setSelectedSlot({ startTime: best.startTime, endTime: best.endTime, available: true });
      setModalStartTime(best.startTime.slice(0, 5));
      setModalEndTime(best.endTime.slice(0, 5));
      setBookingType('match');
      setBookingNotes('');
      setAdditionalCourtIds([]);
      setAdditionalCourtsExpanded(false);
      setRecurringBookingExpanded(false);
      setRecurringBookingEnabled(false);
      setRecurringDays([]);
      setRecurringEndDate('');
      setModalKind('booking');
    } catch {
      showAlert('Quick Reserve', 'Could not load quick reserve availability. Please try again.');
    } finally {
      setQuickReserving(false);
    }
  }

  // ── Calculate duration ──
  function calcDuration(startTime: string, endTime: string): number {
    const [sh, sm] = startTime.split(':').map(Number);
    const [eh, em] = endTime.split(':').map(Number);
    return (eh * 60 + em) - (sh * 60 + sm);
  }

  // ── Submit booking ──
  /**
   * `payAtFrontDesk` books without a Stripe checkout, for facilities with the
   * University Club guest fee flag on — the member settles at the desk.
   */
  async function handleConfirmBooking(payAtFrontDesk = false) {
    console.log('[book.confirm] start', {
      hasSelectedCourt: Boolean(selectedCourt),
      selectedCourtId: selectedCourt?.id,
      hasUser: Boolean(user),
      userId: user?.id,
      facilityId,
      modalStartTime,
      modalEndTime,
      bookingType,
      additionalCourtIds,
    });

    if (!facilityId) {
      showAlert('Booking failed', 'No club selected. Please pick a club from the header and try again.');
      hapticError();
      return;
    }
    if (!user) {
      showAlert('Booking failed', 'Your session expired. Please log in again.');
      hapticError();
      return;
    }
    if (!selectedCourt) {
      showAlert('Booking failed', 'Please pick a court before confirming.');
      hapticError();
      return;
    }
    if (!modalStartTime || !modalEndTime) {
      showAlert('Booking failed', 'Please pick a start and end time.');
      hapticError();
      return;
    }
    if (bookingCutoffMessage && endsAfterCutoff(modalStartTime, modalEndTime)) {
      showAlert('Not open yet', bookingCutoffMessage);
      hapticError();
      return;
    }

    if (addBallMachine && activeBallMachines.length > 1 && !selectedMachineId) {
      showAlert('Ball machine', 'Choose which ball machine to add.');
      hapticError();
      return;
    }

    if (guestCount > 0 && guestNames.slice(0, guestCount).some((n) => !n.trim())) {
      showAlert('Booking failed', 'Please enter a name for each guest.');
      hapticError();
      return;
    }

    // Until the club's settings have loaded, the screen shows the standard
    // reservation types (with "Fun" preselected) even at clubs that use their
    // own list. Load them first and let the member check the type again.
    if (!flagsLoaded || flagsUnknown) {
      await refreshFlags();
      showAlert(
        'One moment',
        "We just loaded your club's booking options. Please check the reservation type and tap Confirm again."
      );
      return;
    }

    if (deerLakeReservationTypes && !bookingType) {
      showAlert('Booking failed', 'Please select a reservation type.');
      hapticError();
      return;
    }

    const startTime = modalStartTime + ':00';
    const endTime = modalEndTime + ':00';

    if (toMinutes(modalEndTime) <= toMinutes(modalStartTime)) {
      console.log('[book.confirm] invalid time range', { modalStartTime, modalEndTime });
      showAlert('Invalid Time', 'End time must be after start time.');
      hapticError();
      return;
    }

    setBooking(true);

    const extraCourtIds = additionalCourtIds.filter((id) => id !== selectedCourt.id);
    const allCourtIds = [selectedCourt.id, ...extraCourtIds];

    // Per-court waivers must be accepted before any booking call — the server
    // rejects an unaccepted waiver, and until now mobile had no way to resolve
    // that. Returns immediately when the facility has the flag off.
    if (!(await waiverGate.ensureAccepted(allCourtIds))) {
      setBooking(false);
      return;
    }

    const extraCourtsRequirePayment = extraCourtIds.some((id) => {
      const court = courts.find((c) => c.id === id);
      return court ? courtRequiresPayment(court) : false;
    });
    const needsPaidCheckout =
      selectedCourtRequiresPayment ||
      extraCourtsRequirePayment ||
      Boolean(guestCount > 0 && primaryCourtGuestFee) ||
      Boolean(addBallMachine && primaryCourtBallMachineFee);
    if (needsPaidCheckout && allCourtIds.length > 1) {
      showAlert(
        'Paid booking',
        'Paid courts, guest fees, and ball machine rentals must be booked one court at a time.'
      );
      hapticError();
      setBooking(false);
      return;
    }

    if (canUseRecurring && recurringBookingEnabled) {
      if (needsPaidCheckout) {
        showAlert(
          'Paid booking',
          'Paid courts, guest fees, and ball machine rentals cannot be booked as a recurring series. Book one reservation at a time.'
        );
        hapticError();
        setBooking(false);
        return;
      }
      if (recurringDays.length === 0) {
        showAlert('Recurring Booking', 'Select at least one day of the week.');
        hapticError();
        setBooking(false);
        return;
      }
      if (!recurringEndDate) {
        showAlert('Recurring Booking', 'Please set a repeat-until date.');
        hapticError();
        setBooking(false);
        return;
      }
      if (new Date(recurringEndDate + 'T00:00:00') < new Date(selectedDate + 'T00:00:00')) {
        showAlert('Recurring Booking', 'Repeat-until date must be on or after the booking date.');
        hapticError();
        setBooking(false);
        return;
      }

      const recurringDates = generateRecurringDates();
      const durationMinutes = calcDuration(startTime, endTime);
      const instances = recurringDates.flatMap((bookingDate) =>
        allCourtIds.map((courtId) => ({
          courtId,
          bookingDate,
          startTime,
          endTime,
          durationMinutes,
        }))
      );

      const seriesPayload = {
        userId: user.id,
        facilityId,
        bookingType,
        notes: bookingNotes.trim() || undefined,
        // The rule as chosen, so the editor reopens with the real repeat-until
        // date rather than the last date that happened to be booked.
        rule: {
          courtIds: allCourtIds,
          weekdays: normalizeWeekdays(recurringDays),
          startDate: selectedDate,
          endDate: recurringEndDate,
          startTime,
          endTime,
          durationMinutes,
        },
        instances,
      };
      let recurringRes = await api.post('/api/bookings/recurring-series', seriesPayload);

      if (!recurringRes.success && recurringRes.conflicts?.length) {
        const conflictLines = recurringRes.conflicts
          .map((c) => {
            const day = new Date(`${c.bookingDate}T12:00:00`).toLocaleDateString('en-US', {
              weekday: 'long',
              month: 'long',
              day: 'numeric',
              year: 'numeric',
            });
            return `• ${c.courtName} on ${day} at ${formatTimeForToast(c.startTime)}`;
          })
          .join('\n');
        const proceed = await new Promise<boolean>((resolve) => {
          showAlert(
            'Booking Conflicts',
            `The following date(s) conflict with existing reservations:\n\n${conflictLines}\n\nBook all of the other dates (the conflicting date(s) will be skipped), or cancel and start over?`,
            [
              { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Book Remaining', onPress: () => resolve(true) },
            ]
          );
        });
        if (!proceed) {
          setBooking(false);
          return;
        }
        recurringRes = await api.post('/api/bookings/recurring-series', {
          ...seriesPayload,
          skipConflicts: true,
        });
      }

      if (recurringRes.success) {
        const seriesData = (recurringRes.data ?? {}) as {
          bookings?: unknown[];
          skippedConflicts?: unknown[];
        };
        const createdCount = seriesData.bookings?.length ?? instances.length;
        const skippedCount = seriesData.skippedConflicts?.length ?? 0;
        setModalKind(null);
        hapticSuccess();
        showAlert(
          'Booked!',
          `Created ${createdCount} recurring booking${createdCount === 1 ? '' : 's'}` +
            (skippedCount > 0
              ? ` (${skippedCount} conflicting date${skippedCount === 1 ? '' : 's'} skipped).`
              : ` (${recurringDates.length} date${recurringDates.length === 1 ? '' : 's'}${allCourtIds.length > 1 ? ` x ${allCourtIds.length} courts` : ''}).`)
        );
        refreshBookedSlots();
      } else if (recurringRes.ruleViolations && recurringRes.ruleViolations.length > 0) {
        hapticError();
        setViolations(recurringRes.ruleViolations as RuleViolation[]);
        setWarnings((recurringRes.warnings || []) as RuleViolation[]);
        setModalKind('violations');
      } else {
        hapticError();
        showAlert('Booking Failed', recurringRes.error || 'Could not create recurring booking series.');
      }
      setBooking(false);
      return;
    }

    // Booking several courts at once is one decision, so it is grouped as a
    // series (one date, many courts) and can be retimed or re-courted as a unit
    // afterwards. Anything needing checkout was turned away above.
    if (allCourtIds.length > 1 && !needsPaidCheckout && !splitPayment) {
      const durationMinutes = calcDuration(startTime, endTime);
      const groupPayload = {
        userId: user.id,
        facilityId,
        bookingType,
        notes: bookingNotes.trim() || undefined,
        rule: singleDateRule({
          courtIds: allCourtIds,
          date: selectedDate,
          startTime,
          endTime,
          durationMinutes,
        }),
        instances: allCourtIds.map((courtId) => ({
          courtId,
          bookingDate: selectedDate,
          startTime,
          endTime,
          durationMinutes,
        })),
      };

      let groupRes = await api.post('/api/bookings/recurring-series', groupPayload);
      if (!groupRes.success && groupRes.conflicts?.length) {
        const lines = groupRes.conflicts
          .map((c) => `• ${c.courtName} at ${formatTimeForToast(c.startTime)}`)
          .join('\n');
        const proceed = await new Promise<boolean>((resolve) => {
          showAlert(
            'Court Conflicts',
            `These courts are already booked at that time:\n\n${lines}\n\nBook the remaining courts, or cancel and start over?`,
            [
              { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Book the rest', onPress: () => resolve(true) },
            ]
          );
        });
        if (!proceed) {
          setBooking(false);
          return;
        }
        groupRes = await api.post('/api/bookings/recurring-series', {
          ...groupPayload,
          skipConflicts: true,
        });
      }

      if (groupRes.success) {
        const groupData = (groupRes.data ?? {}) as { bookings?: unknown[] };
        const created = groupData.bookings?.length ?? allCourtIds.length;
        hapticSuccess();
        setModalKind(null);
        showAlert('Booked!', `Created ${created} booking${created === 1 ? '' : 's'}.`);
        refreshBookedSlots();
      } else if (groupRes.ruleViolations && groupRes.ruleViolations.length > 0) {
        hapticError();
        setViolations(groupRes.ruleViolations as RuleViolation[]);
        setWarnings((groupRes.warnings || []) as RuleViolation[]);
        setModalKind('violations');
      } else {
        hapticError();
        showAlert('Booking Failed', groupRes.error || 'Could not book these courts.');
      }
      setBooking(false);
      return;
    }

    let allSuccess = true;
    let gateCode: string | undefined;
    let firstError: string | null = null;
    let firstViolations: RuleViolation[] | null = null;
    let firstWarnings: RuleViolation[] = [];

    const priorInThisRequest: Array<{
      bookingDate: string;
      courtId: string;
      startTime: string;
      endTime: string;
      durationMinutes: number;
    }> = [];

    for (const courtId of allCourtIds) {
      const bookingData = {
        courtId,
        facilityId,
        userId: user.id,
        bookingDate: selectedDate,
        startTime,
        endTime,
        durationMinutes: calcDuration(startTime, endTime),
        bookingType,
        notes: bookingNotes.trim() || undefined,
        ...bookingCheckoutUrls,
        bringGuest: bringGuest || undefined,
        payAtFrontDesk: payAtFrontDesk || undefined,
        splitParticipantIds:
          splitPayment && splitMembers.length > 0
            ? splitMembers.map((member) => member.userId)
            : undefined,
        guestCount: guestCount > 0 ? guestCount : undefined,
        guestNames:
          guestCount > 0 ? guestNames.slice(0, guestCount).map((n) => n.trim()) : undefined,
        addBallMachine: addBallMachine || undefined,
        machineId: addBallMachine && selectedMachineId ? selectedMachineId : undefined,
        ...(priorInThisRequest.length > 0
          ? { provisionalSameRequestBookings: [...priorInThisRequest] }
          : {}),
      };

      console.log('[book.confirm] POST /api/bookings', { courtId, bookingData });
      const res = await paymentApi.bookings.create(bookingData);
      console.log('[book.confirm] response', {
        courtId,
        success: res.success,
        errorCategory: res.errorCategory,
        error: res.error,
        hasViolations: Array.isArray(res.ruleViolations) && res.ruleViolations.length > 0,
      });

      if (res.requiresPayment && res.checkoutUrl) {
        setModalKind(null);
        setBooking(false);
        const opened = await openStripeCheckout(res.checkoutUrl);
        if (!opened) {
          showAlert('Payment', 'Could not open Stripe checkout. Try again.');
          hapticError();
        } else {
          showAlert(
            'Complete payment',
            'Finish card payment in your browser to confirm this court reservation.'
          );
        }
        return;
      }

      if (!res.success) {
        allSuccess = false;
        if (res.ruleViolations && res.ruleViolations.length > 0 && !firstViolations) {
          firstViolations = res.ruleViolations as RuleViolation[];
          firstWarnings = (res.warnings || []) as RuleViolation[];
        } else if (!firstError) {
          firstError = res.error || 'Could not complete booking.';
        }
        break;
      }

      gateCode = gateCode || (res as { gateCode?: string }).gateCode;

      priorInThisRequest.push({
        bookingDate: selectedDate,
        courtId,
        startTime,
        endTime,
        durationMinutes: calcDuration(startTime, endTime),
      });
    }

    if (allSuccess) {
      setModalKind(null);
      hapticSuccess();
      const primaryName = selectedCourt.name;
      const timeLabel = formatTimeForToast(modalStartTime);
      const bookedBody =
        allCourtIds.length > 1
          ? `${primaryName} (+ ${allCourtIds.length - 1} more) on ${selectedDateLabel} at ${timeLabel}.`
          : `${primaryName} on ${selectedDateLabel} at ${timeLabel}.`;
      offerAddBookingToCalendar(
        bookedBody,
        allCourtIds.length === 1
          ? {
              title: currentFacilityName ? `${currentFacilityName} - ${primaryName}` : `Court booking - ${primaryName}`,
              bookingDate: selectedDate,
              startTime,
              endTime,
              location: currentFacilityName,
              notes: [
                'Booked from CourtTime.',
                `Booking type: ${bookingTypeLabel(bookingType)}.`,
                bookingNotes.trim() ? `Notes: ${bookingNotes.trim()}` : null,
              ]
                .filter(Boolean)
                .join('\n'),
            }
          : null,
        { onClosed: () => void maybeAskForReview(), gateCode }
      );
      refreshBookedSlots();
    } else if (firstViolations) {
      hapticError();
      setViolations(firstViolations);
      setWarnings(firstWarnings);
      setModalKind('violations');
    } else {
      hapticError();
      showAlert('Booking Failed', firstError || 'Could not complete booking.');
    }
    setBooking(false);
  }

  // ── Admin override booking ──
  async function handleAdminOverride() {
    if (!selectedCourt || !user || !facilityId || !selectedSlot) return;

    setBooking(true);

    const res = await api.post('/api/bookings/admin-override', {
      courtId: selectedCourt.id,
      facilityId,
      userId: user.id,
      bookingDate: selectedDate,
      startTime: selectedSlot.startTime,
      endTime: selectedSlot.endTime,
      durationMinutes: calcDuration(selectedSlot.startTime, selectedSlot.endTime),
      bookingType,
      notes: bookingNotes.trim() || undefined,
      overriddenBy: user.id,
      overrideReason: 'Admin override from mobile app',
      overrideRules: violations.map(v => v.ruleCode),
    });

    setModalKind(null);
    if (res.success) {
      hapticSuccess();
      offerAddBookingToCalendar(
        'Booking created with admin override.',
        {
          title: currentFacilityName ? `${currentFacilityName} - ${selectedCourt.name}` : `Court booking - ${selectedCourt.name}`,
          bookingDate: selectedDate,
          startTime: selectedSlot.startTime,
          endTime: selectedSlot.endTime,
          location: currentFacilityName,
          notes: [
            'Booked from CourtTime.',
            `Booking type: ${bookingTypeLabel(bookingType)}.`,
            bookingNotes.trim() ? `Notes: ${bookingNotes.trim()}` : null,
            'Created with admin override.',
          ]
            .filter(Boolean)
            .join('\n'),
        }
      );
      refreshBookedSlots();
    } else {
      showAlert('Override Failed', res.error || 'Could not complete booking.');
    }
    setBooking(false);
  }

  // ── Helpers ──
  const toMinutes = (t: string) => {
    const p = t.split(':');
    return parseInt(p[0]) * 60 + parseInt(p[1] || '0');
  };

  // Get available start times (slots that are not booked and not in the past)
  const getAvailableStartTimes = (): string[] => {
    return timeSlots.filter(s => s.available).map(s => s.startTime.slice(0, 5));
  };

  // Get available end times based on selected start time
  // Max end = next booking start time or closing time, whichever comes first
  // Min end = start + 30 min (one slot)
  const getAvailableEndTimes = (startTime: string): string[] =>
    computeAvailableEndTimesHHMM(timeSlots, startTime);

  // Toggle additional court
  const toggleAdditionalCourt = (courtId: string) => {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setAdditionalCourtIds(prev =>
      prev.includes(courtId) ? prev.filter(id => id !== courtId) : [...prev, courtId]
    );
  };

  // The year only shows when it isn't this one, so the date fits on one line above the grid.
  const selectedDateObj = new Date(selectedDate + 'T00:00:00');
  const selectedDateLabel = selectedDateObj.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    ...(selectedDateObj.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }),
  });

  const generateRecurringDates = (): string[] => {
    if (!recurringBookingEnabled || recurringDays.length === 0 || !recurringEndDate) {
      return [selectedDate];
    }
    const dates = expandWeeklyDates(selectedDate, recurringEndDate, recurringDays);
    return dates.length > 0 ? dates : [selectedDate];
  };

  const toggleRecurringDay = (day: string) => {
    setRecurringDays((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]));
  };

  const stepDate = (deltaDays: number) => {
    const base = new Date(selectedDate + 'T00:00:00');
    base.setDate(base.getDate() + deltaDays);
    const next = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
    setSelectedDate(next);
    setSelectedCourt(null);
  };

  const bookingModalMaxHeight = Math.max(
    BOOKING_MODAL_MIN_HEIGHT,
    Math.round(
      windowHeight - insets.top - insets.bottom - BOOKING_MODAL_OVERLAY_TOP
    )
  );
  const bookingModalFooterPaddingBottom = Math.max(insets.bottom, Spacing.lg);

  const formatTimeLabel = (time: string) => {
    const [h, m] = time.split(':').map(Number);
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
  };

  const onBookedSlotPress = useCallback((court: Court, booking: any) => {
    const bookingId = booking.id || booking.bookingId || booking.booking_id || `${court.id}_${selectedDate}_${booking.startTime}`;
    const bookingUserId = booking.userId || booking.user_id || '';
    const bookingDate = booking.bookingDate || booking.booking_date || selectedDate;
    const bookingStart = booking.startTime || booking.start_time || '';
    const bookingEnd = booking.endTime || booking.end_time || '';
    const bookingUserName = booking.userName || booking.user_name || 'Member';
    const bookingType = booking.bookingType || booking.booking_type;
    const bookingNotes = booking.notes || booking.booking_notes;

    const mapped: BookingWithDetails = {
      id: bookingId,
      courtId: court.id,
      userId: bookingUserId,
      facilityId: facilityId || '',
      bookingDate: bookingDate as any,
      startTime: bookingStart,
      endTime: bookingEnd,
      durationMinutes: calcDuration(bookingStart, bookingEnd),
      status: 'confirmed',
      bookingType,
      notes: bookingNotes,
      createdAt: new Date().toISOString() as any,
      updatedAt: new Date().toISOString() as any,
      courtName: court.name,
      facilityName: currentFacilityName || 'CourtTime',
      userName: bookingUserName,
      userEmail: '',
    };
    setSelectedCalendarBooking(mapped);

  }, [facilityId, selectedDate]);


  return (
    <View style={styles.screenRoot} ref={screenRootRef} onLayout={onScreenRootLayout}>
      <ScrollView
        ref={bookScrollRef}
        style={styles.container}
        scrollEnabled={!calendarScrollLocked}
        nestedScrollEnabled
        // The day grid fills the screen; Android's stretch at the page edge would shift the whole calendar
        // when a scroll inside it reaches the first or last row. Pull-to-refresh is unaffected.
        overScrollMode={showingDayGrid ? 'never' : 'auto'}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Colors.primary} />}
      >
      <OfflineBanner state={bannerState} cachedAt={lastCachedAt} onRetry={retryConnectivity} />
      <StrikeLockoutBanner status={strikeLockout} />
      <BookingWindowBanner message={bookingWindowNotice} />
      {!facilityId && (
        <View style={styles.noFacility}>
          <Ionicons name="warning-outline" size={20} color={Colors.warning} />
          <Text style={styles.noFacilityText}>
            You are not a member of any facility yet. Join a facility from your Profile.
          </Text>
        </View>
      )}

      {/* ── Calendar ── */}
      <LinearGradient
        colors={[...Gradients.bookCalendar]}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={styles.calendarSection}
      >
        <View style={styles.dayNavRow}>
          <TouchableOpacity
            style={styles.dayArrow}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            onPress={() => stepDate(-1)}
            accessibilityRole="button"
            accessibilityLabel="Previous day"
          >
            <Ionicons name="chevron-back" size={16} color={Colors.primary} />
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.datePill}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            onPress={() => setCalendarExpanded(v => !v)}
            accessibilityRole="button"
            accessibilityLabel={`Selected date ${selectedDateLabel}. Tap to ${calendarExpanded ? 'collapse' : 'expand'} calendar.`}
          >
            <Ionicons name="calendar-outline" size={14} color={Colors.primary} />
            <Text style={styles.datePillText}>{selectedDateLabel}</Text>
            <Ionicons
              name={calendarExpanded ? 'chevron-up' : 'chevron-down'}
              size={12}
              color={Colors.textMuted}
            />
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.dayArrow}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            onPress={() => stepDate(1)}
            accessibilityRole="button"
            accessibilityLabel="Next day"
          >
            <Ionicons name="chevron-forward" size={16} color={Colors.primary} />
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.compactToolsToggle}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            onPress={() => setTopInfoExpanded((value) => !value)}
            accessibilityRole="button"
            accessibilityLabel={`${topInfoExpanded ? 'Hide' : 'Show'} booking tools`}
            accessibilityState={{ expanded: topInfoExpanded }}
          >
            <Text style={styles.compactToolsToggleText}>{topInfoExpanded ? 'Less' : 'More'}</Text>
            <Ionicons
              name={topInfoExpanded ? 'chevron-up' : 'chevron-down'}
              size={14}
              color={Colors.textMuted}
            />
          </TouchableOpacity>
        </View>

        {topInfoExpanded && (
          <View style={styles.quickReserveRow}>
            <Button
              title="Quick Reserve"
              onPress={() => setShowQuickReserve(true)}
              disabled={!facilityId}
              loading={quickReserving}
              leftIcon={<Ionicons name="flash-outline" size={14} color={Colors.textInverse} />}
              style={styles.quickReserveButton}
            />
          </View>
        )}

        {calendarExpanded && (
          <MiniCalendar
            selectedDate={selectedDate}
            onSelectDate={(date) => {
              console.log('[book] selectedDate from MiniCalendar', date);
              setSelectedDate(date);
              setSelectedCourt(null);
              setCalendarExpanded(false);
            }}
            minDate={getTodayString()}
          />
        )}
      </LinearGradient>

      {/* ══════ CALENDAR GRID (Website-style default view) ══════ */}
      {facilityId && courtLoadError ? (
        <EmptyState
          icon={courtLoadError.errorCategory === 'offline' ? 'cloud-offline-outline' : 'alert-circle-outline'}
          title={courtLoadError.errorCategory === 'offline' ? 'You are offline' : 'Could not load courts'}
          description={userFacingApiMessage(courtLoadError)}
          actionLabel="Try again"
          onAction={() => {
            void fetchCourts();
          }}
        />
      ) : facilityId ? (
        <>
          {/* View and court-type chips fold away with the rest of the booking tools (More / Less). */}
          {topInfoExpanded && weekMonthViewEnabled && (
            <View style={styles.calendarViewSwitch}>
              {(['day', 'overview'] as const).map((viewMode) => (
                <TouchableOpacity
                  key={viewMode}
                  style={[
                    styles.calendarViewChip,
                    calendarViewMode === viewMode && styles.typeChipSelected,
                  ]}
                  onPress={() => setCalendarViewMode(viewMode)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: calendarViewMode === viewMode }}
                  accessibilityLabel={viewMode === 'day' ? 'Day view' : 'Week and month overview'}
                >
                  <Text
                    style={[
                      styles.typeChipText,
                      calendarViewMode === viewMode && styles.typeChipTextSelected,
                    ]}
                  >
                    {viewMode === 'day' ? 'Day' : 'Week / Month'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          )}

          {topInfoExpanded && courtTypes.length > 1 && !(weekMonthViewEnabled && calendarViewMode === 'overview') ? (
            <View style={styles.courtTypeRow}>
              <TouchableOpacity
                style={[styles.calendarViewChip, courtTypeFilter === null && styles.typeChipSelected]}
                onPress={() => setCourtTypeFilter(null)}
                accessibilityRole="button"
                accessibilityState={{ selected: courtTypeFilter === null }}
                accessibilityLabel="Show all courts"
              >
                <Text style={[styles.typeChipText, courtTypeFilter === null && styles.typeChipTextSelected]}>All courts</Text>
              </TouchableOpacity>
              {courtTypes.map((t) => (
                <TouchableOpacity
                  key={t}
                  style={[styles.calendarViewChip, courtTypeFilter === t && styles.typeChipSelected]}
                  onPress={() => setCourtTypeFilter(t)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: courtTypeFilter === t }}
                  accessibilityLabel={`Show ${t} courts`}
                >
                  <Text style={[styles.typeChipText, courtTypeFilter === t && styles.typeChipTextSelected]}>{t}</Text>
                </TouchableOpacity>
              ))}
            </View>
          ) : null}

          {weekMonthViewEnabled && calendarViewMode === 'overview' ? (
            <ScheduleOverview
              facilityId={facilityId}
              selectedDate={selectedDate}
              // Leave room for the trailing spacer below the grid.
              fillToWindowY={scrollAreaBottomY != null ? scrollAreaBottomY - Spacing.xl : null}
              onSelectDate={(date) => {
                // Match web's "switch to court view": pick the day, show it.
                setSelectedDate(date);
                setSelectedBookDate(date);
                setCalendarViewMode('day');
              }}
            />
          ) : (
            <View onLayout={(e) => setGridTopY(e.nativeEvent.layout.y)}>
            <CourtCalendarGrid
              availableHeight={
                screenRootHeight != null && gridTopY != null
                  ? screenRootHeight - gridTopY - DAY_GRID_TRAILING_SPACE
                  : null
              }
              courts={visibleCourts}
              courtsLoading={!courtsLoaded}
              selectedDate={selectedDate}
              facilityId={facilityId}
              onBookingSelected={handleCalendarGridSelection}
              onBookedSlotPress={onBookedSlotPress}
              onInteractionLockChange={onCalendarInteractionLock}
              onRequestToday={onRequestTodayForGrid}
              lockedFromTime={gridLockedFromTime}
              refreshKey={gridRefreshKey}
            />
            </View>
          )}
        </>
      ) : null}

      <View style={{ height: showingDayGrid ? DAY_GRID_TRAILING_SPACE : Spacing.xl }} />
      </ScrollView>

      {/* ── Booking Details Modal (sibling of main ScrollView — avoids scroll gesture capture) ── */}
      <Modal
        visible={modalKind === 'booking'}
        transparent
        animationType="slide"
        presentationStyle={Platform.OS === 'ios' ? 'overFullScreen' : undefined}
        onRequestClose={() => setModalKind(null)}
      >
        <View style={styles.modalOverlay}>
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            style={styles.modalKeyboardAvoid}
          >
            <View style={[styles.modalBookingSheet, { maxHeight: bookingModalMaxHeight, height: bookingModalMaxHeight }]}>
              <View style={styles.modalBookingHeader}>
                <Text style={styles.modalTitle}>Booking Details</Text>
                <Pressable
                  testID="dismiss-booking-modal"
                  onPress={() => setModalKind(null)}
                  style={({ pressed }) => [styles.modalIconHit, pressed && styles.pressedOpacity]}
                  accessibilityRole="button"
                  accessibilityLabel="Close"
                >
                  <Ionicons name="close" size={24} color={Colors.textSecondary} />
                </Pressable>
              </View>

              <ScrollView
                style={styles.modalBookingBody}
                contentContainerStyle={styles.modalBookingScrollContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator
                bounces={false}
                nestedScrollEnabled
              >
                {/* Summary */}
                <Card style={styles.modalSummary} padded>
                  <Text style={styles.summaryCourtName}>{selectedCourt?.name}</Text>
                  <Text style={styles.summaryDate}>{selectedDateLabel}</Text>
                </Card>

                {/* Time Pickers */}
                <Text style={styles.modalLabel}>Select Time</Text>
                <View style={styles.timePickerRow}>
                  <View style={styles.timePickerColumn}>
                    <TimePicker
                      label="Start"
                      times={getAvailableStartTimes()}
                      selectedTime={modalStartTime}
                      onSelect={(t) => {
                        setModalStartTime(t);
                        const ends = getAvailableEndTimes(t);
                        if (ends.length > 0 && (toMinutes(modalEndTime) <= toMinutes(t) || !ends.includes(modalEndTime))) {
                          setModalEndTime(ends[0]);
                        }
                      }}
                    />
                  </View>
                  <View style={styles.timePickerDivider}>
                    <Text style={styles.timePickerDividerText}>to</Text>
                  </View>
                  <View style={styles.timePickerColumn}>
                    <TimePicker
                      label="End"
                      times={getAvailableEndTimes(modalStartTime)}
                      selectedTime={modalEndTime}
                      onSelect={setModalEndTime}
                    />
                  </View>
                </View>

                {/* Duration display */}
                {modalStartTime && modalEndTime && toMinutes(modalEndTime) > toMinutes(modalStartTime) && (
                  <View style={styles.durationBadge}>
                    <Ionicons name="time-outline" size={14} color={Colors.primary} />
                    <Text style={styles.durationText}>
                      {calcDuration(modalStartTime + ':00', modalEndTime + ':00')} minutes
                    </Text>
                  </View>
                )}

                {/* Booking Type */}
                <Text style={styles.modalLabel}>
                  {deerLakeReservationTypes ? 'Booking Type' : 'Booking Type (Optional)'}
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  style={{ marginBottom: Spacing.sm }}
                >
                  <View style={{ flexDirection: 'row', gap: Spacing.sm }}>
                    {reservationTypeKeys.map((key) => (
                      <TouchableOpacity
                        key={key}
                        style={[styles.typeChip, bookingType === key && styles.typeChipSelected]}
                        onPress={() => setBookingType(key)}
                        accessibilityRole="button"
                        accessibilityLabel={`${getBookingTypeLabel(key)} booking type`}
                        accessibilityState={{ selected: bookingType === key }}
                      >
                        <Text style={[styles.typeChipText, bookingType === key && styles.typeChipTextSelected]}>
                          {getBookingTypeLabel(key)}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </ScrollView>

                {/* Additional Courts — admins, or members where the flag is on */}
                {canBookAdditionalCourts && courts.length > 1 && (
                  <>
                    <TouchableOpacity
                      style={styles.dropdownToggle}
                      onPress={() => setAdditionalCourtsExpanded(v => !v)}
                      accessibilityRole="button"
                      accessibilityLabel={`${additionalCourtsExpanded ? 'Collapse' : 'Expand'} additional courts`}
                    >
                      <Text style={styles.modalLabel}>Additional Courts (Admin)</Text>
                      <Ionicons
                        name={additionalCourtsExpanded ? 'chevron-up' : 'chevron-down'}
                        size={16}
                        color={Colors.textMuted}
                      />
                    </TouchableOpacity>
                    {additionalCourtsExpanded && (
                      <View style={styles.additionalCourtsWrap}>
                        {courts.filter(c => c.id !== selectedCourt?.id).map(court => (
                          <TouchableOpacity
                            key={court.id}
                            style={[styles.typeChip, additionalCourtIds.includes(court.id) && styles.typeChipSelected]}
                            onPress={() => toggleAdditionalCourt(court.id)}
                            accessibilityRole="button"
                            accessibilityLabel={`Add ${court.name} to this booking`}
                            accessibilityState={{ selected: additionalCourtIds.includes(court.id) }}
                          >
                            <Text style={[styles.typeChipText, additionalCourtIds.includes(court.id) && styles.typeChipTextSelected]}>
                              {court.name}
                            </Text>
                          </TouchableOpacity>
                        ))}
                      </View>
                    )}
                  </>
                )}

                {/* Recurring Booking — admins, or members where the flag is on */}
                {canUseRecurring && (
                  <>
                    <TouchableOpacity
                      style={styles.dropdownToggle}
                      onPress={() => setRecurringBookingExpanded(v => !v)}
                      accessibilityRole="button"
                      accessibilityLabel={`${recurringBookingExpanded ? 'Collapse' : 'Expand'} recurring booking options`}
                    >
                      <Text style={styles.modalLabel}>Recurring Booking</Text>
                      <Ionicons
                        name={recurringBookingExpanded ? 'chevron-up' : 'chevron-down'}
                        size={16}
                        color={Colors.textMuted}
                      />
                    </TouchableOpacity>
                    {recurringBookingExpanded && (
                      <View style={styles.recurringWrap}>
                        <View style={styles.recurringModeRow}>
                          <TouchableOpacity
                            style={[styles.typeChip, !recurringBookingEnabled && styles.typeChipSelected]}
                            onPress={() => setRecurringBookingEnabled(false)}
                            accessibilityRole="button"
                            accessibilityLabel="Create a one time booking"
                            accessibilityState={{ selected: !recurringBookingEnabled }}
                          >
                            <Text style={[styles.typeChipText, !recurringBookingEnabled && styles.typeChipTextSelected]}>
                              One-time
                            </Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={[styles.typeChip, recurringBookingEnabled && styles.typeChipSelected]}
                            onPress={() => setRecurringBookingEnabled(true)}
                            accessibilityRole="button"
                            accessibilityLabel="Create a weekly recurring booking"
                            accessibilityState={{ selected: recurringBookingEnabled }}
                          >
                            <Text style={[styles.typeChipText, recurringBookingEnabled && styles.typeChipTextSelected]}>
                              Weekly recurring
                            </Text>
                          </TouchableOpacity>
                        </View>
                        {recurringBookingEnabled && (
                          <View style={styles.recurringOptionsWrap}>
                            <Text style={styles.recurringSectionLabel}>Days of week</Text>
                            <View style={styles.recurringDaysRow}>
                              {WEEKDAY_NAMES.map((day) => (
                                <TouchableOpacity
                                  key={day}
                                  style={[styles.weekChip, recurringDays.includes(day) && styles.weekChipSelected]}
                                  onPress={() => toggleRecurringDay(day)}
                                  accessibilityRole="button"
                                  accessibilityLabel={`Repeat on ${day}`}
                                  accessibilityState={{ selected: recurringDays.includes(day) }}
                                >
                                  <Text style={[styles.weekChipText, recurringDays.includes(day) && styles.weekChipTextSelected]}>
                                    {day.slice(0, 3)}
                                  </Text>
                                </TouchableOpacity>
                              ))}
                            </View>

                            <Text style={[styles.recurringSectionLabel, { marginTop: Spacing.xs }]}>Repeat until (YYYY-MM-DD)</Text>
                            <Input
                              value={recurringEndDate}
                              onChangeText={setRecurringEndDate}
                              placeholder={selectedDate}
                              keyboardType="numbers-and-punctuation"
                              autoCapitalize="none"
                              autoCorrect={false}
                            />

                            {recurringDays.length > 0 && recurringEndDate ? (
                              <View style={styles.recurringSummaryBox}>
                                <Text style={styles.recurringSummaryText}>
                                  Every {recurringDays.join(', ')} through {recurringEndDate}
                                </Text>
                                <Text style={styles.recurringSummaryTextStrong}>
                                  Total bookings: {generateRecurringDates().length * (1 + additionalCourtIds.length)}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                        )}
                      </View>
                    )}
                  </>
                )}

                {splitCourtPaymentsEnabled &&
                selectedCourtRequiresPayment &&
                additionalCourtIds.length === 0 &&
                !recurringBookingEnabled &&
                !postPlaySettlementEnabled ? (
                  <SplitPaymentPicker
                    facilityId={facilityId || ''}
                    currentUserId={user?.id}
                    enabled={splitPayment}
                    onEnabledChange={setSplitPayment}
                    members={splitMembers}
                    onMembersChange={setSplitMembers}
                  />
                ) : null}

                {primaryCourtGuestFee && additionalCourtIds.length === 0 && !recurringBookingEnabled ? (
                  <View style={styles.guestSection}>
                    <Text style={styles.modalLabel}>
                      Guests ({formatCentsAsUsd(primaryCourtGuestFee)} per guest, max {MAX_GUESTS})
                    </Text>
                    <View style={styles.guestCountRow}>
                      {GUEST_COUNT_OPTIONS.map((n) => (
                        <TouchableOpacity
                          key={n}
                          style={[styles.guestCountChip, guestCount === n && styles.typeChipSelected]}
                          onPress={() => {
                            setGuestCount(n);
                            setGuestNames((prev) =>
                              Array.from({ length: n }, (_, i) => prev[i] || '')
                            );
                          }}
                          accessibilityRole="button"
                          accessibilityState={{ selected: guestCount === n }}
                          accessibilityLabel={n === 0 ? 'No guests' : `${n} guest${n > 1 ? 's' : ''}`}
                        >
                          <Text
                            style={[
                              styles.typeChipText,
                              guestCount === n && styles.typeChipTextSelected,
                            ]}
                          >
                            {n === 0 ? 'None' : n}
                          </Text>
                        </TouchableOpacity>
                      ))}
                      {guestCount > 0 ? (
                        <Text style={styles.guestFeeHint}>
                          = {formatCentsAsUsd(primaryCourtGuestFee * guestCount)} guest fee
                        </Text>
                      ) : null}
                    </View>
                    {Array.from({ length: guestCount }, (_, i) => (
                      <Input
                        key={i}
                        value={guestNames[i] || ''}
                        onChangeText={(text) =>
                          setGuestNames((prev) => {
                            const updated = [...prev];
                            updated[i] = text;
                            return updated;
                          })
                        }
                        placeholder={`Guest ${i + 1} name`}
                        accessibilityLabel={`Guest ${i + 1} name`}
                        maxLength={80}
                      />
                    ))}
                  </View>
                ) : null}

                {primaryCourtBallMachineFee && additionalCourtIds.length === 0 && !recurringBookingEnabled ? (
                  <View style={styles.guestFeeRow}>
                    <View style={styles.guestFeeText}>
                      <Text style={styles.modalLabel}>Add ball machine</Text>
                      <Text style={styles.guestFeeHint}>
                        +{formatCentsAsUsd(primaryCourtBallMachineFee)}/hr
                        {addBallMachine && modalStartTime && modalEndTime
                          ? ` (${formatCentsAsUsd(
                              scaleHourlyFeeCents(
                                primaryCourtBallMachineFee,
                                calcDuration(modalStartTime, modalEndTime)
                              )
                            )} total)`
                          : ''}
                      </Text>
                    </View>
                    <Switch
                      value={addBallMachine}
                      onValueChange={setAddBallMachine}
                      trackColor={{ false: Colors.border, true: Colors.primary + '88' }}
                      thumbColor={addBallMachine ? Colors.primary : Colors.textMuted}
                    />
                  </View>
                ) : null}

                {addBallMachine && activeBallMachines.length > 1 ? (
                  <View style={styles.guestSection}>
                    <Text style={styles.modalLabel}>Which ball machine?</Text>
                    <View style={styles.guestCountRow}>
                      {activeBallMachines.map((machine) => (
                        <TouchableOpacity
                          key={machine.id}
                          style={[
                            styles.typeChip,
                            selectedMachineId === machine.id && styles.typeChipSelected,
                          ]}
                          onPress={() => setSelectedMachineId(machine.id)}
                          accessibilityRole="button"
                          accessibilityState={{ selected: selectedMachineId === machine.id }}
                          accessibilityLabel={`Ball machine ${machine.name || 'Machine'}`}
                        >
                          <Text
                            style={[
                              styles.typeChipText,
                              selectedMachineId === machine.id && styles.typeChipTextSelected,
                            ]}
                          >
                            {machine.name || 'Machine'}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>
                ) : null}

                {(selectedCourtRequiresPayment ||
                  (guestCount > 0 && primaryCourtGuestFee) ||
                  (addBallMachine && primaryCourtBallMachineFee)) &&
                additionalCourtIds.length === 0 ? (
                  <Text style={styles.paidBookingHint}>
                    Card payment via Stripe is required to confirm this reservation.
                  </Text>
                ) : null}

                {/* Notes */}
                <Text style={styles.modalLabel}>Notes (optional)</Text>
                <Input
                  style={styles.notesInput}
                  value={bookingNotes}
                  onChangeText={setBookingNotes}
                  placeholder="Special requests or notes..."
                  accessibilityLabel="Booking notes"
                  multiline
                  maxLength={200}
                />
              </ScrollView>

              <View style={[styles.modalBookingFooter, { paddingBottom: bookingModalFooterPaddingBottom }]}>
                <Button
                  title={
                    additionalCourtIds.length > 0
                      ? `Book ${1 + additionalCourtIds.length} Courts`
                      : selectedCourtRequiresPayment ||
                          (guestCount > 0 && primaryCourtGuestFee) ||
                          (addBallMachine && primaryCourtBallMachineFee)
                        ? 'Pay and Book'
                        : 'Confirm Booking'
                  }
                  onPress={() => handleConfirmBooking(false)}
                  loading={booking}
                  style={styles.confirmButton}
                />
                {universityClubGuestFee &&
                guestCount > 0 &&
                primaryCourtGuestFee &&
                additionalCourtIds.length === 0 &&
                !recurringBookingEnabled ? (
                  <Button
                    title="Book Now, Pay at Front Desk"
                    variant="secondary"
                    onPress={() => handleConfirmBooking(true)}
                    disabled={booking}
                    style={styles.confirmButton}
                  />
                ) : null}
              </View>
            </View>
          </KeyboardAvoidingView>
        </View>
      </Modal>

      {/* ── Rule Violations Modal ── */}
      <Modal
        visible={modalKind === 'violations'}
        transparent
        animationType="fade"
        presentationStyle={Platform.OS === 'ios' ? 'overFullScreen' : undefined}
        onRequestClose={() => setModalKind(null)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <View style={styles.modalHeader}>
              <Text style={[styles.modalTitle, { color: Colors.error }]}>Booking Not Allowed</Text>
              <Pressable
                onPress={() => setModalKind(null)}
                style={({ pressed }) => [styles.modalIconHit, pressed && styles.pressedOpacity]}
                accessibilityRole="button"
                accessibilityLabel="Close"
              >
                <Ionicons name="close" size={24} color={Colors.textSecondary} />
              </Pressable>
            </View>

            <Text style={styles.violationSubtitle}>
              This booking violates the following facility rules:
            </Text>

            <ScrollView style={{ maxHeight: 250 }}>
              {violations.map((v, i) => (
                <View key={i} style={styles.violationCard}>
                  <Ionicons name="alert-circle-outline" size={20} color={Colors.error} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.violationRuleName}>{v.ruleName}</Text>
                    <Text style={styles.violationMessage}>{v.message}</Text>
                  </View>
                </View>
              ))}
              {warnings.length > 0 && (
                <>
                  <Text style={[styles.violationSubtitle, { marginTop: Spacing.md }]}>Warnings:</Text>
                  {warnings.map((w, i) => (
                    <View key={`w-${i}`} style={[styles.violationCard, { borderLeftColor: Colors.warning }]}>
                      <Ionicons name="warning-outline" size={20} color={Colors.warning} />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.violationRuleName}>{w.ruleName}</Text>
                        <Text style={styles.violationMessage}>{w.message}</Text>
                      </View>
                    </View>
                  ))}
                </>
              )}
            </ScrollView>

            <Button variant="secondary" title="Dismiss" onPress={() => setModalKind(null)} style={styles.confirmButton} />

            {/* Admin Override */}
            {isAdmin && (
              <Button
                variant="warning"
                title="Override as Admin"
                onPress={handleAdminOverride}
                loading={booking}
                style={{ marginTop: Spacing.sm }}
              />
            )}
          </View>
        </View>
      </Modal>

      {/* ── Calendar Booking Details ── */}
      <ReservationSheet
        booking={selectedCalendarBooking}
        visible={selectedCalendarBooking !== null}
        onClose={() => setSelectedCalendarBooking(null)}
        onChanged={() => {
          refreshBookedSlots();
        }}
        onEdit={(b) => {
          // Change court, date or time (web's Edit Reservation; recreate-then-cancel like Home).
          setSelectedCalendarBooking(null);
          setEditingBooking(b);
        }}
      />
      <EditBookingModal
        booking={editingBooking}
        visible={editingBooking !== null}
        onClose={() => setEditingBooking(null)}
        onSaved={() => {
          refreshBookedSlots();
        }}
      />
      <QuickReserveSheet
        visible={showQuickReserve}
        courts={courts}
        onClose={() => setShowQuickReserve(false)}
        quickBooking={quickReserving}
        onQuickBook={() => {
          setShowQuickReserve(false);
          void handleQuickReserve();
        }}
        onPickSlot={(date, court, startTime, runEnd) => {
          // Default to one hour (or the rest of the open run if shorter), like the one-tap path.
          const startMin = parseHHMMToMinutes(startTime);
          const endMin = Math.min(parseHHMMToMinutes(runEnd), startMin + 60);
          setShowQuickReserve(false);
          setSelectedDate(date);
          setSelectedBookDate(date);
          setCalendarExpanded(false);
          setSelectedCourt(court);
          setSelectedSlot({ startTime, endTime: `${formatMinutesAsHHMM(endMin)}:00`, available: true });
          setModalStartTime(startTime.slice(0, 5));
          setModalEndTime(formatMinutesAsHHMM(endMin));
          setBookingType('match');
          setBookingNotes('');
          setAdditionalCourtIds([]);
          setModalKind('booking');
        }}
      />

      <CourtWaiverAcceptanceModal {...waiverGate.modalProps} />
    </View>
  );
}

const styles = StyleSheet.create({
  screenRoot: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  container: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  noFacility: {
    flexDirection: 'row',
    margin: Spacing.md,
    padding: Spacing.md,
    backgroundColor: Colors.warning + '15',
    borderRadius: BorderRadius.md,
    borderLeftWidth: 3,
    borderLeftColor: Colors.warning,
    gap: Spacing.sm,
    alignItems: 'center',
  },
  noFacilityText: {
    flex: 1,
    fontSize: FontSize.sm,
    color: Colors.text,
  },

  // ── Calendar ──
  calendarSection: {
    marginHorizontal: Spacing.md,
    marginTop: Spacing.xs,
    marginBottom: Spacing.xs,
    borderRadius: BorderRadius.xl,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: Colors.primary + '22',
    ...Shadows.sm,
  },
  dayNavRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
    gap: Spacing.xs,
  },
  dayArrow: {
    width: 32,
    height: 32,
    borderRadius: BorderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.card,
    borderWidth: 1,
    borderColor: Colors.primary + '30',
  },
  datePill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.xs,
    backgroundColor: Colors.card,
    borderWidth: 1.5,
    borderColor: Colors.primary + '35',
    borderRadius: BorderRadius.full,
    paddingVertical: 6,
    minHeight: 32,
    paddingHorizontal: Spacing.sm,
  },
  datePillText: {
    flex: 1,
    fontSize: FontSize.xs,
    fontFamily: FontFamily.semiBold,
    color: Colors.text,
    textAlign: 'center',
  },
  quickReserveRow: {
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.xs,
  },
  quickReserveButton: {
    alignSelf: 'stretch',
    minHeight: 36,
    paddingVertical: 5,
  },
  compactToolsToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 28,
    paddingHorizontal: Spacing.sm,
    paddingVertical: 2,
    borderRadius: BorderRadius.full,
    backgroundColor: Colors.card,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  compactToolsToggleText: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.medium,
    color: Colors.textSecondary,
  },
  modalIconHit: {
    minWidth: TouchTarget.min,
    minHeight: TouchTarget.min,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressedOpacity: {
    opacity: 0.85,
  },

  // ── Modals ──
  modalOverlay: {
    flex: 1,
    backgroundColor: Colors.overlay,
    justifyContent: 'flex-end',
  },
  modalContent: {
    backgroundColor: Colors.card,
    borderTopLeftRadius: BorderRadius.lg,
    borderTopRightRadius: BorderRadius.lg,
    padding: Spacing.lg,
    maxHeight: '85%',
  },
  modalKeyboardAvoid: {
    flex: 1,
    width: '100%',
    justifyContent: 'flex-end',
    flexShrink: 1,
  },
  modalBookingSheet: {
    width: '100%',
    alignSelf: 'stretch',
    backgroundColor: Colors.card,
    borderTopLeftRadius: BorderRadius.lg,
    borderTopRightRadius: BorderRadius.lg,
    overflow: 'hidden',
    flexDirection: 'column',
    flexShrink: 1,
  },
  modalBookingHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexShrink: 0,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.sm,
  },
  modalBookingBody: {
    flex: 1,
    minHeight: 0,
  },
  modalBookingScrollContent: {
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.sm,
  },
  modalBookingFooter: {
    flexShrink: 0,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    borderTopWidth: 1,
    borderTopColor: Colors.borderLight,
    backgroundColor: Colors.card,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  modalTitle: {
    fontSize: FontSize.xl,
    fontFamily: FontFamily.bold,
    color: Colors.text,
  },
  modalSummary: {
    backgroundColor: Colors.surface,
    marginBottom: Spacing.sm,
    borderLeftWidth: 4,
    borderLeftColor: Colors.primary,
  },
  summaryCourtName: {
    fontSize: FontSize.md,
    fontFamily: FontFamily.bold,
    color: Colors.text,
  },
  summaryDate: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
    marginTop: 2,
  },
  modalLabel: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.semiBold,
    color: Colors.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 0.3,
    marginBottom: Spacing.sm,
  },
  dropdownToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.sm,
  },
  additionalCourtsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.sm,
    marginBottom: Spacing.sm,
  },
  recurringWrap: {
    marginBottom: Spacing.sm,
    gap: Spacing.sm,
  },
  recurringModeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.sm,
  },
  recurringOptionsWrap: {
    gap: Spacing.xs,
  },
  recurringSectionLabel: {
    fontSize: FontSize.xs,
    color: Colors.textSecondary,
    fontFamily: FontFamily.semiBold,
  },
  recurringDaysRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.xs,
  },
  weekChip: {
    minWidth: 34,
    paddingHorizontal: Spacing.sm,
    paddingVertical: Spacing.xs,
    borderRadius: BorderRadius.full,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: 'center',
  },
  weekChipSelected: {
    backgroundColor: Colors.primary + '15',
    borderColor: Colors.primary,
  },
  weekChipText: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
    fontFamily: FontFamily.semiBold,
  },
  weekChipTextSelected: {
    color: Colors.primaryDark,
  },
  recurringSummaryBox: {
    backgroundColor: Colors.primary + '10',
    borderRadius: BorderRadius.sm,
    borderWidth: 1,
    borderColor: Colors.primary + '30',
    padding: Spacing.sm,
    gap: 2,
  },
  recurringSummaryText: {
    fontSize: FontSize.xs,
    color: Colors.textSecondary,
  },
  recurringSummaryTextStrong: {
    fontSize: FontSize.xs,
    color: Colors.primaryDark,
    fontFamily: FontFamily.bold,
  },
  typeChip: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  typeChipSelected: {
    backgroundColor: Colors.primary + '15',
    borderColor: Colors.primary,
  },
  typeChipText: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
  },
  typeChipTextSelected: {
    color: Colors.primaryDark,
    fontFamily: FontFamily.semiBold,
  },
  courtTypeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.sm,
  },
  calendarViewSwitch: {
    flexDirection: 'row',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.sm,
  },
  calendarViewChip: {
    paddingVertical: Spacing.xs,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  guestSection: {
    gap: Spacing.sm,
    marginBottom: Spacing.sm,
  },
  guestCountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    flexWrap: 'wrap',
  },
  guestCountChip: {
    minWidth: 44,
    paddingVertical: Spacing.xs,
    paddingHorizontal: Spacing.sm,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  guestFeeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.md,
    paddingVertical: Spacing.xs,
  },
  guestFeeText: { flex: 1, marginRight: Spacing.md },
  guestFeeHint: { fontSize: FontSize.xs, color: Colors.textSecondary, marginTop: 2 },
  paidBookingHint: {
    fontSize: FontSize.xs,
    color: Colors.primary,
    marginBottom: Spacing.md,
    lineHeight: 18,
  },
  notesInput: {
    minHeight: 52,
    textAlignVertical: 'top',
    marginBottom: Spacing.sm,
  },
  timePickerRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    marginBottom: Spacing.sm,
  },
  timePickerColumn: {
    flex: 1,
    minHeight: PICKER_HEIGHT + Spacing.xl + Spacing.sm,
  },
  timePickerDivider: {
    paddingTop: Spacing.xl + Spacing.sm,
    paddingHorizontal: Spacing.sm,
  },
  timePickerDividerText: {
    fontSize: FontSize.sm,
    color: Colors.textMuted,
    fontFamily: FontFamily.semiBold,
  },
  durationBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    gap: 6,
    backgroundColor: Colors.primary + '10',
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
    borderRadius: BorderRadius.full,
    marginBottom: Spacing.md,
  },
  durationText: {
    fontSize: FontSize.sm,
    color: Colors.primaryDark,
    fontFamily: FontFamily.semiBold,
  },
  confirmButton: {
    alignSelf: 'stretch',
  },

  // ── Rule Violations ──
  violationSubtitle: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
    marginBottom: Spacing.md,
  },
  violationCard: {
    flexDirection: 'row',
    gap: Spacing.sm,
    padding: Spacing.md,
    backgroundColor: Colors.error + '08',
    borderRadius: BorderRadius.md,
    borderLeftWidth: 3,
    borderLeftColor: Colors.error,
    marginBottom: Spacing.sm,
  },
  violationRuleName: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semiBold,
    color: Colors.text,
  },
  violationMessage: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
    marginTop: 2,
    lineHeight: 20,
  },
});
