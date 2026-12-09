/** Court waitlist response shapes, shared by the web and mobile clients. */

export interface WaitlistSettingsDto {
  enabled: boolean;
  maxPerSlot: number;
  allowMultiple: boolean;
}

export interface MyWaitlistEntryDto {
  id: string;
  facilityId: string;
  facilityName: string;
  courtId: string;
  courtName: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  bookingType: string | null;
  status: 'waiting' | 'promoting' | 'promoted' | 'skipped' | 'left' | 'expired';
  position: number | null;
  waitingCount: number;
  skipReason: string | null;
  promotedBookingId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface BookingWaitlistDto {
  enabled: boolean;
  waitingCount: number;
  myEntry: MyWaitlistEntryDto | null;
  entries?: Array<{
    id: string;
    userId: string;
    fullName: string;
    email: string | null;
    bookingDate: string;
    startTime: string;
    endTime: string;
    status: string;
    position: number | null;
    createdAt: string;
  }>;
}

export interface WaitlistActivityDto {
  id: string;
  event: string;
  reason: string | null;
  ruleCode: string | null;
  createdAt: string;
  bookingId: string | null;
  memberName: string;
  courtName: string;
  bookingDate: string;
  startTime: string;
  endTime: string;
  actorName: string | null;
}
