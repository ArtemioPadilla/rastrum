-- Fixture for scripts/sql/heartbeat-stale-artefacts.sql (db-validate,
-- contracts job). Run on a throwaway database after every other check;
-- the expected output is listed in the workflow step.
\set ON_ERROR_STOP on
SELECT cron.schedule(j, '0 * * * *', 'SELECT 1')
  FROM unnest(ARRAY['plantnet-quota-daily', 'refresh-platform-stats', 'refresh-taxon-rarity-nightly',
                    'recompute-taxa-cache-nightly', 'sync-gbif-regional-baseline-nightly',
                    'admin-health-digest-weekly', 'refresh-taxon-ranges-weekly', 'gc_orphan_media',
                    'refresh-conservation-status', 'enrich-environment-nightly']) AS j;
-- A switched-off job is not checked, however old its artefact.
UPDATE cron.job SET active = false WHERE jobname = 'refresh-conservation-status';

INSERT INTO public.taxa (id, scientific_name, conservation_synced_at)
VALUES ('aaaaaaaa-0000-0000-0000-00000000a001', 'Fixtura staleii', now() - interval '90 days');

-- stale: written 5 days ago
INSERT INTO public.api_usage (date, provider) VALUES (current_date - 5, 'plantnet');
-- stale: the nightly enrichment last marked a run 2 days ago
INSERT INTO public.api_usage (date, provider, recorded_at) VALUES (current_date - 2, 'open-meteo-enrich', now() - interval '2 days');
-- stale: refreshed 3 days ago
INSERT INTO public.taxon_rarity (taxon_id, obs_count, percentile, bucket, multiplier, refreshed_at)
VALUES ('aaaaaaaa-0000-0000-0000-00000000a001', 1, 0.5, 1, 1, now() - interval '3 days');
-- stale: last run 10 days ago
INSERT INTO public.gc_orphan_media_log (prefix, scanned, run_at) VALUES ('observations/', 0, now() - interval '10 days');
-- fresh
INSERT INTO public.regional_taxa_baseline (region_code, kingdom, last_synced_at) VALUES ('MX', 'Plantae', now());
REFRESH MATERIALIZED VIEW public.mv_platform_stats;
-- admin_health_digests: none at all (stale).
-- probable_taxa_cache and taxon_range_index: empty, which they may be.
