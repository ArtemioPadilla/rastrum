-- tests/sql/nom059-by-date.sql
--
-- NOM-059 lists by date (nom059_sources, nom059_apply_lists). Before
-- 2027-06-19 the category shown is the 2019 list's, while the 2026 list
-- already hides the species it adds or raises; on the date the shown
-- category switches, a status is lowered only where it came from the ended
-- list, and no location is ever un-hidden automatically. "Today" is fixed
-- with rastrum.nom059_today. Real species from the two lists
-- (docs/specs/infra/reference/nom059-2019-to-2026.md). Run in db-validate
-- after schema apply, in one rolled-back transaction.

\set ON_ERROR_STOP on
\timing off

BEGIN;

SET LOCAL rastrum.nom059_today = '2027-01-10';

DO $$
DECLARE
  u CONSTANT uuid := 'ed9e0005-0000-0000-0000-000000000001';
  t_added   CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000a1'; -- Spea hammondii: only 2026, A
  t_up      CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000a2'; -- Eschrichtius robustus: Pr -> A
  t_down    CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000a3'; -- Bison bison: P -> Pr
  t_gone    CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000a4'; -- Polioptila plumbea: Pr, not in 2026
  t_hand    CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000a5'; -- Totoaba macdonaldi: P -> A, set to E by hand
  t_public  CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000a6'; -- Agelaius tricolor: only 2026, P
  t_console CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000a7'; -- Dipodomys gravipes: E -> P, E set again in the console
  t_undone  CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000a8'; -- Geothlypis tolmiei: A, not in 2026; console set Pr, the list kept A
  o_public  CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000b1';
  o_coarse  CONSTANT uuid := 'ed9e0005-0000-0000-0000-0000000000b2';
  r record;
  v jsonb;
BEGIN
  ASSERT public.nom059_today() = DATE '2027-01-10', 'the test date is not in effect';
  INSERT INTO auth.users (id, email) VALUES (u, 'nomdate@test.rastrum') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (u, 'efr_nomdate', 'Nom date') ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.taxa (id, scientific_name, taxon_rank) VALUES
    (t_added, 'Spea hammondii', 'species'),
    (t_up, 'Eschrichtius robustus', 'species'),
    (t_down, 'Bison bison', 'species'),
    (t_gone, 'Polioptila plumbea', 'species'),
    (t_hand, 'Totoaba macdonaldi', 'species');
  UPDATE public.taxa SET nom059_status = 'E' WHERE id = t_hand;

  -- Statuses an admin set in the console: the audit row says so. The latest
  -- row that changed the status decides.
  INSERT INTO public.taxa (id, scientific_name, taxon_rank) VALUES
    (t_console, 'Dipodomys gravipes', 'species'),
    (t_undone, 'Geothlypis tolmiei', 'species');
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, before, after, reason, created_at) VALUES
    (u, 'taxon_conservation_set', 'taxon', t_console::text, '{"nom059_status": null}', '{"nom059_status": "E"}', 'test', now() - interval '2 days'),
    (u, 'taxon_conservation_set', 'taxon', t_console::text, '{"nom059_status": "E", "cites_appendix": null}', '{"nom059_status": "E", "cites_appendix": "I"}', 'test', now() - interval '1 day'),
    (u, 'taxon_conservation_set', 'taxon', t_undone::text, '{"nom059_status": "A"}', '{"nom059_status": "Pr"}', 'test', now() - interval '1 day');
  ASSERT public.nom059_status_set_by_hand(t_console, 'E'), 'console status not seen (a later row that changed another flag hid it)';
  ASSERT NOT public.nom059_status_set_by_hand(t_console, 'P'), 'another status counted as set by hand';
  ASSERT NOT public.nom059_status_set_by_hand(t_undone, 'A'), 'a status the list kept counted as set by hand';

  -- Before the date: shown = 2019 list; hidden = the stricter of both lists.
  SELECT nom059_status, obscure_level INTO r FROM public.taxa WHERE id = t_added;
  ASSERT r.nom059_status IS NULL, format('added: shown %s before the date', r.nom059_status);
  ASSERT r.obscure_level = '0.2deg', format('added: level %s, want 0.2deg (A in 2026) from now', r.obscure_level);
  SELECT nom059_status, obscure_level INTO r FROM public.taxa WHERE id = t_up;
  ASSERT r.nom059_status = 'Pr', format('moved up: shown %s, want Pr (2019)', r.nom059_status);
  ASSERT r.obscure_level = '0.2deg', format('moved up: level %s, want 0.2deg (A in 2026) from now', r.obscure_level);
  SELECT nom059_status, obscure_level INTO r FROM public.taxa WHERE id = t_down;
  ASSERT (r.nom059_status, r.obscure_level) = ('P', '0.2deg'), format('moved down: %s %s before the date', r.nom059_status, r.obscure_level);
  SELECT nom059_status, obscure_level INTO r FROM public.taxa WHERE id = t_gone;
  ASSERT (r.nom059_status, r.obscure_level) = ('Pr', '0.1deg'), format('removed: %s %s before the date', r.nom059_status, r.obscure_level);

  -- A person's coarser choice stays.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, primary_taxon_id, obscure_level_requested)
  VALUES (o_coarse, u, now(), ST_SetSRID(ST_MakePoint(-99.1, 19.4), 4326), 'synced', t_added, 'full');
  ASSERT (SELECT obscure_level FROM public.observations WHERE id = o_coarse) = 'full', 'a person''s "hidden" choice was not kept';

  -- An observation already public, of a species only the 2026 list adds:
  -- written before the list existed (triggers off), then the apply hides it.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, obscure_level) VALUES (t_public, 'Agelaius tricolor', 'species', 'none');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, primary_taxon_id, obscure_level, obscure_level_requested)
  VALUES (o_public, u, now(), ST_SetSRID(ST_MakePoint(-117.11, 32.71), 4326), 'synced', t_public, 'none', 'none');
  SET LOCAL session_replication_role = origin;
  ASSERT (SELECT obscure_level FROM public.observations WHERE id = o_public) = 'none', 'fixture: not public';

  v := public.nom059_apply_lists();
  ASSERT (v->>'lowered')::int = 0, format('lowered before the date: %s', v);
  ASSERT (SELECT obscure_level FROM public.taxa WHERE id = t_public) = '0.2deg', 'backfill: taxon not hidden';
  SELECT obscure_level, location_obscured INTO r FROM public.observations WHERE id = o_public;
  ASSERT r.obscure_level = '0.2deg' AND r.location_obscured IS NOT NULL,
    format('backfill: the public observation is still %s', r.obscure_level);
  ASSERT (SELECT nom059_status FROM public.taxa WHERE id = t_public) IS NULL, 'backfill: shown before the date';
  ASSERT (SELECT detail->>'raised' FROM public.job_heartbeats WHERE job = 'nom059-lists-daily') IS NOT NULL, 'no heartbeat row';
END $$;

-- On the date: the 2026 list is shown, statuses from the 2019 list are lowered,
-- levels stay, and what the rules would now hide less is listed for a person.
SET LOCAL rastrum.nom059_today = '2027-06-19';

DO $$
DECLARE
  r record;
  v jsonb;
BEGIN
  v := public.nom059_apply_lists();
  ASSERT (v->>'lowered')::int >= 2, format('lowered on the date: %s', v);
  SELECT nom059_status, obscure_level INTO r FROM public.taxa WHERE scientific_name = 'Spea hammondii';
  ASSERT (r.nom059_status, r.obscure_level) = ('A', '0.2deg'), format('added on the date: %s %s', r.nom059_status, r.obscure_level);
  SELECT nom059_status INTO r FROM public.taxa WHERE scientific_name = 'Eschrichtius robustus';
  ASSERT r.nom059_status = 'A', format('moved up on the date: shown %s', r.nom059_status);
  SELECT nom059_status, obscure_level INTO r FROM public.taxa WHERE scientific_name = 'Bison bison';
  ASSERT (r.nom059_status, r.obscure_level) = ('Pr', '0.2deg'), format('moved down: %s %s (status lowered, level kept)', r.nom059_status, r.obscure_level);
  SELECT nom059_status, obscure_level INTO r FROM public.taxa WHERE scientific_name = 'Polioptila plumbea';
  ASSERT r.nom059_status IS NULL AND r.obscure_level = '0.1deg', format('removed: %s %s (status cleared, level kept)', r.nom059_status, r.obscure_level);
  ASSERT (SELECT nom059_status FROM public.taxa WHERE scientific_name = 'Totoaba macdonaldi') = 'E', 'a status set stricter by hand was lowered';
  ASSERT (SELECT nom059_status FROM public.taxa WHERE scientific_name = 'Dipodomys gravipes') = 'E', 'a status set in the console was lowered';
  ASSERT (SELECT nom059_status FROM public.taxa WHERE scientific_name = 'Geothlypis tolmiei') IS NULL, 'a status from the ended list was kept because of an unrelated console change';
  ASSERT (SELECT obscure_level FROM public.observations WHERE id = 'ed9e0005-0000-0000-0000-0000000000b2') = 'full', 'a person''s choice changed';

  ASSERT EXISTS (SELECT 1 FROM public.nom059_unhide_candidates WHERE scientific_name = 'Bison bison' AND level_by_rules_now = '0.1deg'),
    'moved down not listed for review';
  ASSERT EXISTS (SELECT 1 FROM public.nom059_unhide_candidates WHERE scientific_name = 'Polioptila plumbea' AND level_by_rules_now = 'none'),
    'removed not listed for review';
  ASSERT NOT EXISTS (SELECT 1 FROM public.nom059_unhide_candidates WHERE scientific_name = 'Spea hammondii'), 'a species hidden by the rules is listed';

  -- A second run changes nothing.
  v := public.nom059_apply_lists();
  ASSERT (v->>'raised')::int = 0 AND (v->>'lowered')::int = 0, format('second run changed rows: %s', v);

  ASSERT NOT has_function_privilege('anon', 'public.nom059_apply_lists()', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.nom059_apply_lists()', 'EXECUTE');
  ASSERT NOT has_table_privilege('authenticated', 'public.nom059_unhide_candidates', 'SELECT');
  ASSERT NOT has_table_privilege('anon', 'public.nom059_unhide_candidates', 'SELECT');
  ASSERT NOT has_function_privilege('anon', 'public.nom059_status_set_by_hand(uuid, text)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.nom059_status_set_by_hand(uuid, text)', 'EXECUTE');
END $$;

ROLLBACK;

\echo 'nom059-by-date.sql: all assertions passed'
