import React, { useState, useEffect } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Calendar, Clock, MapPin, User, Zap, Save, Search } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { Checkbox } from '../ui/checkbox';
import { useAuth } from '../../contexts/AuthContext';
import { bookingApi, membersApi, facilitiesApi, courtConfigApi } from '../../api/client';
import { toast } from 'sonner';
import { sortFacilitiesByName } from '../../../shared/utils/facilitySort';
import { parseLocalDate } from '../../utils/dateUtils';
import { confirmSkipRecurringConflicts } from '../../utils/recurringConflicts';
import { expandWeeklyDates, normalizeWeekdays, singleDateRule, WEEKDAY_NAMES } from '../../../shared/utils/recurrence';
import { useCourtTypeFilter } from '../useCourtTypeFilter';
import { courtTypeLabel, isPadelCourtType } from '../../../shared/constants/courtTypes';
import { FEATURE_FLAGS } from '../../../shared/constants/featureFlags';
import { reservationTypesForBooking } from '../../../shared/constants/reservationTypeConfig';
import { useFacilityReservationTypes } from '../../hooks/useFacilityReservationTypes';

interface Member {
  userId: string;
  fullName: string;
  email: string;
  membershipType?: string;
}

interface Facility {
  id: string;
  name: string;
  type: string;
  courts: Array<{ id: string; name: string; type: string }>;
}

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

function formatMinutesAs12h(totalMinutes: number): string {
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  const period = hour >= 12 ? 'PM' : 'AM';
  const displayHour = hour % 12 === 0 ? 12 : hour % 12;
  return `${displayHour}:${minute.toString().padStart(2, '0')} ${period}`;
}

export function AdminBooking() {
  const { user } = useAuth();

  // Facility and court selection
  const [facilities, setFacilities] = useState<Facility[]>([]);
  const [selectedFacility, setSelectedFacility] = useState('');
  const [selectedCourt, setSelectedCourt] = useState('');
  const [selectedCourtId, setSelectedCourtId] = useState('');

  // Date and time
  const [selectedDate, setSelectedDate] = useState('');
  const [selectedTime, setSelectedTime] = useState('');
  const [selectedEndTime, setSelectedEndTime] = useState('');
  const [duration, setDuration] = useState('2');
  const [userChoseTime, setUserChoseTime] = useState(false);

  // Member selection
  const [members, setMembers] = useState<Member[]>([]);
  const [selectedMemberId, setSelectedMemberId] = useState('');
  const [memberSearch, setMemberSearch] = useState('');
  const [isWalkIn, setIsWalkIn] = useState(false);
  const [walkInName, setWalkInName] = useState('');

  // Booking options
  const [notes, setNotes] = useState('');
  const [isMatch, setIsMatch] = useState(false);
  const [isLesson, setIsLesson] = useState(false);
  const [isBallMachine, setIsBallMachine] = useState(false);
  // Deer Lake replaces the Match/Lesson/Ball Machine checkboxes with its own
  // required list, matched to the courts' sport (the server enforces it too).
  const [facilityFeatures, setFacilityFeatures] = useState<string[]>([]);
  const [deerLakeType, setDeerLakeType] = useState('');

  // Multi-court selection
  const [additionalCourtIds, setAdditionalCourtIds] = useState<string[]>([]);

  // Advanced booking
  const [advancedBooking, setAdvancedBooking] = useState(false);
  const [recurringDays, setRecurringDays] = useState<string[]>([]);
  const [recurringEndDate, setRecurringEndDate] = useState('');

  // State
  const [facilityCourts, setFacilityCourts] = useState<Array<{
    id: string;
    name: string;
    type: string;
    status?: string;
    requirePayment?: boolean;
    billingMode?: string;
    dailyRateCents?: number | null;
    bookingAmountCents?: number | null;
  }>>([]);
  const [existingBookings, setExistingBookings] = useState<any>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isLoadingFacilities, setIsLoadingFacilities] = useState(true);
  const [isLoadingMembers, setIsLoadingMembers] = useState(false);

  // Initialize with current date and time
  useEffect(() => {
    const now = new Date();
    // Use local date components to avoid timezone issues
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const dateStr = `${year}-${month}-${day}`;
    setSelectedDate(dateStr);

    // Set current time rounded to next 15-minute interval
    const currentMinutes = now.getMinutes();
    const roundedMinutes = Math.ceil(currentMinutes / 15) * 15;

    const nextTime = new Date(now);
    if (roundedMinutes >= 60) {
      nextTime.setHours(now.getHours() + 1, 0, 0, 0);
    } else {
      nextTime.setMinutes(roundedMinutes, 0, 0);
    }

    let hours = nextTime.getHours();
    const minutes = nextTime.getMinutes();
    const period = hours >= 12 ? 'PM' : 'AM';
    hours = hours > 12 ? hours - 12 : hours === 0 ? 12 : hours;

    setSelectedTime(`${hours}:${minutes.toString().padStart(2, '0')} ${period}`);
  }, []);

  // Fetch facilities
  useEffect(() => {
    const fetchFacilities = async () => {
      setIsLoadingFacilities(true);
      try {
        const response = await facilitiesApi.getAll();
        if (response.success && response.data?.facilities) {
          // Filter to only facilities user is admin of
          const userFacilities = user?.memberFacilities || [];
          const adminFacilities = response.data.facilities.filter((f: any) =>
            userFacilities.includes(f.id)
          );
          setFacilities(sortFacilitiesByName(adminFacilities));
          if (adminFacilities.length > 0) {
            setSelectedFacility(adminFacilities[0].id);
          }
        }
      } catch (error) {
        console.error('Error fetching facilities:', error);
        toast.error('Failed to load facilities');
      } finally {
        setIsLoadingFacilities(false);
      }
    };

    fetchFacilities();
  }, [user]);

  // Fetch members when facility changes
  useEffect(() => {
    const fetchMembers = async () => {
      if (!selectedFacility) {
        setMembers([]);
        return;
      }

      setIsLoadingMembers(true);
      try {
        const response = await membersApi.getFacilityMembers(selectedFacility, memberSearch);
        if (response.success && response.data?.members) {
          setMembers(response.data.members);
        }
      } catch (error) {
        console.error('Error fetching members:', error);
      } finally {
        setIsLoadingMembers(false);
      }
    };

    const debounceTimer = setTimeout(fetchMembers, 300);
    return () => clearTimeout(debounceTimer);
  }, [selectedFacility, memberSearch]);

  // Reset court selection when facility changes
  useEffect(() => {
    setSelectedCourt('');
    setSelectedCourtId('');
    setSelectedCourtType(null);
    setSelectedMemberId('');
    setAdditionalCourtIds([]);
    setFacilityCourts([]);
  }, [selectedFacility]);

  // Fetch courts when facility changes
  useEffect(() => {
    if (!selectedFacility) {
      setFacilityCourts([]);
      return;
    }
    facilitiesApi.getCourts(selectedFacility).then(res => {
      if (res.success && res.data?.courts) {
        // Normalize courtType → type for court type filtering
        setFacilityCourts(res.data.courts.map((c: any) => ({
          ...c,
          type: c.courtType?.toLowerCase() || c.type || 'tennis'
        })));
      }
    });
  }, [selectedFacility]);

  const currentFacility = facilities.find(f => f.id === selectedFacility);
  const allCourts = React.useMemo(() => facilityCourts.filter((court: any) => {
    const s = (court.status || 'available').toLowerCase();
    return s === 'available' || s === 'active';
  }), [facilityCourts]);

  const {
    courtTypes,
    selectedCourtType,
    setSelectedCourtType,
    hasMultipleCourtTypes,
    filteredCourts: availableCourts,
  } = useCourtTypeFilter(allCourts);

  /** Effective open/close window per court for the selected day (facility hours merged with any court override). */
  const [courtDayOperating, setCourtDayOperating] = useState<Record<string, CourtDayOperatingBounds>>({});

  // Facility/court operating hours for the selected day — same endpoint the calendar
  // grid uses to gate which slots are selectable, so admin-created reservations can't
  // be booked outside the facility's real hours.
  useEffect(() => {
    if (!selectedFacility || !selectedDate) {
      setCourtDayOperating({});
      return;
    }
    let cancelled = false;
    courtConfigApi.getFacilityDayOperating(selectedFacility, selectedDate).then((res: any) => {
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
  }, [selectedFacility, selectedDate]);

  // Open/close window covering every available (type-filtered) court on this day —
  // the union, since one time-slot list is shown before a specific court is chosen
  // and each court is individually gated for availability once a time is picked.
  // Falls back to a wide default while operating-hours data is still loading.
  const { slotStartMinutes, slotEndMinutes } = React.useMemo(() => {
    const bounds = availableCourts
      .map((c: any) => courtDayOperating[c.id])
      .filter((b): b is CourtDayOperatingBounds => !!b && b.isOpen);
    if (bounds.length === 0) {
      return { slotStartMinutes: DEFAULT_OPEN_MINUTES, slotEndMinutes: DEFAULT_CLOSE_MINUTES };
    }
    const openMin = Math.min(...bounds.map((b) => b.openMin));
    const closeMin = Math.max(...bounds.map((b) => b.closeMin));
    if (openMin >= closeMin) {
      return { slotStartMinutes: DEFAULT_OPEN_MINUTES, slotEndMinutes: DEFAULT_CLOSE_MINUTES };
    }
    return { slotStartMinutes: openMin, slotEndMinutes: closeMin };
  }, [availableCourts, courtDayOperating]);

  // Fetch bookings when facility or date changes
  useEffect(() => {
    const fetchBookings = async () => {
      if (!selectedFacility || !selectedDate) return;

      try {
        const response = await bookingApi.getByFacility(selectedFacility, selectedDate);
        if (response.success && response.data?.bookings) {
          const bookingsMap: any = {};
          response.data.bookings.forEach((booking: any) => {
            const courtName = booking.courtName;
            const [hours24, minutes] = booking.startTime.split(':').map(Number);

            if (!bookingsMap[courtName]) {
              bookingsMap[courtName] = new Set();
            }

            const slotsToFill = Math.ceil(booking.durationMinutes / 15);
            for (let i = 0; i < slotsToFill; i++) {
              const slotMinutes = minutes + (i * 15);
              const slotHours24 = hours24 + Math.floor(slotMinutes / 60);
              const actualMinutes = slotMinutes % 60;
              const slotPeriod = slotHours24 >= 12 ? 'PM' : 'AM';
              const slotHours12 = slotHours24 % 12 || 12;
              const slotTime = `${slotHours12}:${actualMinutes.toString().padStart(2, '0')} ${slotPeriod}`;
              bookingsMap[courtName].add(slotTime);
            }
          });
          setExistingBookings(bookingsMap);
        } else {
          setExistingBookings({});
        }
      } catch (error) {
        console.error('Error fetching bookings:', error);
        setExistingBookings({});
      }
    };

    fetchBookings();
  }, [selectedFacility, selectedDate]);

  // Generate time slots (15-minute intervals) within facility hours, filtering out fully booked times
  const timeSlots = React.useMemo(() => {
    const start = Math.ceil(slotStartMinutes / 15) * 15;
    const end = Math.floor(slotEndMinutes / 15) * 15;
    const allSlots: string[] = [];
    for (let m = start; m <= end; m += 15) {
      allSlots.push(formatMinutesAs12h(m));
    }

    if (!selectedCourtType || availableCourts.length === 0) {
      return allSlots;
    }

    return allSlots.filter(timeSlot => {
      for (const court of availableCourts) {
        const courtBookings = existingBookings[court.name] || new Set();
        if (!courtBookings.has(timeSlot)) {
          return true;
        }
      }
      return false;
    });
  }, [slotStartMinutes, slotEndMinutes, selectedCourtType, availableCourts, existingBookings]);

  // Auto-select first available court and find soonest available time
  useEffect(() => {
    if (selectedCourtType && availableCourts.length > 0 && selectedDate) {
      // A time the user picked is only replaced once it stops being offered at all
      // (date moved on, court hours changed, or the slot slipped into the past).
      if (userChoseTime && selectedTime && timeSlots.includes(selectedTime)) return;

      const generateTimeSlots = () => {
        const start = Math.ceil(slotStartMinutes / 15) * 15;
        const end = Math.floor(slotEndMinutes / 15) * 15;
        const slots: string[] = [];
        for (let m = start; m <= end; m += 15) {
          slots.push(formatMinutesAs12h(m));
        }
        return slots;
      };

      const generateBookingSlots = (startTime: string, durationHours: string): string[] => {
        const slots: string[] = [];
        const [time, period] = startTime.split(' ');
        const [hourStr, minuteStr] = time.split(':');
        let hour = parseInt(hourStr);
        let minute = parseInt(minuteStr);

        if (period === 'PM' && hour !== 12) hour += 12;
        if (period === 'AM' && hour === 12) hour = 0;

        const durationMinutes = parseFloat(durationHours) * 60;
        const numSlots = Math.ceil(durationMinutes / 15);

        for (let i = 0; i < numSlots; i++) {
          const slotHour24 = hour + Math.floor((minute + i * 15) / 60);
          const slotMinute = (minute + i * 15) % 60;
          const slotPeriod = slotHour24 >= 12 ? 'PM' : 'AM';
          const slotHour12 = slotHour24 % 12 || 12;
          slots.push(`${slotHour12}:${slotMinute.toString().padStart(2, '0')} ${slotPeriod}`);
        }

        return slots;
      };

      const isCourtAvailableForDuration = (court: any, startTime: string): boolean => {
        const courtBookings = existingBookings[court.name] || new Set();
        const bookingSlots = generateBookingSlots(startTime, duration);
        return !bookingSlots.some(slot => courtBookings.has(slot));
      };

      const allTimeSlots = generateTimeSlots();

      const now = new Date();
      // Use local date components to avoid timezone issues
      const todayYear = now.getFullYear();
      const todayMonth = String(now.getMonth() + 1).padStart(2, '0');
      const todayDay = String(now.getDate()).padStart(2, '0');
      const todayStr = `${todayYear}-${todayMonth}-${todayDay}`;
      const isToday = selectedDate === todayStr;

      let startTimeIndex = 0;

      if (isToday) {
        const currentMinutes = now.getMinutes();
        const roundedMinutes = Math.ceil(currentMinutes / 15) * 15;
        const nextTime = new Date(now);
        if (roundedMinutes >= 60) {
          nextTime.setHours(now.getHours() + 1, 0, 0, 0);
        } else {
          nextTime.setMinutes(roundedMinutes, 0, 0);
        }
        let hours = nextTime.getHours();
        const minutes = nextTime.getMinutes();
        const period = hours >= 12 ? 'PM' : 'AM';
        hours = hours > 12 ? hours - 12 : hours === 0 ? 12 : hours;
        const currentTimeSlot = `${hours}:${minutes.toString().padStart(2, '0')} ${period}`;
        startTimeIndex = allTimeSlots.indexOf(currentTimeSlot);
        if (startTimeIndex === -1) startTimeIndex = 0;
      }

      let soonestSlot: { court: any; time: string; timeIndex: number } | null = null;

      for (let i = startTimeIndex; i < allTimeSlots.length; i++) {
        const timeSlot = allTimeSlots[i];

        for (const court of availableCourts) {
          if (isCourtAvailableForDuration(court, timeSlot)) {
            soonestSlot = { court, time: timeSlot, timeIndex: i };
            break;
          }
        }

        if (soonestSlot) break;
      }

      if (soonestSlot) {
        setSelectedCourtId(soonestSlot.court.id);
        setSelectedCourt(soonestSlot.court.name);
        setSelectedTime(soonestSlot.time);
      } else {
        const firstCourt = availableCourts[0];
        setSelectedCourtId(firstCourt.id);
        setSelectedCourt(firstCourt.name);
        setSelectedTime(allTimeSlots[startTimeIndex] || allTimeSlots[0]);
      }
      if (userChoseTime) setUserChoseTime(false);
    } else if (!selectedCourtType) {
      setSelectedCourt('');
      setSelectedCourtId('');
    }
  }, [selectedCourtType, availableCourts, existingBookings, selectedDate, duration, selectedTime, timeSlots, userChoseTime, slotStartMinutes, slotEndMinutes]);

  // Default padel bookings to a 90-minute block (vs. the standard 2-hour default),
  // only when the duration hasn't already been changed from that default.
  useEffect(() => {
    const court = availableCourts.find(c => c.id === selectedCourtId);
    if (court && isPadelCourtType(court.type) && duration === '2') {
      setDuration('1.5');
    }
  }, [selectedCourtId, availableCourts]);

  // Calculate which courts are available at the selected time and duration
  const courtsWithAvailability = React.useMemo(() => {
    if (!selectedCourtType || !selectedTime || availableCourts.length === 0) {
      return [];
    }

    const generateBookingSlots = (startTime: string, durationHours: string): string[] => {
      const slots: string[] = [];
      const [time, period] = startTime.split(' ');
      const [hourStr, minuteStr] = time.split(':');
      let hour = parseInt(hourStr);
      let minute = parseInt(minuteStr);

      if (period === 'PM' && hour !== 12) hour += 12;
      if (period === 'AM' && hour === 12) hour = 0;

      const durationMinutes = parseFloat(durationHours) * 60;
      const numSlots = Math.ceil(durationMinutes / 15);

      for (let i = 0; i < numSlots; i++) {
        const slotHour24 = hour + Math.floor((minute + i * 15) / 60);
        const slotMinute = (minute + i * 15) % 60;
        const slotPeriod = slotHour24 >= 12 ? 'PM' : 'AM';
        const slotHour12 = slotHour24 % 12 || 12;
        slots.push(`${slotHour12}:${slotMinute.toString().padStart(2, '0')} ${slotPeriod}`);
      }

      return slots;
    };

    const bookingSlots = generateBookingSlots(selectedTime, duration);

    const parseTimeLabelToMinutes = (label: string): number => {
      const [time, period] = label.split(' ');
      const [hourStr, minuteStr] = time.split(':');
      let hour = parseInt(hourStr);
      const minute = parseInt(minuteStr);
      if (period === 'PM' && hour !== 12) hour += 12;
      if (period === 'AM' && hour === 12) hour = 0;
      return hour * 60 + minute;
    };
    const startMinutes = parseTimeLabelToMinutes(selectedTime);
    const endMinutes = startMinutes + parseFloat(duration) * 60;

    return availableCourts.map(court => {
      const courtBookings = existingBookings[court.name] || new Set();
      const isBooked = bookingSlots.some(slot => courtBookings.has(slot));
      const hours = courtDayOperating[court.id];
      const isWithinHours = !hours || (hours.isOpen && startMinutes >= hours.openMin && endMinutes <= hours.closeMin);
      return {
        ...court,
        isAvailable: !isBooked && isWithinHours
      };
    });
  }, [selectedCourtType, selectedTime, duration, availableCourts, existingBookings, courtDayOperating]);

  const toggleRecurringDay = (day: string) => {
    setRecurringDays(prev =>
      prev.includes(day)
        ? prev.filter(d => d !== day)
        : [...prev, day]
    );
  };

  // Toggle additional court selection
  const toggleCourtSelection = (courtId: string, courtName: string) => {
    if (courtId === selectedCourtId) {
      if (additionalCourtIds.length > 0) {
        const nextPrimaryId = additionalCourtIds[0];
        const nextPrimary = availableCourts.find(c => c.id === nextPrimaryId);
        setSelectedCourtId(nextPrimaryId);
        setSelectedCourt(nextPrimary?.name || '');
        setAdditionalCourtIds(prev => prev.filter(id => id !== nextPrimaryId));
      }
    } else if (additionalCourtIds.includes(courtId)) {
      setAdditionalCourtIds(prev => prev.filter(id => id !== courtId));
    } else {
      if (!selectedCourtId) {
        setSelectedCourtId(courtId);
        setSelectedCourt(courtName);
      } else {
        setAdditionalCourtIds(prev => [...prev, courtId]);
      }
    }
  };

  // All selected courts (primary + additional), excluding any that have since
  // become unavailable (e.g. reserved by someone else after being selected).
  /**
   * Whether the selection can be booked as one group. A court that charges
   * sends the booker to Stripe one reservation at a time, so those keep the
   * sequential path.
   */
  const selectionTakesPayment = React.useCallback(
    (courtIds: string[]) =>
      courtIds.some((id) => {
        const meta = facilityCourts.find((c) => c.id === id);
        if (!meta?.requirePayment) return false;
        return meta.billingMode === 'daily'
          ? Boolean(meta.dailyRateCents)
          : Boolean(meta.bookingAmountCents);
      }),
    [facilityCourts]
  );

  const allSelectedCourts = React.useMemo(() => {
    const courts: Array<{ id: string; name: string }> = [];
    if (selectedCourtId) {
      courts.push({ id: selectedCourtId, name: selectedCourt });
    }
    for (const id of additionalCourtIds) {
      const c = availableCourts.find(court => court.id === id);
      if (c) courts.push({ id: c.id, name: c.name });
    }
    const availabilityById = new Map(courtsWithAvailability.map(c => [c.id, c.isAvailable]));
    return courts.filter(c => availabilityById.get(c.id) !== false);
  }, [selectedCourtId, selectedCourt, additionalCourtIds, availableCourts, courtsWithAvailability]);

  useEffect(() => {
    if (!selectedFacility) { setFacilityFeatures([]); return; }
    let cancelled = false;
    fetch(`/api/facilities/${selectedFacility}/feature-flags`)
      .then(r => r.json())
      .then(res => { if (!cancelled && res.success) setFacilityFeatures(res.data); })
      .catch(() => { if (!cancelled) setFacilityFeatures([]); });
    return () => { cancelled = true; };
  }, [selectedFacility]);
  // Deer Lake requires a type; other clubs may leave it blank.
  const deerLakeReservationTypes = facilityFeatures.includes(FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES);
  const facilityReservationTypes = useFacilityReservationTypes(selectedFacility, facilityFeatures);
  // Deer Lake and clubs that edited their list pick from the club's types;
  // everyone else keeps the Match / Lesson / Ball Machine checkboxes.
  const pickFromClubTypes = deerLakeReservationTypes || facilityReservationTypes.customized;
  // Only types offered on every selected court. Before a court is picked, the
  // chosen court type decides.
  const clubTypeOptions = React.useMemo(
    () =>
      reservationTypesForBooking(facilityReservationTypes.types, {
        isAdmin: true,
        courts:
          allSelectedCourts.length > 0
            ? allSelectedCourts.map((c) => ({ id: c.id, courtType: availableCourts.find((court) => court.id === c.id)?.type }))
            : [{ courtType: selectedCourtType }],
      }),
    [facilityReservationTypes, allSelectedCourts, availableCourts, selectedCourtType],
  );
  useEffect(() => {
    if (deerLakeType && !clubTypeOptions.some((t) => t.key === deerLakeType)) {
      setDeerLakeType('');
    }
  }, [deerLakeType, clubTypeOptions]);

  const generateRecurringDates = (): string[] => {
    if (!advancedBooking || recurringDays.length === 0 || !recurringEndDate) {
      return [selectedDate];
    }
    return expandWeeklyDates(selectedDate, recurringEndDate, recurringDays);
  };

  const calculateEndTime = (startTime: string, durationHours: string) => {
    const [time, period] = startTime.split(' ');
    const timeParts = time.split(':');
    let hours = parseInt(timeParts[0]);
    let minutes = timeParts[1] ? parseInt(timeParts[1]) : 0;

    if (period === 'PM' && hours !== 12) hours += 12;
    if (period === 'AM' && hours === 12) hours = 0;

    const durationFloat = parseFloat(durationHours);
    hours += Math.floor(durationFloat);
    minutes += (durationFloat % 1) * 60;

    if (minutes >= 60) {
      hours += Math.floor(minutes / 60);
      minutes = minutes % 60;
    }

    const endPeriod = hours >= 12 ? 'PM' : 'AM';
    const displayHours = hours > 12 ? hours - 12 : hours === 0 ? 12 : hours === 12 ? 12 : hours;

    return `${displayHours}:${minutes.toString().padStart(2, '0')} ${endPeriod}`;
  };

  // Generate end time options (all slots within facility hours after selected start time)
  const endTimeSlots = React.useMemo(() => {
    if (!selectedTime) return [];
    const start = Math.ceil(slotStartMinutes / 15) * 15;
    const end = Math.floor(slotEndMinutes / 15) * 15;
    const allSlots: string[] = [];
    for (let m = start; m <= end; m += 15) {
      allSlots.push(formatMinutesAs12h(m));
    }
    const startIdx = allSlots.indexOf(selectedTime);
    return startIdx >= 0 ? allSlots.slice(startIdx + 1) : allSlots;
  }, [selectedTime, slotStartMinutes, slotEndMinutes]);

  // Sync selectedEndTime when selectedTime or duration changes
  useEffect(() => {
    if (selectedTime) {
      setSelectedEndTime(calculateEndTime(selectedTime, duration));
    }
  }, [selectedTime, duration]);

  // When user picks an end time, derive duration
  const handleEndTimeChange = (newEndTime: string) => {
    setSelectedEndTime(newEndTime);
    const convert = (t: string) => {
      const [tm, p] = t.split(' ');
      let [h, m] = tm.split(':').map(Number);
      if (p === 'PM' && h !== 12) h += 12;
      if (p === 'AM' && h === 12) h = 0;
      return h * 60 + m;
    };
    const startMins = convert(selectedTime);
    const endMins = convert(newEndTime);
    const diff = endMins - startMins;
    if (diff > 0) {
      setDuration((diff / 60).toString());
    }
  };

  // Computed duration label for display
  const durationLabel = React.useMemo(() => {
    const mins = parseFloat(duration) * 60;
    if (mins <= 0) return '';
    const h = Math.floor(mins / 60);
    const m = Math.round(mins % 60);
    if (h === 0) return `${m} min`;
    if (m === 0) return `${h} hr`;
    return `${h} hr ${m} min`;
  }, [duration]);

  const formatDisplayDate = (date: string) => {
    return parseLocalDate(date).toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!selectedCourt || !selectedCourtId) {
      toast.error('Please select a court');
      return;
    }

    if (deerLakeReservationTypes && !deerLakeType) {
      toast.error('Please select a reservation type.');
      return;
    }

    if (allSelectedCourts.length === 0) {
      toast.error('The selected court(s) are no longer available. Please choose an available court.');
      return;
    }

    if (!isWalkIn && !selectedMemberId) {
      toast.error('Please select a member or mark as walk-in');
      return;
    }

    if (isWalkIn && !walkInName.trim()) {
      toast.error('Please enter a name for the walk-in guest');
      return;
    }

    // Validate advanced booking
    if (advancedBooking) {
      if (recurringDays.length === 0) {
        toast.error('Please select at least one day of the week for recurring reservations');
        return;
      }
      if (!recurringEndDate) {
        toast.error('Please select an end date for recurring reservations');
        return;
      }
      if (new Date(recurringEndDate) < new Date(selectedDate)) {
        toast.error('End date must be on or after the start date');
        return;
      }
    }

    setIsSubmitting(true);

    try {
      // Convert 12h time to 24h format
      const [time, period] = selectedTime.split(' ');
      let [hours, minutes] = time.split(':').map(Number);

      if (period === 'PM' && hours !== 12) hours += 12;
      if (period === 'AM' && hours === 12) hours = 0;

      const startTime24 = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:00`;

      // Calculate end time
      const durationMinutes = parseFloat(duration) * 60;
      const endMinutes = minutes + durationMinutes;
      const endHours = hours + Math.floor(endMinutes / 60);
      const actualEndMinutes = endMinutes % 60;
      const endTime24 = `${endHours.toString().padStart(2, '0')}:${actualEndMinutes.toString().padStart(2, '0')}:00`;

      // Generate dates for booking
      const datesToBook = generateRecurringDates();

      // Build booking type string from checkboxes
      const bookingTypes: string[] = [];
      if (isMatch) bookingTypes.push('Match');
      if (isLesson) bookingTypes.push('Lesson');
      if (isBallMachine) bookingTypes.push('Ball Machine');
      const bookingType = pickFromClubTypes
        ? deerLakeType || undefined
        : bookingTypes.length > 0 ? bookingTypes.join(', ') : undefined;

      // Walk-ins have no user account, so the booking is still owned by the admin's
      // id (a real FK is required) but the guest's actual name travels separately
      // in walkInName so "Reserved By" can show the guest, not the admin.
      const finalNotes = notes;
      const bookingUserId = isWalkIn ? user?.id : selectedMemberId;

      if (!bookingUserId) {
        toast.error('Unable to determine user for reservation');
        return;
      }

      // Create bookings for all courts × all dates
      const bookingRequests = allSelectedCourts.flatMap(c =>
        datesToBook.map(date => ({
          courtId: c.id,
          userId: bookingUserId,
          facilityId: selectedFacility,
          bookingDate: date,
          startTime: startTime24,
          endTime: endTime24,
          durationMinutes: Math.round(durationMinutes),
          bookingType,
          notes: finalNotes || undefined,
          maxPlayers: isPadelCourtType(availableCourts.find(ac => ac.id === c.id)?.type) ? 4 : undefined,
          walkInName: isWalkIn ? walkInName : undefined
        }))
      );

      // Booking several courts at once is one decision, so it is grouped as a
      // series too (one date, many courts) and can be retimed or re-courted as
      // a unit afterwards, exactly like a recurring reservation.
      const courtIds = allSelectedCourts.map((c) => c.id);
      const isMultiCourtGroup =
        !advancedBooking && courtIds.length > 1 && !selectionTakesPayment(courtIds);
      const isRecurringSeries = advancedBooking || isMultiCourtGroup;
      const results = isRecurringSeries
        ? await (async () => {
            const seriesPayload = {
              userId: bookingUserId,
              facilityId: selectedFacility,
              bookingType,
              notes: finalNotes || undefined,
              walkInName: isWalkIn ? walkInName : undefined,
              // The rule, not just its expansion: this is what the series edit
              // form on the calendar loads back.
              rule: {
                ...(advancedBooking
                  ? {
                      courtIds,
                      weekdays: normalizeWeekdays(recurringDays),
                      startDate: selectedDate,
                      endDate: recurringEndDate,
                      startTime: startTime24,
                      endTime: endTime24,
                      durationMinutes: Math.round(durationMinutes)
                    }
                  : singleDateRule({
                      courtIds,
                      date: selectedDate,
                      startTime: startTime24,
                      endTime: endTime24,
                      durationMinutes: Math.round(durationMinutes)
                    })),
                maxPlayers: bookingRequests.find((r) => r.maxPlayers != null)?.maxPlayers ?? null
              },
              instances: bookingRequests
            };
            let res = await bookingApi.createRecurringSeries(seriesPayload);
            if (!res.success && res.conflicts?.length) {
              if (!confirmSkipRecurringConflicts(res.conflicts)) {
                toast.info('No reservations were created.');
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
            for (const req of bookingRequests) {
              const res = await bookingApi.create({
                ...req,
                provisionalSameRequestBookings: prior.length > 0 ? [...prior] : undefined
              });
              if (res.requiresPayment && res.checkoutUrl) {
                toast.info('Member must complete card payment to confirm this court reservation.');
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

      if (results === null) return; // Admin cancelled after seeing the conflict list

      const paymentResult = results.find((r) => r.requiresPayment && r.checkoutUrl);
      if (paymentResult?.checkoutUrl) return;

      const failedBookings = results.filter(r => !r.success);
      const successfulBookings = results.filter(
        (r) =>
          r.success &&
          !r.requiresPayment &&
          ((r as { booking?: unknown }).booking ||
            ((r as { bookings?: unknown[] }).bookings?.length ?? 0) > 0)
      );
      const createdCount = successfulBookings
        .map((r) =>
          (r as { bookings?: unknown[] }).bookings?.length ??
          ((r as { booking?: unknown }).booking ? 1 : 0)
        )
        .reduce((a: number, b: number) => a + b, 0);
      const skippedConflicts = successfulBookings.flatMap(
        (r) => (r as { skippedConflicts?: unknown[] }).skippedConflicts ?? []
      );

      if (successfulBookings.length > 0) {
        if (failedBookings.length > 0) {
          toast.success(`${createdCount} bookings created. ${failedBookings.length} failed (conflicts).`);
        } else if (skippedConflicts.length > 0) {
          toast.success(`${createdCount} reservation(s) created. ${skippedConflicts.length} conflicting date(s) skipped.`);
        } else {
          toast.success(`${createdCount} reservation(s) created successfully!`);
        }

        // Reset form
        setSelectedMemberId('');
        setIsWalkIn(false);
        setWalkInName('');
        setNotes('');
        setIsMatch(false);
        setIsLesson(false);
        setIsBallMachine(false);
        setDeerLakeType('');
        setAdvancedBooking(false);
        setRecurringDays([]);
        setRecurringEndDate('');
        setAdditionalCourtIds([]);
      } else {
        toast.error(
          failedBookings[0]?.error ||
            'Failed to create reservations. There may be conflicts with existing reservations.'
        );
      }
    } catch (error) {
      console.error('Booking error:', error);
      toast.error('An error occurred while creating the reservation(s)');
    } finally {
      setIsSubmitting(false);
    }
  };

  const selectedMember = members.find(m => m.userId === selectedMemberId);

  return (
      <div className="p-4 md:p-8">
        <div className="max-w-2xl mx-auto">
          <div className="mb-8">
            <h1 className="text-2xl font-medium text-gray-900 flex items-center gap-2">
              <Zap className="h-6 w-6 text-green-600" />
              Create Reservation
            </h1>
            <p className="text-gray-600 mt-2">
              Auto-fills for the soonest available date and time. Reserve a court for a member or walk-in guest.
            </p>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Calendar className="h-5 w-5" />
                Reservation Details
              </CardTitle>
              <CardDescription>Select facility, member, court, and time</CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSubmit} className="space-y-4">
                {/* Facility Selection */}
                <div className="flex items-center gap-3">
                  <Label htmlFor="facility" className="flex items-center gap-2 min-w-[100px]">
                    <MapPin className="h-4 w-4" />
                    Facility
                  </Label>
                  <Select
                    value={selectedFacility}
                    onValueChange={setSelectedFacility}
                    disabled={isLoadingFacilities}
                  >
                    <SelectTrigger className="flex-1">
                      <SelectValue placeholder={isLoadingFacilities ? "Loading..." : "Select facility"} />
                    </SelectTrigger>
                    <SelectContent>
                      {facilities.map((facility) => (
                        <SelectItem key={facility.id} value={facility.id}>
                          {facility.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Member Selection */}
                <div className="space-y-2">
                  <div className="flex items-center gap-3">
                    <Label className="flex items-center gap-2 min-w-[100px]">
                      <User className="h-4 w-4" />
                      Book For
                    </Label>
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id="walk-in"
                        checked={isWalkIn}
                        onCheckedChange={(checked) => {
                          setIsWalkIn(checked === true);
                          if (checked) {
                            setSelectedMemberId('');
                          }
                        }}
                      />
                      <Label htmlFor="walk-in" className="text-sm cursor-pointer">
                        Custom Name
                      </Label>
                    </div>
                  </div>

                  {isWalkIn ? (
                    <div className="ml-[112px]">
                      <Input
                        placeholder="Enter guest name"
                        value={walkInName}
                        onChange={(e) => setWalkInName(e.target.value)}
                      />
                    </div>
                  ) : (
                    <div className="ml-[112px] space-y-2">
                      <div className="relative">
                        <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-gray-400" />
                        <Input
                          placeholder="Search members..."
                          value={memberSearch}
                          onChange={(e) => setMemberSearch(e.target.value)}
                          className="pl-9"
                        />
                      </div>
                      <Select value={selectedMemberId} onValueChange={setSelectedMemberId}>
                        <SelectTrigger>
                          <SelectValue placeholder={isLoadingMembers ? "Loading members..." : "Select a member"} />
                        </SelectTrigger>
                        <SelectContent>
                          {members.map((member) => (
                            <SelectItem key={member.userId} value={member.userId}>
                              {member.fullName} ({member.email})
                            </SelectItem>
                          ))}
                          {members.length === 0 && !isLoadingMembers && (
                            <div className="p-2 text-sm text-gray-500">No members found</div>
                          )}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>

                {/* Court Type Filter */}
                {hasMultipleCourtTypes && (
                  <div className="flex items-center gap-3">
                    <Label className="min-w-[100px]">Court Type</Label>
                    <div className="flex gap-2">
                      {courtTypes.map(type => (
                        <Button
                          key={type}
                          type="button"
                          variant={selectedCourtType === type ? 'default' : 'outline'}
                          size="sm"
                          onClick={() => setSelectedCourtType(selectedCourtType === type ? null : type)}
                        >
                          {courtTypeLabel(type)}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Date Selection */}
                <div className="flex items-center gap-3">
                  <Label htmlFor="date" className="flex items-center gap-2 min-w-[100px]">
                    <Calendar className="h-4 w-4" />
                    Date
                  </Label>
                  <Input
                    id="date"
                    type="date"
                    value={selectedDate}
                    onChange={(e) => setSelectedDate(e.target.value)}
                    min={(() => {
                      const now = new Date();
                      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                    })()}
                    required
                    className="flex-1"
                  />
                </div>

                {/* Start Time */}
                <div className="flex items-center gap-3">
                  <Label htmlFor="time" className="flex items-center gap-2 min-w-[100px]">
                    <Clock className="h-4 w-4" />
                    Start
                  </Label>
                  <Select value={selectedTime} onValueChange={(val) => { setUserChoseTime(true); setSelectedTime(val); }}>
                    <SelectTrigger className="flex-1">
                      <SelectValue placeholder="Select start time" />
                    </SelectTrigger>
                    <SelectContent>
                      {timeSlots.map((time) => (
                        <SelectItem key={time} value={time}>
                          {time}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* End Time */}
                <div className="flex items-center gap-3">
                  <Label className="min-w-[100px]">End</Label>
                  <Select value={selectedEndTime} onValueChange={handleEndTimeChange}>
                    <SelectTrigger className="flex-1">
                      <SelectValue placeholder="Select end time" />
                    </SelectTrigger>
                    <SelectContent>
                      {endTimeSlots.map((time) => (
                        <SelectItem key={time} value={time}>
                          {time}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {durationLabel && (
                    <span className="text-xs text-gray-500 min-w-[60px]">{durationLabel}</span>
                  )}
                </div>

                {pickFromClubTypes ? (
                <div className="flex items-center gap-3">
                  <Label className="min-w-[100px]">Type</Label>
                  <Select value={deerLakeType || undefined} onValueChange={setDeerLakeType}>
                    <SelectTrigger className="flex-1">
                      <SelectValue placeholder={deerLakeReservationTypes ? 'Select type...' : 'Select type (optional)...'} />
                    </SelectTrigger>
                    <SelectContent>
                      {clubTypeOptions.map((t) => (
                        <SelectItem key={t.key} value={t.key}>{t.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                ) : (
                /* Booking Type Checkboxes */
                <div className="flex items-center gap-3">
                  <Label className="min-w-[100px]">Type</Label>
                  <div className="flex gap-4 flex-1">
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id="booking-match"
                        checked={isMatch}
                        onCheckedChange={(checked) => setIsMatch(checked === true)}
                      />
                      <Label htmlFor="booking-match" className="text-sm cursor-pointer">
                        Match
                      </Label>
                    </div>
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id="booking-lesson"
                        checked={isLesson}
                        onCheckedChange={(checked) => setIsLesson(checked === true)}
                      />
                      <Label htmlFor="booking-lesson" className="text-sm cursor-pointer">
                        Lesson
                      </Label>
                    </div>
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id="booking-ball-machine"
                        checked={isBallMachine}
                        onCheckedChange={(checked) => setIsBallMachine(checked === true)}
                      />
                      <Label htmlFor="booking-ball-machine" className="text-sm cursor-pointer">
                        Ball Machine
                      </Label>
                    </div>
                  </div>
                </div>
                )}

                {/* Notes */}
                <div className="space-y-2">
                  <Label htmlFor="notes">Notes (Optional)</Label>
                  <Textarea
                    id="notes"
                    placeholder="Add any special requests or notes..."
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={2}
                    className="resize-none"
                  />
                </div>

                {/* Available Courts Selection */}
                {selectedCourtType && selectedDate && selectedTime && courtsWithAvailability.length > 0 && (
                  <div className="space-y-2">
                    <Label>Available Courts <span className="text-xs text-gray-400 font-normal">(select one or more)</span></Label>
                    <div className="grid grid-cols-2 gap-2">
                      {courtsWithAvailability.map((court) => {
                        const isSelected = court.id === selectedCourtId || additionalCourtIds.includes(court.id);
                        return (
                          <button
                            key={court.id}
                            type="button"
                            disabled={!court.isAvailable}
                            onClick={() => {
                              if (court.isAvailable) {
                                toggleCourtSelection(court.id, court.name);
                              }
                            }}
                            className={`
                              p-3 rounded-md border-2 text-left transition-all
                              ${court.isAvailable
                                ? isSelected
                                  ? 'border-green-600 bg-green-50 text-green-800'
                                  : 'border-gray-200 bg-white hover:border-green-300 hover:bg-green-50/50 cursor-pointer'
                                : 'border-gray-100 bg-gray-50 text-gray-400 cursor-not-allowed'
                              }
                            `}
                          >
                            <div className="font-medium text-sm">{court.name}</div>
                            <div className={`text-xs ${court.isAvailable ? isSelected ? 'text-green-600' : 'text-gray-500' : 'text-red-500'}`}>
                              {court.isAvailable ? (isSelected ? 'Selected' : 'Available') : 'Reserved'}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                    {!selectedCourtId && (
                      <p className="text-xs text-amber-600">Please select at least one court above</p>
                    )}
                  </div>
                )}

                {/* Advanced Booking Checkbox */}
                <div className="flex items-center gap-2 pt-2">
                  <Checkbox
                    id="advanced-booking"
                    checked={advancedBooking}
                    onCheckedChange={(checked) => setAdvancedBooking(checked === true)}
                  />
                  <Label htmlFor="advanced-booking" className="text-sm font-medium cursor-pointer">
                    Recurring Reservation
                  </Label>
                </div>

                {/* Recurring Options */}
                {advancedBooking && (
                  <div className="space-y-3 p-3 bg-gray-50 rounded-md border border-gray-200">
                    <div className="space-y-2">
                      <Label className="text-sm font-medium">Select Days of the Week</Label>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {WEEKDAY_NAMES.map((day) => (
                          <div key={day} className="flex items-center gap-2">
                            <Checkbox
                              id={`day-${day}`}
                              checked={recurringDays.includes(day)}
                              onCheckedChange={() => toggleRecurringDay(day)}
                            />
                            <Label htmlFor={`day-${day}`} className="text-xs cursor-pointer">
                              {day.slice(0, 3)}
                            </Label>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor="recurring-end-date" className="text-sm font-medium">
                        Repeat Until
                      </Label>
                      <Input
                        id="recurring-end-date"
                        type="date"
                        value={recurringEndDate}
                        onChange={(e) => setRecurringEndDate(e.target.value)}
                        min={selectedDate}
                        className="w-full"
                      />
                    </div>

                    {recurringDays.length > 0 && recurringEndDate && (
                      <div className="text-xs text-gray-600 bg-green-50 p-2 rounded border border-green-200">
                        <span className="font-medium">Will create reservations:</span>
                        <div className="mt-1">
                          Every {recurringDays.join(', ')} from {parseLocalDate(selectedDate).toLocaleDateString()} to {parseLocalDate(recurringEndDate).toLocaleDateString()}
                        </div>
                        <div className="mt-1 font-medium">
                          Total reservations: {generateRecurringDates().length * allSelectedCourts.length}
                          {allSelectedCourts.length > 1 && ` (${generateRecurringDates().length} dates × ${allSelectedCourts.length} courts)`}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Reservation Summary */}
                {selectedCourt && selectedTime && selectedDate && (isWalkIn ? walkInName : selectedMember) && (
                  <div className="bg-green-50 p-3 rounded-md border border-green-200">
                    <div className="text-sm">
                      <div className="font-medium text-green-800 mb-1">Reservation Summary</div>
                      <div className="text-green-700 space-y-0.5">
                        <div><span className="font-medium">For:</span> {isWalkIn ? `${walkInName} (Walk-in)` : selectedMember?.fullName}</div>
                        <div><span className="font-medium">Facility:</span> {currentFacility?.name}</div>
                        <div><span className="font-medium">Court{allSelectedCourts.length > 1 ? 's' : ''}:</span> {allSelectedCourts.length > 1 ? allSelectedCourts.map(c => c.name).join(', ') : selectedCourt}</div>
                        <div><span className="font-medium">Date:</span> {formatDisplayDate(selectedDate)}</div>
                        <div><span className="font-medium">Time:</span> {selectedTime} - {selectedEndTime} ({durationLabel})</div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Action Buttons */}
                <div className="flex gap-3 pt-4">
                  <Button
                    type="submit"
                    disabled={isSubmitting || !selectedCourt || (!isWalkIn && !selectedMemberId) || (isWalkIn && !walkInName.trim())}
                    className="flex-1"
                  >
                    <Save className="h-4 w-4 mr-2" />
                    {isSubmitting ? 'Creating...' : allSelectedCourts.length > 1 ? `Reserve ${allSelectedCourts.length} Courts` : 'Create Reservation'}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>

          {/* Quick Tips Card */}
          <Card className="mt-6">
            <CardHeader>
              <CardTitle className="text-base">Quick Tips</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm text-gray-600">
                <li>• The form auto-fills with the soonest available court and time</li>
                <li>• Use walk-in option for guests who aren't members</li>
                <li>• Enable recurring reservations for repeating court time</li>
                <li>• Courts show real-time availability based on existing reservations</li>
              </ul>
            </CardContent>
          </Card>
        </div>
      </div>
  );
}
