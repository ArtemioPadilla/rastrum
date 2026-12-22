-- Loads CONANP's federal protected areas from the temp table conanp_in
-- (wkt, id_anp, nombre, cat_manejo, estados) into public.places. Runs inside
-- the caller's transaction (scripts/import-conanp.ts; tests in
-- tests/sql/conanp-import.sql), so a dry run is the same work rolled back.
--
-- An area keeps its row, slug and link across editions. It is found by
-- CONANP's id, else by its full name among the system's protected areas.
-- An area missing from a new edition stays; the count is reported.
CREATE FUNCTION pg_temp.name_key(p text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(
           regexp_replace(translate(lower(p), 'áéíóúüñ', 'aeiouun'), '[''’`´]', '', 'g'),
           '[^a-z0-9]+', ' ', 'g'));
$$;

DO $conanp$
DECLARE
  v_in int; v_known int; v_new int; v_changed int; v_gone int; v_moved int := 0;
  v_bad text;
  r record;
  v_place uuid;
BEGIN
  CREATE TEMP TABLE conanp_area ON COMMIT DROP AS
  SELECT btrim(i.id_anp) AS source_id,
         c.label || ' ' || btrim(i.nombre) AS name,
         pg_temp.name_key(c.label || ' ' || btrim(i.nombre)) AS key,
         nullif(btrim(i.estados), '') AS states,
         ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_Force2D(ST_GeomFromText(i.wkt, 4326))), 3)) AS geom,
         NULL::uuid AS place_id
    FROM conanp_in i
    LEFT JOIN (VALUES
      ('APFF', 'Área de Protección de Flora y Fauna'),
      ('APRN', 'Área de Protección de Recursos Naturales'),
      ('MN',   'Monumento Natural'),
      ('PN',   'Parque Nacional'),
      ('RB',   'Reserva de la Biosfera'),
      ('SANT', 'Santuario')) AS c(code, label) ON c.code = btrim(i.cat_manejo);

  -- The file must look like the one this was written for.
  SELECT count(*) INTO v_in FROM conanp_area;
  SELECT count(*) INTO v_known FROM public.places WHERE source = 'conanp';
  IF v_in = 0 OR v_in < v_known * 0.9 THEN
    RAISE EXCEPTION 'the file has % areas and % are loaded: not importing', v_in, v_known;
  END IF;
  SELECT string_agg(coalesce(source_id, '?'), ', ') INTO v_bad FROM conanp_area
   WHERE coalesce(source_id, '') = '' OR name IS NULL OR geom IS NULL OR ST_IsEmpty(geom)
      OR ST_XMin(geom) < -120 OR ST_XMax(geom) > -84 OR ST_YMin(geom) < 10 OR ST_YMax(geom) > 34;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'areas without an id, a known category or a shape in Mexico: %', left(v_bad, 200);
  END IF;
  IF EXISTS (SELECT 1 FROM conanp_area GROUP BY source_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'the file repeats an area id';
  END IF;

  UPDATE conanp_area a SET place_id = p.id
    FROM public.places p WHERE p.source = 'conanp' AND p.source_id = a.source_id;
  UPDATE conanp_area a SET place_id = m.id
    FROM (SELECT DISTINCT ON (a2.source_id) a2.source_id, p.id
            FROM conanp_area a2
            JOIN public.places p ON pg_temp.name_key(p.name) = a2.key
           WHERE a2.place_id IS NULL
             AND p.place_type = 'protected_area' AND p.created_by IS NULL
             AND NOT EXISTS (SELECT 1 FROM conanp_area t WHERE t.place_id = p.id)
           ORDER BY a2.source_id, p.created_at) m
   WHERE a.source_id = m.source_id;
  IF EXISTS (SELECT 1 FROM conanp_area WHERE place_id IS NOT NULL GROUP BY place_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'two areas in the file match one place';
  END IF;

  UPDATE public.places p
     SET name = a.name, geometry = a.geom::geography, source = 'conanp', source_id = a.source_id,
         country_code = 'MX', state_province = a.states, updated_at = now()
    FROM conanp_area a
   WHERE p.id = a.place_id
     AND ((p.name, p.source, p.source_id, p.country_code, p.state_province)
            IS DISTINCT FROM (a.name, 'conanp', a.source_id, 'MX', a.states)
          OR ST_AsBinary(p.geometry::geometry) IS DISTINCT FROM ST_AsBinary(a.geom));
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  INSERT INTO public.places (slug, name, place_type, geometry, source, source_id, country_code, state_province)
  SELECT CASE WHEN n.rn = 1 AND NOT EXISTS (SELECT 1 FROM public.places x WHERE x.slug = n.slug)
              THEN n.slug ELSE n.slug || '-' || lower(n.source_id) END,
         n.name, 'protected_area', n.geom::geography, 'conanp', n.source_id, 'MX', n.states
    FROM (SELECT a.*, replace(a.key, ' ', '-') AS slug,
                 row_number() OVER (PARTITION BY a.key ORDER BY a.source_id) AS rn
            FROM conanp_area a WHERE a.place_id IS NULL) n;
  GET DIAGNOSTICS v_new = ROW_COUNT;

  SELECT count(*) INTO v_gone FROM public.places p
   WHERE p.source = 'conanp' AND NOT EXISTS (SELECT 1 FROM conanp_area a WHERE a.source_id = p.source_id);

  -- Observations move to the area that now contains them, at public
  -- precision (observation_place_for). Same loop as the schema's backfill.
  FOR r IN SELECT id, location, obscure_level, place_id FROM public.observations WHERE location IS NOT NULL LOOP
    v_place := public.observation_place_for(r.location, r.obscure_level);
    IF v_place IS DISTINCT FROM r.place_id THEN
      UPDATE public.observations SET place_id = v_place WHERE id = r.id;
      v_moved := v_moved + 1;
    END IF;
  END LOOP;
  PERFORM public.prune_orphan_auto_places();
  PERFORM public.refresh_place_stats();

  RAISE NOTICE '% areas in the file: % new, % updated, % unchanged; % loaded before and not in the file; % observations changed place',
    v_in, v_new, v_changed, v_in - v_new - v_changed, v_gone, v_moved;
END;
$conanp$;
