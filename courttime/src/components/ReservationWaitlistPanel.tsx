import { useCallback, useEffect, useState } from 'react';
import { Clock, UserMinus } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from './ui/button';
import { waitlistApi, type BookingWaitlistDto } from '../api/client';
import {
  formatWaitlistTime,
  joinWaitlistButtonLabel,
  waitlistPositionLabel,
} from '../../shared/utils/courtWaitlist';

interface ReservationWaitlistPanelProps {
  reservation: {
    id: string;
    facilityId: string;
    courtId: string;
    courtName?: string;
    bookingDate: string;
    startTime: string;
    endTime: string;
    bookingType?: string | null;
    status: string;
  };
  isOwnReservation: boolean;
  isFacilityAdmin: boolean;
  /** The reservation has started or ended; nobody can join any more. */
  isPast: boolean;
}

/**
 * Court Waitlist inside the reservation details: members who don't hold the
 * reservation can join or leave its waitlist; admins see who is waiting and can
 * remove someone. Rendered only when the club has the waitlist on.
 */
export function ReservationWaitlistPanel({
  reservation,
  isOwnReservation,
  isFacilityAdmin,
  isPast,
}: ReservationWaitlistPanelProps) {
  const [view, setView] = useState<BookingWaitlistDto | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await waitlistApi.forBooking(reservation.id);
    if (res.success && res.data) setView(res.data);
  }, [reservation.id]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!view?.enabled || reservation.status === 'cancelled') return null;

  const handleJoin = async () => {
    setBusy(true);
    try {
      const res = await waitlistApi.join({
        facilityId: reservation.facilityId,
        courtId: reservation.courtId,
        bookingDate: reservation.bookingDate,
        startTime: reservation.startTime,
        endTime: reservation.endTime,
        bookingType: reservation.bookingType ?? null,
      });
      if (!res.success) {
        toast.error(res.error || 'Could not join the waitlist');
        return;
      }
      const position = res.data?.entry.position ?? null;
      toast.success(
        position
          ? `You're on the waitlist (${waitlistPositionLabel(position).replace("You're ", '')}). We'll book it for you automatically if it opens up.`
          : "You're on the waitlist. We'll book it for you automatically if it opens up."
      );
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleLeave = async () => {
    if (!view.myEntry) return;
    setBusy(true);
    try {
      const res = await waitlistApi.leave(view.myEntry.id);
      if (!res.success) {
        toast.error(res.error || 'Could not leave the waitlist');
        return;
      }
      toast.success('You left the waitlist');
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (entryId: string, name: string) => {
    if (!confirm(`Remove ${name} from this waitlist? They'll be notified.`)) return;
    setBusy(true);
    try {
      const res = await waitlistApi.adminRemove(entryId);
      if (!res.success) {
        toast.error(res.error || 'Could not remove them');
        return;
      }
      toast.success(`${name} was removed from the waitlist`);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const showMemberActions = !isOwnReservation && !isPast;
  const entries = view.entries ?? [];

  return (
    <div className="rounded-md border border-gray-200 bg-gray-50 p-3 space-y-3" data-testid="reservation-waitlist">
      <div className="flex items-center gap-2 text-sm font-medium text-gray-900">
        <Clock className="h-4 w-4 text-gray-600" />
        Waitlist
        <span className="text-gray-500 font-normal">
          {view.waitingCount === 0 ? 'nobody waiting' : `${view.waitingCount} waiting`}
        </span>
      </div>

      {showMemberActions && view.myEntry && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-gray-700">
            {view.myEntry.status === 'promoting'
              ? "Booking it for you now…"
              : `${waitlistPositionLabel(view.myEntry.position ?? 1)}. If this court opens up, we'll book it for you automatically.`}
          </p>
          {view.myEntry.status === 'waiting' && (
            <Button variant="outline" size="sm" onClick={handleLeave} disabled={busy} className="w-full sm:w-auto">
              Leave waitlist
            </Button>
          )}
        </div>
      )}

      {showMemberActions && !view.myEntry && (
        <div className="space-y-2">
          <p className="text-sm text-gray-700">
            Want this court? Join the waitlist and it's booked for you automatically if it opens up.
          </p>
          <Button onClick={handleJoin} disabled={busy} className="w-full sm:w-auto">
            {joinWaitlistButtonLabel(view.waitingCount)}
          </Button>
        </div>
      )}

      {isOwnReservation && !isFacilityAdmin && view.waitingCount > 0 && (
        <p className="text-sm text-gray-700">
          {view.waitingCount === 1 ? '1 person is' : `${view.waitingCount} people are`} waiting for this court. If you
          can't make it, cancelling gives it to the next person in line.
        </p>
      )}

      {isFacilityAdmin && entries.length > 0 && (
        <ul className="divide-y divide-gray-200 rounded border border-gray-200 bg-white">
          {entries.map((e, index) => (
            <li key={e.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <div className="min-w-0">
                <p className="font-medium text-gray-900 truncate">
                  {index + 1}. {e.fullName}
                </p>
                <p className="text-xs text-gray-500">
                  Wants {formatWaitlistTime(e.startTime)} – {formatWaitlistTime(e.endTime)}
                  {e.status === 'promoting' ? ' · booking now' : ''}
                  {' · joined '}
                  {new Date(e.createdAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                </p>
              </div>
              {e.status === 'waiting' && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRemove(e.id, e.fullName)}
                  disabled={busy}
                  aria-label={`Remove ${e.fullName} from the waitlist`}
                >
                  <UserMinus className="h-4 w-4" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
