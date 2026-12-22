-- What the NOM-059-SEMARNAT-2026 list would change, before it is loaded.
-- One transaction, rolled back: it writes nothing but temporary tables (the
-- 2026 list from the committed CSV, by client-side \copy, and a per-taxon
-- working table built from reads), then turns READ ONLY for the counts. One
-- transaction keeps the temporary tables on one backend behind a pooler.
-- Prints counts only. Run from the repository root against production:
--
--   psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -f scripts/sql/nom059-2026-impact.sql
--
-- Same matching as nom059_category_for(): taxon_name_key() of the scientific
-- or canonical name against the listing's names, or the GBIF key.
\set ON_ERROR_STOP on
\pset footer off

BEGIN;

CREATE TEMP TABLE nom059_2026_csv (
  "group" text, subgroup text, family text, genus text, species text, infra_rank text, infra_name text,
  author text, category text, endemic text, synonyms text, common_names text, match_name text,
  gbif_key text, gbif_accepted_name text
);
\copy nom059_2026_csv FROM PROGRAM 'grep -v "^#" docs/specs/infra/reference/nom059-2026.csv' WITH (FORMAT csv, HEADER true)

CREATE TEMP TABLE l26 AS
SELECT category, nullif(gbif_key, '')::integer AS gbif_key,
       ARRAY(SELECT DISTINCT k FROM unnest(
               ARRAY[match_name, nullif(gbif_accepted_name, '')] || string_to_array(synonyms, '; ')) n,
             public.taxon_name_key(n) k WHERE k IS NOT NULL AND match_name <> '') AS name_keys
  FROM nom059_2026_csv;

CREATE TEMP TABLE t AS
SELECT x.id, x.nom059_status, x.obscure_level, x.cites_appendix, x.iucn_category, x.family,
       x.cat19, x.cat26,
       coalesce((SELECT a.after->>'nom059_status' = x.nom059_status
                   FROM public.admin_audit a
                  WHERE a.op = 'taxon_conservation_set' AND a.target_type = 'taxon' AND a.target_id = x.id::text
                    AND (a.before->>'nom059_status') IS DISTINCT FROM (a.after->>'nom059_status')
                  ORDER BY a.created_at DESC, a.id DESC LIMIT 1), false) AS by_hand,
       public.strictest_obscure_level(x.obscure_level, public.taxon_obscure_level_for(
         public.strictest_nom059(x.nom059_status, x.cat26), x.cites_appendix, x.iucn_category, x.family)) AS level_new
  FROM (
    SELECT ta.*,
           public.nom059_category_for(ARRAY[ta.scientific_name, ta.canonical_name], ta.gbif_taxon_key) AS cat19,
           (SELECT l.category FROM l26 l
             WHERE l.name_keys && ARRAY(SELECT k FROM unnest(ARRAY[ta.scientific_name, ta.canonical_name]) n,
                                        public.taxon_name_key(n) k WHERE k IS NOT NULL)
                OR (ta.gbif_taxon_key IS NOT NULL AND l.gbif_key = ta.gbif_taxon_key)
             ORDER BY public.nom059_rank(l.category) DESC LIMIT 1) AS cat26
      FROM public.taxa ta) x;

SET TRANSACTION READ ONLY;

\echo '2026 listings loaded'
SELECT count(*) AS listings FROM nom059_2026_csv;

\echo 'Taxa whose location would be hidden more from the day the change is applied (current level -> new)'
SELECT obscure_level AS level_now, level_new, count(*) AS taxa
  FROM t WHERE level_new IS DISTINCT FROM obscure_level
 GROUP BY 1, 2 ORDER BY 1, 2;

\echo 'Observations whose public location would be hidden more (all / synced and not hidden / now shown at the exact point)'
SELECT count(*) AS observations,
       count(*) FILTER (WHERE o.sync_status = 'synced' AND NOT o.hidden) AS public_rows,
       count(*) FILTER (WHERE o.sync_status = 'synced' AND NOT o.hidden AND o.obscure_level = 'none') AS exact_point_now
  FROM public.observations o
  JOIN t ON t.id = o.primary_taxon_id
 WHERE public.strictest_obscure_level(o.obscure_level_requested, t.level_new) IS DISTINCT FROM o.obscure_level;

\echo 'On 2027-06-19: taxa whose shown category would change (raised / lowered from the 2019 list / cleared / kept: set in the console)'
SELECT count(*) FILTER (WHERE public.nom059_rank(cat26) > public.nom059_rank(nom059_status)) AS raised,
       count(*) FILTER (WHERE nom059_status = cat19 AND cat26 IS NOT NULL AND NOT by_hand
                          AND public.nom059_rank(cat26) < public.nom059_rank(nom059_status)) AS lowered,
       count(*) FILTER (WHERE nom059_status = cat19 AND cat26 IS NULL AND NOT by_hand) AS cleared,
       count(*) FILTER (WHERE nom059_status = cat19 AND by_hand
                          AND public.nom059_rank(cat26) < public.nom059_rank(nom059_status)) AS kept_set_by_hand
  FROM t;

\echo 'On 2027-06-19: taxa the rules would then hide less (kept hidden, listed for a person)'
SELECT count(*) AS unhide_candidates
  FROM t
 WHERE level_new IS DISTINCT FROM public.taxon_obscure_level_for(
         CASE WHEN nom059_status = cat19 AND NOT by_hand AND public.nom059_rank(cat26) < public.nom059_rank(nom059_status)
              THEN cat26 ELSE public.strictest_nom059(nom059_status, cat26) END,
         cites_appendix, iucn_category, family)
   AND level_new <> 'none';

ROLLBACK;
