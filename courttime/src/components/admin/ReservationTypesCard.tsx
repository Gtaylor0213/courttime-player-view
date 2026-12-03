import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Check, Edit, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Badge } from '../ui/badge';
import { Switch } from '../ui/switch';
import { Checkbox } from '../ui/checkbox';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { adminApi } from '../../api/client';
import { useAppContext } from '../../contexts/AppContext';
import {
  setFacilityReservationTypes,
  useFacilityReservationTypesState,
} from '../../hooks/useFacilityReservationTypes';
import {
  RESERVATION_TYPE_COLORS,
  RESERVATION_TYPE_LABEL_MAX,
  parseFacilityReservationTypes,
  reservationTypeColor,
  type ReservationTypeConfig,
} from '../../../shared/constants/reservationTypeConfig';
import { reservationTypeSport } from '../../../shared/constants/bookingTypes';
import { sortCourtsForDisplay } from '../../../shared/utils/courtDisplayOrder';

export interface ReservationTypesCourt {
  id: string;
  name: string;
  courtNumber?: number | string | null;
  courtType?: string | null;
  status?: string;
}

interface Props {
  facilityId: string;
  courts: ReservationTypesCourt[];
}

interface Draft {
  /** Index in the list, or null for a new type. */
  index: number | null;
  key?: string;
  label: string;
  colorId: string;
  adminOnly: boolean;
  /** 'all', or the ticked court ids. */
  scope: 'all' | 'courts';
  courtIds: string[];
}

function TypeChip({ label, colorId }: { label: string; colorId: string }) {
  const color = reservationTypeColor(colorId);
  return (
    <span className={`inline-flex max-w-full items-center rounded-md border px-2 py-0.5 text-sm font-medium ${color?.color ?? ''}`}>
      <span className="truncate">{label || 'Untitled'}</span>
    </span>
  );
}

/**
 * Court Management → Reservation Types. Admins rename, recolor, add, delete,
 * reorder and court-limit the types members pick when they book. The club
 * starts on the list its feature flags give; the first save stores its own.
 */
export function ReservationTypesCard({ facilityId, courts }: Props) {
  const { enabledFeatures } = useAppContext();
  const { list, loaded } = useFacilityReservationTypesState(facilityId, enabledFeatures);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  // Nothing is editable until the club's saved list arrives, so a save can't
  // replace it with the flag defaults shown in the meantime.
  const busy = saving || !loaded;

  const sortedCourts = useMemo(
    () => sortCourtsForDisplay(courts.filter((c) => c.status !== 'closed').map((c) => ({ ...c, courtNumber: c.courtNumber ?? undefined, courtType: c.courtType ?? undefined }))),
    [courts],
  );
  const courtName = (id: string) => courts.find((c) => c.id === id)?.name;

  const scopeText = (t: ReservationTypeConfig) => {
    if (t.courtIds) {
      const names = sortedCourts.filter((c) => t.courtIds!.includes(c.id)).map((c) => c.name);
      const missing = t.courtIds.filter((id) => !courtName(id)).length;
      const shown = names.slice(0, 4).join(', ');
      const more = names.length - 4 + missing;
      return names.length === 0 ? 'No current courts' : more > 0 ? `${shown} +${more} more` : shown;
    }
    const sport = reservationTypeSport(t.key);
    return sport ? `All ${sport} courts` : 'All courts';
  };

  async function save(next: ReservationTypeConfig[], success: string): Promise<boolean> {
    setSaving(true);
    try {
      const res: any = await adminApi.saveReservationTypes(
        facilityId,
        next.map((t) => ({ key: t.key || undefined, label: t.label, colorId: t.colorId, adminOnly: t.adminOnly, courtIds: t.courtIds })),
      );
      const data = res?.success ? parseFacilityReservationTypes(res.data) : null;
      if (!data) {
        toast.error(res?.error || 'Could not save reservation types.');
        return false;
      }
      setFacilityReservationTypes(facilityId, data);
      toast.success(success);
      return true;
    } catch {
      toast.error('Could not save reservation types.');
      return false;
    } finally {
      setSaving(false);
    }
  }

  function openNew() {
    setDraft({ index: null, label: '', colorId: RESERVATION_TYPE_COLORS[0].id, adminOnly: false, scope: 'all', courtIds: [] });
  }

  function openEdit(index: number) {
    const t = list.types[index];
    setDraft({
      index,
      key: t.key,
      label: t.label,
      colorId: t.colorId,
      adminOnly: t.adminOnly,
      scope: t.courtIds ? 'courts' : 'all',
      courtIds: t.courtIds ?? [],
    });
  }

  async function saveDraft() {
    if (!draft) return;
    const label = draft.label.trim().replace(/\s+/g, ' ');
    if (!label) {
      toast.error('Give the type a name.');
      return;
    }
    if (list.types.some((t, i) => i !== draft.index && t.label.toLowerCase() === label.toLowerCase())) {
      toast.error(`There is already a type named "${label}".`);
      return;
    }
    if (draft.scope === 'courts' && draft.courtIds.length === 0) {
      toast.error('Pick at least one court, or choose All courts.');
      return;
    }
    const config: ReservationTypeConfig = {
      key: draft.key ?? '',
      label,
      colorId: draft.colorId,
      adminOnly: draft.adminOnly,
      courtIds: draft.scope === 'courts' ? draft.courtIds : null,
    };
    const next =
      draft.index === null
        ? [...list.types, config]
        : list.types.map((t, i) => (i === draft.index ? config : t));
    if (await save(next, draft.index === null ? `Added ${label}.` : `Saved ${label}.`)) setDraft(null);
  }

  async function remove(index: number) {
    const t = list.types[index];
    if (list.types.length <= 1) {
      toast.error('Keep at least one reservation type.');
      return;
    }
    if (!confirm(`Delete "${t.label}"? Members can no longer pick it. Reservations that already use it keep their label and color.`)) return;
    await save(list.types.filter((_, i) => i !== index), `Deleted ${t.label}.`);
  }

  async function move(index: number, delta: -1 | 1) {
    const to = index + delta;
    if (to < 0 || to >= list.types.length) return;
    const next = [...list.types];
    [next[index], next[to]] = [next[to], next[index]];
    await save(next, 'Order saved.');
  }

  async function resetToDefaults() {
    if (!confirm('Go back to the default reservation types? Your names, colors, court limits and added types are removed. Reservations that already use an added type keep its label and color.')) return;
    setSaving(true);
    try {
      const res: any = await adminApi.resetReservationTypes(facilityId);
      const data = res?.success ? parseFacilityReservationTypes(res.data) : null;
      if (!data) {
        toast.error(res?.error || 'Could not reset reservation types.');
        return;
      }
      setFacilityReservationTypes(facilityId, data);
      toast.success('Back to the default reservation types.');
    } finally {
      setSaving(false);
    }
  }

  const toggleCourt = (id: string, on: boolean) =>
    setDraft((d) => d && { ...d, courtIds: on ? [...d.courtIds, id] : d.courtIds.filter((c) => c !== id) });

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              Reservation Types
              {!list.customized && <Badge variant="secondary">Defaults</Badge>}
            </CardTitle>
            <CardDescription className="mt-1">
              The types members choose from when they book, and the colors they show in on the calendar.
              Each type is offered on all courts unless you pick specific ones.
            </CardDescription>
          </div>
          <div className="flex gap-2">
            {list.customized && (
              <Button variant="outline" size="sm" onClick={resetToDefaults} disabled={busy}>
                <RotateCcw className="h-4 w-4 mr-2" />
                Reset to Defaults
              </Button>
            )}
            <Button size="sm" onClick={openNew} disabled={busy}>
              <Plus className="h-4 w-4 mr-2" />
              Add Type
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <ul className="divide-y rounded-md border">
          {list.types.map((t, i) => (
            <li key={t.key} className="flex items-center gap-3 px-3 py-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                <TypeChip label={t.label} colorId={t.colorId} />
                <span className="text-sm text-gray-500">{scopeText(t)}</span>
                {t.adminOnly && <Badge variant="outline">Admins only</Badge>}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="icon" aria-label={`Move ${t.label} up`} onClick={() => move(i, -1)} disabled={busy || i === 0}>
                  <ArrowUp className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Move ${t.label} down`}
                  onClick={() => move(i, 1)}
                  disabled={busy || i === list.types.length - 1}
                >
                  <ArrowDown className="h-4 w-4" />
                </Button>
                <Button variant="ghost" size="icon" aria-label={`Edit ${t.label}`} onClick={() => openEdit(i)} disabled={busy}>
                  <Edit className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Delete ${t.label}`}
                  className="text-red-600 hover:text-red-700"
                  onClick={() => remove(i)}
                  disabled={busy}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </CardContent>

      <Dialog open={draft !== null} onOpenChange={(open) => !open && !saving && setDraft(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{draft?.index === null ? 'Add Reservation Type' : 'Edit Reservation Type'}</DialogTitle>
            <DialogDescription>
              {draft?.index === null
                ? 'Members can pick it when they book on the courts you choose.'
                : 'Changes show on existing reservations of this type too.'}
            </DialogDescription>
          </DialogHeader>

          {draft && (
            <div className="space-y-5">
              <div className="space-y-2">
                <Label htmlFor="reservation-type-name">Name</Label>
                <Input
                  id="reservation-type-name"
                  value={draft.label}
                  maxLength={RESERVATION_TYPE_LABEL_MAX}
                  placeholder="e.g. Junior Clinic"
                  onChange={(e) => setDraft({ ...draft, label: e.target.value })}
                  autoFocus
                />
              </div>

              <div className="space-y-2">
                <Label>Color</Label>
                <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Color">
                  {RESERVATION_TYPE_COLORS.map((c) => {
                    const selected = c.id === draft.colorId;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={c.id.replace('-', ' ')}
                        title={c.id.replace('-', ' ')}
                        onClick={() => setDraft({ ...draft, colorId: c.id })}
                        className={`flex h-8 w-8 items-center justify-center rounded-md border-2 ${c.color} ${
                          selected ? 'ring-2 ring-offset-2 ring-gray-900' : ''
                        } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60`}
                      >
                        {selected && <Check className="h-4 w-4" />}
                      </button>
                    );
                  })}
                </div>
                <div className="pt-1">
                  <TypeChip label={draft.label.trim() || 'Preview'} colorId={draft.colorId} />
                </div>
              </div>

              <div className="space-y-2">
                <Label>Courts</Label>
                <RadioGroup
                  value={draft.scope}
                  onValueChange={(v) => setDraft({ ...draft, scope: v === 'courts' ? 'courts' : 'all' })}
                >
                  <div className="flex items-center gap-2">
                    <RadioGroupItem value="all" id="reservation-type-all-courts" />
                    <Label htmlFor="reservation-type-all-courts" className="font-normal">
                      {draft.key && reservationTypeSport(draft.key)
                        ? `All ${reservationTypeSport(draft.key)} courts`
                        : 'All courts'}
                    </Label>
                  </div>
                  <div className="flex items-center gap-2">
                    <RadioGroupItem value="courts" id="reservation-type-some-courts" />
                    <Label htmlFor="reservation-type-some-courts" className="font-normal">
                      Only these courts
                    </Label>
                  </div>
                </RadioGroup>
                {draft.scope === 'courts' && (
                  <div className="ml-6 grid grid-cols-2 gap-2 rounded-md border p-3 sm:grid-cols-3">
                    {sortedCourts.map((c) => (
                      <label key={c.id} className="flex cursor-pointer items-center gap-2 text-sm">
                        <Checkbox
                          checked={draft.courtIds.includes(c.id)}
                          onCheckedChange={(checked) => toggleCourt(c.id, checked === true)}
                        />
                        <span className="truncate">{c.name}</span>
                      </label>
                    ))}
                    {sortedCourts.length === 0 && <p className="col-span-full text-sm text-gray-500">No courts yet.</p>}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-4 rounded-md border p-3">
                <div>
                  <Label htmlFor="reservation-type-admin-only">Admins only</Label>
                  <p className="text-sm text-gray-500">Members won&apos;t see this type; only club admins can book it.</p>
                </div>
                <Switch
                  id="reservation-type-admin-only"
                  checked={draft.adminOnly}
                  onCheckedChange={(checked) => setDraft({ ...draft, adminOnly: checked })}
                />
              </div>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setDraft(null)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={saveDraft} disabled={saving}>
              {saving ? 'Saving...' : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
