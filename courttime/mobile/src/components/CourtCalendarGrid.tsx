/**
 * CourtCalendarGrid
 * Day grid: one column per court, one row per slot. Tap a slot to book it, or
 * press and hold then drag down the column for a longer booking. Scrolls
 * vertically through the day and sideways through the courts as one strip,
 * with the time column and court headers pinned.
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Animated,
  View,
  Text,
  StyleSheet,
  ScrollView,
  Dimensions,
  InteractionManager,
  TouchableOpacity,
  AppState,
} from 'react-native';
import type { AppStateStatus, GestureResponderEvent } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { api } from '../api/client';
import { ChromeMaxFontScale, Colors, Spacing, FontSize, BorderRadius, FontFamily, Palette } from '../constants/theme';
import type { Court } from '../types/database';
import { BookingSkeleton } from './LoadingSkeleton';
import { EmptyState } from './EmptyState';
import { useFocusEffect } from 'expo-router';
import { getOperatingHoursForDay, isTruthyClosed } from '../../../shared/utils/operatingHours';
import { userFacingApiMessage, type ApiFailureShape } from '../utils/apiUserMessages';
import { formatCourtCalendarSubtitle } from '../../../shared/utils/courtNaming';
import { hapticLight } from '../utils/haptics';

const SCREEN_WIDTH = Dimensions.get('window').width;
const SCREEN_HEIGHT = Dimensions.get('window').height;
const TIME_LABEL_WIDTH = 46;
const ROW_HEIGHT = 48;
/** Gap between a booking block and its cell edges (web: 4px each side, 2px top and bottom). */
const BOOKING_BLOCK_INSET_X = 4;
const BOOKING_BLOCK_INSET_Y = 2;
/** Hour rows never shrink below this on short phones; the Book page scrolls instead. */
const MIN_GRID_VIEWPORT_HEIGHT = 240;
/**
 * Space kept above the now line when the grid moves to it. Fixed, not a share of the grid's height:
 * the height changes while the screen settles, and the line must not shift with it.
 */
const NOW_LINE_LEAD = 64;
/** Repeat the move to the now line this long after the first try, in case the rows weren't laid out yet. */
const NOW_SCROLL_RETRY_MS = [50, 160, 320, 520, 800, 950];
const BOOKING_HINT_SEEN_KEY = 'courtCalendar.bookingHintSeen';
import {
  DEFAULT_BOOKING_DURATION_MINUTES,
  RESERVATION_BLOCK_COLORS,
} from '../../../shared/constants/bookingTypes';
import { reservationTypeLabel, reservationTypeRNColors } from '../../../shared/constants/reservationTypeConfig';
import { useReservationTypeDisplayList } from '../contexts/reservationTypeDisplay';
import {
  RESERVATION_BLOCK_TEXT,
  blackoutBlockTimeRange,
  layoutReservationBlock,
  reservationBlockDuration,
  reservationBlockName,
  reservationBlockNotes,
} from '../../../shared/utils/reservationBlock';
import { blackoutsToBlockedRanges } from '../../../shared/utils/blackoutSlots';
import { isPeakSlot } from '../../../shared/utils/courtTypeFilter';

const DEFAULT_SLOT_MINUTES = 30;
/** Court columns that fit across the screen; more courts scroll sideways. */
const COURTS_VISIBLE = 4;
/** Hold this long without moving and the touch becomes a drag-select instead of a scroll. */
const DRAG_ARM_DELAY_MS = 180;
/** Finger travel that turns a touch into a scroll (before the hold arms) rather than a tap. */
const TOUCH_SLOP_PX = 8;
/** A touch landing this soon after scroll movement is the one stopping the scroll, not a tap. */
const SCROLL_SETTLE_MS = 150;
const BOOKED_SLOT_TAP_MAX_MOVEMENT_PX = 8;

/** Normalize YYYY-M-D vs YYYY-MM-DD so "today" checks match Book / MiniCalendar. */
function normalizeYmd(value: string): string | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(value).trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function localTodayYmd(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

interface Booking {
  id?: string;
  userId?: string;
  courtId?: string;
  bookingDate?: string;
  startTime: string;
  endTime: string;
  userName?: string;
  walkInName?: string;
  notes?: string;
  durationMinutes?: number;
  bookingType?: string;
  /** Shown instead of "Blocked" for a maintenance blackout (its name). */
  blockedLabel?: string;
  /** A blackout's reason (description, or its type when titled). */
  blackoutReason?: string;
  isBlackout?: boolean;
  /** A reservation on a blacked-out court: drawn greyed out on top of the blackout. */
  underBlackout?: boolean;
}

interface CourtAvailability {
  courtId: string;
  courtName: string;
  isOpen: boolean;
  operatingHours: { open: string; close: string };
  bookings: Booking[];
}

interface FacilityDayHours {
  isOpen: boolean;
  open: string;
  close: string;
}

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

function getFacilityDayConfig(rawOperatingHours: any, dayIndex: number): any {
  if (!rawOperatingHours || typeof rawOperatingHours !== 'object') return null;
  const dayName = DAY_NAMES[dayIndex];
  return getOperatingHoursForDay(rawOperatingHours, dayName) ?? null;
}

function parseTimeToMinutesSafe(value: string | undefined | null): number | null {
  if (!value || typeof value !== 'string') return null;
  const timePart = value.includes('T') ? value.split('T')[1] || '' : value;
  const normalized = timePart.trim().toUpperCase();
  const ampmMatch = normalized.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)/);
  if (ampmMatch) {
    let h = Number(ampmMatch[1]);
    const m = Number(ampmMatch[2]);
    const suffix = ampmMatch[3];
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    if (suffix === 'PM' && h !== 12) h += 12;
    if (suffix === 'AM' && h === 12) h = 0;
    return h * 60 + m;
  }
  const match = normalized.match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function normalizeHHMM(value: string | undefined | null, fallback: string): string {
  const mins = parseTimeToMinutesSafe(value);
  if (mins === null) return fallback;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Resolve a single day's facility hours from API (object or legacy "8:00 AM – 10:00 PM" string). */
function parseDayConfigBounds(dayConfig: unknown): FacilityDayHours | null {
  if (dayConfig == null) return null;

  if (typeof dayConfig === 'string') {
    const trimmed = dayConfig.trim();
    if (!trimmed || trimmed.toLowerCase() === 'closed') {
      return { isOpen: false, open: '08:00', close: '20:00' };
    }
    const parts = trimmed.split(/\s*[–—-]\s*/);
    if (parts.length < 2) return null;
    const open = normalizeHHMM(parts[0]!.trim(), '08:00');
    const close = normalizeHHMM(parts[1]!.trim(), '20:00');
    return { isOpen: true, open, close };
  }

  if (typeof dayConfig !== 'object') return null;
  const dc = dayConfig as Record<string, unknown>;
  const closed =
    isTruthyClosed(dc.closed) ||
    isTruthyClosed(dc.isClosed) ||
    isTruthyClosed(dc.is_closed) ||
    dc.isOpen === false ||
    dc.is_open === false ||
    (typeof dc.isOpen === 'string' && dc.isOpen.trim().toLowerCase() === 'false') ||
    (typeof dc.is_open === 'string' && String(dc.is_open).trim().toLowerCase() === 'false');
  if (closed) {
    return { isOpen: false, open: '08:00', close: '20:00' };
  }
  const open = normalizeHHMM(
    (dc.open ??
      dc.openTime ??
      dc.open_time ??
      dc.start ??
      dc.startTime ??
      dc.start_time) as string | undefined,
    '08:00'
  );
  const close = normalizeHHMM(
    (dc.close ??
      dc.closeTime ??
      dc.close_time ??
      dc.end ??
      dc.endTime ??
      dc.end_time) as string | undefined,
    '20:00'
  );
  return { isOpen: true, open, close };
}

function bookingsOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const aS = parseTimeToMinutesSafe(aStart);
  const aE = parseTimeToMinutesSafe(aEnd);
  const bS = parseTimeToMinutesSafe(bStart);
  const bE = parseTimeToMinutesSafe(bEnd);
  if (aS === null || aE === null || bS === null || bE === null) return false;
  return aS < bE && bS < aE;
}

interface DragSelection {
  courtIndex: number; // index into `courts`
  startRow: number;
  endRow: number;
}

interface Props {
  courts: Court[];
  /** True until the parent's first court list arrives, so an empty list shows as loading, not "No courts". */
  courtsLoading?: boolean;
  selectedDate: string;
  facilityId: string;
  onBookingSelected: (court: Court, startTime: string, endTime: string) => void | Promise<void>;
  onBookedSlotPress?: (court: Court, booking: Booking) => void;
  /** While true, parent screen should disable its ScrollView so nested grid drags are not stolen. */
  onInteractionLockChange?: (locked: boolean) => void;
  /** When "Now" is tapped while another day is selected, parent should switch to today; then the grid auto-scrolls after load. */
  onRequestToday?: () => void;
  /** "HH:MM": rows starting at or after this aren't open yet (hourly days-in-advance cutoff). */
  lockedFromTime?: string | null;
  /** Change this to reload the day's bookings in place (no skeleton, scroll position kept). */
  refreshKey?: number;
  /** Height the whole grid (court counter and headers included) may fill; the hour rows take what's left. */
  availableHeight?: number | null;
}

interface GridLoadError {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  description: string;
}

function toGridLoadError(res: ApiFailureShape, title: string): GridLoadError {
  return {
    icon: res.errorCategory === 'offline' ? 'cloud-offline-outline' : 'alert-circle-outline',
    title,
    description: userFacingApiMessage(res),
  };
}

/** `underBlackout`: a reservation on a blacked-out court, greyed out and inset so the blackout shows around it. */
type BookingBlockKind = 'reservation' | 'blocked' | 'blackout' | 'underBlackout';

/**
 * A booking block drawn like the web calendar's: same colors, same words in the same order,
 * and the same rules for which lines fit (shared/utils/reservationBlock).
 */
function BookingBlock({
  booking,
  kind,
  width,
  height,
}: {
  booking: Booking;
  kind: BookingBlockKind;
  width: number;
  height: number;
}) {
  // The club's type names and colors (web Court Management).
  const typeList = useReservationTypeDisplayList();
  const startMinutes = parseTimeToMinutesSafe(booking.startTime);
  const endMinutes = parseTimeToMinutesSafe(booking.endTime);
  const isBlocked = kind === 'blocked' || kind === 'blackout';
  const colors =
    kind === 'blackout'
      ? RESERVATION_BLOCK_COLORS.blackout.rn
      : kind !== 'reservation'
        ? RESERVATION_BLOCK_COLORS.blocked.rn
        : booking.bookingType
          ? reservationTypeRNColors(typeList, booking.bookingType)
          : RESERVATION_BLOCK_COLORS.untyped.rn;
  const name =
    kind === 'blackout'
      ? booking.blockedLabel || 'Blackout'
      : kind === 'blocked'
        ? booking.userName || 'Blocked'
        : reservationBlockName(booking);
  const typeLabel =
    kind === 'blackout'
      ? booking.blackoutReason || null
      : !isBlocked && booking.bookingType
        ? reservationTypeLabel(typeList, booking.bookingType)
        : null;
  const durationText =
    kind === 'blackout'
      ? startMinutes !== null && endMinutes !== null
        ? blackoutBlockTimeRange(startMinutes, endMinutes)
        : ''
      : reservationBlockDuration(
          booking.durationMinutes ??
            (startMinutes !== null && endMinutes !== null ? endMinutes - startMinutes : undefined)
        );
  const layout = layoutReservationBlock({
    name,
    typeLabel,
    isBlocked,
    hasBookingType: !!booking.bookingType && !isBlocked,
    hasNotes: !!booking.notes,
    width,
    height,
  });
  const textColor = { color: colors.text };

  return (
    <View
      style={[
        styles.bookingBlock,
        { height, backgroundColor: colors.bg, borderColor: colors.border },
        kind === 'reservation' && styles.bookingBlockRaised,
        kind === 'blocked' && styles.bookingBlockBlocked,
        kind === 'underBlackout' && styles.bookingBlockUnderBlackout,
        layout.isCompact && styles.bookingBlockCompact,
      ]}
      accessible={false}
    >
      <Text
        style={[styles.bookingBlockName, textColor]}
        numberOfLines={layout.nameMaxLines}
        maxFontSizeMultiplier={1}
      >
        {name}
      </Text>
      {layout.showTypeFull && (
        <Text
          style={[styles.bookingBlockType, textColor]}
          numberOfLines={layout.typeMaxLines}
          maxFontSizeMultiplier={1}
        >
          {typeLabel}
        </Text>
      )}
      {layout.showDurationRow && (
        <View style={styles.bookingBlockDurationRow}>
          <Text style={[styles.bookingBlockDuration, textColor]} numberOfLines={1} maxFontSizeMultiplier={1}>
            {durationText}
          </Text>
          {layout.showCategoryBadge && (
            <Text style={[styles.bookingBlockBadge, textColor]} numberOfLines={1} maxFontSizeMultiplier={1}>
              {typeLabel}
            </Text>
          )}
        </View>
      )}
      {layout.showNotes && (
        <Text style={[styles.bookingBlockNotes, textColor]} numberOfLines={1} maxFontSizeMultiplier={1}>
          {reservationBlockNotes(booking.notes || '')}
        </Text>
      )}
    </View>
  );
}

export function CourtCalendarGrid({
  courts,
  courtsLoading = false,
  selectedDate,
  facilityId,
  onBookingSelected,
  onBookedSlotPress,
  onInteractionLockChange,
  onRequestToday,
  lockedFromTime = null,
  refreshKey = 0,
  availableHeight = null,
}: Props) {
  const [courtData, setCourtData] = useState<CourtAvailability[]>([]);
  /** Must match facility slot duration so row times align with booking modal / API. */
  const [slotStepMinutes, setSlotStepMinutes] = useState(DEFAULT_SLOT_MINUTES);
  const [loading, setLoading] = useState(true);
  const [dragSelection, setDragSelection] = useState<DragSelection | null>(null);
  /** Where the hour rows start below the court counter and headers. */
  const [gridViewportTop, setGridViewportTop] = useState<number | null>(null);
  /** The "Tap a time to book" hint shows until the member first picks a time; starts hidden so it can't flash. */
  const [bookingHintSeen, setBookingHintSeen] = useState(true);
  useEffect(() => {
    AsyncStorage.getItem(BOOKING_HINT_SEEN_KEY)
      .then((value) => setBookingHintSeen(value === '1'))
      .catch(() => {});
  }, []);
  /** Disables inner + parent scroll while a cell gesture is active (refs alone do not re-render scrollEnabled). */
  const [touchCaptureActive, setTouchCaptureActive] = useState(false);
  const [facilityDayHours, setFacilityDayHours] = useState<FacilityDayHours | null>(null);
  const [loadError, setLoadError] = useState<GridLoadError | null>(null);
  /** Same payload as dragSelection, updated synchronously — RN can fire parent onTouchEnd before state from onTouchStart commits. */
  const dragSelectionRef = useRef<DragSelection | null>(null);
  /** The touch in progress on a free cell. `moved` means it turned into a scroll, so it can no longer tap or arm. */
  const touchRef = useRef<{
    pageX: number;
    pageY: number;
    /** Where in the start cell the finger landed, so rows flip as the finger crosses cell edges. */
    offsetY: number;
    courtIndex: number;
    startRow: number;
    startedAt: number;
    moved: boolean;
  } | null>(null);
  const bookedTouchStartRef = useRef<{
    pageX: number;
    pageY: number;
    bookingId: string | undefined;
    courtId: string;
  } | null>(null);
  /** Drag select only starts after a short hold so swipes still scroll naturally. */
  const dragArmedRef = useRef(false);
  const dragArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollLockedRef = useRef(false);
  const lastScrollAtRef = useRef(0);
  /**
   * The grid moves to the now line on its own only while a day is being positioned: from when it
   * loads (or the app comes back to the front) until the user first touches the grid. No time limit,
   * so a slow phone still lands on the line. After the first touch only "Now" moves it, so redraws
   * (a reload, the line creeping forward, a sideways swipe) never pull anyone back.
   */
  const autoPositionOpenRef = useRef(false);
  /** Only the newest move to the now line may scroll; older ones' pending retries are dropped. */
  const nowScrollRunRef = useRef(0);
  const closeAutoPosition = useCallback(() => {
    autoPositionOpenRef.current = false;
    nowScrollRunRef.current += 1;
  }, []);
  /** Where the hour rows start when they first appear, so they open on the now line instead of jumping to it. */
  const initialOffsetRef = useRef<{ x: number; y: number } | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  const courtScrollRef = useRef<ScrollView>(null);
  /** Horizontal offset of the court strip; drives the pinned header row natively so it never lags. */
  const scrollX = useRef(new Animated.Value(0)).current;
  const headerTranslateX = useMemo(() => Animated.multiply(scrollX, -1), [scrollX]);
  const onCourtStripScroll = useMemo(
    () =>
      Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], {
        useNativeDriver: true,
        listener: () => {
          lastScrollAtRef.current = Date.now();
        },
      }),
    [scrollX]
  );
  const fetchRequestIdRef = useRef(0);
  const selectedYmd = useMemo(() => normalizeYmd(selectedDate) ?? selectedDate, [selectedDate]);

  const openCourtData = useMemo(() => courtData.filter((d) => d.isOpen), [courtData]);

  /** Facility + per-court bounds so the grid never ends before published operating hours (courts can lag by one slot). */
  const mergedScheduleBounds = useMemo(() => {
    if (facilityDayHours && !facilityDayHours.isOpen) return null;

    const courtOpens = openCourtData
      .map((d) => parseTimeToMinutesSafe(d.operatingHours?.open))
      .filter((v): v is number => v !== null);
    const courtCloses = openCourtData
      .map((d) => parseTimeToMinutesSafe(d.operatingHours?.close))
      .filter((v): v is number => v !== null);
    const courtOpenMin = courtOpens.length ? Math.min(...courtOpens) : null;
    const courtCloseMax = courtCloses.length ? Math.max(...courtCloses) : null;

    const fo = facilityDayHours ? parseTimeToMinutesSafe(facilityDayHours.open) : null;
    const fc = facilityDayHours ? parseTimeToMinutesSafe(facilityDayHours.close) : null;

    const openMinutes =
      fo !== null && courtOpenMin !== null ? Math.max(fo, courtOpenMin) : (fo ?? courtOpenMin);
    const closeMinutes =
      fc !== null && courtCloseMax !== null ? Math.max(fc, courtCloseMax) : (fc ?? courtCloseMax);

    if (openMinutes === null || closeMinutes === null || closeMinutes <= openMinutes) return null;
    return { openMinutes, closeMinutes };
  }, [facilityDayHours, openCourtData]);

  const timeRows = useMemo(() => {
    if (!mergedScheduleBounds) return [];
    const { openMinutes, closeMinutes } = mergedScheduleBounds;
    const rows: string[] = [];
    let minutes = openMinutes;
    while (minutes < closeMinutes) {
      rows.push(
        `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
      );
      minutes += slotStepMinutes;
    }
    return rows;
  }, [mergedScheduleBounds, slotStepMinutes]);

  const mergedCloseHHMM = useMemo(() => {
    if (!mergedScheduleBounds) return null;
    const m = mergedScheduleBounds.closeMinutes;
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }, [mergedScheduleBounds]);

  /** No gutter: the single 1px column divider is drawn inside each column's box (borders are inset in RN) */
  const COURT_COLUMN_GUTTER = 0;
  const courtTrackWidth = SCREEN_WIDTH - TIME_LABEL_WIDTH;
  const courtColumnWidth =
    (courtTrackWidth - COURT_COLUMN_GUTTER * (COURTS_VISIBLE - 1)) / COURTS_VISIBLE;
  /** Blank columns that square off the grid when the club has fewer courts than fit. */
  const fillerColumnCount = Math.max(0, COURTS_VISIBLE - courts.length);
  const courtStripWidth = (courts.length + fillerColumnCount) * courtColumnWidth;
  const canScrollCourts = courts.length > COURTS_VISIBLE;

  // The strip remounts at x=0 whenever the grid reloads or the court list changes.
  const courtIdsKey = useMemo(() => courts.map((c) => c.id).join(','), [courts]);
  useEffect(() => {
    scrollX.setValue(0);
    courtScrollRef.current?.scrollTo?.({ x: 0, animated: false });
  }, [loading, courtIdsKey, scrollX]);

  useEffect(() => {
    console.log('[book-grid] selectedDate prop', selectedDate);
  }, [selectedDate]);

  // Fetch availability for all courts on selected date
  // Peak-hour windows per court (GET /court-config/:id/schedule), fetched once per court like web.
  const scheduleCacheRef = useRef<Map<string, Array<Record<string, unknown>>>>(new Map());
  const [scheduleByCourt, setScheduleByCourt] = useState<Record<string, Array<Record<string, unknown>>>>({});
  const selectedDayOfWeek = useMemo(() => new Date(`${selectedDate}T00:00:00`).getDay(), [selectedDate]);

  const fetchAvailability = useCallback(async (options?: { background?: boolean }) => {
    const background = options?.background === true;
    const requestId = ++fetchRequestIdRef.current;

    // Non-critical, cached: peak windows only tint cells.
    void (async () => {
      const missing = courts.filter((c: any) => c?.id && !scheduleCacheRef.current.has(c.id));
      if (missing.length === 0) return;
      await Promise.all(
        missing.map(async (c: any) => {
          const res = await api.get(`/api/court-config/${c.id}/schedule`);
          const rows = res.success ? ((res.data as any)?.schedule ?? (res.data as any)?.data?.schedule) : null;
          scheduleCacheRef.current.set(c.id, Array.isArray(rows) ? rows : []);
        })
      );
      setScheduleByCourt(Object.fromEntries(scheduleCacheRef.current));
    })();

    if (courts.length === 0) {
      if (requestId !== fetchRequestIdRef.current) return;
      setCourtData([]);
      setFacilityDayHours(null);
      setLoadError(null);
      if (!background && !courtsLoading) {
        setLoading(false);
      }
      return;
    }

    if (!background) {
      setLoading(true);
      setLoadError(null);
    }

    console.log('[book-grid] fetch day view', {
      selectedDate,
      facilityId,
      bookingsUrl: `/api/bookings/facility/${facilityId}?date=${selectedDate}`,
      configUrl: `/api/court-config/facility/${facilityId}?date=${selectedDate}`,
      courtCount: courts.length,
    });

    // Blackouts are non-critical: a failed fetch just leaves the grid without them (web does the same).
    const [bookingsRes, configRes, facilityRes, blackoutsRes] = await Promise.all([
      api.get(`/api/bookings/facility/${facilityId}?date=${selectedDate}`),
      api.get(`/api/court-config/facility/${facilityId}?date=${selectedDate}`),
      api.get(`/api/facilities/${facilityId}`),
      api.get(`/api/court-config/facility/${facilityId}/blackouts?startDate=${selectedDate}&endDate=${selectedDate}&includeExpired=true`),
    ]);

    console.log('[book-grid] day endpoints response', {
      bookingsSuccess: bookingsRes.success,
      bookingsErrorCategory: bookingsRes.errorCategory,
      bookingsError: bookingsRes.error,
      configSuccess: configRes.success,
      configErrorCategory: configRes.errorCategory,
      configError: configRes.error,
      facilitySuccess: facilityRes.success,
      facilityErrorCategory: facilityRes.errorCategory,
      facilityError: facilityRes.error,
      background,
    });

    if (!bookingsRes.success || !configRes.success) {
      if (requestId !== fetchRequestIdRef.current) return;

      if (background) {
        console.log('[book-grid] background refresh failed; keeping existing grid data', {
          bookingsErrorCategory: bookingsRes.errorCategory,
          configErrorCategory: configRes.errorCategory,
        });
        return;
      }

      const criticalFailure = !bookingsRes.success ? bookingsRes : configRes;
      setCourtData([]);
      setFacilityDayHours(null);
      setLoadError(
        toGridLoadError(
          criticalFailure,
          criticalFailure.errorCategory === 'offline'
            ? 'You are offline'
            : 'Could not load booking availability'
        )
      );
      setLoading(false);
      return;
    }

    const dateObj = new Date(`${selectedDate}T00:00:00`);
    const dayIndex = dateObj.getDay();
    const facility = facilityRes.success
      ? ((facilityRes.data as any)?.facility || facilityRes.data || null)
      : null;
    const facilityOperatingHours = facility?.operatingHours || facility?.operating_hours || null;
    const dayConfig = getFacilityDayConfig(facilityOperatingHours, dayIndex);
    if (requestId !== fetchRequestIdRef.current) return;
    setFacilityDayHours(parseDayConfigBounds(dayConfig));

    const bookingsList = bookingsRes.success
      ? (Array.isArray((bookingsRes.data as any)?.bookings) ? (bookingsRes.data as any).bookings : [])
      : [];
    const bookingsByCourtId = new Map<string, Booking[]>();
    const courtById = new Map<string, any>();
    courts.forEach((c: any) => courtById.set(c.id, c));
    const parentToChildren = new Map<string, string[]>();
    courts.forEach((c: any) => {
      if (c?.parentCourtId) {
        const existing = parentToChildren.get(c.parentCourtId) || [];
        existing.push(c.id);
        parentToChildren.set(c.parentCourtId, existing);
      }
    });
    bookingsList.forEach((b: any) => {
      const sourceCourtId = b.courtId || b.court_id;
      if (!sourceCourtId) return;
      const normalized: Booking = {
        id: b.id || b.bookingId,
        userId: b.userId || b.user_id,
        courtId: sourceCourtId,
        bookingDate: b.bookingDate || b.booking_date || selectedDate,
        startTime: b.startTime || b.start_time || '',
        endTime: b.endTime || b.end_time || '',
        userName: b.userName || b.user_name || '',
        walkInName: b.walkInName || b.walk_in_name || '',
        notes: b.notes || '',
        durationMinutes: b.durationMinutes ?? b.duration_minutes,
        bookingType: b.bookingType || b.booking_type || '',
      };
      const existing = bookingsByCourtId.get(sourceCourtId) || [];
      existing.push(normalized);
      bookingsByCourtId.set(sourceCourtId, existing);

      // Mirror web behavior for split courts:
      // - booking parent blocks all children
      // - booking child blocks parent + siblings
      const sourceCourt = courtById.get(sourceCourtId);
      const relatedCourtIds = new Set<string>();
      const children = parentToChildren.get(sourceCourtId) || [];
      children.forEach((id) => relatedCourtIds.add(id));
      if (sourceCourt?.parentCourtId) {
        relatedCourtIds.add(sourceCourt.parentCourtId);
        const siblings = parentToChildren.get(sourceCourt.parentCourtId) || [];
        siblings.forEach((id) => {
          if (id !== sourceCourtId) relatedCourtIds.add(id);
        });
      }

      for (const relatedCourtId of relatedCourtIds) {
        const existingRelated = bookingsByCourtId.get(relatedCourtId) || [];
        const conflictAlreadyPresent = existingRelated.some((rb) =>
          bookingsOverlap(rb.startTime, rb.endTime, normalized.startTime, normalized.endTime)
        );
        if (conflictAlreadyPresent) continue;
        existingRelated.push({
          id: `${normalized.id || 'booking'}-blocked-${relatedCourtId}`,
          courtId: relatedCourtId,
          bookingDate: normalized.bookingDate,
          startTime: normalized.startTime,
          endTime: normalized.endTime,
          userName: `Blocked (${sourceCourt?.name || 'Related court'})`,
          durationMinutes: normalized.durationMinutes,
          bookingType: 'blocked',
        });
        bookingsByCourtId.set(relatedCourtId, existingRelated);
      }
    });

    // Maintenance blackouts render as blocked ranges on each affected court.
    const blackoutList = blackoutsRes.success
      ? (Array.isArray((blackoutsRes.data as any)?.blackouts) ? (blackoutsRes.data as any).blackouts : [])
      : [];
    for (const range of blackoutsToBlockedRanges(blackoutList, selectedDate, courts.map((c: any) => c.id))) {
      const existing = bookingsByCourtId.get(range.courtId) || [];
      // The blackout takes the slots (it goes first); a reservation it covers stays visible, greyed out.
      existing.forEach((b) => {
        if (b.bookingType !== 'blocked' && bookingsOverlap(b.startTime, b.endTime, range.startTime, range.endTime)) {
          b.underBlackout = true;
        }
      });
      existing.unshift({
        id: `${range.blackoutId}-blackout-${range.courtId}`,
        courtId: range.courtId,
        bookingDate: selectedDate,
        startTime: range.startTime,
        endTime: range.endTime,
        userName: range.label,
        bookingType: 'blocked',
        blockedLabel: range.label,
        blackoutReason: range.reason,
        isBlackout: true,
      });
      bookingsByCourtId.set(range.courtId, existing);
    }

    const configList = configRes.success
      ? (Array.isArray((configRes.data as any)?.courtConfigs) ? (configRes.data as any).courtConfigs : [])
      : [];
    const configByCourtId = new Map<string, any>();
    configList.forEach((cfg: any) => configByCourtId.set(cfg.courtId, cfg));
    const openConfigList = configList.filter((cfg: any) => Boolean(cfg?.isOpen));
    const openFacilityStartMinutes = openConfigList
      .map((cfg: any) => parseTimeToMinutesSafe(cfg?.openTime))
      .filter((v: number | null): v is number => v !== null);
    const openFacilityEndMinutes = openConfigList
      .map((cfg: any) => parseTimeToMinutesSafe(cfg?.closeTime))
      .filter((v: number | null): v is number => v !== null);
    const facilityOpenTime =
      openFacilityStartMinutes.length > 0
        ? `${String(Math.floor(Math.min(...openFacilityStartMinutes) / 60)).padStart(2, '0')}:${String(Math.min(...openFacilityStartMinutes) % 60).padStart(2, '0')}`
        : '06:00';
    const facilityCloseTime =
      openFacilityEndMinutes.length > 0
        ? `${String(Math.floor(Math.max(...openFacilityEndMinutes) / 60)).padStart(2, '0')}:${String(Math.max(...openFacilityEndMinutes) % 60).padStart(2, '0')}`
        : '22:00';

    let step = DEFAULT_SLOT_MINUTES;
    for (const cfg of configList) {
      const raw = cfg?.slotDuration ?? cfg?.slot_duration;
      const d = typeof raw === 'number' ? raw : parseInt(String(raw || ''), 10);
      if (Number.isFinite(d) && d > 0) {
        step = d;
        break;
      }
    }
    setSlotStepMinutes(step);

    const results = courts.map((court) => {
      const config = configByCourtId.get(court.id);
      const isOpen = config ? Boolean(config.isOpen) : openConfigList.length > 0;
      return {
        courtId: court.id,
        courtName: court.name,
        isOpen,
        operatingHours: {
          open: config?.openTime || facilityOpenTime,
          close: config?.closeTime || facilityCloseTime,
        },
        bookings: bookingsByCourtId.get(court.id) || [],
      };
    });

    if (requestId !== fetchRequestIdRef.current) return;
    setCourtData(results);
    setLoadError(null);
    if (!background) {
      setLoading(false);
    }
  }, [courts, courtsLoading, selectedDate, facilityId]);

  useEffect(() => {
    void fetchAvailability();
  }, [fetchAvailability]);

  // Parent just made, changed or cancelled a booking: show it right away.
  useEffect(() => {
    if (refreshKey === 0) return;
    void fetchAvailability({ background: true });
  }, [refreshKey]);

  useEffect(() => {
    return () => {
      if (dragArmTimerRef.current) clearTimeout(dragArmTimerRef.current);
      onInteractionLockChange?.(false);
    };
  }, [onInteractionLockChange]);

  // No timed refresh (the website has none either): a full redraw mid-scroll stutters on slower
  // Android phones. Reload in place when the member comes back to the app or to this tab instead;
  // the server still rejects a slot someone else took in the meantime.
  const fetchAvailabilityRef = useRef(fetchAvailability);
  fetchAvailabilityRef.current = fetchAvailability;
  const selectedYmdRef = useRef(selectedYmd);
  selectedYmdRef.current = selectedYmd;
  /** Assigned once scrollToCurrentTime is defined below. */
  const scrollToCurrentTimeRef = useRef<((options?: { reliable?: boolean }) => void) | null>(null);
  useEffect(() => {
    let lastState: AppStateStatus = AppState.currentState;
    const sub = AppState.addEventListener('change', (next) => {
      if (lastState.match(/inactive|background/) && next === 'active') {
        void fetchAvailabilityRef.current({ background: true });
        // Opening the app on today's calendar goes back to the now line, like a fresh start.
        if (selectedYmdRef.current === localTodayYmd()) {
          autoPositionOpenRef.current = true;
          scrollToCurrentTimeRef.current?.({ reliable: true });
        }
      }
      lastState = next;
    });
    return () => sub.remove();
  }, []);
  const focusedOnceRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      // The first focus is the mount, which already loads the day.
      if (!focusedOnceRef.current) {
        focusedOnceRef.current = true;
        return;
      }
      void fetchAvailabilityRef.current({ background: true });
    }, [])
  );

  /**
   * Vertical size of the time column (one row per slot). Used for scroll math and iOS content height.
   */
  const gridContentHeight = useMemo(() => timeRows.length * ROW_HEIGHT, [timeRows.length]);

  /**
   * Fixed viewport for the day grid. On iOS, a nested vertical ScrollView with only minHeight often
   * expands to full content height inside Book's outer ScrollView — then there is nothing to scroll
   * internally and scrollTo is a no-op. Hard-cap height so the grid always scrolls inside this box.
   * The cap is whatever room is left down to the bottom of the screen, so the most hours show.
   */
  const gridViewportHeight = useMemo(() => {
    const cap =
      availableHeight != null && gridViewportTop != null
        ? Math.max(MIN_GRID_VIEWPORT_HEIGHT, availableHeight - gridViewportTop)
        : SCREEN_HEIGHT * 0.52;
    return Math.min(gridContentHeight, cap);
  }, [availableHeight, gridContentHeight, gridViewportTop]);
  /** The rows wait for the real height, so they never appear at the fallback size and then resize. */
  const gridViewportMeasured = availableHeight == null || gridViewportTop != null;

  const formatTimeLabel = (time: string) => {
    const [h, m] = time.split(':').map(Number);
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return m === 0 ? `${h12} ${ampm}` : `${h12}:${String(m).padStart(2, '0')}`;
  };

  const formatFullTime = (time: string) => {
    const [h, m] = time.split(':').map(Number);
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
  };

  const currentTimeIndicatorY = useMemo(() => {
    const now = new Date();
    const today = localTodayYmd();
    if (selectedYmd !== today || timeRows.length === 0) return null;
    const firstRowMinutes = parseTimeToMinutesSafe(timeRows[0]);
    if (firstRowMinutes === null) return null;
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const deltaMinutes = nowMinutes - firstRowMinutes;
    if (deltaMinutes < 0) return null;
    const y = (deltaMinutes / slotStepMinutes) * ROW_HEIGHT;
    const maxY = Math.max(0, timeRows.length * ROW_HEIGHT - 1);
    if (y > maxY) return null;
    return y;
  }, [selectedYmd, timeRows, slotStepMinutes]);

  // Check if a time row is booked for a court
  const isBooked = (courtIndex: number, rowIndex: number): Booking | null => {
    const data = courtData[courtIndex];
    if (!data) return null;
    const rowTime = timeRows[rowIndex];
    if (!rowTime) return null;
    const rowMinutes = parseTimeToMinutesSafe(rowTime);
    if (rowMinutes === null) return null;

    for (const b of data.bookings) {
      if (!b.startTime || !b.endTime) continue;
      const bStart = parseTimeToMinutesSafe(b.startTime);
      const bEnd = parseTimeToMinutesSafe(b.endTime);
      if (bStart === null || bEnd === null) continue;
      if (rowMinutes >= bStart && rowMinutes < bEnd) return b;
    }
    return null;
  };

  // A row is past only once its whole slot has elapsed (web does the same): the
  // 7:00–7:30 slot stays bookable at 7:05 and greys out at 7:30.
  const isPast = (rowIndex: number): boolean => {
    const now = new Date();
    const today = localTodayYmd();
    if (selectedYmd !== today) return selectedYmd < today;
    const rowTime = timeRows[rowIndex];
    if (!rowTime) return false;
    const rowMinutes = parseTimeToMinutesSafe(rowTime);
    if (rowMinutes === null) return false;
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    return nowMinutes >= rowMinutes + slotStepMinutes;
  };

  // Rows past the days-in-advance cutoff: nothing starting there can end in time.
  const isNotYetOpen = (rowIndex: number): boolean => {
    if (!lockedFromTime) return false;
    const rowMinutes = parseTimeToMinutesSafe(timeRows[rowIndex] ?? '');
    const lockMinutes = parseTimeToMinutesSafe(lockedFromTime);
    return rowMinutes !== null && lockMinutes !== null && rowMinutes >= lockMinutes;
  };

  /**
   * Freeze / release every ScrollView around the grid for a drag-select. Native props go first:
   * the state round-trip re-renders the whole grid, long enough for a ScrollView to steal the drag.
   */
  const setScrollLocked = useCallback(
    (locked: boolean) => {
      if (scrollLockedRef.current === locked) return;
      scrollLockedRef.current = locked;
      (scrollRef.current as any)?.setNativeProps?.({ scrollEnabled: !locked });
      (courtScrollRef.current as any)?.setNativeProps?.({ scrollEnabled: !locked && canScrollCourts });
      setTouchCaptureActive(locked);
      onInteractionLockChange?.(locked);
    },
    [canScrollCourts, onInteractionLockChange]
  );

  /** Offset that shows the now line (today) or the first bookable row. */
  const getNowScrollY = useCallback((): number => {
    const today = localTodayYmd();
    const rowIsPast = (rowIndex: number): boolean => {
      const now = new Date();
      if (selectedYmd !== today) return selectedYmd < today;
      const rowTime = timeRows[rowIndex];
      if (!rowTime) return false;
      const rowMinutes = parseTimeToMinutesSafe(rowTime);
      if (rowMinutes === null) return false;
      const h = Math.floor(rowMinutes / 60);
      const m = rowMinutes % 60;
      return h < now.getHours() || (h === now.getHours() && m <= now.getMinutes());
    };

    const maxOffset = Math.max(0, gridContentHeight - gridViewportHeight);
    const firstFutureRowIndex = timeRows.findIndex((_, rowIndex) => !rowIsPast(rowIndex));
    let scrollY: number;
    if (currentTimeIndicatorY !== null) {
      scrollY = currentTimeIndicatorY - NOW_LINE_LEAD;
    } else if (firstFutureRowIndex >= 0) {
      scrollY = (firstFutureRowIndex - 1) * ROW_HEIGHT;
    } else {
      scrollY = selectedYmd === today ? maxOffset : 0;
    }
    return Math.min(Math.max(0, scrollY), maxOffset);
  }, [selectedYmd, timeRows, currentTimeIndicatorY, gridViewportHeight, gridContentHeight]);
  const getNowScrollYRef = useRef(getNowScrollY);
  getNowScrollYRef.current = getNowScrollY;

  const scrollToCurrentTime = useCallback((options?: { fromUserTap?: boolean; reliable?: boolean }) => {
    if (loading || !scrollRef.current) return;
    if (timeRows.length === 0) return;

    // Only clear capture on explicit "Now" — onContentSizeChange also calls this handler,
    // and unconditional setState there fights layout and tests.
    if (options?.fromUserTap) {
      if (dragArmTimerRef.current) {
        clearTimeout(dragArmTimerRef.current);
        dragArmTimerRef.current = null;
      }
      dragArmedRef.current = false;
      touchRef.current = null;
      dragSelectionRef.current = null;
      setDragSelection(null);
      setScrollLocked(false);
    } else if (!autoPositionOpenRef.current) {
      return;
    }

    const run = ++nowScrollRunRef.current;
    const applyScroll = () => {
      // Dropped once a newer move starts or the user touches the grid. The offset is worked out now,
      // not when the retry was queued: retries holding offsets from before and after a resize used
      // to pull the grid back and forth as the calendar opened.
      if (run !== nowScrollRunRef.current) return;
      scrollRef.current?.scrollTo({
        x: 0,
        y: getNowScrollYRef.current(),
        animated: Boolean(options?.fromUserTap),
      });
    };

    // iOS: first scrollTo often runs before native contentSize is final (esp. after date change +
    // fetch). Immediate applyScroll no-ops; deferred retries + onContentSizeChange with reliable
    // fixes "stuck at top" on today.
    const useReliableTiming = Boolean(options?.fromUserTap || options?.reliable);
    if (useReliableTiming) {
      InteractionManager.runAfterInteractions(() => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            applyScroll();
            NOW_SCROLL_RETRY_MS.forEach((delay) => setTimeout(applyScroll, delay));
          });
        });
      });
    } else {
      applyScroll();
    }
  }, [loading, timeRows.length, setScrollLocked]);

  scrollToCurrentTimeRef.current = scrollToCurrentTime;

  const handleNowPress = useCallback(() => {
    const today = localTodayYmd();
    if (selectedYmd !== today && onRequestToday) {
      onRequestToday();
      return;
    }
    scrollToCurrentTime({ fromUserTap: true });
  }, [selectedYmd, onRequestToday, scrollToCurrentTime]);

  // Open the positioning window when a day finishes loading. Declared before the effect below so the
  // window is open by the time it runs.
  useEffect(() => {
    if (loading) return;
    autoPositionOpenRef.current = true;
  }, [loading, selectedYmd]);

  useEffect(() => {
    if (loading) return;
    const isToday = selectedYmd === localTodayYmd();
    const task = InteractionManager.runAfterInteractions(() => {
      requestAnimationFrame(() => {
        scrollToCurrentTime(isToday ? { reliable: true } : undefined);
      });
    });
    return () => task.cancel();
    // getNowScrollY changes when the target does (the grid resized, its rows changed): move there again.
  }, [loading, scrollToCurrentTime, getNowScrollY, selectedYmd]);

  // Get the row end time (next slot or closing)
  const getRowEndTime = useCallback(
    (rowIndex: number): string => {
      if (rowIndex + 1 < timeRows.length) return timeRows[rowIndex + 1]!;
      if (mergedCloseHHMM) return mergedCloseHHMM;
      const closeCandidates = openCourtData
        .map((d) => parseTimeToMinutesSafe(d.operatingHours?.close))
        .filter((v): v is number => v !== null);
      const closeMinutes = closeCandidates.length > 0 ? Math.max(...closeCandidates) : 21 * 60;
      return `${String(Math.floor(closeMinutes / 60)).padStart(2, '0')}:${String(closeMinutes % 60).padStart(2, '0')}`;
    },
    [timeRows, mergedCloseHHMM, openCourtData]
  );

  // Check if drag selection range has any bookings
  const selectionHasConflict = (sel: DragSelection): boolean => {
    const startRow = Math.min(sel.startRow, sel.endRow);
    const endRow = Math.max(sel.startRow, sel.endRow);
    for (let r = startRow; r <= endRow; r++) {
      if (isBooked(sel.courtIndex, r)) return true;
    }
    return false;
  };

  const handleBookedTouchStart = (court: Court, booking: Booking, pageX: number, pageY: number) => {
    bookedTouchStartRef.current = {
      pageX,
      pageY,
      bookingId: booking.id,
      courtId: court.id,
    };
  };

  const handleBookedTouchEnd = (court: Court, booking: Booking, e: GestureResponderEvent) => {
    const start = bookedTouchStartRef.current;
    bookedTouchStartRef.current = null;
    if (!start || start.courtId !== court.id || start.bookingId !== booking.id) return;

    const deltaX = e.nativeEvent.pageX - start.pageX;
    const deltaY = e.nativeEvent.pageY - start.pageY;
    const movedDistance = Math.hypot(deltaX, deltaY);
    if (movedDistance > BOOKED_SLOT_TAP_MAX_MOVEMENT_PX) return;

    onBookedSlotPress?.(court, booking);
  };

  const clearDragArmTimer = () => {
    if (dragArmTimerRef.current) {
      clearTimeout(dragArmTimerRef.current);
      dragArmTimerRef.current = null;
    }
  };

  /**
   * Touch on a free cell. Three outcomes:
   *  - lifts quickly without moving: a tap, books that slot;
   *  - moves before the hold arms: a scroll, the ScrollViews take it;
   *  - held still for DRAG_ARM_DELAY_MS: scrolling freezes and dragging extends the selection.
   */
  const handleTouchStart = (
    courtIndex: number,
    rowIndex: number,
    pageX: number,
    pageY: number,
    locationY: number
  ) => {
    clearDragArmTimer();
    dragArmedRef.current = false;
    touchRef.current = null;
    if (isPast(rowIndex) || isNotYetOpen(rowIndex) || isBooked(courtIndex, rowIndex)) return;

    const now = Date.now();
    const stoppingScroll = now - lastScrollAtRef.current < SCROLL_SETTLE_MS;
    touchRef.current = {
      pageX,
      pageY,
      offsetY: Math.max(0, Math.min(ROW_HEIGHT - 1, Number.isFinite(locationY) ? locationY : ROW_HEIGHT / 2)),
      courtIndex,
      startRow: rowIndex,
      startedAt: now,
      moved: stoppingScroll,
    };
    if (stoppingScroll) return;

    dragArmTimerRef.current = setTimeout(() => {
      dragArmTimerRef.current = null;
      const touch = touchRef.current;
      if (!touch || touch.moved || lastScrollAtRef.current > touch.startedAt) return;
      // Freeze scrolling now, while the finger is still, so the first drag pixel is ours.
      dragArmedRef.current = true;
      setScrollLocked(true);
      hapticLight();
      const nextSel: DragSelection = { courtIndex, startRow: rowIndex, endRow: rowIndex };
      dragSelectionRef.current = nextSel;
      setDragSelection(nextSel);
    }, DRAG_ARM_DELAY_MS);
  };

  const handleTouchMove = (pageX: number, pageY: number) => {
    const touch = touchRef.current;
    if (!touch) return;
    const deltaX = pageX - touch.pageX;
    const deltaY = pageY - touch.pageY;

    if (!dragArmedRef.current) {
      if (Math.abs(deltaX) > TOUCH_SLOP_PX || Math.abs(deltaY) > TOUCH_SLOP_PX) {
        touch.moved = true;
        clearDragArmTimer();
      }
      return;
    }

    const cur = dragSelectionRef.current;
    if (!cur) return;
    const rowOffset = Math.floor((touch.offsetY + deltaY) / ROW_HEIGHT);
    const nextRow = Math.max(0, Math.min(timeRows.length - 1, touch.startRow + rowOffset));
    if (nextRow !== cur.endRow) {
      const nextSel = { ...cur, endRow: nextRow };
      dragSelectionRef.current = nextSel;
      setDragSelection(nextSel);
    }
  };

  /** `commit` is false when the system cancelled the touch (a ScrollView took it): never book from that. */
  const handleTouchEnd = (commit = true) => {
    clearDragArmTimer();
    const touch = touchRef.current;
    const sel = dragSelectionRef.current;
    const armed = dragArmedRef.current;
    touchRef.current = null;
    dragSelectionRef.current = null;
    dragArmedRef.current = false;
    bookedTouchStartRef.current = null;
    if (armed || sel) setDragSelection(null);
    setScrollLocked(false);
    if (!commit || !touch) return;

    if (armed && sel) {
      if (!selectionHasConflict(sel)) {
        openSelectedRange(sel.courtIndex, Math.min(sel.startRow, sel.endRow), Math.max(sel.startRow, sel.endRow));
      }
      return;
    }
    // Quick tap: finger never travelled and nothing scrolled underneath it.
    if (!touch.moved && lastScrollAtRef.current <= touch.startedAt) {
      openSelectedRange(touch.courtIndex, touch.startRow, touch.startRow);
    }
  };

  const isSelected = (courtIndex: number, rowIndex: number): boolean => {
    if (!dragSelection || courtIndex !== dragSelection.courtIndex) return false;
    const startRow = Math.min(dragSelection.startRow, dragSelection.endRow);
    const endRow = Math.max(dragSelection.startRow, dragSelection.endRow);
    return rowIndex >= startRow && rowIndex <= endRow;
  };

  // A reservation on a blacked-out court, for the rows it covers
  const reservationUnderBlackout = (courtIndex: number, rowIndex: number): Booking | null => {
    const rowMinutes = parseTimeToMinutesSafe(timeRows[rowIndex]);
    if (rowMinutes === null) return null;
    for (const b of courtData[courtIndex]?.bookings ?? []) {
      if (!b.underBlackout) continue;
      const bStart = parseTimeToMinutesSafe(b.startTime);
      const bEnd = parseTimeToMinutesSafe(b.endTime);
      if (bStart === null || bEnd === null) continue;
      if (rowMinutes >= bStart && rowMinutes < bEnd) return b;
    }
    return null;
  };

  // Booking block: find first row of a booking to render the label
  const isBookingStart = (courtIndex: number, rowIndex: number): Booking | null => {
    const booking = isBooked(courtIndex, rowIndex);
    if (!booking) return null;
    // Check if previous row is same booking
    if (rowIndex > 0) {
      const prevBooking = isBooked(courtIndex, rowIndex - 1);
      if (prevBooking && prevBooking.startTime === booking.startTime) return null;
    }
    return booking;
  };

  // Get booking block height (number of rows)
  const getBookingRowSpan = (courtIndex: number, rowIndex: number, booking: Booking): number => {
    let span = 1;
    for (let r = rowIndex + 1; r < timeRows.length; r++) {
      const b = isBooked(courtIndex, r);
      if (b && b.startTime === booking.startTime) span++;
      else break;
    }
    return span;
  };

  const openSelectedRange = useCallback(
    (courtIndex: number, startRow: number, endRow: number) => {
      const court = courts[courtIndex];
      if (!court) return;

      const resolvedStartRow = Math.min(startRow, endRow);
      const resolvedEndRow = Math.max(startRow, endRow);
      const startHHMM = timeRows[resolvedStartRow]!;
      const startTime = startHHMM + ':00';

      // A single row means "tap", not a deliberate span: ask for the same
      // default length web's booking wizard uses. The booking screen clamps
      // this down to what the court actually has free, so a court with only
      // 30 minutes left still opens at 30 minutes.
      let endHHMM = getRowEndTime(resolvedEndRow);
      if (resolvedStartRow === resolvedEndRow) {
        const startMinutes = parseTimeToMinutesSafe(startHHMM);
        if (startMinutes !== null) {
          const target = startMinutes + DEFAULT_BOOKING_DURATION_MINUTES;
          endHHMM = `${String(Math.floor(target / 60)).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`;
        }
      }

      if (!bookingHintSeen) {
        setBookingHintSeen(true);
        AsyncStorage.setItem(BOOKING_HINT_SEEN_KEY, '1').catch(() => {});
      }
      void onBookingSelected(court, startTime, endHHMM + ':00');
    },
    [bookingHintSeen, courts, getRowEndTime, onBookingSelected, timeRows]
  );

  const openBookedSlotDetails = useCallback(
    (court: Court, booking: Booking) => {
      if (booking.bookingType === 'blocked') return;
      onBookedSlotPress?.(court, booking);
    },
    [onBookedSlotPress]
  );

  // Set once each time the hour rows appear, then left alone: a changed contentOffset would scroll the grid.
  const rowsShowing =
    !loading && !loadError && courts.length > 0 && timeRows.length > 0 && gridViewportMeasured;
  if (!rowsShowing) {
    initialOffsetRef.current = null;
  } else if (!initialOffsetRef.current) {
    initialOffsetRef.current = { x: 0, y: getNowScrollY() };
  }

  if (loading) {
    return <BookingSkeleton />;
  }

  if (loadError) {
    return (
      <EmptyState
        icon={loadError.icon}
        title={loadError.title}
        description={loadError.description}
        actionLabel="Try again"
        onAction={() => {
          void fetchAvailability();
        }}
      />
    );
  }

  if (courts.length === 0) {
    return (
      <EmptyState
        icon="tennisball-outline"
        title="No courts available"
        description="This club does not have any reservable courts available right now."
      />
    );
  }

  if (timeRows.length === 0) {
    return (
      <EmptyState
        icon="moon-outline"
        title="Facility is closed on this date"
        description="Choose another date to see court availability."
      />
    );
  }

  return (
    <View style={styles.container}>
      {/* Court headers: pinned above the grid, slid sideways in step with the court strip */}
      <View style={styles.headerRow}>
        {/* "Now" sits in the corner above the time column */}
        <View style={[styles.timeLabel, styles.timeLabelHeaderSpacer, styles.nowCorner]}>
          <TouchableOpacity
            style={styles.nowButton}
            hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
            onPress={handleNowPress}
            accessibilityRole="button"
            accessibilityLabel="Scroll to current time"
          >
            <Text style={styles.nowButtonText} numberOfLines={1} maxFontSizeMultiplier={1}>Now</Text>
          </TouchableOpacity>
        </View>
        <View style={styles.headerClip}>
          <Animated.View
            style={[styles.headerStrip, { width: courtStripWidth, transform: [{ translateX: headerTranslateX }] }]}
          >
            {courts.map((court, courtIndex) => (
              <View
                key={court.id}
                style={[
                  styles.courtHeader,
                  { width: courtColumnWidth, marginLeft: courtIndex > 0 ? COURT_COLUMN_GUTTER : 0 },
                  courtIndex > 0 && styles.courtColumnDividerLeft,
                ]}
              >
                <Text style={styles.courtHeaderText} numberOfLines={1}>{court.name}</Text>
                <Text style={styles.courtHeaderMeta}>
                  {formatCourtCalendarSubtitle({
                    typeLabel: court.courtType || 'Tennis',
                    surfaceType: court.surfaceType,
                    isWalkUp: court.isWalkUp,
                  })}
                </Text>
              </View>
            ))}
            {Array.from({ length: fillerColumnCount }).map((_, idx) => (
              <View
                key={`header-empty-${idx}`}
                style={[
                  styles.courtHeader,
                  { width: courtColumnWidth, marginLeft: COURT_COLUMN_GUTTER },
                  courts.length + idx > 0 && styles.courtColumnDividerLeft,
                ]}
              />
            ))}
          </Animated.View>
        </View>
      </View>

      {/* Fixed-height wrapper: iOS nested ScrollView must not grow to full content or scrollTo does nothing */}
      <View
        style={[styles.gridScrollViewport, { height: gridViewportHeight }]}
        onLayout={(e) => setGridViewportTop(e.nativeEvent.layout.y)}
      >
        {rowsShowing && (
        <ScrollView
          ref={scrollRef}
          style={styles.gridScrollFill}
          contentOffset={initialOffsetRef.current ?? undefined}
          showsVerticalScrollIndicator={false}
          onContentSizeChange={() =>
            scrollToCurrentTime(selectedYmd === localTodayYmd() ? { reliable: true } : undefined)
          }
          onScroll={() => {
            lastScrollAtRef.current = Date.now();
          }}
          onTouchStart={closeAutoPosition}
          onScrollBeginDrag={closeAutoPosition}
          scrollEventThrottle={16}
          onTouchEnd={() => handleTouchEnd()}
          onTouchCancel={() => handleTouchEnd(false)}
          // No rubber-banding: at the first/last row the drag carries on into the page's own scroll.
          bounces={false}
          overScrollMode="never"
          nestedScrollEnabled
          scrollEnabled={!touchCaptureActive}
          removeClippedSubviews={false}
        >
          <View style={[styles.gridBody, { height: gridContentHeight }]}>
            {/* Time column: scrolls with the rows, stays put when the courts slide sideways */}
            <View>
              {timeRows.map((time, rowIndex) => {
                const past = isPast(rowIndex) || isNotYetOpen(rowIndex);
                return (
                  <View key={time} style={[styles.timeLabel, styles.timeLabelGrid, styles.timeLabelRow]}>
                    {/* One line at any text size: the 46pt column wraps "10:30" past about 1.35x */}
                    <Text
                      style={[styles.timeLabelText, past && styles.pastText]}
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      minimumFontScale={0.7}
                      maxFontSizeMultiplier={ChromeMaxFontScale}
                    >
                      {formatTimeLabel(time)}
                    </Text>
                  </View>
                );
              })}
            </View>

            {/* Court strip: every court side by side, snapping column by column */}
            <Animated.ScrollView
              ref={courtScrollRef as any}
              horizontal
              showsHorizontalScrollIndicator={false}
              style={[styles.courtStripScroll, { height: gridContentHeight }]}
              snapToInterval={courtColumnWidth}
              snapToAlignment="start"
              decelerationRate="fast"
              onScroll={onCourtStripScroll}
              onScrollBeginDrag={closeAutoPosition}
              scrollEventThrottle={16}
              nestedScrollEnabled
              scrollEnabled={!touchCaptureActive && canScrollCourts}
            >
              <View style={{ width: courtStripWidth, height: gridContentHeight }}>
                {timeRows.map((time, rowIndex) => {
                  const actuallyPast = isPast(rowIndex);
                  const notYetOpen = !actuallyPast && isNotYetOpen(rowIndex);
                  // Not-yet-open rows look and behave like past rows (greyed, not bookable).
                  const past = actuallyPast || notYetOpen;

                  // A greyed-out reservation that starts above its blackout still draws over it.
                  const startsCoveredReservation = courts.some((_, courtIndex) => {
                    const covered = reservationUnderBlackout(courtIndex, rowIndex);
                    return !!covered && (rowIndex === 0 || reservationUnderBlackout(courtIndex, rowIndex - 1) !== covered);
                  });

                  return (
                    <View key={time} style={[styles.row, startsCoveredReservation && styles.rowAboveBlackout]}>
                      {courts.map((court, courtIndex) => {
                        // On a blacked-out court the reservation still answers taps; the blackout draws underneath.
                        const coveredReservation = reservationUnderBlackout(courtIndex, rowIndex);
                        const booked = coveredReservation ?? isBooked(courtIndex, rowIndex);
                        const isBlockedSlot = booked?.bookingType === 'blocked';
                        const selected = isSelected(courtIndex, rowIndex);
                        const slotStart = isBookingStart(courtIndex, rowIndex);
                        const bookingStart = slotStart?.underBlackout ? null : slotStart;
                        const span = bookingStart ? getBookingRowSpan(courtIndex, rowIndex, bookingStart) : 0;
                        const coveredStart =
                          coveredReservation &&
                          (rowIndex === 0 || reservationUnderBlackout(courtIndex, rowIndex - 1) !== coveredReservation)
                            ? coveredReservation
                            : null;
                        let coveredSpan = coveredStart ? 1 : 0;
                        while (coveredStart && reservationUnderBlackout(courtIndex, rowIndex + coveredSpan) === coveredStart) {
                          coveredSpan++;
                        }
                        const fullTimeLabel = formatFullTime(time + ':00');
                        const cellDisabled = isBlockedSlot || (past && !booked);
                        const accessibilityLabel = booked
                          ? isBlockedSlot
                            ? booked.isBlackout
                              ? `${court.name} at ${fullTimeLabel}. Blacked out: ${booked.blockedLabel || 'Blackout'}${booked.blackoutReason ? `, ${booked.blackoutReason}` : ''}.`
                              : `${court.name} at ${fullTimeLabel}. Unavailable because a related court is booked.`
                            : `${court.name} at ${fullTimeLabel}. Booked ${bookingStart?.bookingType || booked.bookingType || 'reservation'} from ${formatFullTime(booked.startTime)} to ${formatFullTime(booked.endTime)}.${coveredReservation ? ' Court blacked out.' : ''}`
                          : notYetOpen
                            ? `${court.name} at ${fullTimeLabel}. Not open for booking yet.`
                          : past
                            ? `${court.name} at ${fullTimeLabel}. Past time slot.`
                            : `${court.name} at ${fullTimeLabel}. Available to book.`;
                        const accessibilityHint = booked
                          ? isBlockedSlot
                            ? 'This slot is unavailable.'
                            : 'Double tap to view booking details.'
                          : notYetOpen
                            ? 'This time opens for booking later, hour by hour.'
                          : past
                            ? 'Past time slots cannot be booked.'
                            : 'Double tap to book this time or long press and drag to select a longer booking.';

                        return (
                          <View
                            key={court.id}
                            style={[
                              styles.cell,
                              { width: courtColumnWidth, marginLeft: courtIndex > 0 ? COURT_COLUMN_GUTTER : 0 },
                              courtIndex > 0 && styles.courtColumnDividerLeft,
                              !booked && !past && isPeakSlot(scheduleByCourt[court.id], selectedDayOfWeek, timeRows[rowIndex] ?? '') && styles.cellPeak,
                              past && styles.cellPast,
                              booked && styles.cellBooked,
                              isBlockedSlot && styles.cellBlocked,
                              selected && styles.cellSelected,
                              selected && dragSelection && selectionHasConflict(dragSelection) && styles.cellConflict,
                            ]}
                            accessible
                            accessibilityRole="button"
                            accessibilityLabel={accessibilityLabel}
                            accessibilityHint={accessibilityHint}
                            accessibilityState={{ disabled: cellDisabled, selected }}
                            accessibilityActions={
                              cellDisabled
                                ? undefined
                                : [
                                    {
                                      name: 'activate',
                                      label: booked ? 'View booking details' : 'Book this time slot',
                                    },
                                  ]
                            }
                            onAccessibilityAction={() => {
                              if (booked) {
                                openBookedSlotDetails(court, booked);
                                return;
                              }
                              openSelectedRange(courtIndex, rowIndex, rowIndex);
                            }}
                            onTouchStart={(e) => {
                              if (booked) {
                                if (booked.bookingType !== 'blocked') {
                                  handleBookedTouchStart(court, booked, e.nativeEvent.pageX, e.nativeEvent.pageY);
                                }
                                return;
                              }
                              handleTouchStart(
                                courtIndex,
                                rowIndex,
                                e.nativeEvent.pageX,
                                e.nativeEvent.pageY,
                                e.nativeEvent.locationY
                              );
                            }}
                            onTouchMove={(e) => handleTouchMove(e.nativeEvent.pageX, e.nativeEvent.pageY)}
                            onTouchEnd={(e) => {
                              if (booked) {
                                if (booked.bookingType === 'blocked') return;
                                handleBookedTouchEnd(court, booked, e);
                                return;
                              }
                              handleTouchEnd();
                            }}
                            onTouchCancel={() => handleTouchEnd(false)}
                          >
                            {bookingStart && (
                              <BookingBlock
                                booking={bookingStart}
                                kind={
                                  bookingStart.isBlackout
                                    ? 'blackout'
                                    : bookingStart.bookingType === 'blocked'
                                      ? 'blocked'
                                      : 'reservation'
                                }
                                width={courtColumnWidth - 2 * BOOKING_BLOCK_INSET_X}
                                height={span * ROW_HEIGHT - 2 * BOOKING_BLOCK_INSET_Y}
                              />
                            )}
                            {coveredStart && (
                              <BookingBlock
                                booking={coveredStart}
                                kind="underBlackout"
                                width={courtColumnWidth - 4 * BOOKING_BLOCK_INSET_X}
                                height={coveredSpan * ROW_HEIGHT - 2 * BOOKING_BLOCK_INSET_Y}
                              />
                            )}
                          </View>
                        );
                      })}

                      {Array.from({ length: fillerColumnCount }).map((_, idx) => (
                        <View
                          key={`empty-cell-${rowIndex}-${idx}`}
                          style={[
                            styles.cell,
                            { width: courtColumnWidth, marginLeft: COURT_COLUMN_GUTTER },
                            courts.length + idx > 0 && styles.courtColumnDividerLeft,
                          ]}
                        />
                      ))}
                    </View>
                  );
                })}
                {currentTimeIndicatorY !== null && (
                  <View
                    pointerEvents="none"
                    style={[styles.currentTimeLineWrap, { top: currentTimeIndicatorY, width: courtStripWidth }]}
                  >
                    <View style={styles.currentTimeDot} />
                    <View style={styles.currentTimeLine} />
                  </View>
                )}
              </View>
            </Animated.ScrollView>
          </View>
        </ScrollView>
        )}
        {/* Hint and drag preview float over the last rows instead of taking a row of their own. */}
        {!dragSelection && !bookingHintSeen && (
          <View style={styles.hint} pointerEvents="none">
            <Text style={styles.hintText}>Tap a time to book, or press and hold then drag for a longer slot</Text>
          </View>
        )}

        {/* Selection preview */}
        {dragSelection && !selectionHasConflict(dragSelection) && (
          <View style={styles.selectionPreview} pointerEvents="none">
            <Text style={styles.selectionPreviewText}>
              {courts[dragSelection.courtIndex]?.name} · {formatFullTime(timeRows[Math.min(dragSelection.startRow, dragSelection.endRow)] + ':00')} – {formatFullTime(getRowEndTime(Math.max(dragSelection.startRow, dragSelection.endRow)) + ':00')}
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignSelf: 'stretch',
  },
  loadingContainer: {
    padding: Spacing.xl,
    alignItems: 'center',
    gap: Spacing.sm,
  },
  loadingText: {
    fontSize: FontSize.sm,
    color: Colors.textMuted,
  },

  // Page indicator
  /** The time column is narrow; drop its side padding so "Now" fits on one line. */
  nowCorner: {
    paddingHorizontal: 0,
  },
  nowButton: {
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    borderColor: Palette.red600,
    backgroundColor: Palette.red100,
  },
  nowButtonText: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.bold,
    color: Palette.red700,
  },

  // Header
  headerRow: {
    flexDirection: 'row',
    backgroundColor: Colors.card,
    borderBottomWidth: 2,
    borderBottomColor: Colors.primary,
  },
  headerClip: {
    flex: 1,
    overflow: 'hidden',
  },
  headerStrip: {
    flexDirection: 'row',
  },
  courtHeader: {
    paddingVertical: Spacing.xs,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: BorderRadius.sm,
  },
  /** Single solid divider between court columns (cells draw no right border, so lines never double up) */
  courtColumnDividerLeft: {
    borderLeftWidth: 1,
    borderLeftColor: Colors.border,
  },
  timeLabelHeaderSpacer: {
    borderRightWidth: 1,
    borderRightColor: Colors.border,
  },
  timeLabelGrid: {
    borderRightWidth: 1,
    borderRightColor: Colors.border,
  },
  courtHeaderText: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.bold,
    color: Colors.text,
  },
  courtHeaderMeta: {
    fontSize: 10,
    color: Colors.textMuted,
    marginTop: 1,
  },

  gridScrollViewport: {
    alignSelf: 'stretch',
    maxWidth: '100%',
  },
  gridScrollFill: {
    flex: 1,
  },
  gridBody: {
    flexDirection: 'row',
  },
  courtStripScroll: {
    flex: 1,
  },
  /** Matches `row` so time labels line up with their cells. */
  timeLabelRow: {
    height: ROW_HEIGHT,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  row: {
    flexDirection: 'row',
    height: ROW_HEIGHT,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  rowAboveBlackout: {
    zIndex: 1,
  },
  timeLabel: {
    width: TIME_LABEL_WIDTH,
    justifyContent: 'center',
    paddingHorizontal: Spacing.xs,
    alignItems: 'center',
  },
  timeLabelText: {
    fontSize: 11,
    color: Colors.textSecondary,
    fontFamily: FontFamily.medium,
    textAlign: 'center',
  },
  pastText: {
    color: Colors.textMuted,
  },

  // Cells
  cell: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  // Past slots (web: bg-gray-100)
  cellPast: {
    backgroundColor: Colors.borderLight,
  },
  // Peak hours (web: bg-purple-50)
  cellPeak: {
    backgroundColor: Palette.purple50,
  },
  cellBooked: {
    backgroundColor: 'transparent',
  },
  cellBlocked: {
    backgroundColor: Palette.gray200,
  },
  cellSelected: {
    backgroundColor: Colors.primary + '25',
  },
  cellConflict: {
    backgroundColor: Colors.error + '20',
  },

  // Booking blocks — the web calendar block: rounded-lg, 1px type border, px-1.5 py-0.5,
  // text left-aligned from the top. Colors per type come from the shared booking type table.
  bookingBlock: {
    position: 'absolute',
    top: BOOKING_BLOCK_INSET_Y,
    left: BOOKING_BLOCK_INSET_X,
    right: BOOKING_BLOCK_INSET_X,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    paddingHorizontal: RESERVATION_BLOCK_TEXT.paddingX,
    paddingVertical: RESERVATION_BLOCK_TEXT.paddingY,
    overflow: 'hidden',
  },
  /** Only the name fits: center it vertically. */
  bookingBlockCompact: {
    justifyContent: 'center',
  },
  /** Web: shadow on reservations only, not blocked courts or blackouts. */
  bookingBlockRaised: {
    boxShadow: '0 10px 20px -10px rgba(15, 23, 42, 0.28)',
  },
  bookingBlockBlocked: {
    opacity: 0.7,
  },
  bookingBlockUnderBlackout: {
    left: 2 * BOOKING_BLOCK_INSET_X,
    right: 2 * BOOKING_BLOCK_INSET_X,
  },
  // Line heights are the web's leading-tight (1.25×) for name and type, and the body's 1.5× below.
  bookingBlockName: {
    fontSize: RESERVATION_BLOCK_TEXT.name.fontSize,
    lineHeight: RESERVATION_BLOCK_TEXT.name.fontSize * 1.25,
    fontFamily: FontFamily.semiBold,
  },
  bookingBlockType: {
    fontSize: RESERVATION_BLOCK_TEXT.type.fontSize,
    lineHeight: RESERVATION_BLOCK_TEXT.type.fontSize * 1.25,
    fontFamily: FontFamily.regular,
    opacity: RESERVATION_BLOCK_TEXT.type.opacity,
    marginTop: 2,
  },
  bookingBlockDurationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 2,
    minWidth: 0,
  },
  bookingBlockDuration: {
    fontSize: RESERVATION_BLOCK_TEXT.duration.fontSize,
    lineHeight: RESERVATION_BLOCK_TEXT.duration.fontSize * 1.5,
    fontFamily: FontFamily.regular,
    opacity: RESERVATION_BLOCK_TEXT.duration.opacity,
    flexShrink: 0,
  },
  bookingBlockBadge: {
    fontSize: RESERVATION_BLOCK_TEXT.duration.fontSize,
    lineHeight: RESERVATION_BLOCK_TEXT.duration.fontSize * 1.5,
    fontFamily: FontFamily.medium,
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden',
    backgroundColor: 'rgba(255, 255, 255, 0.5)',
    flexShrink: 1,
  },
  bookingBlockNotes: {
    fontSize: RESERVATION_BLOCK_TEXT.notes.fontSize,
    lineHeight: RESERVATION_BLOCK_TEXT.notes.fontSize * 1.5,
    fontFamily: FontFamily.regular,
    fontStyle: 'italic',
    opacity: RESERVATION_BLOCK_TEXT.notes.opacity,
    marginTop: 4,
  },

  // Hint
  hint: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    padding: Spacing.sm,
    backgroundColor: Colors.card,
    borderTopWidth: 1,
    borderTopColor: Colors.borderLight,
    alignItems: 'center',
  },
  hintText: {
    fontSize: FontSize.xs,
    color: Colors.textMuted,
    fontStyle: 'italic',
  },

  // Selection preview
  selectionPreview: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    padding: Spacing.sm,
    backgroundColor: Colors.primary + '15',
    borderTopWidth: 1,
    borderTopColor: Colors.primary,
    alignItems: 'center',
  },
  selectionPreviewText: {
    fontSize: FontSize.sm,
    color: Colors.primaryDark,
    fontFamily: FontFamily.semiBold,
  },
  currentTimeLineWrap: {
    position: 'absolute',
    left: 0,
    flexDirection: 'row',
    alignItems: 'center',
    zIndex: 5,
    elevation: 5,
  },
  currentTimeDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: Palette.red600,
    marginLeft: 2,
    marginRight: 4,
  },
  currentTimeLine: {
    flex: 1,
    height: 2,
    backgroundColor: Palette.red600,
  },
});
