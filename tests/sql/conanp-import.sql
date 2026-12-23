-- scripts/sql/import-conanp.sql on a small file: links kept, counts right,
-- safe to repeat, and a wrong file changes nothing. Everything rolls back.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO auth.users (id, email) VALUES ('c0a40000-0000-0000-0000-000000000001', 'conanp@test.rastrum');
INSERT INTO public.users (id, username) VALUES ('c0a40000-0000-0000-0000-000000000001', 'conanp_obs') ON CONFLICT (id) DO NOTHING;

-- A place from before, drawn by hand, with its link; a member's place with
-- the same name as an area; and one place the import must not touch.
INSERT INTO public.places (id, slug, name, place_type, geometry, source, country_code) VALUES
  ('c0a40000-0000-0000-0000-0000000000a1', 'reserva-biosfera-prueba-kaan', 'Reserva de la Biosfera Prueba Kaan', 'protected_area',
   ST_GeogFromText('POLYGON((-88.1 19.0,-88.0 19.0,-88.0 19.1,-88.1 19.1,-88.1 19.0))'), 'wdpa', 'MX');
INSERT INTO public.places (id, slug, name, place_type, geometry, source, created_by) VALUES
  ('c0a40000-0000-0000-0000-0000000000a2', 'parque-nacional-prueba-chico', 'Parque Nacional Prueba Chico', 'custom',
   ST_GeogFromText('POLYGON((-70 5,-69.9 5,-69.9 5.1,-70 5.1,-70 5))'), 'user', 'c0a40000-0000-0000-0000-000000000001');

-- One inside the old drawing and outside the real area, two in the new area
-- only, one hidden there.
INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, hidden) VALUES
  ('c0a40000-0000-0000-0000-0000000000b1', 'c0a40000-0000-0000-0000-000000000001', now(), ST_SetSRID(ST_MakePoint(-88.09, 19.09), 4326), 'synced', false),
  ('c0a40000-0000-0000-0000-0000000000b2', 'c0a40000-0000-0000-0000-000000000001', now(), ST_SetSRID(ST_MakePoint(-88.35, 19.35), 4326), 'synced', false),
  ('c0a40000-0000-0000-0000-0000000000b4', 'c0a40000-0000-0000-0000-000000000001', now(), ST_SetSRID(ST_MakePoint(-88.34, 19.34), 4326), 'synced', false),
  ('c0a40000-0000-0000-0000-0000000000b3', 'c0a40000-0000-0000-0000-000000000001', now(), ST_SetSRID(ST_MakePoint(-88.36, 19.36), 4326), 'synced', true);
SELECT public.refresh_place_stats();

CREATE TEMP TABLE conanp_in (wkt text, id_anp text, nombre text, cat_manejo text, estados text);
INSERT INTO conanp_in VALUES
  ('POLYGON((-88.4 19.3,-88.3 19.3,-88.3 19.4,-88.4 19.4,-88.4 19.3))', 'ANP00901900', 'Prueba Ka''an', 'RB', 'Quintana Roo'),
  ('MULTIPOLYGON(((-98.7 20.1,-98.6 20.1,-98.6 20.2,-98.7 20.2,-98.7 20.1)))', 'ANP00603901', 'Prueba Chico', 'PN', 'Hidalgo y México'),
  ('POLYGON((-99.7 20.1,-99.6 20.1,-99.6 20.2,-99.7 20.2,-99.7 20.1))', 'ANP00604902', 'Prueba Ñandú', 'APRN', 'Hidalgo');

\i scripts/sql/import-conanp.sql

DO $$
DECLARE p public.places;
BEGIN
  SELECT * INTO p FROM public.places WHERE id = 'c0a40000-0000-0000-0000-0000000000a1';
  ASSERT p.slug = 'reserva-biosfera-prueba-kaan', 'the old link is kept';
  ASSERT p.source = 'conanp' AND p.source_id = 'ANP00901900' AND p.name = 'Reserva de la Biosfera Prueba Ka''an' AND p.state_province = 'Quintana Roo', 'the old row became the official area';
  ASSERT ST_Covers(p.geometry, ST_SetSRID(ST_MakePoint(-88.35, 19.35), 4326)::geography), 'with the official outline';
  ASSERT p.obs_count = 2 AND p.observer_count = 1, format('counts are current and leave out hidden observations (%s)', p.obs_count);
  ASSERT (SELECT place_id FROM public.observations WHERE id = 'c0a40000-0000-0000-0000-0000000000b2') = p.id, 'an observation joins the area that contains it';
  ASSERT (SELECT place_id FROM public.observations WHERE id = 'c0a40000-0000-0000-0000-0000000000b1') IS DISTINCT FROM p.id, 'and leaves one that does not';

  SELECT * INTO p FROM public.places WHERE id = 'c0a40000-0000-0000-0000-0000000000a2';
  ASSERT p.source = 'user' AND p.place_type = 'custom', 'a member''s place is never taken over';
  ASSERT (SELECT slug FROM public.places WHERE source_id = 'ANP00603901') = 'parque-nacional-prueba-chico-anp00603901', 'a taken link gets the id';
  ASSERT (SELECT slug FROM public.places WHERE source_id = 'ANP00604902') = 'area-de-proteccion-de-recursos-naturales-prueba-nandu', 'plain links have no accents';
END $$;

-- The same file again changes nothing (fails on any update).
DROP TABLE conanp_area;
DROP FUNCTION pg_temp.name_key(text);
CREATE TEMP TABLE before AS SELECT id, slug, updated_at, xmin::text AS v FROM public.places;
SAVEPOINT again;
CREATE FUNCTION pg_temp.no_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'updated % on a repeat', OLD.slug; END $$;
CREATE TRIGGER no_update BEFORE UPDATE ON public.places FOR EACH ROW EXECUTE FUNCTION pg_temp.no_update();
\i scripts/sql/import-conanp.sql
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.places) = (SELECT count(*) FROM before), 'no duplicates on a repeat';
END $$;
ROLLBACK TO again;

-- An id that changed (an area moved to another region) keeps its row.
SAVEPOINT renumbered;
UPDATE conanp_in SET id_anp = 'ANP00701901' WHERE id_anp = 'ANP00603901';
\i scripts/sql/import-conanp.sql
DO $$ BEGIN
  ASSERT (SELECT slug FROM public.places WHERE source_id = 'ANP00701901') = 'parque-nacional-prueba-chico-anp00603901', 'found by name';
  ASSERT NOT EXISTS (SELECT 1 FROM public.places WHERE source_id = 'ANP00603901'), 'not duplicated';
END $$;
ROLLBACK TO renumbered;

-- Files that must be refused.
CREATE FUNCTION pg_temp.expect(p_sql text, p_like text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE p_sql; EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE p_like THEN RETURN; END IF;
    RAISE EXCEPTION 'expected %, got %', p_like, SQLERRM;
  END;
  RAISE EXCEPTION 'accepted: expected %', p_like;
END $$;
\set import `cat scripts/sql/import-conanp.sql`
SAVEPOINT s;
DELETE FROM conanp_in WHERE id_anp <> 'ANP00901900';
SELECT pg_temp.expect(:'import', '%not importing%');
ROLLBACK TO s;
UPDATE conanp_in SET cat_manejo = 'XX' WHERE id_anp = 'ANP00901900';
SELECT pg_temp.expect(:'import', '%known category%');
ROLLBACK TO s;
UPDATE conanp_in SET wkt = 'POLYGON((19.3 -88.4,19.3 -88.3,19.4 -88.3,19.4 -88.4,19.3 -88.4))' WHERE id_anp = 'ANP00901900';
SELECT pg_temp.expect(:'import', '%shape in Mexico%');
ROLLBACK TO s;
UPDATE conanp_in SET id_anp = 'ANP00603901' WHERE id_anp = 'ANP00604902';
SELECT pg_temp.expect(:'import', '%repeats an area id%');
ROLLBACK TO s;

-- The outline sent to a map is light; the stored one is not touched.
DO $$
DECLARE g geography := ST_Buffer(ST_SetSRID(ST_MakePoint(-99, 19), 4326)::geometry, 0.5, 2000)::geography;
BEGIN
  ASSERT ST_NPoints(g::geometry) > 5000, 'fixture';
  ASSERT length(public.place_outline(g)::text) < 5000, 'light outline';
  ASSERT ST_IsValid(ST_GeomFromGeoJSON(public.place_outline(g)::text)), 'valid outline';
  ASSERT public.place_outline(ST_GeogFromText('POINT(-99 19)')) IS NOT NULL, 'a point has an outline too';
END $$;
ROLLBACK;
