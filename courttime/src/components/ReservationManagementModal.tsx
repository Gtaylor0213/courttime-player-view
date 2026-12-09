import { useState, useEffect, useMemo } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Button } from './ui/button';
import { Badge } from './ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Textarea } from './ui/textarea';
import { Calendar, CalendarPlus, MapPin, User, FileText, AlertCircle, Edit2, X, Users, DollarSign, KeyRound, Repeat } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useAppContext } from '../contexts/AppContext';
import { bookingApi, facilitiesApi, openSpotApi } from '../api/client';
import { FEATURE_FLAGS } from '../../shared/constants/featureFlags';
import { reservationTypesForBooking } from '../../shared/constants/reservationTypeConfig';
import { useFacilityReservationTypes } from '../hooks/useFacilityReservationTypes';
import { BallMachineAccessDialog } from './BallMachineAccessDialog';
import { SeriesEditDialog } from './SeriesEditDialog';
import { isSingleDateRule } from '../../shared/utils/recurrence';
import { canShareReservation } from '../../shared/utils/reservationShare';
import { ShareReservationButton } from './ShareReservationButton';
import { SplitPaymentPicker } from './SplitPaymentPicker';
import { ReservationWaitlistPanel } from './ReservationWaitlistPanel';
import { toast } from 'sonner';
import {
  bookingWithDetailsToCalendarDetails,
  openAppleCalendar,
  openGoogleCalendar,
  offerAddBookingToCalendar,
} from '../utils/bookingCalendar';

interface ReservationDetails {
  id: string;
  /** Set when this booking is one date of a recurring series. */
  seriesId?: string | null;
  courtId: string;
  userId: string;
  facilityId: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  status: 'confirmed' | 'pending' | 'cancelled' | 'completed';
  settlementStatus?:
    | 'not_applicable'
    | 'unsettled'
    | 'settling'
    | 'settled'
    | 'cancelled_unpaid';
  bookingType?: string;
  notes?: string;
  addBallMachine?: boolean;
  /** Non-null when a St. Marlow pass covered the machine (no hourly fee). */
  ballMachinePassId?: string | null;
  /** Which named machine was claimed; null when the facility has no named machines configured. */
  ballMachineId?: string | null;
  /** General capacity for this booking (e.g. 4 for a padel court). Null = no cap tracked. */
  maxPlayers?: number | null;
  /** Host is advertising open spots on this booking to other club members. */
  openToMembers?: boolean;
  paymentMode?: 'single_payer' | 'split' | 'front_desk';
  /** University Club Guest Fee: total deferred to the front desk, and when staff collected it. */
  frontDeskAmountDueCents?: number | null;
  frontDeskCollectedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  courtName?: string;
  userName?: string;
  userEmail?: string;
  facilityName?: string;
  /** Guest's actual name for a walk-in booking (userId is the admin who booked it, not the guest). */
  walkInName?: string | null;
}

interface ParticipantRow {
  id: string;
  userId: string;
  fullName: string;
  email: string;
  hasSavedCard: boolean;
  cardLast4: string | null;
}

interface SettlementLine {
  userId: string;
  fullName: string;
  amountCents: number;
  isOwner: boolean;
  hasSavedCard: boolean;
  cardLast4: string | null;
}

interface ChargeRow {
  userId: string;
  fullName: string;
  amountCents: number;
  status: string;
  errorMessage: string | null;
}

interface ReservationManagementModalProps {
  isOpen: boolean;
  onClose: () => void;
  reservation: ReservationDetails | null;
  onUpdate?: () => void;
  /** Staff-only: show Close out / settlement UI (calendar). Off on player My Reservations. */
  allowStaffCloseOut?: boolean;
}

function formatCents(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

function timeToMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + (minutes || 0);
}

export function ReservationManagementModal({
  isOpen,
  onClose,
  reservation,
  onUpdate,
  allowStaffCloseOut = false,
}: ReservationManagementModalProps) {
  const { user } = useAuth();
  const { enabledFeatures } = useAppContext();
  const [isCancelling, setIsCancelling] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [settlementStatus, setSettlementStatus] = useState<string | undefined>();
  // Glen Abbey Pickleball Gate Code flag: only returned for the member's own booking.
  const [gateCode, setGateCode] = useState<string | null>(null);
  const [frontDeskFee, setFrontDeskFee] = useState<{
    paymentMode?: string;
    amountDueCents: number | null;
    collectedAt: string | null;
  }>({ amountDueCents: null, collectedAt: null });
  const [isMarkingFrontDeskCollected, setIsMarkingFrontDeskCollected] = useState(false);
  const [isTogglingOpenToMembers, setIsTogglingOpenToMembers] = useState(false);
  const [participants, setParticipants] = useState<ParticipantRow[]>([]);
  const [memberSearch, setMemberSearch] = useState('');
  const [memberResults, setMemberResults] = useState<Array<{ userId: string; fullName: string; email: string }>>([]);
  const [isSearchingMembers, setIsSearchingMembers] = useState(false);
  const [showCloseOut, setShowCloseOut] = useState(false);
  const [settlementPreview, setSettlementPreview] = useState<{
    courtFeeCents: number;
    guestFeeCents: number;
    ballMachineFeeCents: number;
    totalCents: number;
    lines: SettlementLine[];
  } | null>(null);
  const [charges, setCharges] = useState<ChargeRow[]>([]);
  const [isClosingOut, setIsClosingOut] = useState(false);
  const [isLoadingSettlement, setIsLoadingSettlement] = useState(false);
  const [splitPayment, setSplitPayment] = useState<any | null>(null);
  const [isStartingSplitCheckout, setIsStartingSplitCheckout] = useState(false);
  const [isDecliningSplit, setIsDecliningSplit] = useState(false);
  const [isEditingSplitRoster, setIsEditingSplitRoster] = useState(false);
  const [isSavingSplitRoster, setIsSavingSplitRoster] = useState(false);
  const [splitRosterMembers, setSplitRosterMembers] = useState<Array<{ userId: string; fullName: string }>>([]);

  // Edit form state
  const [editDate, setEditDate] = useState('');
  const [editStartTime, setEditStartTime] = useState('');
  const [editEndTime, setEditEndTime] = useState('');
  const [editCourt, setEditCourt] = useState('');
  const [editBookingType, setEditBookingType] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [courts, setCourts] = useState<any[]>([]);
  const [isCheckingConflict, setIsCheckingConflict] = useState(false);
  const [hasConflict, setHasConflict] = useState(false);
  const [showBallMachineCode, setShowBallMachineCode] = useState(false);
  // Recurring reservations ask how far a change should reach before anything opens.
  const [seriesPrompt, setSeriesPrompt] = useState<'edit' | 'cancel' | null>(null);
  const [seriesEditor, setSeriesEditor] = useState<{
    mode: 'edit' | 'cancel';
    scope: 'following' | 'all';
  } | null>(null);
  /** 'group' = several courts on one date; 'recurring' = repeats over dates. */
  const [seriesKind, setSeriesKind] = useState<'group' | 'recurring' | null>(null);

  const postPlayEnabled = enabledFeatures.includes(FEATURE_FLAGS.POST_PLAY_SETTLEMENT);
  const editPastReservationsEnabled = enabledFeatures.includes(FEATURE_FLAGS.EDIT_PAST_RESERVATIONS);
  // Deer Lake requires a type; other clubs may leave it blank.
  const deerLakeReservationTypes = enabledFeatures.includes(FEATURE_FLAGS.DEER_LAKE_RESERVATION_TYPES);
  // The club's types (Court Management), or its flag defaults until they load.
  const facilityReservationTypes = useFacilityReservationTypes(reservation?.facilityId, enabledFeatures);
  const canBookAdminOnlyTypes =
    user?.userType === 'admin' || !!user?.adminFacilities?.includes(reservation?.facilityId ?? '');
  // Members only see the types open to everyone; admins get them all.
  const reservationTypes = useMemo(
    () => reservationTypesForBooking(facilityReservationTypes.types, { isAdmin: canBookAdminOnlyTypes, courts: [] }),
    [facilityReservationTypes, canBookAdminOnlyTypes],
  );
  // The edit picker only offers types available on the chosen court. The
  // series editor gets the full list and narrows it by its own courts.
  const editReservationTypes = useMemo(
    () =>
      reservationTypesForBooking(reservationTypes, {
        isAdmin: true,
        courts: [{ id: editCourt, courtType: courts.find((c) => c.id === editCourt)?.courtType }],
      }),
    [reservationTypes, courts, editCourt],
  );
  useEffect(() => {
    // Only clear a type the court filter removed; a type that was never in the
    // list (older bookings) is left as it is.
    if (
      isEditing &&
      editBookingType &&
      reservationTypes.some((t) => t.key === editBookingType) &&
      !editReservationTypes.some((t) => t.key === editBookingType)
    ) {
      setEditBookingType('');
    }
  }, [isEditing, reservationTypes, editReservationTypes, editBookingType]);
  const isPostPlayBooking =
    settlementStatus === 'unsettled' ||
    settlementStatus === 'settling' ||
    settlementStatus === 'settled';
  const canEditRoster = isPostPlayBooking && settlementStatus === 'unsettled';

  useEffect(() => {
    if (!isOpen || !reservation) return;
    let cancelled = false;
    setGateCode(null);
    (async () => {
      try {
        const detail = await bookingApi.getById(reservation.id);
        const booking = (detail as any)?.booking || (detail as any)?.data?.booking;
        if (!cancelled) setGateCode((detail as any)?.data?.gateCode ?? null);
        if (!cancelled && booking?.settlementStatus) {
          setSettlementStatus(booking.settlementStatus);
        } else if (!cancelled) {
          setSettlementStatus(reservation.settlementStatus || 'not_applicable');
        }
        if (!cancelled) {
          setFrontDeskFee({
            paymentMode: booking?.paymentMode ?? reservation.paymentMode,
            amountDueCents: booking?.frontDeskAmountDueCents ?? reservation.frontDeskAmountDueCents ?? null,
            collectedAt: booking?.frontDeskCollectedAt ?? reservation.frontDeskCollectedAt ?? null,
          });
        }
        const partRes = await bookingApi.getParticipants(reservation.id);
        const list =
          (partRes as any)?.participants ||
          (partRes as any)?.data?.participants ||
          [];
        if (!cancelled) {
          setParticipants(Array.isArray(list) ? list : []);
          const statusFromParts =
            (partRes as any)?.settlementStatus ||
            (partRes as any)?.data?.settlementStatus;
          if (statusFromParts) setSettlementStatus(statusFromParts);
        }
        // bookingApi.getSplitPayment already unwraps the `{success, data}` envelope,
        // so the summary (with its `shares` array) is exactly `split.data`.
        const split = await bookingApi.getSplitPayment(reservation.id).catch(() => null);
        if (!cancelled) setSplitPayment(split?.success ? (split as any).data ?? null : null);
      } catch {
        if (!cancelled) {
          setSettlementStatus(reservation.settlementStatus || 'not_applicable');
          setParticipants([]);
          setSplitPayment(null);
          setFrontDeskFee({
            paymentMode: reservation.paymentMode,
            amountDueCents: reservation.frontDeskAmountDueCents ?? null,
            collectedAt: reservation.frontDeskCollectedAt ?? null,
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, reservation?.id]);

  useEffect(() => {
    if (reservation && isEditing) {
      setEditDate(reservation.bookingDate);
      setEditStartTime(reservation.startTime);
      setEditEndTime(reservation.endTime);
      setEditCourt(reservation.courtId);
      setEditBookingType(reservation.bookingType || '');
      setEditNotes(reservation.notes || '');
      loadCourts();
    }
  }, [reservation, isEditing]);

  // Check for conflicts whenever edit values change; cancel stale in-flight requests
  useEffect(() => {
    if (!isEditing || !editDate || !editStartTime || !editEndTime || !editCourt) return;
    const controller = new AbortController();
    checkForConflicts(controller.signal);
    return () => controller.abort();
  }, [editDate, editStartTime, editEndTime, editCourt, isEditing]);

  useEffect(() => {
    if (!reservation || !memberSearch.trim() || memberSearch.trim().length < 2) {
      setMemberResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      setIsSearchingMembers(true);
      try {
        const res = await bookingApi.lookupFacilityMembers(
          reservation.facilityId,
          memberSearch.trim()
        );
        const rows =
          (res as any)?.data?.members ||
          (res as any)?.members ||
          [];
        const list = Array.isArray(rows) ? rows : [];
        setMemberResults(
          list
            .map((m: any) => ({
              userId: m.userId || m.user_id || m.id,
              fullName: m.fullName || m.full_name || m.name || 'Member',
              email: m.email || '',
            }))
            .filter((m: { userId: string }) => !!m.userId)
            .filter((m: { userId: string }) => !participants.some((p) => p.userId === m.userId))
            .slice(0, 8)
        );
      } catch {
        setMemberResults([]);
      } finally {
        setIsSearchingMembers(false);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [memberSearch, reservation?.facilityId, participants]);

  const loadCourts = async () => {
    if (!reservation?.facilityId) return;

    try {
      const response = await facilitiesApi.getCourts(reservation.facilityId);
      if (response.success && response.data?.courts) {
        setCourts(response.data.courts);
      }
    } catch (error) {
      console.error('Error loading courts:', error);
    }
  };

  const checkForConflicts = async (signal?: AbortSignal) => {
    if (!editDate || !editStartTime || !editEndTime || !editCourt) return;
    if (timeToMinutes(editEndTime) <= timeToMinutes(editStartTime)) return;

    setIsCheckingConflict(true);
    try {
      const endTime = editEndTime;

      const response = await bookingApi.getByCourt(editCourt, editDate);

      if (signal?.aborted) return;

      const bookingData = response.data as any;
      if (response.success && bookingData?.bookings) {
        const conflict = bookingData.bookings.some((booking: any) => {
          if (booking.id === reservation?.id) return false;
          if (booking.status === 'cancelled') return false;
          const existingStart = booking.startTime;
          const existingEnd = booking.endTime;
          return (editStartTime < existingEnd && endTime > existingStart);
        });

        setHasConflict(conflict);
      }
    } catch (error) {
      if (signal?.aborted) return;
      console.error('Error checking conflicts:', error);
    } finally {
      if (!signal?.aborted) setIsCheckingConflict(false);
    }
  };

  // Which kind of group this booking belongs to, so the prompts can say
  // "court" or "date" rather than guessing.
  useEffect(() => {
    if (!isOpen || !reservation?.seriesId) {
      setSeriesKind(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const res = await bookingApi.getSeries(reservation.seriesId as string);
      if (cancelled || !res.success || !res.series) return;
      setSeriesKind(isSingleDateRule(res.series.rule) ? 'group' : 'recurring');
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, reservation?.seriesId]);

  if (!reservation) return null;

  const isOwnReservation = user?.id === reservation.userId;
  // Walk-ins have no user account: user_id is the admin's own id (to satisfy the FK), so
  // isOwnReservation stays true for permission checks, but the "You" badge would be misleading.
  const showYouBadge = isOwnReservation && !reservation.walkInName;
  const isFacilityAdmin = !!user?.adminFacilities?.includes(reservation.facilityId);
  // Close-out is staff-only and calendar-facing — never from player My Reservations
  const canStaffCloseOut =
    allowStaffCloseOut &&
    isFacilityAdmin &&
    isPostPlayBooking &&
    (settlementStatus === 'unsettled' || settlementStatus === 'settling');

  const formatDate = (dateStr: string) => {
    const date = new Date(`${dateStr}T00:00:00`);
    return date.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  };

  const formatTime = (time: string) => {
    const [hours, minutes] = time.split(':').map(Number);
    const period = hours >= 12 ? 'PM' : 'AM';
    const hours12 = hours % 12 || 12;
    return `${hours12}:${minutes.toString().padStart(2, '0')} ${period}`;
  };

  const isPastReservation = () => {
    const reservationEndDateTime = new Date(`${reservation.bookingDate}T${reservation.endTime}`);
    return reservationEndDateTime < new Date();
  };
  const canCancelReservation = (isOwnReservation || isFacilityAdmin) &&
    reservation.status !== 'cancelled' &&
    (!isPastReservation() || editPastReservationsEnabled) &&
    settlementStatus !== 'settled';

  // A booking made as part of a group -- a repeat, or several courts at once --
  // can be edited as a group. Which of the two it is decides the wording.
  const isGrouped = !!reservation.seriesId;
  const isCourtGroup = seriesKind === 'group';

  const canAddToCalendar =
    isOwnReservation &&
    reservation.status === 'confirmed' &&
    !isPastReservation();

  const calendarDetails = bookingWithDetailsToCalendarDetails({ ...reservation, gateCode });

  const handleCancel = async () => {
    if (!reservation?.id) return;

    setIsCancelling(true);
    try {
      const response = await bookingApi.cancel(reservation.id, user?.id || '');
      if (response.success) {
        toast.success('Reservation cancelled successfully');
        setShowCancelConfirm(false);
        onUpdate?.();
        onClose();
      } else {
        toast.error(response.error || 'Failed to cancel reservation');
      }
    } catch (error) {
      console.error('Error canceling reservation:', error);
      toast.error('Failed to cancel reservation. Please try again.');
    } finally {
      setIsCancelling(false);
    }
  };

  const handleToggleOpenToMembers = async () => {
    if (!reservation?.id) return;
    const nextOpen = !reservation.openToMembers;
    setIsTogglingOpenToMembers(true);
    try {
      const response = await openSpotApi.setOpenToMembers(reservation.id, nextOpen, reservation.maxPlayers ?? undefined);
      if (response.success) {
        toast.success(nextOpen ? 'Open to other members — they can now claim a spot' : 'No longer advertising this spot');
        onUpdate?.();
      } else {
        toast.error(response.error || 'Could not update');
      }
    } catch (error) {
      console.error('Error toggling open-to-members:', error);
      toast.error('Could not update. Please try again.');
    } finally {
      setIsTogglingOpenToMembers(false);
    }
  };

  const handlePaySplitShare = async () => {
    if (!reservation) return;
    setIsStartingSplitCheckout(true);
    try {
      const origin = window.location.origin;
      const result: any = await bookingApi.checkoutSplitPayment(reservation.id, `${origin}/calendar?splitPaymentSuccess=1`, `${origin}/calendar?splitPaymentCancelled=1`);
      const url = result.data?.checkoutUrl;
      if (!result.success || !url) throw new Error(result.error || 'Could not start checkout');
      window.location.assign(url);
    } catch (error: any) {
      toast.error(error.message || 'Could not start payment');
      setIsStartingSplitCheckout(false);
    }
  };

  const handleDeclineSplitShare = async () => {
    if (!reservation) return;
    if (!confirm('Declining will cancel this reservation for everyone and refund anyone who already paid. Continue?')) return;
    setIsDecliningSplit(true);
    try {
      const result: any = await bookingApi.declineSplitPayment(reservation.id);
      if (!result.success) throw new Error(result.error || 'Could not decline');
      toast.success('You declined — the reservation has been cancelled.');
      onUpdate?.();
      onClose();
    } catch (error: any) {
      toast.error(error.message || 'Could not decline');
    } finally {
      setIsDecliningSplit(false);
    }
  };

  const handleSaveSplitRoster = async () => {
    if (!reservation) return;
    setIsSavingSplitRoster(true);
    try {
      const result: any = await bookingApi.updateSplitPaymentParticipants(
        reservation.id,
        splitRosterMembers.map((member) => member.userId)
      );
      if (!result.success) throw new Error(result.error || 'Could not update who is splitting this reservation');
      const refreshed: any = await bookingApi.getSplitPayment(reservation.id).catch(() => null);
      setSplitPayment(refreshed?.success ? refreshed.data ?? null : null);
      setIsEditingSplitRoster(false);
      toast.success('Updated who is splitting this reservation');
      onUpdate?.();
    } catch (error: any) {
      toast.error(error.message || 'Could not update who is splitting this reservation');
    } finally {
      setIsSavingSplitRoster(false);
    }
  };

  const handleAddParticipant = async (userId: string) => {
    try {
      const res = await bookingApi.addParticipant(reservation.id, userId);
      if (!res.success) {
        toast.error(res.error || 'Failed to add player');
        return;
      }
      const list =
        (res as any)?.participants ||
        (res as any)?.data?.participants ||
        [];
      setParticipants(Array.isArray(list) ? list : []);
      setMemberSearch('');
      setMemberResults([]);
      toast.success('Player added');
    } catch {
      toast.error('Failed to add player');
    }
  };

  const handleRemoveParticipant = async (userId: string) => {
    try {
      const res = await bookingApi.removeParticipant(reservation.id, userId);
      if (!res.success) {
        toast.error(res.error || 'Failed to remove player');
        return;
      }
      const list =
        (res as any)?.participants ||
        (res as any)?.data?.participants ||
        [];
      setParticipants(Array.isArray(list) ? list : []);
      toast.success('Player removed');
    } catch {
      toast.error('Failed to remove player');
    }
  };

  const loadSettlementPreview = async () => {
    setIsLoadingSettlement(true);
    setShowCloseOut(true);
    try {
      const res = await bookingApi.getSettlement(reservation.id);
      if (!res.success) {
        toast.error(res.error || 'Could not load settlement preview');
        setShowCloseOut(false);
        return;
      }
      const preview =
        (res as any)?.preview ||
        (res as any)?.data?.preview;
      const chargeList =
        (res as any)?.charges ||
        (res as any)?.data?.charges ||
        [];
      setSettlementPreview(preview || null);
      setCharges(Array.isArray(chargeList) ? chargeList : []);
    } catch {
      toast.error('Could not load settlement preview');
      setShowCloseOut(false);
    } finally {
      setIsLoadingSettlement(false);
    }
  };

  const handleCloseOut = async () => {
    setIsClosingOut(true);
    try {
      const res = await bookingApi.closeOutSettlement(reservation.id);
      if (!res.success) {
        toast.error(res.error || 'Close-out failed');
        return;
      }
      const status =
        (res as any)?.settlementStatus ||
        (res as any)?.data?.settlementStatus;
      const chargeList =
        (res as any)?.charges ||
        (res as any)?.data?.charges ||
        [];
      setSettlementStatus(status);
      setCharges(Array.isArray(chargeList) ? chargeList : []);
      if (status === 'settled') {
        toast.success('Reservation closed out — all charges settled');
        onUpdate?.();
      } else {
        toast.message('Close-out finished with some unresolved charges');
      }
    } catch {
      toast.error('Close-out failed');
    } finally {
      setIsClosingOut(false);
    }
  };

  const handleMarkFrontDeskCollected = async () => {
    setIsMarkingFrontDeskCollected(true);
    try {
      const res = await bookingApi.collectFrontDeskFee(reservation.id);
      if (!res.success) {
        toast.error(res.error || 'Could not mark fee collected');
        return;
      }
      const collectedAt =
        (res as any)?.frontDeskCollectedAt || (res as any)?.data?.frontDeskCollectedAt;
      setFrontDeskFee((prev) => ({ ...prev, collectedAt: collectedAt || new Date().toISOString() }));
      toast.success('Guest fee marked as collected');
      onUpdate?.();
    } catch {
      toast.error('Could not mark fee collected');
    } finally {
      setIsMarkingFrontDeskCollected(false);
    }
  };

  const handleResolveCharge = async (userId: string, resolution: 'cash' | 'waived' | 'retry') => {
    try {
      const res = await bookingApi.resolveSettlementCharge(reservation.id, userId, resolution);
      if (!res.success) {
        toast.error(res.error || 'Could not update charge');
        return;
      }
      const status =
        (res as any)?.settlementStatus ||
        (res as any)?.data?.settlementStatus;
      const chargeList =
        (res as any)?.charges ||
        (res as any)?.data?.charges ||
        [];
      setSettlementStatus(status);
      setCharges(Array.isArray(chargeList) ? chargeList : []);
      if (status === 'settled') {
        toast.success('All charges resolved — reservation settled');
        onUpdate?.();
      } else {
        toast.success('Charge updated');
      }
    } catch {
      toast.error('Could not update charge');
    }
  };

  // Handle save changes
  const handleSaveChanges = async () => {
    if (hasConflict) {
      toast.error('Cannot save: Time slot conflicts with another reservation');
      return;
    }

    if (deerLakeReservationTypes && !editBookingType) {
      toast.error('Please select a reservation type');
      return;
    }

    const durationMinutes = timeToMinutes(editEndTime) - timeToMinutes(editStartTime);
    if (!editEndTime || durationMinutes <= 0) {
      toast.error('The end time must be after the start time');
      return;
    }

    setIsSaving(true);
    try {
      const endTime = editEndTime;

      if (settlementStatus === 'unsettled') {
        const response = await bookingApi.updateUnsettled(reservation.id, {
          courtId: editCourt,
          bookingDate: editDate,
          startTime: editStartTime,
          endTime,
          durationMinutes,
          notes: editNotes,
          bookingType: editBookingType || undefined,
        });
        if (!response.success) {
          toast.error(response.error || 'Failed to update reservation');
          return;
        }
        setIsEditing(false);
        onUpdate?.();
        onClose();
        const court = courts.find((c) => c.id === editCourt);
        offerAddBookingToCalendar(
          'Your reservation was updated.',
          bookingWithDetailsToCalendarDetails({
            ...reservation,
            courtName: court?.name || reservation.courtName,
            bookingDate: editDate,
            startTime: editStartTime,
            endTime,
          }),
          { alertTitle: 'Reservation updated', bookingId: reservation.id }
        );
        return;
      }

      // Prepaid / non-settlement: create new then cancel old.
      // excludeBookingId prevents the old slot from conflicting with the reshaped time,
      // but the server only honors it when userId matches the old booking's owner — so
      // this must stay the reservation's actual owner, not whichever admin is editing it.
      const response = await bookingApi.create({
        courtId: editCourt,
        userId: reservation.userId,
        facilityId: reservation.facilityId,
        bookingDate: editDate,
        startTime: editStartTime,
        endTime: endTime,
        durationMinutes: durationMinutes,
        notes: editNotes,
        // Carry the add-on, type, and walk-in guest name across the re-create, otherwise
        // editing a reservation silently drops them. Pass coverage is re-resolved server-side.
        addBallMachine: reservation.addBallMachine || undefined,
        bookingType: editBookingType || undefined,
        walkInName: reservation.walkInName || undefined,
        excludeBookingId: reservation.id,
        // Keep this date in its recurring series; the re-create would otherwise
        // orphan it and it could never be edited with the series again.
        seriesId: reservation.seriesId || undefined,
      });

      if (!response.success) {
        toast.error(response.error || 'Failed to update reservation');
        return;
      }

      if (response.requiresPayment && response.checkoutUrl) {
        toast.error(
          'This change requires payment. Cancel and rebook, or contact the facility to update the time.'
        );
        return;
      }

      await bookingApi.cancel(reservation.id, user?.id || '');

      const newBookingId = (response as { booking?: { id?: string } }).booking?.id;
      setIsEditing(false);
      onUpdate?.();
      onClose();
      const court = courts.find((c) => c.id === editCourt);
      offerAddBookingToCalendar(
        'Your reservation was updated.',
        bookingWithDetailsToCalendarDetails({
          ...reservation,
          courtName: court?.name || reservation.courtName,
          bookingDate: editDate,
          startTime: editStartTime,
          endTime,
        }),
        { alertTitle: 'Reservation updated', bookingId: newBookingId }
      );
    } catch (error) {
      console.error('Error updating reservation:', error);
      toast.error('Failed to update reservation. Please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'confirmed':
        return 'bg-green-100 text-green-800 border-green-300';
      case 'pending':
        return 'bg-yellow-100 text-yellow-800 border-yellow-300';
      case 'cancelled':
        return 'bg-red-100 text-red-800 border-red-300';
      case 'completed':
        return 'bg-gray-100 text-gray-800 border-gray-300';
      default:
        return 'bg-gray-100 text-gray-800 border-gray-300';
    }
  };

  const generateTimeSlots = () => {
    const slots = [];
    for (let hour = 6; hour <= 21; hour++) {
      for (let minute = 0; minute < 60; minute += 15) {
        const timeStr = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}:00`;
        const displayStr = formatTime(timeStr);
        slots.push({ value: timeStr, label: displayStr });
      }
    }
    return slots;
  };

  const timeSlots = generateTimeSlots();
  // End times run one slot past the last start, and only those after the chosen start.
  const lastEndTime = '22:00:00';
  const endTimeSlots = [...timeSlots, { value: lastEndTime, label: formatTime(lastEndTime) }].filter(
    (slot) => timeToMinutes(slot.value) > timeToMinutes(editStartTime)
  );

  // Moving the start keeps the reservation's length, so the end follows it.
  const handleStartTimeChange = (next: string) => {
    const length = timeToMinutes(editEndTime) - timeToMinutes(editStartTime);
    setEditStartTime(next);
    if (!editEndTime || length <= 0) return;
    const shifted = Math.min(timeToMinutes(next) + length, timeToMinutes(lastEndTime));
    const hh = Math.floor(shifted / 60).toString().padStart(2, '0');
    const mm = (shifted % 60).toString().padStart(2, '0');
    setEditEndTime(`${hh}:${mm}:00`);
  };
  const showRosterSection = postPlayEnabled || isPostPlayBooking;

  return (
    <>
      {reservation.ballMachineId && (
        <BallMachineAccessDialog
          isOpen={showBallMachineCode}
          onClose={() => setShowBallMachineCode(false)}
          facilityId={reservation.facilityId}
          machineId={reservation.ballMachineId}
          bookingSummary={[reservation.courtName, reservation.bookingDate, reservation.startTime]
            .filter(Boolean)
            .join(' · ')}
        />
      )}
      <Dialog
        open={isOpen && !showCancelConfirm && !showBallMachineCode && !seriesPrompt && !seriesEditor}
        onOpenChange={onClose}
      >
        <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Calendar className="h-5 w-5" />
              {isEditing ? 'Edit Reservation' : 'Reservation Details'}
            </DialogTitle>
            <DialogDescription>
              {isEditing ? 'Modify your court reservation' : 'View information about this court reservation'}
            </DialogDescription>
          </DialogHeader>

          {!isEditing ? (
            // View Mode
            <div className="space-y-3 py-3">
              {/* Status Badge */}
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-gray-600">Status</span>
                <Badge className={getStatusColor(reservation.status)}>
                  {reservation.status.charAt(0).toUpperCase() + reservation.status.slice(1)}
                </Badge>
              </div>

              {isGrouped && (
                <div className="flex items-start gap-2 rounded-md border border-blue-200 bg-blue-50 p-3">
                  <Repeat className="h-4 w-4 text-blue-700 mt-0.5 shrink-0" />
                  <div className="text-sm text-blue-900">
                    <p className="font-medium">
                      {isCourtGroup
                        ? 'Booked together with other courts'
                        : 'Part of a recurring reservation'}
                    </p>
                    <p className="text-blue-800">
                      {isCourtGroup
                        ? 'Modify or Cancel will ask whether to change this court only or every court booked with it.'
                        : 'Modify or Cancel will ask whether to change this date only, this date onward, or the whole series.'}
                    </p>
                  </div>
                </div>
              )}

              {splitPayment && (() => {
                const shares = splitPayment.shares || [];
                const mine = shares.find((share: any) => share.userId === user?.id);
                const paid = shares.filter((share: any) => share.status === 'paid').length || 0;
                const isOrganizer = splitPayment.ownerId === user?.id;
                const stillOpen = splitPayment.status === 'pending';
                return <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm">
                  <p className="font-medium text-blue-900">Split payment: {paid} of {shares.length} shares paid</p>
                  <ul className="mt-1 space-y-0.5 text-blue-800">
                    {shares.map((share: any) => (
                      <li key={share.userId} className="flex justify-between gap-2">
                        <span>{share.userId === user?.id ? 'You' : share.fullName}</span>
                        <span>{formatCents(Number(share.amountCents))} — {share.status}</span>
                      </li>
                    ))}
                  </ul>
                  {mine?.status === 'pending' && splitPayment.paymentDeadlineAt && (
                    <p className="mt-1 text-xs text-blue-700">
                      Pay by {new Date(splitPayment.paymentDeadlineAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} or
                      the court is released and everyone who paid is refunded.
                    </p>
                  )}
                  {mine?.status === 'pending' && (
                    <div className="mt-2 flex gap-2">
                      <Button size="sm" onClick={handlePaySplitShare} disabled={isStartingSplitCheckout || isDecliningSplit}>
                        {isStartingSplitCheckout ? 'Opening checkout…' : 'Pay my share'}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-red-600 border-red-200 hover:bg-red-50"
                        onClick={handleDeclineSplitShare}
                        disabled={isStartingSplitCheckout || isDecliningSplit}
                      >
                        {isDecliningSplit ? 'Declining…' : 'Decline'}
                      </Button>
                    </div>
                  )}
                  {isOrganizer && stillOpen && !isEditingSplitRoster && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="mt-2"
                      onClick={() => {
                        setSplitRosterMembers(
                          shares
                            .filter((share: any) => share.userId !== user?.id)
                            .map((share: any) => ({ userId: share.userId, fullName: share.fullName }))
                        );
                        setIsEditingSplitRoster(true);
                      }}
                    >
                      Change who's splitting
                    </Button>
                  )}
                  {isOrganizer && stillOpen && isEditingSplitRoster && (
                    <div className="mt-2 space-y-2">
                      <SplitPaymentPicker
                        facilityId={reservation.facilityId}
                        currentUserId={user?.id}
                        enabled
                        onEnabledChange={() => {}}
                        members={splitRosterMembers}
                        onMembersChange={setSplitRosterMembers}
                        idPrefix="edit-split-roster"
                        pickerOnly
                      />
                      <p className="text-xs text-blue-700">
                        Shares are recalculated evenly. Anyone who already paid is refunded the difference
                        automatically, and anyone removed is refunded in full.
                      </p>
                      <div className="flex gap-2">
                        <Button size="sm" onClick={handleSaveSplitRoster} disabled={isSavingSplitRoster}>
                          {isSavingSplitRoster ? 'Saving…' : 'Save changes'}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setIsEditingSplitRoster(false)}
                          disabled={isSavingSplitRoster}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}
                </div>;
              })()}

              {/* Court & Facility */}
              <div className="flex items-start gap-2">
                <MapPin className="h-4 w-4 text-gray-400 mt-0.5" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-gray-600">Location</p>
                  <p className="text-sm">{reservation.courtName || 'Court'}</p>
                  {reservation.facilityName && (
                    <p className="text-xs text-gray-500">{reservation.facilityName}</p>
                  )}
                </div>
              </div>

              {gateCode && (
                <div className="flex items-start gap-2">
                  <KeyRound className="h-4 w-4 text-green-600 mt-0.5" />
                  <div className="flex-1">
                    <p className="text-sm font-medium text-gray-600">Gate Code</p>
                    <p className="font-mono text-lg font-bold text-green-900 break-all">{gateCode}</p>
                  </div>
                </div>
              )}

              {/* Date & Time */}
              <div className="flex items-start gap-2">
                <Calendar className="h-4 w-4 text-gray-400 mt-0.5" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-gray-600">Date & Time</p>
                  <p className="text-sm">{formatDate(reservation.bookingDate)}</p>
                  <p className="text-sm">
                    {formatTime(reservation.startTime)} - {formatTime(reservation.endTime)}
                    <span className="text-xs text-gray-500 ml-1">
                      ({reservation.durationMinutes} min)
                    </span>
                  </p>
                </div>
              </div>

              {/* Reserved By */}
              <div className="flex items-start gap-2">
                <User className="h-4 w-4 text-gray-400 mt-0.5" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-gray-600">Reserved By</p>
                  <p className="text-sm">
                    {reservation.walkInName || reservation.userName || 'Unknown'}
                    {showYouBadge && (
                      <Badge variant="outline" className="ml-2 text-xs">
                        You
                      </Badge>
                    )}
                  </p>
                </div>
              </div>

              {/* Notes */}
              {reservation.notes && (
                <div className="flex items-start gap-2">
                  <FileText className="h-4 w-4 text-gray-400 mt-0.5" />
                  <div className="flex-1">
                    <p className="text-sm font-medium text-gray-600">Notes</p>
                    <p className="text-sm text-gray-700 bg-gray-50 p-2 rounded-md border border-gray-200">
                      {reservation.notes}
                    </p>
                  </div>
                </div>
              )}

              {/* Fill-a-spot: host can advertise open spots to other club members */}
              {isOwnReservation && reservation.status === 'confirmed' && !!reservation.maxPlayers && (
                <div className="flex items-center justify-between gap-3 bg-gray-50 p-3 rounded-md border border-gray-200">
                  <div className="flex items-start gap-2">
                    <Users className="h-4 w-4 text-gray-400 mt-0.5" />
                    <div>
                      <p className="text-sm font-medium text-gray-700">Looking for more players?</p>
                      <p className="text-xs text-gray-500">
                        {reservation.openToMembers
                          ? 'Other club members can see and claim an open spot on this booking.'
                          : 'Let other club members claim a spot on this booking.'}
                      </p>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant={reservation.openToMembers ? 'default' : 'outline'}
                    onClick={handleToggleOpenToMembers}
                    disabled={isTogglingOpenToMembers}
                  >
                    {reservation.openToMembers ? 'Open' : 'Post Spot'}
                  </Button>
                </div>
              )}

              {/* Settlement status */}
              {isPostPlayBooking && (
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-gray-600">Payment</span>
                  <Badge variant="outline" className="text-xs">
                    {settlementStatus === 'unsettled' && 'Pay after play'}
                    {settlementStatus === 'settling' && 'Partial settlement'}
                    {settlementStatus === 'settled' && 'Settled'}
                    {settlementStatus === 'cancelled_unpaid' && 'Cancelled (unpaid)'}
                  </Badge>
                </div>
              )}

              {/* University Club Guest Fee: fee deferred to the front desk */}
              {frontDeskFee.paymentMode === 'front_desk' && (
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-gray-600">Payment</span>
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="text-xs">
                      {frontDeskFee.collectedAt
                        ? 'Collected'
                        : `Due at front desk${
                            frontDeskFee.amountDueCents
                              ? `: ${formatCents(frontDeskFee.amountDueCents)}`
                              : ''
                          }`}
                    </Badge>
                    {!frontDeskFee.collectedAt && isFacilityAdmin && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={isMarkingFrontDeskCollected}
                        onClick={handleMarkFrontDeskCollected}
                      >
                        {isMarkingFrontDeskCollected ? 'Marking…' : 'Mark as Collected'}
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {/* Players on reservation (post-play) */}
              {showRosterSection && isPostPlayBooking && (
                <div className="border border-gray-200 rounded-md p-3 space-y-2">
                  <div className="flex items-center gap-2">
                    <Users className="h-4 w-4 text-gray-400" />
                    <p className="text-sm font-medium text-gray-600">Players on this reservation</p>
                  </div>
                  {participants.length === 0 ? (
                    <p className="text-xs text-gray-500">No players listed yet.</p>
                  ) : (
                    <ul className="space-y-1">
                      {participants.map((p) => (
                        <li
                          key={p.userId}
                          className="flex items-center justify-between text-sm gap-2"
                        >
                          <span>
                            {p.fullName}
                            {p.userId === reservation.userId && (
                              <Badge variant="outline" className="ml-2 text-xs">
                                Owner
                              </Badge>
                            )}
                            {p.hasSavedCard && p.cardLast4 && (
                              <span className="text-xs text-gray-400 ml-2">•••• {p.cardLast4}</span>
                            )}
                          </span>
                          {canEditRoster &&
                            (isOwnReservation || isFacilityAdmin) &&
                            p.userId !== reservation.userId && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs text-red-600"
                                onClick={() => handleRemoveParticipant(p.userId)}
                              >
                                Remove
                              </Button>
                            )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {canEditRoster && (isOwnReservation || isFacilityAdmin) && (
                    <div className="pt-2 space-y-1">
                      <input
                        type="text"
                        value={memberSearch}
                        onChange={(e) => setMemberSearch(e.target.value)}
                        placeholder="Search members to add…"
                        className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-green-500"
                      />
                      {isSearchingMembers && (
                        <p className="text-xs text-gray-500">Searching…</p>
                      )}
                      {memberResults.length > 0 && (
                        <ul className="border border-gray-100 rounded-md divide-y max-h-40 overflow-y-auto">
                          {memberResults.map((m) => (
                            <li key={m.userId}>
                              <button
                                type="button"
                                className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50"
                                onClick={() => handleAddParticipant(m.userId)}
                              >
                                {m.fullName}
                                {m.email && (
                                  <span className="text-xs text-gray-400 ml-2">{m.email}</span>
                                )}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Staff close-out panel */}
              {canStaffCloseOut && showCloseOut && (
                <div className="border border-amber-200 bg-amber-50/50 rounded-md p-3 space-y-3">
                  <div className="flex items-center gap-2">
                    <DollarSign className="h-4 w-4 text-amber-700" />
                    <p className="text-sm font-medium text-amber-900">Close-out settlement</p>
                  </div>
                  {isLoadingSettlement ? (
                    <p className="text-sm text-gray-600">Loading preview…</p>
                  ) : settlementPreview ? (
                    <>
                      <div className="text-xs text-gray-600 space-y-0.5">
                        <p>Court fee: {formatCents(settlementPreview.courtFeeCents)}</p>
                        {settlementPreview.guestFeeCents > 0 && (
                          <p>Guest fee (owner): {formatCents(settlementPreview.guestFeeCents)}</p>
                        )}
                        {settlementPreview.ballMachineFeeCents > 0 && (
                          <p>
                            Ball machine (owner):{' '}
                            {formatCents(settlementPreview.ballMachineFeeCents)}
                          </p>
                        )}
                        <p className="font-medium text-gray-800">
                          Total: {formatCents(settlementPreview.totalCents)}
                        </p>
                      </div>
                      <ul className="space-y-1 text-sm">
                        {settlementPreview.lines.map((line) => (
                          <li key={line.userId} className="flex justify-between gap-2">
                            <span>
                              {line.fullName}
                              {line.isOwner && (
                                <span className="text-xs text-gray-400 ml-1">(owner)</span>
                              )}
                              {!line.hasSavedCard && (
                                <span className="text-xs text-amber-700 ml-1">no card</span>
                              )}
                            </span>
                            <span>{formatCents(line.amountCents)}</span>
                          </li>
                        ))}
                      </ul>
                      {(settlementStatus === 'unsettled' || settlementStatus === 'settling') && (
                        <Button
                          onClick={handleCloseOut}
                          disabled={isClosingOut}
                          className="w-full"
                        >
                          {isClosingOut ? 'Charging…' : 'Confirm close-out & charge cards'}
                        </Button>
                      )}
                    </>
                  ) : null}
                  {charges.length > 0 && (
                    <div className="space-y-2 pt-1 border-t border-amber-200">
                      <p className="text-xs font-medium text-gray-700">Charge results</p>
                      {charges.map((c) => (
                        <div
                          key={c.userId}
                          className="flex flex-wrap items-center justify-between gap-2 text-sm"
                        >
                          <span>
                            {c.fullName}:{' '}
                            <span className="font-medium">{formatCents(c.amountCents)}</span>{' '}
                            <Badge variant="outline" className="text-xs ml-1">
                              {c.status}
                            </Badge>
                            {c.errorMessage && (
                              <span className="text-xs text-red-600 block">{c.errorMessage}</span>
                            )}
                          </span>
                          {c.status === 'failed' && (
                            <div className="flex gap-1">
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs"
                                onClick={() => handleResolveCharge(c.userId, 'retry')}
                              >
                                Retry
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs"
                                onClick={() => handleResolveCharge(c.userId, 'cash')}
                              >
                                Cash
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs"
                                onClick={() => handleResolveCharge(c.userId, 'waived')}
                              >
                                Waive
                              </Button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            // Edit Mode
            <div className="space-y-4 py-3">
              {/* Date Selection */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">Date</label>
                <input
                  type="date"
                  value={editDate}
                  onChange={(e) => setEditDate(e.target.value)}
                  min={(() => {
                    const now = new Date();
                    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                  })()}
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-green-500"
                />
              </div>

              {/* Court Selection */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">Court</label>
                <Select value={editCourt} onValueChange={setEditCourt}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select court" />
                  </SelectTrigger>
                  <SelectContent>
                    {courts.map((court) => (
                      <SelectItem key={court.id} value={court.id}>
                        {court.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Start Time Selection */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">Start Time</label>
                <Select value={editStartTime} onValueChange={handleStartTimeChange}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select time" />
                  </SelectTrigger>
                  <SelectContent className="max-h-[200px]">
                    {timeSlots.map((slot) => (
                      <SelectItem key={slot.value} value={slot.value}>
                        {slot.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* End Time Selection */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">End Time</label>
                <Select value={editEndTime} onValueChange={setEditEndTime}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select time" />
                  </SelectTrigger>
                  <SelectContent className="max-h-[200px]">
                    {endTimeSlots.map((slot) => (
                      <SelectItem key={slot.value} value={slot.value}>
                        {slot.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Type Selection */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">
                  {deerLakeReservationTypes ? 'Type' : 'Type (Optional)'}
                </label>
                <Select value={editBookingType} onValueChange={setEditBookingType}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select booking type..." />
                  </SelectTrigger>
                  <SelectContent>
                    {editReservationTypes.map((t) => (
                      <SelectItem key={t.key} value={t.key}>{t.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Notes */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">Notes (Optional)</label>
                <Textarea
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  rows={2}
                />
              </div>

              {/* Conflict Warning */}
              {isCheckingConflict && (
                <div className="bg-green-50 border border-green-200 rounded-md p-3 flex items-start gap-2">
                  <AlertCircle className="h-4 w-4 text-green-600 mt-0.5" />
                  <p className="text-sm text-green-800">Checking availability...</p>
                </div>
              )}

              {hasConflict && !isCheckingConflict && (
                <div className="bg-red-50 border border-red-200 rounded-md p-3 flex items-start gap-2">
                  <AlertCircle className="h-4 w-4 text-red-600 mt-0.5" />
                  <p className="text-sm text-red-800">
                    This time slot conflicts with another reservation. Please choose a different time or court.
                  </p>
                </div>
              )}

              {!hasConflict && !isCheckingConflict && editDate && editStartTime && editEndTime && editCourt && (
                <div className="bg-green-50 border border-green-200 rounded-md p-3 flex items-start gap-2">
                  <Calendar className="h-4 w-4 text-green-600 mt-0.5" />
                  <p className="text-sm text-green-800">Time slot is available!</p>
                </div>
              )}
            </div>
          )}

          {!isEditing && enabledFeatures.includes(FEATURE_FLAGS.COURT_WAITLIST) && (
            <ReservationWaitlistPanel
              reservation={reservation}
              isOwnReservation={isOwnReservation && !reservation.walkInName}
              isFacilityAdmin={isFacilityAdmin}
              isPast={new Date(`${reservation.bookingDate}T${reservation.startTime}`) <= new Date()}
            />
          )}

          <DialogFooter className="gap-2 sm:gap-3 flex-wrap">
            {!isEditing ? (
              <>
                <Button
                  variant="outline"
                  onClick={onClose}
                  className="flex-1 sm:flex-none sm:min-w-[100px]"
                >
                  Close
                </Button>
                {reservation.addBallMachine && reservation.ballMachineId && isOwnReservation && (
                  <Button
                    variant="outline"
                    onClick={() => setShowBallMachineCode(true)}
                    className="flex-1 sm:flex-none sm:min-w-[150px]"
                  >
                    <KeyRound className="h-4 w-4 mr-1" />
                    Ball machine code
                  </Button>
                )}
                {canShareReservation(reservation, user?.id) && (
                  <ShareReservationButton
                    reservation={reservation}
                    className="flex-1 sm:flex-none sm:min-w-[100px]"
                  />
                )}
                {canAddToCalendar && (
                  <>
                    <Button
                      variant="outline"
                      onClick={() => openGoogleCalendar(calendarDetails)}
                      className="flex-1 sm:flex-none sm:min-w-[150px]"
                    >
                      <CalendarPlus className="h-4 w-4 mr-1" />
                      Google Calendar
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() =>
                        openAppleCalendar(calendarDetails, {
                          bookingConfirmed: false,
                          bookingId: reservation.id,
                        })
                      }
                      className="flex-1 sm:flex-none sm:min-w-[150px]"
                    >
                      <CalendarPlus className="h-4 w-4 mr-1" />
                      Apple Calendar
                    </Button>
                  </>
                )}
                {canCancelReservation && (
                  <>
                    {(isOwnReservation || isFacilityAdmin) && (
                      <Button
                        variant="outline"
                        onClick={() => (isGrouped ? setSeriesPrompt('edit') : setIsEditing(true))}
                        className="flex-1 sm:flex-none sm:min-w-[100px]"
                      >
                        <Edit2 className="h-4 w-4 mr-1" />
                        Modify
                      </Button>
                    )}
                    <Button
                      variant="destructive"
                      onClick={() => (isGrouped ? setSeriesPrompt('cancel') : setShowCancelConfirm(true))}
                      className="flex-1 sm:flex-none sm:min-w-[100px]"
                    >
                      Cancel
                    </Button>
                  </>
                )}
                {canStaffCloseOut && (
                    <Button
                      onClick={loadSettlementPreview}
                      className="flex-1 sm:flex-none sm:min-w-[120px]"
                    >
                      <DollarSign className="h-4 w-4 mr-1" />
                      Close out
                    </Button>
                  )}
              </>
            ) : (
              <>
                <Button
                  variant="outline"
                  onClick={() => {
                    setIsEditing(false);
                    setHasConflict(false);
                  }}
                  disabled={isSaving}
                  className="flex-1 sm:flex-none sm:min-w-[100px]"
                >
                  <X className="h-4 w-4 mr-1" />
                  Cancel
                </Button>
                <Button
                  onClick={handleSaveChanges}
                  disabled={isSaving || hasConflict || isCheckingConflict}
                  className="flex-1 sm:flex-none sm:min-w-[120px]"
                >
                  {isSaving ? 'Saving...' : 'Save Changes'}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Recurring reservations: how far should this change reach? */}
      <Dialog open={!!seriesPrompt} onOpenChange={(open) => !open && setSeriesPrompt(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Repeat className="h-5 w-5" />
              {seriesPrompt === 'cancel' ? 'Cancel' : 'Edit'}{' '}
              {isCourtGroup ? 'grouped reservation' : 'recurring reservation'}
            </DialogTitle>
            <DialogDescription>
              {isCourtGroup
                ? 'This was booked across several courts at once. Choose how much of it to'
                : 'This reservation repeats. Choose how much of the series to'}
              {seriesPrompt === 'cancel' ? ' cancel' : ' change'}.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => {
                const mode = seriesPrompt;
                setSeriesPrompt(null);
                if (mode === 'cancel') setShowCancelConfirm(true);
                else setIsEditing(true);
              }}
            >
              {isCourtGroup ? 'This court only' : 'This reservation only'}
              <span className="text-muted-foreground ml-1">
                — {isCourtGroup ? reservation.courtName : formatDate(reservation.bookingDate)}
              </span>
            </Button>
            {!isCourtGroup && (
              <Button
                variant="outline"
                className="w-full justify-start"
                onClick={() => {
                  setSeriesEditor({ mode: seriesPrompt || 'edit', scope: 'following' });
                  setSeriesPrompt(null);
                }}
              >
                This and all future dates
              </Button>
            )}
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => {
                setSeriesEditor({ mode: seriesPrompt || 'edit', scope: 'all' });
                setSeriesPrompt(null);
              }}
            >
              {isCourtGroup ? 'Every court booked with it' : 'Every date in the series'}
            </Button>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSeriesPrompt(null)}>
              Never mind
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {seriesEditor && reservation.seriesId && (
        <SeriesEditDialog
          isOpen
          onClose={() => setSeriesEditor(null)}
          seriesId={reservation.seriesId}
          focusDate={reservation.bookingDate}
          focusBookingId={reservation.id}
          facilityId={reservation.facilityId}
          reservationTypes={reservationTypes}
          isFacilityAdmin={isFacilityAdmin}
          mode={seriesEditor.mode}
          initialScope={seriesEditor.scope}
          onUpdated={() => {
            onUpdate?.();
            onClose();
          }}
        />
      )}

      {/* Cancel Confirmation Dialog */}
      <Dialog open={showCancelConfirm} onOpenChange={setShowCancelConfirm}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertCircle className="h-5 w-5 text-red-600" />
              Cancel Reservation?
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to cancel this reservation? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>

          <div className="py-4">
            <div className="bg-gray-50 p-3 rounded-md border border-gray-200 space-y-2">
              <p className="text-sm">
                <span className="font-medium">Court:</span> {reservation.courtName}
              </p>
              <p className="text-sm">
                <span className="font-medium">Date:</span> {formatDate(reservation.bookingDate)}
              </p>
              <p className="text-sm">
                <span className="font-medium">Time:</span> {formatTime(reservation.startTime)} - {formatTime(reservation.endTime)}
              </p>
            </div>
          </div>

          <DialogFooter className="gap-2 sm:gap-3">
            <Button
              variant="outline"
              onClick={() => setShowCancelConfirm(false)}
              disabled={isCancelling}
              className="flex-1 sm:flex-none sm:min-w-[140px]"
            >
              Keep Reservation
            </Button>
            <Button
              variant="destructive"
              onClick={handleCancel}
              disabled={isCancelling}
              className="flex-1 sm:flex-none sm:min-w-[180px]"
            >
              {isCancelling ? 'Cancelling...' : 'Yes, Cancel Reservation'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
