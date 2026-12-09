/**
 * EditBookingModal
 * Lets a player change date, court, start, or end time on an existing booking.
 *
 * Flow:
 *   1. create the updated booking while excluding the original from conflicts
 *   2. cancel the old booking once the new one succeeds
 * If payment is required for the new slot, keep the original booking and surface an error.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Modal,
  ActivityIndicator,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { showAlert } from '../utils/alert';
import { offerAddBookingToCalendar, bookingWithDetailsToCalendarDetails } from '../utils/bookingCalendar';
import { hapticSuccess, hapticError } from '../utils/haptics';
import { api, paymentApi } from '../api/client';
import { courtBookingCheckoutUrls } from '../../../shared/utils/mobileCheckoutUrls';
import { MiniCalendar } from './MiniCalendar';
import { TimePicker } from './TimePicker';
import {
  buildBookingTimeSlots,
  BOOKING_TIME_STEP_MINUTES,
  type CourtAvailabilityData,
  type TimeSlot,
} from '../../../shared/utils/courtAvailability';
import { Colors, Spacing, FontSize, BorderRadius, FontFamily } from '../constants/theme';
import { useFeatureFlags } from '../contexts/FeatureFlagContext';
import { useAuth } from '../contexts/AuthContext';
import { FEATURE_FLAGS } from '../../../shared/constants/featureFlags';
import { reservationTypesForBooking } from '../../../shared/constants/reservationTypeConfig';
import { useReservationTypes } from '../contexts/ReservationTypesContext';
import type { Court, BookingWithDetails } from '../types/database';

interface RuleViolation {
  ruleCode: string;
  ruleName: string;
  message: string;
  severity?: string;
}

interface Props {
  booking: BookingWithDetails | null;
  visible: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export function EditBookingModal({ booking, visible, onClose, onSaved }: Props) {
  const { isFeatureEnabled } = useFeatureFlags();
  const { user } = useAuth();
  const isAdmin = !!booking && !!user?.adminFacilities?.includes(booking.facilityId);
  // Deer Lake requires a type; other clubs may leave it blank.
  const deerLakeReservationTypes = isFeatureEnabled(FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES);
  // Same list as the Book tab: the club's types; members only see the ones
  // open to everyone, admins get them all.
  const { reservationTypes } = useReservationTypes();
  const baseReservationTypes = useMemo(
    () => reservationTypesForBooking(reservationTypes.types, { isAdmin, courts: [] }),
    [reservationTypes, isAdmin],
  );
  const [editBookingType, setEditBookingType] = useState('');
  const [courts, setCourts] = useState<Court[]>([]);
  const [date, setDate] = useState('');
  const [courtId, setCourtId] = useState('');
  // Only offer types available on the chosen court.
  const reservationTypeOptions = useMemo(
    () =>
      reservationTypesForBooking(baseReservationTypes, {
        isAdmin: true,
        courts: [{ id: courtId, courtType: courts.find((c) => c.id === courtId)?.courtType }],
      }),
    [baseReservationTypes, courts, courtId],
  );
  // Only clear a type the court filter removed; a type that was never in the
  // list (older bookings) is left as it is.
  useEffect(() => {
    if (
      editBookingType &&
      baseReservationTypes.some((t) => t.key === editBookingType) &&
      !reservationTypeOptions.some((t) => t.key === editBookingType)
    ) {
      setEditBookingType('');
    }
  }, [baseReservationTypes, reservationTypeOptions, editBookingType]);
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [showCalendar, setShowCalendar] = useState(false);
  const [slots, setSlots] = useState<TimeSlot[]>([]);
  const [saving, setSaving] = useState(false);
  const [violations, setViolations] = useState<RuleViolation[]>([]);

  // Pre-fill form when modal opens with a fresh booking
  useEffect(() => {
    if (!booking || !visible) return;
    // bookingDate is typed as Date but the API returns an ISO string over JSON.
    const raw = booking.bookingDate as unknown as string | Date;
    const bookingDate = typeof raw === 'string'
      ? raw.slice(0, 10)
      : new Date(raw).toISOString().slice(0, 10);
    setDate(bookingDate);
    setCourtId(booking.courtId);
    setStartTime(booking.startTime.slice(0, 5));
    setEndTime(booking.endTime.slice(0, 5));
    setEditBookingType(booking.bookingType || '');
    setViolations([]);
  }, [booking, visible]);

  // Fetch bookable courts at this facility
  useEffect(() => {
    if (!booking || !visible) return;
    api.get(`/api/facilities/${booking.facilityId}/courts`).then(res => {
      if (res.success && res.data) {
        const list = Array.isArray(res.data) ? res.data : res.data.courts || [];
        setCourts(
          list.filter((c: Court) => c.status === 'available' && !c.isWalkUp)
        );
      }
    });
  }, [booking, visible]);

  // Fetch availability whenever date or court changes. The booking being
  // edited doesn't block itself, so the user can keep its times and change
  // only e.g. the length.
  useEffect(() => {
    if (!booking || !courtId || !date) return;
    let cancelled = false;
    (async () => {
      const res = await api.get(`/api/court-config/${courtId}/availability?date=${date}`);
      if (cancelled || !res.success || !res.data) return;
      const raw = booking.bookingDate as unknown as string | Date;
      const originalDate = typeof raw === 'string' ? raw.slice(0, 10) : new Date(raw).toISOString().slice(0, 10);
      const exclude =
        courtId === booking.courtId && date === originalDate
          ? { startTime: booking.startTime, endTime: booking.endTime }
          : undefined;
      setSlots(buildBookingTimeSlots(res.data as CourtAvailabilityData, date, toDateString(new Date()), exclude));
    })();
    return () => { cancelled = true; };
  }, [booking, courtId, date]);

  const availableStarts = useMemo(
    () => slots.filter((s) => s.available).map((s) => s.startTime.slice(0, 5)),
    [slots],
  );

  // Valid end times for the chosen start: every 15 minutes up to the next
  // taken time or closing, capped at 4 hours.
  const availableEnds = useMemo(() => {
    if (!startTime || slots.length === 0) return [];
    const startMin = toMinutes(startTime);
    let maxEnd = Math.min(startMin + 240, toMinutes(slots[slots.length - 1].endTime));
    for (const s of slots) {
      const m = toMinutes(s.startTime);
      if (m >= startMin && !s.available) {
        maxEnd = Math.min(maxEnd, m);
        break;
      }
    }
    const ends: string[] = [];
    for (let m = startMin + BOOKING_TIME_STEP_MINUTES; m <= maxEnd; m += BOOKING_TIME_STEP_MINUTES) {
      ends.push(fromMinutes(m));
    }
    return ends;
  }, [startTime, slots]);

  // If the current end is no longer valid, snap to the first valid end.
  useEffect(() => {
    if (availableEnds.length > 0 && !availableEnds.includes(endTime)) {
      setEndTime(availableEnds[0]);
    }
  }, [availableEnds]);

  if (!booking) return null;

  async function handleSave() {
    if (!booking) return;
    if (toMinutes(endTime) <= toMinutes(startTime)) {
      showAlert('Invalid Time', 'End time must be after start time.');
      return;
    }

    setSaving(true);
    setViolations([]);

    if (deerLakeReservationTypes && !editBookingType) {
      showAlert('Reservation type', 'Please select a reservation type.');
      hapticError();
      setSaving(false);
      return;
    }

    const startTimeFull = `${startTime}:00`;
    const endTimeFull = `${endTime}:00`;
    const durationMinutes = toMinutes(endTime) - toMinutes(startTime);

    const createRes = await paymentApi.bookings.create({
      courtId,
      facilityId: booking.facilityId,
      userId: booking.userId,
      bookingDate: date,
      startTime: startTimeFull,
      endTime: endTimeFull,
      durationMinutes,
      bookingType: editBookingType || undefined,
      notes: booking.notes,
      excludeBookingId: booking.id,
      ...courtBookingCheckoutUrls(),
    });

    if (createRes.requiresPayment && createRes.checkoutUrl) {
      setSaving(false);
      showAlert(
        'Payment required',
        'Changing this reservation requires payment. Keep your current booking, or cancel and rebook from the Book tab.'
      );
      return;
    }

    if (!createRes.success) {
      hapticError();
      setSaving(false);
      if (createRes.ruleViolations && createRes.ruleViolations.length > 0) {
        setViolations(createRes.ruleViolations as RuleViolation[]);
      } else {
        showAlert('Error', createRes.error || 'Could not update booking.');
      }
      return;
    }

    // New booking confirmed — release the original so the court is not double-held
    await api.delete(`/api/bookings/${booking.id}?userId=${booking.userId}`);

    setSaving(false);
    hapticSuccess();
    onSaved();
    onClose();
    const court = courts.find((c) => c.id === courtId);
    offerAddBookingToCalendar(
      'Your booking was updated.',
      bookingWithDetailsToCalendarDetails({
        ...booking,
        courtName: court?.name || booking.courtName,
        bookingDate: date,
        startTime: startTimeFull,
        endTime: endTimeFull,
      }),
      { alertTitle: 'Updated' }
    );
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'overFullScreen' : undefined}
      onRequestClose={onClose}
    >
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          <View style={styles.header}>
            <Text style={styles.title}>Edit Booking</Text>
            <TouchableOpacity onPress={onClose}>
              <Ionicons name="close" size={24} color={Colors.textSecondary} />
            </TouchableOpacity>
          </View>

          {/* flexShrink (not flex: 1): the sheet is content-sized with a maxHeight, and a
              flex-grow child measures to zero height there, hiding the whole form. */}
          <ScrollView style={styles.formScroll} contentContainerStyle={{ paddingBottom: Spacing.xl }}>
            {/* Date */}
            <Text style={styles.label}>Date</Text>
            <TouchableOpacity
              style={styles.dateRow}
              onPress={() => setShowCalendar(!showCalendar)}
            >
              <Ionicons name="calendar-outline" size={18} color={Colors.primary} />
              <Text style={styles.dateText}>
                {new Date(date + 'T00:00:00').toLocaleDateString('en-US', {
                  weekday: 'long', month: 'long', day: 'numeric',
                })}
              </Text>
              <Ionicons
                name={showCalendar ? 'chevron-up' : 'chevron-down'}
                size={18}
                color={Colors.textMuted}
              />
            </TouchableOpacity>
            {showCalendar && (
              <MiniCalendar
                selectedDate={date}
                onSelectDate={(d) => { setDate(d); setShowCalendar(false); }}
                minDate={toDateString(new Date())}
              />
            )}

            {/* Court */}
            <Text style={styles.label}>Court</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: Spacing.md }}>
              <View style={{ flexDirection: 'row', gap: Spacing.sm }}>
                {courts.map(c => (
                  <TouchableOpacity
                    key={c.id}
                    style={[styles.courtChip, courtId === c.id && styles.courtChipSelected]}
                    onPress={() => setCourtId(c.id)}
                  >
                    <Text style={[styles.courtChipText, courtId === c.id && styles.courtChipTextSelected]}>
                      {c.name}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </ScrollView>

            {/* Times */}
            <Text style={styles.label}>Time</Text>
            {availableStarts.length === 0 ? (
              <View style={styles.unavailable}>
                <Ionicons name="alert-circle-outline" size={16} color={Colors.warning} />
                <Text style={styles.unavailableText}>
                  No times available on this date. Pick another date or court.
                </Text>
              </View>
            ) : (
              <View style={styles.timePickerRow}>
                <TimePicker
                  label="Start"
                  times={availableStarts}
                  selectedTime={startTime}
                  onSelect={setStartTime}
                />
                <View style={styles.timeDivider}>
                  <Text style={styles.timeDividerText}>to</Text>
                </View>
                <TimePicker
                  label="End"
                  times={availableEnds}
                  selectedTime={endTime}
                  onSelect={setEndTime}
                />
              </View>
            )}

            {/* Reservation type — editable, as on web */}
            <Text style={styles.label}>
              {deerLakeReservationTypes ? 'Reservation Type' : 'Reservation Type (Optional)'}
            </Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              style={styles.typeScroll}
            >
              <View style={styles.typeRow}>
                {reservationTypeOptions.map(({ key, label }) => (
                  <TouchableOpacity
                    key={key}
                    style={[styles.typeChip, editBookingType === key && styles.typeChipSelected]}
                    onPress={() => setEditBookingType(key)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: editBookingType === key }}
                    accessibilityLabel={`Reservation type ${label}`}
                  >
                    <Text
                      style={[
                        styles.typeChipText,
                        editBookingType === key && styles.typeChipTextSelected,
                      ]}
                    >
                      {label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </ScrollView>

            {/* Rule violations */}
            {violations.length > 0 && (
              <View style={styles.violationsBox}>
                <Text style={styles.violationsTitle}>Cannot save — booking violates facility rules:</Text>
                {violations.map((v, i) => (
                  <View key={i} style={styles.violationRow}>
                    <Ionicons name="alert-circle-outline" size={16} color={Colors.error} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.violationName}>{v.ruleName}</Text>
                      <Text style={styles.violationMsg}>{v.message}</Text>
                    </View>
                  </View>
                ))}
                <Text style={styles.violationsFooter}>
                  Your original booking has been cancelled — please re-book from the Book tab with valid options.
                </Text>
              </View>
            )}
          </ScrollView>

          <TouchableOpacity
            style={[styles.saveButton, (saving || availableStarts.length === 0 || violations.length > 0) && styles.saveButtonDisabled]}
            onPress={handleSave}
            disabled={saving || availableStarts.length === 0 || violations.length > 0}
          >
            {saving ? (
              <ActivityIndicator color={Colors.textInverse} />
            ) : (
              <Text style={styles.saveButtonText}>Save Changes</Text>
            )}
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

// ── helpers ──
function pad(n: number): string {
  return String(n).padStart(2, '0');
}
function toMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
function fromMinutes(m: number): string {
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}
function toDateString(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: Colors.overlay, justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: Colors.card,
    borderTopLeftRadius: BorderRadius.lg,
    borderTopRightRadius: BorderRadius.lg,
    padding: Spacing.lg,
    maxHeight: '90%',
  },
  formScroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  header: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    marginBottom: Spacing.md,
  },
  title: { fontSize: FontSize.xl, fontFamily: FontFamily.bold, color: Colors.text },
  label: {
    fontSize: FontSize.xs, fontFamily: FontFamily.medium, color: Colors.textSecondary,
    textTransform: 'uppercase', letterSpacing: 0.3, marginBottom: Spacing.sm,
  },
  dateRow: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm,
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    padding: Spacing.md, marginBottom: Spacing.md,
  },
  dateText: { flex: 1, fontSize: FontSize.md, fontFamily: FontFamily.semiBold, color: Colors.text },
  courtChip: {
    paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full, backgroundColor: Colors.surface,
    borderWidth: 1, borderColor: Colors.border,
  },
  courtChipSelected: { backgroundColor: Colors.primary + '15', borderColor: Colors.primary },
  courtChipText: { fontSize: FontSize.sm, color: Colors.textSecondary },
  courtChipTextSelected: { color: Colors.primaryDark, fontFamily: FontFamily.semiBold },
  timePickerRow: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: Spacing.md },
  timeDivider: { paddingTop: Spacing.xl + Spacing.sm, paddingHorizontal: Spacing.sm },
  timeDividerText: { fontSize: FontSize.sm, color: Colors.textMuted, fontFamily: FontFamily.semiBold },
  unavailable: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm,
    backgroundColor: Colors.warning + '12', padding: Spacing.md,
    borderRadius: BorderRadius.md, marginBottom: Spacing.md,
  },
  unavailableText: { flex: 1, fontSize: FontSize.sm, color: Colors.text },
  typeScroll: {
    marginBottom: Spacing.sm,
  },
  typeRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  typeChip: {
    paddingVertical: Spacing.xs,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  typeChipSelected: {
    backgroundColor: Colors.primary,
    borderColor: Colors.primary,
  },
  typeChipText: {
    fontSize: FontSize.sm,
    color: Colors.text,
  },
  typeChipTextSelected: {
    color: Colors.textInverse,
    fontFamily: FontFamily.semiBold,
  },
  violationsBox: {
    backgroundColor: Colors.error + '08', borderRadius: BorderRadius.md,
    padding: Spacing.md, marginBottom: Spacing.md,
    borderLeftWidth: 3, borderLeftColor: Colors.error,
  },
  violationsTitle: {
    fontSize: FontSize.sm, fontFamily: FontFamily.bold, color: Colors.error,
    marginBottom: Spacing.sm,
  },
  violationRow: { flexDirection: 'row', gap: Spacing.sm, marginBottom: Spacing.sm },
  violationName: { fontSize: FontSize.sm, fontFamily: FontFamily.semiBold, color: Colors.text },
  violationMsg: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  violationsFooter: { fontSize: FontSize.xs, color: Colors.textMuted, marginTop: Spacing.xs },
  saveButton: {
    backgroundColor: Colors.primary, borderRadius: BorderRadius.md,
    paddingVertical: Spacing.md, alignItems: 'center',
  },
  saveButtonDisabled: { opacity: 0.5 },
  saveButtonText: { color: Colors.textInverse, fontSize: FontSize.md, fontFamily: FontFamily.bold },
});
