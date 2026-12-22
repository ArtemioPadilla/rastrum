-- maintainer-digest: activity and AI aggregates for one ISO week, as one JSON
-- document. Run with  psql -v week_start=YYYY-MM-DD  (the Monday, UTC).
--
-- Counts only: no ids, names, emails or locations leave this query. Read
-- with SUPABASE_DB_URL because RLS hides private observations from anon;
-- the result is the same kind of aggregate /metrics/ publishes.
--
--   weeks[0] is the digest week, weeks[1..4] the four weeks before it:
--     observations    synced observations created in the week
--     observers       distinct observers among them
--     new_species     species-rank taxa whose first synced observation
--                     was created in the week
--     research_grade  of the week's observations, how many have a
--                     research-grade primary identification today (there
--                     is no promotion timestamp, so older weeks have had
--                     more time to get there)
--   ids_by_source_kingdom  identifications created in the digest week
--   ai_accuracy            ai_accuracy_public rows of its latest week
--                          (n >= 50 by the table's own CHECK)
--   reports                user reports waiting for a moderator (open or
--                          triaged), as of now: how many, and the age in
--                          days of the oldest. Nothing finer: the digest is
--                          public and the community small, so a type or a
--                          weekly count could point at the reported person.
--   funnel                 accounts as of the end of the digest week: how
--                          many joined, recorded a first observation, and
--                          recorded another at least 24 hours after it
--                          (24 hours, not another date: one evening in
--                          Mexico spans two UTC dates). "recent" is the
--                          same for those who joined in the 28 days before
--                          that moment.
WITH bounds AS (
  SELECT (:'week_start')::date AS w0
),
weeks AS (
  SELECT k,
         ((b.w0 - 7 * k)::timestamp AT TIME ZONE 'UTC') AS t0,
         ((b.w0 - 7 * k + 7)::timestamp AT TIME ZONE 'UTC') AS t1,
         (b.w0 - 7 * k) AS ws
    FROM bounds b, generate_series(0, 4) AS k
),
win AS (
  SELECT min(t0) AS lo, max(t1) AS hi FROM weeks
),
obs AS (
  SELECT o.id, o.observer_id, o.created_at
    FROM public.observations o, win
   WHERE o.sync_status = 'synced'
     AND o.created_at >= win.lo AND o.created_at < win.hi
),
first_seen AS (
  SELECT o.primary_taxon_id, min(o.created_at) AS first_at
    FROM public.observations o
    JOIN public.taxa t ON t.id = o.primary_taxon_id AND t.taxon_rank = 'species'
   WHERE o.sync_status = 'synced'
   GROUP BY o.primary_taxon_id
),
rg AS (
  SELECT DISTINCT i.observation_id
    FROM public.identifications i
    JOIN obs ON obs.id = i.observation_id
   WHERE i.is_primary AND i.is_research_grade
),
per_week AS (
  SELECT w.k, w.ws,
         (SELECT count(*) FROM obs WHERE obs.created_at >= w.t0 AND obs.created_at < w.t1) AS observations,
         (SELECT count(DISTINCT obs.observer_id) FROM obs WHERE obs.created_at >= w.t0 AND obs.created_at < w.t1) AS observers,
         (SELECT count(*) FROM first_seen f WHERE f.first_at >= w.t0 AND f.first_at < w.t1) AS new_species,
         (SELECT count(*) FROM obs JOIN rg ON rg.observation_id = obs.id
           WHERE obs.created_at >= w.t0 AND obs.created_at < w.t1) AS research_grade
    FROM weeks w
),
ids AS (
  SELECT i.source, coalesce(t.kingdom, 'unknown') AS kingdom, count(*) AS n
    FROM public.identifications i
    JOIN weeks w ON w.k = 0
    LEFT JOIN public.taxa t ON t.id = i.taxon_id
   WHERE i.created_at >= w.t0 AND i.created_at < w.t1
   GROUP BY 1, 2
),
acc_week AS (
  SELECT max(iso_week) AS iso_week FROM public.ai_accuracy_public
),
acc AS (
  SELECT a.source, a.n, a.n_exact, a.exact_rate
    FROM public.ai_accuracy_public a JOIN acc_week aw ON a.iso_week = aw.iso_week
),
waiting AS (
  SELECT r.created_at
    FROM public.reports r
   WHERE r.status IN ('open', 'triaged')
),
rep AS (
  SELECT json_build_object(
    'waiting', (SELECT count(*) FROM waiting),
    'oldest_waiting_days', (SELECT floor(extract(epoch FROM (now() - min(created_at))) / 86400)::int FROM waiting)
  ) AS doc
),
member AS (
  SELECT u.joined_at >= w.t1 - interval '28 days' AS recent,
         count(o.id) > 0 AS observed,
         coalesce(max(o.created_at) - min(o.created_at) >= interval '24 hours', false) AS came_back
    FROM public.users u
    JOIN weeks w ON w.k = 0
    LEFT JOIN public.observations o
      ON o.observer_id = u.id AND o.sync_status = 'synced' AND o.created_at < w.t1
   WHERE u.joined_at < w.t1
   GROUP BY u.id, u.joined_at, w.t1
),
funnel AS (
  SELECT json_build_object(
    'all', json_build_object(
      'joined', count(*),
      'observed', count(*) FILTER (WHERE observed),
      'came_back', count(*) FILTER (WHERE came_back)),
    'recent', json_build_object(
      'joined', count(*) FILTER (WHERE recent),
      'observed', count(*) FILTER (WHERE recent AND observed),
      'came_back', count(*) FILTER (WHERE recent AND came_back))
  ) AS doc
    FROM member
)
SELECT json_build_object(
  'weeks', (SELECT json_agg(json_build_object(
                     'week_start', ws::text,
                     'observations', observations,
                     'observers', observers,
                     'new_species', new_species,
                     'research_grade', research_grade) ORDER BY k)
              FROM per_week),
  'ids_by_source_kingdom', coalesce((SELECT json_agg(json_build_object('source', source, 'kingdom', kingdom, 'n', n)) FROM ids), '[]'::json),
  'ai_accuracy_week', (SELECT iso_week::text FROM acc_week),
  'ai_accuracy', coalesce((SELECT json_agg(json_build_object('source', source, 'n', n, 'n_exact', n_exact, 'exact_rate', exact_rate)) FROM acc), '[]'::json),
  'reports', (SELECT doc FROM rep),
  'funnel', (SELECT doc FROM funnel)
);
