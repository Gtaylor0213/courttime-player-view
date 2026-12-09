import { useCallback, useEffect, useState } from 'react';
import { Clock, MapPin } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { waitlistApi, type MyWaitlistEntryDto } from '../api/client';
import { formatWaitlistSlot, waitlistStatusLabel } from '../../shared/utils/courtWaitlist';

function statusClass(status: MyWaitlistEntryDto['status']): string {
  switch (status) {
    case 'waiting':
    case 'promoting':
      return 'bg-blue-100 text-blue-800 border-blue-300';
    case 'promoted':
      return 'bg-green-100 text-green-800 border-green-300';
    case 'skipped':
      return 'bg-yellow-100 text-yellow-800 border-yellow-300';
    default:
      return 'bg-gray-100 text-gray-800 border-gray-300';
  }
}

/**
 * My Reservations → Waitlists: the member's court waitlists with their place
 * in line and a Leave button, plus ones that ended recently (booked for them,
 * passed over, expired). Hidden when they have none.
 */
export function MyWaitlistsSection({ refreshKey = 0 }: { refreshKey?: number }) {
  const [entries, setEntries] = useState<MyWaitlistEntryDto[]>([]);
  const [leavingId, setLeavingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await waitlistApi.mine();
    if (res.success) setEntries(res.data?.entries ?? []);
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (entries.length === 0) return null;

  const handleLeave = async (entry: MyWaitlistEntryDto) => {
    setLeavingId(entry.id);
    try {
      const res = await waitlistApi.leave(entry.id);
      if (!res.success) {
        toast.error(res.error || 'Could not leave the waitlist');
        return;
      }
      toast.success('You left the waitlist');
      await load();
    } finally {
      setLeavingId(null);
    }
  };

  return (
    <section className="space-y-2" aria-labelledby="my-waitlists-heading" data-testid="my-waitlists">
      <h2 id="my-waitlists-heading" className="text-sm font-semibold text-gray-700 uppercase tracking-wide">
        Waitlists
      </h2>
      <ul className="space-y-2">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className="bg-white border border-gray-200 rounded-lg p-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium text-gray-900">{entry.courtName}</span>
                <Badge variant="outline" className={statusClass(entry.status)}>
                  {waitlistStatusLabel(entry.status, entry.position)}
                </Badge>
              </div>
              <p className="text-sm text-gray-600 flex items-center gap-1">
                <Clock className="h-3.5 w-3.5" />
                {formatWaitlistSlot(entry.bookingDate, entry.startTime, entry.endTime)}
              </p>
              <p className="text-xs text-gray-500 flex items-center gap-1">
                <MapPin className="h-3 w-3" />
                {entry.facilityName}
                {entry.status === 'waiting' && entry.waitingCount > 1 ? ` · ${entry.waitingCount} waiting` : ''}
              </p>
              {entry.skipReason && entry.status !== 'waiting' && (
                <p className="text-xs text-gray-600">{entry.skipReason}</p>
              )}
            </div>
            {entry.status === 'waiting' && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleLeave(entry)}
                disabled={leavingId === entry.id}
                className="w-full sm:w-auto"
              >
                Leave
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
