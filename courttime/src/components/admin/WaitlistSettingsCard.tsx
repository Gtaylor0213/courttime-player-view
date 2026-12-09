import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Switch } from '../ui/switch';
import { waitlistApi, type WaitlistActivityDto, type WaitlistSettingsDto } from '../../api/client';
import { useAppContext } from '../../contexts/AppContext';
import {
  WAITLIST_DEFAULTS,
  WAITLIST_MAX_PER_SLOT_LIMIT,
  formatWaitlistSlot,
  validateWaitlistSettingsInput,
} from '../../../shared/utils/courtWaitlist';

const EVENT_LABELS: Record<string, string> = {
  joined: 'Joined',
  left: 'Left',
  removed_by_admin: 'Removed by admin',
  promoted: 'Auto-booked',
  skipped: 'Passed over',
  payment_failed: 'Payment failed',
  expired: 'Expired',
};

/**
 * Court Management → Court Waitlist: turn the club's waitlist on or off, set
 * its limits, and see what it has done (auto-bookings, skips and why).
 */
export function WaitlistSettingsCard({ facilityId }: { facilityId: string }) {
  const { refreshEnabledFeatures } = useAppContext();
  const [settings, setSettings] = useState<WaitlistSettingsDto | null>(null);
  const [maxPerSlot, setMaxPerSlot] = useState(String(WAITLIST_DEFAULTS.maxPerSlot));
  const [saving, setSaving] = useState(false);
  const [activity, setActivity] = useState<WaitlistActivityDto[] | null>(null);
  const [showActivity, setShowActivity] = useState(false);

  const load = useCallback(async () => {
    const res = await waitlistApi.getSettings(facilityId);
    if (res.success && res.data) {
      setSettings(res.data.settings);
      setMaxPerSlot(String(res.data.settings.maxPerSlot));
    }
  }, [facilityId]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (patch: Partial<WaitlistSettingsDto>, successMessage: string) => {
    setSaving(true);
    try {
      const res = await waitlistApi.updateSettings(facilityId, patch);
      if (!res.success || !res.data) {
        toast.error(res.error || 'Could not save waitlist settings');
        return;
      }
      setSettings(res.data.settings);
      setMaxPerSlot(String(res.data.settings.maxPerSlot));
      if (patch.enabled !== undefined) refreshEnabledFeatures?.();
      toast.success(successMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveLimits = () => {
    const error = validateWaitlistSettingsInput({ maxPerSlot });
    if (error) {
      toast.error(error);
      return;
    }
    void save({ maxPerSlot: Number(maxPerSlot) }, 'Waitlist settings saved');
  };

  const toggleActivity = async () => {
    const next = !showActivity;
    setShowActivity(next);
    if (next) {
      const res = await waitlistApi.activity(facilityId);
      setActivity(res.success ? res.data?.activity ?? [] : []);
    }
  };

  if (!settings) return null;

  const limitsChanged = maxPerSlot !== String(settings.maxPerSlot);

  return (
    <Card data-testid="waitlist-settings-card">
      <CardHeader>
        <CardTitle>Court Waitlist</CardTitle>
        <CardDescription>
          When a court is taken, members can join its waitlist up until the reservation starts. If it's cancelled or
          moved, the court is booked automatically for the first person in line who can still book it under your rules.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex items-center justify-between gap-4">
          <div>
            <Label htmlFor="waitlist-enabled" className="text-sm font-medium">
              Waitlist on
            </Label>
            <p className="text-xs text-gray-500">Turning it off ends every waitlist and tells the people on them.</p>
          </div>
          <Switch
            id="waitlist-enabled"
            checked={settings.enabled}
            disabled={saving}
            onCheckedChange={(checked) => {
              if (!checked && !confirm('Turn off the waitlist? Everyone waiting will be taken off and notified.')) return;
              void save({ enabled: checked }, checked ? 'Waitlist turned on' : 'Waitlist turned off');
            }}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1">
            <Label htmlFor="waitlist-max">People per time slot</Label>
            <Input
              id="waitlist-max"
              type="number"
              inputMode="numeric"
              min={1}
              max={WAITLIST_MAX_PER_SLOT_LIMIT}
              value={maxPerSlot}
              onChange={(e) => setMaxPerSlot(e.target.value)}
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div>
            <Label htmlFor="waitlist-multiple" className="text-sm font-medium">
              Allow more than one waitlist per member
            </Label>
            <p className="text-xs text-gray-500">When off, a member can wait for one court at a time.</p>
          </div>
          <Switch
            id="waitlist-multiple"
            checked={settings.allowMultiple}
            disabled={saving}
            onCheckedChange={(checked) => void save({ allowMultiple: checked }, 'Waitlist settings saved')}
          />
        </div>

        <div className="flex flex-col gap-2 sm:flex-row">
          <Button onClick={handleSaveLimits} disabled={saving || !limitsChanged} className="w-full sm:w-auto">
            Save limit
          </Button>
          <Button variant="outline" onClick={toggleActivity} className="w-full sm:w-auto">
            {showActivity ? 'Hide activity' : 'Show recent activity'}
          </Button>
        </div>

        {showActivity && (
          <div className="rounded-md border border-gray-200">
            {activity === null ? (
              <p className="p-3 text-sm text-gray-500">Loading…</p>
            ) : activity.length === 0 ? (
              <p className="p-3 text-sm text-gray-500">No waitlist activity yet.</p>
            ) : (
              <ul className="divide-y divide-gray-200 max-h-80 overflow-auto">
                {activity.map((a) => (
                  <li key={a.id} className="px-3 py-2 text-sm">
                    <div className="flex flex-wrap items-center gap-x-2">
                      <span className="font-medium text-gray-900">{EVENT_LABELS[a.event] ?? a.event}</span>
                      <span className="text-gray-700">{a.memberName}</span>
                      <span className="text-gray-500">
                        · {a.courtName}, {formatWaitlistSlot(a.bookingDate, a.startTime, a.endTime)}
                      </span>
                    </div>
                    {a.reason && <p className="text-xs text-gray-600">{a.reason}</p>}
                    <p className="text-xs text-gray-400">
                      {new Date(a.createdAt).toLocaleString('en-US', {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      })}
                      {a.actorName && a.event === 'removed_by_admin' ? ` · by ${a.actorName}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
