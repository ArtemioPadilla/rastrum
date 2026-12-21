-- schema-drift-report: schemas that give anon or authenticated USAGE but
-- should not. Prints `<schema>|<role>` for each offender, nothing when
-- clean; the workflow fails on any output.
--
-- Allowed: public (the API), extensions (shared extension functions) and
-- the schemas Supabase itself manages and exposes. Everything else is
-- private by default, including `archive` (where superseded objects are
-- kept for the record): granting it USAGE would put retired tables and
-- functions back in reach of the API roles. Names and role names only.
--
-- Read-only, like schema-fingerprint.sql.
\set QUIET on
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
DO $guard$
BEGIN
  IF current_setting('transaction_read_only') <> 'on' THEN
    RAISE EXCEPTION 'schema-usage-check: transaction is not read-only';
  END IF;
END
$guard$;
SET LOCAL statement_timeout = '30s';
SELECT n.nspname || '|' || r.rolname
  FROM pg_namespace n
  CROSS JOIN pg_roles r
 WHERE r.rolname IN ('anon', 'authenticated')
   AND has_schema_privilege(r.oid, n.oid, 'USAGE')
   AND n.nspname NOT IN (
         'public', 'extensions',
         -- Supabase-managed
         'auth', 'storage', 'graphql', 'graphql_public', 'realtime',
         'supabase_functions', 'net', 'cron', 'vault', 'pgsodium',
         'pgsodium_masks', 'pgbouncer', 'supabase_migrations', '_realtime',
         '_analytics', 'information_schema')
   AND n.nspname NOT LIKE 'pg\_%'
 ORDER BY 1;
ROLLBACK;
