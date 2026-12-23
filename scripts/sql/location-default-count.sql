-- What "approximate by default" would change on its first apply, before it
-- is merged. Read only (the transaction is READ ONLY and rolled back) and
-- counts only: no id, name or position is printed. Run against production
-- from the repository root, on the schema that is live now:
--
--   psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -f scripts/sql/location-default-count.sql
--
-- The rules are those of location_default_backfill(): every observation with
-- a position whose requested level is none becomes 1km, unless the latest
-- admin decision on it set none. The cell size of 1km is 1/111 degree; it
-- is built here, since the schema it runs on does not know that level yet.
\set ON_ERROR_STOP on
\pset footer off

BEGIN;
SET TRANSACTION READ ONLY;

-- The rows that move (the WITH below, repeated in each query).
\set lp_moving 'WITH lp_moving AS (SELECT o.* FROM public.observations o WHERE coalesce(o.obscure_level_requested, o.obscure_level, ''none'') = ''none'' AND o.location IS NOT NULL AND NOT coalesce((SELECT a.op = ''observation_force_unobscure'' OR coalesce(a.after ->> ''obscure_level_requested'', a.after ->> ''obscure_level'') = ''none'' FROM public.admin_audit a WHERE a.op IN (''observation_obscure'', ''observation_force_unobscure'') AND a.target_id = o.id::text ORDER BY a.created_at DESC LIMIT 1), false))'

\echo '== observations'
:lp_moving
SELECT count(*)                                                         AS total,
       count(*) FILTER (WHERE location IS NULL)                         AS without_position,
       count(*) FILTER (WHERE location IS NULL
                          AND coalesce(obscure_level_requested, obscure_level, 'none') = 'none') AS without_position_to_not_chosen,
       (SELECT count(*) FROM lp_moving)                                 AS requested_none_moving_to_1km,
       (SELECT count(*) FROM lp_moving WHERE obscure_level = 'none')    AS public_point_changes,
       (SELECT count(*) FROM lp_moving WHERE obscure_level <> 'none')   AS already_coarser_by_taxon,
       count(*) FILTER (WHERE coalesce(obscure_level_requested, obscure_level, 'none') = 'none'
                          AND location IS NOT NULL)
         - (SELECT count(*) FROM lp_moving)                             AS kept_exact_by_admin_decision,
       count(*) FILTER (WHERE coalesce(obscure_level_requested, 'none') <> 'none') AS requested_coarser_unchanged
  FROM public.observations;

\echo '== observers'
:lp_moving
SELECT count(DISTINCT observer_id) AS observers_with_rows_moving FROM lp_moving;

\echo '== automatic place cells (h3) that would lose every observation'
:lp_moving
SELECT count(*) AS auto_cells_now,
       count(*) FILTER (WHERE NOT EXISTS (
         SELECT 1 FROM public.observations o
          WHERE o.place_id = pl.id
            AND NOT EXISTS (SELECT 1 FROM lp_moving m WHERE m.id = o.id))) AS auto_cells_pruned
  FROM public.places pl
 WHERE pl.source = 'auto_h3';

\echo '== project links that would be cleared (public project smaller than the 1 km cell)'
:lp_moving
SELECT count(*) AS links_cleared
  FROM lp_moving m
  JOIN public.projects p ON p.id = m.project_id
 WHERE p.visibility = 'public'
   AND m.obscure_level = 'none'
   -- The 1 km cell, built here: the live schema does not know the level yet.
   AND NOT ST_Covers(p.polygon::geometry,
         ST_Expand(public.obscure_point(m.location::geometry, 1.0 / 111.0), 0.5 / 111.0));

ROLLBACK;
