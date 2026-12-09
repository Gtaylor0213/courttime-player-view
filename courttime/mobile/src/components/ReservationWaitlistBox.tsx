/**
 * Court Waitlist inside the reservation sheet — mirrors web's
 * ReservationWaitlistPanel: members who don't hold the reservation join or
 * leave its waitlist; the holder sees how many are waiting; admins see the line
 * and can remove someone. Renders nothing unless the club has the waitlist on.
 */
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { waitlistEndpoints, type BookingWaitlistDto } from '../api/waitlist';
import {
  formatWaitlistTime,
  joinWaitlistButtonLabel,
  waitlistPositionLabel,
} from '../../../shared/utils/courtWaitlist';
import { showAlert } from '../utils/alert';
import { hapticError, hapticSuccess } from '../utils/haptics';
import { Button } from './Button';
import { Colors, Spacing, FontSize, BorderRadius, FontFamily } from '../constants/theme';

interface Props {
  reservation: {
    id: string;
    facilityId: string;
    courtId: string;
    bookingDate: string;
    startTime: string;
    endTime: string;
    bookingType?: string | null;
    status?: string;
  };
  isOwnReservation: boolean;
  isFacilityAdmin: boolean;
  /** The reservation has started or ended; nobody can join any more. */
  isPast: boolean;
}

export function ReservationWaitlistBox({ reservation, isOwnReservation, isFacilityAdmin, isPast }: Props) {
  const [view, setView] = useState<BookingWaitlistDto | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await waitlistEndpoints.forBooking(reservation.id);
    if (res.success && res.data) setView(res.data);
  }, [reservation.id]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!view?.enabled || reservation.status === 'cancelled') return null;

  const handleJoin = async () => {
    setBusy('join');
    const res = await waitlistEndpoints.join({
      facilityId: reservation.facilityId,
      courtId: reservation.courtId,
      bookingDate: String(reservation.bookingDate).slice(0, 10),
      startTime: reservation.startTime,
      endTime: reservation.endTime,
      bookingType: reservation.bookingType ?? null,
    });
    setBusy(null);
    if (!res.success) {
      hapticError();
      showAlert('Could not join the waitlist', res.error || 'Please try again.');
      return;
    }
    hapticSuccess();
    const position = res.data?.entry.position ?? null;
    showAlert(
      "You're on the waitlist",
      `${position ? `${waitlistPositionLabel(position)}. ` : ''}If this court opens up, we'll book it for you automatically and let you know.`
    );
    await load();
  };

  const handleLeave = async () => {
    if (!view.myEntry) return;
    setBusy('leave');
    const res = await waitlistEndpoints.leave(view.myEntry.id);
    setBusy(null);
    if (!res.success) {
      hapticError();
      showAlert('Could not leave the waitlist', res.error || 'Please try again.');
      return;
    }
    hapticSuccess();
    await load();
  };

  const handleRemove = (entryId: string, name: string) => {
    showAlert('Remove from waitlist?', `Remove ${name} from this waitlist? They'll be notified.`, [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setBusy(`remove-${entryId}`);
            const res = await waitlistEndpoints.adminRemove(entryId);
            setBusy(null);
            if (!res.success) {
              hapticError();
              showAlert('Could not remove them', res.error || 'Please try again.');
              return;
            }
            await load();
          })();
        },
      },
    ]);
  };

  const showMemberActions = !isOwnReservation && !isPast;
  const entries = view.entries ?? [];

  return (
    <View style={styles.box} testID="reservation-waitlist">
      <View style={styles.headerRow}>
        <Ionicons name="time-outline" size={16} color={Colors.textSecondary} />
        <Text style={styles.title}>Waitlist</Text>
        <Text style={styles.count}>
          {view.waitingCount === 0 ? 'nobody waiting' : `${view.waitingCount} waiting`}
        </Text>
      </View>

      {showMemberActions && view.myEntry ? (
        <>
          <Text style={styles.body}>
            {view.myEntry.status === 'promoting'
              ? 'Booking it for you now…'
              : `${waitlistPositionLabel(view.myEntry.position ?? 1)}. If this court opens up, we'll book it for you automatically.`}
          </Text>
          {view.myEntry.status === 'waiting' ? (
            <Button
              title="Leave waitlist"
              variant="secondary"
              onPress={() => void handleLeave()}
              loading={busy === 'leave'}
              disabled={busy !== null}
            />
          ) : null}
        </>
      ) : null}

      {showMemberActions && !view.myEntry ? (
        <>
          <Text style={styles.body}>
            Want this court? Join the waitlist and it's booked for you automatically if it opens up.
          </Text>
          <Button
            title={joinWaitlistButtonLabel(view.waitingCount)}
            onPress={() => void handleJoin()}
            loading={busy === 'join'}
            disabled={busy !== null}
          />
        </>
      ) : null}

      {isOwnReservation && !isFacilityAdmin && view.waitingCount > 0 ? (
        <Text style={styles.body}>
          {view.waitingCount === 1 ? '1 person is' : `${view.waitingCount} people are`} waiting for this
          court. If you can't make it, cancelling gives it to the next person in line.
        </Text>
      ) : null}

      {isFacilityAdmin && entries.length > 0 ? (
        <View style={styles.list}>
          {entries.map((e, index) => (
            <View key={e.id} style={[styles.row, index > 0 && styles.rowDivider]}>
              <View style={styles.flex1}>
                <Text style={styles.name} numberOfLines={1}>
                  {index + 1}. {e.fullName}
                </Text>
                <Text style={styles.meta}>
                  Wants {formatWaitlistTime(e.startTime)} – {formatWaitlistTime(e.endTime)}
                  {e.status === 'promoting' ? ' · booking now' : ''}
                </Text>
              </View>
              {e.status === 'waiting' ? (
                <TouchableOpacity
                  onPress={() => handleRemove(e.id, e.fullName)}
                  disabled={busy !== null}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${e.fullName} from the waitlist`}
                  hitSlop={8}
                >
                  {busy === `remove-${e.id}` ? (
                    <ActivityIndicator size="small" color={Colors.error} />
                  ) : (
                    <Text style={styles.removeText}>Remove</Text>
                  )}
                </TouchableOpacity>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: Spacing.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    gap: Spacing.sm,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { fontSize: FontSize.sm, fontFamily: FontFamily.semiBold, color: Colors.text },
  count: { fontSize: FontSize.sm, color: Colors.textSecondary },
  body: { fontSize: FontSize.sm, color: Colors.textSecondary, lineHeight: 20 },
  list: {
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.sm,
    backgroundColor: Colors.card,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
  },
  rowDivider: { borderTopWidth: 1, borderTopColor: Colors.border },
  flex1: { flex: 1 },
  name: { fontSize: FontSize.sm, fontFamily: FontFamily.semiBold, color: Colors.text },
  meta: { fontSize: FontSize.xs, color: Colors.textSecondary, marginTop: 2 },
  removeText: { fontSize: FontSize.xs, fontFamily: FontFamily.semiBold, color: Colors.error },
});
