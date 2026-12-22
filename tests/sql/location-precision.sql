-- tests/sql/location-precision.sql
--
-- Approximate by default (about 1 km): the one-time backfill of existing
-- observations, project links (D2) and automatic place cells. Runs in one
-- transaction, rolled back. Role switches follow the ROLE GUARD rule (see
-- tests/sql/rls.sql).

BEGIN;

DO $$
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('a6000000-0000-0000-0000-0000000000a1', 'lpb-owner@example.test'),
    ('a6000000-0000-0000-0000-0000000000b2', 'lpb-member@example.test'),
    ('a6000000-0000-0000-0000-0000000000c3', 'lpb-admin@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('a6000000-0000-0000-0000-0000000000a1', 'lpb_owner'), ('a6000000-0000-0000-0000-0000000000b2', 'lpb_member'),
    ('a6000000-0000-0000-0000-0000000000c3', 'lpb_admin')
  ON CONFLICT (id) DO NOTHING;
END $$;

-- ── Backfill ─────────────────────────────────────────────────────────────
-- Rows as they were before the change (written exact, the old default),
-- then the backfill as on its first apply.
DO $$
DECLARE
  n int;
  r record;
BEGIN
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested) VALUES
    ('a6000000-0000-0000-0001-000000000001', 'a6000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.10 19.40)', 'synced', 'none'),
    ('a6000000-0000-0000-0001-000000000002', 'a6000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.20 19.50)', 'synced', 'none'),
    ('a6000000-0000-0000-0001-000000000003', 'a6000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.30 19.60)', 'synced', '5km'),
    ('a6000000-0000-0000-0001-000000000004', 'a6000000-0000-0000-0000-0000000000a1', now(), NULL,                            'synced', NULL),
    -- Without a position, stored as none by an earlier apply.
    ('a6000000-0000-0000-0001-000000000005', 'a6000000-0000-0000-0000-0000000000a1', now(), NULL,                            'synced', 'none');
  -- An admin set #2 to exact on purpose: kept.
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, before, after, reason)
  VALUES ('a6000000-0000-0000-0000-0000000000c3', 'observation_obscure', 'observation', 'a6000000-0000-0000-0001-000000000002',
          '{"obscure_level":"5km"}', '{"obscure_level":"none","obscure_level_requested":"none"}', 'asked for exact');

  DELETE FROM public.location_default_backfill_run;
  n := public.location_default_backfill();
  IF n IS DISTINCT FROM (SELECT count(*)::int FROM public.observation_location_backfill b
                          JOIN public.observations o ON o.id = b.observation_id) THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-1]: reported % rows, recorded a different number', n;
  END IF;
  FOR r IN SELECT * FROM (VALUES
    ('a6000000-0000-0000-0001-000000000001'::uuid, '1km',  true),
    ('a6000000-0000-0000-0001-000000000002'::uuid, 'none', false),
    ('a6000000-0000-0000-0001-000000000003'::uuid, '5km',  false),
    ('a6000000-0000-0000-0001-000000000004'::uuid, 'none', false),
    ('a6000000-0000-0000-0001-000000000005'::uuid, 'none', true)
  ) v(id, level, recorded) LOOP
    IF (SELECT obscure_level FROM public.observations WHERE id = r.id) IS DISTINCT FROM r.level THEN
      RAISE EXCEPTION 'FAIL [lp-backfill-2]: % has level %, expected %', r.id,
        (SELECT obscure_level FROM public.observations WHERE id = r.id), r.level;
    END IF;
    IF EXISTS (SELECT 1 FROM public.observation_location_backfill WHERE observation_id = r.id) <> r.recorded THEN
      RAISE EXCEPTION 'FAIL [lp-backfill-3]: % recorded = %, expected %', r.id, NOT r.recorded, r.recorded;
    END IF;
  END LOOP;
  IF (SELECT obscure_level_requested FROM public.observations WHERE id = 'a6000000-0000-0000-0001-000000000005') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-7]: an old row without a position was not left not chosen';
  END IF;
  IF (SELECT previous_requested FROM public.observation_location_backfill
       WHERE observation_id = 'a6000000-0000-0000-0001-000000000001') <> 'none' THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-3]: the previous value is not recorded';
  END IF;
  -- The precise point is never changed.
  IF (SELECT ST_AsText(location) FROM public.observations WHERE id = 'a6000000-0000-0000-0001-000000000001') <> 'POINT(-99.1 19.4)' THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-4]: the precise point changed';
  END IF;
  -- It runs once: a later exact choice is not undone by another apply.
  UPDATE public.observations SET obscure_level = 'none' WHERE id = 'a6000000-0000-0000-0001-000000000001';
  IF public.location_default_backfill() IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-5]: the backfill ran a second time';
  END IF;
  IF (SELECT obscure_level FROM public.observations WHERE id = 'a6000000-0000-0000-0001-000000000001') <> 'none' THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-5]: a later exact choice was undone';
  END IF;
  -- The runbook's reversal puts back what was recorded.
  UPDATE public.observations SET obscure_level_requested = '1km' WHERE id = 'a6000000-0000-0000-0001-000000000001';
  UPDATE public.observations o SET obscure_level_requested = b.previous_requested
    FROM public.observation_location_backfill b
   WHERE b.observation_id = o.id
     AND (o.obscure_level_requested = '1km' OR (o.obscure_level_requested IS NULL AND o.location IS NULL));
  IF (SELECT obscure_level FROM public.observations WHERE id = 'a6000000-0000-0000-0001-000000000001') <> 'none' THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-6]: the reversal did not restore the previous level';
  END IF;
  -- A row without a position gets the default with its first one: new
  -- ones, and old ones the backfill left not chosen.
  -- (#5 was reverted above to its old 'none', as the reversal should.)
  IF (SELECT obscure_level_requested FROM public.observations WHERE id = 'a6000000-0000-0000-0001-000000000005') <> 'none' THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-6]: the reversal did not restore a row without a position';
  END IF;
  UPDATE public.observations SET location = 'SRID=4326;POINT(-99.4 19.7)'
   WHERE id = 'a6000000-0000-0000-0001-000000000004';
  IF EXISTS (SELECT 1 FROM public.observations
              WHERE id = 'a6000000-0000-0000-0001-000000000004' AND obscure_level <> '1km') THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-7]: a first position did not get the default';
  END IF;
END $$;

-- Without a position, a change of taxon does not make the taxon's level
-- the observer's choice.
DO $$
BEGIN
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, kingdom, family) VALUES
    ('a6000000-0000-0000-0000-00000000c001', 'Orchis nulla', 'species', 'Plantae', 'Orchidaceae'),
    ('a6000000-0000-0000-0000-00000000c002', 'Bellis communis', 'species', 'Plantae', 'Asteraceae');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, primary_taxon_id)
  VALUES ('a6000000-0000-0000-0001-000000000006', 'a6000000-0000-0000-0000-0000000000a1', now(), NULL, 'synced',
          'a6000000-0000-0000-0000-00000000c001');
  UPDATE public.observations SET primary_taxon_id = 'a6000000-0000-0000-0000-00000000c002'
   WHERE id = 'a6000000-0000-0000-0001-000000000006';
  IF (SELECT obscure_level_requested FROM public.observations WHERE id = 'a6000000-0000-0000-0001-000000000006') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-9]: a change of taxon fixed the requested level of a row without a position';
  END IF;
  UPDATE public.observations SET location = 'SRID=4326;POINT(-99.5 19.8)' WHERE id = 'a6000000-0000-0000-0001-000000000006';
  IF (SELECT obscure_level FROM public.observations WHERE id = 'a6000000-0000-0000-0001-000000000006') <> '1km' THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-9]: after a change of taxon, the first position did not get the default';
  END IF;
END $$;

-- The backfill is not callable by clients.
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.location_default_backfill()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.location_default_backfill()', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-8]: a client can run the backfill';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname IN ('observation_location_backfill', 'location_default_backfill_run')
              AND relnamespace = 'public'::regnamespace AND NOT relrowsecurity) THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-8]: a backfill table has RLS off';
  END IF;
  -- No client grant at all on the backfill record; nothing for anon on preferences.
  IF EXISTS (SELECT 1 FROM information_schema.role_table_grants
              WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'PUBLIC')
                AND (table_name IN ('observation_location_backfill', 'location_default_backfill_run')
                     OR (table_name = 'user_location_prefs' AND grantee <> 'authenticated'))) THEN
    RAISE EXCEPTION 'FAIL [lp-backfill-8]: a client role holds a grant on a backfill or preference table';
  END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a6000000-0000-0000-0000-0000000000a1';
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.observation_location_backfill;
    RAISE EXCEPTION 'FAIL [lp-backfill-8]: a signed-in user reads the backfill record';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.location_default_backfill_run;
    RAISE EXCEPTION 'FAIL [lp-backfill-8]: a signed-in user reads the backfill run';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ── Projects (D2) ────────────────────────────────────────────────────────
-- A public project smaller than the 1 km cell does not get an approximate
-- observation; a private project its observer belongs to does.
DO $$
DECLARE
  p_public  uuid;
  p_private uuid;
  v_proj    uuid;
  pt CONSTANT geography := 'SRID=4326;POINT(-100.5 20.5)';
BEGIN
  INSERT INTO public.projects (slug, name, polygon, visibility, owner_user_id)
  VALUES ('lp-tiny-public', 'Tiny public', ST_Multi(ST_Buffer(pt::geometry, 0.002))::geography, 'public', 'a6000000-0000-0000-0000-0000000000a1')
  RETURNING id INTO p_public;
  INSERT INTO public.projects (slug, name, polygon, visibility, owner_user_id)
  VALUES ('lp-tiny-private', 'Tiny private', ST_Multi(ST_Buffer(pt::geometry, 0.002))::geography, 'private', 'a6000000-0000-0000-0000-0000000000a1')
  RETURNING id INTO p_private;
  INSERT INTO public.project_members (project_id, user_id) VALUES (p_private, 'a6000000-0000-0000-0000-0000000000b2');

  -- The member's approximate observation: their private project.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES ('a6000000-0000-0000-0002-000000000001', 'a6000000-0000-0000-0000-0000000000b2', now(), pt, 'synced');
  SELECT project_id INTO v_proj FROM public.observations WHERE id = 'a6000000-0000-0000-0002-000000000001';
  IF (SELECT obscure_level FROM public.observations WHERE id = 'a6000000-0000-0000-0002-000000000001') <> '1km' THEN
    RAISE EXCEPTION 'FAIL [lp-project-1]: the observation is not approximate';
  END IF;
  IF v_proj IS DISTINCT FROM p_private THEN
    RAISE EXCEPTION 'FAIL [lp-project-1]: a member''s approximate observation went to %, not their private project', v_proj;
  END IF;
  -- Not the public one, even when asked for it.
  UPDATE public.observations SET project_id = p_public WHERE id = 'a6000000-0000-0000-0002-000000000001';
  IF (SELECT project_id FROM public.observations WHERE id = 'a6000000-0000-0000-0002-000000000001') = p_public THEN
    RAISE EXCEPTION 'FAIL [lp-project-2]: an approximate observation was linked to a public project smaller than its cell';
  END IF;
  -- Exact: the public project (the oldest that covers the point) is allowed.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested)
  VALUES ('a6000000-0000-0000-0002-000000000002', 'a6000000-0000-0000-0000-0000000000a1', now(), pt, 'synced', 'none');
  IF (SELECT project_id FROM public.observations WHERE id = 'a6000000-0000-0000-0002-000000000002') IS DISTINCT FROM p_public THEN
    RAISE EXCEPTION 'FAIL [lp-project-3]: an exact observation was not linked to the public project around it';
  END IF;
END $$;

-- ── Places ───────────────────────────────────────────────────────────────
-- An approximate observation gets no automatic fine cell; turning an exact
-- one approximate removes the cell it made.
DO $$
DECLARE
  v_place uuid;
  pt CONSTANT geography := 'SRID=4326;POINT(-45.123 -20.456)';
BEGIN
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES ('a6000000-0000-0000-0003-000000000001', 'a6000000-0000-0000-0000-0000000000a1', now(), pt, 'synced');
  IF (SELECT place_id FROM public.observations WHERE id = 'a6000000-0000-0000-0003-000000000001') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [lp-place-1]: an approximate observation got a place (no area covers its cell)';
  END IF;
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested)
  VALUES ('a6000000-0000-0000-0003-000000000002', 'a6000000-0000-0000-0000-0000000000a1', now(), pt, 'synced', 'none');
  SELECT place_id INTO v_place FROM public.observations WHERE id = 'a6000000-0000-0000-0003-000000000002';
  IF NOT EXISTS (SELECT 1 FROM public.places WHERE id = v_place AND source = 'auto_h3') THEN
    RAISE EXCEPTION 'FAIL [lp-place-2]: an exact observation got no automatic cell';
  END IF;
  UPDATE public.observations SET obscure_level = '1km' WHERE id = 'a6000000-0000-0000-0003-000000000002';
  IF EXISTS (SELECT 1 FROM public.places WHERE id = v_place) THEN
    RAISE EXCEPTION 'FAIL [lp-place-3]: the cell of an observation made approximate was kept';
  END IF;
END $$;

ROLLBACK;
