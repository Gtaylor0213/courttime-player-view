/**
 * Asks a signed-in player for their home address when it's missing.
 *
 * Web sign-up has always required an address, but the app's sign-up didn't
 * until December 2026, so some players have none. Same rule as the app's
 * AddressGate (shared `needsAddressPrompt`). Mandatory: no close button,
 * Escape and outside clicks are ignored; "Log out" is the only other way out.
 */

import { useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { playerProfileApi } from '../api/client';
import { useAuth } from '../contexts/AuthContext';
import {
  US_STATE_CODES,
  normalizeUserAddress,
  validateUserAddress,
  type UserAddressField,
} from '../../shared/utils/userAddress';

export function AddressRequiredDialog() {
  const { user, updateProfile, logout } = useAuth();
  const [address, setAddress] = useState({
    streetAddress: user?.streetAddress || '',
    city: user?.city || '',
    state: user?.state || '',
    zipCode: user?.zipCode || '',
  });
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<UserAddressField, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!user) return null;

  const set = (field: UserAddressField, value: string) => {
    setAddress((prev) => ({ ...prev, [field]: value }));
    if (fieldErrors[field]) setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
  };

  const handleSubmit = async () => {
    if (submitting) return;
    const nextErrors = validateUserAddress(address);
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setSubmitting(true);
    setError(null);
    const clean = normalizeUserAddress(address);
    try {
      const res = await playerProfileApi.updateProfile(user.id, clean);
      if (res.success) {
        await updateProfile(clean);
      } else {
        setError(res.error || 'Could not save your address. Please try again.');
      }
    } catch (err) {
      console.error('Failed to save address:', err);
      setError('Could not save your address. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const fieldError = (field: UserAddressField) =>
    fieldErrors[field] ? <p className="text-sm text-red-500 mt-1">{fieldErrors[field]}</p> : null;

  return (
    <Dialog open onOpenChange={() => { /* mandatory — cannot be dismissed without saving */ }}>
      <DialogContent
        className="max-w-md"
        onEscapeKeyDown={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>Add Your Address</DialogTitle>
          <DialogDescription>
            Your club needs your home address on file. Please add it to keep using CourtTime.
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          <div>
            <Label htmlFor="address-gate-street">Street Address *</Label>
            <Input
              id="address-gate-street"
              value={address.streetAddress}
              onChange={(e) => set('streetAddress', e.target.value)}
              placeholder="123 Main St"
              autoComplete="street-address"
              className={fieldErrors.streetAddress ? 'border-red-500' : ''}
              autoFocus
            />
            {fieldError('streetAddress')}
          </div>

          <div>
            <Label htmlFor="address-gate-city">City *</Label>
            <Input
              id="address-gate-city"
              value={address.city}
              onChange={(e) => set('city', e.target.value)}
              placeholder="City"
              autoComplete="address-level2"
              className={fieldErrors.city ? 'border-red-500' : ''}
            />
            {fieldError('city')}
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <Label htmlFor="address-gate-state">State *</Label>
              <Select value={address.state} onValueChange={(value) => set('state', value)}>
                <SelectTrigger id="address-gate-state" className={fieldErrors.state ? 'border-red-500' : ''}>
                  <SelectValue placeholder="State" />
                </SelectTrigger>
                <SelectContent>
                  {US_STATE_CODES.map((code) => (
                    <SelectItem key={code} value={code}>{code}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {fieldError('state')}
            </div>
            <div className="col-span-2">
              <Label htmlFor="address-gate-zip">ZIP Code *</Label>
              <Input
                id="address-gate-zip"
                value={address.zipCode}
                onChange={(e) => set('zipCode', e.target.value)}
                placeholder="30092"
                inputMode="numeric"
                autoComplete="postal-code"
                maxLength={10}
                className={fieldErrors.zipCode ? 'border-red-500' : ''}
              />
              {fieldError('zipCode')}
            </div>
          </div>

          {error && <p className="text-sm text-red-600">{error}</p>}

          <div className="flex items-center justify-between pt-1">
            <Button type="button" variant="ghost" onClick={() => void logout()}>
              Log out
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? 'Saving...' : 'Save & Continue'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
