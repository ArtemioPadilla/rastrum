-- tests/sql/edge-function-rpcs.sql
--
-- Regression tests for RPCs Edge Functions call that once did not exist
-- (tests/unit/edge-function-rpcs-exist.test.ts):
--   badge_eligible_country_diversity  (award-badges, Globetrotter #867)
--   refresh_materialized_view_safely  (recompute-user-stats, #713)
--   badge_eligible_birthday_observation (award-badges, Birthday Naturalist #869)
-- and for observations.country_code (#867, adopted): country_code_at() and
-- the fill_observation_country_code trigger.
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

  -- Exact by choice: these fixtures are about which place a point falls in.
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status, obscure_level_requested) VALUES
    (u_traveller, now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'synced', 'none'),
    (u_traveller, now(), ST_SetSRID(ST_MakePoint(-91.0, 15.0), 4326), 'synced', 'none'),
    (u_local,     now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'synced', 'none'),
    (u_local,     now(), ST_SetSRID(ST_MakePoint(-101.0, 21.0), 4326), 'synced', 'none'),
    (u_nowhere,   now(), ST_SetSRID(ST_MakePoint(-80.0, 10.0), 4326), 'synced', 'none'),
    (u_pending,   now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'pending', 'none'),
    (u_pending,   now(), ST_SetSRID(ST_MakePoint(-91.0, 15.0), 4326), 'pending', 'none'),
    (u_nested,    now(), ST_SetSRID(ST_MakePoint(-103.0, 20.0), 4326), 'synced', 'none'),
    (u_nested,    now(), ST_SetSRID(ST_MakePoint(-91.0, 15.0), 4326), 'synced', 'none'),
    (u_h3only,    now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'synced', 'none'),
    (u_h3only,    now(), ST_SetSRID(ST_MakePoint(-60.0, -30.0), 4326), 'synced', 'none'),
    (u_forger,    now(), ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326), 'synced', 'none'),
    (u_border,    now(), ST_SetSRID(ST_MakePoint(-92.0, 17.0), 4326), 'synced', 'none');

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

-- ────────────────────────────────────────────────────────────────────────────
-- 4. observations.country_code: country_code_at() + fill trigger
--    Uses the section-0 places: efr-mx-a (system MX) at -100,21, overlapped
--    there by efr-bad (system "GTM") and efr-forged (a user's own "GT"
--    labelled wdpa, the smallest); efr-gt (system GT) at -91,15; efr-nested
--    (country-less community place) inside efr-mx-big (system MX) at -103,20;
--    the MX/GT overlap at -92,17; nothing at -60,-30.
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  u   CONSTANT uuid := 'ed9e0001-0000-0000-0000-000000000001';
  mx  CONSTANT geography := ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326)::geography;
  gt  CONSTANT geography := ST_SetSRID(ST_MakePoint(-91.0, 15.0), 4326)::geography;
  sea CONSTANT geography := ST_SetSRID(ST_MakePoint(-60.0, -30.0), 4326)::geography;
  obs_id uuid;
  edited timestamptz;
  cc  text;
BEGIN
  ASSERT public.country_code_at(mx) = 'MX', 'MX point: system MX wins over the user''s GT and the malformed GTM';
  ASSERT public.country_code_at(gt) = 'GT', 'GT point';
  ASSERT public.country_code_at(sea) IS NULL, 'point in no coded system place';
  ASSERT public.country_code_at(NULL) IS NULL, 'NULL location';
  ASSERT public.country_code_at(ST_SetSRID(ST_MakePoint(-103.0, 20.0), 4326)::geography) = 'MX',
    'nested in a country-less place, inside a system MX place';
  ASSERT public.country_code_at(ST_SetSRID(ST_MakePoint(-92.0, 17.0), 4326)::geography) IN ('MX', 'GT')
     AND public.country_code_at(ST_SetSRID(ST_MakePoint(-92.0, 17.0), 4326)::geography)
       = public.country_code_at(ST_SetSRID(ST_MakePoint(-92.0, 17.0), 4326)::geography),
    'overlap: one deterministic country';

  -- INSERT fills it, and a client-supplied value is not kept.
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status, country_code)
  VALUES (u, now(), mx, 'synced', 'ZZ') RETURNING id INTO obs_id;
  SELECT country_code INTO cc FROM public.observations WHERE id = obs_id;
  ASSERT cc = 'MX', format('insert inside MX stores MX (client sent ZZ), got %s', cc);

  -- Moving the location recomputes it, including to NULL.
  UPDATE public.observations SET location = gt WHERE id = obs_id;
  SELECT country_code INTO cc FROM public.observations WHERE id = obs_id;
  ASSERT cc = 'GT', format('moved into GT, got %s', cc);
  UPDATE public.observations SET location = sea WHERE id = obs_id;
  SELECT country_code INTO cc FROM public.observations WHERE id = obs_id;
  ASSERT cc IS NULL, format('moved outside every coded place, got %s', cc);
  UPDATE public.observations SET location = NULL WHERE id = obs_id;
  SELECT country_code INTO cc FROM public.observations WHERE id = obs_id;
  ASSERT cc IS NULL, 'location cleared';

  -- Writing country_code alone is recomputed from the location.
  UPDATE public.observations SET location = mx WHERE id = obs_id;
  UPDATE public.observations SET country_code = 'GT' WHERE id = obs_id;
  SELECT country_code INTO cc FROM public.observations WHERE id = obs_id;
  ASSERT cc = 'MX', format('a direct country_code write is overridden, got %s', cc);

  -- Unrelated updates leave it (and last_material_edit_at) alone.
  SELECT last_material_edit_at INTO edited FROM public.observations WHERE id = obs_id;
  UPDATE public.observations SET notes = 'unrelated' WHERE id = obs_id;
  ASSERT (SELECT country_code = 'MX' AND last_material_edit_at IS NOT DISTINCT FROM edited
            FROM public.observations WHERE id = obs_id),
    'an unrelated update changes neither country_code nor last_material_edit_at';

  -- Every section-0 fixture row agrees with the rule.
  ASSERT NOT EXISTS (
    SELECT 1 FROM public.observations o
     WHERE o.observer_id::text LIKE 'ed9e0001-%'
       AND o.country_code IS DISTINCT FROM public.country_code_at(o.location)),
    'stored country_code = country_code_at(location) for every fixture row';
END $$;

-- The schema's backfill converges stored values: rows that predate the
-- trigger, rows coded by another rule, and codes whose place is gone.
-- (Trigger disabled to fake those rows.)
ALTER TABLE public.observations DISABLE TRIGGER fill_observation_country_code_trigger;
UPDATE public.observations SET country_code = NULL WHERE observer_id::text LIKE 'ed9e0001-%';
UPDATE public.observations SET country_code = 'GT'
 WHERE observer_id = 'ed9e0001-0000-0000-0000-000000000002';            -- old rule: wrong
UPDATE public.observations SET country_code = 'MX'
 WHERE observer_id = 'ed9e0001-0000-0000-0000-000000000003';            -- coded, but no place
ALTER TABLE public.observations ENABLE TRIGGER fill_observation_country_code_trigger;
UPDATE public.observations o
   SET country_code = c.code
  FROM (
    SELECT x.id, public.country_code_at(x.location) AS code
      FROM public.observations x
     WHERE x.location IS NOT NULL OR x.country_code IS NOT NULL
  ) c
 WHERE o.id = c.id
   AND o.country_code IS DISTINCT FROM c.code;
DO $$
BEGIN
  ASSERT NOT EXISTS (
    SELECT 1 FROM public.observations o
     WHERE o.observer_id::text LIKE 'ed9e0001-%'
       AND o.country_code IS DISTINCT FROM public.country_code_at(o.location)),
    'backfill converges every fixture row to the rule (NULL, wrong and orphaned codes)';
  ASSERT (SELECT count(*) FROM public.observations o
           WHERE o.observer_id::text LIKE 'ed9e0001-%' AND o.country_code IS NULL AND o.location IS NOT NULL) > 0,
    'rows in no coded place end NULL';
END $$;

-- A user-created place never counts, even after its owner relabels it.
DO $$
BEGIN
  UPDATE public.places SET place_type = 'protected_area', source = 'wdpa', country_code = 'GT'
   WHERE slug = 'efr-forged';
  ASSERT public.country_code_at(ST_SetSRID(ST_MakePoint(-100.0, 21.0), 4326)::geography) = 'MX',
    'user place relabelled as an imported GT area is still ignored';
END $$;

DO $$
BEGIN
  ASSERT NOT has_function_privilege('anon', 'public.country_code_at(geography)', 'EXECUTE'),
    'anon cannot call country_code_at';
  ASSERT has_function_privilege('authenticated', 'public.country_code_at(geography)', 'EXECUTE'),
    'authenticated (whose inserts fire the trigger) can';
END $$;

-- The badge predicate applies the rule as a set-based join; it must agree
-- with country_code_at() (the trigger's rule) on every threshold.
DO $$
DECLARE
  k int;
BEGIN
  FOR k IN 1..3 LOOP
    ASSERT (SELECT coalesce(array_agg(u ORDER BY u), '{}') FROM public.badge_eligible_country_diversity(k) u)
         = (SELECT coalesce(array_agg(observer_id ORDER BY observer_id), '{}') FROM (
              SELECT o.observer_id
                FROM public.observations o
               WHERE o.sync_status = 'synced' AND public.country_code_at(o.location) IS NOT NULL
               GROUP BY o.observer_id
              HAVING count(DISTINCT public.country_code_at(o.location)) >= k) t),
      format('badge predicate and country_code_at disagree at threshold %s', k);
  END LOOP;
END $$;

-- observations_country_code_check: a value that bypasses the trigger must
-- still be two upper-case letters (or NULL).
ALTER TABLE public.observations DISABLE TRIGGER fill_observation_country_code_trigger;
DO $$
DECLARE
  bad text;
  caught text;
BEGIN
  FOREACH bad IN ARRAY ARRAY['mx', 'GTM', 'M1', ''] LOOP
    caught := NULL;
    BEGIN
      UPDATE public.observations SET country_code = bad
       WHERE observer_id = 'ed9e0001-0000-0000-0000-000000000002';
    EXCEPTION WHEN check_violation THEN
      caught := SQLSTATE;
    END;
    ASSERT caught = '23514', format('CHECK rejects %L', bad);
  END LOOP;
END $$;
ALTER TABLE public.observations ENABLE TRIGGER fill_observation_country_code_trigger;

-- ────────────────────────────────────────────────────────────────────────────
-- kairos-fire records the one-time day-3 nudge as kind 'day3_nudge' before it
-- sends it. The kind CHECK once rejected that row (the error was ignored and
-- the nudge went out again every 15 minutes).
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  uid CONSTANT uuid := 'dddddddd-0000-0000-0000-000000000003';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (uid, 'day3@test.rastrum') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES (uid, 'day3_nudge_test') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.kairos_subscriptions (user_id, kind, opt_in, last_sent_at)
  VALUES (uid, 'day3_nudge', false, now())
  ON CONFLICT (user_id, kind) DO UPDATE SET last_sent_at = EXCLUDED.last_sent_at;
  ASSERT (SELECT count(*) FROM public.kairos_subscriptions WHERE user_id = uid AND kind = 'day3_nudge') = 1,
    'day3_nudge row should be accepted by kairos_subscriptions_kind_check';
  BEGIN
    INSERT INTO public.kairos_subscriptions (user_id, kind) VALUES (uid, 'not_a_kind');
    RAISE EXCEPTION 'kairos_subscriptions accepted an unknown kind';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- peer_norm_pct(): its OUT parameter `n` once made every bare `n` in the
-- function ambiguous (42702), so each call failed and the peer-norm bars
-- never showed. The client hides a bar when n < 50; the function returns n.
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  r record;
  i int;
BEGIN
  -- An empty view still runs the aggregate: this alone raised 42702 before.
  SELECT * INTO r FROM public.peer_norm_pct('license', 'MX', 'CC-BY-4.0');
  ASSERT r.n = 0 AND r.total = 0 AND r.pct = 0, 'empty license_norm should give zeros';
  SELECT * INTO r FROM public.peer_norm_pct('nonsense', NULL, 'x');
  ASSERT r.n = 0, 'unknown scope should give zeros';

  FOR i IN 1..3 LOOP
    INSERT INTO auth.users (id, email)
    VALUES (('ffffffff-0000-0000-0000-00000000000' || i)::uuid, 'peer' || i || '@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.users (id, username) VALUES (('ffffffff-0000-0000-0000-00000000000' || i)::uuid, 'peer_norm_' || i)
    ON CONFLICT (id) DO NOTHING;
    UPDATE public.users
       SET country_code = 'MX',
           profile_privacy = jsonb_build_object('profile', CASE WHEN i = 1 THEN 'private' ELSE 'public' END)
     WHERE id = ('ffffffff-0000-0000-0000-00000000000' || i)::uuid;
  END LOOP;
  REFRESH MATERIALIZED VIEW public.privacy_norm;

  SELECT * INTO r FROM public.peer_norm_pct('privacy:profile', 'mx', 'public');
  ASSERT r.n = 2 AND r.total = 3, format('privacy:profile MX public: expected 2/3, got %s/%s', r.n, r.total);
  ASSERT r.pct = 66.7, format('expected 66.7%%, got %s', r.pct);
END $$;

-- digest_recipients(): email on, the weekly-digest email toggle not off,
-- away for a week (has observed, saved nothing in the last 7 days, read from
-- observations.created_at), not suspended. It returns last_digest_sent_at,
-- which the function's claim compares against.
DO $$
DECLARE
  n int;
  sent timestamptz;
  ids uuid[];
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('dddddddd-0000-0000-0000-000000000001', 'digest1@test.rastrum'),
    ('dddddddd-0000-0000-0000-000000000002', 'digest2@test.rastrum'),
    ('dddddddd-0000-0000-0000-000000000003', 'digest3@test.rastrum'),
    ('dddddddd-0000-0000-0000-000000000004', 'digest4@test.rastrum'),
    ('dddddddd-0000-0000-0000-000000000005', 'digest5@test.rastrum'),
    ('dddddddd-0000-0000-0000-000000000006', 'digest6@test.rastrum'),
    ('dddddddd-0000-0000-0000-000000000007', 'digest7@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('dddddddd-0000-0000-0000-000000000001', 'digest_away'),
    ('dddddddd-0000-0000-0000-000000000002', 'digest_toggled_off'),
    ('dddddddd-0000-0000-0000-000000000003', 'digest_email_off'),
    ('dddddddd-0000-0000-0000-000000000004', 'digest_active'),
    ('dddddddd-0000-0000-0000-000000000005', 'digest_suspended'),
    ('dddddddd-0000-0000-0000-000000000006', 'digest_never_observed'),
    ('dddddddd-0000-0000-0000-000000000007', 'digest_old_photo_today')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET email_notifications_enabled = true,
         notification_prefs = '{}'::jsonb, last_digest_sent_at = '2026-12-14 20:00+00',
         -- Nothing writes this column: the function must not need it.
         last_observation_at = NULL
   WHERE id::text LIKE 'dddddddd-%';
  -- Everyone but the one who never observed saved an observation 8 days ago.
  INSERT INTO public.observations (id, observer_id, observed_at, created_at, sync_status)
  SELECT gen_random_uuid(), u.id, now() - interval '8 days', now() - interval '8 days', 'synced'
    FROM public.users u
   WHERE u.id::text LIKE 'dddddddd-%' AND u.id <> 'dddddddd-0000-0000-0000-000000000006';
  -- Opted out: the weekly-digest toggle off, or email off altogether.
  UPDATE public.users SET notification_prefs = '{"email":{"weekly_digest":false}}'::jsonb WHERE id = 'dddddddd-0000-0000-0000-000000000002';
  UPDATE public.users SET email_notifications_enabled = false WHERE id = 'dddddddd-0000-0000-0000-000000000003';
  -- Active: saved one yesterday.
  INSERT INTO public.observations (id, observer_id, observed_at, created_at, sync_status)
  VALUES (gen_random_uuid(), 'dddddddd-0000-0000-0000-000000000004', now() - interval '1 day', now() - interval '1 day', 'synced');
  -- Active too: uploaded an old photo today (taken a year ago).
  INSERT INTO public.observations (id, observer_id, observed_at, created_at, sync_status)
  VALUES (gen_random_uuid(), 'dddddddd-0000-0000-0000-000000000007', now() - interval '1 year', now(), 'synced');
  -- Suspended.
  INSERT INTO public.user_bans (user_id, reason) VALUES ('dddddddd-0000-0000-0000-000000000005', 'test');

  SELECT array_agg(id ORDER BY id) INTO ids FROM public.digest_recipients() WHERE id::text LIKE 'dddddddd-%';
  ASSERT ids = ARRAY['dddddddd-0000-0000-0000-000000000001'::uuid],
    format('digest_recipients: expected only the member away for 8 days, got %s', ids);
  SELECT last_digest_sent_at INTO sent FROM public.digest_recipients() WHERE id = 'dddddddd-0000-0000-0000-000000000001';
  ASSERT sent = '2026-12-14 20:00+00'::timestamptz, 'digest_recipients returns last_digest_sent_at';

  -- A lifted suspension (revoked) or one that expired no longer holds the email back.
  UPDATE public.user_bans SET revoked_at = now() WHERE user_id = 'dddddddd-0000-0000-0000-000000000005';
  SELECT count(*) INTO n FROM public.digest_recipients() WHERE id = 'dddddddd-0000-0000-0000-000000000005';
  ASSERT n = 1, 'digest_recipients: a lifted suspension still excluded the member';

  -- It returns email addresses: never callable by signed-in users or anon
  -- (the CI stub sets Supabase's default EXECUTE grants to both).
  ASSERT NOT has_function_privilege('authenticated', 'public.digest_recipients()', 'EXECUTE'), 'authenticated must not execute digest_recipients';
  ASSERT NOT has_function_privilege('anon', 'public.digest_recipients()', 'EXECUTE'), 'anon must not execute digest_recipients';
  ASSERT NOT has_function_privilege('public', 'public.digest_recipients()', 'EXECUTE'), 'PUBLIC must not execute digest_recipients';

  -- An explicit true is on too.
  UPDATE public.users SET notification_prefs = '{"email":{"weekly_digest":true}}'::jsonb WHERE id = 'dddddddd-0000-0000-0000-000000000002';
  SELECT count(*) INTO n FROM public.digest_recipients() WHERE id = 'dddddddd-0000-0000-0000-000000000002';
  ASSERT n = 1, 'digest_recipients: weekly_digest=true should be included';
END $$;

-- digest_unsubscribe(): turns off only the weekly-digest email toggle,
-- keeping every other preference; false for an unknown user.
DO $$
DECLARE
  p jsonb;
BEGIN
  UPDATE public.users SET notification_prefs = '{"push":{"streak_reminder":false},"email":{"badge_unlock":true}}'::jsonb
   WHERE id = 'dddddddd-0000-0000-0000-000000000001';
  ASSERT public.digest_unsubscribe('dddddddd-0000-0000-0000-000000000001') = true, 'digest_unsubscribe should report the update';
  SELECT notification_prefs INTO p FROM public.users WHERE id = 'dddddddd-0000-0000-0000-000000000001';
  ASSERT p = '{"push":{"streak_reminder":false},"email":{"badge_unlock":true,"weekly_digest":false}}'::jsonb,
    format('digest_unsubscribe changed more than the toggle: %s', p);
  -- Then digest_recipients leaves them out.
  ASSERT NOT EXISTS (SELECT 1 FROM public.digest_recipients() WHERE id = 'dddddddd-0000-0000-0000-000000000001'),
    'an unsubscribed user must not be a digest recipient';
  -- A non-object "email" value is replaced, not an error.
  UPDATE public.users SET notification_prefs = '{"email":"x"}'::jsonb WHERE id = 'dddddddd-0000-0000-0000-000000000003';
  PERFORM public.digest_unsubscribe('dddddddd-0000-0000-0000-000000000003');
  SELECT notification_prefs INTO p FROM public.users WHERE id = 'dddddddd-0000-0000-0000-000000000003';
  ASSERT p = '{"email":{"weekly_digest":false}}'::jsonb, format('unexpected prefs %s', p);
  ASSERT public.digest_unsubscribe('dddddddd-0000-0000-0000-00000000ffff') = false, 'unknown user: false';
  -- Not callable by signed-in users or anon.
  ASSERT NOT has_function_privilege('authenticated', 'public.digest_unsubscribe(uuid)', 'EXECUTE'), 'authenticated must not execute digest_unsubscribe';
  ASSERT NOT has_function_privilege('anon', 'public.digest_unsubscribe(uuid)', 'EXECUTE'), 'anon must not execute digest_unsubscribe';
END $$;

-- digest_followee_observations(): accepted follows only, public rows only,
-- the followee's observations/activity_feed facets for this recipient, and
-- the display name only where real_name allows it.
DO $$
DECLARE
  me constant uuid := 'dddddddd-0000-0000-0000-000000000001';
  tx uuid;
  names text[];
  who text[];
BEGIN
  INSERT INTO public.taxa (scientific_name) VALUES ('Digestus testus') RETURNING id INTO tx;
  INSERT INTO auth.users (id, email) VALUES
    ('eeeeeeee-0000-0000-0000-000000000001', 'f1@test.rastrum'),
    ('eeeeeeee-0000-0000-0000-000000000002', 'f2@test.rastrum'),
    ('eeeeeeee-0000-0000-0000-000000000003', 'f3@test.rastrum'),
    ('eeeeeeee-0000-0000-0000-000000000004', 'f4@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    ('eeeeeeee-0000-0000-0000-000000000001', 'followee_open', 'Open Name'),
    ('eeeeeeee-0000-0000-0000-000000000002', 'followee_closed_obs', 'Closed Obs'),
    ('eeeeeeee-0000-0000-0000-000000000003', 'followee_no_name', 'Hidden Name'),
    ('eeeeeeee-0000-0000-0000-000000000004', 'followee_pending', 'Pending Name')
  ON CONFLICT (id) DO NOTHING;
  -- The auth.users trigger may have created these rows with generated names.
  UPDATE public.users u SET username = v.un, display_name = v.dn
    FROM (VALUES ('eeeeeeee-0000-0000-0000-000000000001'::uuid, 'followee_open', 'Open Name'),
                 ('eeeeeeee-0000-0000-0000-000000000002'::uuid, 'followee_closed_obs', 'Closed Obs'),
                 ('eeeeeeee-0000-0000-0000-000000000003'::uuid, 'followee_no_name', 'Hidden Name'),
                 ('eeeeeeee-0000-0000-0000-000000000004'::uuid, 'followee_pending', 'Pending Name')) v(id, un, dn)
   WHERE u.id = v.id;
  UPDATE public.users SET profile_privacy = '{"observations":"public","activity_feed":"public","real_name":"public"}'::jsonb
   WHERE id::text LIKE 'eeeeeeee-%';
  UPDATE public.users SET profile_privacy = profile_privacy || '{"observations":"private"}'::jsonb
   WHERE id = 'eeeeeeee-0000-0000-0000-000000000002';
  UPDATE public.users SET profile_privacy = profile_privacy || '{"real_name":"private"}'::jsonb
   WHERE id = 'eeeeeeee-0000-0000-0000-000000000003';
  INSERT INTO public.follows (follower_id, followee_id, status) VALUES
    (me, 'eeeeeeee-0000-0000-0000-000000000001', 'accepted'),
    (me, 'eeeeeeee-0000-0000-0000-000000000002', 'accepted'),
    (me, 'eeeeeeee-0000-0000-0000-000000000003', 'accepted'),
    (me, 'eeeeeeee-0000-0000-0000-000000000004', 'pending')
  ON CONFLICT DO NOTHING;
  INSERT INTO public.observations (observer_id, observed_at, sync_status, primary_taxon_id, hidden) VALUES
    ('eeeeeeee-0000-0000-0000-000000000001', now() - interval '1 day', 'synced', tx, false),
    ('eeeeeeee-0000-0000-0000-000000000001', now(), 'synced', tx, true),            -- hidden
    ('eeeeeeee-0000-0000-0000-000000000002', now(), 'synced', tx, false),           -- facet private
    ('eeeeeeee-0000-0000-0000-000000000003', now() - interval '2 days', 'synced', tx, false),
    ('eeeeeeee-0000-0000-0000-000000000004', now(), 'synced', tx, false);           -- follow pending

  SELECT array_agg(scientific_name ORDER BY observed_at DESC), array_agg(observer_name ORDER BY observed_at DESC)
    INTO names, who FROM public.digest_followee_observations(me, 10);
  ASSERT who = ARRAY['Open Name', 'followee_no_name'],
    format('digest_followee_observations: expected the open followee then the no-name one (username), got %s', who);
  ASSERT names = ARRAY['Digestus testus', 'Digestus testus'], format('unexpected names %s', names);
  ASSERT (SELECT count(*) FROM public.digest_followee_observations(me, 1)) = 1, 'p_limit is honoured';
  -- A block in either direction hides the followee.
  INSERT INTO public.blocks (blocker_id, blocked_id) VALUES ('eeeeeeee-0000-0000-0000-000000000001', me);
  ASSERT NOT EXISTS (SELECT 1 FROM public.digest_followee_observations(me, 10) WHERE observer_name = 'Open Name'),
    'a followee who blocked the recipient must not appear';
  DELETE FROM public.blocks WHERE blocker_id = 'eeeeeeee-0000-0000-0000-000000000001';
  INSERT INTO public.blocks (blocker_id, blocked_id) VALUES (me, 'eeeeeeee-0000-0000-0000-000000000003');
  ASSERT NOT EXISTS (SELECT 1 FROM public.digest_followee_observations(me, 10) WHERE observer_name = 'followee_no_name'),
    'a followee the recipient blocked must not appear';
  ASSERT NOT has_function_privilege('authenticated', 'public.digest_followee_observations(uuid,integer)', 'EXECUTE'),
    'authenticated must not execute digest_followee_observations';
  ASSERT NOT has_function_privilege('anon', 'public.digest_followee_observations(uuid,integer)', 'EXECUTE'),
    'anon must not execute digest_followee_observations';
END $$;

-- The weekly digest ships off.
DO $$
BEGIN
  ASSERT (SELECT value FROM public.app_feature_flags WHERE key = 'weeklyDigest') = false,
    'weeklyDigest flag must be seeded off';
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- Badge predicates for the rest of the seeded catalogue (award-badges).
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  u_obs   CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000001';
  u_val   CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000002';
  u_tz    CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000003';
  u_utc   CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000004';
  u_badtz CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000005';
  u_live  CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000006';
  u_sol_night CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000007';
  u_noloc     CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000008';
  u_mid_tz    CONSTANT uuid := 'bd9e0001-0000-0000-0000-000000000009';
  u_mid_sol   CONSTANT uuid := 'bd9e0001-0000-0000-0000-00000000000a';
  u_mid_noon  CONSTANT uuid := 'bd9e0001-0000-0000-0000-00000000000b';
  u_mid_badtz CONSTANT uuid := 'bd9e0001-0000-0000-0000-00000000000c';
  u_mid_noloc CONSTANT uuid := 'bd9e0001-0000-0000-0000-00000000000d';
  day0 timestamptz := date_trunc('day', now()) - interval '3 days';
  mx geography := ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326);
  t_nom   uuid; t_end uuid; t_plain uuid;
  o_a uuid := 'bd9e0002-0000-0000-0000-000000000001';
  o_b uuid := 'bd9e0002-0000-0000-0000-000000000002';
  o_c uuid := 'bd9e0002-0000-0000-0000-000000000003';
  o_ev1 uuid := 'bd9e0002-0000-0000-0000-000000000004';
  o_ev2 uuid := 'bd9e0002-0000-0000-0000-000000000005';
  o_ev3 uuid := 'bd9e0002-0000-0000-0000-000000000006';
  o_live uuid := 'bd9e0002-0000-0000-0000-000000000007';
  i int;
  night timestamptz := date_trunc('day', now()) - interval '2 days' + interval '23 hours';
  inside geography := ST_SetSRID(ST_MakePoint(-50.0, -50.0), 4326);
  in_mine CONSTANT text := 'bd9e0001-%';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_obs, 'bdg-obs@test.rastrum'), (u_val, 'bdg-val@test.rastrum'), (u_tz, 'bdg-tz@test.rastrum'),
    (u_utc, 'bdg-utc@test.rastrum'), (u_badtz, 'bdg-badtz@test.rastrum'), (u_live, 'bdg-live@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET timezone = 'America/Mexico_City' WHERE id = u_tz;
  UPDATE public.users SET timezone = NULL WHERE id = u_utc;
  UPDATE public.users SET timezone = 'Nowhere/Not_A_Zone' WHERE id = u_badtz;

  INSERT INTO public.taxa (scientific_name, kingdom, nom059_status) VALUES ('Bdgtest nomus', 'Animalia', 'P') RETURNING id INTO t_nom;
  INSERT INTO public.taxa (scientific_name, kingdom, is_endemic_mexico) VALUES ('Bdgtest endemicus', 'Plantae', true) RETURNING id INTO t_end;
  INSERT INTO public.taxa (scientific_name, kingdom) VALUES ('Bdgtest plainus', 'Plantae') RETURNING id INTO t_plain;

  -- u_obs: five cloud-forest observations, one scat, a pending nest, a
  -- NOM-059 taxon and a Mexican endemic.
  FOR i IN 1..5 LOOP
    INSERT INTO public.observations (observer_id, observed_at, location, sync_status, habitat)
    VALUES (u_obs, now() - interval '30 days', ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'synced', 'cloud_forest');
  END LOOP;
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, evidence_type)
  VALUES (o_a, u_obs, now() - interval '30 days', ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'synced', 'scat'),
         (o_b, u_obs, now() - interval '30 days', ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'synced', 'direct_sighting');
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status, evidence_type)
  VALUES (u_obs, now() - interval '30 days', ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'pending', 'nest');
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary)
  VALUES (o_a, t_nom, 'Bdgtest nomus', 0.9, 'human', true),
         (o_b, t_end, 'Bdgtest endemicus', 0.9, 'human', true);

  -- u_val suggests on two of u_obs's observations (its own is refused by a trigger).
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES (o_c, u_val, now() - interval '30 days', ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'synced');
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by)
  VALUES (o_a, t_plain, 'Bdgtest plainus', 0.5, 'human', false, u_val),
         (o_b, t_plain, 'Bdgtest plainus', 0.5, 'human', false, u_val);

  -- Followers of u_obs: one accepted, one pending.
  INSERT INTO public.follows (follower_id, followee_id, status) VALUES (u_val, u_obs, 'accepted'), (u_tz, u_obs, 'pending');

  INSERT INTO auth.users (id, email) VALUES
    (u_sol_night, 'bdg-solnight@test.rastrum'), (u_noloc, 'bdg-noloc@test.rastrum'),
    (u_mid_tz, 'bdg-midtz@test.rastrum'), (u_mid_sol, 'bdg-midsol@test.rastrum'),
    (u_mid_noon, 'bdg-midnoon@test.rastrum'), (u_mid_badtz, 'bdg-midbadtz@test.rastrum'),
    (u_mid_noloc, 'bdg-midnoloc@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET timezone = NULL WHERE id IN (u_sol_night, u_noloc, u_mid_sol, u_mid_noon, u_mid_noloc);
  UPDATE public.users SET timezone = 'America/Mexico_City' WHERE id = u_mid_tz;
  UPDATE public.users SET timezone = 'Nowhere/Not_A_Zone' WHERE id = u_mid_badtz;
  FOR i IN 1..2 LOOP
    INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
      (u_sol_night, day0 + interval '3 hours', mx, 'synced'),     -- 20:24 solar: night
      (u_utc,       day0 + interval '20 hours', mx, 'synced'),    -- 13:24 solar: day
      (u_noloc,     day0 + interval '3 hours', NULL, 'synced');   -- no zone, no location
  END LOOP;
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (u_mid_tz,    day0 + interval '7 hours', mx, 'synced'),       -- 01:00 Mexico City
    (u_mid_sol,   day0 + interval '8 hours', mx, 'synced'),       -- 01:24 solar
    (u_mid_noon,  day0 + interval '2 hours', mx, 'synced'),       -- 19:24 solar (00-04 UTC)
    (u_mid_badtz, day0 + interval '8 hours', mx, 'synced'),       -- unknown zone: 01:24 solar
    (u_mid_noloc, day0 + interval '2 hours', NULL, 'synced');     -- no zone, no location

  -- Two observations at 23:00 UTC each: 17:00 in Mexico City, 16:24 solar at -99.
  FOR i IN 1..2 LOOP
    INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
      (u_tz,    night, ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'synced'),
      (u_utc,   night, ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'synced'),
      (u_badtz, night, ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'synced');
  END LOOP;

  -- A BioBlitz that ended yesterday around (-50,-50): u_obs two research-grade
  -- observations in it, u_val one plain one, u_tz one outside its window.
  -- A running BioBlitz elsewhere with u_live in it.
  INSERT INTO public.events (slug, name, starts_at, ends_at, region_geojson, kind) VALUES
    ('bdg-ended', 'Ended', now() - interval '3 days', now() - interval '1 day',
     ST_GeogFromText('POLYGON((-50.1 -50.1,-49.9 -50.1,-49.9 -49.9,-50.1 -49.9,-50.1 -50.1))'), 'bioblitz'),
    ('bdg-live', 'Live', now() - interval '1 day', now() + interval '1 day',
     ST_GeogFromText('POLYGON((-40.1 -40.1,-39.9 -40.1,-39.9 -39.9,-40.1 -39.9,-40.1 -40.1))'), 'bioblitz');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    (o_ev1, u_obs, now() - interval '2 days', inside, 'synced'),
    (o_ev2, u_obs, now() - interval '2 days', inside, 'synced'),
    (o_ev3, u_val, now() - interval '2 days', inside, 'synced');
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (u_tz,   now() - interval '10 days', inside, 'synced');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    (o_live, u_live, now() - interval '1 hour', ST_SetSRID(ST_MakePoint(-40.0, -40.0), 4326), 'synced');
  -- Eight more participants in the ended event, one research-grade
  -- observation each: ten in all, so the top 10 % is one person (u_obs).
  FOR i IN 1..8 LOOP
    INSERT INTO auth.users (id, email) VALUES
      (('bd9e0003-0000-0000-0000-00000000000' || i)::uuid, 'bdg-crowd' || i || '@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
      (('bd9e0004-0000-0000-0000-00000000000' || i)::uuid, ('bd9e0003-0000-0000-0000-00000000000' || i)::uuid,
       now() - interval '2 days', inside, 'synced');
    INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, is_research_grade)
    VALUES (('bd9e0004-0000-0000-0000-00000000000' || i)::uuid, t_plain, 'Bdgtest plainus', 0.9, 'human', true, true);
  END LOOP;
  -- A BioBlitz that ended 10 days ago, with an observation uploaded now and
  -- dated inside it (backdated after the 7-day upload grace): not a participant.
  INSERT INTO public.events (slug, name, starts_at, ends_at, region_geojson, kind) VALUES
    ('bdg-old', 'Old', now() - interval '12 days', now() - interval '10 days',
     ST_GeogFromText('POLYGON((-20.1 -20.1,-19.9 -20.1,-19.9 -19.9,-20.1 -19.9,-20.1 -20.1))'), 'bioblitz');
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (u_badtz, now() - interval '11 days', ST_SetSRID(ST_MakePoint(-20.0, -20.0), 4326), 'synced');
  -- A hidden burrow observation (moderated): earns nothing.
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status, evidence_type, hidden) VALUES
    (u_utc, now() - interval '30 days', ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326), 'synced', 'burrow', true);
  -- An ended BioBlitz whose only participant has no research-grade observation.
  INSERT INTO public.events (slug, name, starts_at, ends_at, region_geojson, kind) VALUES
    ('bdg-zero', 'Zero', now() - interval '3 days', now() - interval '1 day',
     ST_GeogFromText('POLYGON((-30.1 -30.1,-29.9 -30.1,-29.9 -29.9,-30.1 -29.9,-30.1 -30.1))'), 'bioblitz');
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (u_utc, now() - interval '2 days', ST_SetSRID(ST_MakePoint(-30.0, -30.0), 4326), 'synced');

  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, is_research_grade)
  VALUES (o_ev1, t_plain, 'Bdgtest plainus', 0.9, 'human', true, true),
         (o_ev2, t_plain, 'Bdgtest plainus', 0.9, 'human', true, true),
         (o_ev3, t_plain, 'Bdgtest plainus', 0.9, 'human', true, false),
         (o_live, t_plain, 'Bdgtest plainus', 0.9, 'human', true, true);

  ASSERT (SELECT array_agg(u ORDER BY u) FROM public.badge_eligible_nom059_any() u WHERE u::text LIKE in_mine) = ARRAY[u_obs],
    'nom059_any: the observer of a NOM-059 taxon';
  ASSERT (SELECT array_agg(u ORDER BY u) FROM public.badge_eligible_endemic_mx() u WHERE u::text LIKE in_mine) = ARRAY[u_obs],
    'endemic_mx: the observer of a Mexican endemic';
  ASSERT (SELECT array_agg(u) FROM public.badge_eligible_habitat_count('cloud_forest', 5) u WHERE u::text LIKE in_mine) = ARRAY[u_obs],
    'habitat_count: five cloud-forest observations reach 5';
  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_habitat_count('cloud_forest', 6) u WHERE u::text LIKE in_mine),
    'habitat_count: five do not reach 6';
  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_habitat_count('desert', 1) u WHERE u::text LIKE in_mine),
    'habitat_count: another habitat does not count';
  ASSERT (SELECT array_agg(u) FROM public.badge_eligible_evidence_first('scat') u WHERE u::text LIKE in_mine) = ARRAY[u_obs],
    'evidence_first: a synced scat observation';
  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_evidence_first('nest') u WHERE u::text LIKE in_mine),
    'evidence_first: an unsynced observation does not count';
  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_evidence_first('burrow') u WHERE u::text LIKE in_mine),
    'evidence_first: a hidden observation does not count';
  ASSERT (SELECT array_agg(u) FROM public.badge_eligible_validation_given(2) u WHERE u::text LIKE in_mine) = ARRAY[u_val],
    'validation_given: two other people''s observations reach 2';
  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_validation_given(3) u WHERE u::text LIKE in_mine),
    'validation_given: two do not reach 3';
  ASSERT (SELECT array_agg(u) FROM public.badge_eligible_follower_count(1) u WHERE u::text LIKE in_mine) = ARRAY[u_obs],
    'follower_count: one accepted follower';
  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_follower_count(2) u WHERE u::text LIKE in_mine),
    'follower_count: a pending follow does not count';
  -- Night and midnight are local: the user's zone when Postgres knows it,
  -- else solar time at the observation's longitude (-99: UTC - 6 h 36 min).
  ASSERT (SELECT array_agg(u ORDER BY u) FROM public.badge_eligible_night_count(2) u
           WHERE u IN (u_tz, u_utc, u_badtz, u_sol_night, u_noloc))
       = ARRAY[u_sol_night],
    'night_count: 03:00 UTC at Mexico''s longitude is night (20:24 solar); 20:00 or 23:00 UTC there is not, nor in the Mexico City zone; no zone and no location does not count';
  ASSERT (SELECT array_agg(u ORDER BY u) FROM public.badge_eligible_midnight_observation(NULL) u
           WHERE u IN (u_mid_tz, u_mid_sol, u_mid_noon, u_mid_badtz, u_mid_noloc))
       = ARRAY[u_mid_tz, u_mid_sol, u_mid_badtz],
    'midnight: 01:00 in the Mexico City zone, 01:24 solar (no zone or an unknown one) count; 02:00 UTC (19:24 solar) and no location do not';
  ASSERT (SELECT array_agg(u ORDER BY u) FROM public.badge_eligible_event_participation() u WHERE u::text LIKE in_mine)
       = ARRAY[u_obs, u_val, u_utc, u_live],
    'event_participation: in the area during the event; not outside its window, not backdated into an old one';
  ASSERT (SELECT array_agg(u) FROM public.badge_eligible_event_top_decile() u WHERE u::text LIKE 'bd9e000%') = ARRAY[u_obs],
    'event_top_decile: top 10 % (rounded up) of an ended event, with research-grade observations; not a running one';
  ASSERT (SELECT count(*) FROM public.badge_eligible_event_participation() u WHERE u::text LIKE 'bd9e0003-%') = 8,
    'fixture: eight more participants';
END $$;

DO $$
DECLARE
  fn text;
  r  text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.badge_eligible_nom059_any()', 'public.badge_eligible_endemic_mx()',
    'public.badge_eligible_habitat_count(text,integer)', 'public.badge_eligible_evidence_first(text)',
    'public.badge_eligible_validation_given(integer)', 'public.badge_eligible_follower_count(integer)',
    'public.badge_eligible_night_count(integer)', 'public.badge_eligible_event_participation()',
    'public.badge_eligible_event_top_decile()'
  ] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      ASSERT NOT has_function_privilege(r, fn, 'EXECUTE'), format('%s must not be executable by %s', fn, r);
    END LOOP;
    ASSERT has_function_privilege('service_role', fn, 'EXECUTE'), format('%s must be executable by service_role', fn);
  END LOOP;
END $$;


-- ────────────────────────────────────────────────────────────────────────────
-- kairos_last_points (kairos-fire): one latest located observation per user,
-- service_role only.
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  a CONSTANT uuid := 'ed9e0003-0000-0000-0000-000000000001';
  b CONSTANT uuid := 'ed9e0003-0000-0000-0000-000000000002';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (a, 'klp-a@test.rastrum'), (b, 'klp-b@test.rastrum') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (a, 'efr_klp_a', 'A'), (b, 'efr_klp_b', 'B') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (a, '2026-01-01', ST_SetSRID(ST_MakePoint(-99, 19), 4326), 'synced'),
    (a, '2026-02-01', ST_SetSRID(ST_MakePoint(-103, 20), 4326), 'synced'),
    (a, '2026-03-01', NULL, 'synced'),
    (b, '2026-01-01', NULL, 'synced');
  ASSERT (SELECT count(*) FROM public.kairos_last_points(ARRAY[a, b])) = 1, 'one row per user with a location';
  ASSERT (SELECT ST_X(location::geometry) FROM public.kairos_last_points(ARRAY[a, b])) = -103, 'the latest located observation';
  ASSERT NOT has_function_privilege('anon', 'public.kairos_last_points(uuid[])', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.kairos_last_points(uuid[])', 'EXECUTE');
  ASSERT has_function_privilege('service_role', 'public.kairos_last_points(uuid[])', 'EXECUTE');
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- environment_backfill_queue (enrich-environment nightly batch): missing moon
-- or weather, synced only, least-tried then oldest, out after 5 attempts,
-- service_role only.
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  u CONSTANT uuid := 'ed9e0002-0000-0000-0000-000000000001';
  got uuid[];
BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'envq@test.rastrum') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (u, 'efr_envq', 'Env queue') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('ed9e0002-0000-0000-0000-0000000000a1', u, '1901-01-03', ST_SetSRID(ST_MakePoint(-99, 19), 4326), 'synced'),
    ('ed9e0002-0000-0000-0000-0000000000a2', u, '1901-01-01', ST_SetSRID(ST_MakePoint(-99, 19), 4326), 'synced'),
    ('ed9e0002-0000-0000-0000-0000000000a3', u, '1900-06-01', ST_SetSRID(ST_MakePoint(-99, 19), 4326), 'synced'),
    ('ed9e0002-0000-0000-0000-0000000000a4', u, '1900-01-01', ST_SetSRID(ST_MakePoint(-99, 19), 4326), 'synced'),
    ('ed9e0002-0000-0000-0000-0000000000a5', u, '1900-01-01', ST_SetSRID(ST_MakePoint(-99, 19), 4326), 'pending'),
    ('ed9e0002-0000-0000-0000-0000000000a6', u, '1900-01-01', ST_SetSRID(ST_MakePoint(-99, 19), 4326), 'synced');
  UPDATE public.observations SET moon_phase = 'full', precipitation_24h_mm = 1
   WHERE id = 'ed9e0002-0000-0000-0000-0000000000a6';
  -- Earlier fixtures are complete for this check (rolled back at the end).
  UPDATE public.observations SET moon_phase = 'new', temp_celsius = 1 WHERE observer_id <> u;
  INSERT INTO public.environment_enrichment_attempts (observation_id, attempts, last_outcome) VALUES
    ('ed9e0002-0000-0000-0000-0000000000a3', 1, 'no_weather'),
    ('ed9e0002-0000-0000-0000-0000000000a4', 5, 'weather_failed');

  SELECT array_agg(q.id ORDER BY ord) INTO got
    FROM (SELECT id, row_number() OVER () AS ord FROM public.environment_backfill_queue(50)) q
   WHERE q.id::text LIKE 'ed9e0002-%';
  ASSERT (SELECT count(*) FROM public.environment_backfill_queue(50)) = 3, 'queue holds rows it should not';
  ASSERT got = ARRAY['ed9e0002-0000-0000-0000-0000000000a2', 'ed9e0002-0000-0000-0000-0000000000a1',
                     'ed9e0002-0000-0000-0000-0000000000a3']::uuid[],
    format('queue order/exclusions wrong: %s', got);
  ASSERT (SELECT count(*) FROM public.environment_backfill_queue(500)) <= 50, 'queue returns more than 50';
  -- A material edit after the last attempt starts the count again.
  UPDATE public.observations SET last_material_edit_at = now() + interval '1 minute'
   WHERE id = 'ed9e0002-0000-0000-0000-0000000000a4';
  ASSERT (SELECT attempts FROM public.environment_backfill_queue(50)
           WHERE id = 'ed9e0002-0000-0000-0000-0000000000a4') = 0, 'an edited row is not retried';
  ASSERT NOT has_function_privilege('anon', 'public.environment_backfill_queue(integer)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.environment_backfill_queue(integer)', 'EXECUTE');
  ASSERT has_function_privilege('service_role', 'public.environment_backfill_queue(integer)', 'EXECUTE');
  ASSERT NOT has_table_privilege('authenticated', 'public.environment_enrichment_attempts', 'SELECT');
  ASSERT NOT has_table_privilege('anon', 'public.environment_enrichment_attempts', 'SELECT');
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- 5. badge_eligible_birthday_observation (award-badges, Birthday Naturalist
--    #869): birthday month and day equal today in the user's timezone, and a
--    synced observation dated today in that timezone. Kiritimati (UTC+14) and
--    Pago Pago (UTC-11) are 25 h apart, so their dates never match: a
--    birthday set to Kiritimati's date is today only for the Kiritimati user.
--    Birthdays use 2000, a leap year, so 29 February can be built.
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  u_kiri    CONSTANT uuid := 'ed9e0005-0000-0000-0000-000000000001';
  u_pago    CONSTANT uuid := 'ed9e0005-0000-0000-0000-000000000002';
  u_pending CONSTANT uuid := 'ed9e0005-0000-0000-0000-000000000003';
  u_noday   CONSTANT uuid := 'ed9e0005-0000-0000-0000-000000000004';
  u_late    CONSTANT uuid := 'ed9e0005-0000-0000-0000-000000000005';
  u_none    CONSTANT uuid := 'ed9e0005-0000-0000-0000-000000000006';
  u_month   CONSTANT uuid := 'ed9e0005-0000-0000-0000-000000000007';
  kiri_today CONSTANT date := (now() AT TIME ZONE 'Pacific/Kiritimati')::date;
  got uuid[];
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_kiri, 'bd-kiri@test.rastrum'), (u_pago, 'bd-pago@test.rastrum'),
    (u_pending, 'bd-pending@test.rastrum'), (u_noday, 'bd-noday@test.rastrum'),
    (u_late, 'bd-late@test.rastrum'), (u_none, 'bd-none@test.rastrum'),
    (u_month, 'bd-month@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, birthday, timezone) VALUES
    (u_kiri,    'bd_kiri',    make_date(2000, extract(month FROM kiri_today)::int, extract(day FROM kiri_today)::int), 'Pacific/Kiritimati'),
    (u_pago,    'bd_pago',    make_date(2000, extract(month FROM kiri_today)::int, extract(day FROM kiri_today)::int), 'Pacific/Pago_Pago'),
    (u_pending, 'bd_pending', make_date(2000, extract(month FROM kiri_today)::int, extract(day FROM kiri_today)::int), 'Pacific/Kiritimati'),
    (u_noday,   'bd_noday',   NULL,                                                                                  'Pacific/Kiritimati'),
    (u_late,    'bd_late',    make_date(2000, extract(month FROM kiri_today)::int, extract(day FROM kiri_today)::int), 'Pacific/Kiritimati'),
    (u_none,    'bd_none',    make_date(2000, extract(month FROM kiri_today)::int, extract(day FROM kiri_today)::int), 'Pacific/Kiritimati'),
    -- Same day, another month (January or March: both have 31 days).
    (u_month,   'bd_month',   make_date(2000, CASE WHEN extract(month FROM kiri_today) = 1 THEN 3 ELSE 1 END, extract(day FROM kiri_today)::int), 'Pacific/Kiritimati')
  ON CONFLICT (id) DO UPDATE SET birthday = EXCLUDED.birthday, timezone = EXCLUDED.timezone;

  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (u_kiri,    now(), ST_SetSRID(ST_MakePoint(-157.4, 1.9), 4326), 'synced'),
    (u_pago,    now(), ST_SetSRID(ST_MakePoint(-170.7, -14.3), 4326), 'synced'),
    (u_pending, now(), ST_SetSRID(ST_MakePoint(-157.4, 1.9), 4326), 'pending'),
    (u_noday,   now(), ST_SetSRID(ST_MakePoint(-157.4, 1.9), 4326), 'synced'),
    (u_late,    now() - interval '2 days', ST_SetSRID(ST_MakePoint(-157.4, 1.9), 4326), 'synced'),
    (u_month,   now(), ST_SetSRID(ST_MakePoint(-157.4, 1.9), 4326), 'synced');

  SELECT array_agg(u ORDER BY u) INTO got
    FROM public.badge_eligible_birthday_observation() u
   WHERE u::text LIKE 'ed9e0005-%';
  ASSERT got = ARRAY[u_kiri],
    format('birthday_observation: only the user whose birthday is today in their own timezone, with a synced sighting today there; got %s', got);

  ASSERT (SELECT array_agg(u) FROM public.badge_eligible_birthday_observation(u_kiri) u) = ARRAY[u_kiri],
    'birthday_observation(p_user_id): the user asked about, when eligible';
  ASSERT NOT EXISTS (SELECT 1 FROM public.badge_eligible_birthday_observation(u_pago)),
    'birthday_observation(p_user_id): nobody, when that user is not eligible';

  ASSERT NOT has_function_privilege('anon', 'public.badge_eligible_birthday_observation(uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.badge_eligible_birthday_observation(uuid)', 'EXECUTE'),
    'birthday_observation: not callable by clients (it reads private birthdays)';
END $$;

ROLLBACK;

\echo 'edge-function-rpcs.sql: all assertions passed'
