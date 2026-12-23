-- backfill-place-id.sql
-- ─────────────────────────────────────────────────────────────────────────────
-- M-Loc-1: Idempotent backfill — assign place_id to synced observations that
-- have a location but no place_id yet.
--
-- Uses observation_place_for(), the function behind the
-- assign_observation_place trigger, so a row gets the place the trigger would
-- give it, or none.
--
-- Safe to run multiple times (idempotent WHERE clause: place_id IS NULL).
-- Run with: psql "$SUPABASE_DB_URL" -f scripts/backfill-place-id.sql
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

DO $$
DECLARE
  v_updated  int;
  v_total    int;
BEGIN
  RAISE NOTICE 'M-Loc-1 backfill: assigning place_id to observations...';

  -- observation_place_for() is the one rule for which place an observation
  -- may name: the place that holds its whole public cell, none when the
  -- location is hidden. Never match places on the exact point here.
  UPDATE public.observations o
     SET place_id = p.place_id
    FROM (SELECT id, public.observation_place_for(location, obscure_level) AS place_id
            FROM public.observations
           WHERE location IS NOT NULL AND place_id IS NULL AND sync_status = 'synced') p
   WHERE o.id = p.id
     AND p.place_id IS NOT NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  SELECT COUNT(*) INTO v_total
    FROM public.observations
   WHERE place_id    IS NOT NULL
     AND sync_status  = 'synced';

  RAISE NOTICE 'Backfill complete: % rows updated this run. % synced observations now have place_id.',
    v_updated, v_total;
END;
$$;

COMMIT;
