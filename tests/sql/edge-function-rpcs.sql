-- tests/sql/edge-function-rpcs.sql
--
-- Regression tests for RPCs Edge Functions call that once did not exist
-- (tests/unit/edge-function-rpcs-exist.test.ts):
--   badge_eligible_country_diversity  (award-badges, Globetrotter #867)
--   refresh_materialized_view_safely  (recompute-user-stats, #713)
--
-- Run in db-validate.yml after schema apply. Plain DO blocks with ASSERT,
-- inside one transaction that is rolled back.

\set ON_ERROR_STOP on
\timing off

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- Fixtures. Two countries (one stored lowercase), a second place in the first
-- country, a place with no country, and a country-less custom place nested
-- inside a larger MX place (assign_observation_place() assigns the smaller).
--   traveller: MX + GT                      -> 2 countries
--   local:     two places in MX             -> 1 country
--   nowhere:   place without code           -> 0 countries
--   pending:   MX + GT, unsynced            -> 0 countries
--   nested:    nested place (in MX) + GT    -> 2 countries
--   h3only:    MX + a point in no place     -> 1 country (H3 cell has none)
--   forger:    MX, inside its own user-drawn "GT" place and a system place
--              with a malformed code       -> 1 country (neither counts)
--   border:    one sighting where an MX and a GT place overlap
--                                          -> 1 country (one per observation)
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  u_traveller CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000001';
  u_local     CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000002';
  u_nowhere   CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000003';
  u_pending   CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000004';
  u_nested    CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000005';
  u_h3only    CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000006';
  u_forger    CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000007';
  u_border    CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000008';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_traveller, 'traveller@test.rastrum'), (u_local, 'local@test.rastrum'),
    (u_nowhere, 'nowhere@test.rastrum'), (u_pending, 'pending@test.rastrum'),
    (u_nested, 'nested@test.rastrum'), (u_h3only, 'h3only@test.rastrum'),
    (u_forger, 'forger@test.rastrum'), (u_border, 'border@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (u_traveller, 'efr_traveller', 'Traveller'), (u_local, 'efr_local', 'Local'),
    (u_nowhere, 'efr_nowhere', 'Nowhere'), (u_pending, 'efr_pending', 'Pending'),
    (u_nested, 'efr_nested', 'Nested'), (u_h3only, 'efr_h3only', 'H3 only'),
    (u_forger, 'efr_forger', 'Forger'), (u_border, 'efr_border', 'Border')
  ON CONFLICT (id) DO NOTHING;

  -- Small squares far from any real fixture so the smallest-area rule in
  -- assign_observation_place() picks exactly these.
  INSERT INTO public.places (slug, name, place_type, geometry, source, country_code) VALUES
    ('efr-mx-a', 'MX A', 'custom', ST_GeogFromText('POLYGON((-100.01 20.99,-99.99 20.99,-99.99 21.01,-100.01 21.01,-100.01 20.99))'), 'user', 'MX'),
    ('efr-mx-b', 'MX B', 'custom', ST_GeogFromText('POLYGON((-101.01 20.99,-100.99 20.99,-100.99 21.01,-101.01 21.01,-101.01 20.99))'), 'user', ' mx '),
    ('efr-gt',   'GT',   'custom', ST_GeogFromText('POLYGON((-91.01 14.99,-90.99 14.99,-90.99 15.01,-91.01 15.01,-91.01 14.99))'), 'user', 'GT'),
    ('efr-none', 'None', 'custom', ST_GeogFromText('POLYGON((-80.01 9.99,-79.99 9.99,-79.99 10.01,-80.01 10.01,-80.01 9.99))'), 'user', NULL),
    ('efr-mx-big', 'MX big', 'protected_area', ST_GeogFromText('POLYGON((-103.1 19.9,-102.9 19.9,-102.9 20.1,-103.1 20.1,-103.1 19.9))'), 'wdpa', 'MX'),
    ('efr-nested', 'Nested', 'community', ST_GeogFromText('POLYGON((-103.01 19.99,-102.99 19.99,-102.99 20.01,-103.01 20.01,-103.01 19.99))'), 'user', NULL),
    ('efr-border-mx', 'Border MX', 'protected_area', ST_GeogFromText('POLYGON((-92.03 16.99,-91.99 16.99,-91.99 17.01,-92.03 17.01,-92.03 16.99))'), 'wdpa', 'MX'),
    ('efr-border-gt', 'Border GT', 'protected_area', ST_GeogFromText('POLYGON((-92.01 16.99,-91.97 16.99,-91.97 17.01,-92.01 17.01,-92.01 16.99))'), 'wdpa', 'GT'),
    ('efr-bad', 'Malformed code', 'protected_area', ST_GeogFromText('POLYGON((-100.01 20.99,-99.99 20.99,-99.99 21.01,-100.01 21.01,-100.01 20.99))'), 'wdpa', 'GTM');
  -- A user's own place, relabelled to look imported: still created_by them.
  INSERT INTO public.places (slug, name, place_type, geometry, source, country_code, created_by) VALUES
    ('efr-forged', 'Forged GT', 'protected_area', ST_GeogFromText('POLYGON((-100.002 20.998,-99.998 20.998,-99.998 21.002,-100.002 21.002,-100.002 20.998))'), 'wdpa', 'GT', u_forger);

  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (u_traveller, now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'synced'),
    (u_traveller, now(), ST_SetSRID(ST_MakePoint(-91.0, 15.0), 4326), 'synced'),
    (u_local,     now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'synced'),
    (u_local,     now(), ST_SetSRID(ST_MakePoint(-101.0, 21.0), 4326), 'synced'),
    (u_nowhere,   now(), ST_SetSRID(ST_MakePoint(-80.0, 10.0), 4326), 'synced'),
    (u_pending,   now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'pending'),
    (u_pending,   now(), ST_SetSRID(ST_MakePoint(-91.0, 15.0), 4326), 'pending'),
    (u_nested,    now(), ST_SetSRID(ST_MakePoint(-103.0, 20.0), 4326), 'synced'),
    (u_nested,    now(), ST_SetSRID(ST_MakePoint(-91.0, 15.0), 4326), 'synced'),
    (u_h3only,    now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'synced'),
    (u_h3only,    now(), ST_SetSRID(ST_MakePoint(-60.0, -30.0), 4326), 'synced'),
    (u_forger,    now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'synced'),
    (u_border,    now(), ST_SetSRID(ST_MakePoint(-92.0, 17.0), 4326), 'synced');

  ASSERT (SELECT p.slug FROM public.observations o JOIN public.places p ON p.id = o.place_id
           WHERE o.observer_id = u_nested AND p.slug LIKE 'efr-n%') = 'efr-nested',
    'fixture: the nested observation is assigned to the country-less nested place';
  ASSERT (SELECT p.place_type FROM public.observations o JOIN public.places p ON p.id = o.place_id
           WHERE o.observer_id = u_h3only AND ST_X(o.location::geometry) = -60) = 'h3_cell',
    'fixture: a point in no place falls back to an H3 cell';
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- 1. badge_eligible_country_diversity
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  got uuid[];
BEGIN
  SELECT array_agg(u ORDER BY u) INTO got
    FROM public.badge_eligible_country_diversity(2) u
   WHERE u::text LIKE 'ed9e0001-%';
  ASSERT got = ARRAY['ed9e0001-0000-0000-0000-000000000001'::uuid, 'ed9e0001-0000-0000-0000-000000000005'::uuid],
    format('country_diversity(2): traveller, and nested via the enclosing MX place; got %s', got);

  SELECT array_agg(u ORDER BY u) INTO got
    FROM public.badge_eligible_country_diversity(1) u
   WHERE u::text LIKE 'ed9e0001-%';
  ASSERT got = ARRAY['ed9e0001-0000-0000-0000-000000000001'::uuid, 'ed9e0001-0000-0000-0000-000000000002'::uuid,
                     'ed9e0001-0000-0000-0000-000000000005'::uuid, 'ed9e0001-0000-0000-0000-000000000006'::uuid,
                     'ed9e0001-0000-0000-0000-000000000007'::uuid, 'ed9e0001-0000-0000-0000-000000000008'::uuid],
    format('country_diversity(1): local (" mx " counts once with MX), h3only (its H3 point adds none), forger (its own "GT" and the "GTM" place add none) and border (one sighting, one country) have one; got %s', got);

  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_country_diversity(3) u WHERE u::text LIKE 'ed9e0001-%'),
    'country_diversity(3): nobody has three countries';

  ASSERT (SELECT array_agg(u) FROM public.badge_eligible_country_diversity(0) u WHERE u::text LIKE 'ed9e0001-%')
       = (SELECT array_agg(u) FROM public.badge_eligible_country_diversity(1) u WHERE u::text LIKE 'ed9e0001-%'),
    'country_diversity(0) is clamped to 1: no award without any country';

  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_country_diversity(NULL)),
    'country_diversity(NULL): a missing threshold awards nobody';
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- 2. refresh_materialized_view_safely
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  before_total bigint;
  after_total  bigint;
BEGIN
  SELECT total INTO before_total FROM public.mv_user_observation_counts
   WHERE observer_id = 'ed9e0001-0000-0000-0000-000000000001';
  ASSERT before_total IS NULL, 'fixture rows are not in the MV before a refresh';
END $$;

SET LOCAL ROLE service_role;
SELECT public.refresh_materialized_view_safely('mv_user_observation_counts');
SELECT public.refresh_materialized_view_safely('mv_recent_species');
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT total FROM public.mv_user_observation_counts
           WHERE observer_id = 'ed9e0001-0000-0000-0000-000000000001') = 2,
    'service_role refresh (non-owner, via DEFINER) picked up the new rows';
END $$;

-- Names off the fixed list are refused before any SQL runs, including
-- ones that would be dangerous if interpolated.
DO $$
DECLARE
  bad text;
  caught text;
BEGIN
  FOREACH bad IN ARRAY ARRAY[
    'karma_leaderboard_30d',
    'public.mv_recent_species',
    'mv_recent_species; DROP TABLE public.users',
    ''
  ] LOOP
    caught := NULL;
    BEGIN
      PERFORM public.refresh_materialized_view_safely(bad);
    EXCEPTION WHEN insufficient_privilege THEN
      caught := SQLSTATE;
    END;
    ASSERT caught = '42501', format('refresh_materialized_view_safely(%L) must be refused', bad);
  END LOOP;

  caught := NULL;
  BEGIN
    PERFORM public.refresh_materialized_view_safely(NULL);
  EXCEPTION WHEN insufficient_privilege THEN
    caught := SQLSTATE;
  END;
  ASSERT caught = '42501', 'NULL view name must be refused';
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- 3. Who may call them (service_role only) and read the refreshed MVs (no client).
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  fn text;
  r  text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.badge_eligible_country_diversity(integer)',
    'public.refresh_materialized_view_safely(text)'
  ] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      ASSERT NOT has_function_privilege(r, fn, 'EXECUTE'), format('%s must not be executable by %s', fn, r);
    END LOOP;
    ASSERT has_function_privilege('service_role', fn, 'EXECUTE'), format('%s must be executable by service_role', fn);
  END LOOP;

  -- The refreshed MVs have no RLS and ignore privacy settings: no client reads.
  FOREACH fn IN ARRAY ARRAY['public.mv_user_observation_counts', 'public.mv_recent_species'] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      ASSERT NOT has_table_privilege(r, fn, 'SELECT'), format('%s must not be readable by %s', fn, r);
    END LOOP;
  END LOOP;
END $$;

ROLLBACK;

\echo 'edge-function-rpcs.sql: all assertions passed'
