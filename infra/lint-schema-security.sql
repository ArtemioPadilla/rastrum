-- Schema security invariants — pre-merge gate
-- ═══════════════════════════════════════════════════════════════════════════
-- Wired into .github/workflows/db-validate.yml. Run against the ephemeral
-- Postgres after the schema has been applied (and the second-pass idempotency
-- check has succeeded). Four checks; each emits a NOTICE on pass, a fatal
-- error with the offending list on fail. Run psql from the repo root: check 4
-- reads tests/sql/definer-exec-allowlist.txt by relative path.
--
-- Rationale lives in docs/specs/infra/supabase-schema.sql under the
-- "Security Advisor remediation — 2026-05-08" section, and in CLAUDE.md
-- under "Schema security invariants".

\set ON_ERROR_STOP on

-- ─────────────────────────────────────────────────────────────────────────
-- Check 1: every user-defined view in public must have security_invoker = true
-- ─────────────────────────────────────────────────────────────────────────
-- Extension-owned views (e.g. PostGIS's geography_columns, geometry_columns,
-- spatial_ref_sys) are exempt — their reloptions are the extension author's
-- call, not ours.
DO $check1$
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
    RAISE EXCEPTION E'Views without security_invoker=true (would bypass RLS):\n  - %', offenders;
  END IF;
  RAISE NOTICE 'check1: all public views are security_invoker ✓';
END
$check1$;

-- ─────────────────────────────────────────────────────────────────────────
-- Check 2: no user-defined SECURITY DEFINER function in public may be
--          callable by PUBLIC (the implicit catch-all role)
-- ─────────────────────────────────────────────────────────────────────────
-- pg_proc.proacl is null when the function uses the system default ACL,
-- which grants EXECUTE to PUBLIC. We treat null-ACL as "PUBLIC has execute"
-- and require an explicit ACL that doesn't include the empty grantee
-- (=X means "PUBLIC has EXECUTE"). The pg_has_role(...) check excludes
-- extension-owned functions whose ACL is managed by the extension itself.
DO $check2$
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
     -- Skip functions that came from an installed extension; their ACL is
     -- the extension author's call, not ours.
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
     );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION E'SECURITY DEFINER functions executable by PUBLIC (anon escalation risk):\n  - %\n\nFix: add `REVOKE EXECUTE ON FUNCTION public.fn(args) FROM PUBLIC;` after the function definition, then `GRANT EXECUTE ... TO authenticated` (or service_role) explicitly.', offenders;
  END IF;
  RAISE NOTICE 'check2: no SECURITY DEFINER function is PUBLIC-callable ✓';
END
$check2$;

-- ─────────────────────────────────────────────────────────────────────────
-- Check 3: every plpgsql / plpython / etc. function in public must have
--          search_path pinned in proconfig
-- ─────────────────────────────────────────────────────────────────────────
-- LANGUAGE sql functions whose body is a single SELECT/etc. don't strictly
-- need a search_path (they're parsed at definition time and bind their
-- references early), but pl* functions resolve names at execute time using
-- the caller's search_path unless overridden — so pin them.
DO $check3$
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
     AND l.lanname NOT IN ('sql', 'internal', 'c')   -- pl* languages only
     AND NOT EXISTS (
       SELECT 1
         FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) c
        WHERE c LIKE 'search_path=%'
     )
     -- Extension-owned functions don't need our search_path discipline.
     AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
     );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION E'pl* functions without SET search_path (search-path-shadow risk):\n  - %\n\nFix: append `SET search_path = public, extensions, pg_temp` to the function declaration, or rely on the bulk ALTER FUNCTION block at the end of supabase-schema.sql.', offenders;
  END IF;
  RAISE NOTICE 'check3: all pl* functions pin search_path ✓';
END
$check3$;

-- ─────────────────────────────────────────────────────────────────────────
-- Check 4: SECURITY DEFINER functions that anon/authenticated can EXECUTE
--          must be on tests/sql/definer-exec-allowlist.txt
-- ─────────────────────────────────────────────────────────────────────────
-- Default privileges grant every new function to authenticated, so a definer
-- function that only revokes from PUBLIC (check 2) is still callable by every signed-in user,
-- with the owner's privileges. That must be a deliberate, listed choice.
-- Trigger functions (not callable via rpc) and extension functions are
-- exempt. The list only shrinks: an entry that no longer exists or is no
-- longer executable fails too. Signatures are regprocedure text rendered
-- with search_path = pg_catalog (fully qualified).
CREATE TEMP TABLE IF NOT EXISTS _definer_exec_allowlist (line text);
TRUNCATE pg_temp._definer_exec_allowlist;
\copy pg_temp._definer_exec_allowlist (line) FROM 'tests/sql/definer-exec-allowlist.txt' WITH (FORMAT csv, DELIMITER E'\x1f', QUOTE E'\x1e')

DO $check4$
DECLARE
  unlisted text;
  stale    text;
  n_listed int;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);

  CREATE TEMP TABLE _definer_exec_actual ON COMMIT DROP AS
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

  CREATE TEMP TABLE _definer_exec_listed ON COMMIT DROP AS
  SELECT DISTINCT btrim(split_part(COALESCE(line, ''), '#', 1)) AS sig
    FROM pg_temp._definer_exec_allowlist
   WHERE btrim(split_part(COALESCE(line, ''), '#', 1)) <> '';

  SELECT count(*) INTO n_listed FROM pg_temp._definer_exec_listed;
  IF n_listed = 0 THEN
    RAISE EXCEPTION 'check4: tests/sql/definer-exec-allowlist.txt is empty or was not read (run psql from the repo root)';
  END IF;

  SELECT string_agg(a.sig, E'\n  - ' ORDER BY a.sig) INTO unlisted
    FROM pg_temp._definer_exec_actual a
   WHERE a.sig NOT IN (SELECT sig FROM pg_temp._definer_exec_listed);

  SELECT string_agg(l.sig, E'\n  - ' ORDER BY l.sig) INTO stale
    FROM pg_temp._definer_exec_listed l
   WHERE l.sig NOT IN (SELECT sig FROM pg_temp._definer_exec_actual);

  IF unlisted IS NOT NULL THEN
    RAISE EXCEPTION E'check4: SECURITY DEFINER functions executable by anon/authenticated but not in tests/sql/definer-exec-allowlist.txt:\n  - %\n\nFix: if signed-in users must not call it, `REVOKE EXECUTE ON FUNCTION <sig> FROM PUBLIC, anon, authenticated;` in supabase-schema.sql, beside its definition. Otherwise add the signature to the allowlist with a `# justification`.', unlisted;
  END IF;
  IF stale IS NOT NULL THEN
    RAISE EXCEPTION E'check4: stale entries in tests/sql/definer-exec-allowlist.txt (function gone, renamed, or no longer executable by anon/authenticated):\n  - %\n\nFix: delete these lines. The list only shrinks.', stale;
  END IF;
  RAISE NOTICE 'check4: % definer functions callable by anon/authenticated, all on the allowlist ✓', n_listed;
END
$check4$;

-- ─────────────────────────────────────────────────────────────────────────
-- Check 5: client-reachable readers of members' data apply the
--          private-profile rule, or are on
--          tests/sql/private-profile-reader-allowlist.txt
-- ─────────────────────────────────────────────────────────────────────────
-- RLS does not reach inside a SECURITY DEFINER function or a materialized
-- view, so each one anon/authenticated can call or read that touches a
-- member table must apply the rule (docs/runbooks/private-profiles.md) or
-- say why it need not. Plain views are invoker (check 1), so RLS covers
-- them. The list only shrinks, as in check 4.
CREATE TEMP TABLE IF NOT EXISTS _private_reader_allowlist (line text);
TRUNCATE pg_temp._private_reader_allowlist;
\copy pg_temp._private_reader_allowlist (line) FROM 'tests/sql/private-profile-reader-allowlist.txt' WITH (FORMAT csv, DELIMITER E'\x1f', QUOTE E'\x1e')

DO $check5$
DECLARE
  tables   constant text := '\m(public\.)?(observations|media_files|follows|user_badges|user_streaks|activity_events|species_lists)\M';
  rule     constant text := '(profiles_closed_to|profile_closed_to|can_see_facet|profile_privacy\s*->>\s*''profile''::text|profile_privacy\s*->>\s*''profile'')';
  unlisted text;
  stale    text;
  n_listed int;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);

  CREATE TEMP TABLE _private_reader_actual ON COMMIT DROP AS
  SELECT 'fn ' || p.oid::regprocedure::text AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.prosecdef
     AND p.prokind IN ('f', 'p')
     AND p.prorettype <> 'pg_catalog.trigger'::regtype
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
     AND (has_function_privilege('authenticated', p.oid, 'EXECUTE')
          OR has_function_privilege('anon', p.oid, 'EXECUTE'))
     AND p.prosrc ~* tables
     AND p.prosrc !~* rule
  UNION
  SELECT 'mv public.' || quote_ident(c.relname)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind = 'm'
     AND (has_table_privilege('authenticated', c.oid, 'SELECT')
          OR has_table_privilege('anon', c.oid, 'SELECT'))
     AND pg_get_viewdef(c.oid) ~* tables
     AND pg_get_viewdef(c.oid) !~* rule;

  CREATE TEMP TABLE _private_reader_listed ON COMMIT DROP AS
  SELECT DISTINCT btrim(split_part(COALESCE(line, ''), '#', 1)) AS sig
    FROM pg_temp._private_reader_allowlist
   WHERE btrim(split_part(COALESCE(line, ''), '#', 1)) <> '';

  SELECT count(*) INTO n_listed FROM pg_temp._private_reader_listed;
  IF n_listed = 0 THEN
    RAISE EXCEPTION 'check5: tests/sql/private-profile-reader-allowlist.txt is empty or was not read (run psql from the repo root)';
  END IF;

  SELECT string_agg(a.sig, E'\n  - ' ORDER BY a.sig) INTO unlisted
    FROM pg_temp._private_reader_actual a
   WHERE a.sig NOT IN (SELECT sig FROM pg_temp._private_reader_listed);

  SELECT string_agg(l.sig, E'\n  - ' ORDER BY l.sig) INTO stale
    FROM pg_temp._private_reader_listed l
   WHERE l.sig NOT IN (SELECT sig FROM pg_temp._private_reader_actual);

  IF unlisted IS NOT NULL THEN
    RAISE EXCEPTION E'check5: client-reachable definer functions / materialized views read member data without the private-profile rule:\n  - %\n\nFix: apply profiles_closed_to() / profile_closed_to() (docs/runbooks/private-profiles.md), or add the entry to tests/sql/private-profile-reader-allowlist.txt with a `# reason` (own rows only, unattributed counts, returns nothing).', unlisted;
  END IF;
  IF stale IS NOT NULL THEN
    RAISE EXCEPTION E'check5: stale entries in tests/sql/private-profile-reader-allowlist.txt (gone, no longer client-reachable, or now applies the rule):\n  - %\n\nFix: delete these lines. The list only shrinks.', stale;
  END IF;
  RAISE NOTICE 'check5: % member-data readers without the rule, all on the allowlist ✓', n_listed;
END
$check5$;
