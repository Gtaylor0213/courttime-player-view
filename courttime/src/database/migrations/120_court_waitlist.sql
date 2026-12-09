-- Migration: per-club Court Waitlist.
--
-- A member who finds a court + time already reserved can join that slot's
-- waitlist. When the reservation is cancelled, removed or moved, the server
-- books the slot for the first eligible person in line (first in, first out).
--
-- One row per member per requested window. A member's position is their order
-- by created_at among the 'waiting' rows for the same court/date/start/end, so
-- nothing is renumbered when someone leaves.
--
-- status:
--   waiting   in line
--   promoting a pending hold booking exists while their saved card is charged
--   promoted  booked for them (promoted_booking_id)
--   skipped   passed over at promotion time (skip_reason says why); off the list
--   left      the member left, or an admin removed them
--   expired   the start time passed before the court opened up

CREATE TABLE IF NOT EXISTS reservation_waitlist (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    facility_id VARCHAR(50) NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    court_id UUID NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    booking_date DATE NOT NULL,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
    booking_type VARCHAR(50),
    status VARCHAR(20) NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting', 'promoting', 'promoted', 'skipped', 'left', 'expired')),
    skip_reason TEXT,
    skip_rule_code VARCHAR(40),
    blocking_booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL,
    promoted_booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL,
    promoted_at TIMESTAMPTZ,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (end_time > start_time)
);

-- One live entry per member per window.
CREATE UNIQUE INDEX IF NOT EXISTS uq_reservation_waitlist_active
    ON reservation_waitlist (court_id, booking_date, start_time, end_time, user_id)
    WHERE status IN ('waiting', 'promoting');

CREATE INDEX IF NOT EXISTS idx_reservation_waitlist_slot
    ON reservation_waitlist (court_id, booking_date, status, created_at);

CREATE INDEX IF NOT EXISTS idx_reservation_waitlist_user
    ON reservation_waitlist (user_id, status);

CREATE INDEX IF NOT EXISTS idx_reservation_waitlist_facility_live
    ON reservation_waitlist (facility_id, booking_date)
    WHERE status IN ('waiting', 'promoting');

-- Audit log: every join, leave, promotion, skip and expiry, for the admin
-- "Waitlist activity" list.
CREATE TABLE IF NOT EXISTS reservation_waitlist_events (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    waitlist_id UUID NOT NULL REFERENCES reservation_waitlist(id) ON DELETE CASCADE,
    facility_id VARCHAR(50) NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    event VARCHAR(30) NOT NULL
        CHECK (event IN ('joined', 'left', 'removed_by_admin', 'promoted', 'skipped', 'payment_failed', 'expired')),
    reason TEXT,
    rule_code VARCHAR(40),
    booking_id UUID,
    actor_user_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reservation_waitlist_events_facility
    ON reservation_waitlist_events (facility_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_reservation_waitlist_events_entry
    ON reservation_waitlist_events (waitlist_id);

-- Club settings (used only while the court_waitlist flag is on).
ALTER TABLE facilities
    ADD COLUMN IF NOT EXISTS waitlist_max_per_slot INTEGER NOT NULL DEFAULT 3,
    ADD COLUMN IF NOT EXISTS waitlist_allow_multiple BOOLEAN NOT NULL DEFAULT TRUE;

-- Marks reservations made by the waitlist (late-cancel grace, admin display).
ALTER TABLE bookings
    ADD COLUMN IF NOT EXISTS waitlist_entry_id UUID REFERENCES reservation_waitlist(id) ON DELETE SET NULL;

-- Flag is OFF for every existing club. New clubs have no row, which also reads as off.
INSERT INTO facility_features (facility_id, feature_key, is_enabled, updated_at)
SELECT id, 'court_waitlist', false, NOW()
FROM facilities
ON CONFLICT (facility_id, feature_key) DO NOTHING;

-- Same as the other app tables (070/082/104): the app connects as the
-- `postgres` role (BYPASSRLS), so RLS with no policies only closes the unused
-- public PostgREST API.
ALTER TABLE IF EXISTS public.reservation_waitlist ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.reservation_waitlist_events ENABLE ROW LEVEL SECURITY;
