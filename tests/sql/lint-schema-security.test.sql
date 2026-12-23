-- tests/sql/lint-schema-security.test.sql
--
-- Regression suite for infra/lint-schema-security.sql.
--
-- MAINTENANCE NOTE: these tests duplicate the invariants from
-- infra/lint-schema-security.sql. If you change the linter (add/remove
-- a check, change error message text), update these tests too. The
-- tests do NOT \i the linter file directly — they independently
-- re-run each check's offender query and assert that a known-bad
-- object would have been caught.
--
-- Strategy: inject a known-bad schema object inside a SAVEPOINT,
-- re-run the linter's offender query, RAISE EXCEPTION if the query
-- returns nothing (meaning the linter is broken), then ROLLBACK TO
-- SAVEPOINT so the next test case starts from a clean state. A final
-- positive case confirms the linter passes once every injected
-- violation is rolled back. psql -v ON_ERROR_STOP=1 fails the whole
-- file the moment any RAISE EXCEPTION fires.
--
-- SAVEPOINT / ROLLBACK TO SAVEPOINT must live at the TOP LEVEL —
-- Postgres rejects transaction control inside anonymous DO blocks
-- (only CREATE PROCEDURE bodies allow it, PG 11+). The DO block
-- contents are limited to the linter-replicating offender query +
-- the IF / RAISE.
--
-- Run via db-validate.yml after the schema has been applied:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--        -f tests/sql/lint-schema-security.test.sql

\set ON_ERROR_STOP on

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- Test 1: check1 catches a view without security_invoker
-- ─────────────────────────────────────────────────────────────────────────
SAVEPOINT t1;

CREATE VIEW public._test_bad_definer_view AS SELECT 1 AS col;

DO $test1$
DECLARE
  offenders text;
BEGIN
  SELECT string_agg(format('public.%I', c.relname), E'\n  - ' ORDER BY c.relname)
    INTO offenders
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind = 'v'
     AND NOT EXISTS (
       SELECT 1
         FROM unnest(COALESCE(c.reloptions, ARRAY[]::text[])) opt
        WHERE opt = 'security_invoker=true'
     )
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = c.oid AND d.deptype = 'e'
     );

  IF offenders IS NULL OR offenders NOT LIKE '%_test_bad_definer_view%' THEN
    RAISE EXCEPTION 'check1 did not detect _test_bad_definer_view — linter is broken';
  END IF;
  RAISE NOTICE 'check1: correctly detected view without security_invoker (%)', offenders;
END
$test1$;

ROLLBACK TO SAVEPOINT t1;

-- ─────────────────────────────────────────────────────────────────────────
-- Test 2: check2 catches a PUBLIC-callable SECURITY DEFINER function
-- ─────────────────────────────────────────────────────────────────────────
SAVEPOINT t2;

CREATE OR REPLACE FUNCTION public._test_bad_public_definer()
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN RETURN 1; END
$fn$;
-- Intentionally do NOT REVOKE EXECUTE FROM PUBLIC — that is the violation.

DO $test2$
DECLARE
  offenders text;
BEGIN
  SELECT string_agg(
           format('public.%I(%s)',
                  p.proname,
                  pg_get_function_identity_arguments(p.oid)),
           E'\n  - '
           ORDER BY p.proname
         )
    INTO offenders
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.prosecdef = true
     AND has_function_privilege('public', p.oid, 'EXECUTE')
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
     );

  IF offenders IS NULL OR offenders NOT LIKE '%_test_bad_public_definer%' THEN
    RAISE EXCEPTION 'check2 did not detect _test_bad_public_definer — linter is broken';
  END IF;
  RAISE NOTICE 'check2: correctly detected PUBLIC-callable SECURITY DEFINER function (%)', offenders;
END
$test2$;

ROLLBACK TO SAVEPOINT t2;

-- ─────────────────────────────────────────────────────────────────────────
-- Test 3: check3 catches a plpgsql function without search_path pinned
-- ─────────────────────────────────────────────────────────────────────────
SAVEPOINT t3;

CREATE OR REPLACE FUNCTION public._test_bad_search_path()
RETURNS int
LANGUAGE plpgsql
AS $fn$
BEGIN RETURN 1; END
$fn$;
-- No SET search_path = ... — that is the violation.

DO $test3$
DECLARE
  offenders text;
BEGIN
  SELECT string_agg(
           format('public.%I(%s)',
                  p.proname,
                  pg_get_function_identity_arguments(p.oid)),
           E'\n  - '
           ORDER BY p.proname
         )
    INTO offenders
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_language l ON l.oid = p.prolang
   WHERE n.nspname = 'public'
     AND p.prokind IN ('f', 'p')
     AND l.lanname NOT IN ('sql', 'internal', 'c')
     AND NOT EXISTS (
       SELECT 1
         FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) c
        WHERE c LIKE 'search_path=%'
     )
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
     );

  IF offenders IS NULL OR offenders NOT LIKE '%_test_bad_search_path%' THEN
    RAISE EXCEPTION 'check3 did not detect _test_bad_search_path — linter is broken';
  END IF;
  RAISE NOTICE 'check3: correctly detected plpgsql function without search_path (%)', offenders;
END
$test3$;

ROLLBACK TO SAVEPOINT t3;

-- ─────────────────────────────────────────────────────────────────────────
-- Test 4 (positive): linter passes against the already-applied schema
-- ─────────────────────────────────────────────────────────────────────────
-- After all injected SAVEPOINTs have been rolled back, the schema is clean
-- again. Re-run each check's offender query and assert each returns NULL.

DO $test4_check1$
DECLARE
  offenders text;
BEGIN
  SELECT string_agg(format('public.%I', c.relname), E'\n  - ' ORDER BY c.relname)
    INTO offenders
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind = 'v'
     AND NOT EXISTS (
       SELECT 1
         FROM unnest(COALESCE(c.reloptions, ARRAY[]::text[])) opt
        WHERE opt = 'security_invoker=true'
     )
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = c.oid AND d.deptype = 'e'
     );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION E'positive check1: schema has views without security_invoker:\n  - %', offenders;
  END IF;
  RAISE NOTICE 'positive check1: schema clean — no views missing security_invoker ✓';
END
$test4_check1$;

DO $test4_check2$
DECLARE
  offenders text;
BEGIN
  SELECT string_agg(
           format('public.%I(%s)',
                  p.proname,
                  pg_get_function_identity_arguments(p.oid)),
           E'\n  - '
           ORDER BY p.proname
         )
    INTO offenders
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.prosecdef = true
     AND has_function_privilege('public', p.oid, 'EXECUTE')
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
     );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION E'positive check2: schema has PUBLIC-callable SECURITY DEFINER functions:\n  - %', offenders;
  END IF;
  RAISE NOTICE 'positive check2: schema clean — no PUBLIC-callable definer functions ✓';
END
$test4_check2$;

DO $test4_check3$
DECLARE
  offenders text;
BEGIN
  SELECT string_agg(
           format('public.%I(%s)',
                  p.proname,
                  pg_get_function_identity_arguments(p.oid)),
           E'\n  - '
           ORDER BY p.proname
         )
    INTO offenders
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_language l ON l.oid = p.prolang
   WHERE n.nspname = 'public'
     AND p.prokind IN ('f', 'p')
     AND l.lanname NOT IN ('sql', 'internal', 'c')
     AND NOT EXISTS (
       SELECT 1
         FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) c
        WHERE c LIKE 'search_path=%'
     )
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
     );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION E'positive check3: schema has pl* functions without search_path:\n  - %', offenders;
  END IF;
  RAISE NOTICE 'positive check3: schema clean — all pl* functions pin search_path ✓';
END
$test4_check3$;

-- ─────────────────────────────────────────────────────────────────────────
-- Test 5: check4 (definer functions callable by anon/authenticated must be
-- on tests/sql/definer-exec-allowlist.txt; stale entries fail too)
-- ─────────────────────────────────────────────────────────────────────────
CREATE TEMP TABLE _t5_allowlist (line text) ON COMMIT DROP;
\copy pg_temp._t5_allowlist (line) FROM 'tests/sql/definer-exec-allowlist.txt' WITH (FORMAT csv, DELIMITER E'\x1f', QUOTE E'\x1e')

CREATE TEMP VIEW _t5_listed AS
  SELECT DISTINCT btrim(split_part(COALESCE(line, ''), '#', 1)) AS sig
    FROM pg_temp._t5_allowlist
   WHERE btrim(split_part(COALESCE(line, ''), '#', 1)) <> '';

CREATE TEMP VIEW _t5_actual AS
  SELECT p.oid::regprocedure::text AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.prosecdef
     AND p.prokind IN ('f', 'p')
     AND p.prorettype <> 'pg_catalog.trigger'::regtype
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
     )
     AND (has_function_privilege('authenticated', p.oid, 'EXECUTE')
          OR has_function_privilege('anon', p.oid, 'EXECUTE'));

SET LOCAL search_path = pg_catalog;

-- 5a: an unlisted definer function granted to authenticated is caught.
SAVEPOINT t5a;
CREATE FUNCTION public._test_unlisted_definer()
RETURNS int LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$ BEGIN RETURN 1; END $fn$;
REVOKE EXECUTE ON FUNCTION public._test_unlisted_definer() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public._test_unlisted_definer() TO authenticated;
DO $test5a$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_temp._t5_actual
     WHERE sig = 'public._test_unlisted_definer()'
       AND sig NOT IN (SELECT sig FROM pg_temp._t5_listed)
  ) THEN
    RAISE EXCEPTION 'check4 did not detect unlisted public._test_unlisted_definer() — linter is broken';
  END IF;
  RAISE NOTICE 'check4: correctly detected an unlisted definer function';
END
$test5a$;
ROLLBACK TO SAVEPOINT t5a;

-- 5b: a listed function that stops being executable is reported as stale.
SAVEPOINT t5b;
DO $test5b$
DECLARE
  v_sig text;
BEGIN
  SELECT sig INTO v_sig FROM pg_temp._t5_listed ORDER BY sig LIMIT 1;
  EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_sig);
  IF NOT EXISTS (
    SELECT 1 FROM pg_temp._t5_listed
     WHERE sig = v_sig AND sig NOT IN (SELECT sig FROM pg_temp._t5_actual)
  ) THEN
    RAISE EXCEPTION 'check4 did not report % as stale after revoke — linter is broken', v_sig;
  END IF;
  RAISE NOTICE 'check4: correctly reported a stale allowlist entry (%)', v_sig;
END
$test5b$;
ROLLBACK TO SAVEPOINT t5b;

-- 5c (positive): the current schema matches the allowlist exactly.
DO $test5c$
BEGIN
  IF EXISTS (SELECT sig FROM pg_temp._t5_actual EXCEPT SELECT sig FROM pg_temp._t5_listed)
     OR EXISTS (SELECT sig FROM pg_temp._t5_listed EXCEPT SELECT sig FROM pg_temp._t5_actual) THEN
    RAISE EXCEPTION 'positive check4: schema and tests/sql/definer-exec-allowlist.txt differ';
  END IF;
  RAISE NOTICE 'positive check4: allowlist matches the schema ✓';
END
$test5c$;

-- ─────────────────────────────────────────────────────────────────────────
-- Test 6: check5 (client-reachable definer functions and materialized views
-- that read member data apply the private-profile rule or are listed)
-- ─────────────────────────────────────────────────────────────────────────
CREATE TEMP TABLE _t6_allowlist (line text) ON COMMIT DROP;
\copy pg_temp._t6_allowlist (line) FROM 'tests/sql/private-profile-reader-allowlist.txt' WITH (FORMAT csv, DELIMITER E'\x1f', QUOTE E'\x1e')

CREATE TEMP VIEW _t6_listed AS
  SELECT DISTINCT btrim(split_part(COALESCE(line, ''), '#', 1)) AS sig
    FROM pg_temp._t6_allowlist
   WHERE btrim(split_part(COALESCE(line, ''), '#', 1)) <> '';

-- Same predicate as check5 in infra/lint-schema-security.sql.
CREATE TEMP VIEW _t6_actual AS
  WITH re AS (
    SELECT '\m(public\.)?(observations|media_files|follows|user_badges|user_streaks|activity_events|species_lists)\M'::text AS tables,
           '(profiles_closed_to|profile_closed_to|can_see_facet|profile_privacy\s*->>\s*''profile''::text|profile_privacy\s*->>\s*''profile'')'::text AS rule
  )
  SELECT 'fn ' || p.oid::regprocedure::text AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace, re
   WHERE n.nspname = 'public'
     AND p.prosecdef
     AND p.prokind IN ('f', 'p')
     AND p.prorettype <> 'pg_catalog.trigger'::regtype
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
     AND (has_function_privilege('authenticated', p.oid, 'EXECUTE')
          OR has_function_privilege('anon', p.oid, 'EXECUTE'))
     AND p.prosrc ~* re.tables
     AND p.prosrc !~* re.rule
  UNION
  SELECT 'mv public.' || quote_ident(c.relname)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace, re
   WHERE n.nspname = 'public'
     AND c.relkind = 'm'
     AND (has_table_privilege('authenticated', c.oid, 'SELECT')
          OR has_table_privilege('anon', c.oid, 'SELECT'))
     AND pg_get_viewdef(c.oid) ~* re.tables
     AND pg_get_viewdef(c.oid) !~* re.rule;

-- 6a: a definer function signed-in users can call that reads observations
-- without the rule is caught.
SAVEPOINT t6a;
CREATE FUNCTION public._test_private_reader()
RETURNS bigint LANGUAGE sql SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$ SELECT count(*) FROM public.observations $fn$;
REVOKE EXECUTE ON FUNCTION public._test_private_reader() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public._test_private_reader() TO authenticated;
DO $test6a$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_temp._t6_actual WHERE sig = 'fn public._test_private_reader()') THEN
    RAISE EXCEPTION 'check5 did not detect public._test_private_reader() — linter is broken';
  END IF;
  RAISE NOTICE 'check5: correctly detected a definer reader without the rule';
END
$test6a$;
ROLLBACK TO SAVEPOINT t6a;

-- 6b: the same function applying the rule passes.
SAVEPOINT t6b;
CREATE FUNCTION public._test_private_reader()
RETURNS bigint LANGUAGE sql SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$ SELECT count(*) FROM public.observations o
         WHERE NOT public.profile_closed_to(o.observer_id, auth.uid()) $fn$;
REVOKE EXECUTE ON FUNCTION public._test_private_reader() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public._test_private_reader() TO authenticated;
DO $test6b$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_temp._t6_actual WHERE sig = 'fn public._test_private_reader()') THEN
    RAISE EXCEPTION 'check5 flagged a reader that applies the rule — linter is broken';
  END IF;
  RAISE NOTICE 'check5: a reader that applies the rule passes';
END
$test6b$;
ROLLBACK TO SAVEPOINT t6b;

-- 6c: a materialized view anon can read that reads follows is caught.
SAVEPOINT t6c;
CREATE MATERIALIZED VIEW public._test_private_mv AS
  SELECT follower_id, followee_id FROM public.follows WITH NO DATA;
GRANT SELECT ON public._test_private_mv TO anon;
DO $test6c$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_temp._t6_actual WHERE sig = 'mv public._test_private_mv') THEN
    RAISE EXCEPTION 'check5 did not detect public._test_private_mv — linter is broken';
  END IF;
  RAISE NOTICE 'check5: correctly detected a materialized view without the rule';
END
$test6c$;
ROLLBACK TO SAVEPOINT t6c;

-- 6d (positive): the current schema matches the allowlist exactly.
DO $test6d$
BEGIN
  IF EXISTS (SELECT sig FROM pg_temp._t6_actual EXCEPT SELECT sig FROM pg_temp._t6_listed)
     OR EXISTS (SELECT sig FROM pg_temp._t6_listed EXCEPT SELECT sig FROM pg_temp._t6_actual) THEN
    RAISE EXCEPTION 'positive check5: schema and tests/sql/private-profile-reader-allowlist.txt differ';
  END IF;
  RAISE NOTICE 'positive check5: allowlist matches the schema ✓';
END
$test6d$;

COMMIT;

\echo 'lint-schema-security regression suite passed: 7 negative + 6 positive checks'
