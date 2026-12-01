import { useState } from 'react';
import { Copy, Mail, MessageSquare, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import { detectDevicePlatform } from '../../shared/utils/appDownload';
import {
  buildReservationShare,
  buildShareMailtoUrl,
  buildShareSmsUrl,
  type ShareableReservation,
} from '../../shared/utils/reservationShare';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';

interface Props {
  reservation: ShareableReservation;
  className?: string;
}

/**
 * Share a reservation with whatever the device offers. Phones and tablets open
 * their own share sheet. Computers get a short menu, which also lists the
 * computer's share options when the browser has them. A phone browser with no
 * share sheet (some in-app browsers) gets the menu too, with Text message.
 */
export function ShareReservationButton({ reservation, className }: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [shareFailed, setShareFailed] = useState(false);

  const isPhone = detectDevicePlatform(navigator.userAgent, navigator.maxTouchPoints) !== 'desktop';
  const canUseDeviceShare = typeof navigator.share === 'function' && !shareFailed;
  const content = buildReservationShare(reservation);

  const openDeviceShare = async () => {
    try {
      await navigator.share(content);
    } catch (error) {
      // Closing the share sheet without picking anything is not a failure.
      if ((error as Error)?.name === 'AbortError') return;
      setShareFailed(true);
      setMenuOpen(true);
    }
  };

  const copyDetails = async () => {
    try {
      await navigator.clipboard.writeText(content.text);
      toast.success('Reservation details copied');
    } catch {
      toast.error('Could not copy the reservation details');
    }
  };

  // A plain button, not a menu trigger: the trigger reacts to touch-down, which
  // browsers don't accept as the tap that navigator.share requires.
  if (isPhone && canUseDeviceShare) {
    return (
      <Button variant="outline" onClick={() => void openDeviceShare()} className={className}>
        <Share2 className="h-4 w-4 mr-1" />
        Share
      </Button>
    );
  }

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className={className}>
          <Share2 className="h-4 w-4 mr-1" />
          Share
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => window.location.assign(buildShareMailtoUrl(content))}>
          <Mail className="h-4 w-4" />
          Email
        </DropdownMenuItem>
        {isPhone && (
          <DropdownMenuItem onSelect={() => window.location.assign(buildShareSmsUrl(content))}>
            <MessageSquare className="h-4 w-4" />
            Text message
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => void copyDetails()}>
          <Copy className="h-4 w-4" />
          Copy details
        </DropdownMenuItem>
        {canUseDeviceShare && (
          <DropdownMenuItem onSelect={() => void openDeviceShare()}>
            <Share2 className="h-4 w-4" />
            More options…
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
