/**
 * Street / city / state / ZIP inputs. Used by sign-up and the
 * "add your address" gate so both collect the same four fields web does.
 */

import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type TextStyle } from 'react-native';
import { Colors, Spacing, FontSize, FontFamily } from '../constants/theme';
import type { UserAddressField } from '../../../shared/utils/userAddress';
import { Input } from './Input';

export type AddressValues = Record<UserAddressField, string>;
export const EMPTY_ADDRESS: AddressValues = { streetAddress: '', city: '', state: '', zipCode: '' };

interface Props {
  value: AddressValues;
  onChange: (next: AddressValues) => void;
  errors?: Partial<Record<UserAddressField, string>>;
  /** Lets a screen match its own label and input look. */
  labelStyle?: StyleProp<TextStyle>;
  inputStyle?: StyleProp<TextStyle>;
}

export function AddressFields({ value, onChange, errors = {}, labelStyle, inputStyle }: Props) {
  const set = (field: UserAddressField) => (text: string) => onChange({ ...value, [field]: text });

  return (
    <View style={styles.container}>
      <Text style={[styles.label, labelStyle]}>Street Address *</Text>
      <Input
        style={inputStyle}
        value={value.streetAddress}
        onChangeText={set('streetAddress')}
        placeholder="123 Main St"
        autoComplete="street-address"
        textContentType="fullStreetAddress"
        hasError={Boolean(errors.streetAddress)}
        accessibilityLabel="Street address"
      />
      {errors.streetAddress ? <Text style={styles.error}>{errors.streetAddress}</Text> : null}

      <Text style={[styles.label, labelStyle]}>City *</Text>
      <Input
        style={inputStyle}
        value={value.city}
        onChangeText={set('city')}
        placeholder="City"
        autoComplete="postal-address-locality"
        textContentType="addressCity"
        hasError={Boolean(errors.city)}
        accessibilityLabel="City"
      />
      {errors.city ? <Text style={styles.error}>{errors.city}</Text> : null}

      <View style={styles.row}>
        <View style={styles.stateField}>
          <Text style={[styles.label, labelStyle]}>State *</Text>
          <Input
            style={inputStyle}
            value={value.state}
            onChangeText={(text) => set('state')(text.toUpperCase())}
            placeholder="GA"
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={2}
            autoComplete="postal-address-region"
            textContentType="addressState"
            hasError={Boolean(errors.state)}
            accessibilityLabel="State"
          />
        </View>
        <View style={styles.zipField}>
          <Text style={[styles.label, labelStyle]}>ZIP Code *</Text>
          <Input
            style={inputStyle}
            value={value.zipCode}
            onChangeText={set('zipCode')}
            placeholder="30092"
            keyboardType="number-pad"
            maxLength={10}
            autoComplete="postal-code"
            textContentType="postalCode"
            hasError={Boolean(errors.zipCode)}
            accessibilityLabel="ZIP code"
          />
        </View>
      </View>
      {errors.state ? <Text style={styles.error}>{errors.state}</Text> : null}
      {errors.zipCode ? <Text style={styles.error}>{errors.zipCode}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: Spacing.sm,
  },
  row: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  stateField: {
    flex: 1,
    gap: Spacing.sm,
  },
  zipField: {
    flex: 2,
    gap: Spacing.sm,
  },
  label: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.medium,
    color: Colors.text,
    marginTop: Spacing.xs,
  },
  error: {
    fontSize: FontSize.sm,
    color: Colors.error,
  },
});
