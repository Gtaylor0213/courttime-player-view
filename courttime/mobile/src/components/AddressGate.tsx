/**
 * Address gate.
 *
 * Until December 2026 the app's sign-up screen never asked for an address,
 * while web sign-up always required one. Players who joined through the app
 * (and any other player missing part of their address) are asked for it here
 * before they can keep using the app. Clubs rely on it for member lists,
 * resident checks and the accounts-per-address limit.
 *
 * Not dismissible: the Android back button is a no-op. The only ways past it
 * are saving a full address or logging out.
 */

import React, { useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { api } from '../api/client';
import { useAuth } from '../contexts/AuthContext';
import { Colors, Spacing, FontSize, BorderRadius, FontFamily } from '../constants/theme';
import {
  needsAddressPrompt,
  normalizeUserAddress,
  validateUserAddress,
  type UserAddressField,
} from '../../../shared/utils/userAddress';
import { AddressFields, type AddressValues } from './AddressFields';
import { Button } from './Button';

export function AddressGate() {
  const { user, updateUser, logout } = useAuth();
  const [address, setAddress] = useState<AddressValues>(() => ({
    // Keep whatever part of the address they already have.
    streetAddress: user?.streetAddress || '',
    city: user?.city || '',
    state: user?.state || '',
    zipCode: user?.zipCode || '',
  }));
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<UserAddressField, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!user || !needsAddressPrompt(user)) return null;

  const handleSubmit = async () => {
    if (submitting) return;
    const nextErrors = validateUserAddress(address);
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setSubmitting(true);
    setError(null);
    const clean = normalizeUserAddress(address);
    const res = await api.patch(`/api/player-profile/${user.id}`, clean);
    setSubmitting(false);

    if (res.success) {
      await updateUser(clean);
    } else {
      setError(res.error || 'Could not save your address. Please try again.');
    }
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => { /* mandatory */ }}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.backdrop}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.card}>
            <Text style={styles.title}>Add Your Address</Text>
            <Text style={styles.subtitle}>
              Your club needs your home address on file. Please add it to keep using CourtTime.
            </Text>

            <AddressFields
              value={address}
              onChange={(next) => {
                setAddress(next);
                if (Object.keys(fieldErrors).length > 0) setFieldErrors({});
              }}
              errors={fieldErrors}
            />

            {error ? <Text style={styles.error}>{error}</Text> : null}

            <View style={styles.actions}>
              <Button
                title={submitting ? 'Saving…' : 'Save & Continue'}
                onPress={handleSubmit}
                disabled={submitting}
              />
              <TouchableOpacity
                onPress={() => void logout()}
                accessibilityRole="button"
                style={styles.logout}
              >
                <Text style={styles.logoutText}>Log out</Text>
              </TouchableOpacity>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: Colors.overlay,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: Spacing.lg,
  },
  card: {
    backgroundColor: Colors.background,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
    gap: Spacing.sm,
  },
  title: {
    fontSize: FontSize.xl,
    fontFamily: FontFamily.bold,
    color: Colors.text,
  },
  subtitle: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
    lineHeight: 20,
  },
  error: {
    fontSize: FontSize.sm,
    color: Colors.error,
  },
  actions: {
    marginTop: Spacing.sm,
    gap: Spacing.xs,
  },
  logout: {
    alignItems: 'center',
    paddingVertical: Spacing.sm,
  },
  logoutText: {
    fontSize: FontSize.sm,
    color: Colors.textSecondary,
  },
});
