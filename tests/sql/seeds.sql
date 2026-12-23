-- Seeds under docs/specs/infra/, after db-validate has applied each twice.
-- taxon-traits-seed.sql: the curated marks reach taxon_traits for taxa
-- that exist when the seed runs and for taxa created or renamed later.
-- Everything runs in one transaction that is rolled back.
\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_n       integer;
  v_taxon   uuid;
  v_other   uuid;
  v_user    uuid := 'a5eed000-0000-4000-8000-000000000001';
BEGIN
  SELECT count(*) INTO v_n FROM public.taxon_traits_curated;
  ASSERT v_n = 36, format('curated rows: %s', v_n);

  -- A taxon created after the seed gets both languages at once.
  INSERT INTO public.taxa (scientific_name) VALUES ('Procyon lotor')
    ON CONFLICT (scientific_name) DO UPDATE SET scientific_name = EXCLUDED.scientific_name
    RETURNING id INTO v_taxon;
  SELECT count(*) INTO v_n FROM public.taxon_traits tt
    JOIN public.taxon_traits_curated c ON c.scientific_name = 'Procyon lotor' AND c.lang = tt.lang
   WHERE tt.taxon_id = v_taxon AND tt.trait_marks = c.trait_marks AND tt.source_url IS NOT DISTINCT FROM c.source_url;
  ASSERT v_n = 2, format('new taxon linked rows: %s', v_n);

  -- A taxon renamed to a curated name is linked too.
  INSERT INTO public.taxa (scientific_name) VALUES ('Amanita sp. seeds-test') RETURNING id INTO v_other;
  SELECT count(*) INTO v_n FROM public.taxon_traits WHERE taxon_id = v_other;
  ASSERT v_n = 0, 'an uncurated taxon gets no marks';
  DELETE FROM public.taxa WHERE scientific_name = 'Amanita muscaria';
  UPDATE public.taxa SET scientific_name = 'Amanita muscaria' WHERE id = v_other;
  SELECT count(*) INTO v_n FROM public.taxon_traits WHERE taxon_id = v_other;
  ASSERT v_n = 2, format('renamed taxon linked rows: %s', v_n);

  -- A taxon that already exists when the seed adds its marks (production:
  -- the seed's closing link_curated_taxon_traits() call).
  INSERT INTO public.taxa (scientific_name) VALUES ('Taxon seeds-test')
    RETURNING id INTO v_other;
  INSERT INTO public.taxon_traits_curated (scientific_name, lang, trait_marks)
    VALUES ('Taxon seeds-test', 'en', ARRAY['mark']);
  ASSERT NOT EXISTS (SELECT 1 FROM public.taxon_traits WHERE taxon_id = v_other), 'not linked before the call';
  ASSERT public.link_curated_taxon_traits() = 1, 'the call links the existing taxon';
  DELETE FROM public.taxon_traits_curated WHERE scientific_name = 'Taxon seeds-test';

  -- Linking again changes nothing.
  ASSERT public.link_curated_taxon_traits() = 0, 'a second link writes no rows';

  -- An expert's edit is kept when the curated marks change.
  INSERT INTO auth.users (id, email) VALUES (v_user, 'seeds-test@test.rastrum') ON CONFLICT DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (v_user, 'seeds_test', 'Seeds') ON CONFLICT DO NOTHING;
  UPDATE public.taxon_traits SET trait_marks = ARRAY['expert mark'], updated_by = v_user
   WHERE taxon_id = v_taxon AND lang = 'en';
  UPDATE public.taxon_traits_curated SET trait_marks = ARRAY['changed seed mark']
   WHERE scientific_name = 'Procyon lotor';
  PERFORM public.link_curated_taxon_traits();
  ASSERT (SELECT trait_marks FROM public.taxon_traits WHERE taxon_id = v_taxon AND lang = 'en') = ARRAY['expert mark'],
    'expert-edited row kept';
  ASSERT (SELECT trait_marks FROM public.taxon_traits WHERE taxon_id = v_taxon AND lang = 'es') = ARRAY['changed seed mark'],
    'unedited row follows the seed';

  -- The trigger function runs as its owner, whoever inserts the taxon.
  ASSERT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.taxa_link_curated_traits()'::regprocedure),
    'trigger function is SECURITY DEFINER';

  -- Server-only: clients can neither read the curated table nor link.
  ASSERT NOT has_table_privilege('anon', 'public.taxon_traits_curated', 'SELECT'), 'anon cannot read curated';
  ASSERT NOT has_table_privilege('authenticated', 'public.taxon_traits_curated', 'SELECT'), 'authenticated cannot read curated';
  ASSERT NOT has_function_privilege('anon', 'public.link_curated_taxon_traits(uuid)', 'EXECUTE'), 'anon cannot link';
  ASSERT NOT has_function_privilege('authenticated', 'public.link_curated_taxon_traits(uuid)', 'EXECUTE'), 'authenticated cannot link';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.taxon_traits_curated'::regclass), 'RLS on curated';

  RAISE NOTICE 'seeds: all assertions passed';
END $$;

ROLLBACK;
