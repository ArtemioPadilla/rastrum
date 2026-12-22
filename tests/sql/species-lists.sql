-- tests/sql/species-lists.sql
--
-- generate_list_slug(): a new species list gets a readable, unique slug
-- from its name. Run by db-validate after the schema is applied; one
-- transaction, rolled back.

BEGIN;

DO $$
DECLARE
  u  CONSTANT uuid := 'e8000000-0000-0000-0000-0000000000a1';
  u2 CONSTANT uuid := 'e8000000-0000-0000-0000-0000000000a2';
  got text;
  pre_id uuid;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u,  'lists-a@example.test'),
    (u2, 'lists-b@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES (u, 'lists_a'), (u2, 'lists_b')
  ON CONFLICT (id) DO NOTHING;

  -- Test slug-1: capitals are kept as letters, not dropped.
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u, 'Aves locales', '') RETURNING slug INTO got;
  IF got <> 'aves-locales' THEN RAISE EXCEPTION 'FAIL [slug-1]: "Aves locales" gave %', got; END IF;

  -- Test slug-2: accents become plain letters.
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u, 'Águilas de México', '') RETURNING slug INTO got;
  IF got <> 'aguilas-de-mexico' THEN RAISE EXCEPTION 'FAIL [slug-2]: "Águilas de México" gave %', got; END IF;
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u, 'Ñandúes y Pingüinos', '') RETURNING slug INTO got;
  IF got <> 'nandues-y-pinguinos' THEN RAISE EXCEPTION 'FAIL [slug-2]: "Ñandúes y Pingüinos" gave %', got; END IF;

  -- Test slug-3: no dashes at the ends, runs of other characters become one.
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u, '  --¡Mis   aves!--  ', '') RETURNING slug INTO got;
  IF got <> 'mis-aves' THEN RAISE EXCEPTION 'FAIL [slug-3]: "  --¡Mis   aves!--  " gave %', got; END IF;

  -- Test slug-4: nothing usable, or no name at all, gives "list".
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u, '🐦 ¿? !!', '') RETURNING slug INTO got;
  IF got <> 'list' THEN RAISE EXCEPTION 'FAIL [slug-4]: a name with no letters gave %', got; END IF;
  INSERT INTO public.species_lists (user_id, name_es, name_en, slug) VALUES (u, '', NULL, '') RETURNING slug INTO got;
  IF got <> 'list-1' THEN RAISE EXCEPTION 'FAIL [slug-4]: an empty name gave % (expected list-1 after list)', got; END IF;

  -- Test slug-5: the English name is used when the Spanish one is blank.
  INSERT INTO public.species_lists (user_id, name_es, name_en, slug) VALUES (u, ' ', 'Backyard Birds', '') RETURNING slug INTO got;
  IF got <> 'backyard-birds' THEN RAISE EXCEPTION 'FAIL [slug-5]: "Backyard Birds" gave %', got; END IF;
  INSERT INTO public.species_lists (user_id, name_es, name_en, slug) VALUES (u, 'Aves del jardín', 'Garden Birds', '') RETURNING slug INTO got;
  IF got <> 'aves-del-jardin' THEN RAISE EXCEPTION 'FAIL [slug-5]: with both names the Spanish one is used, got %', got; END IF;

  -- Test slug-6: unique per user; another user may reuse the same slug.
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u, 'Aves Locales', '') RETURNING slug INTO got;
  IF got <> 'aves-locales-1' THEN RAISE EXCEPTION 'FAIL [slug-6]: a second "Aves Locales" gave %', got; END IF;
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u, 'AVES  locales', '') RETURNING slug INTO got;
  IF got <> 'aves-locales-2' THEN RAISE EXCEPTION 'FAIL [slug-6]: a third gave %', got; END IF;
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u2, 'Aves locales', '') RETURNING slug INTO got;
  IF got <> 'aves-locales' THEN RAISE EXCEPTION 'FAIL [slug-6]: another user got %', got; END IF;

  -- Test slug-7: a slug the client sets is kept, and an update never rewrites one.
  INSERT INTO public.species_lists (user_id, name_es, slug) VALUES (u, 'Otra', 'mi-slug') RETURNING id, slug INTO pre_id, got;
  IF got <> 'mi-slug' THEN RAISE EXCEPTION 'FAIL [slug-7]: a given slug became %', got; END IF;
  UPDATE public.species_lists SET name_es = 'Nombre nuevo' WHERE id = pre_id;
  IF (SELECT slug FROM public.species_lists WHERE id = pre_id) <> 'mi-slug' THEN
    RAISE EXCEPTION 'FAIL [slug-7]: renaming a list changed its slug';
  END IF;
END $$;

ROLLBACK;
