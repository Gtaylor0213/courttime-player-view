/**
 * Admin Members: search/list, roles, suspension, strikes, and payment lockout.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams } from 'expo-router';
import { useAuth } from '../../src/contexts/AuthContext';
import {
  getFacilityMembers,
  updateMember,
  setMemberAdmin,
  setMemberSubAdmin,
  setMemberViewOnly,
  removeMember,
  getStrikesForUser,
  issueStrike,
  revokeStrike,
  type AdminMemberRow,
  type AdminStrikeRow,
  type StrikeType,
} from '../../src/api/admin';
import { parseAdminLockoutMembers } from '../../src/utils/adminPaymentLockout';
import { AdminPaymentLockoutCard } from '../../src/components/AdminPaymentLockoutCard';
import { isStripeConnectReadyFromResponse } from '../../../shared/api/core';
import {
  filterAndSortMembers,
  formatMemberAddress,
  memberAddressText,
  MEMBER_SORT_OPTIONS,
  type MemberSortKey,
} from '../../../shared/utils/memberListFilter';
import { api } from '../../src/api/client';
import { Card } from '../../src/components/Card';
import { Input } from '../../src/components/Input';
import { Button } from '../../src/components/Button';
import { Colors, Spacing, FontSize, BorderRadius, FontFamily } from '../../src/constants/theme';
import { createRouteErrorBoundary } from '../../src/components/RouteErrorBoundary';
import { showAlert, showApiErrorAlert } from '../../src/utils/alert';

export const ErrorBoundary = createRouteErrorBoundary('Admin Members');

const SUSPEND_OPTIONS = [
  { label: '1 day', days: 1 },
  { label: '3 days', days: 3 },
  { label: '7 days', days: 7 },
  { label: '14 days', days: 14 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: 'Indefinite', days: null },
];

const STRIKE_TYPES: { type: StrikeType; label: string }[] = [
  { type: 'no_show', label: 'No Show' },
  { type: 'late_cancel', label: 'Late Cancellation' },
  { type: 'manual', label: 'Manual' },
];

export default function AdminMembersScreen() {
  const { facilityId } = useAuth();
  const [refreshing, setRefreshing] = useState(false);
  const [members, setMembers] = useState<AdminMemberRow[]>([]);
  const [stripeConnected, setStripeConnected] = useState(true);
  const [search, setSearch] = useState('');
  // Membership-request pushes open this screen with ?status=pending.
  const { status: statusParam } = useLocalSearchParams<{ status?: string }>();
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'pending' | 'suspended' | 'expired'>(
    statusParam === 'pending' ? 'pending' : 'all'
  );
  const [lastNameFilter, setLastNameFilter] = useState('');
  const [addressFilter, setAddressFilter] = useState('');
  const [joinedFrom, setJoinedFrom] = useState('');
  const [joinedTo, setJoinedTo] = useState('');
  const [sortBy, setSortBy] = useState<MemberSortKey>('default');
  const [showFilters, setShowFilters] = useState(false);
  const [selected, setSelected] = useState<AdminMemberRow | null>(null);

  const loadData = useCallback(async () => {
    if (!facilityId) return;
    const [membersRes, stripeRes] = await Promise.all([
      getFacilityMembers(facilityId),
      api.get(`/api/stripe/connect/status?clubId=${encodeURIComponent(facilityId)}`),
    ]);
    if (membersRes.success && membersRes.data) {
      setMembers(membersRes.data.members || []);
    } else {
      showApiErrorAlert(membersRes, 'Could not load members');
    }
    setStripeConnected(isStripeConnectReadyFromResponse(stripeRes));
  }, [facilityId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await loadData();
    setRefreshing(false);
  }, [loadData]);

  const filtered = useMemo(() => {
    const list = filterAndSortMembers(members, {
      search,
      status: statusFilter,
      lastName: lastNameFilter,
      address: addressFilter,
      joinedFrom,
      joinedTo,
      sort: sortBy,
    });
    return list.slice(0, 60);
  }, [members, search, statusFilter, lastNameFilter, addressFilter, joinedFrom, joinedTo, sortBy]);
  const extraFilterCount =
    [lastNameFilter, addressFilter, joinedFrom, joinedTo].filter((v) => v.trim()).length + (sortBy !== 'default' ? 1 : 0);
  const clearExtraFilters = () => {
    setLastNameFilter('');
    setAddressFilter('');
    setJoinedFrom('');
    setJoinedTo('');
    setSortBy('default');
  };
  const lockoutMembers = useMemo(() => parseAdminLockoutMembers(members), [members]);

  // Keep the modal's member fresh after any change (e.g. after a role toggle).
  useEffect(() => {
    if (!selected) return;
    const fresh = members.find((m) => m.userId === selected.userId);
    if (fresh) setSelected(fresh);
  }, [members, selected]);

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ padding: Spacing.md, paddingBottom: Spacing.xl }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Colors.primary} />}
    >
      <Card style={styles.card}>
        <Text style={styles.cardTitle}>Members ({members.length})</Text>
        <Input value={search} onChangeText={setSearch} placeholder="Search name, email, or address" />
        <View style={[styles.chipsWrap, { marginVertical: Spacing.sm }]}>
          {(['all', 'active', 'pending', 'suspended', 'expired'] as const).map((s) => (
            <TouchableOpacity
              key={s}
              style={[styles.chip, statusFilter === s && styles.chipSelected]}
              onPress={() => setStatusFilter(s)}
              accessibilityRole="button"
              accessibilityState={{ selected: statusFilter === s }}
              accessibilityLabel={s === 'all' ? 'All statuses' : `${s} members`}
            >
              <Text style={[styles.chipText, statusFilter === s && styles.chipTextSelected]}>{s === 'all' ? 'All' : s}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <View style={styles.filterToggleRow}>
          <TouchableOpacity
            onPress={() => setShowFilters((v) => !v)}
            accessibilityRole="button"
            accessibilityState={{ expanded: showFilters }}
            style={styles.filterToggle}
          >
            <Ionicons name="options-outline" size={16} color={Colors.primary} />
            <Text style={styles.filterToggleText}>
              Filter & sort{extraFilterCount ? ` (${extraFilterCount})` : ''}
            </Text>
            <Ionicons name={showFilters ? 'chevron-up' : 'chevron-down'} size={14} color={Colors.primary} />
          </TouchableOpacity>
          {extraFilterCount ? (
            <TouchableOpacity onPress={clearExtraFilters} accessibilityRole="button">
              <Text style={styles.actionCancel}>Clear</Text>
            </TouchableOpacity>
          ) : null}
        </View>
        {showFilters ? (
          <View style={{ marginBottom: Spacing.sm }}>
            <Text style={styles.label}>Last name</Text>
            <Input value={lastNameFilter} onChangeText={setLastNameFilter} placeholder="Starts with" autoCorrect={false} />
            <Text style={styles.label}>Address</Text>
            <Input value={addressFilter} onChangeText={setAddressFilter} placeholder="Street, city, or zip" autoCorrect={false} />
            <View style={styles.dateRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.label}>Joined from</Text>
                <Input value={joinedFrom} onChangeText={setJoinedFrom} placeholder="YYYY-MM-DD" autoCapitalize="none" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.label}>Joined to</Text>
                <Input value={joinedTo} onChangeText={setJoinedTo} placeholder="YYYY-MM-DD" autoCapitalize="none" />
              </View>
            </View>
            <Text style={styles.label}>Sort by</Text>
            <View style={styles.chipsWrap}>
              {MEMBER_SORT_OPTIONS.map((option) => (
                <TouchableOpacity
                  key={option.value}
                  style={[styles.chip, sortBy === option.value && styles.chipSelected]}
                  onPress={() => setSortBy(option.value)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: sortBy === option.value }}
                  accessibilityLabel={`Sort by ${option.label}`}
                >
                  <Text style={[styles.chipText, sortBy === option.value && styles.chipTextSelected]}>{option.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ) : null}
        {filtered.length === 0 ? (
          <Text style={styles.emptyText}>No members match your search.</Text>
        ) : (
          filtered.map((m) => (
            <TouchableOpacity key={m.userId} style={styles.memberRow} onPress={() => setSelected(m)}>
              <View style={styles.memberMain}>
                <Text style={styles.memberName}>{m.fullName}</Text>
                <Text style={styles.memberEmail}>{m.email}</Text>
                {m.status === 'pending' ? (
                  // Pending requests show the whole address so an admin can vet it before approving.
                  memberAddressText(m) ? (
                    <Text style={styles.memberEmail}>{formatMemberAddress(m)}</Text>
                  ) : (
                    <Text style={styles.missingText}>No address on file</Text>
                  )
                ) : memberAddressText(m) || m.startDate ? (
                  <Text style={styles.memberEmail} numberOfLines={1}>
                    {[memberAddressText(m), m.startDate ? `Joined ${formatJoined(m.startDate)}` : '']
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                ) : null}
                <View style={styles.badgeRow}>
                  <StatusBadge status={m.status} />
                  {m.isFacilityAdmin ? <Badge label="Admin" color={Colors.primary} /> : null}
                  {m.isSubAdmin ? <Badge label="Sub-Admin" color={Colors.secondary} /> : null}
                  {m.isViewOnly ? <Badge label="View-only" color={Colors.textMuted} /> : null}
                  {m.isPaymentLocked ? <Badge label="Locked" color={Colors.error} /> : null}
                </View>
              </View>
              <Ionicons name="chevron-forward" size={18} color={Colors.textMuted} />
            </TouchableOpacity>
          ))
        )}
      </Card>

      <AdminPaymentLockoutCard
        facilityId={facilityId}
        members={lockoutMembers}
        stripeConnected={stripeConnected}
        onChanged={loadData}
      />

      <MemberDetailModal
        member={selected}
        facilityId={facilityId}
        onClose={() => setSelected(null)}
        onChanged={loadData}
      />
    </ScrollView>
  );
}

function formatJoined(startDate: string) {
  const [y, m, d] = startDate.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return startDate;
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function StatusBadge({ status }: { status: string }) {
  const color =
    status === 'active' ? Colors.success : status === 'suspended' ? Colors.error : Colors.warning;
  return <Badge label={status} color={color} />;
}

function Badge({ label, color }: { label: string; color: string }) {
  return (
    <View style={[styles.badge, { borderColor: color }]}>
      <Text style={[styles.badgeText, { color }]}>{label}</Text>
    </View>
  );
}

function MemberDetailModal({
  member,
  facilityId,
  onClose,
  onChanged,
}: {
  member: AdminMemberRow | null;
  facilityId: string | null | undefined;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [strikes, setStrikes] = useState<AdminStrikeRow[]>([]);
  const [strikeType, setStrikeType] = useState<StrikeType>('manual');
  const [strikeReason, setStrikeReason] = useState('');
  const [memberNumberDraft, setMemberNumberDraft] = useState('');
  useEffect(() => {
    setMemberNumberDraft(member?.memberNumber ?? '');
  }, [member?.userId, member?.memberNumber]);

  useEffect(() => {
    if (!member || !facilityId) {
      setStrikes([]);
      return;
    }
    void (async () => {
      const res = await getStrikesForUser(facilityId, member.userId);
      if (res.success && res.data) setStrikes(res.data.strikes || []);
    })();
  }, [member, facilityId]);

  if (!member || !facilityId) return null;

  async function run(action: () => Promise<{ success: boolean; error?: string }>) {
    setBusy(true);
    const res = await action();
    setBusy(false);
    if (!res.success) {
      showAlert('Failed', res.error || 'Something went wrong.');
      return false;
    }
    await onChanged();
    return true;
  }

  const suspend = (days: number | null) =>
    run(async () => {
      const suspendedUntil = days ? new Date(Date.now() + days * 86400000).toISOString() : null;
      return updateMember(facilityId, member.userId, { status: 'suspended', suspendedUntil });
    });

  const reactivate = () =>
    run(() => updateMember(facilityId, member.userId, { status: 'active', suspendedUntil: null }));

  const approve = () => run(() => updateMember(facilityId, member.userId, { status: 'active' }));

  const toggleAdmin = () => run(() => setMemberAdmin(facilityId, member.userId, !member.isFacilityAdmin));
  const toggleSubAdmin = () => run(() => setMemberSubAdmin(facilityId, member.userId, !member.isSubAdmin));
  const toggleViewOnly = () => run(() => setMemberViewOnly(facilityId, member.userId, !member.isViewOnly));

  const doRemove = () =>
    showAlert('Remove member?', `Remove ${member.fullName} from this facility?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () =>
          void run(() => removeMember(facilityId, member.userId)).then((ok) => {
            if (ok) onClose();
          }),
      },
    ]);

  const doIssueStrike = () =>
    run(async () => {
      const res = await issueStrike(facilityId, member.userId, strikeType, strikeReason.trim());
      if (res.success) {
        setStrikeReason('');
        const refreshed = await getStrikesForUser(facilityId, member.userId);
        if (refreshed.success && refreshed.data) setStrikes(refreshed.data.strikes || []);
      }
      return res;
    });

  const doRevoke = (strikeId: string) =>
    run(async () => {
      const res = await revokeStrike(strikeId, 'Revoked by admin');
      if (res.success) {
        const refreshed = await getStrikesForUser(facilityId, member.userId);
        if (refreshed.success && refreshed.data) setStrikes(refreshed.data.strikes || []);
      }
      return res;
    });

  return (
    <Modal
      visible
      transparent
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'overFullScreen' : undefined}
      onRequestClose={onClose}
    >
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>{member.fullName}</Text>
            <TouchableOpacity onPress={onClose} accessibilityLabel="Close">
              <Ionicons name="close" size={24} color={Colors.textSecondary} />
            </TouchableOpacity>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled">
            {member.firstName || member.lastName ? (
              <View style={styles.nameRow}>
                <View style={styles.nameCol}>
                  <Text style={styles.detailLabel}>First name</Text>
                  <Text style={styles.detailValue}>{member.firstName || '—'}</Text>
                </View>
                <View style={styles.nameCol}>
                  <Text style={styles.detailLabel}>Last name</Text>
                  <Text style={styles.detailValue}>{member.lastName || '—'}</Text>
                </View>
              </View>
            ) : null}
            <View style={styles.detailLine}>
              <Ionicons name="mail-outline" size={16} color={Colors.textMuted} />
              <Text style={styles.detailText} selectable>{member.email}</Text>
            </View>
            {member.phone ? (
              <View style={styles.detailLine}>
                <Ionicons name="call-outline" size={16} color={Colors.textMuted} />
                <Text style={styles.detailText} selectable>{member.phone}</Text>
              </View>
            ) : null}
            <View style={styles.detailLine}>
              <Ionicons name="location-outline" size={16} color={Colors.textMuted} />
              {memberAddressText(member) ? (
                <Text style={styles.detailText} selectable>{formatMemberAddress(member)}</Text>
              ) : (
                <Text style={[styles.detailText, styles.missingText]}>No address on file</Text>
              )}
            </View>

            <View style={styles.badgeRow}>
              <StatusBadge status={member.status} />
              {member.isFacilityAdmin ? <Badge label="Admin" color={Colors.primary} /> : null}
              {member.isSubAdmin ? <Badge label="Sub-Admin" color={Colors.secondary} /> : null}
              {member.isViewOnly ? <Badge label="View-only" color={Colors.textMuted} /> : null}
            </View>

            <Text style={styles.sectionLabel}>Member Number</Text>
            <View style={styles.memberNumberRow}>
              <Input
                value={memberNumberDraft}
                onChangeText={setMemberNumberDraft}
                placeholder="Enter member number"
                accessibilityLabel="Member number"
                style={{ flex: 1 }}
                autoCapitalize="characters"
              />
              <Button
                title="Save"
                onPress={() =>
                  run(() => updateMember(facilityId, member.userId, { memberNumber: memberNumberDraft.trim() || null }))
                }
                loading={busy}
                disabled={busy || (memberNumberDraft.trim() || '') === (member.memberNumber || '')}
                accessibilityLabel="Save member number"
              />
            </View>

            <Text style={styles.sectionLabel}>Membership</Text>
            <View style={styles.actionGrid}>
              {member.status === 'pending' ? (
                <Button title="Approve" onPress={approve} loading={busy} style={styles.gridBtn} />
              ) : null}
              {member.status === 'suspended' ? (
                <Button title="Reactivate" onPress={reactivate} loading={busy} style={styles.gridBtn} />
              ) : null}
            </View>
            {member.status !== 'suspended' ? (
              <>
                <Text style={styles.label}>Suspend for</Text>
                <View style={styles.chipsWrap}>
                  {SUSPEND_OPTIONS.map((opt) => (
                    <TouchableOpacity
                      key={opt.label}
                      style={styles.chip}
                      disabled={busy}
                      onPress={() => void suspend(opt.days)}
                    >
                      <Text style={styles.chipText}>{opt.label}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </>
            ) : null}

            <Text style={styles.sectionLabel}>Roles</Text>
            <View style={styles.actionGrid}>
              <Button
                title={member.isFacilityAdmin ? 'Remove Admin' : 'Make Admin'}
                variant="secondary"
                onPress={toggleAdmin}
                loading={busy}
                style={styles.gridBtn}
              />
              <Button
                title={member.isSubAdmin ? 'Remove Sub-Admin' : 'Make Sub-Admin'}
                variant="secondary"
                onPress={toggleSubAdmin}
                loading={busy}
                style={styles.gridBtn}
              />
              <Button
                title={member.isViewOnly ? 'Remove View-only' : 'Set View-only'}
                variant="secondary"
                onPress={toggleViewOnly}
                loading={busy}
                style={styles.gridBtn}
              />
            </View>

            <Text style={styles.sectionLabel}>Strikes</Text>
            {strikes.length === 0 ? (
              <Text style={styles.emptyText}>No strikes on record.</Text>
            ) : (
              strikes.map((s) => (
                <View key={s.id} style={styles.strikeRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.strikeType}>
                      {s.strike_type} {s.revoked ? '(revoked)' : ''}
                    </Text>
                    {s.strike_reason ? <Text style={styles.strikeReason}>{s.strike_reason}</Text> : null}
                  </View>
                  {!s.revoked ? (
                    <TouchableOpacity disabled={busy} onPress={() => void doRevoke(s.id)}>
                      <Text style={styles.actionCancel}>Revoke</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              ))
            )}
            <Text style={styles.label}>Issue a strike</Text>
            <View style={styles.chipsWrap}>
              {STRIKE_TYPES.map((t) => (
                <TouchableOpacity
                  key={t.type}
                  style={[styles.chip, strikeType === t.type && styles.chipSelected]}
                  onPress={() => setStrikeType(t.type)}
                >
                  <Text style={[styles.chipText, strikeType === t.type && styles.chipTextSelected]}>{t.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <Input value={strikeReason} onChangeText={setStrikeReason} placeholder="Reason (optional)" />
            <Button title="Issue Strike" variant="warning" onPress={doIssueStrike} loading={busy} style={{ marginTop: Spacing.sm }} />

            <Text style={styles.sectionLabel}>Danger zone</Text>
            <Button title="Remove from facility" variant="destructive" onPress={doRemove} loading={busy} />
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  card: { marginBottom: Spacing.md, padding: Spacing.md },
  cardTitle: { fontSize: FontSize.md, fontFamily: FontFamily.bold, color: Colors.text, marginBottom: Spacing.sm },
  emptyText: { fontSize: FontSize.sm, color: Colors.textMuted, marginTop: Spacing.sm },
  memberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingVertical: Spacing.sm,
    borderTopWidth: 1,
    borderTopColor: Colors.borderLight,
  },
  memberMain: { flex: 1 },
  filterToggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: Spacing.sm },
  filterToggle: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6 },
  filterToggleText: { fontSize: FontSize.sm, color: Colors.primary, fontFamily: FontFamily.semiBold },
  dateRow: { flexDirection: 'row', gap: Spacing.sm },
  memberName: { fontSize: FontSize.sm, fontFamily: FontFamily.bold, color: Colors.text },
  memberEmail: { fontSize: FontSize.xs, color: Colors.textSecondary, marginTop: 1 },
  badgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },
  badge: {
    borderWidth: 1,
    borderRadius: BorderRadius.full,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  badgeText: { fontSize: FontSize.xs, fontFamily: FontFamily.bold, textTransform: 'capitalize' },
  overlay: { flex: 1, backgroundColor: Colors.overlay, justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: Colors.card,
    borderTopLeftRadius: BorderRadius.lg,
    borderTopRightRadius: BorderRadius.lg,
    padding: Spacing.md,
    maxHeight: '88%',
  },
  sheetHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: Spacing.sm },
  sheetTitle: { flex: 1, marginRight: Spacing.sm, fontSize: FontSize.lg, fontFamily: FontFamily.bold, color: Colors.text },
  nameRow: { flexDirection: 'row', gap: Spacing.md, marginBottom: Spacing.sm },
  nameCol: { flex: 1 },
  detailLabel: { fontSize: FontSize.xs, color: Colors.textSecondary },
  detailValue: { fontSize: FontSize.sm, fontFamily: FontFamily.semiBold, color: Colors.text },
  detailLine: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.xs, marginBottom: 6 },
  detailText: { flex: 1, fontSize: FontSize.sm, color: Colors.textSecondary },
  missingText: { fontSize: FontSize.xs, fontStyle: 'italic', color: Colors.warning, marginTop: 1 },
  memberNumberRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, marginBottom: Spacing.sm },
  sectionLabel: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.bold,
    color: Colors.text,
    marginTop: Spacing.md,
    marginBottom: Spacing.xs,
  },
  label: { fontSize: FontSize.xs, color: Colors.textSecondary, fontFamily: FontFamily.medium, marginBottom: 6, marginTop: Spacing.xs },
  actionGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginBottom: Spacing.xs },
  gridBtn: { flexGrow: 1 },
  chipsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.xs, marginBottom: Spacing.sm },
  chip: {
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.full,
    paddingHorizontal: Spacing.sm,
    paddingVertical: 6,
    backgroundColor: Colors.surface,
  },
  chipSelected: { borderColor: Colors.primary, backgroundColor: Colors.primary + '15' },
  chipText: { fontSize: FontSize.xs, color: Colors.textSecondary },
  chipTextSelected: { color: Colors.primaryDark, fontFamily: FontFamily.bold },
  strikeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    borderTopWidth: 1,
    borderTopColor: Colors.borderLight,
  },
  strikeType: { fontSize: FontSize.sm, color: Colors.text, textTransform: 'capitalize', fontFamily: FontFamily.semiBold },
  strikeReason: { fontSize: FontSize.xs, color: Colors.textSecondary },
  actionCancel: { fontSize: FontSize.xs, color: Colors.error, fontFamily: FontFamily.bold },
});
