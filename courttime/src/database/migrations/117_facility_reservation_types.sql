-- Migration: per-club reservation types, edited under Court Management.
--
-- Until a club edits its list it keeps the defaults its feature flags give
-- (Deer Lake / Medlock / BHR / standard) and has no rows here. The first save
-- writes the whole list and sets facilities.reservation_types_customized.
--
-- type_key is what bookings.booking_type stores, so it never changes. Deleting
-- a type sets deleted_at instead of removing the row, so old bookings keep
-- their label and color. court_ids NULL means every court.

CREATE TABLE IF NOT EXISTS facility_reservation_types (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    facility_id VARCHAR(50) NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    type_key VARCHAR(50) NOT NULL,
    label VARCHAR(60) NOT NULL,
    color_id VARCHAR(30) NOT NULL,
    admin_only BOOLEAN NOT NULL DEFAULT FALSE,
    court_ids UUID[],
    sort_order INTEGER NOT NULL DEFAULT 0,
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (facility_id, type_key)
);

CREATE INDEX IF NOT EXISTS idx_facility_reservation_types_facility
    ON facility_reservation_types (facility_id);

ALTER TABLE facilities
    ADD COLUMN IF NOT EXISTS reservation_types_customized BOOLEAN NOT NULL DEFAULT FALSE;
