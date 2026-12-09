/**
 * Admin Booking Rules → Court Waitlist — mirrors web's WaitlistSettingsCard
 * (Court Management): turn the club's waitlist on or off, set its limits and
 * see what it has done. Saves on its own, outside the "Edit Rules" mode, like
 * the split-payments switch.
 */
import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  waitlistEndpoints,
  type WaitlistActivityDto,
  type WaitlistSettingsDto,
} from '../api/waitlist';
import { useFeatureFlags } from '../contexts/FeatureFlagContext';
import {
  WAITLIST_DEFAULTS,
  formatWaitlistSlot,
  validateWaitlistSettingsInput,
} from '../../../shared/utils/courtWaitlist';
import { showAlert } from '../utils/alert';
import { hapticError, hapticSuccess } from '../utils/haptics';
import { Button } from './Button';
import { Card } from './Card';
import { Input } from './Input';
import { Colors, Spacing, FontSize, BorderRadius, FontFamily } from '../constants/theme';

const EVENT_LABELS: Record<string, string> = {
  joined: 'Joined',
  left: 'Left',
  removed_by_admin: 'Removed by admin',
  promoted: 'Auto-booked',
  skipped: 'Passed over',
  payment_failed: 'Payment failed',
  expired: 'Expired',
};

export function WaitlistSettingsCard({ facilityId }: { facilityId: string }) {
  const { refreshFlags } = useFeatureFlags();
  const [settings, setSettings] = useState<WaitlistSettingsDto | null>(null);
  const [maxPerSlot, setMaxPerSlot] = useState(String(WAITLIST_DEFAULTS.maxPerSlot));
  const [saving, setSaving] = useState(false);
  const [activity, setActivity] = useState<WaitlistActivityDto[] | null>(null);
  const [showActivity, setShowActivity] = useState(false);

  const apply = (next: WaitlistSettingsDto) => {
    setSettings(next);
    setMaxPerSlot(String(next.maxPerSlot));
  };

  const load = useCallback(async () => {
    const res = await waitlistEndpoints.getSettings(facilityId);
    if (res.success && res.data) apply(res.data.settings);
  }, [facilityId]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (patch: Partial<WaitlistSettingsDto>, successMessage?: string) => {
    setSaving(true);
    const res = await waitlistEndpoints.updateSettings(facilityId, patch);
    setSaving(false);
    if (!res.success || !res.data) {
      hapticError();
      showAlert('Could not save', res.error || 'Could not save waitlist settings.');
      return;
    }
    hapticSuccess();
    apply(res.data.settings);
    if (patch.enabled !== undefined) void refreshFlags();
    if (successMessage) showAlert('Saved', successMessage);
  };

  const handleToggleEnabled = (next: boolean) => {
    if (next) {
      void save({ enabled: true });
      return;
    }
    showAlert('Turn off the waitlist?', 'Everyone waiting will be taken off and notified.', [
      { text: 'Keep it on', style: 'cancel' },
      { text: 'Turn off', style: 'destructive', onPress: () => void save({ enabled: false }) },
    ]);
  };

  const handleSaveLimits = () => {
    const error = validateWaitlistSettingsInput({ maxPerSlot });
    if (error) {
      showAlert('Check the limits', error);
      return;
    }
    void save({ maxPerSlot: Number(maxPerSlot) }, 'Waitlist limit saved.');
  };

  const toggleActivity = async () => {
    const next = !showActivity;
    setShowActivity(next);
    if (next) {
      setActivity(null);
      const res = await waitlistEndpoints.activity(facilityId);
      setActivity(res.success ? res.data?.activity ?? [] : []);
    }
  };

  if (!settings) return null;

  const limitsChanged = maxPerSlot !== String(settings.maxPerSlot);

  return (
    <Card style={styles.card} testID="waitlist-settings-card">
      <View style={styles.titleRow}>
        <Ionicons name="hourglass-outline" size={20} color={Colors.text} />
        <Text style={styles.title}>Court Waitlist</Text>
      </View>
      <Text style={styles.description}>
        When a court is taken, members can join its waitlist up until the reservation starts. If
        it's cancelled or moved, the court is booked automatically for the first person in line who
        can still book it under your rules.
      </Text>

      <View style={styles.body}>
        <View style={styles.rowBetween}>
          <View style={styles.flex}>
            <Text style={styles.label}>Waitlist on</Text>
            <Text style={styles.caption}>
              Turning it off ends every waitlist and tells the people on them.
            </Text>
          </View>
          <Switch
            value={settings.enabled}
            onValueChange={handleToggleEnabled}
            disabled={saving}
            trackColor={{ true: Colors.primary, false: Colors.border }}
            accessibilityLabel="Waitlist on"
          />
        </View>

        <View style={styles.field}>
          <Text style={styles.label}>People per time slot</Text>
          <Input
            value={maxPerSlot}
            onChangeText={setMaxPerSlot}
            keyboardType="number-pad"
            accessibilityLabel="People per time slot"
            editable={!saving}
          />
        </View>

        <Button
          title="Save limit"
          onPress={handleSaveLimits}
          disabled={saving || !limitsChanged}
          loading={saving && limitsChanged}
        />

        <View style={styles.rowBetween}>
          <View style={styles.flex}>
            <Text style={styles.label}>Allow more than one waitlist per member</Text>
            <Text style={styles.caption}>When off, a member can wait for one court at a time.</Text>
          </View>
          <Switch
            value={settings.allowMultiple}
            onValueChange={(v) => void save({ allowMultiple: v })}
            disabled={saving}
            trackColor={{ true: Colors.primary, false: Colors.border }}
            accessibilityLabel="Allow more than one waitlist per member"
          />
        </View>

        <Button
          title={showActivity ? 'Hide activity' : 'Show recent activity'}
          variant="secondary"
          onPress={() => void toggleActivity()}
        />

        {showActivity ? (
          <View style={styles.activity}>
            {activity === null ? (
              <Text style={styles.caption}>Loading…</Text>
            ) : activity.length === 0 ? (
              <Text style={styles.caption}>No waitlist activity yet.</Text>
            ) : (
              activity.map((a, i) => (
                <View key={a.id} style={[styles.activityRow, i > 0 && styles.activityDivider]}>
                  <Text style={styles.activityTitle}>
                    {EVENT_LABELS[a.event] ?? a.event} · {a.memberName}
                  </Text>
                  <Text style={styles.caption}>
                    {a.courtName}, {formatWaitlistSlot(a.bookingDate, a.startTime, a.endTime)}
                  </Text>
                  {a.reason ? <Text style={styles.reason}>{a.reason}</Text> : null}
                  <Text style={styles.caption}>
                    {new Date(a.createdAt).toLocaleString('en-US', {
                      month: 'short',
                      day: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                    {a.actorName && a.event === 'removed_by_admin' ? ` · by ${a.actorName}` : ''}
                  </Text>
                </View>
              ))
            )}
          </View>
        ) : null}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { padding: Spacing.md },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  title: { fontSize: FontSize.md, fontFamily: FontFamily.semiBold, color: Colors.text },
  description: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.xs, lineHeight: 20 },
  body: { marginTop: Spacing.md, gap: Spacing.md },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: Spacing.sm },
  flex: { flex: 1 },
  field: { gap: Spacing.xs },
  label: { fontSize: FontSize.sm, fontFamily: FontFamily.medium, color: Colors.text },
  caption: { fontSize: FontSize.xs, color: Colors.textMuted },
  reason: { fontSize: FontSize.xs, color: Colors.textSecondary },
  activity: {
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    padding: Spacing.sm,
  },
  activityRow: { paddingVertical: Spacing.sm, gap: 2 },
  activityDivider: { borderTopWidth: 1, borderTopColor: Colors.border },
  activityTitle: { fontSize: FontSize.sm, fontFamily: FontFamily.semiBold, color: Colors.text },
});
