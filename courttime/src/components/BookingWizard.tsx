import React, { useState, useEffect, useMemo } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from './ui/dialog';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Textarea } from './ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Checkbox } from './ui/checkbox';
import { Calendar, Clock, MapPin, Info, Repeat } from 'lucide-react';
import { RuleViolationDialog } from './RuleViolationDialog';
import { SplitPaymentPicker } from './SplitPaymentPicker';
import { BookForControl, type BookForMode } from './BookForControl';
import { CourtWaiverAcceptanceDialog, useCourtWaiverGate } from './CourtWaiverAcceptanceDialog';
import { useNotifications } from '../contexts/NotificationContext';
import {
  bookingWithDetailsToCalendarDetails,
  offerAddBookingToCalendar,
} from '../utils/bookingCalendar';
import { useAuth } from '../contexts/AuthContext';
import { useAppContext } from '../contexts/AppContext';
import { ballMachineApi, bookingApi, courtConfigApi, facilitiesApi } from '../api/client';
import {
  buildExistingBookingsMapByCourtName,
  type CourtAvailabilityData,
} from '../../shared/utils/courtAvailability';
import { toast } from 'sonner';
import { reservationTypesForBooking } from '../../shared/constants/reservationTypeConfig';
import { useFacilityReservationTypes } from '../hooks/useFacilityReservationTypes';
import { parseLocalDate } from '../utils/dateUtils';
import { checkBookingPeakHours } from '../utils/bookingPeakHours';
import { useBookingWindow } from './useBookingWindow';
import { confirmSkipRecurringConflicts } from '../utils/recurringConflicts';
import { expandWeeklyDates, normalizeWeekdays, singleDateRule, WEEKDAY_NAMES } from '../../shared/utils/recurrence';
import { courtBookingCheckoutUrls } from '../../shared/utils/courtBookingCheckoutUrls';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';
import { isPadelCourtType } from '../../shared/constants/courtTypes';
import { BallMachineAccessDialog } from './BallMachineAccessDialog';

interface RuleViolation {
  ruleCode: string;
  ruleName: string;
  message: string;
  severity: string;
}

interface RuleWarning {
  ruleCode: string;
  ruleName: string;
  message: string;
}

interface BookingWizardProps {
  isOpen: boolean;
  onClose: () => void;
  court: string;
  courtId: string;
  date: string;
  time: string;
  facility: string;
  facilityId: string;
  selectedSlots?: Array<{ court: string; courtId: string; time: string }>;
  onBookingCreated?: () => void;
}

/**
 * The `date` prop arrives as `YYYY-MM-DD`, an ISO datetime, or a display
 * string depending on which surface opened the wizard; normalize before it
 * reaches anything that expects a plain local date.
 */
function parseDateStr(dateStr: string): string {
  if (dateStr.match(/^\d{4}-\d{2}-\d{2}$/)) return dateStr;
  if (dateStr.includes('T')) return dateStr.split('T')[0];
  const parsed = new Date(dateStr + ' 12:00:00');
  return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
}

// Calendar grid cells are 30-minute slots; a drag selection's end time is the
// last selected cell's start plus this interval.
const CALENDAR_SLOT_MINUTES = 30;

// Used only until a facility/court's real operating hours load.
const DEFAULT_OPEN_MINUTES = 6 * 60;
const DEFAULT_CLOSE_MINUTES = 21 * 60;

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

function convertTo24Hour(time12h: string): string {
  const [t, period] = time12h.split(' ');
  let [hours, minutes] = t.split(':').map(Number);
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  return `${hours.toString().padStart(2, '0')}:${(minutes || 0).toString().padStart(2, '0')}:00`;
}

// Minutes-since-midnight for a "h:mm AM/PM" string — used for ordering/duration,
// independent of any particular slot list.
function timeSlotIndex(time12h: string): number {
  const [t, period] = time12h.split(' ');
  let [hours, minutes] = t.split(':').map(Number);
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  return hours * 60 + (minutes || 0);
}

function formatMinutesAs12h(totalMinutes: number): string {
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  const period = hour >= 12 ? 'PM' : 'AM';
  const displayHour = hour % 12 === 0 ? 12 : hour % 12;
  return `${displayHour}:${minute.toString().padStart(2, '0')} ${period}`;
}

function sortSlotsByTime<T extends { time: string }>(slots: T[]): T[] {
  return [...slots].sort((a, b) => timeSlotIndex(a.time) - timeSlotIndex(b.time));
}

function addMinutesTo12h(time12h: string, mins: number): string {
  const [t, period] = time12h.split(' ');
  let [hours, minutes] = t.split(':').map(Number);
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  const totalMins = ((hours * 60 + minutes + mins) % 1440 + 1440) % 1440;
  const newH = Math.floor(totalMins / 60);
  const newM = totalMins % 60;
  const newPeriod = newH >= 12 ? 'PM' : 'AM';
  const displayH = newH > 12 ? newH - 12 : newH === 0 ? 12 : newH;
  return `${displayH}:${newM.toString().padStart(2, '0')} ${newPeriod}`;
}

function durationMinutesBetween(start12h: string, end12h: string): number {
  const s = convertTo24Hour(start12h);
  const e = convertTo24Hour(end12h);
  const [sh, sm] = s.split(':').map(Number);
  const [eh, em] = e.split(':').map(Number);
  return (eh * 60 + em) - (sh * 60 + sm);
}

export function BookingWizard({ isOpen, onClose, court, courtId, date, time, facility, facilityId, selectedSlots, onBookingCreated }: BookingWizardProps) {
  const [startTime, setStartTime] = useState(time);
  const [endTime, setEndTime] = useState(() => {
    if (selectedSlots && selectedSlots.length > 1) {
      const sorted = sortSlotsByTime(selectedSlots);
      return addMinutesTo12h(sorted[sorted.length - 1].time, CALENDAR_SLOT_MINUTES);
    }
    return addMinutesTo12h(time, 120);
  });
  const [bookingType, setBookingType] = useState<string>('');
  const [notes, setNotes] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const courtWaiverGate = useCourtWaiverGate();
  const [ruleViolations, setRuleViolations] = useState<RuleViolation[]>([]);
  const [ruleWarnings, setRuleWarnings] = useState<RuleWarning[]>([]);
  const [isPrimeTime, setIsPrimeTime] = useState(false);
  const [advancedBooking, setAdvancedBooking] = useState(false);
  const [recurringDays, setRecurringDays] = useState<string[]>([]);
  const [recurringEndDate, setRecurringEndDate] = useState('');
  const { blockedMessageFor, lastOpenYmd } = useBookingWindow(isOpen ? facilityId : undefined);
  const [splitPayment, setSplitPayment] = useState(false);
  const [splitMembers, setSplitMembers] = useState<Array<{ userId: string; fullName: string }>>([]);
  const [bookForMode, setBookForMode] = useState<BookForMode>('self');
  const [bookForMemberId, setBookForMemberId] = useState<string | null>(null);
  const [bookForMemberLabel, setBookForMemberLabel] = useState<string | null>(null);
  const [bookForCustomName, setBookForCustomName] = useState('');
  const [facilityCourts, setFacilityCourts] = useState<
    Array<{
      id: string;
      name: string;
      status: string;
      courtType?: string;
      isWalkUp?: boolean;
      requirePayment?: boolean;
      bookingAmountCents?: number | null;
      billingMode?: 'hourly' | 'daily';
      dailyRateCents?: number | null;
      guestFeeCents?: number | null;
      ballMachineFeeCents?: number | null;
    }>
  >([]);
  const [guestCount, setGuestCount] = useState(0);
  const [guestNames, setGuestNames] = useState<string[]>([]);
  const [addBallMachine, setAddBallMachine] = useState(false);
  const [showBallMachineCode, setShowBallMachineCode] = useState(false);
  const [ballMachines, setBallMachines] = useState<
    Array<{ id: string; name: string; isActive: boolean; hourlyFeeCents: number | null; machineCount: number }>
  >([]);
  const [ballMachineActivePasses, setBallMachineActivePasses] = useState<Array<{ machineId: string | null }>>([]);
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(null);
  const [existingBookings, setExistingBookings] = useState<Record<string, Set<string>>>({});
  const [additionalCourtIds, setAdditionalCourtIds] = useState<string[]>([]);
  const { showToast, addNotification } = useNotifications();
  const { user } = useAuth();
  const { enabledFeatures } = useAppContext();
  const isAdmin = user?.userType === 'admin';
  const canUseRecurring = isAdmin || enabledFeatures.includes(FEATURE_FLAGS.PLAYER_RECURRING_BOOKINGS);
  const canBookAdditionalCourts = isAdmin || enabledFeatures.includes(FEATURE_FLAGS.PLAYER_MULTIPLE_COURTS);
  const canBookForOthers = isAdmin && enabledFeatures.includes(FEATURE_FLAGS.ADMIN_BOOK_FOR_OTHERS);
  const postPlaySettlement = enabledFeatures.includes(FEATURE_FLAGS.POST_PLAY_SETTLEMENT);
  const universityClubGuestFee = enabledFeatures.includes(FEATURE_FLAGS.UNIVERSITY_CLUB_GUEST_FEE);
  const ballMachineEnabled = enabledFeatures.includes(FEATURE_FLAGS.BALL_MACHINE);
  const splitCourtPaymentsEnabled = enabledFeatures.includes(FEATURE_FLAGS.SPLIT_COURT_PAYMENTS);
  // Deer Lake requires a type; other clubs may leave it blank.
  const deerLakeReservationTypes = enabledFeatures.includes(FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES);
  // The club's types (Court Management), or its flag defaults until they load.
  const facilityReservationTypes = useFacilityReservationTypes(facilityId, enabledFeatures);
  // Members only see the types open to everyone; admins get them all.
  const baseReservationTypeKeys = useMemo(
    () => reservationTypesForBooking(facilityReservationTypes.types, { isAdmin, courts: [] }).map((t) => t.key),
    [facilityReservationTypes, isAdmin],
  );
  /** Effective open/close window per court for the selected day (facility hours merged with any court override). */
  const [courtDayOperating, setCourtDayOperating] = useState<Record<string, CourtDayOperatingBounds>>({});

  // Fetch all courts for this facility when wizard opens
  useEffect(() => {
    if (isOpen && facilityId) {
      facilitiesApi.getCourts(facilityId).then(res => {
        if (res.success && res.data?.courts) {
          setFacilityCourts(res.data.courts.filter((c: any) => c.status === 'available' && !c.isWalkUp));
        }
      });
    }
  }, [isOpen, facilityId]);

  // Facility/court operating hours for the selected day — same endpoint the calendar
  // grid uses to gate which slots are selectable, so the Start/End Time pickers here
  // always match what the calendar shows.
  useEffect(() => {
    if (!isOpen || !facilityId || !date) {
      setCourtDayOperating({});
      return;
    }
    let cancelled = false;
    courtConfigApi.getFacilityDayOperating(facilityId, date).then((res: any) => {
      if (cancelled) return;
      if (res?.success && Array.isArray(res.data?.courtConfigs)) {
        const next: Record<string, CourtDayOperatingBounds> = {};
        res.data.courtConfigs.forEach((row: any) => {
          const openMin = parseApiTimeToMinutes(row.openTime);
          const closeMin = parseApiTimeToMinutes(row.closeTime);
          if (openMin === null || closeMin === null) return;
          next[row.courtId] = { isOpen: row.isOpen !== false, openMin, closeMin };
        });
        setCourtDayOperating(next);
      } else {
        setCourtDayOperating({});
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, facilityId, date]);

  // Which named machines this facility has configured, and any live passes —
  // a pass (exact-machine or all-machines) means the ball machine costs nothing.
  useEffect(() => {
    if (!isOpen || !facilityId || !ballMachineEnabled) {
      setBallMachines([]);
      setBallMachineActivePasses([]);
      return;
    }
    let cancelled = false;
    ballMachineApi
      .getStatus(facilityId)
      .then((res: any) => {
        if (cancelled) return;
        if (res?.success) {
          setBallMachines(Array.isArray(res.data?.machines) ? res.data.machines : []);
          setBallMachineActivePasses(Array.isArray(res.data?.activePasses) ? res.data.activePasses : []);
        } else {
          setBallMachines([]);
          setBallMachineActivePasses([]);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBallMachines([]);
          setBallMachineActivePasses([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, facilityId, ballMachineEnabled]);

  // 0 active machines: legacy facility, no picker. 1: auto-selected, no picker.
  // 2+: the member must choose; reset the selection if it no longer applies.
  const activeBallMachines = useMemo(() => ballMachines.filter((m) => m.isActive), [ballMachines]);
  useEffect(() => {
    if (activeBallMachines.length === 1) {
      setSelectedMachineId(activeBallMachines[0].id);
    } else if (!activeBallMachines.some((m) => m.id === selectedMachineId)) {
      setSelectedMachineId(null);
    }
  }, [activeBallMachines, selectedMachineId]);

  const selectedBallMachine = useMemo(
    () => activeBallMachines.find((m) => m.id === selectedMachineId) ?? null,
    [activeBallMachines, selectedMachineId]
  );

  const hasBallMachinePass = useMemo(() => {
    if (!selectedMachineId) return false;
    return ballMachineActivePasses.some((p) => p.machineId === selectedMachineId || p.machineId === null);
  }, [ballMachineActivePasses, selectedMachineId]);

  // Per-court availability (same API as mobile book flow)
  useEffect(() => {
    if (!isOpen || !facilityId || !date || facilityCourts.length === 0) return;
    let cancelled = false;

    (async () => {
      const byCourtId: Record<string, CourtAvailabilityData> = {};
      await Promise.all(
        facilityCourts.map(async (c) => {
          const res = await courtConfigApi.getAvailability(c.id, date);
          if (res.success && res.data) {
            byCourtId[c.id] = res.data as CourtAvailabilityData;
          }
        })
      );
      if (cancelled) return;
      setExistingBookings(
        buildExistingBookingsMapByCourtName(
          facilityCourts.map((c) => ({ id: c.id, name: c.name })),
          byCourtId
        )
      );
    })();

    return () => {
      cancelled = true;
    };
  }, [isOpen, facilityId, date, facilityCourts]);

  // Build the primary court set from drag selection
  const dragSelectedCourts = useMemo(() => {
    if (!selectedSlots || selectedSlots.length === 0) return [{ court, courtId }];
    const seen = new Map<string, string>();
    for (const slot of selectedSlots) {
      if (!seen.has(slot.courtId)) {
        seen.set(slot.courtId, slot.court);
      }
    }
    return Array.from(seen.entries()).map(([id, name]) => ({ court: name, courtId: id }));
  }, [selectedSlots, court, courtId]);

  // Merge drag-selected courts + manually checked additional courts
  const selectedCourts = useMemo(() => {
    const merged = new Map<string, string>();
    for (const c of dragSelectedCourts) {
      merged.set(c.courtId, c.court);
    }
    for (const id of additionalCourtIds) {
      if (!merged.has(id)) {
        const fc = facilityCourts.find(c => c.id === id);
        if (fc) merged.set(fc.id, fc.name);
      }
    }
    return Array.from(merged.entries()).map(([id, name]) => ({ court: name, courtId: id }));
  }, [dragSelectedCourts, additionalCourtIds, facilityCourts]);

  // Only types offered on every selected court (a type can be limited to
  // some courts; Deer Lake's tennis types stay off pickleball courts).
  const reservationTypeOptions = useMemo(
    () =>
      reservationTypesForBooking(facilityReservationTypes.types, {
        isAdmin,
        courts: selectedCourts.map((c) => ({
          id: c.courtId,
          courtType: facilityCourts.find((fc) => fc.id === c.courtId)?.courtType,
        })),
      }),
    [facilityReservationTypes, isAdmin, selectedCourts, facilityCourts],
  );
  const reservationTypeKeys = useMemo(() => reservationTypeOptions.map((t) => t.key), [reservationTypeOptions]);
  useEffect(() => {
    if (
      bookingType &&
      baseReservationTypeKeys.includes(bookingType) &&
      !reservationTypeKeys.includes(bookingType)
    ) {
      setBookingType('');
    }
  }, [baseReservationTypeKeys, reservationTypeKeys, bookingType]);

  // Open/close window every selected court is open for on this day — the intersection,
  // since one Start/End Time applies to all selected courts at once. Falls back to a
  // wide default while operating-hours data is still loading.
  const { slotStartMinutes, slotEndMinutes, boundsLoaded } = useMemo(() => {
    const bounds = selectedCourts
      .map((c) => courtDayOperating[c.courtId])
      .filter((b): b is CourtDayOperatingBounds => !!b && b.isOpen);
    if (bounds.length === 0) {
      return { slotStartMinutes: DEFAULT_OPEN_MINUTES, slotEndMinutes: DEFAULT_CLOSE_MINUTES, boundsLoaded: false };
    }
    const openMin = Math.max(...bounds.map((b) => b.openMin));
    const closeMin = Math.min(...bounds.map((b) => b.closeMin));
    if (openMin >= closeMin) {
      return { slotStartMinutes: DEFAULT_OPEN_MINUTES, slotEndMinutes: DEFAULT_CLOSE_MINUTES, boundsLoaded: false };
    }
    return { slotStartMinutes: openMin, slotEndMinutes: closeMin, boundsLoaded: true };
  }, [selectedCourts, courtDayOperating]);

  // All selectable 15-min time slots for the selected court(s)/day.
  const timeSlotOptions = useMemo(() => {
    const start = Math.ceil(slotStartMinutes / 15) * 15;
    const end = Math.floor(slotEndMinutes / 15) * 15;
    const slots: string[] = [];
    for (let m = start; m <= end; m += 15) {
      slots.push(formatMinutesAs12h(m));
    }
    return slots;
  }, [slotStartMinutes, slotEndMinutes]);

  const hasPaidCourt = useMemo(() => {
    return selectedCourts.some((c) => {
      const meta = facilityCourts.find((fc) => fc.id === c.courtId);
      if (!meta?.requirePayment) return false;
      return meta.billingMode === 'daily' ? Boolean(meta.dailyRateCents) : Boolean(meta.bookingAmountCents);
    });
  }, [selectedCourts, facilityCourts]);

  const primaryCourtGuestFeeCents = useMemo(() => {
    if (selectedCourts.length !== 1) return null;
    const meta = facilityCourts.find((fc) => fc.id === selectedCourts[0].courtId);
    return meta?.guestFeeCents ?? null;
  }, [selectedCourts, facilityCourts]);

  // Once the facility has named machines, pricing comes from the selected machine's
  // own hourly rate — not the court's field, which is the legacy fallback for a
  // facility that has never configured a named machine.
  const primaryCourtBallMachineFeeCents = useMemo(() => {
    if (selectedCourts.length !== 1) return null;
    if (activeBallMachines.length > 0) {
      return selectedBallMachine?.hourlyFeeCents ?? null;
    }
    const meta = facilityCourts.find((fc) => fc.id === selectedCourts[0].courtId);
    return meta?.ballMachineFeeCents ?? null;
  }, [selectedCourts, activeBallMachines, selectedBallMachine, facilityCourts]);

  // Reset form when modal opens
  useEffect(() => {
    if (isOpen) {
      if (selectedSlots && selectedSlots.length > 1) {
        const sorted = sortSlotsByTime(selectedSlots);
        setStartTime(sorted[0].time);
        setEndTime(addMinutesTo12h(sorted[sorted.length - 1].time, CALENDAR_SLOT_MINUTES));
      } else {
        setStartTime(time);
        setEndTime(addMinutesTo12h(time, 120));
      }
      setBookingType('');
      setNotes('');
      setRuleViolations([]);
      setRuleWarnings([]);
      setIsPrimeTime(false);
      setAdvancedBooking(false);
      setRecurringDays([]);
      setRecurringEndDate('');
      setAdditionalCourtIds([]);
      setGuestCount(0);
      setGuestNames([]);
      setAddBallMachine(false);
      setSelectedMachineId(null);
      setBookForMode('self');
      setBookForMemberId(null);
      setBookForMemberLabel(null);
      setBookForCustomName('');
    }
  }, [selectedSlots, isOpen, time]);

  // End time options: only times after the selected start time
  const endTimeOptions = useMemo(() => {
    const startIdx = timeSlotIndex(startTime);
    return timeSlotOptions.filter((slot) => timeSlotIndex(slot) > startIdx);
  }, [startTime, timeSlotOptions]);

  // The initial +120min guess (or a manually picked end time) can fall outside the
  // court's actual close time — especially near open/close. Snap back into the
  // bookable window so the Select always shows a valid, visible value. Gated on
  // boundsLoaded so this doesn't fire against the temporary 6am-9pm fallback while
  // real operating hours are still loading — otherwise a drag-selected end time
  // past 9pm gets clobbered to 9pm before the real (later) close time arrives, and
  // then never gets corrected back since 9pm remains a "valid" option once it does.
  useEffect(() => {
    if (!isOpen || !boundsLoaded || endTimeOptions.length === 0) return;
    if (endTimeOptions.includes(endTime)) return;
    setEndTime(endTimeOptions[endTimeOptions.length - 1]);
  }, [isOpen, boundsLoaded, endTime, endTimeOptions]);

  // Computed duration label
  const durationMins = useMemo(() => durationMinutesBetween(startTime, endTime), [startTime, endTime]);
  const durationLabel = useMemo(() => {
    if (durationMins <= 0) return '';
    const h = Math.floor(durationMins / 60);
    const m = durationMins % 60;
    if (h === 0) return `${m} min`;
    if (m === 0) return `${h} hr`;
    return `${h} hr ${m} min`;
  }, [durationMins]);

  const primaryCourtBillingMode = useMemo(() => {
    if (selectedCourts.length !== 1) return 'hourly' as const;
    const meta = facilityCourts.find((fc) => fc.id === selectedCourts[0].courtId);
    return meta?.billingMode === 'daily' ? ('daily' as const) : ('hourly' as const);
  }, [selectedCourts, facilityCourts]);

  // Per-hour rate for a single paid court; total scales with selected duration
  const primaryCourtHourlyRateCents = useMemo(() => {
    if (selectedCourts.length !== 1 || primaryCourtBillingMode !== 'hourly') return null;
    const meta = facilityCourts.find((fc) => fc.id === selectedCourts[0].courtId);
    return (meta?.requirePayment && meta?.bookingAmountCents) ? meta.bookingAmountCents : null;
  }, [selectedCourts, facilityCourts, primaryCourtBillingMode]);

  // Flat rate for a single paid court on daily billing; does not scale with duration.
  const primaryCourtDailyRateCents = useMemo(() => {
    if (selectedCourts.length !== 1 || primaryCourtBillingMode !== 'daily') return null;
    const meta = facilityCourts.find((fc) => fc.id === selectedCourts[0].courtId);
    return (meta?.requirePayment && meta?.dailyRateCents) ? meta.dailyRateCents : null;
  }, [selectedCourts, facilityCourts, primaryCourtBillingMode]);

  const courtTotalAmountCents = useMemo(() => {
    if (primaryCourtBillingMode === 'daily') return primaryCourtDailyRateCents;
    if (!primaryCourtHourlyRateCents || durationMins <= 0) return null;
    return Math.round(primaryCourtHourlyRateCents * (durationMins / 60));
  }, [primaryCourtBillingMode, primaryCourtDailyRateCents, primaryCourtHourlyRateCents, durationMins]);

  const ballMachineTotalCents = useMemo(() => {
    // A pass makes the machine free for this booking; the server re-decides authoritatively.
    if (hasBallMachinePass) return 0;
    if (!addBallMachine || !primaryCourtBallMachineFeeCents || durationMins <= 0) return 0;
    return Math.round(primaryCourtBallMachineFeeCents * (durationMins / 60));
  }, [addBallMachine, primaryCourtBallMachineFeeCents, durationMins, hasBallMachinePass]);

  // With St. Marlow on, the machine can be claimed even where no hourly rate is set
  // (a pass holder pays nothing). Without it, the hourly rate is the only way in.
  const showBallMachineOption = ballMachineEnabled || Boolean(primaryCourtBallMachineFeeCents);

  const guestFeeTotalCents = useMemo(() => {
    if (guestCount <= 0 || !primaryCourtGuestFeeCents) return 0;
    return primaryCourtGuestFeeCents * guestCount;
  }, [guestCount, primaryCourtGuestFeeCents]);

  const checkoutTotalCents = (courtTotalAmountCents ?? 0) + guestFeeTotalCents + ballMachineTotalCents;

  const primaryCourtId = selectedCourts[0]?.courtId || courtId;

  const bookingDateYmd = useMemo(() => {
    if (date.match(/^\d{4}-\d{2}-\d{2}$/)) return date;
    if (date.includes('T')) return date.split('T')[0];
    const parsed = parseLocalDate(date);
    return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
  }, [date]);

  // Peak-hours status from rules engine (same logic as booking validation)
  useEffect(() => {
    if (!isOpen || !user?.id || !primaryCourtId || !facilityId || durationMins <= 0) {
      setIsPrimeTime(false);
      return;
    }

    let cancelled = false;
    const run = async () => {
      const result = await checkBookingPeakHours({
        courtId: primaryCourtId,
        userId: user.id,
        facilityId,
        bookingDate: bookingDateYmd,
        startTime12h: startTime,
        endTime12h: endTime,
      });
      if (!cancelled) {
        setIsPrimeTime(result.isPrimeTime);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    user?.id,
    primaryCourtId,
    facilityId,
    bookingDateYmd,
    startTime,
    endTime,
    durationMins,
  ]);

  const toggleRecurringDay = (day: string) => {
    setRecurringDays(prev =>
      prev.includes(day) ? prev.filter(d => d !== day) : [...prev, day]
    );
  };

  const toggleAdditionalCourt = (id: string) => {
    setAdditionalCourtIds(prev =>
      prev.includes(id) ? prev.filter(c => c !== id) : [...prev, id]
    );
  };

  // Courts available to add (exclude primary/drag-selected, only show available during selected time)
  const availableAdditionalCourts = useMemo(() => {
    const dragIds = new Set(dragSelectedCourts.map(c => c.courtId));
    const others = facilityCourts.filter(c => !dragIds.has(c.id));

    if (!startTime || !endTime) return others;

    // Build the set of 15-min slots for the selected time range
    const start24 = convertTo24Hour(startTime);
    const end24 = convertTo24Hour(endTime);
    const [sh, sm] = start24.split(':').map(Number);
    const [eh, em] = end24.split(':').map(Number);
    const slots: string[] = [];
    let t = sh * 60 + sm;
    const endMin = eh * 60 + em;
    while (t < endMin) {
      const hh = Math.floor(t / 60);
      const mm = t % 60;
      slots.push(`${hh.toString().padStart(2, '0')}:${mm.toString().padStart(2, '0')}`);
      t += 15;
    }

    return others.filter(c => {
      const booked = existingBookings[c.name];
      if (!booked) return true;
      return !slots.some(s => booked.has(s));
    });
  }, [facilityCourts, dragSelectedCourts, startTime, endTime, existingBookings]);

  // Same latch as Quick Reserve: the picker hides on a second court or a
  // repeat, but the state stayed on and the booking still went out as a split.
  useEffect(() => {
    if (selectedCourts.length !== 1 || advancedBooking) {
      setSplitPayment(false);
      setSplitMembers([]);
    }
  }, [selectedCourts.length, advancedBooking]);

  const generateRecurringDates = (): string[] => {
    if (!advancedBooking || recurringDays.length === 0 || !recurringEndDate) {
      return [date];
    }
    return expandWeeklyDates(parseDateStr(date), recurringEndDate, recurringDays);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitBooking(false);
  };

  const submitBooking = async (payAtFrontDesk: boolean) => {
    if (!user?.id) {
      showToast('error', 'Error', 'You must be logged in to book a court.');
      return;
    }

    if (durationMins <= 0) {
      showToast('error', 'Error', 'End time must be after start time.');
      return;
    }

    if (advancedBooking) {
      if (recurringDays.length === 0) {
        showToast('error', 'Error', 'Please select at least one day of the week for recurring bookings.');
        return;
      }
      if (!recurringEndDate) {
        showToast('error', 'Error', 'Please select an end date for recurring bookings.');
        return;
      }
    }

    // Every reservation (each recurring date too) must end by the hourly days-in-advance cutoff.
    const windowMessage =
      generateRecurringDates()
        .map((d) => blockedMessageFor(parseDateStr(d), convertTo24Hour(startTime), convertTo24Hour(endTime)))
        .find((m) => m) ?? null;
    if (windowMessage) {
      showToast('error', 'Error', windowMessage);
      return;
    }

    if (deerLakeReservationTypes && !bookingType) {
      showToast('error', 'Error', 'Please select a reservation type.');
      return;
    }

    if (guestCount > 0 && guestNames.slice(0, guestCount).some((n) => !n.trim())) {
      showToast('error', 'Error', 'Please enter a name for each guest.');
      return;
    }

    if (canBookForOthers && bookForMode === 'member' && !bookForMemberId) {
      showToast('error', 'Error', 'Please select a member, or switch to Myself/Custom Name.');
      return;
    }
    if (canBookForOthers && bookForMode === 'custom' && !bookForCustomName.trim()) {
      showToast('error', 'Error', 'Please enter a name for the reservation.');
      return;
    }

    if (addBallMachine && activeBallMachines.length > 1 && !selectedMachineId) {
      showToast('error', 'Error', 'Please choose which ball machine to add.');
      return;
    }

    // Court-specific waivers must be accepted before booking
    const waiversAccepted = await courtWaiverGate.ensureAccepted(
      selectedCourts.map((c) => c.courtId)
    );
    if (!waiversAccepted) return;

    setIsSubmitting(true);

    try {
      const checkoutReturnUrls =
        typeof window !== 'undefined' ? courtBookingCheckoutUrls(window.location.origin) : undefined;

      const startTime24 = convertTo24Hour(startTime);
      const endTime24 = convertTo24Hour(endTime);
      const datesToBook = generateRecurringDates().map(d => parseDateStr(d));

      const paidCourtInSelection = selectedCourts.some((c) => {
        const meta = facilityCourts.find((fc) => fc.id === c.courtId);
        if (!meta?.requirePayment) return false;
        return meta.billingMode === 'daily' ? Boolean(meta.dailyRateCents) : Boolean(meta.bookingAmountCents);
      });
      const requiresSingleBooking =
        paidCourtInSelection ||
        (guestCount > 0 && Boolean(primaryCourtGuestFeeCents)) ||
        // A pass makes the machine free, so it doesn't force a single-reservation checkout.
        (addBallMachine && Boolean(primaryCourtBallMachineFeeCents) && !hasBallMachinePass);
      if (requiresSingleBooking && (advancedBooking || selectedCourts.length > 1 || datesToBook.length > 1)) {
        showToast(
          'error',
          'Paid courts',
          'Paid courts, guest fees, and ball machine rentals must be booked one reservation at a time (no recurring or multi-court checkout).'
        );
        setIsSubmitting(false);
        return;
      }

      const bookForUserId = canBookForOthers && bookForMode === 'member' && bookForMemberId
        ? bookForMemberId
        : user.id;
      const bookForWalkInName = canBookForOthers && bookForMode === 'custom' && bookForCustomName.trim()
        ? bookForCustomName.trim()
        : undefined;

      const bookingRequests = selectedCourts.flatMap(c =>
        datesToBook.map(bookingDate => ({
          courtId: c.courtId,
          courtName: c.court,
          userId: bookForUserId,
          facilityId,
          bookingDate,
          startTime: startTime24,
          endTime: endTime24,
          durationMinutes: durationMins,
          bookingType: bookingType || undefined,
          notes: notes || undefined,
          walkInName: bookForWalkInName,
          maxPlayers: isPadelCourtType(facilityCourts.find(fc => fc.id === c.courtId)?.courtType) ? 4 : undefined
        }))
      );

      // Several courts at once is one decision; group it as a series (one date,
      // many courts) so it can be edited as a unit later. requiresSingleBooking
      // above has already turned away anything that needs checkout.
      const ruleCourtIds = selectedCourts.map((c) => c.courtId);
      const isMultiCourtGroup = !advancedBooking && ruleCourtIds.length > 1;
      const isRecurringSeries = advancedBooking || isMultiCourtGroup;
      const results = isRecurringSeries
        ? await (async () => {
            const seriesPayload = {
              userId: bookForUserId,
              facilityId,
              bookingType: bookingType || undefined,
              notes: notes || undefined,
              walkInName: bookForWalkInName,
              // Stored on the series so it can be reopened in the edit form.
              rule: {
                ...(advancedBooking
                  ? {
                      courtIds: ruleCourtIds,
                      weekdays: normalizeWeekdays(recurringDays),
                      startDate: parseDateStr(date),
                      endDate: parseDateStr(recurringEndDate),
                      startTime: startTime24,
                      endTime: endTime24,
                      durationMinutes: durationMins
                    }
                  : singleDateRule({
                      courtIds: ruleCourtIds,
                      date: parseDateStr(date),
                      startTime: startTime24,
                      endTime: endTime24,
                      durationMinutes: durationMins
                    })),
                maxPlayers: bookingRequests.find((r) => r.maxPlayers != null)?.maxPlayers ?? null
              },
              instances: bookingRequests.map(({ courtName, ...req }) => req)
            };
            let res = await bookingApi.createRecurringSeries(seriesPayload);
            if (!res.success && res.conflicts?.length) {
              if (!confirmSkipRecurringConflicts(res.conflicts)) {
                return null;
              }
              res = await bookingApi.createRecurringSeries({ ...seriesPayload, skipConflicts: true });
            }
            return [res];
          })()
        : await (async () => {
            const out: Awaited<ReturnType<typeof bookingApi.create>>[] = [];
            const prior: Array<{
              bookingDate: string;
              courtId: string;
              startTime: string;
              endTime: string;
              durationMinutes: number;
            }> = [];
            for (const { courtName: _c, ...req } of bookingRequests) {
              const res = await bookingApi.create({
                ...req,
                ...checkoutReturnUrls,
                guestCount: guestCount > 0 ? guestCount : undefined,
                guestNames: guestCount > 0 ? guestNames.slice(0, guestCount).map(n => n.trim()) : undefined,
                bringGuest: guestCount > 0 || undefined,
                addBallMachine: addBallMachine || undefined,
                machineId: addBallMachine && selectedMachineId ? selectedMachineId : undefined,
                splitParticipantIds: splitPayment ? splitMembers.map((member) => member.userId) : undefined,
                provisionalSameRequestBookings: prior.length > 0 ? [...prior] : undefined,
                payAtFrontDesk: payAtFrontDesk || undefined
              });
              if (res.requiresPayment && res.checkoutUrl) {
                sessionStorage.setItem(
                  'courtBookingCheckoutPending',
                  JSON.stringify({
                    courtId: req.courtId,
                    bookingDate: req.bookingDate,
                    facilityId,
                  })
                );
                toast.info('Complete card payment to confirm your court reservation.');
                window.location.replace(res.checkoutUrl);
                return [res];
              }
              out.push(res);
              if (!res.success) break;
              prior.push({
                bookingDate: req.bookingDate,
                courtId: req.courtId,
                startTime: req.startTime,
                endTime: req.endTime,
                durationMinutes: req.durationMinutes
              });
            }
            return out;
          })();

      if (results === null) return; // User cancelled after seeing the conflict list

      const paymentResult = results.find((r) => r.requiresPayment && r.checkoutUrl);
      if (paymentResult?.checkoutUrl) {
        return;
      }

      const successfulBookings = results.filter(
        (r) =>
          r.success &&
          !r.requiresPayment &&
          ((r as { booking?: unknown }).booking ||
            ((r as { bookings?: unknown[] }).bookings?.length ?? 0) > 0)
      );
      const failedBookings = results.filter((r) => !r.success);
      const createdCount = successfulBookings
        .map((r) =>
          (r as { bookings?: unknown[] }).bookings?.length ??
          ((r as { booking?: unknown }).booking ? 1 : 0)
        )
        .reduce((a: number, b: number) => a + b, 0);
      const totalRequests = bookingRequests.length;

      if (successfulBookings.length > 0) {
        const courtLabel = selectedCourts.length > 1
          ? `${selectedCourts.length} courts`
          : court;
        const frontDeskDueCents = (successfulBookings[0] as { booking?: { frontDeskAmountDueCents?: number | null } })
          ?.booking?.frontDeskAmountDueCents;
        const msg = totalRequests > 1
          ? `${createdCount} of ${totalRequests} bookings created for ${courtLabel} at ${facility}.`
          : frontDeskDueCents
            ? `Your ${court} booking at ${facility} is confirmed. Pay $${(frontDeskDueCents / 100).toFixed(2)} at the front desk.`
            : `Your ${court} booking at ${facility} has been confirmed.`;

        const reservationMeta = { facility, court, date, time: `${startTime} - ${endTime}` };
        addNotification({
          type: 'reservation_confirmed',
          title: 'Court Reservation Confirmed',
          message: msg,
          priority: 'high',
          relatedReservation: reservationMeta,
        });

        const calendarDetails =
          createdCount === 1
            ? bookingWithDetailsToCalendarDetails({
                courtName: court,
                facilityName: facility,
                bookingDate: parseDateStr(date),
                startTime: startTime24,
                endTime: endTime24,
                bookingType: bookingType || undefined,
                notes: notes || undefined,
              })
            : null;

        const firstSuccess = successfulBookings[0] as {
          booking?: { id?: string };
          bookings?: Array<{ id?: string }>;
        };
        const createdBookingId = firstSuccess?.booking?.id ?? firstSuccess?.bookings?.[0]?.id;

        const gateCode = successfulBookings
          .map((r) => (r as { gateCode?: string }).gateCode)
          .find(Boolean);

        offerAddBookingToCalendar(msg, calendarDetails, {
          alertTitle: 'Court Reservation Confirmed',
          bookingId: createdBookingId,
          gateCode,
        });

        // Booked inline (free court, or a pass covered the machine) — the member never
        // left for Stripe, so show the keypad code here. The paid path shows it on
        // return from checkout in CourtCalendarView instead.
        if (addBallMachine) {
          setShowBallMachineCode(true);
        }

        if (onBookingCreated) {
          await onBookingCreated();
        }

        if (failedBookings.length > 0) {
          const violations = failedBookings
            .filter(r => r.ruleViolations && r.ruleViolations.length > 0)
            .flatMap(r => r.ruleViolations!);
          if (violations.length > 0) {
            setRuleViolations(violations);
          } else {
            showToast('error', 'Some Bookings Failed', `${failedBookings.length} booking(s) could not be created.`);
          }
        } else {
          onClose();
        }
      } else {
        const firstResult = results[0];
        if (firstResult?.ruleViolations && firstResult.ruleViolations.length > 0) {
          setRuleViolations(firstResult.ruleViolations);
        } else {
          setRuleViolations([]);
        }
        if (firstResult?.warnings && firstResult.warnings.length > 0) {
          setRuleWarnings(firstResult.warnings);
        }
        if (firstResult?.isPrimeTime !== undefined) {
          setIsPrimeTime(firstResult.isPrimeTime);
        }
        if (!firstResult?.ruleViolations || firstResult.ruleViolations.length === 0) {
          showToast('error', 'Booking Failed', firstResult?.error || 'Failed to create booking. Please try again.');
        }
      }
    } catch (error) {
      console.error('Booking error:', error);
      showToast('error', 'Booking Failed', 'An error occurred while creating your booking.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const formatDateForDisplay = (dateStr: string): string => {
    if (dateStr.includes('-') && dateStr.split('-').length === 3) {
      const [year, month, day] = dateStr.split('-');
      const dateObj = new Date(parseInt(year), parseInt(month) - 1, parseInt(day));
      return dateObj.toLocaleDateString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
    }
    return dateStr;
  };

  return (
    <>
    <CourtWaiverAcceptanceDialog {...courtWaiverGate.dialogProps} />
    {selectedMachineId && (
      <BallMachineAccessDialog
        isOpen={showBallMachineCode}
        onClose={() => setShowBallMachineCode(false)}
        facilityId={facilityId}
        machineId={selectedMachineId}
        bookingSummary={`${court} · ${date} · ${startTime} – ${endTime}`}
      />
    )}
    <Dialog open={isOpen} onOpenChange={() => !isSubmitting && onClose()}>
      <DialogContent className="sm:max-w-md max-h-[90dvh] sm:max-h-[calc(100dvh-5rem)] overflow-y-auto sm:top-4 sm:translate-y-0">
        <DialogHeader>
          <DialogTitle>Book Court</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3">
          {/* Court & Facility Info */}
          <div className="space-y-2">
            <div className="flex items-center gap-3 text-sm text-gray-600">
              <span className="flex items-center gap-1.5"><MapPin className="h-3.5 w-3.5" />{facility}</span>
              <span className="flex items-center gap-1.5"><Calendar className="h-3.5 w-3.5" />{formatDateForDisplay(date)}</span>
            </div>
            <div className="rounded-md border border-green-200 bg-green-50 p-2.5 shadow-sm">
              <div className="flex items-center gap-2 text-green-800">
                <Clock className="h-4 w-4" />
                <span className="font-medium">
                  {selectedCourts.length > 1
                    ? `${selectedCourts.length} Courts: ${selectedCourts.map(c => c.court).join(', ')}`
                    : court}
                </span>
              </div>
              <div className="text-sm text-green-600 mt-0.5">
                {startTime} - {endTime} ({durationLabel})
              </div>
            </div>
          </div>

          {canBookForOthers && (
            <BookForControl
              facilityId={facilityId}
              currentUserId={user?.id}
              mode={bookForMode}
              onModeChange={setBookForMode}
              memberId={bookForMemberId}
              memberLabel={bookForMemberLabel}
              onMemberSelect={(userId, fullName) => {
                setBookForMemberId(userId || null);
                setBookForMemberLabel(fullName || null);
              }}
              customName={bookForCustomName}
              onCustomNameChange={setBookForCustomName}
              idPrefix="booking-wizard-book-for"
            />
          )}

          {/* Rule Violations Dialog */}
          <RuleViolationDialog
            open={ruleViolations.length > 0}
            onClose={() => setRuleViolations([])}
            violations={ruleViolations}
          />

          {/* Rule Warnings */}
          {ruleWarnings.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-md p-3 space-y-2">
              <div className="flex items-center gap-2 text-amber-800 font-medium text-sm">
                <Info className="h-4 w-4" />
                Heads up
              </div>
              <ul className="space-y-1">
                {ruleWarnings.map((w, i) => (
                  <li key={i} className="text-sm text-amber-700 flex items-start gap-2">
                    <span className="text-amber-400 mt-0.5">-</span>
                    <span>{w.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Peak Hours Badge */}
          {isPrimeTime && (
            <div className="flex items-center gap-2 text-sm bg-blue-50 border border-blue-200 text-blue-700 rounded-md px-3 py-2">
              <Clock className="h-4 w-4" />
              This reservation is during peak hours
            </div>
          )}

          {/* Start Time + End Time */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Start Time</Label>
              <Select value={startTime} onValueChange={(val) => {
                setStartTime(val);
                if (timeSlotIndex(val) >= timeSlotIndex(endTime)) {
                  setEndTime(addMinutesTo12h(val, 120));
                }
              }}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {timeSlotOptions.map((slot) => (
                    <SelectItem key={slot} value={slot}>{slot}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>End Time</Label>
              <Select value={endTime} onValueChange={setEndTime}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {endTimeOptions.map((slot) => (
                    <SelectItem key={slot} value={slot}>{slot}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Booking Type Dropdown */}
          <div className="space-y-2">
            <Label>{deerLakeReservationTypes ? 'Type' : 'Type (Optional)'}</Label>
            <Select value={bookingType} onValueChange={setBookingType}>
              <SelectTrigger>
                <SelectValue placeholder="Select booking type..." />
              </SelectTrigger>
              <SelectContent>
                {reservationTypeOptions.map((t) => (
                  <SelectItem key={t.key} value={t.key}>{t.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Notes */}
          <div className="space-y-2">
            <Label htmlFor="notes">Notes (Optional)</Label>
            <Textarea
              id="notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
            />
          </div>

          {/* Recurring Booking - admins always; players when enabled for the facility */}
          {canUseRecurring && (
          <div className="flex items-center gap-2 pt-2">
            <Checkbox
              id="recurring-booking"
              checked={advancedBooking}
              onCheckedChange={(checked) => setAdvancedBooking(checked === true)}
            />
            <Label htmlFor="recurring-booking" className="text-sm font-medium cursor-pointer flex items-center gap-1.5">
              <Repeat className="h-3.5 w-3.5" />
              Recurring Booking
            </Label>
          </div>
          )}

          {advancedBooking && canUseRecurring && (
            <div className="space-y-3 rounded-md border border-border bg-muted/40 p-3">
              <div className="space-y-2">
                <Label className="text-sm font-medium">Select Days of the Week</Label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {WEEKDAY_NAMES.map((day) => (
                    <div key={day} className="flex items-center gap-2">
                      <Checkbox
                        id={`bw-day-${day}`}
                        checked={recurringDays.includes(day)}
                        onCheckedChange={() => toggleRecurringDay(day)}
                      />
                      <Label htmlFor={`bw-day-${day}`} className="text-xs cursor-pointer">
                        {day.slice(0, 3)}
                      </Label>
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="bw-recurring-end" className="text-sm font-medium">
                  Repeat Until
                </Label>
                <Input
                  id="bw-recurring-end"
                  type="date"
                  value={recurringEndDate}
                  onChange={(e) => setRecurringEndDate(e.target.value)}
                  min={date}
                  max={lastOpenYmd ?? undefined}
                  className="w-full"
                />
              </div>

              {recurringDays.length > 0 && recurringEndDate && (
                <div className="text-xs text-gray-600 bg-green-50 p-2 rounded border border-green-200">
                  <span className="font-medium">Will create bookings:</span>
                  <div className="mt-1">
                    Every {recurringDays.join(', ')} from {parseLocalDate(date).toLocaleDateString()} to {parseLocalDate(recurringEndDate).toLocaleDateString()}
                  </div>
                  <div className="mt-1 font-medium">
                    Total bookings: {generateRecurringDates().length * selectedCourts.length}
                    {selectedCourts.length > 1 && ` (${generateRecurringDates().length} dates × ${selectedCourts.length} courts)`}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Additional Courts (admin, or members if enabled for this facility) */}
          {canBookAdditionalCourts && availableAdditionalCourts.length > 0 && (
            <div className="space-y-2 pt-2">
              <Label className="text-sm font-medium flex items-center gap-1.5">
                <MapPin className="h-3.5 w-3.5" />
                Add Additional Court
              </Label>
              <Select
                value=""
                onValueChange={(value) => toggleAdditionalCourt(value)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select a court to add" />
                </SelectTrigger>
                <SelectContent>
                  {availableAdditionalCourts
                    .filter(c => !additionalCourtIds.includes(c.id))
                    .map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
              {additionalCourtIds.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {additionalCourtIds.map(id => {
                    const c = facilityCourts.find(fc => fc.id === id);
                    return c ? (
                      <span key={id} className="inline-flex items-center gap-1 rounded-md border border-green-200 bg-green-50 px-2 py-1 text-xs text-green-800">
                        {c.name}
                        <button
                          type="button"
                          onClick={() => toggleAdditionalCourt(id)}
                          className="rounded-sm transition-colors hover:text-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                        >
                          ×
                        </button>
                      </span>
                    ) : null;
                  })}
                </div>
              )}
            </div>
          )}

          {/* Court fee */}
          {courtTotalAmountCents != null && selectedCourts.length === 1 && (
            <div className="flex items-center justify-between rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm">
              <span className="text-amber-800 font-medium">
                {postPlaySettlement ? 'Court fee (charged after play)' : 'Court fee'}
              </span>
              <span className="text-amber-900 font-semibold">
                ${(courtTotalAmountCents / 100).toFixed(2)}
                <span className="text-amber-600 font-normal ml-1">
                  {primaryCourtBillingMode === 'daily'
                    ? '(flat day rate)'
                    : `($${(primaryCourtHourlyRateCents! / 100).toFixed(2)}/hr × ${durationLabel})`}
                </span>
              </span>
            </div>
          )}

          {splitCourtPaymentsEnabled && courtTotalAmountCents != null && selectedCourts.length === 1 && !advancedBooking && !postPlaySettlement && (
            <SplitPaymentPicker
              facilityId={facilityId}
              currentUserId={user?.id}
              enabled={splitPayment}
              onEnabledChange={setSplitPayment}
              members={splitMembers}
              onMembersChange={setSplitMembers}
              idPrefix="wizard-split-payment"
            />
          )}

          {/* Guest fee */}
          {primaryCourtGuestFeeCents && selectedCourts.length === 1 && !advancedBooking && (
            <div className="space-y-2 pt-2">
              <Label className="text-sm font-medium">
                Guests (${(primaryCourtGuestFeeCents / 100).toFixed(2)} per guest, max 3)
              </Label>
              <div className="flex items-center gap-2">
                {[0, 1, 2, 3].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => {
                      setGuestCount(n);
                      setGuestNames(prev => Array.from({ length: n }, (_, i) => prev[i] || ''));
                    }}
                    className={`w-10 h-10 rounded-md border text-sm font-medium transition-colors ${
                      guestCount === n
                        ? 'border-green-600 bg-green-600 text-white'
                        : 'border-gray-300 bg-white text-gray-700 hover:border-green-400'
                    }`}
                  >
                    {n === 0 ? 'None' : n}
                  </button>
                ))}
                {guestCount > 0 && (
                  <span className="text-sm text-gray-600 ml-1">
                    = ${((primaryCourtGuestFeeCents * guestCount) / 100).toFixed(2)} guest fee
                  </span>
                )}
              </div>
              {guestCount > 0 && (
                <div className="space-y-2 pt-1">
                  {Array.from({ length: guestCount }, (_, i) => (
                    <Input
                      key={i}
                      required
                      placeholder={`Guest ${i + 1} name`}
                      value={guestNames[i] || ''}
                      onChange={(e) => {
                        const updated = [...guestNames];
                        updated[i] = e.target.value;
                        setGuestNames(updated);
                      }}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Ball machine */}
          {showBallMachineOption && selectedCourts.length === 1 && !advancedBooking && (
            <div className="space-y-2 rounded-md border px-3 py-2">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <Label htmlFor="addBallMachine" className="text-sm font-medium cursor-pointer">
                    Add ball machine
                  </Label>
                  <p className="text-xs text-gray-500">
                    {hasBallMachinePass
                      ? 'Included with your pass'
                      : primaryCourtBallMachineFeeCents
                        ? `$${(primaryCourtBallMachineFeeCents / 100).toFixed(2)}/hr${
                            addBallMachine && durationLabel
                              ? ` × ${durationLabel} = $${(ballMachineTotalCents / 100).toFixed(2)}`
                              : ''
                          }`
                      : 'No charge'}
                  </p>
                </div>
                <Checkbox
                  id="addBallMachine"
                  checked={addBallMachine}
                  onCheckedChange={(checked) => setAddBallMachine(checked === true)}
                />
              </div>
              {addBallMachine && activeBallMachines.length > 1 && (
                <Select value={selectedMachineId ?? undefined} onValueChange={setSelectedMachineId}>
                  <SelectTrigger className="h-9">
                    <SelectValue placeholder="Choose a machine" />
                  </SelectTrigger>
                  <SelectContent>
                    {activeBallMachines.map((m) => (
                      <SelectItem key={m.id} value={m.id}>
                        {m.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex gap-2 pt-4">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={isSubmitting}
              className="flex-1"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={isSubmitting}
              className="flex-1"
            >
              {isSubmitting ? 'Booking...' : selectedCourts.length > 1 ? `Book ${selectedCourts.length} Courts` : (hasPaidCourt || guestFeeTotalCents > 0 || ballMachineTotalCents > 0) ? (postPlaySettlement ? 'Book Court' : `Pay $${(checkoutTotalCents / 100).toFixed(2)} and Book`) : 'Book Court'}
            </Button>
          </div>
          {universityClubGuestFee && guestFeeTotalCents > 0 && selectedCourts.length === 1 && !advancedBooking && (
            <Button
              type="button"
              variant="outline"
              disabled={isSubmitting}
              className="w-full"
              onClick={() => submitBooking(true)}
            >
              {isSubmitting ? 'Booking...' : 'Book Now, Pay at Front Desk'}
            </Button>
          )}
        </form>
      </DialogContent>
    </Dialog>
    </>
  );
}
