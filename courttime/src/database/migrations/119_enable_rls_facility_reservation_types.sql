-- facility_reservation_types (117_facility_reservation_types.sql) was created without
-- enabling RLS. Same rationale as 070/082/104/107: the app only connects via
-- DATABASE_URL as the `postgres` role (BYPASSRLS), so enabling RLS with no policies
-- just closes the unused public PostgREST API surface (flagged by Supabase's
-- rls_disabled_in_public lint).

ALTER TABLE IF EXISTS public.facility_reservation_types ENABLE ROW LEVEL SECURITY;
