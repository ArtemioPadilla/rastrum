-- ops-heartbeat: scheduled jobs whose result is missing, though they ran.
--
-- A cron run can succeed, and an Edge Function can answer 2xx, while the job
-- did nothing (a swallowed error, an unchecked write, a kill switch). The
-- other heartbeat checks only see errors and missing runs. This one looks at
-- what each job leaves behind: a timestamp it writes on every run.
--
-- Only jobs whose artefact is written whatever the data are listed (a job
-- that may legitimately write nothing, such as a cleanup or a digest with no
-- recipients, is not). `nonempty_only` jobs may legitimately leave their
-- table empty, so an empty table passes. A rule applies only while its cron
-- job is active: switching a job off silences its rule. Windows are one
-- period plus slack; the monthly conservation sync gets two months, as a
-- run may find nothing due (only taxa synced 30 or more days ago are).
--
-- Output, one line per stale artefact: job, what is stale, its newest
-- timestamp (UTC) or "none". Names and times only. Mirrored in
-- docs/silent-failure-patterns.md; tested in tests/sql/heartbeat-stale-artefacts.sql.
WITH artefacts(jobname, what, last_at, max_age, nonempty_only) AS (
  VALUES
  ('plantnet-quota-daily', 'api_usage (plantnet) date',
     (SELECT max(date)::timestamptz FROM public.api_usage WHERE provider = 'plantnet'), interval '2 days', false),
  ('refresh-platform-stats', 'mv_platform_stats.computed_at',
     (SELECT max(computed_at) FROM public.mv_platform_stats), interval '3 hours', false),
  ('refresh-taxon-rarity-nightly', 'taxon_rarity.refreshed_at',
     (SELECT max(refreshed_at) FROM public.taxon_rarity), interval '30 hours', true),
  ('recompute-taxa-cache-nightly', 'probable_taxa_cache.updated_at',
     (SELECT max(updated_at) FROM public.probable_taxa_cache), interval '30 hours', true),
  ('sync-gbif-regional-baseline-nightly', 'regional_taxa_baseline.last_synced_at',
     (SELECT max(last_synced_at) FROM public.regional_taxa_baseline), interval '30 hours', false),
  ('admin-health-digest-weekly', 'admin_health_digests.created_at',
     (SELECT max(created_at) FROM public.admin_health_digests), interval '8 days', false),
  ('refresh-taxon-ranges-weekly', 'taxon_range_index.built_at (rastrum_proxy)',
     (SELECT max(built_at) FROM public.taxon_range_index WHERE source = 'rastrum_proxy'), interval '8 days', true),
  ('enrich-environment-nightly', 'job_heartbeats.last_ok_at',
     (SELECT last_ok_at FROM public.job_heartbeats WHERE job = 'enrich-environment-nightly'), interval '26 hours', false),
  ('nom059-lists-daily', 'job_heartbeats.last_ok_at',
     (SELECT last_ok_at FROM public.job_heartbeats WHERE job = 'nom059-lists-daily'), interval '26 hours', false),
  -- A table held back over its cap counts as no result: the row shows none.
  ('retention-sweep-nightly', 'job_heartbeats.last_ok_at, no table held over its cap',
     (SELECT last_ok_at FROM public.job_heartbeats WHERE job = 'retention-sweep-nightly'
        AND coalesce(jsonb_array_length(detail->'held'), 0) = 0), interval '26 hours', false),
  ('github-scheduler-watch-daily', 'job_heartbeats.last_ok_at (github-scheduler-watch)',
     (SELECT last_ok_at FROM public.job_heartbeats WHERE job = 'github-scheduler-watch'), interval '26 hours', false),
  ('gc_orphan_media', 'gc_orphan_media_log.run_at',
     (SELECT max(run_at) FROM public.gc_orphan_media_log), interval '8 days', false),
  ('refresh-conservation-status', 'taxa.conservation_synced_at',
     (SELECT max(conservation_synced_at) FROM public.taxa), interval '62 days', true)
)
SELECT a.jobname || '  ' || a.what || '  newest: ' ||
       coalesce(to_char(a.last_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC', 'none')
FROM artefacts a
JOIN cron.job j ON j.jobname = a.jobname AND j.active
WHERE coalesce(a.last_at, '-infinity') < now() - a.max_age
  AND NOT (a.nonempty_only AND a.last_at IS NULL)
ORDER BY a.jobname;
