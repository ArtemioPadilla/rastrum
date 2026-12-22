-- maintainer-digest: the PlantNet benchmark (plantnet_benchmark_runs), as one
-- JSON document: the latest measured run, with its age, and the latest run of
-- any kind (a skip or a failure can be newer). Both null when it never ran.
-- Kept apart from maintainer-digest.sql so a problem here costs only this
-- line of the digest. Counts and reason codes only.
SELECT json_build_object(
  'measured', (
    SELECT json_build_object(
             'run_date', to_char(r.run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
             'age_days', floor(extract(epoch FROM (now() - r.run_at)) / 86400)::int,
             'reason', r.reason,
             'n', r.n, 'unavailable', r.unavailable,
             'top1_species', r.top1_species, 'top1_genus', r.top1_genus,
             'top5_species', r.top5_species, 'no_answer', r.no_answer,
             'median_conf_right', r.median_conf_right, 'median_conf_wrong', r.median_conf_wrong)
      FROM public.plantnet_benchmark_runs r
     WHERE r.status = 'measured'
     ORDER BY r.run_at DESC
     LIMIT 1),
  'latest', (
    SELECT json_build_object(
             'run_date', to_char(r.run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
             'status', r.status, 'reason', r.reason)
      FROM public.plantnet_benchmark_runs r
     ORDER BY r.run_at DESC
     LIMIT 1)
);
