// Add new feature keys here as you build new features.
// All features default to OFF — enable per facility from the support dashboard.
export const FEATURE_FLAGS = {
  PRO_SHOP: 'pro_shop',
  ANNUAL_MEMBERSHIP_FEES: 'annual_membership_fees',
  PICKLEBALL: 'pickleball',
  WEEK_MONTH_VIEW: 'week_month_view',
  PLAYER_RECURRING_BOOKINGS: 'player_recurring_bookings',
  COURT_WAIVERS: 'court_waivers',
  LESSONS_TAB: 'lessons_tab',
  POST_PLAY_SETTLEMENT: 'post_play_settlement',
  PLAYER_LEVEL_GROUPS: 'player_level_groups',
  BALL_MACHINE: 'st_marlow_ball_machine',
  SPLIT_COURT_PAYMENTS: 'split_court_payments',
  MEMBER_NUMBER: 'member_number',
  DEER_LAKE_RESERVATION_TYPES: 'deer_lake_reservation_types',
  UNIVERSITY_CLUB_GUEST_FEE: 'university_club_guest_fee',
  PLAYER_MULTIPLE_COURTS: 'player_multiple_courts',
  COURT_DAILY_BILLING: 'court_daily_billing',
  BHR_RESERVATION_TYPES: 'bhr_reservation_types',
  MEDLOCK_RESERVATION_TYPES: 'medlock_reservation_types',
  PADEL: 'padel',
  ADMIN_ONLY_COURTS: 'admin_only_courts',
  DRAG_RESCHEDULE_RESERVATIONS: 'drag_reschedule_reservations',
  ADMIN_BOOK_FOR_OTHERS: 'admin_book_for_others',
  COURT_TYPE_MAX_DURATION: 'court_type_max_duration',
  GENERAL_RULES: 'general_rules',
  EDIT_PAST_RESERVATIONS: 'edit_past_reservations',
  APP_DOWNLOAD_PROMPT: 'app_download_prompt',
  GLEN_ABBEY_PICKLEBALL_GATE_CODE: 'glen_abbey_pickleball_gate_code',
  COURT_WAITLIST: 'court_waitlist',
} as const;

export type FeatureFlagKey = typeof FEATURE_FLAGS[keyof typeof FEATURE_FLAGS];

// Flags in this list are seeded as enabled for every newly created facility
// (see facilityService.ts) and were backfilled to enabled for existing
// facilities via migration. Everything else defaults to OFF.
export const DEFAULT_ON_FEATURE_FLAGS: FeatureFlagKey[] = [
  FEATURE_FLAGS.WEEK_MONTH_VIEW,
  FEATURE_FLAGS.COURT_WAIVERS,
  FEATURE_FLAGS.PLAYER_LEVEL_GROUPS,
  FEATURE_FLAGS.DRAG_RESCHEDULE_RESERVATIONS,
  FEATURE_FLAGS.ADMIN_BOOK_FOR_OTHERS,
];

export const FEATURE_FLAG_LABELS: Record<string, string> = {
  pro_shop: 'Pro Shop',
  annual_membership_fees: 'Annual Membership Fees',
  pickleball: 'Pickleball (CourtTime-Pickle)',
  week_month_view: 'Week/Month Calendar Overview',
  player_recurring_bookings: 'Player Recurring Bookings',
  court_waivers: 'Court Waivers (per-court booking waivers)',
  lessons_tab: 'Lessons Tab (dedicated lessons/clinics hub)',
  post_play_settlement: 'Post-Play Settlement (charge after staff close-out)',
  player_level_groups: 'Player Level Groups (admin skill tiers in Messages)',
  st_marlow_ball_machine: 'St. Marlow Ball Machine (passes + access code)',
  split_court_payments: 'Split Court Payments (each reservation member pays their share)',
  member_number: 'Member Number Required (prompt new/existing members for their club member #)',
  deer_lake_reservation_types: 'Deer Lake Reservation Types (swap in Deer Lake\'s custom reservation type list)',
  university_club_guest_fee: 'University Club Guest Fee (offer "pay at front desk" alongside Stripe when a guest fee applies)',
  player_multiple_courts: 'Player Multiple Courts (let members add additional courts to a booking, not just admins)',
  court_daily_billing: 'Court Daily Billing (let admins charge a flat day rate instead of hourly for a court)',
  bhr_reservation_types: 'BHR Reservation Types (adds a "Party" reservation type alongside the standard types)',
  medlock_reservation_types: 'Medlock Reservation Types (standard types with "Team Practice" in place of "Group Lesson")',
  padel: 'Padel (padel courts, Americano/Mexicano social play, open matches)',
  admin_only_courts: 'Admin Only Courts (let admins restrict a court to admin/sub-admin booking only)',
  drag_reschedule_reservations: 'Drag to Reassign Reservations (let admins drag a reservation on the calendar to a different court/time)',
  admin_book_for_others: 'Admin Book For Others (let admins choose who a Quick Reserve / drag-created reservation is booked for — themselves, a member, or a custom name)',
  court_type_max_duration: 'Max Duration by Court Type (set a different max reservation duration for tennis vs. pickleball courts)',
  general_rules: 'General Rules (require members to accept facility rules, re-accept when updated)',
  edit_past_reservations: 'Edit/Delete Past Reservations (let players and admins modify or cancel a reservation after it has ended)',
  app_download_prompt: 'App Download Prompt (pop-up on the website asking members to get the iPhone / Android app)',
  glen_abbey_pickleball_gate_code: 'Glen Abbey Pickleball Gate Code (admin-editable gate code shown under the court in booking confirmation emails)',
  court_waitlist: 'Court Waitlist (members join a waitlist for a taken court; the first eligible person is auto-booked when it frees up). Club admins can also turn this on under Court Management.',
};
