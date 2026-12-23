-- backfill-primary-taxon-id.sql
-- ─────────────────────────────────────────────────────────────────────────────
-- Runs after every schema apply (db-apply.yml).
--   Step 1 — Identifications with a scientific_name but no taxon_id get it from
--             the taxa table, by exact name.
--   Step 2 — observations.primary_taxon_id from the primary identification,
--             where it is missing.
--
-- It never makes an identification primary: a suggestion that is not primary
-- is the community's to accept (recompute_consensus), not a deploy's.
--
-- Safe to run multiple times (idempotent WHERE clauses).
-- Run with: psql "$SUPABASE_DB_URL" -f scripts/backfill-primary-taxon-id.sql
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ── Step 1: resolve taxon_id on identifications that have scientific_name ────
DO $$
DECLARE
  v_count int;
BEGIN
  UPDATE public.identifications i
  SET taxon_id = t.id
  FROM public.taxa t
  WHERE i.taxon_id IS NULL
    AND i.scientific_name IS NOT NULL
    AND t.scientific_name = i.scientific_name;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RAISE NOTICE 'Step 1: resolved taxon_id for % identification(s) by scientific_name match', v_count;
END $$;

-- ── Step 2: backfill observations.primary_taxon_id ───────────────────────────
DO $$
DECLARE
  v_count int;
BEGIN
  UPDATE public.observations o
  SET primary_taxon_id = i.taxon_id,
      updated_at       = now()
  FROM public.identifications i
  WHERE i.observation_id   = o.id
    AND i.is_primary       = true
    AND i.taxon_id         IS NOT NULL
    AND o.primary_taxon_id IS NULL;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RAISE NOTICE 'Step 2: backfilled primary_taxon_id for % observation(s)', v_count;
END $$;

-- ── Verification ──────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_null_taxon   int;
  v_total_synced int;
BEGIN
  SELECT COUNT(*) INTO v_total_synced
  FROM public.observations WHERE sync_status = 'synced';

  SELECT COUNT(*) INTO v_null_taxon
  FROM public.observations
  WHERE sync_status = 'synced'
    AND primary_taxon_id IS NULL;

  RAISE NOTICE 'Verification: % synced observations total, % still have primary_taxon_id NULL (no identification or unresolved species)', v_total_synced, v_null_taxon;
END $$;

COMMIT;
