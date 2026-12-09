/**
 * My Reservations → Waitlists — mirrors web's MyWaitlistsSection: the member's
 * court waitlists with their place in line and a Leave button, plus ones that
 * ended recently (booked for them, passed over, expired). Hidden when empty.
 */
import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { waitlistEndpoints, type MyWaitlistEntryDto } from '../api/waitlist';
import { formatWaitlistSlot, waitlistStatusLabel } from '../../../shared/utils/courtWaitlist';
import { showAlert } from '../utils/alert';
import { hapticError, hapticSuccess } from '../utils/haptics';
import { Button } from './Button';
import { Colors, Spacing, FontSize, BorderRadius, FontFamily } from '../constants/theme';

function statusColor(status: MyWaitlistEntryDto['status']): string {
  switch (status) {
    case 'waiting':
    case 'promoting':
      return Colors.info;
    case 'promoted':
      return Colors.success;
    case 'skipped':
      return Colors.warning;
    default:
      return Colors.textMuted;
  }
}

export function MyWaitlistsSection({ refreshKey = 0 }: { refreshKey?: number }) {
  const [entries, setEntries] = useState<MyWaitlistEntryDto[]>([]);
  const [leavingId, setLeavingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await waitlistEndpoints.mine();
    if (res.success) setEntries(res.data?.entries ?? []);
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (entries.length === 0) return null;

  const handleLeave = async (entry: MyWaitlistEntryDto) => {
    setLeavingId(entry.id);
    const res = await waitlistEndpoints.leave(entry.id);
    setLeavingId(null);
    if (!res.success) {
      hapticError();
      showAlert('Could not leave the waitlist', res.error || 'Please try again.');
      return;
    }
    hapticSuccess();
    await load();
  };

  return (
    <View style={styles.section} testID="my-waitlists">
      <Text style={styles.heading} accessibilityRole="header">
        Waitlists
      </Text>
      {entries.map((entry) => {
        const color = statusColor(entry.status);
        return (
          <View key={entry.id} style={styles.card}>
            <View style={styles.titleRow}>
              <Text style={styles.court} numberOfLines={1}>
                {entry.courtName}
              </Text>
              <View style={[styles.badge, { borderColor: color }]}>
                <Text style={[styles.badgeText, { color }]}>
                  {waitlistStatusLabel(entry.status, entry.position)}
                </Text>
              </View>
            </View>
            <View style={styles.metaRow}>
              <Ionicons name="time-outline" size={14} color={Colors.textSecondary} />
              <Text style={styles.meta}>
                {formatWaitlistSlot(entry.bookingDate, entry.startTime, entry.endTime)}
              </Text>
            </View>
            <View style={styles.metaRow}>
              <Ionicons name="location-outline" size={14} color={Colors.textMuted} />
              <Text style={styles.metaMuted}>
                {entry.facilityName}
                {entry.status === 'waiting' && entry.waitingCount > 1
                  ? ` · ${entry.waitingCount} waiting`
                  : ''}
              </Text>
            </View>
            {entry.skipReason && entry.status !== 'waiting' ? (
              <Text style={styles.reason}>{entry.skipReason}</Text>
            ) : null}
            {entry.status === 'waiting' ? (
              <Button
                title="Leave"
                variant="secondary"
                onPress={() => void handleLeave(entry)}
                loading={leavingId === entry.id}
                disabled={leavingId !== null}
                accessibilityLabel={`Leave the waitlist for ${entry.courtName}`}
                style={styles.leave}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: Spacing.sm, marginBottom: Spacing.md },
  heading: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semiBold,
    color: Colors.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  card: {
    backgroundColor: Colors.card,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    gap: 4,
  },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, flexWrap: 'wrap' },
  court: { fontSize: FontSize.md, fontFamily: FontFamily.semiBold, color: Colors.text, flexShrink: 1 },
  badge: {
    borderWidth: 1,
    borderRadius: BorderRadius.full,
    paddingHorizontal: Spacing.sm,
    paddingVertical: 2,
  },
  badgeText: { fontSize: FontSize.xs, fontFamily: FontFamily.semiBold },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  meta: { fontSize: FontSize.sm, color: Colors.textSecondary },
  metaMuted: { fontSize: FontSize.xs, color: Colors.textMuted },
  reason: { fontSize: FontSize.xs, color: Colors.textSecondary },
  leave: { marginTop: Spacing.sm },
});
