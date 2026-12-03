import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { isSingleDateRule } from '../../shared/utils/recurrence';
import { Card, CardContent } from './ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAppContext } from '../contexts/AppContext';
import { BookingWizard } from './BookingWizard';
import { BallMachineAccessDialog } from './BallMachineAccessDialog';
import { QuickReservePopup } from './QuickReservePopup';
import { MemberNumberDialog } from './MemberNumberDialog';
import { WeekMonthCalendarView } from './WeekMonthCalendarView';
import { NotificationBell } from './NotificationBell';
import { ReservationManagementModal } from './ReservationManagementModal';
import { BulletinActivitySignupModal } from './BulletinActivitySignupModal';
import { useAuth } from '../contexts/AuthContext';
import { bulletinBoardApi, facilitiesApi, bookingApi, courtConfigApi, strikesApi, unwrapApiPayload } from '../api/client';
import { StrikeLockoutAlerts } from './StrikeLockoutAlerts';
import type { StrikeLockoutStatus } from '../../shared/utils/strikeLockout';
import { parseStrikeLockoutStatus } from '../../shared/utils/strikeLockout';
import { parseLocalDate } from '../utils/dateUtils';
import { blackoutsToBlockedRanges } from '../../shared/utils/blackoutSlots';
import { toast } from 'sonner';
import { Calendar, CalendarDays, ChevronLeft, ChevronRight, Grid3X3, Info, ChevronDown, ZoomIn, ZoomOut, AlertTriangle, Loader2, Type } from 'lucide-react';
import { Calendar as CalendarPicker } from './ui/calendar';
import { RESERVATION_BLOCK_COLORS } from '../../shared/constants/bookingTypes';
import { reservationTypeBadgeClass, reservationTypeLabel } from '../../shared/constants/reservationTypeConfig';
import { useFacilityReservationTypes } from '../hooks/useFacilityReservationTypes';
import { sortCourtsForDisplay } from '../../shared/utils/courtDisplayOrder';
import { formatCourtCalendarSubtitle } from '../../shared/utils/courtNaming';
import { sortFacilitiesByName } from '../../shared/utils/facilitySort';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';
import { courtTypeLabel } from '../../shared/constants/courtTypes';
import { useCourtTypeFilter } from './useCourtTypeFilter';
import { useBookingWindow } from './useBookingWindow';
import {
  RESERVATION_TEXT_SCALE_MAX,
  RESERVATION_TEXT_SCALE_MIN,
  RESERVATION_TEXT_SCALE_STEP,
  useReservationTextScale,
} from './useReservationTextScale';
import { fetchBookingCalendarDetails, offerAddBookingToCalendar } from '../utils/bookingCalendar';
import { startCalendarAutoRefresh, type CalendarAutoRefreshHandle } from '../utils/calendarAutoRefresh';
import { isBulletinActivityBooking } from '../../shared/utils/bulletinPostDisplay';
import {
  RESERVATION_BLOCK_TEXT,
  blackoutBlockTimeRange,
  layoutReservationBlock,
  reservationBlockDuration,
  reservationBlockName,
  reservationBlockNotes,
} from '../../shared/utils/reservationBlock';

// Layout constants
const SUB_SLOT_HEIGHT = 25;       // 30-min row height (desktop)
const TIME_COL_WIDTH = 72;
const COURT_COL_WIDTH = 180;
const HEADER_HEIGHT = 38;
/** Court type dropdown value for "no filter" (never a real type: those are trimmed, lowercased labels). */
const ALL_COURT_TYPES = '__ALL__';
/** Hold this long before a phone touch arms drag-to-book, so a slow-starting swipe still scrolls. */
const MOBILE_DRAG_ARM_DELAY_MS = 400;
const MOBILE_MOVEMENT_THRESHOLD_PX = 8;
/** A phone touch landing this soon after the grid moved is stopping a scroll, not a tap. */
const MOBILE_SCROLL_SETTLE_MS = 150;

/** Inline equivalent of Tailwind's line-clamp-N for a computed N. */
function lineClampStyle(lines: number): React.CSSProperties {
  return { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: lines };
}

/** Normalize client coordinates for mouse, pointer, or touch events. */
function getEventCoords(e: { clientX?: number; clientY?: number; touches?: TouchList; changedTouches?: TouchList }): {
  clientX: number;
  clientY: number;
} | null {
  if (e.touches && e.touches.length > 0) {
    return { clientX: e.touches[0].clientX, clientY: e.touches[0].clientY };
  }
  if (e.changedTouches && e.changedTouches.length > 0) {
    return { clientX: e.changedTouches[0].clientX, clientY: e.changedTouches[0].clientY };
  }
  if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
    return { clientX: e.clientX, clientY: e.clientY };
  }
  return null;
}

type CourtDayOperatingBounds = { isOpen: boolean; openMin: number; closeMin: number };

function parseApiTimeToMinutes(value: unknown): number | null {
  if (value == null) return null;
  const s = typeof value === 'string' ? value : String(value);
  const timePart = s.includes('T') ? s.split('T')[1] || '' : s;
  const m = timePart.trim().match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min)) return null;
  return h * 60 + min;
}

function calendarSlotToMinutes(timeSlot: string): number {
  const [time, period] = timeSlot.split(' ');
  let [hours, minutes] = time.split(':').map(Number);
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  return hours * 60 + (minutes || 0);
}

/** "HH:MM:00" for the API, from minutes-since-midnight. */
function minutesToApiTime(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:00`;
}

// Helper to get current time components in a given timezone
const getTimeComponents = (tz: string = 'America/New_York'): { hours: number; minutes: number; date: Date } => {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  });
  const parts = formatter.formatToParts(now);
  const hours = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
  const minutes = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
  return { hours, minutes, date: now };
};

// Helper to get current date in a given timezone (for date comparisons)
const getFacilityDate = (tz: string = 'America/New_York'): Date => {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const parts = formatter.formatToParts(now);
  const year = parseInt(parts.find(p => p.type === 'year')?.value || '0', 10);
  const month = parseInt(parts.find(p => p.type === 'month')?.value || '0', 10) - 1;
  const day = parseInt(parts.find(p => p.type === 'day')?.value || '0', 10);
  return new Date(year, month, day);
};

// Helper to format current time for display in a given timezone
const formatCurrentTime = (tz: string = 'America/New_York'): string => {
  const now = new Date();
  return now.toLocaleTimeString('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
};

export function CourtCalendarView() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { selectedFacilityId = 'sunrise-valley', enabledFeatures } = useAppContext();
  const { user, loading: authLoading, refreshTermsStatus, updateProfile } = useAuth();
  const [selectedDate, setSelectedDate] = useState(new Date());
  const selectedFacility = selectedFacilityId;
  // The club's type names and colors (Court Management) for the blocks.
  const facilityReservationTypes = useFacilityReservationTypes(selectedFacilityId, enabledFeatures);
  const weekMonthViewEnabled = enabledFeatures.includes('week_month_view');
  const isAdmin = user?.userType === 'admin';
  const selectedDateYmd = `${selectedDate.getFullYear()}-${String(selectedDate.getMonth() + 1).padStart(2, '0')}-${String(selectedDate.getDate()).padStart(2, '0')}`;
  // Refetch per selected day so the window follows the facility's midnight rollover.
  const {
    cutoffMessage: bookingWindowCutoffMessage,
    isSlotLocked: isBookingWindowSlotLocked,
    dayNoticeFor: bookingWindowDayNoticeFor,
  } = useBookingWindow(selectedFacility, selectedDateYmd);
  const bookingWindowNotice = bookingWindowDayNoticeFor(selectedDateYmd);
  /** True when a grid slot ("5:00 PM") starts at or after the hourly days-in-advance cutoff. */
  const isCutoffLocked = (timeSlot: string): boolean => {
    const [clock, period] = timeSlot.split(' ');
    let [hours, minutes] = clock.split(':').map(Number);
    if (period === 'PM' && hours !== 12) hours += 12;
    if (period === 'AM' && hours === 12) hours = 0;
    const hhmm = `${String(hours).padStart(2, '0')}:${String(minutes || 0).padStart(2, '0')}`;
    return isBookingWindowSlotLocked(selectedDateYmd, hhmm);
  };
  // Touch listeners read this through a ref so they aren't re-registered every render.
  const isCutoffLockedRef = useRef(isCutoffLocked);
  isCutoffLockedRef.current = isCutoffLocked;
  const dragReassignEnabled = isAdmin && enabledFeatures.includes(FEATURE_FLAGS.DRAG_RESCHEDULE_RESERVATIONS);
  const needsMemberNumber =
    user?.userType === 'player' &&
    !!selectedFacility &&
    enabledFeatures.includes(FEATURE_FLAGS.MEMBER_NUMBER) &&
    !user?.memberNumbers?.[selectedFacility];
  const [calendarViewMode, setCalendarViewMode] = useState<'court' | 'week' | 'month'>('court');
  const [currentTime, setCurrentTime] = useState(getFacilityDate());
  const [memberFacilities, setMemberFacilities] = useState<any[]>([]);
  const [loadingFacilities, setLoadingFacilities] = useState(true);
  const [bookingsData, setBookingsData] = useState<any>({});
  /** Effective operating window per court for the selected calendar day (from API; empty = no extra shading). */
  const [courtDayOperatingByCourtId, setCourtDayOperatingByCourtId] = useState<
    Record<string, CourtDayOperatingBounds>
  >({});
  const [strikeLockout, setStrikeLockout] = useState<StrikeLockoutStatus | null>(null);
  const calendarScrollRef = useRef<HTMLDivElement>(null);
  const calendarGridRef = useRef<HTMLTableElement>(null);
  const headerRowRef = useRef<HTMLTableRowElement | HTMLDivElement>(null);
  /** Mobile: court headers / body horizontal scroll (synced). */
  const courtHeaderScrollRef = useRef<HTMLDivElement>(null);
  const courtHorizontalScrollRef = useRef<HTMLDivElement>(null);
  /** Pane the finger is on: only it writes scrollLeft, so a fling is never pulled back by the other pane's stale echo. */
  const scrollDriverRef = useRef<'body' | 'header'>('body');
  /** Last time either phone grid pane scrolled; touches that stop or ride a scroll never book. */
  const lastGridScrollAtRef = useRef(0);
  const lastGridTouchRef = useRef({ startedAt: 0, stoppedScroll: false });
  const [measuredHeaderHeight, setMeasuredHeaderHeight] = useState<number>(HEADER_HEIGHT);
  const [bookingWizard, setBookingWizard] = useState({
    isOpen: false,
    court: '',
    courtId: '',
    time: '',
    date: '',
    facility: '',
    facilityId: '',
    selectedSlots: undefined as Array<{ court: string; courtId: string; time: string }> | undefined
  });

  // Drag selection state — `court` holds the court ID and cells are `${courtId}|${time}`
  // (IDs, not names: a facility can have same-named courts of different types).
  const [dragState, setDragState] = useState({
    isDragging: false,
    startCell: null as { court: string, time: string } | null,
    endCell: null as { court: string, time: string } | null,
    selectedCells: new Set<string>()
  });
  // Keep a ref to always have the latest dragState in event listeners
  const dragStateRef = React.useRef(dragState);
  dragStateRef.current = dragState;
  const dragJustFinishedRef = React.useRef(false);
  /** Removes window pointer/touch listeners when a slot drag ends or unmounts. */
  const pointerDragCleanupRef = useRef<(() => void) | null>(null);
  /** Native touchstart already began slot tracking; skip duplicate pointerdown (touch). */
  const suppressPointerDownForTouchRef = useRef(false);
  const handlePointerDragEndRef = useRef<() => void>(() => {});
  const handleEmptySlotClickRef = useRef<
    (courtId: string, time: string, dragCells?: Set<string>) => void
  >(() => {});

  // Admin drag-to-reassign — moving an EXISTING reservation to a different court/time.
  // Fully separate from `dragState` above (which only creates new bookings on empty cells).
  type ReservationDragState = {
    isDragging: boolean;
    booking: any | null;
    originCourtId: string | null;
    originStartTime: string | null;
    durationMinutes: number;
    grabOffsetY: number;
    candidateCourtId: string | null;
    candidateStartTime: string | null;
    candidateValid: boolean;
  };
  const emptyReservationDragState: ReservationDragState = {
    isDragging: false,
    booking: null,
    originCourtId: null,
    originStartTime: null,
    durationMinutes: 0,
    grabOffsetY: 0,
    candidateCourtId: null,
    candidateStartTime: null,
    candidateValid: false,
  };
  const [reservationDragState, setReservationDragState] = useState<ReservationDragState>(emptyReservationDragState);
  const reservationDragStateRef = useRef(reservationDragState);
  reservationDragStateRef.current = reservationDragState;
  const reservationDragCleanupRef = useRef<(() => void) | null>(null);
  const reservationDragArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reservationTouchGestureRef = useRef<{
    touchId: number;
    startClientX: number;
    startClientY: number;
    armed: boolean;
    horizontalSwipe: boolean;
  } | null>(null);
  const reservationDragJustFinishedRef = useRef(false);
  /** bookingId -> fullDetails, refreshed whenever the overlay list changes — lets the native
   * touchstart handler below (which only gets a DOM element, not a JS closure) look up a
   * reservation's data from its `data-reservation-drag-id` attribute. */
  const reservationDetailsByIdRef = useRef<Record<string, any>>({});

  /** Mobile web: long-press vertical drag (mirrors CourtCalendarGrid). */
  const mobileDragArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mobileTouchGestureRef = useRef<{
    startClientX: number;
    startClientY: number;
    court: string;
    startTime: string;
    startSlotIndex: number;
    armed: boolean;
    moved: boolean;
    horizontalSwipe: boolean;
  } | null>(null);
  const mobileTouchCleanupRef = useRef<(() => void) | null>(null);
  const [calendarTouchLocked, setCalendarTouchLocked] = useState(false);

  // Quick reserve popup state
  const [showQuickReserve, setShowQuickReserve] = useState(false);
  const [ballMachineCodeBooking, setBallMachineCodeBooking] = useState<{
    facilityId: string;
    machineId: string;
    summary: string;
  } | null>(null);

  // Reservation details modal state
  const [reservationDetailsModal, setReservationDetailsModal] = useState({
    isOpen: false,
    reservation: null as any
  });
  const [bulletinActivityModal, setBulletinActivityModal] = useState({
    isOpen: false,
    postId: null as string | null,
  });
  // A dragged reservation that repeats: ask how far the move reaches.
  const [seriesDragPrompt, setSeriesDragPrompt] = useState<{
    booking: any;
    targetCourtId: string;
    targetStartTime: string;
    series: any;
    isGroup: boolean;
  } | null>(null);

  // Calendar display customization
  const [displayedCourtsCount, setDisplayedCourtsCount] = useState<number | null>(null);
  const [isMobile, setIsMobile] = useState(typeof window !== 'undefined' ? window.innerWidth < 768 : false);
  const [zoomLevel, setZoomLevel] = useState(100); // percentage: 50-200
  const [userSetZoom, setUserSetZoom] = useState(false); // tracks if user manually zoomed
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [mobileControlsExpanded, setMobileControlsExpanded] = useState(false);
  const [scrollTrigger, setScrollTrigger] = useState(0); // forces auto-scroll on mount

  // Size of the name/details text on reservation blocks (slider in the controls header)
  const { textScale: reservationTextScale, setTextScale: setReservationTextScale } = useReservationTextScale();

  // Computed court column width based on zoom
  const effectiveCourtWidth = Math.round(COURT_COL_WIDTH * zoomLevel / 100);

  // Responsive dimensions for mobile touch targets
  const effectiveSubSlotHeight = isMobile ? 40 : SUB_SLOT_HEIGHT;
  const effectiveTimeColWidth = isMobile ? 56 : TIME_COL_WIDTH;
  const effectiveHeaderHeight = isMobile ? 34 : HEADER_HEIGHT;

  // Peak-hours config per court: courtId -> schedule array
  const [primeTimeConfigs, setPrimeTimeConfigs] = useState<Record<string, any[]>>({});

  // Device detection for responsive defaults
  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Helper function to check if date is today (must be defined before currentTimeLinePosition)
  const isToday = useCallback((date: Date, tz: string = 'America/New_York') => {
    const today = getFacilityDate(tz);
    return date.toDateString() === today.toDateString();
  }, []);

  // Fetch only facilities the user is a member of
  useEffect(() => {
    const fetchFacilities = async () => {
      if (authLoading) {
        return;
      }

      const allFacilityIds = Array.from(new Set([
        ...(user?.memberFacilities || []),
      ]));

      if (allFacilityIds.length === 0) {
        setMemberFacilities([]);
        setLoadingFacilities(false);
        return;
      }

      try {
        setLoadingFacilities(true);
        const facilitiesData: Array<{ id: string; name: string; type: string; status?: string; courts: Array<{ id: string; name: string; type: string; typeLabel: string; courtNumber?: number; surfaceType?: string; parentCourtId?: string | null; isSplitCourt?: boolean; isWalkUp?: boolean }>; operatingHours?: any; timezone?: string }> = [];

        for (const facilityId of allFacilityIds) {
          // Fetch facility details
          const facilityResponse = await facilitiesApi.getById(facilityId);
          if (facilityResponse.success && facilityResponse.data) {
            const facility = facilityResponse.data.facility;

            // Fetch courts for this facility
            const courtsResponse = await facilitiesApi.getCourts(facilityId);
            const courts = courtsResponse.success && courtsResponse.data?.courts
              ? sortCourtsForDisplay(
                  courtsResponse.data.courts
                    .filter((court: any) => {
                      const s = (court.status || 'available').toLowerCase();
                      return s === 'available' || s === 'active';
                    })
                    .map((court: any) => ({
                      id: court.id,
                      name: court.name,
                      courtType: court.courtType ?? court.court_type,
                      courtNumber:
                        typeof court.courtNumber === 'number'
                          ? court.courtNumber
                          : typeof court.court_number === 'number'
                            ? court.court_number
                            : court.courtNumber != null
                              ? parseInt(String(court.courtNumber), 10)
                              : court.court_number != null
                                ? parseInt(String(court.court_number), 10)
                                : undefined,
                      type: (court.courtType ?? court.court_type)?.toLowerCase?.() || 'tennis',
                      surfaceType: court.surfaceType ?? court.surface_type,
                      parentCourtId: court.parentCourtId ?? court.parent_court_id ?? null,
                      isSplitCourt: court.isSplitCourt || court.is_split_court || false,
                      isWalkUp: court.isWalkUp === true || court.is_walk_up === true,
                      requirePayment: court.requirePayment === true || court.require_payment === true,
                      bookingAmountCents:
                        court.bookingAmountCents != null
                          ? Number(court.bookingAmountCents)
                          : court.booking_amount_cents != null
                            ? Number(court.booking_amount_cents)
                            : null,
                      billingMode:
                        (court.billingMode ?? court.billing_mode) === 'daily' ? 'daily' : 'hourly',
                      dailyRateCents:
                        court.dailyRateCents != null
                          ? Number(court.dailyRateCents)
                          : court.daily_rate_cents != null
                            ? Number(court.daily_rate_cents)
                            : null,
                      guestFeeCents:
                        court.guestFeeCents != null
                          ? Number(court.guestFeeCents)
                          : court.guest_fee_cents != null
                            ? Number(court.guest_fee_cents)
                            : null,
                      ballMachineFeeCents:
                        court.ballMachineFeeCents != null
                          ? Number(court.ballMachineFeeCents)
                          : court.ball_machine_fee_cents != null
                            ? Number(court.ball_machine_fee_cents)
                            : null,
                    }))
                ).map((court) => ({
                  id: court.id,
                  name: court.name,
                  type: court.type,
                  typeLabel: String(court.courtType ?? '').trim() || court.type,
                  courtNumber: court.courtNumber,
                  surfaceType: court.surfaceType,
                  parentCourtId: court.parentCourtId,
                  isSplitCourt: court.isSplitCourt,
                  isWalkUp: court.isWalkUp,
                  requirePayment: court.requirePayment,
                  bookingAmountCents: court.bookingAmountCents,
                  billingMode: court.billingMode,
                  dailyRateCents: court.dailyRateCents,
                  guestFeeCents: court.guestFeeCents,
                  ballMachineFeeCents: court.ballMachineFeeCents,
                }))
              : [];

            facilitiesData.push({
              id: facility.id,
              name: facility.name,
              type: facility.type || facility.facilityType || 'Tennis Facility',
              status: facility.status || 'active',
              courts,
              operatingHours: facility.operatingHours,
              timezone: facility.timezone || 'America/New_York',
            });
          }
        }

        setMemberFacilities(sortFacilitiesByName(facilitiesData));
      } catch (error) {
        console.error('Error fetching facilities:', error);
      } finally {
        setLoadingFacilities(false);
      }
    };

    fetchFacilities();
  }, [user?.memberFacilities, authLoading]);

  useEffect(() => {
    if (!user?.id || !selectedFacility) {
      setStrikeLockout(null);
      return;
    }
    let cancelled = false;
    strikesApi.checkLockout(user.id, selectedFacility).then((res) => {
      if (cancelled) return;
      if (res.success) {
        setStrikeLockout(parseStrikeLockoutStatus(res.data));
      } else {
        setStrikeLockout(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user?.id, selectedFacility]);

  useEffect(() => {
    if (!user?.id) return;
    void refreshTermsStatus();
  }, [user?.id, selectedFacility, refreshTermsStatus]);

  // Every fetch takes a number; a background refresh only applies its answer if no
  // newer fetch (date/facility change, booking action) has started since.
  const bookingsFetchSeqRef = useRef(0);
  const lastBookingsJsonRef = useRef<string | null>(null);
  const lastDayOperatingJsonRef = useRef<string | null>(null);

  // Function to fetch bookings (can be called directly). `background` is the
  // auto-refresh: it keeps what's on screen if the request fails and skips the
  // redraw when nothing changed.
  const fetchBookings = React.useCallback(async (
    dateOverride?: Date | string,
    options?: { background?: boolean },
  ) => {
    const background = options?.background === true;
    const fetchSeq = ++bookingsFetchSeqRef.current;
    const isStaleBackground = () => background && fetchSeq !== bookingsFetchSeqRef.current;

    if (!selectedFacility) {
      if (background) return;
      setCourtDayOperatingByCourtId({});
      return;
    }

    try {

      const dateForFetch =
        typeof dateOverride === 'string'
          ? parseLocalDate(dateOverride)
          : dateOverride ?? selectedDate;

      // Format date as YYYY-MM-DD for API (using local date to avoid timezone issues)
      const year = dateForFetch.getFullYear();
      const month = String(dateForFetch.getMonth() + 1).padStart(2, '0');
      const day = String(dateForFetch.getDate()).padStart(2, '0');
      const dateStr = `${year}-${month}-${day}`;

      // Fetch bookings, blackouts, and per-court operating windows for this day
      const [response, blackoutResponse, facilityDayResponse] = await Promise.all([
        bookingApi.getByFacility(selectedFacility, dateStr),
        courtConfigApi.getFacilityBlackouts(selectedFacility, {
          startDate: dateStr,
          endDate: dateStr,
          includeExpired: true, // the day bounds the query; past days show their blackouts too
        }),
        courtConfigApi.getFacilityDayOperating(selectedFacility, dateStr),
      ]);

      // A background refresh never swaps a good screen for a half-failed answer
      // (a network blip or a post-deploy 520) or for a day the user has left.
      if (background && (
        isStaleBackground() ||
        !response?.success ||
        !blackoutResponse?.success ||
        !facilityDayResponse?.success
      )) {
        return;
      }

      let nextDayOperating: Record<string, CourtDayOperatingBounds> = {};
      if (facilityDayResponse?.success && Array.isArray(facilityDayResponse.data?.courtConfigs)) {
        const nextBounds: Record<string, CourtDayOperatingBounds> = {};
        (facilityDayResponse.data.courtConfigs as any[]).forEach((row: any) => {
          const openMin = parseApiTimeToMinutes(row.openTime);
          const closeMin = parseApiTimeToMinutes(row.closeTime);
          if (openMin === null || closeMin === null) return;
          nextBounds[row.courtId] = {
            isOpen: row.isOpen !== false,
            openMin,
            closeMin,
          };
        });
        nextDayOperating = nextBounds;
      }

      // Transform API bookings to match the format expected by the UI.
      // Keyed by court ID (not name) — facilities can have same-named courts
      // of different types (e.g. "Court 3" tennis and "Court 3" pickleball).
      const transformedBookings: any = {};

      // Build court lookup maps for parent/child relationships
      const facilityForBookings = memberFacilities.find(f => f.id === selectedFacility);
      const allFacilityCourts = facilityForBookings?.courts || [];
      const courtIdToName: Record<string, string> = {};
      const courtNameToId: Record<string, string> = {};
      allFacilityCourts.forEach((c: any) => {
        courtIdToName[c.id] = c.name;
        courtNameToId[c.name] = c.id;
      });
      const parentToChildren: Record<string, string[]> = {};
      allFacilityCourts.forEach((c: any) => {
        if (c.parentCourtId) {
          if (!parentToChildren[c.parentCourtId]) parentToChildren[c.parentCourtId] = [];
          parentToChildren[c.parentCourtId].push(c.id);
        }
      });

      // Helper to add slot entries for a court
      const addSlotsForCourt = (targetCourtId: string, booking: any, isBlocked: boolean, blockedBy?: string) => {
        if (!transformedBookings[targetCourtId]) {
          transformedBookings[targetCourtId] = {};
        }

        const [startHours, startMinutes] = booking.startTime.split(':').map(Number);
        const [endHours, endMinutes] = booking.endTime ? booking.endTime.split(':').map(Number) : [NaN, NaN];
        const startTotalMinutes = (startHours * 60) + startMinutes;
        const endTotalMinutes = Number.isFinite(endHours) && Number.isFinite(endMinutes)
          ? (endHours * 60) + endMinutes
          : NaN;
        const fallbackDurationMinutes = Number.isFinite(booking.durationMinutes)
          ? booking.durationMinutes
          : parseInt(String(booking.durationMinutes), 10);
        const resolvedEndMinutes = Number.isFinite(endTotalMinutes) && endTotalMinutes > startTotalMinutes
          ? endTotalMinutes
          : startTotalMinutes + (Number.isFinite(fallbackDurationMinutes) ? fallbackDurationMinutes : 15);
        const slotsToFill = Math.max(1, Math.ceil((resolvedEndMinutes - startTotalMinutes) / 15));
        const slotTimeAt = (totalMinutes: number) => {
          const slotHours = Math.floor(totalMinutes / 60);
          const actualMinutes = totalMinutes % 60;
          const period = slotHours >= 12 ? 'PM' : 'AM';
          const displayHour = slotHours > 12 ? slotHours - 12 : slotHours === 0 ? 12 : slotHours;
          return `${displayHour}:${actualMinutes.toString().padStart(2, '0')} ${period}`;
        };

        // A reservation on a blacked-out court stays on the calendar, greyed out on top of the blackout.
        let underBlackout = false;
        for (let m = startTotalMinutes; !isBlocked && !underBlackout && m < resolvedEndMinutes; m += 15) {
          underBlackout = !!transformedBookings[targetCourtId][slotTimeAt(m)]?.isBlackout;
        }

        let slotStartTotalMinutes = startTotalMinutes;
        while (slotStartTotalMinutes < resolvedEndMinutes) {
          const slotTime = slotTimeAt(slotStartTotalMinutes);
          const slotIndex = Math.floor((slotStartTotalMinutes - startTotalMinutes) / 15);
          const existingSlot = transformedBookings[targetCourtId][slotTime];

          // Don't overwrite real bookings with blocked entries. A blackout keeps its
          // slot too, and carries the reservation it covers.
          if (existingSlot && !(underBlackout && existingSlot.isBlackout && !existingSlot.coveredReservation)) {
            slotStartTotalMinutes += 15;
            continue;
          }

          if (isBlocked) {
            transformedBookings[targetCourtId][slotTime] = {
              player: `Blocked (${blockedBy})`,
              duration: reservationBlockDuration(booking.durationMinutes),
              type: 'blocked',
              startTime: booking.startTime,
              endTime: booking.endTime,
              isFirstSlot: slotIndex === 0,
              slotCount: slotsToFill,
              bookingType: 'blocked',
            };
          } else {
            const reservationSlot = {
              player: reservationBlockName(booking),
              duration: reservationBlockDuration(booking.durationMinutes),
              type: 'reservation',
              underBlackout,
              bookingId: booking.id,
              userId: booking.userId,
              startTime: booking.startTime,
              endTime: booking.endTime,
              isFirstSlot: slotIndex === 0,
              slotCount: slotsToFill,
              bookingType: booking.bookingType,
              notes: booking.notes,
              // Only surface this when staff booked on someone else's behalf, so an
              // admin booking a court for themselves doesn't get a redundant label.
              // (Walk-ins always share bookedByStaffId/userId since the guest has no
              // account, so they're judged by walkInName instead.)
              bookedByStaffName:
                booking.bookedByStaffId &&
                (booking.walkInName || booking.bookedByStaffId !== booking.userId)
                  ? booking.bookedByStaffName
                  : undefined,
              fullDetails: {
                ...booking,
                facilityName: facilityForBookings?.name
              }
            };
            if (existingSlot) {
              existingSlot.coveredReservation = reservationSlot;
            } else {
              transformedBookings[targetCourtId][slotTime] = reservationSlot;
            }
          }
          slotStartTotalMinutes += 15;
        }
      };

      // Helper to add blackout slots for a court across a time range
      const addBlackoutSlots = (courtId: string, startHour: number, startMin: number, endHour: number, endMin: number, name: string, reason: string) => {
        if (!transformedBookings[courtId]) {
          transformedBookings[courtId] = {};
        }
        let h = startHour;
        let m = startMin;
        const totalSlots = Math.max(1, Math.ceil((((endHour * 60) + endMin) - ((startHour * 60) + startMin)) / 15));
        let isFirst = true;
        while (h < endHour || (h === endHour && m < endMin)) {
          const period = h >= 12 ? 'PM' : 'AM';
          const displayHour = h > 12 ? h - 12 : h === 0 ? 12 : h;
          const slotTime = `${displayHour}:${m.toString().padStart(2, '0')} ${period}`;

          if (!transformedBookings[courtId][slotTime]) {
            transformedBookings[courtId][slotTime] = {
              player: name,
              reason,
              isBlackout: true,
              duration: '',
              type: 'blocked',
              isFirstSlot: isFirst,
              slotCount: totalSlots,
              bookingType: 'blackout',
              startTime: `${startHour.toString().padStart(2, '0')}:${startMin.toString().padStart(2, '0')}:00`,
              endTime: `${endHour.toString().padStart(2, '0')}:${endMin.toString().padStart(2, '0')}:00`,
            };
          }
          isFirst = false;
          m += 15;
          if (m >= 60) { h++; m = 0; }
        }
      };

      // Process blackouts (per-day window + court targeting shared with mobile)
      const blackouts = blackoutResponse?.success ? (blackoutResponse.data?.blackouts || []) : [];
      const blackoutRanges = blackoutsToBlockedRanges(blackouts, dateStr, allFacilityCourts.map((c: any) => c.id));
      blackoutRanges.forEach((range) => {
        const [startH, startM] = range.startTime.split(':').map(Number);
        const [endH, endM] = range.endTime.split(':').map(Number);
        addBlackoutSlots(range.courtId, startH, startM, endH, endM, range.label, range.reason);
      });

      if (response.success && response.data?.bookings) {
        response.data.bookings.forEach((booking: any) => {
          const courtName = booking.courtName;
          const bookingCourtId = booking.courtId || courtNameToId[courtName];
          if (!bookingCourtId) return;

          // Add real booking slots
          addSlotsForCourt(bookingCourtId, booking, false);

          // Propagate blocks to related parent/child courts
          const bookedCourt = allFacilityCourts.find((c: any) => c.id === bookingCourtId);
          if (bookedCourt) {
            // If child court is booked, block the parent
            if (bookedCourt.parentCourtId && courtIdToName[bookedCourt.parentCourtId]) {
              addSlotsForCourt(bookedCourt.parentCourtId, booking, true, courtName);
            }
            // If parent court is booked, block all children
            const children = parentToChildren[bookedCourt.id];
            if (children) {
              children.forEach((childId: string) => {
                addSlotsForCourt(childId, booking, true, courtName);
              });
            }
          }
        });
      }

      if (isStaleBackground()) return;
      const bookingsJson = JSON.stringify(transformedBookings);
      const dayOperatingJson = JSON.stringify(nextDayOperating);
      if (
        background &&
        bookingsJson === lastBookingsJsonRef.current &&
        dayOperatingJson === lastDayOperatingJsonRef.current
      ) {
        return; // nothing changed — don't redraw the grid
      }
      lastBookingsJsonRef.current = bookingsJson;
      lastDayOperatingJsonRef.current = dayOperatingJson;
      setCourtDayOperatingByCourtId(nextDayOperating);
      setBookingsData(transformedBookings);
    } catch (error) {
      console.error('Error fetching bookings:', error);
      if (background) return;
      lastBookingsJsonRef.current = null;
      lastDayOperatingJsonRef.current = null;
      setBookingsData({});
      setCourtDayOperatingByCourtId({});
    }
  }, [selectedFacility, selectedDate, memberFacilities]);

  // Fetch bookings for selected facility and date
  useEffect(() => {
    fetchBookings();
  }, [fetchBookings]);

  // Auto-refresh (website only) so a calendar left open on a screen shows
  // reservations made elsewhere — every 5 minutes while visible, plus on return
  // to the tab. Held while someone is mid-booking, in a modal or dragging.
  const calendarBusy =
    bookingWizard.isOpen ||
    showQuickReserve ||
    !!ballMachineCodeBooking ||
    reservationDetailsModal.isOpen ||
    bulletinActivityModal.isOpen ||
    !!seriesDragPrompt ||
    datePickerOpen ||
    dragState.isDragging ||
    reservationDragState.isDragging;
  const calendarBusyRef = useRef(calendarBusy);
  calendarBusyRef.current = calendarBusy;
  const fetchBookingsRef = useRef(fetchBookings);
  fetchBookingsRef.current = fetchBookings;
  const autoRefreshRef = useRef<CalendarAutoRefreshHandle | null>(null);
  useEffect(() => {
    const handle = startCalendarAutoRefresh({
      refresh: () => { void fetchBookingsRef.current(undefined, { background: true }); },
      isBusy: () => calendarBusyRef.current,
    });
    autoRefreshRef.current = handle;
    return () => {
      handle.stop();
      autoRefreshRef.current = null;
    };
  }, []);
  useEffect(() => {
    if (!calendarBusy) autoRefreshRef.current?.flushPending();
  }, [calendarBusy]);

  // Recover paid court checkouts that never created a booking (e.g. Stripe returned to wrong host)
  useEffect(() => {
    if (authLoading || !user?.id) return;
    if (searchParams.get('bookingPaymentSuccess') === '1') return;

    let cancelled = false;
    void (async () => {
      try {
        const reconcile = await bookingApi.reconcilePaidBookings();
        if (cancelled || !reconcile.success || !reconcile.count) return;
        const latest = reconcile.recovered?.[0];
        if (latest?.bookingDate) {
          const [y, m, d] = latest.bookingDate.split('-').map(Number);
          if (y && m && d) setSelectedDate(new Date(y, m - 1, d));
        }
        toast.success('Your paid court reservation is now on the calendar.');
        sessionStorage.removeItem('courtBookingCheckoutPending');
        await fetchBookings(latest?.bookingDate);
      } catch (err) {
        console.error('Paid court booking reconcile error:', err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authLoading, user?.id, searchParams, fetchBookings]);

  // Complete paid bulletin signup after Stripe redirect
  useEffect(() => {
    const signupSuccess = searchParams.get('signupSuccess');
    const sessionId = searchParams.get('session_id');
    const returnPostId = searchParams.get('postId');
    if (signupSuccess !== '1' || !sessionId || sessionId === '{CHECKOUT_SESSION_ID}') return;
    if (authLoading || !user?.id) return;

    const clearParams = () => {
      navigate('/calendar', { replace: true });
    };

    let cancelled = false;
    (async () => {
      try {
        const response = await bulletinBoardApi.confirmSignupPayment(sessionId);
        if (cancelled) return;
        if (response.success) {
          const payload = unwrapApiPayload<{ status?: string; waitlistPosition?: number | null }>(
            response.data
          );
          toast.success(
            response.message ||
              (payload?.status === 'waitlist'
                ? `Payment received — waitlist #${payload.waitlistPosition ?? '?'}`
                : 'Payment received — you are signed up!')
          );
          if (returnPostId) {
            setBulletinActivityModal({ isOpen: true, postId: returnPostId });
          }
          await fetchBookings();
        } else {
          toast.error(
            response.error || 'Payment received but signup could not be confirmed.'
          );
        }
      } catch (err) {
        console.error('Confirm bulletin signup from calendar:', err);
        toast.error('Payment received but signup could not be confirmed.');
      } finally {
        if (!cancelled) clearParams();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authLoading, user?.id, searchParams, navigate, fetchBookings]);

  // Open bulletin activity modal from ?postId= (e.g. cancel URL after Stripe)
  useEffect(() => {
    const postId = searchParams.get('postId');
    const signupSuccess = searchParams.get('signupSuccess');
    if (!postId || signupSuccess === '1') return;
    setBulletinActivityModal({ isOpen: true, postId });
    navigate('/calendar', { replace: true });
  }, [searchParams, navigate]);

  // Complete paid court booking after Stripe redirect (or recover orphaned PAID rows)
  useEffect(() => {
    const paymentSuccess = searchParams.get('bookingPaymentSuccess');
    const sessionId = searchParams.get('session_id');
    if (paymentSuccess !== '1') return;
    if (authLoading) return;
    if (!user?.id) {
      toast.error('Please log in again to finish confirming your paid court reservation.');
      return;
    }

    const clearParams = () => {
      sessionStorage.removeItem('courtBookingCheckoutPending');
      navigate('/calendar', { replace: true });
    };

    const facilityName = memberFacilities.find((f) => f.id === selectedFacility)?.name;

    const offerCalendarForBooking = async (
      bookingId: string | undefined,
      message: string,
      options?: { alertTitle?: string }
    ) => {
      if (!bookingId) {
        toast.success(message);
        return;
      }
      const details = await fetchBookingCalendarDetails(bookingId, facilityName);
      offerAddBookingToCalendar(message, details, {
        alertTitle: options?.alertTitle || 'Payment received',
        bookingId,
      });

      // Paid path: the member just came back from Stripe, so this is the first chance
      // to hand them the keypad code. (Inline bookings show it from BookingWizard.)
      try {
        const detail = await bookingApi.getById(bookingId);
        const booking = (detail as any)?.booking || (detail as any)?.data?.booking;
        if (booking?.addBallMachine && booking?.ballMachineId) {
          setBallMachineCodeBooking({
            facilityId: booking.facilityId,
            machineId: booking.ballMachineId,
            summary: [booking.courtName, booking.bookingDate, booking.startTime]
              .filter(Boolean)
              .join(' · '),
          });
        }
      } catch {
        // Non-critical — the code stays reachable from the reservation itself.
      }
    };

    const applyRecoveredBookings = async (
      recovered: Array<{ bookingId: string; bookingDate?: string }>
    ) => {
      if (recovered.length === 0) return false;
      const latest = recovered[0];
      if (latest.bookingDate) {
        const [y, m, d] = latest.bookingDate.split('-').map(Number);
        if (y && m && d) setSelectedDate(new Date(y, m - 1, d));
      }
      const message =
        recovered.length > 1
          ? `${recovered.length} paid court reservations are now on your calendar.`
          : 'Your paid court reservation is now on the calendar.';
      if (recovered.length === 1 && latest.bookingId) {
        await offerCalendarForBooking(latest.bookingId, message);
      } else {
        toast.success(message);
      }
      await fetchBookings(latest.bookingDate);
      return true;
    };

    if (!sessionId || sessionId === '{CHECKOUT_SESSION_ID}') {
      void (async () => {
        const reconcile = await bookingApi.reconcilePaidBookings();
        if (reconcile.success && reconcile.count && reconcile.count > 0) {
          await applyRecoveredBookings(reconcile.recovered ?? []);
        } else {
          toast.info('Payment received. Refreshing your calendar…');
          await fetchBookings();
        }
        clearParams();
      })();
      return;
    }

    const storageKey = `courtBookingConfirmed:${sessionId}`;
    const storedBookingId = sessionStorage.getItem(`${storageKey}:bookingId`);
    if (storedBookingId) {
      void fetchBookings().finally(clearParams);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const response = await bookingApi.confirmPayment(sessionId);
        if (cancelled) return;
        if (response.success) {
          const bookingId = (response as { bookingId?: string }).bookingId;
          const bookingDate = (response as { bookingDate?: string }).bookingDate;
          if (!bookingId) {
            const reconcile = await bookingApi.reconcilePaidBookings();
            if (reconcile.success && reconcile.count && reconcile.count > 0) {
              sessionStorage.setItem(storageKey, '1');
              if (reconcile.recovered?.[0]?.bookingId) {
                sessionStorage.setItem(`${storageKey}:bookingId`, reconcile.recovered[0].bookingId);
              }
              await applyRecoveredBookings(reconcile.recovered ?? []);
              return;
            }
            toast.error(
              response.error ||
                'Payment received but the reservation could not be created. Please contact the club.'
            );
            return;
          }
          sessionStorage.setItem(storageKey, '1');
          sessionStorage.setItem(`${storageKey}:bookingId`, bookingId);
          if (bookingDate) {
            const [y, m, d] = bookingDate.split('-').map(Number);
            if (y && m && d) setSelectedDate(new Date(y, m - 1, d));
          }
          await offerCalendarForBooking(
            bookingId,
            response.message || 'Payment received — your court is booked!'
          );
          await fetchBookings(bookingDate);
        } else {
          const reconcile = await bookingApi.reconcilePaidBookings();
          if (reconcile.success && reconcile.count && reconcile.count > 0) {
            await applyRecoveredBookings(reconcile.recovered ?? []);
          } else {
            toast.error(response.error || 'Payment received but booking could not be confirmed.');
          }
        }
      } catch (err) {
        console.error('Confirm booking payment error:', err);
        if (!cancelled) {
          const reconcile = await bookingApi.reconcilePaidBookings();
          if (reconcile.success && reconcile.count && reconcile.count > 0) {
            await applyRecoveredBookings(reconcile.recovered ?? []);
          } else {
            toast.error('Payment received but booking could not be confirmed. Contact the club.');
          }
        }
      } finally {
        if (!cancelled) clearParams();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [searchParams, user?.id, authLoading, navigate, fetchBookings]);

  // Recover paid bookings when checkout finished but redirect params were lost
  useEffect(() => {
    if (authLoading || !user?.id) return;
    if (searchParams.get('bookingPaymentSuccess') === '1') return;
    const pendingRaw = sessionStorage.getItem('courtBookingCheckoutPending');
    if (!pendingRaw) return;

    let cancelled = false;
    void (async () => {
      try {
        const reconcile = await bookingApi.reconcilePaidBookings();
        if (cancelled || !reconcile.success || !reconcile.count) return;
        const latest = reconcile.recovered?.[0];
        if (latest?.bookingDate) {
          const [y, m, d] = latest.bookingDate.split('-').map(Number);
          if (y && m && d) setSelectedDate(new Date(y, m - 1, d));
        }
        toast.success('Your paid court reservation is now on the calendar.');
        sessionStorage.removeItem('courtBookingCheckoutPending');
        await fetchBookings(latest?.bookingDate);
      } catch (err) {
        console.error('Pending court booking reconcile error:', err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authLoading, user?.id, searchParams, fetchBookings]);

  // Only use member facilities - no fallback for users without memberships
  const availableFacilities = memberFacilities;
  const currentFacility = availableFacilities.find(f => f.id === selectedFacility);

  // Derive operating hours (minute-precise) and timezone from facility config
  const { dayStartMinutes, dayEndMinutes, facilityTimezone } = useMemo(() => {
    const oh = currentFacility?.operatingHours;
    const tz = currentFacility?.timezone || 'America/New_York';
    if (!oh) {
      return {
        startHour: 6,
        endHour: 21,
        dayStartMinutes: 6 * 60,
        dayEndMinutes: 21 * 60,
        facilityTimezone: tz,
      };
    }

    const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const dayName = dayNames[selectedDate.getDay()];
    const dayConfig = oh[dayName];

    if (!dayConfig || dayConfig.closed) {
      return {
        startHour: 6,
        endHour: 21,
        dayStartMinutes: 6 * 60,
        dayEndMinutes: 21 * 60,
        facilityTimezone: tz,
      };
    }

    const [openHour, openMinute] = dayConfig.open
      ? dayConfig.open.split(':').map((v: string) => parseInt(v, 10))
      : [6, 0];
    const [closeHour, closeMinute] = dayConfig.close
      ? dayConfig.close.split(':').map((v: string) => parseInt(v, 10))
      : [21, 0];
    const safeOpenHour = Number.isFinite(openHour) ? openHour : 6;
    const safeOpenMinute = Number.isFinite(openMinute) ? openMinute : 0;
    const safeCloseHour = Number.isFinite(closeHour) ? closeHour : 21;
    const safeCloseMinute = Number.isFinite(closeMinute) ? closeMinute : 0;
    const startMinutes = (safeOpenHour * 60) + safeOpenMinute;
    const endMinutes = (safeCloseHour * 60) + safeCloseMinute;

    return {
      startHour: safeOpenHour,
      endHour: safeCloseHour,
      dayStartMinutes: startMinutes,
      dayEndMinutes: endMinutes,
      facilityTimezone: tz,
    };
  }, [currentFacility, selectedDate]);

  // Keep the on-screen clock/current-time indicator fresh, and detect a calendar-day
  // rollover (e.g. an unattended kiosk display left open past midnight) so the view
  // auto-advances to the new day instead of showing yesterday's date/bookings until a
  // manual refresh. Checked on a timer — by recomputing the actual facility date each
  // tick rather than trusting a naive increment, so it can't drift — and again whenever
  // the tab regains focus/visibility, since a sleeping laptop can miss timer ticks entirely.
  const lastKnownTodayStrRef = useRef<string | null>(null);
  useEffect(() => {
    const tick = () => {
      const today = getFacilityDate(facilityTimezone);
      const todayStr = today.toDateString();
      setCurrentTime(today);

      const previousTodayStr = lastKnownTodayStrRef.current;
      if (previousTodayStr !== null && previousTodayStr !== todayStr) {
        // Only auto-advance if the view was showing "today" — don't yank a staff
        // member off a date they deliberately navigated to.
        setSelectedDate(prev => (prev.toDateString() === previousTodayStr ? today : prev));
      }
      lastKnownTodayStrRef.current = todayStr;
    };

    tick(); // Initial check
    const interval = setInterval(tick, 30000); // Recheck every 30 seconds

    const handleVisibleOrFocused = () => {
      if (document.visibilityState === 'hidden') return;
      tick();
    };
    document.addEventListener('visibilitychange', handleVisibleOrFocused);
    window.addEventListener('focus', handleVisibleOrFocused);

    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibleOrFocused);
      window.removeEventListener('focus', handleVisibleOrFocused);
    };
  }, [facilityTimezone]);

  // Calculate the position of the current time indicator line
  const currentTimeLinePosition = useMemo(() => {
    if (!isToday(selectedDate, facilityTimezone)) return null;

    const { hours, minutes } = getTimeComponents(facilityTimezone);

    const currentMinutes = (hours * 60) + minutes;
    if (currentMinutes < dayStartMinutes || currentMinutes > dayEndMinutes) return null;
    const position = ((currentMinutes - dayStartMinutes) / 30) * effectiveSubSlotHeight;

    return position;
  }, [currentTime, selectedDate, isToday, dayStartMinutes, dayEndMinutes, facilityTimezone, effectiveSubSlotHeight]);

  // Helper function to check if a time slot is in the past
  const isPastTime = useCallback((timeSlot: string) => {
    const today = getFacilityDate(facilityTimezone);
    const selectedDateOnly = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), selectedDate.getDate());
    if (selectedDateOnly < today) return true;
    if (!isToday(selectedDate, facilityTimezone)) return false;

    const [time, period] = timeSlot.split(' ');
    let [hours, minutes] = time.split(':').map(Number);
    if (period === 'PM' && hours !== 12) hours += 12;
    if (period === 'AM' && hours === 12) hours = 0;

    const { hours: nowHour, minutes: nowMinute } = getTimeComponents(facilityTimezone);
    const slotStartMinutes = hours * 60 + (minutes || 0);
    const slotEndMinutes = slotStartMinutes + 15;
    const currentMinutes = nowHour * 60 + nowMinute;

    return currentMinutes >= slotEndMinutes;
  }, [selectedDate, currentTime, isToday, facilityTimezone]);

  /** True when this court column is outside its effective open window for the selected day (stricter than facility grid). */
  const isCourtSlotOutsideOperatingHours = useCallback(
    (courtId: string | undefined, timeSlot: string): boolean => {
      if (!courtId) return false;
      const bounds = courtDayOperatingByCourtId[courtId];
      if (!bounds) return false;
      if (!bounds.isOpen) return true;
      const slotMin = calendarSlotToMinutes(timeSlot);
      return slotMin < bounds.openMin || slotMin >= bounds.closeMin;
    },
    [courtDayOperatingByCourtId]
  );

  // Filter courts based on selected court type (re-sort so column order is always correct)
  const allCourts = React.useMemo(
    () => sortCourtsForDisplay([...(currentFacility?.courts || [])]),
    [currentFacility?.courts]
  );
  const {
    courtTypes,
    selectedCourtType,
    setSelectedCourtType,
    hasMultipleCourtTypes,
    filteredCourts,
  } = useCourtTypeFilter(allCourts);

  // Apply court display limit based on user preference or device defaults
  const courts = React.useMemo(() => {
    // If user has explicitly set a court count, use that
    if (displayedCourtsCount !== null && displayedCourtsCount > 0) {
      return filteredCourts.slice(0, displayedCourtsCount);
    }
    // Show all courts — the calendar container scrolls horizontally
    return filteredCourts;
  }, [filteredCourts, displayedCourtsCount, isMobile]);

  // Auto-zoom to fill available width when court count changes
  useEffect(() => {
    if (userSetZoom || !calendarScrollRef.current || courts.length === 0) return;
    const containerWidth = calendarScrollRef.current.clientWidth;
    const availableForCourts = containerWidth - effectiveTimeColWidth - 2; // subtract time col + border
    const idealCourtWidth = availableForCourts / courts.length;
    const idealZoom = Math.round((idealCourtWidth / COURT_COL_WIDTH) * 100);
    // Clamp between 50% and 200%
    const clamped = Math.max(50, Math.min(200, idealZoom));
    setZoomLevel(clamped);
  }, [courts.length, effectiveTimeColWidth, userSetZoom]);

  useEffect(() => {
    const updateHeaderHeight = () => {
      const measured = headerRowRef.current?.getBoundingClientRect().height;
      if (measured && Number.isFinite(measured) && measured > 0) {
        setMeasuredHeaderHeight(measured);
      } else {
        setMeasuredHeaderHeight(effectiveHeaderHeight);
      }
    };
    updateHeaderHeight();
    window.addEventListener('resize', updateHeaderHeight);
    return () => window.removeEventListener('resize', updateHeaderHeight);
  }, [courts.length, effectiveHeaderHeight, effectiveCourtWidth, zoomLevel, isMobile]);

  // Fetch peak-hours configs for visible courts
  useEffect(() => {
    const fetchPrimeTimeConfigs = async () => {
      if (!courts || courts.length === 0) return;
      const configs: Record<string, any[]> = {};
      for (const court of courts) {
        if (!court.id || primeTimeConfigs[court.id]) continue;
        try {
          const response = await courtConfigApi.getSchedule(court.id);
          if (response.success && response.data) {
            const schedule = response.data.schedule || response.data;
            configs[court.id] = Array.isArray(schedule) ? schedule : [];
          }
        } catch {
          // Court config may not exist yet
        }
      }
      if (Object.keys(configs).length > 0) {
        setPrimeTimeConfigs(prev => ({ ...prev, ...configs }));
      }
    };
    fetchPrimeTimeConfigs();
  }, [courts]);

  // Helper: check if a time slot is during peak hours for a court
  const isPrimeTimeSlot = useCallback((courtId: string, time: string): boolean => {
    const schedule = primeTimeConfigs[courtId];
    if (!schedule || schedule.length === 0) return false;

    const dayOfWeek = selectedDate.getDay();
    const dayConfig = schedule.find((c: any) => c.dayOfWeek === dayOfWeek || c.day_of_week === dayOfWeek);
    if (!dayConfig) return false;

    const ptStart = dayConfig.primeTimeStart || dayConfig.prime_time_start;
    const ptEnd = dayConfig.primeTimeEnd || dayConfig.prime_time_end;
    if (!ptStart || !ptEnd) return false;

    // Parse the 12-hour time slot to 24-hour HH:MM
    const [timePart, period] = time.split(' ');
    let [hours, minutes] = timePart.split(':').map(Number);
    if (period === 'PM' && hours !== 12) hours += 12;
    if (period === 'AM' && hours === 12) hours = 0;
    const slot24 = `${hours.toString().padStart(2, '0')}:${(minutes || 0).toString().padStart(2, '0')}`;

    // Compare as strings (HH:MM format)
    const startNorm = ptStart.substring(0, 5);
    const endNorm = ptEnd.substring(0, 5);
    return slot24 >= startNorm && slot24 < endNorm;
  }, [primeTimeConfigs, selectedDate]);

  // Generate time slots for the day (30-minute intervals)
  const allTimeSlots = React.useMemo(() => {
    const slots: string[] = [];
    for (let minuteOfDay = dayStartMinutes; minuteOfDay <= dayEndMinutes; minuteOfDay += 30) {
      const hour = Math.floor(minuteOfDay / 60);
      const minute = minuteOfDay % 60;
      const period = hour >= 12 ? 'PM' : 'AM';
      const displayHour = hour > 12 ? hour - 12 : hour === 0 ? 12 : hour;
      const displayMinute = minute.toString().padStart(2, '0');
      slots.push(`${displayHour}:${displayMinute} ${period}`);
    }
    return slots;
  }, [dayStartMinutes, dayEndMinutes]);

  // Always show all time slots — past slots are greyed out, not hidden
  const timeSlots = React.useMemo(() => {
    return allTimeSlots;
  }, [allTimeSlots]);

  // 30-min visible rows for the table grid
  const visibleTimeSlots = React.useMemo(() => {
    const slots: string[] = [];
    for (let minuteOfDay = dayStartMinutes; minuteOfDay <= dayEndMinutes; minuteOfDay += 30) {
      const hour = Math.floor(minuteOfDay / 60);
      const minute = minuteOfDay % 60;
      const period = hour >= 12 ? 'PM' : 'AM';
      const displayHour = hour > 12 ? hour - 12 : hour === 0 ? 12 : hour;
      const displayMinute = minute.toString().padStart(2, '0');
      slots.push(`${displayHour}:${displayMinute} ${period}`);
    }
    return slots;
  }, [dayStartMinutes, dayEndMinutes]);

  // Use fetched bookings from API
  const bookings = bookingsData;
  const hasPeakHoursLegend = useMemo(
    () => Object.values(primeTimeConfigs).some((schedule: any) =>
      (schedule as any[]).some((c: any) => (c.primeTimeStart || c.prime_time_start))
    ),
    [primeTimeConfigs]
  );
  const selectedCourtTypeLabel = selectedCourtType ? courtTypeLabel(selectedCourtType) : 'All courts';
  const displayedCourtsLabel = displayedCourtsCount !== null
    ? `${Math.min(displayedCourtsCount, filteredCourts.length)} shown`
    : `${filteredCourts.length} courts`;

  // Compute booking overlay blocks for the overlay layer
  const bookingOverlays = useMemo(() => {
    const overlays: Array<{
      courtIndex: number;
      courtId: string;
      startSlotIndex: number;
      slotCount: number;
      booking: any;
    }> = [];

    courts.forEach((court, courtIndex) => {
      const courtBookings = bookings[court.id];
      if (!courtBookings) return;

      const addOverlay = (time: string, booking: any) => {
        if (booking?.isFirstSlot) {
          let startIdx = allTimeSlots.indexOf(time);
          if (startIdx === -1) {
            // Booking starts at a non-30-min boundary (e.g. :15/:45) — compute from exact startTime
            const startMins = parseApiTimeToMinutes(booking.startTime);
            if (startMins === null) return;
            // A blackout that began before the visible day (e.g. an all-day closure) is
            // clamped to the top of the grid; a booking there is outside the grid entirely.
            if (startMins < dayStartMinutes && !booking.isBlackout) return;
            startIdx = Math.max(0, Math.floor((startMins - dayStartMinutes) / 30));
          }
          const slotCountFromData = Number(booking.slotCount);
          // slotCount stored in 15-min units; convert to 30-min units for overlay sizing
          const slotCount = Number.isFinite(slotCountFromData) && slotCountFromData > 0
            ? Math.ceil(slotCountFromData / 2)
            : Math.ceil(parseInt(booking.duration) / 30);
          if (!Number.isFinite(slotCount) || slotCount <= 0) return;
          overlays.push({
            courtIndex,
            courtId: court.id,
            startSlotIndex: startIdx,
            slotCount,
            booking,
          });
        }
      };

      Object.entries(courtBookings).forEach(([time, booking]: [string, any]) => {
        addOverlay(time, booking);
        // A blackout slot can carry the reservation it covers; that gets its own block.
        addOverlay(time, booking?.coveredReservation);
      });
    });

    return overlays;
  }, [courts, bookings, allTimeSlots]);

  useEffect(() => {
    const map: Record<string, any> = {};
    for (const overlay of bookingOverlays) {
      const details = overlay.booking?.fullDetails;
      if (details?.id) map[details.id] = details;
    }
    reservationDetailsByIdRef.current = map;
  }, [bookingOverlays]);

  const navigateDate = (direction: 'prev' | 'next') => {
    const newDate = new Date(selectedDate);
    newDate.setDate(selectedDate.getDate() + (direction === 'next' ? 1 : -1));
    setSelectedDate(newDate);
  };

  const formatDate = (date: Date) => {
    return date.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  };

  const handleCalendarDateSelect = (date: Date | undefined) => {
    if (date) {
      setSelectedDate(date);
      setDatePickerOpen(false);
    }
  };

  const renderDatePickerPopover = (buttonClassName: string) => (
    <Popover open={datePickerOpen} onOpenChange={setDatePickerOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" className={buttonClassName}>
          {formatDate(selectedDate)}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0" align="center">
        <CalendarPicker
          mode="single"
          selected={selectedDate}
          onSelect={handleCalendarDateSelect}
          initialFocus
        />
      </PopoverContent>
    </Popover>
  );

  const handleBookingClick = (booking: any) => {
    if (booking?.type === 'reservation' && booking.fullDetails) {
      const details = booking.fullDetails;
      if (isBulletinActivityBooking(details) && details.bulletinPostId) {
        setBulletinActivityModal({
          isOpen: true,
          postId: String(details.bulletinPostId),
        });
        return;
      }
      setReservationDetailsModal({
        isOpen: true,
        reservation: details,
      });
    }
  };

  /**
   * Slots (in `allTimeSlots` label form) a dragged reservation would occupy starting at
   * `startTime` on `courtId`, and whether every one of them is actually droppable — free
   * (or occupied only by the reservation's own current booking), within operating hours,
   * and not a walk-up-only court.
   */
  const getReservationDropTarget = useCallback((
    courtId: string,
    startTime: string,
    durationMinutes: number,
    excludeBookingId?: string
  ): { slots: string[]; valid: boolean } => {
    const courtObj = courts.find((c) => c.id === courtId);
    if (!courtObj || courtObj.isWalkUp) return { slots: [], valid: false };

    const startIdx = allTimeSlots.indexOf(startTime);
    if (startIdx < 0) return { slots: [], valid: false };

    const slotCount = Math.max(1, Math.ceil(durationMinutes / 30));
    const slots: string[] = [];
    for (let i = 0; i < slotCount; i++) {
      const slot = allTimeSlots[startIdx + i];
      if (!slot) return { slots, valid: false };
      slots.push(slot);
    }

    const valid = slots.every((slot) => {
      if (isCourtSlotOutsideOperatingHours(courtId, slot)) return false;
      const occupant = bookings[courtId as keyof typeof bookings]?.[slot];
      if (!occupant) return true;
      return !!excludeBookingId && occupant.bookingId === excludeBookingId;
    });

    return { slots, valid };
  }, [courts, allTimeSlots, isCourtSlotOutsideOperatingHours, bookings]);

  /** Reassigns an existing reservation to a new court/time, keeping name/duration — mirrors
   * ReservationManagementModal's create-then-cancel (or update-in-place for unsettled) reschedule. */
  const moveSingleReservation = useCallback(async (
    booking: any,
    targetCourtId: string,
    targetStartTime: string
  ) => {
    const durationMinutes = Number(booking.durationMinutes) || 0;
    const startMin = calendarSlotToMinutes(targetStartTime);
    const endTime = minutesToApiTime(startMin + durationMinutes);
    const targetCourt = courts.find((c) => c.id === targetCourtId);

    try {
      const detail = await bookingApi.getById(booking.id);
      const fresh = (detail as any)?.booking || (detail as any)?.data?.booking;
      const settlementStatus = fresh?.settlementStatus || booking.settlementStatus || 'not_applicable';

      if (settlementStatus === 'unsettled') {
        const response = await bookingApi.updateUnsettled(booking.id, {
          courtId: targetCourtId,
          bookingDate: booking.bookingDate,
          startTime: minutesToApiTime(startMin),
          endTime,
          durationMinutes,
          notes: booking.notes,
          bookingType: booking.bookingType || undefined,
        });
        if (!response.success) {
          toast.error(response.error || 'Failed to move reservation');
          return;
        }
      } else {
        // excludeBookingId prevents the old slot from conflicting with the new one, but the
        // server only honors it when userId matches the old booking's owner — so this must
        // stay the reservation's actual owner, not the admin doing the dragging.
        const response = await bookingApi.create({
          courtId: targetCourtId,
          userId: booking.userId,
          facilityId: booking.facilityId,
          bookingDate: booking.bookingDate,
          startTime: minutesToApiTime(startMin),
          endTime,
          durationMinutes,
          notes: booking.notes,
          addBallMachine: booking.addBallMachine || undefined,
          bookingType: booking.bookingType || undefined,
          walkInName: booking.walkInName || undefined,
          excludeBookingId: booking.id,
          // Dragging one date of a series must not knock it out of the series.
          seriesId: booking.seriesId || undefined,
        });

        if (!response.success) {
          toast.error(response.error || 'Failed to move reservation');
          return;
        }
        if (response.requiresPayment) {
          toast.error('This change requires payment. Use the reservation details modal instead.');
          return;
        }
        await bookingApi.cancel(booking.id, user?.id || '');
      }

      toast.success(`Reservation moved to ${targetCourt?.name || 'the new court'} at ${targetStartTime}`);
      await fetchBookings();
    } catch (error) {
      console.error('Error moving reservation:', error);
      toast.error('Failed to move reservation. Please try again.');
    }
  }, [courts, user, fetchBookings]);

  /**
   * A dragged reservation that repeats asks how far the move should reach before
   * anything is written — dragging one Monday should not silently move every
   * Monday, nor silently leave the rest of the series behind.
   */
  const handleReservationDragDrop = useCallback(async (
    booking: any,
    targetCourtId: string,
    targetStartTime: string
  ) => {
    if (booking?.seriesId) {
      const res = await bookingApi.getSeries(booking.seriesId);
      if (res.success && res.series) {
        setSeriesDragPrompt({
          booking,
          targetCourtId,
          targetStartTime,
          series: res.series,
          isGroup: isSingleDateRule(res.series.rule),
        });
        return;
      }
      // The group could not be read; moving just this booking is still correct.
    }
    await moveSingleReservation(booking, targetCourtId, targetStartTime);
  }, [moveSingleReservation]);

  /** Apply a dragged move to a whole series (or its tail) via the series rule. */
  const applySeriesDragMove = useCallback(async (
    scope: 'following' | 'all'
  ) => {
    const prompt = seriesDragPrompt;
    if (!prompt) return;
    const { booking, targetCourtId, targetStartTime, series, isGroup } = prompt;
    setSeriesDragPrompt(null);
    try {
      const { rule } = series;
      const durationMinutes = Number(booking.durationMinutes) || rule.durationMinutes;
      const startMin = calendarSlotToMinutes(targetStartTime);
      // Swap only the court that was dragged, so a multi-court series keeps the rest.
      const courtIds = rule.courtIds.includes(targetCourtId)
        ? rule.courtIds
        : rule.courtIds.map((id) => (id === booking.courtId ? targetCourtId : id));

      const update = await bookingApi.updateSeries(booking.seriesId, {
        scope,
        fromDate: scope === 'following' ? booking.bookingDate : undefined,
        rule: {
          ...rule,
          courtIds,
          startTime: minutesToApiTime(startMin),
          endTime: minutesToApiTime(startMin + durationMinutes),
          durationMinutes,
        },
      });

      if (!update.success) {
        toast.error(
          update.conflicts?.length
            ? `Some ${isGroup ? 'courts' : 'dates'} are already booked at that time. Nothing was moved — open the reservation to review them.`
            : update.error || 'Failed to move the reservation'
        );
        return;
      }
      toast.success(
        isGroup
          ? 'Every court in this booking was moved.'
          : scope === 'all'
          ? 'Every date in the series was moved.'
          : 'This and all later dates were moved.'
      );
      await fetchBookings();
    } catch (error) {
      console.error('Error moving grouped reservation:', error);
      toast.error('Failed to move the reservation.');
    }
  }, [seriesDragPrompt, fetchBookings]);

  const handleEmptySlotClick = (courtId: string, time: string, dragCells?: Set<string>) => {
    if (strikeLockout?.isLockedOut) {
      toast.error('Your account is locked due to strikes. You cannot book courts until the lockout ends.');
      return;
    }
    const lockedByCutoff = dragCells && dragCells.size > 0
      ? Array.from(dragCells).some((cellId) => isCutoffLocked(cellId.split('|')[1] ?? ''))
      : isCutoffLocked(time);
    if (lockedByCutoff && bookingWindowCutoffMessage) {
      toast.error(bookingWindowCutoffMessage);
      return;
    }

    const courtObj = courts.find(c => c.id === courtId);
    if (!courtObj) {
      console.error('Court not found:', courtId);
      return;
    }
    if (courtObj.id && isCourtSlotOutsideOperatingHours(courtObj.id, time)) {
      return;
    }
    if (courtObj.isWalkUp) {
      toast.info('This is a walk-up only court and cannot be booked online.');
      return;
    }

    // Format date as YYYY-MM-DD to avoid timezone issues
    const year = selectedDate.getFullYear();
    const month = String(selectedDate.getMonth() + 1).padStart(2, '0');
    const day = String(selectedDate.getDate()).padStart(2, '0');
    const dateStr = `${year}-${month}-${day}`;

    // If we have selected cells from dragging, open booking wizard with them
    if (dragCells && dragCells.size > 0) {
      const hasOutside = Array.from(dragCells).some((cellId) => {
        const [cId, tSlot] = cellId.split('|');
        return !!(cId && isCourtSlotOutsideOperatingHours(cId, tSlot));
      });
      if (hasOutside) {
        toast.info("That selection includes times outside that court's operating hours.");
        return;
      }

      const selectedSlots = Array.from(dragCells).map(cellId => {
        const [slotCourtId, timeSlot] = cellId.split('|');
        const slotCourtObj = courts.find(c => c.id === slotCourtId);
        return {
          court: slotCourtObj?.name || '',
          courtId: slotCourtId,
          time: timeSlot
        };
      });

      setBookingWizard({
        isOpen: true,
        court: courtObj.name,
        courtId: courtObj.id,
        time: time,
        date: dateStr,
        facility: currentFacility?.name || '',
        facilityId: currentFacility?.id || '',
        selectedSlots: selectedSlots
      });
    } else {
      // Single slot booking
      setBookingWizard({
        isOpen: true,
        court: courtObj.name,
        courtId: courtObj.id,
        time,
        date: dateStr,
        facility: currentFacility?.name || '',
        facilityId: currentFacility?.id || '',
        selectedSlots: undefined
      });
    }
  };
  handleEmptySlotClickRef.current = handleEmptySlotClick;

  // Drag handlers — pointer events + window pointermove so touch drags across cells
  // (touch never receives mouseenter while moving; elementFromPoint fixes that).
  const extendDragSelection = useCallback((courtId: string, time: string) => {
    setDragState(prev => {
      const base = prev.isDragging && prev.startCell ? prev : dragStateRef.current;
      if (!base.isDragging || !base.startCell) return prev;

      const startCourtIndex = courts.findIndex(c => c.id === base.startCell!.court);
      const currentCourtIndex = courts.findIndex(c => c.id === courtId);
      const startTimeIndex = timeSlots.indexOf(base.startCell!.time);
      const currentTimeIndex = timeSlots.indexOf(time);

      if (startCourtIndex < 0 || currentCourtIndex < 0 || startTimeIndex < 0 || currentTimeIndex < 0) {
        return prev;
      }

      const beginCourtIdx = Math.min(startCourtIndex, currentCourtIndex);
      const endCourtIdx = Math.max(startCourtIndex, currentCourtIndex);
      const beginTimeIdx = Math.min(startTimeIndex, currentTimeIndex);
      const endTimeIdx = Math.max(startTimeIndex, currentTimeIndex);

      const newSelectedCells = new Set<string>();
      for (let ci = beginCourtIdx; ci <= endCourtIdx; ci++) {
        const c = courts[ci];
        for (let ti = beginTimeIdx; ti <= endTimeIdx; ti++) {
          const slot = timeSlots[ti];
          const slotBooking = bookings[c.id as keyof typeof bookings]?.[slot];
          const outside = c.id ? isCourtSlotOutsideOperatingHours(c.id, slot) : false;
          if (!slotBooking && !outside) {
            newSelectedCells.add(`${c.id}|${slot}`);
          }
        }
      }

      const next = {
        ...base,
        endCell: { court: courtId, time },
        selectedCells: newSelectedCells
      };
      dragStateRef.current = next;
      return next;
    });
  }, [courts, timeSlots, bookings, isCourtSlotOutsideOperatingHours]);

  const setMobileVerticalSelection = useCallback(
    (courtId: string, startIndex: number, endIndex: number) => {
      const beginIdx = Math.min(startIndex, endIndex);
      const endIdx = Math.max(startIndex, endIndex);
      const startTime = allTimeSlots[beginIdx];
      const endTime = allTimeSlots[endIdx];
      if (!startTime || !endTime) return;

      const newSelectedCells = new Set<string>();
      for (let ti = beginIdx; ti <= endIdx; ti++) {
        const slot = allTimeSlots[ti];
        if (!slot) continue;
        const slotBooking = bookings[courtId as keyof typeof bookings]?.[slot];
        const outside = isCourtSlotOutsideOperatingHours(courtId, slot);
        if (!slotBooking && !outside) {
          newSelectedCells.add(`${courtId}|${slot}`);
        }
      }

      const next = {
        isDragging: true,
        startCell: { court: courtId, time: startTime },
        endCell: { court: courtId, time: endTime },
        selectedCells: newSelectedCells,
      };
      dragStateRef.current = next;
      setDragState(next);
    },
    [allTimeSlots, bookings, isCourtSlotOutsideOperatingHours]
  );

  const clearMobileDragArmTimer = useCallback(() => {
    if (mobileDragArmTimerRef.current) {
      clearTimeout(mobileDragArmTimerRef.current);
      mobileDragArmTimerRef.current = null;
    }
  }, []);

  /** Phone tap that stopped a moving grid, or that the grid scrolled under: not a booking tap. */
  const isScrollTouch = () => {
    if (!isMobile) return false;
    const touch = lastGridTouchRef.current;
    return touch.stoppedScroll || lastGridScrollAtRef.current > touch.startedAt;
  };

  const releaseMobileTouchLocks = useCallback(() => {
    setCalendarTouchLocked(false);
  }, []);

  const clearMobileDragState = useCallback(() => {
    // Already clear: skip the setState so a plain swipe doesn't re-render the grid mid-scroll.
    const current = dragStateRef.current;
    if (!current.isDragging && current.selectedCells.size === 0) return;
    const cleared = {
      isDragging: false,
      startCell: null as { court: string; time: string } | null,
      endCell: null as { court: string; time: string } | null,
      selectedCells: new Set<string>(),
    };
    dragStateRef.current = cleared;
    setDragState(cleared);
  }, []);

  const finalizeMobileTouch = useCallback(() => {
    mobileTouchCleanupRef.current?.();
    mobileTouchCleanupRef.current = null;
    clearMobileDragArmTimer();

    const gesture = mobileTouchGestureRef.current;
    mobileTouchGestureRef.current = null;
    releaseMobileTouchLocks();
    suppressPointerDownForTouchRef.current = false;

    if (!gesture || gesture.horizontalSwipe) {
      clearMobileDragState();
      return;
    }

    const currentDrag = dragStateRef.current;
    if (gesture.armed) {
      const cells = new Set<string>(currentDrag.selectedCells);
      if (cells.size > 0) {
        const firstSelected = Array.from(cells)[0] as string;
        const [court, time] = firstSelected.split('|');
        handleEmptySlotClickRef.current(court, time, cells);
        dragJustFinishedRef.current = true;
        setTimeout(() => {
          dragJustFinishedRef.current = false;
        }, 400);
      } else {
        handleEmptySlotClickRef.current(gesture.court, gesture.startTime);
        dragJustFinishedRef.current = true;
        setTimeout(() => {
          dragJustFinishedRef.current = false;
        }, 400);
      }
    }

    clearMobileDragState();
  }, [clearMobileDragArmTimer, clearMobileDragState, releaseMobileTouchLocks]);

  const handlePointerDragEnd = () => {
    pointerDragCleanupRef.current?.();
    pointerDragCleanupRef.current = null;

    const currentDrag = dragStateRef.current;
    if (currentDrag.isDragging && currentDrag.selectedCells.size > 0) {
      const cells = new Set<string>(currentDrag.selectedCells);
      const firstSelected = Array.from(cells)[0] as string;
      const [court, time] = firstSelected.split('|');
      handleEmptySlotClick(court, time, cells);
      dragJustFinishedRef.current = true;
      setTimeout(() => { dragJustFinishedRef.current = false; }, 400);
    }

    const cleared = {
      isDragging: false,
      startCell: null as { court: string; time: string } | null,
      endCell: null as { court: string; time: string } | null,
      selectedCells: new Set<string>()
    };
    dragStateRef.current = cleared;
    setDragState(cleared);
  };

  handlePointerDragEndRef.current = handlePointerDragEnd;

  /** Map viewport coordinates to court/time (reliable on iOS; elementFromPoint often fails during touch). */
  const resolveSlotFromPoint = useCallback(
    (clientX: number, clientY: number): { court: string; time: string } | null => {
      const grid = calendarGridRef.current;
      if (!grid || courts.length === 0 || allTimeSlots.length === 0) return null;

      const rect = grid.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      // On mobile the header row lives outside the grid table, so rows start at y=0.
      const headerH = isMobile ? 0 : headerRowRef.current?.offsetHeight ?? measuredHeaderHeight;

      if (y < headerH) return null;

      const courtAreaX = isMobile ? x : x - effectiveTimeColWidth;
      if (courtAreaX < 0) return null;

      const courtIndex = Math.floor(courtAreaX / effectiveCourtWidth);
      if (courtIndex < 0 || courtIndex >= courts.length) return null;

      const slotIndex = Math.floor((y - headerH) / effectiveSubSlotHeight);
      if (slotIndex < 0 || slotIndex >= allTimeSlots.length) return null;

      return { court: courts[courtIndex].id, time: allTimeSlots[slotIndex] };
    },
    [
      allTimeSlots,
      courts,
      effectiveCourtWidth,
      effectiveSubSlotHeight,
      effectiveTimeColWidth,
      measuredHeaderHeight,
      isMobile,
    ]
  );

  type SlotDragTransport = 'pointer' | 'touch-native';

  const startSlotDragTracking = useCallback(
    (
      courtId: string,
      time: string,
      startClientX: number,
      startClientY: number,
      transport: SlotDragTransport,
      opts: {
        pointerId?: number;
        pointerType?: string;
        captureTarget: HTMLElement | null;
        activeTouchId?: number;
      }
    ) => {
      const { pointerId = 0, pointerType = 'mouse', captureTarget, activeTouchId } = opts;

      pointerDragCleanupRef.current?.();
      pointerDragCleanupRef.current = null;
      const armDrag = (c: string, t: string) => {
        const next = {
          isDragging: true,
          startCell: { court: c, time: t },
          endCell: { court: c, time: t },
          selectedCells: new Set([`${c}|${t}`]),
        };
        dragStateRef.current = next;
        setDragState(next);
      };

      const resolvedStart = resolveSlotFromPoint(startClientX, startClientY);
      armDrag(resolvedStart?.court ?? courtId, resolvedStart?.time ?? time);

      if (pointerType === 'mouse' && captureTarget?.setPointerCapture) {
        try {
          captureTarget.setPointerCapture(pointerId);
        } catch {
          // ignore
        }
      }

      const updateFromPoint = (clientX: number, clientY: number) => {
        const resolved = resolveSlotFromPoint(clientX, clientY);
        if (resolved) extendDragSelection(resolved.court, resolved.time);
      };

      if (transport === 'touch-native') {
        const touchId = activeTouchId as number;

        const onTouchMove = (ev: TouchEvent) => {
          const touch = Array.from(ev.touches).find((finger) => finger.identifier === touchId);
          if (!touch) return;
          ev.preventDefault();
          updateFromPoint(touch.clientX, touch.clientY);
        };

        const onTouchEnd = (ev: TouchEvent) => {
          const endedHere = Array.from(ev.changedTouches).some(
            (finger) => finger.identifier === touchId
          );
          if (!endedHere) return;
          window.removeEventListener('touchmove', onTouchMove, true);
          window.removeEventListener('touchend', onTouchEnd, true);
          window.removeEventListener('touchcancel', onTouchEnd, true);
          pointerDragCleanupRef.current = null;

          const coords = getEventCoords(ev);
          if (coords) updateFromPoint(coords.clientX, coords.clientY);

          // touchstart preventDefault blocks the synthetic click — finish booking here (tap or drag).
          ev.preventDefault();
          handlePointerDragEndRef.current();
          suppressPointerDownForTouchRef.current = false;
        };

        window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
        window.addEventListener('touchend', onTouchEnd, true);
        window.addEventListener('touchcancel', onTouchEnd, true);
        pointerDragCleanupRef.current = () => {
          window.removeEventListener('touchmove', onTouchMove, true);
          window.removeEventListener('touchend', onTouchEnd, true);
          window.removeEventListener('touchcancel', onTouchEnd, true);
        };
        return;
      }

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (pointerType === 'touch') ev.preventDefault();
        const coords = getEventCoords(ev);
        if (!coords) return;
        updateFromPoint(coords.clientX, coords.clientY);
      };

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        pointerDragCleanupRef.current = null;
        const coords = getEventCoords(ev);
        if (coords) updateFromPoint(coords.clientX, coords.clientY);
        handlePointerDragEndRef.current();
      };

      window.addEventListener('pointermove', onMove, { capture: true, passive: false });
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onUp, true);
      pointerDragCleanupRef.current = () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
      };
    },
    [extendDragSelection, resolveSlotFromPoint]
  );

  const handlePointerDown = (courtId: string, time: string, event: React.PointerEvent) => {
    if (strikeLockout?.isLockedOut) {
      return;
    }

    if (isMobile && event.pointerType === 'touch') {
      return;
    }

    if (event.pointerType === 'touch' && suppressPointerDownForTouchRef.current) {
      suppressPointerDownForTouchRef.current = false;
      return;
    }

    const booking = bookings[courtId as keyof typeof bookings]?.[time];
    if (booking) return;

    if (isCourtSlotOutsideOperatingHours(courtId, time)) return;

    if (event.pointerType === 'mouse' || event.pointerType === 'touch') {
      event.preventDefault();
    }

    const captureTarget = event.currentTarget as HTMLElement | null;
    startSlotDragTracking(courtId, time, event.clientX, event.clientY, 'pointer', {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      captureTarget,
    });
  };

  /** Mouse (and desktop-width touch) drag-to-reassign, started from pointerdown on a reservation block. */
  const handleReservationPointerDown = (booking: any, event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragReassignEnabled || strikeLockout?.isLockedOut) return;
    if (isMobile && event.pointerType === 'touch') return; // handled by the native touchstart listener instead

    const details = booking.fullDetails;
    if (!details) return;

    const captureTarget = event.currentTarget;
    const blockRect = captureTarget.getBoundingClientRect();
    const grabOffsetY = event.clientY - blockRect.top;
    const originCourtId = details.courtId as string;
    const originStartMinutes = parseApiTimeToMinutes(details.startTime);
    const durationMinutes = Number(details.durationMinutes) || 0;

    const pointerId = event.pointerId;
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    let dragStarted = false;

    reservationDragCleanupRef.current?.();
    reservationDragCleanupRef.current = null;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (!dragStarted) {
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (Math.abs(dx) < MOBILE_MOVEMENT_THRESHOLD_PX && Math.abs(dy) < MOBILE_MOVEMENT_THRESHOLD_PX) return;
        dragStarted = true;
        setCalendarTouchLocked(true);
      }
      ev.preventDefault();

      const resolved = resolveSlotFromPoint(ev.clientX, ev.clientY - grabOffsetY);
      const candidate = resolved
        ? getReservationDropTarget(resolved.court, resolved.time, durationMinutes, details.id)
        : null;
      const next: ReservationDragState = {
        isDragging: true,
        booking: details,
        originCourtId,
        originStartTime: null,
        durationMinutes,
        grabOffsetY,
        candidateCourtId: resolved?.court ?? null,
        candidateStartTime: resolved?.time ?? null,
        candidateValid: !!candidate?.valid,
      };
      reservationDragStateRef.current = next;
      setReservationDragState(next);
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      reservationDragCleanupRef.current = null;
      setCalendarTouchLocked(false);

      if (dragStarted) {
        reservationDragJustFinishedRef.current = true;
        setTimeout(() => {
          reservationDragJustFinishedRef.current = false;
        }, 300);

        const finalState = reservationDragStateRef.current;
        const changed =
          !!finalState.candidateCourtId &&
          !!finalState.candidateStartTime &&
          (finalState.candidateCourtId !== originCourtId ||
            calendarSlotToMinutes(finalState.candidateStartTime) !== originStartMinutes);
        if (finalState.candidateValid && changed) {
          void handleReservationDragDrop(details, finalState.candidateCourtId as string, finalState.candidateStartTime as string);
        }
      }

      reservationDragStateRef.current = emptyReservationDragState;
      setReservationDragState(emptyReservationDragState);
    };

    try {
      captureTarget.setPointerCapture?.(pointerId);
    } catch {
      // ignore
    }

    window.addEventListener('pointermove', onMove, { capture: true, passive: false });
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    reservationDragCleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
    };
  };

  useEffect(() => {
    const root = calendarScrollRef.current;
    if (!root || courts.length === 0) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const touchStartedAt = Date.now();
      const stoppedScroll = touchStartedAt - lastGridScrollAtRef.current < MOBILE_SCROLL_SETTLE_MS;
      lastGridTouchRef.current = { startedAt: touchStartedAt, stoppedScroll };
      const slot = (e.target as HTMLElement | null)?.closest?.('[data-slot-court][data-slot-time]');
      if (!slot || !root.contains(slot)) return;

      const courtId = slot.getAttribute('data-slot-court');
      const time = slot.getAttribute('data-slot-time');
      if (!courtId || !time) return;

      const booking = bookings[courtId as keyof typeof bookings]?.[time];
      if (booking) return;

      const courtObj = courts.find((c) => c.id === courtId);
      if (courtObj?.isWalkUp) return;
      if (isCourtSlotOutsideOperatingHours(courtId, time)) return;
      if (isPastTime(time) || isCutoffLockedRef.current(time)) return;
      const slotBooking = bookings[courtId as keyof typeof bookings]?.[time];
      const blocked = slotBooking?.type === 'blocked';
      if (blocked) return;

      const touch = e.touches[0];
      if (!touch) return;

      suppressPointerDownForTouchRef.current = true;

      if (!isMobile) {
        e.preventDefault();
        startSlotDragTracking(courtId, time, touch.clientX, touch.clientY, 'touch-native', {
          captureTarget: slot as HTMLElement,
          activeTouchId: touch.identifier,
        });
        return;
      }

      // Mobile web: match native app — long-press to arm, vertical drag on one court, scroll otherwise.
      mobileTouchCleanupRef.current?.();
      mobileTouchCleanupRef.current = null;
      clearMobileDragArmTimer();
      clearMobileDragState();

      const startSlotIndex = allTimeSlots.indexOf(time);
      if (startSlotIndex < 0) return;
      // This touch only stops the scroll; it can't arm drag-to-book.
      if (stoppedScroll) return;

      mobileTouchGestureRef.current = {
        startClientX: touch.clientX,
        startClientY: touch.clientY,
        court: courtId,
        startTime: time,
        startSlotIndex,
        armed: false,
        moved: false,
        horizontalSwipe: false,
      };

      mobileDragArmTimerRef.current = setTimeout(() => {
        const gesture = mobileTouchGestureRef.current;
        if (!gesture || gesture.court !== courtId) return;
        // The grid moved under the finger (a slow swipe or a fling still settling): not a hold.
        if (lastGridScrollAtRef.current > touchStartedAt) return;
        gesture.armed = true;
        setMobileVerticalSelection(courtId, gesture.startSlotIndex, gesture.startSlotIndex);
        attachDragTouchMove();
      }, MOBILE_DRAG_ARM_DELAY_MS);

      const touchId = touch.identifier;
      let dragTouchMoveAttached = false;

      const detachDragTouchMove = () => {
        if (!dragTouchMoveAttached) return;
        dragTouchMoveAttached = false;
        window.removeEventListener('touchmove', onTouchMoveDrag, true);
      };

      /** Passive while waiting to arm — does not block native horizontal/vertical scroll. */
      const onTouchMovePassive = (ev: TouchEvent) => {
        const gesture = mobileTouchGestureRef.current;
        if (!gesture || gesture.armed) return;
        const finger = Array.from(ev.touches).find((t) => t.identifier === touchId);
        if (!finger) return;

        const deltaX = finger.clientX - gesture.startClientX;
        const deltaY = finger.clientY - gesture.startClientY;
        const absX = Math.abs(deltaX);
        const absY = Math.abs(deltaY);

        if (absX > MOBILE_MOVEMENT_THRESHOLD_PX || absY > MOBILE_MOVEMENT_THRESHOLD_PX) {
          clearMobileDragArmTimer();
          if (absX > MOBILE_MOVEMENT_THRESHOLD_PX && absX > absY + 2) {
            gesture.horizontalSwipe = true;
            releaseMobileTouchLocks();
            mobileTouchCleanupRef.current?.();
            mobileTouchCleanupRef.current = null;
            mobileTouchGestureRef.current = null;
          }
        }
      };

      /** After long-press arms — same vertical drag behavior as before. */
      const onTouchMoveDrag = (ev: TouchEvent) => {
        const gesture = mobileTouchGestureRef.current;
        if (!gesture || !gesture.armed) return;
        const finger = Array.from(ev.touches).find((t) => t.identifier === touchId);
        if (!finger) return;

        const deltaX = finger.clientX - gesture.startClientX;
        const deltaY = finger.clientY - gesture.startClientY;
        const absX = Math.abs(deltaX);
        const absY = Math.abs(deltaY);

        // Before the drag commits, any mostly-sideways move is a swipe; once it commits, only a clear one.
        const sidewaysSwipe = gesture.moved
          ? absX > 10 && absX > absY + 2
          : absX > MOBILE_MOVEMENT_THRESHOLD_PX && absX >= absY;
        if (sidewaysSwipe) {
          gesture.horizontalSwipe = true;
          clearMobileDragState();
          releaseMobileTouchLocks();
          detachDragTouchMove();
          return;
        }

        if (absY > MOBILE_MOVEMENT_THRESHOLD_PX) {
          ev.preventDefault();
          if (!gesture.moved) {
            gesture.moved = true;
            setCalendarTouchLocked(true);
          }
          const slotOffset = Math.round(deltaY / effectiveSubSlotHeight);
          const endIndex = Math.max(
            0,
            Math.min(allTimeSlots.length - 1, gesture.startSlotIndex + slotOffset)
          );
          setMobileVerticalSelection(gesture.court, gesture.startSlotIndex, endIndex);
        }
      };

      const attachDragTouchMove = () => {
        if (dragTouchMoveAttached) return;
        dragTouchMoveAttached = true;
        window.removeEventListener('touchmove', onTouchMovePassive, true);
        window.addEventListener('touchmove', onTouchMoveDrag, { capture: true, passive: false });
      };

      const onTouchEnd = (ev: TouchEvent) => {
        const endedHere = Array.from(ev.changedTouches).some((t) => t.identifier === touchId);
        if (!endedHere) return;
        const gesture = mobileTouchGestureRef.current;
        if (gesture?.armed) {
          ev.preventDefault();
        }
        finalizeMobileTouch();
      };

      window.addEventListener('touchmove', onTouchMovePassive, { capture: true, passive: true });
      window.addEventListener('touchend', onTouchEnd, true);
      window.addEventListener('touchcancel', onTouchEnd, true);
      mobileTouchCleanupRef.current = () => {
        window.removeEventListener('touchmove', onTouchMovePassive, true);
        detachDragTouchMove();
        window.removeEventListener('touchend', onTouchEnd, true);
        window.removeEventListener('touchcancel', onTouchEnd, true);
      };
    };

    // Phones never preventDefault on touchstart; a passive listener lets scrolling start without waiting on JS.
    root.addEventListener('touchstart', onTouchStart, { capture: true, passive: isMobile });
    return () => {
      root.removeEventListener('touchstart', onTouchStart, true);
      mobileTouchCleanupRef.current?.();
      mobileTouchCleanupRef.current = null;
      clearMobileDragArmTimer();
    };
  }, [
    allTimeSlots,
    bookings,
    clearMobileDragArmTimer,
    clearMobileDragState,
    courts,
    effectiveSubSlotHeight,
    finalizeMobileTouch,
    isCourtSlotOutsideOperatingHours,
    isMobile,
    isPastTime,
    releaseMobileTouchLocks,
    setMobileVerticalSelection,
    startSlotDragTracking,
  ]);

  // Admin drag-to-reassign on real touch devices (mobile web / tablets): long-press to arm,
  // matching the empty-slot long-press system above, but tracking a single point (the block's
  // grabbed position) rather than a vertical multi-cell range.
  useEffect(() => {
    const root = calendarScrollRef.current;
    if (!root || !dragReassignEnabled) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || strikeLockout?.isLockedOut) return;
      const block = (e.target as HTMLElement | null)?.closest?.('[data-reservation-drag-id]');
      if (!block || !root.contains(block)) return;

      const bookingId = block.getAttribute('data-reservation-drag-id');
      const details = bookingId ? reservationDetailsByIdRef.current[bookingId] : null;
      if (!details) return;

      const touch = e.touches[0];
      if (!touch) return;

      const blockRect = block.getBoundingClientRect();
      const grabOffsetY = touch.clientY - blockRect.top;
      const originCourtId = details.courtId as string;
      const originStartMinutes = parseApiTimeToMinutes(details.startTime);
      const durationMinutes = Number(details.durationMinutes) || 0;
      const touchId = touch.identifier;

      reservationTouchGestureRef.current = {
        touchId,
        startClientX: touch.clientX,
        startClientY: touch.clientY,
        armed: false,
        horizontalSwipe: false,
      };

      reservationDragArmTimerRef.current = setTimeout(() => {
        const gesture = reservationTouchGestureRef.current;
        if (!gesture) return;
        gesture.armed = true;
        setCalendarTouchLocked(true);
        const next: ReservationDragState = {
          isDragging: true,
          booking: details,
          originCourtId,
          originStartTime: null,
          durationMinutes,
          grabOffsetY,
          candidateCourtId: originCourtId,
          candidateStartTime: null,
          candidateValid: false,
        };
        reservationDragStateRef.current = next;
        setReservationDragState(next);
        // Only block native scrolling once the drag is armed.
        window.removeEventListener('touchmove', onTouchMove, true);
        window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
      }, MOBILE_DRAG_ARM_DELAY_MS);

      const onTouchMove = (ev: TouchEvent) => {
        const gesture = reservationTouchGestureRef.current;
        if (!gesture) return;
        const finger = Array.from(ev.touches).find((t) => t.identifier === touchId);
        if (!finger) return;

        const deltaX = finger.clientX - gesture.startClientX;
        const deltaY = finger.clientY - gesture.startClientY;
        const absX = Math.abs(deltaX);
        const absY = Math.abs(deltaY);

        if (!gesture.armed) {
          if (absX > MOBILE_MOVEMENT_THRESHOLD_PX || absY > MOBILE_MOVEMENT_THRESHOLD_PX) {
            if (reservationDragArmTimerRef.current) {
              clearTimeout(reservationDragArmTimerRef.current);
              reservationDragArmTimerRef.current = null;
            }
            if (absX > MOBILE_MOVEMENT_THRESHOLD_PX && absX > absY + 2) {
              gesture.horizontalSwipe = true;
            }
          }
          return;
        }

        ev.preventDefault();
        const resolved = resolveSlotFromPoint(finger.clientX, finger.clientY - grabOffsetY);
        const candidate = resolved
          ? getReservationDropTarget(resolved.court, resolved.time, durationMinutes, details.id)
          : null;
        const next: ReservationDragState = {
          isDragging: true,
          booking: details,
          originCourtId,
          originStartTime: null,
          durationMinutes,
          grabOffsetY,
          candidateCourtId: resolved?.court ?? null,
          candidateStartTime: resolved?.time ?? null,
          candidateValid: !!candidate?.valid,
        };
        reservationDragStateRef.current = next;
        setReservationDragState(next);
      };

      const onTouchEnd = (ev: TouchEvent) => {
        const endedHere = Array.from(ev.changedTouches).some((t) => t.identifier === touchId);
        if (!endedHere) return;

        window.removeEventListener('touchmove', onTouchMove, true);
        window.removeEventListener('touchend', onTouchEnd, true);
        window.removeEventListener('touchcancel', onTouchEnd, true);
        if (reservationDragArmTimerRef.current) {
          clearTimeout(reservationDragArmTimerRef.current);
          reservationDragArmTimerRef.current = null;
        }
        setCalendarTouchLocked(false);

        const gesture = reservationTouchGestureRef.current;
        reservationTouchGestureRef.current = null;

        if (gesture?.armed && !gesture.horizontalSwipe) {
          ev.preventDefault();
          reservationDragJustFinishedRef.current = true;
          setTimeout(() => {
            reservationDragJustFinishedRef.current = false;
          }, 300);

          const finalState = reservationDragStateRef.current;
          const changed =
            !!finalState.candidateCourtId &&
            !!finalState.candidateStartTime &&
            (finalState.candidateCourtId !== originCourtId ||
              calendarSlotToMinutes(finalState.candidateStartTime) !== originStartMinutes);
          if (finalState.candidateValid && changed) {
            void handleReservationDragDrop(
              details,
              finalState.candidateCourtId as string,
              finalState.candidateStartTime as string
            );
          }
        }

        reservationDragStateRef.current = emptyReservationDragState;
        setReservationDragState(emptyReservationDragState);
      };

      window.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
      window.addEventListener('touchend', onTouchEnd, true);
      window.addEventListener('touchcancel', onTouchEnd, true);
    };

    root.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    return () => {
      root.removeEventListener('touchstart', onTouchStart, true);
      if (reservationDragArmTimerRef.current) {
        clearTimeout(reservationDragArmTimerRef.current);
        reservationDragArmTimerRef.current = null;
      }
    };
  }, [dragReassignEnabled, resolveSlotFromPoint, getReservationDropTarget, handleReservationDragDrop, strikeLockout]);

  useEffect(
    () => () => {
      pointerDragCleanupRef.current?.();
      mobileTouchCleanupRef.current?.();
      clearMobileDragArmTimer();
      reservationDragCleanupRef.current?.();
      if (reservationDragArmTimerRef.current) {
        clearTimeout(reservationDragArmTimerRef.current);
      }
    },
    [clearMobileDragArmTimer]
  );

  // Quick reserve handlers
  const handleQuickReserve = async (reservation: {
    facility: string;
    court: string;
    date: string;
    time: string;
    duration: string;
    playerName: string;
  }) => {
    // Refresh the bookings to show the new reservation
    await fetchBookings();
  };

  const closeQuickReserve = () => {
    setShowQuickReserve(false);
  };

  const closeBookingWizard = () => {
    setBookingWizard({
      isOpen: false,
      court: '',
      courtId: '',
      time: '',
      date: '',
      facility: '',
      facilityId: '',
      selectedSlots: undefined
    });

    // Clear drag selection when closing
    setDragState({
      isDragging: false,
      startCell: null,
      endCell: null,
      selectedCells: new Set()
    });
  };

  const closeReservationDetailsModal = () => {
    setReservationDetailsModal({
      isOpen: false,
      reservation: null
    });
  };



  const handleCourtHorizontalScroll = useCallback(() => {
    if (!isMobile) return;
    lastGridScrollAtRef.current = Date.now();
    // The header's echo arrives after the grid has moved on; writing it back would yank the fling.
    if (scrollDriverRef.current !== 'body') return;
    const bodyEl = courtHorizontalScrollRef.current;
    const headerEl = courtHeaderScrollRef.current;
    if (!bodyEl || !headerEl) return;
    if (Math.abs(headerEl.scrollLeft - bodyEl.scrollLeft) < 1) return;
    headerEl.scrollLeft = bodyEl.scrollLeft;
  }, [isMobile]);

  const handleCourtHeaderScroll = useCallback(() => {
    if (!isMobile) return;
    lastGridScrollAtRef.current = Date.now();
    if (scrollDriverRef.current !== 'header') return;
    const bodyEl = courtHorizontalScrollRef.current;
    const headerEl = courtHeaderScrollRef.current;
    if (!bodyEl || !headerEl) return;
    if (Math.abs(bodyEl.scrollLeft - headerEl.scrollLeft) < 1) return;
    bodyEl.scrollLeft = headerEl.scrollLeft;
  }, [isMobile]);

  // Function to scroll to current time
  const scrollToCurrentTime = useCallback((opts?: { reliable?: boolean }) => {
    if (!calendarScrollRef.current || currentTimeLinePosition === null) return;

    const container = calendarScrollRef.current;
    const containerHeight = container.clientHeight;
    const headerHeight = isMobile ? 0 : measuredHeaderHeight;

    // Scroll so the "now" line sits in the upper part of the viewport so more upcoming
    // slots are visible (past grey + red line styling unchanged — only scroll bias).
    const actualPosition = currentTimeLinePosition + headerHeight;
    const nowLineFromTop = Math.max(56, containerHeight * 0.12);
    const scrollPosition = Math.max(0, actualPosition - nowLineFromTop);
    const maxScroll = Math.max(0, container.scrollHeight - containerHeight);
    const clampedPosition = Math.min(scrollPosition, maxScroll);

    const applyScroll = () => {
      if (!calendarScrollRef.current) return;
      const useSmooth = !opts?.reliable && !isMobile;
      calendarScrollRef.current.scrollTo({
        top: clampedPosition,
        behavior: useSmooth ? 'smooth' : 'auto',
      });
      // Direct assignment helps iOS when scrollTo runs before layout is final
      calendarScrollRef.current.scrollTop = clampedPosition;
    };

    if (isMobile || opts?.reliable) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          applyScroll();
          setTimeout(applyScroll, 50);
          setTimeout(applyScroll, 160);
          setTimeout(applyScroll, 320);
        });
      });
    } else {
      applyScroll();
    }
  }, [currentTimeLinePosition, measuredHeaderHeight, isMobile]);

  // Trigger auto-scroll on mount (page navigation)
  useEffect(() => {
    setScrollTrigger(prev => prev + 1);
  }, []);

  // Also trigger auto-scroll when courts load (initial page load)
  // On first load, courts is empty so the scroll ref doesn't exist yet
  useEffect(() => {
    if (courts.length > 0) {
      setScrollTrigger(prev => prev + 1);
    }
  }, [courts.length]);

  // Auto-scroll to current time when viewing today, or top on other dates.
  // The now-line moves every minute; that alone must not yank someone who has scrolled away.
  const autoScrollKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!calendarScrollRef.current) return;
    const nowLineReady = !isToday(selectedDate, facilityTimezone) || currentTimeLinePosition !== null;
    const scrollKey = [selectedDate.toDateString(), scrollTrigger, isMobile, dayStartMinutes, effectiveSubSlotHeight, measuredHeaderHeight, nowLineReady].join('|');
    if (autoScrollKeyRef.current === scrollKey) return;
    const timer = setTimeout(() => {
      autoScrollKeyRef.current = scrollKey;
      if (isToday(selectedDate, facilityTimezone) && currentTimeLinePosition !== null) {
        scrollToCurrentTime({ reliable: isMobile });
        if (isMobile) {
          setTimeout(() => scrollToCurrentTime({ reliable: true }), 140);
        }
      } else {
        calendarScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }, isMobile ? 300 : 150);
    return () => clearTimeout(timer);
  }, [selectedDate, isToday, currentTimeLinePosition, scrollToCurrentTime, scrollTrigger, isMobile, facilityTimezone, dayStartMinutes, effectiveSubSlotHeight, measuredHeaderHeight]);

  const courtGridWidth = courts.length * effectiveCourtWidth;
  const calendarGridHeight = measuredHeaderHeight + visibleTimeSlots.length * effectiveSubSlotHeight;

  const renderTimeLabelRow = (visibleIdx: number, time30: string, asTableCell: boolean) => {
    const isHourLabel = time30.endsWith(':00 AM') || time30.endsWith(':00 PM');
    const rowStartMinute = parseInt(time30.split(' ')[0].split(':')[1], 10);
    const rowEndsOnHour = Number.isFinite(rowStartMinute) && ((rowStartMinute + 30) % 60 === 0);
    const borderBottom = rowEndsOnHour ? '1px solid #d1d5db' : '1px dashed #e5e7eb';
    const content = (
      <div
        className="relative z-[2] flex h-full items-center justify-center px-2"
      >
        <span className={`text-xs whitespace-nowrap ${isHourLabel ? 'font-semibold text-gray-900' : 'text-gray-600'}`}>
          {time30}
        </span>
      </div>
    );

    if (asTableCell) {
      return (
        <td
          className="sticky left-0 z-10 bg-green-50 border-r border-green-100 p-0"
          style={{
            width: effectiveTimeColWidth,
            minWidth: effectiveTimeColWidth,
            height: effectiveSubSlotHeight,
            verticalAlign: 'top',
            position: 'relative',
            borderBottom,
          }}
        >
          {content}
        </td>
      );
    }

    return (
      <div
        key={visibleIdx}
        className="relative bg-green-50 border-r border-green-100 shrink-0"
        style={{
          width: effectiveTimeColWidth,
          minWidth: effectiveTimeColWidth,
          height: effectiveSubSlotHeight,
          borderBottom,
        }}
      >
        {content}
      </div>
    );
  };

  const renderCourtCellsForRow = (visibleIdx: number) => {
    const time30 = visibleTimeSlots[visibleIdx];
    const rowStartMinute = parseInt(time30.split(' ')[0].split(':')[1], 10);
    const rowEndsOnHour = Number.isFinite(rowStartMinute) && ((rowStartMinute + 30) % 60 === 0);
    const topTime = allTimeSlots[visibleIdx];

    return courts.map((court, courtIndex) => {
      const topBooking = bookings[court.id as keyof typeof bookings]?.[topTime];
      const topBlocked = topBooking?.type === 'blocked';
      const topCutoffLocked = !topBooking && isCutoffLocked(topTime);
      const topPast = isPastTime(topTime) || topCutoffLocked;
      const topSelected = dragState.selectedCells.has(`${court.id}|${topTime}`);
      const topPrime = isPrimeTimeSlot(court.id, topTime);
      const isWalkUpCourt = court.isWalkUp === true;
      const topOutsideCourt =
        !isWalkUpCourt &&
        !topBooking &&
        !!(court.id && isCourtSlotOutsideOperatingHours(court.id, topTime));

      return (
        <td
          key={courtIndex}
          className={`relative border-r border-gray-200 last:border-r-0 p-0${isMobile && !calendarTouchLocked ? ' calendar-slot-pan-x' : ''}`}
          style={{
            width: effectiveCourtWidth,
            minWidth: effectiveCourtWidth,
            height: effectiveSubSlotHeight,
            verticalAlign: 'top',
            borderBottom: rowEndsOnHour ? '1px solid #d1d5db' : '1px dashed #e5e7eb',
          }}
        >
          <div
            data-slot-court={court.id}
            data-slot-time={topTime}
            className={`absolute top-0 left-0 right-0 bottom-0 select-none ${calendarTouchLocked || !isMobile ? 'touch-none' : 'calendar-slot-pan-x'}
              ${isWalkUpCourt ? 'bg-amber-100 cursor-not-allowed' : ''}
              ${!isWalkUpCourt && topOutsideCourt ? 'bg-neutral-900/75 cursor-not-allowed' : ''}
              ${!isWalkUpCourt && !topOutsideCourt && topBlocked ? 'cursor-not-allowed' : ''}
              ${!isWalkUpCourt && !topOutsideCourt && topPast && !topBooking ? 'bg-gray-100 cursor-not-allowed' : ''}
              ${!isWalkUpCourt && !topOutsideCourt && !topPast && !topBooking && !topBlocked ? `cursor-pointer ${topPrime ? 'bg-purple-50 hover:bg-purple-100' : 'hover:bg-green-50'}` : ''}
              ${topBooking && !topBlocked ? 'cursor-pointer' : ''}
              ${topSelected ? 'bg-green-100 ring-1 ring-inset ring-green-400' : ''}
            `}
            onClick={() => {
              if (dragJustFinishedRef.current || isScrollTouch()) return;
              if (isWalkUpCourt) return toast.info('This is a walk-up only court and cannot be booked online.');
              if (court.id && isCourtSlotOutsideOperatingHours(court.id, topTime)) return;
              if (topCutoffLocked && bookingWindowCutoffMessage) return toast.error(bookingWindowCutoffMessage);
              if (topBlocked || (topPast && !topBooking)) return;
              if (topBooking) handleBookingClick(topBooking);
              else handleEmptySlotClick(court.id, topTime);
            }}
            onPointerDown={(e) =>
              !isWalkUpCourt &&
              !topBooking &&
              !topPast &&
              !topBlocked &&
              !(court.id && isCourtSlotOutsideOperatingHours(court.id, topTime)) &&
              handlePointerDown(court.id, topTime, e)
            }
            onPointerEnter={() =>
              !isWalkUpCourt &&
              !topPast &&
              !topBlocked &&
              !(court.id && isCourtSlotOutsideOperatingHours(court.id, topTime)) &&
              extendDragSelection(court.id, topTime)
            }
          />
        </td>
      );
    });
  };

  const renderCourtHeaderCells = () =>
    courts.map((court, index) => (
      <th
        key={index}
        className="sticky top-0 z-30 bg-gradient-to-b from-green-600 to-green-700 text-white border-r border-b-2 border-green-800 last:border-r-0 px-2 py-1 text-left font-normal"
        style={{ width: effectiveCourtWidth, minWidth: effectiveCourtWidth, height: effectiveHeaderHeight, verticalAlign: 'middle' }}
      >
        <div className="truncate font-semibold text-xs leading-tight text-white">
          {court.name}
        </div>
        <div className="truncate text-[10px] leading-none text-green-200 capitalize">
          {formatCourtCalendarSubtitle({
            typeLabel: (court as { typeLabel?: string }).typeLabel ?? court.type,
            surfaceType: (court as { surfaceType?: string }).surfaceType,
            isWalkUp: court.isWalkUp,
          })}
        </div>
      </th>
    ));

  const renderMobileCourtHeaderCells = () =>
    courts.map((court, index) => (
      <div
        key={index}
        className="shrink-0 bg-gradient-to-b from-green-600 to-green-700 text-white border-r border-b-2 border-green-800 last:border-r-0 px-2 py-1 text-left"
        style={{ width: effectiveCourtWidth, minWidth: effectiveCourtWidth, height: effectiveHeaderHeight }}
      >
        <div className="truncate font-semibold text-xs leading-tight text-white">
          {court.name}
        </div>
        <div className="truncate text-[10px] leading-none text-green-200 capitalize">
          {formatCourtCalendarSubtitle({
            typeLabel: (court as { typeLabel?: string }).typeLabel ?? court.type,
            surfaceType: (court as { surfaceType?: string }).surfaceType,
            isWalkUp: court.isWalkUp,
          })}
        </div>
      </div>
    ));

  const renderBookingOverlayLayer = (timeColOffset: number) => (
    <div
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: timeColOffset + courtGridWidth,
        height: calendarGridHeight - (isMobile ? measuredHeaderHeight : 0),
        zIndex: 5,
        pointerEvents: 'none',
        overflow: 'visible',
      }}
    >
      {bookingOverlays.map((overlay, idx) => {
        const { booking } = overlay;
        const isBlocked = booking.type === 'blocked';
        const isBlackout = !!booking.isBlackout;
        // A reservation on a blacked-out court: greyed out, inset so the blackout shows around it.
        const isUnderBlackout = !!booking.underBlackout;
        const parseMinutes = (timeValue?: string): number | null => {
          if (!timeValue || typeof timeValue !== 'string') return null;
          const [h, m] = timeValue.split(':').map(Number);
          if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
          return h * 60 + m;
        };
        const rawStartMinutes = parseMinutes(booking.startTime);
        const rawEndMinutes = parseMinutes(booking.endTime);
        // Keep blocks inside the visible grid (an all-day blackout runs 0:00–24:00).
        const bookingStartMinutes = rawStartMinutes === null ? null : Math.max(rawStartMinutes, dayStartMinutes);
        const bookingEndMinutes = rawEndMinutes === null ? null : Math.min(rawEndMinutes, dayEndMinutes + 30);
        const dayStartMinutesForOverlay = dayStartMinutes;
        const hasExactRange = bookingStartMinutes !== null
          && bookingEndMinutes !== null
          && bookingEndMinutes > bookingStartMinutes;
        const top = hasExactRange
          ? (isMobile ? 0 : measuredHeaderHeight) + ((bookingStartMinutes - dayStartMinutesForOverlay) / 30) * effectiveSubSlotHeight + 2
          : (isMobile ? 0 : measuredHeaderHeight) + overlay.startSlotIndex * effectiveSubSlotHeight + 2;
        const left = timeColOffset + overlay.courtIndex * effectiveCourtWidth + (isUnderBlackout ? 8 : 4);
        const width = effectiveCourtWidth - (isUnderBlackout ? 16 : 8);
        const rawHeight = hasExactRange
          ? (((bookingEndMinutes - bookingStartMinutes) / 30) * effectiveSubSlotHeight) - 4
          : overlay.slotCount * effectiveSubSlotHeight - 4;
        // Guarantee a legible minimum so very short (e.g. 30-min) bookings don't render illegibly small.
        const height = Math.max(rawHeight, effectiveSubSlotHeight * 0.85);
        const colorClass = isBlackout
          ? RESERVATION_BLOCK_COLORS.blackout.color
          : isBlocked || isUnderBlackout
          ? RESERVATION_BLOCK_COLORS.blocked.color
          : booking.bookingType
            ? reservationTypeBadgeClass(facilityReservationTypes, booking.bookingType)
            : RESERVATION_BLOCK_COLORS.untyped.color;

        const blackoutTimeRange = isBlackout && rawStartMinutes !== null && rawEndMinutes !== null
          ? blackoutBlockTimeRange(rawStartMinutes, rawEndMinutes)
          : '';
        const tooltipText = isBlackout
          ? ['Blackout', booking.player, booking.reason, blackoutTimeRange].filter(Boolean).join(' · ')
          : isBlocked
          ? `Blocked${booking.player ? ` — ${booking.player}` : ''}`
          : [
              booking.player,
              booking.duration,
              booking.startTime && booking.endTime ? `${booking.startTime.slice(0,5)}–${booking.endTime.slice(0,5)}` : '',
              booking.bookedByStaffName ? `Booked by ${booking.bookedByStaffName}` : '',
              isUnderBlackout ? 'Court blacked out' : '',
            ].filter(Boolean).join(' · ');

        const typeLabel = isBlackout
          ? booking.reason || null
          : !isBlocked && booking.bookingType ? reservationTypeLabel(facilityReservationTypes, booking.bookingType) : null;
        const { nameMaxLines, showTypeFull, typeMaxLines, showDurationRow, showCategoryBadge, showNotes, isCompact } =
          layoutReservationBlock({
            name: booking.player || '',
            typeLabel,
            isBlocked,
            hasBookingType: !!booking.bookingType,
            hasNotes: !!booking.notes,
            width,
            height,
            textScale: reservationTextScale,
          });

        const isDraggable = dragReassignEnabled && !isBlocked;
        const isBeingDragged =
          reservationDragState.isDragging && reservationDragState.booking?.id === booking.bookingId;

        return (
          <div
            key={`booking-${booking.bookingId || idx}`}
            title={tooltipText}
            data-reservation-drag-id={isDraggable ? booking.bookingId : undefined}
            className={`absolute rounded-lg border ${isBlocked ? '' : 'cursor-pointer'} ${isDraggable ? 'cursor-grab active:cursor-grabbing' : ''} ${isBlocked && !isBlackout ? 'opacity-70' : ''} ${isBeingDragged ? 'opacity-30' : ''} transition-shadow pointer-events-auto overflow-hidden ${isMobile && !calendarTouchLocked && !reservationDragState.isDragging ? 'calendar-booking-pan-x' : ''} ${colorClass}`}
            style={{
              top,
              left,
              width,
              height,
              transform: 'none',
              filter: 'none',
              zIndex: isUnderBlackout ? 1 : undefined,
              boxShadow: isBlocked || isUnderBlackout
                ? 'none'
                : '0 10px 20px -10px rgba(15, 23, 42, 0.28)',
            }}
            onClick={() => !isBlocked && !reservationDragJustFinishedRef.current && !isScrollTouch() && handleBookingClick(booking)}
            onPointerDown={isDraggable ? (e) => handleReservationPointerDown(booking, e) : undefined}
          >
            <div className={`px-1.5 py-0.5 h-full flex flex-col overflow-hidden ${isCompact ? 'justify-center' : ''}`}>
              <div
                className="shrink-0 font-semibold leading-tight break-words overflow-hidden"
                style={{ fontSize: RESERVATION_BLOCK_TEXT.name.fontSize * reservationTextScale, ...lineClampStyle(nameMaxLines) }}
              >
                {booking.player}
              </div>
              {showTypeFull && (
                <div
                  className="shrink-0 leading-tight opacity-80 mt-0.5 break-words overflow-hidden"
                  style={{ fontSize: RESERVATION_BLOCK_TEXT.type.fontSize * reservationTextScale, ...lineClampStyle(typeMaxLines) }}
                >
                  {typeLabel}
                </div>
              )}
              {showDurationRow && (
                <div className="flex items-center gap-1 min-w-0 mt-0.5">
                  <span className="opacity-75 shrink-0 truncate" style={{ fontSize: RESERVATION_BLOCK_TEXT.duration.fontSize * reservationTextScale }}>{isBlackout ? blackoutTimeRange : booking.duration}</span>
                  {showCategoryBadge && (
                    <span className="px-1 py-0.5 rounded font-medium bg-white/50 truncate min-w-0" style={{ fontSize: RESERVATION_BLOCK_TEXT.duration.fontSize * reservationTextScale }}>
                      {typeLabel}
                    </span>
                  )}
                </div>
              )}
              {showNotes && (
                <div className="mt-1 truncate italic opacity-70" style={{ fontSize: RESERVATION_BLOCK_TEXT.notes.fontSize * reservationTextScale }}>
                  {reservationBlockNotes(booking.notes)}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );

  /** Ghost preview of a reservation being drag-reassigned, snapped to its live candidate cell —
   * green when the drop target is open, red when it's occupied/closed/out of hours. */
  const renderReservationDragOverlay = (timeColOffset: number) => {
    if (!reservationDragState.isDragging) return null;
    const { booking, candidateCourtId, candidateStartTime, candidateValid, durationMinutes } = reservationDragState;
    if (!booking || !candidateCourtId || !candidateStartTime) return null;

    const courtIndex = courts.findIndex((c) => c.id === candidateCourtId);
    const startIdx = allTimeSlots.indexOf(candidateStartTime);
    if (courtIndex < 0 || startIdx < 0) return null;

    const slotCount = Math.max(1, Math.ceil(durationMinutes / 30));
    const top = (isMobile ? 0 : measuredHeaderHeight) + startIdx * effectiveSubSlotHeight + 2;
    const left = timeColOffset + courtIndex * effectiveCourtWidth + 4;
    const width = effectiveCourtWidth - 8;
    const height = Math.max(slotCount * effectiveSubSlotHeight - 4, effectiveSubSlotHeight * 0.85);

    return (
      <div
        className={`absolute rounded-lg border-2 border-dashed pointer-events-none flex items-center justify-center px-1.5 text-center ${
          candidateValid
            ? 'bg-green-100/90 border-green-500 text-green-900'
            : 'bg-red-100/90 border-red-500 text-red-900'
        }`}
        style={{ top, left, width, height, zIndex: 6 }}
      >
        <span className="font-semibold leading-tight line-clamp-2 break-words" style={{ fontSize: 11 * reservationTextScale }}>
          {booking.walkInName || booking.userName || 'Reservation'}
        </span>
      </div>
    );
  };

  const renderCurrentTimeIndicator = (timeColOffset: number, showLabelInTimeColumn: boolean) => {
    if (currentTimeLinePosition === null) return null;

    const lineTop = currentTimeLinePosition + (showLabelInTimeColumn ? 0 : measuredHeaderHeight);

    if (showLabelInTimeColumn) {
      return (
        <div
          className="pointer-events-none absolute left-0 right-0"
          style={{
            top: `${lineTop}px`,
            height: '2px',
            zIndex: 20,
          }}
        >
          <div className="absolute left-1/2 -translate-x-1/2 -translate-y-1/2 z-[25]">
            <div className="bg-white border border-red-400 text-gray-800 text-[10px] font-bold px-1.5 py-0.5 rounded shadow-md whitespace-nowrap">
              {formatCurrentTime(facilityTimezone)}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        className="pointer-events-none"
        style={{
          position: 'absolute',
          top: `${lineTop}px`,
          left: 0,
          width: timeColOffset + courtGridWidth,
          zIndex: 20,
          height: '2px',
        }}
      >
        <div
          className="sticky left-0 inline-flex items-center"
          style={{ zIndex: 25 }}
        >
          <div className="bg-white border border-red-400 text-gray-800 text-[10px] font-bold px-1.5 py-0.5 rounded shadow-md">
            {formatCurrentTime(facilityTimezone)}
          </div>
        </div>
        <div
          className="absolute bg-red-600"
          style={{
            left: `${timeColOffset}px`,
            right: 0,
            top: '50%',
            height: '2px',
            transform: 'translateY(-50%)',
            boxShadow: '0 0 6px rgba(220, 38, 38, 0.6)',
          }}
        />
        <div
          className="absolute w-3 h-3 bg-red-600 rounded-full border-2 border-white shadow-md"
          style={{
            left: `${timeColOffset - 6}px`,
            top: '50%',
            transform: 'translateY(-50%)',
          }}
        />
      </div>
    );
  };

  const renderReservationTextSlider = (className: string) => (
    <div className={`flex items-center gap-2 ${className}`}>
      <Type className="h-3 w-3 shrink-0 text-gray-500" aria-hidden />
      <input
        type="range"
        min={RESERVATION_TEXT_SCALE_MIN}
        max={RESERVATION_TEXT_SCALE_MAX}
        step={RESERVATION_TEXT_SCALE_STEP}
        value={reservationTextScale}
        onChange={(e) => setReservationTextScale(parseFloat(e.target.value))}
        aria-label="Reservation text size"
        aria-valuetext={`${Math.round(reservationTextScale * 100)}%`}
        className="min-w-0 flex-1 cursor-pointer accent-green-600"
      />
      <Type className="h-5 w-5 shrink-0 text-gray-500" aria-hidden />
      <button
        type="button"
        onClick={() => setReservationTextScale(1)}
        disabled={reservationTextScale === 1}
        title="Reset text size"
        className="w-11 shrink-0 rounded px-1 text-center text-xs font-medium text-gray-700 tabular-nums hover:bg-white/70 disabled:cursor-default disabled:hover:bg-transparent"
      >
        {Math.round(reservationTextScale * 100)}%
      </button>
    </div>
  );

  const renderMobileCurrentTimeLine = () => {
    if (currentTimeLinePosition === null) return null;
    return (
      <div
        className="pointer-events-none absolute left-0"
        style={{
          top: `${currentTimeLinePosition}px`,
          width: courtGridWidth,
          height: '2px',
          zIndex: 20,
        }}
      >
        <div className="absolute bg-red-600 left-0 right-0 top-1/2 -translate-y-1/2 h-0.5 shadow-[0_0_6px_rgba(220,38,38,0.6)]" />
        <div className="absolute w-3 h-3 bg-red-600 rounded-full border-2 border-white shadow-md left-0 top-1/2 -translate-y-1/2 -translate-x-1/2" />
      </div>
    );
  };

  return (
    <>
      {/* Main Content */}
      <div className="flex flex-col overflow-hidden h-[calc(100dvh-3.5rem-env(safe-area-inset-top,0px))] md:h-screen">
        {/* Controls - Sticky Header */}
        {authLoading || loadingFacilities ? (
          <div className="flex flex-1 items-center justify-center px-3 md:px-6 py-12">
            <div className="flex flex-col items-center gap-3 text-gray-600">
              <Loader2 className="h-10 w-10 animate-spin text-green-600" aria-hidden />
              <p className="text-sm font-medium">Loading calendar…</p>
            </div>
          </div>
        ) : memberFacilities.length === 0 ? (
          // Show "no membership" message when user has no facilities (auth resolved and fetch complete)
          <div className="px-3 md:px-6 py-6">
          <Card>
            <CardContent className="p-4 md:p-8">
              <div className="text-center space-y-4">
                <div className="flex justify-center">
                  <Calendar className="h-16 w-16 text-gray-300" />
                </div>
                <h3 className="text-xl font-medium text-gray-900">No Facility Memberships</h3>
                <p className="text-gray-600 max-w-md mx-auto">
                  You need to be a member of a facility to view and book courts. Request membership to a facility to get started.
                </p>
                <Button
                  onClick={() => navigate('/profile')}
                  className="mt-4"
                >
                  Request Facility Membership
                </Button>
              </div>
            </CardContent>
          </Card>
          </div>
        ) : (
          <>
        {/* Facility Status Banner */}
        {currentFacility?.status && currentFacility.status !== 'active' && (
          <div className={`flex-shrink-0 px-4 py-3 flex items-center gap-3 ${
            currentFacility.status === 'suspended' ? 'bg-amber-50 border-b border-amber-200 text-amber-800' :
            currentFacility.status === 'closed' ? 'bg-red-50 border-b border-red-200 text-red-800' :
            'bg-blue-50 border-b border-blue-200 text-blue-800'
          }`}>
            <AlertTriangle className="h-5 w-5 flex-shrink-0" />
            <span className="text-sm font-medium">
              {currentFacility.status === 'suspended' && `${currentFacility.name} is temporarily suspended. Reservations are not available at this time.`}
              {currentFacility.status === 'closed' && `${currentFacility.name} is permanently closed. Reservations are no longer available.`}
              {currentFacility.status === 'pending' && `${currentFacility.name} is still being set up. Reservations are not yet available.`}
            </span>
          </div>
        )}

        <StrikeLockoutAlerts status={strikeLockout} />

        {/* Controls Header */}
        <div className="flex-shrink-0 z-40 bg-gradient-to-r from-green-50 to-emerald-50 border-b border-green-200">
          <div className="px-3 md:px-4 py-2">
            <div className="md:hidden">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h3 className="text-base font-medium truncate">{currentFacility?.name}</h3>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-gray-600">
                    <span>{selectedCourtTypeLabel}</span>
                    <span className="text-gray-400">•</span>
                    <span>{displayedCourtsLabel}</span>
                    {hasPeakHoursLegend && (
                      <>
                        <span className="text-gray-400">•</span>
                        <span className="inline-flex items-center gap-1">
                          <span className="h-2.5 w-2.5 rounded-sm bg-purple-100 border border-purple-300" />
                          Peak Hours
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <NotificationBell />
                  <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => setMobileControlsExpanded(prev => !prev)}
                    aria-expanded={mobileControlsExpanded}
                    aria-controls="mobile-calendar-controls"
                  >
                    Controls
                    <ChevronDown className={`h-4 w-4 transition-transform ${mobileControlsExpanded ? 'rotate-180' : ''}`} />
                  </Button>
                </div>
              </div>

              {calendarViewMode === 'court' && (
              <div className="mt-2 flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => navigateDate('prev')}>
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                {isMobile ? (
                  renderDatePickerPopover('flex-1 min-w-0 justify-center text-center font-medium hover:bg-gray-100 text-sm')
                ) : (
                  <Button variant="ghost" className="flex-1 min-w-0 justify-center text-center font-medium hover:bg-gray-100 text-sm">
                    {formatDate(selectedDate)}
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => navigateDate('next')}>
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
              )}

              {mobileControlsExpanded && (
                <div
                  id="mobile-calendar-controls"
                  className="mt-3 rounded-lg border border-green-200 bg-white/80 p-3 space-y-3"
                >
                  <div className="flex items-center justify-between gap-3">
                    <Popover>
                      <PopoverTrigger asChild>
                        <Button variant="ghost" size="sm" className="h-9 w-9 p-0 rounded-full">
                          <Info className="h-4 w-4 text-gray-500" />
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent className="w-[calc(100vw-2rem)] max-w-80">
                        <p className="text-sm text-gray-700">
                          Tap a time slot to book, or long press and drag up or down to select a range. Swipe the calendar to scroll.
                        </p>
                      </PopoverContent>
                    </Popover>

                    <Button
                      onClick={() => setShowQuickReserve(true)}
                      className="flex-1 font-medium shadow-md"
                      size="sm"
                    >
                      <Calendar className="h-4 w-4" />
                      Quick Reserve
                    </Button>
                  </div>

                  {/* Mobile view mode switcher */}
                  {weekMonthViewEnabled && (
                    <div className="space-y-2">
                      <p className="text-xs font-medium uppercase tracking-wide text-gray-500">View</p>
                      <div className="flex gap-1.5">
                        <Button
                          variant={calendarViewMode === 'court' ? 'default' : 'outline'}
                          size="sm"
                          className="flex-1 text-xs"
                          onClick={() => setCalendarViewMode('court')}
                        >
                          Courts
                        </Button>
                        <Button
                          variant={calendarViewMode === 'week' ? 'default' : 'outline'}
                          size="sm"
                          className="flex-1 text-xs"
                          onClick={() => setCalendarViewMode('week')}
                        >
                          Week
                        </Button>
                        <Button
                          variant={calendarViewMode === 'month' ? 'default' : 'outline'}
                          size="sm"
                          className="flex-1 text-xs"
                          onClick={() => setCalendarViewMode('month')}
                        >
                          Month
                        </Button>
                      </div>
                    </div>
                  )}

                  {hasMultipleCourtTypes && (
                    <div className="space-y-2">
                      <p className="text-xs font-medium uppercase tracking-wide text-gray-500">Court Type</p>
                      <div className="flex gap-2">
                        {courtTypes.map(type => (
                          <Button
                            key={type}
                            variant={selectedCourtType === type ? 'default' : 'outline'}
                            size="sm"
                            className="flex-1"
                            onClick={() => { setSelectedCourtType(selectedCourtType === type ? null : type); setUserSetZoom(false); }}
                          >
                            {courtTypeLabel(type)}
                          </Button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="space-y-2">
                    <p className="text-xs font-medium uppercase tracking-wide text-gray-500">Visible Courts</p>
                    <Select
                      value={displayedCourtsCount?.toString() || 'all'}
                      onValueChange={(v) => { setDisplayedCourtsCount(v === 'all' ? null : parseInt(v)); setUserSetZoom(false); }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="2">2</SelectItem>
                        <SelectItem value="4">4</SelectItem>
                        <SelectItem value="6">6</SelectItem>
                        <SelectItem value="all">All ({filteredCourts.length})</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <p className="text-xs font-medium uppercase tracking-wide text-gray-500">Reservation Text</p>
                    {renderReservationTextSlider('w-full')}
                  </div>
                </div>
              )}
            </div>

            <div className="hidden md:block">
              {/* Top Row: Facility Name, Courts, Zoom, Text, Bell — the same for every club.
                  Anything only some clubs have (court types) goes in the bottom row, and a
                  long name shortens before it pushes the other controls onto a new line. */}
              <div className="flex items-center justify-between gap-2 md:gap-3">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 md:gap-3">
                  <h3
                    className="min-w-0 max-w-max flex-1 basis-40 truncate text-base md:text-lg font-medium"
                    title={currentFacility?.name}
                  >
                    {currentFacility?.name}
                  </h3>

                  {/* Court Display Count */}
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-gray-600 hidden md:inline">Courts:</span>
                    <Select
                      value={displayedCourtsCount?.toString() || 'all'}
                      onValueChange={(v) => { setDisplayedCourtsCount(v === 'all' ? null : parseInt(v)); setUserSetZoom(false); }}
                    >
                      <SelectTrigger className="w-[90px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="2">2</SelectItem>
                        <SelectItem value="4">4</SelectItem>
                        <SelectItem value="6">6</SelectItem>
                        <SelectItem value="all">All ({filteredCourts.length})</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  {/* Zoom Controls - hidden on mobile */}
                  <div className="hidden md:flex items-center gap-1.5">
                    <span className="text-sm font-medium text-gray-600">Zoom:</span>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-9 w-9 md:h-7 md:w-7 p-0"
                      onClick={() => { setUserSetZoom(true); setZoomLevel(prev => Math.max(50, prev - 10)); }}
                      disabled={zoomLevel <= 50}
                    >
                      <ZoomOut className="h-3.5 w-3.5" />
                    </Button>
                    <span className="text-xs font-medium text-gray-700 min-w-[36px] text-center">{zoomLevel}%</span>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-9 w-9 md:h-7 md:w-7 p-0"
                      onClick={() => { setUserSetZoom(true); setZoomLevel(prev => Math.min(200, prev + 10)); }}
                      disabled={zoomLevel >= 200}
                    >
                      <ZoomIn className="h-3.5 w-3.5" />
                    </Button>
                  </div>

                  <div className="hidden md:flex items-center gap-1.5">
                    <span className="text-sm font-medium text-gray-600">Text:</span>
                    {renderReservationTextSlider('w-48')}
                  </div>

                  {/* Peak-Hours Legend */}
                  {hasPeakHoursLegend && (
                    <div className="flex items-center gap-1.5">
                      <div className="w-3 h-3 rounded-sm bg-purple-100 border border-purple-300" />
                      <span className="text-xs text-gray-500">Peak Hours</span>
                    </div>
                  )}
                </div>

                {/* Right side: Notification Bell — desktop only */}
                <div className="hidden md:block shrink-0">
                  <NotificationBell />
                </div>
              </div>

              {/* Bottom Row: Facility info, Quick Reserve, View, Court Type Filter, Date Navigation */}
              <div className="flex flex-wrap items-center justify-between gap-3 mt-2">
                <div className="flex items-center gap-3">
                  <div className="flex items-center gap-2">
                    {/* Info Popover */}
                    <Popover>
                      <PopoverTrigger asChild>
                        <Button variant="ghost" size="sm" className="h-9 w-9 md:h-6 md:w-6 p-0 rounded-full">
                          <Info className="h-4 w-4 text-gray-500" />
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent className="w-[calc(100vw-2rem)] max-w-80">
                        <p className="text-sm text-gray-700">
                          Tap a time slot to book, or long press and drag up or down to select a range. Swipe the calendar to scroll.
                        </p>
                      </PopoverContent>
                    </Popover>
                  </div>

                  <Button
                    onClick={() => setShowQuickReserve(true)}
                    className="flex items-center gap-2 px-4 py-1.5 font-medium shadow-md"
                    size="sm"
                  >
                    <Calendar className="h-4 w-4" />
                    Quick Reserve
                  </Button>

                  {/* View mode switcher — only when feature is enabled */}
                  {weekMonthViewEnabled && (
                    <div className="flex items-center gap-1 rounded-md border border-gray-200 bg-white p-0.5">
                      <Button
                        variant={calendarViewMode === 'court' ? 'default' : 'ghost'}
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setCalendarViewMode('court')}
                      >
                        <Grid3X3 className="h-3.5 w-3.5 mr-1" />
                        Courts
                      </Button>
                      <Button
                        variant={calendarViewMode === 'week' ? 'default' : 'ghost'}
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setCalendarViewMode('week')}
                      >
                        <Calendar className="h-3.5 w-3.5 mr-1" />
                        Week
                      </Button>
                      <Button
                        variant={calendarViewMode === 'month' ? 'default' : 'ghost'}
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setCalendarViewMode('month')}
                      >
                        <CalendarDays className="h-3.5 w-3.5 mr-1" />
                        Month
                      </Button>
                    </div>
                  )}

                  {/* Court type filter — a fixed-width dropdown so any number of types fits */}
                  {hasMultipleCourtTypes && (
                    <Select
                      value={selectedCourtType ?? ALL_COURT_TYPES}
                      onValueChange={(v) => { setSelectedCourtType(v === ALL_COURT_TYPES ? null : v); setUserSetZoom(false); }}
                    >
                      <SelectTrigger size="sm" className="w-[140px]" aria-label="Court type">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={ALL_COURT_TYPES}>All types</SelectItem>
                        {courtTypes.map(type => (
                          <SelectItem key={type} value={type}>{courtTypeLabel(type)}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>

                {/* Date Navigation with Picker — only shown in court view */}
                {calendarViewMode === 'court' && (
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => navigateDate('prev')}>
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  {!isMobile ? (
                    renderDatePickerPopover('text-center min-w-0 md:min-w-[200px] font-medium hover:bg-gray-100 text-sm')
                  ) : (
                    <Button variant="ghost" className="text-center min-w-0 md:min-w-[200px] font-medium hover:bg-gray-100 text-sm">
                      {formatDate(selectedDate)}
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={() => navigateDate('next')}>
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Calendar Grid Container */}
        <div className="flex-1 min-h-0 flex flex-col px-4 py-2">
        {calendarViewMode === 'court' && bookingWindowNotice && (
          <div className="mb-2 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <Info className="h-4 w-4 mt-0.5 shrink-0" />
            <span>{bookingWindowNotice}</span>
          </div>
        )}
        {calendarViewMode !== 'court' ? (
          <WeekMonthCalendarView
            facilityId={selectedFacility}
            facilityName={currentFacility?.name || ''}
            viewMode={calendarViewMode}
            selectedDate={selectedDate}
            onDateChange={setSelectedDate}
            onSwitchToCourtView={(date) => {
              setSelectedDate(date);
              setCalendarViewMode('court');
            }}
          />
        ) : courts.length === 0 ? (
          <div
            className="bg-white rounded-lg shadow-lg border border-gray-200 p-4 md:p-8 text-center text-gray-500 h-full"
          >
            <p>No {selectedCourtType} courts available at this facility.</p>
            {(() => {
              const otherType = courtTypes.find(t => t !== selectedCourtType);
              return (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() => setSelectedCourtType(otherType ?? null)}
                >
                  {otherType ? `Show ${courtTypeLabel(otherType)} Courts` : 'Show All Courts'}
                </Button>
              );
            })()}
          </div>
        ) : isMobile ? (
          <div
            className={`flex flex-col flex-1 min-h-0 w-full bg-white rounded-lg shadow-lg border border-gray-200 select-none${calendarTouchLocked ? ' calendar-scroll--touch-locked' : ''}`}
          >
            <div className="flex flex-shrink-0 border-b-2 border-green-800">
              <div
                className="shrink-0 bg-green-700 border-r border-green-800 flex items-center justify-center"
                style={{ width: effectiveTimeColWidth, minWidth: effectiveTimeColWidth, height: effectiveHeaderHeight }}
              >
                <span className="font-semibold text-xs text-green-100">Time (EST)</span>
              </div>
              <div
                ref={courtHeaderScrollRef}
                className="flex-1 overflow-x-auto overflow-y-hidden calendar-court-header-sync"
                onScroll={handleCourtHeaderScroll}
                onTouchStart={() => { scrollDriverRef.current = 'header'; }}
                onPointerDown={() => { scrollDriverRef.current = 'header'; }}
                onWheel={() => { scrollDriverRef.current = 'header'; }}
              >
                <div ref={headerRowRef} className="flex" style={{ width: courtGridWidth }}>
                  {renderMobileCourtHeaderCells()}
                </div>
              </div>
            </div>

            <div
              ref={calendarScrollRef}
              className={`calendar-scroll calendar-scroll-mobile-y flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain${calendarTouchLocked ? ' calendar-scroll--touch-locked' : ''}`}
              onScroll={() => { lastGridScrollAtRef.current = Date.now(); }}
            >
              <div
                className="flex min-w-0"
                style={{ height: visibleTimeSlots.length * effectiveSubSlotHeight }}
              >
                <div
                  className="shrink-0 relative z-20 bg-green-50 border-r border-green-100"
                  style={{ width: effectiveTimeColWidth, minWidth: effectiveTimeColWidth }}
                >
                  {visibleTimeSlots.map((time30, visibleIdx) => renderTimeLabelRow(visibleIdx, time30, false))}
                  {renderCurrentTimeIndicator(0, true)}
                </div>
                <div
                  ref={courtHorizontalScrollRef}
                  className="calendar-court-body-scroll flex-1 min-w-0 overflow-x-auto overflow-y-hidden relative"
                  onScroll={handleCourtHorizontalScroll}
                  onTouchStart={() => { scrollDriverRef.current = 'body'; }}
                  onPointerDown={() => { scrollDriverRef.current = 'body'; }}
                  onWheel={() => { scrollDriverRef.current = 'body'; }}
                >
                  <table
                    ref={calendarGridRef}
                    style={{ tableLayout: 'fixed', borderCollapse: 'separate', borderSpacing: 0, width: courtGridWidth }}
                  >
                    <tbody>
                      {visibleTimeSlots.map((time30, visibleIdx) => (
                        <tr key={visibleIdx} style={{ height: effectiveSubSlotHeight }}>
                          {renderCourtCellsForRow(visibleIdx)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {renderBookingOverlayLayer(0)}
                  {renderReservationDragOverlay(0)}
                  {renderMobileCurrentTimeLine()}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div
            ref={calendarScrollRef}
            className={`calendar-scroll overscroll-y-contain bg-white rounded-lg shadow-lg border border-gray-200 overflow-auto relative w-full flex-1 min-h-0 select-none${calendarTouchLocked ? ' calendar-scroll--touch-locked' : ''}`}
          >
            <table
              ref={calendarGridRef}
              style={{ tableLayout: 'fixed', borderCollapse: 'separate', borderSpacing: 0, width: effectiveTimeColWidth + courtGridWidth }}
            >
              <thead>
                <tr ref={headerRowRef as React.RefObject<HTMLTableRowElement>}>
                  <th
                    className="sticky top-0 left-0 z-40 bg-green-700 border-r border-b-2 border-green-800"
                    style={{ width: effectiveTimeColWidth, minWidth: effectiveTimeColWidth, height: effectiveHeaderHeight, textAlign: 'center', verticalAlign: 'middle' }}
                  >
                    <span className="font-semibold text-xs text-green-100">Time (EST)</span>
                  </th>
                  {renderCourtHeaderCells()}
                </tr>
              </thead>
              <tbody>
                {visibleTimeSlots.map((time30, visibleIdx) => (
                  <tr key={visibleIdx} style={{ height: effectiveSubSlotHeight }}>
                    {renderTimeLabelRow(visibleIdx, time30, true)}
                    {renderCourtCellsForRow(visibleIdx)}
                  </tr>
                ))}
              </tbody>
            </table>
            {renderBookingOverlayLayer(effectiveTimeColWidth)}
            {renderReservationDragOverlay(effectiveTimeColWidth)}
            {renderCurrentTimeIndicator(effectiveTimeColWidth, false)}
          </div>
        )}
        </div>

        </>
        )}
      </div>

      {/* Ball machine keypad code, after returning from a paid checkout */}
      {ballMachineCodeBooking && (
        <BallMachineAccessDialog
          isOpen={ballMachineCodeBooking !== null}
          onClose={() => setBallMachineCodeBooking(null)}
          facilityId={ballMachineCodeBooking.facilityId}
          machineId={ballMachineCodeBooking.machineId}
          bookingSummary={ballMachineCodeBooking.summary}
        />
      )}

      {/* Booking Wizard */}
      <BookingWizard
        isOpen={bookingWizard.isOpen}
        onClose={closeBookingWizard}
        court={bookingWizard.court}
        courtId={bookingWizard.courtId}
        date={bookingWizard.date}
        time={bookingWizard.time}
        facility={bookingWizard.facility}
        facilityId={bookingWizard.facilityId}
        selectedSlots={bookingWizard.selectedSlots}
        onBookingCreated={fetchBookings}
      />

      {/* Member Number Required */}
      {needsMemberNumber && (
        <MemberNumberDialog
          open={needsMemberNumber}
          facilityId={selectedFacility}
          facilityName={memberFacilities.find((f) => f.id === selectedFacility)?.name}
          onSaved={(memberNumber) => {
            updateProfile({
              memberNumbers: { ...(user?.memberNumbers || {}), [selectedFacility]: memberNumber },
            });
          }}
        />
      )}

      {/* Quick Reserve Popup */}
      <QuickReservePopup
        isOpen={showQuickReserve}
        onClose={closeQuickReserve}
        onReserve={handleQuickReserve}
        facilities={memberFacilities}
        selectedFacilityId={selectedFacility}
      />

      {/* Reservation Details Modal (includes post-play roster + staff Close out) */}
      <ReservationManagementModal
        isOpen={reservationDetailsModal.isOpen}
        onClose={closeReservationDetailsModal}
        reservation={reservationDetailsModal.reservation}
        allowStaffCloseOut
        onUpdate={() => {
          void fetchBookings();
        }}
      />

      <BulletinActivitySignupModal
        isOpen={bulletinActivityModal.isOpen}
        postId={bulletinActivityModal.postId}
        onClose={() => setBulletinActivityModal({ isOpen: false, postId: null })}
        onSignupChange={() => void fetchBookings()}
        returnPath="calendar"
      />

      {/* Dragged a date of a recurring reservation: how far should the move go? */}
      <Dialog
        open={!!seriesDragPrompt}
        onOpenChange={(open) => !open && setSeriesDragPrompt(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              Move {seriesDragPrompt?.isGroup ? 'grouped' : 'recurring'} reservation
            </DialogTitle>
            <DialogDescription>
              {seriesDragPrompt?.isGroup
                ? 'This was booked across several courts at once. Choose how much of it to move.'
                : 'This reservation repeats. Choose how much of the series to move.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => {
                const prompt = seriesDragPrompt;
                setSeriesDragPrompt(null);
                if (prompt) {
                  void moveSingleReservation(
                    prompt.booking,
                    prompt.targetCourtId,
                    prompt.targetStartTime
                  );
                }
              }}
            >
              {seriesDragPrompt?.isGroup ? 'This court only' : 'This date only'}
            </Button>
            {!seriesDragPrompt?.isGroup && (
              <Button
                variant="outline"
                className="w-full justify-start"
                onClick={() => void applySeriesDragMove('following')}
              >
                This and all future dates
              </Button>
            )}
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => void applySeriesDragMove('all')}
            >
              {seriesDragPrompt?.isGroup
                ? 'Every court booked with it'
                : 'Every date in the series'}
            </Button>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSeriesDragPrompt(null)}>
              Leave it where it was
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
