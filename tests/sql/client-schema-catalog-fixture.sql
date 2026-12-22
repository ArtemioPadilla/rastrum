-- Fixture for the contracts job's catalog self-test
-- (scripts/client-schema-catalog.sql): CHECK lists on one column
-- intersect, varchar lists and escaped quotes are read, and a CHECK that is
-- more than a literal list is ignored; and scripts/plpgsql-check.sql skips
-- a trigger function attached to no table instead of aborting. Created
-- before the dumps and dropped right after.
CREATE TABLE public.ci_catalog_fixture (
  kind text CHECK (kind IN ('a', 'b')),
  vc   varchar(10) CHECK (vc IN ('x', 'y''z')),
  mix  text CHECK (mix IN ('p', 'q') AND length(mix) = 1)
);
ALTER TABLE public.ci_catalog_fixture ADD CONSTRAINT ci_catalog_fixture_kind_more CHECK (kind IN ('a', 'b', 'c'));
CREATE UNIQUE INDEX ci_catalog_fixture_vc_partial ON public.ci_catalog_fixture (vc) WHERE kind = 'a';
CREATE FUNCTION public.ci_catalog_fixture_unattached() RETURNS trigger
  LANGUAGE plpgsql SET search_path = public, pg_temp AS $$ BEGIN RETURN NEW; END $$;
