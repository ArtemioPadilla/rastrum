-- schema-drift-report: production's default privileges, as the
-- ALTER DEFAULT PRIVILEGES statements that reproduce them on a fresh
-- database, so its objects get the grants production would give them.
-- Without this the fresh side guesses (Supabase's defaults depend on
-- project settings: this project has "automatically expose new tables"
-- off), and every grant difference shows up as drift.
--
-- Only rows of the connecting role (the one db-apply creates objects as),
-- for schema public or global, and only grantees PUBLIC, anon,
-- authenticated and service_role. The workflow checks every line against a
-- strict pattern before running it. Global rows replace Postgres' built-in
-- defaults (e.g. EXECUTE for PUBLIC), so each one starts with a REVOKE of
-- PUBLIC's built-in privilege.
--
-- Read-only, like schema-fingerprint.sql.
\set QUIET on
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
DO $guard$
BEGIN
  IF current_setting('transaction_read_only') <> 'on' THEN
    RAISE EXCEPTION 'schema-default-acl: transaction is not read-only';
  END IF;
END
$guard$;
SET LOCAL statement_timeout = '60s';
WITH d AS (
  SELECT d.defaclnamespace, d.defaclobjtype, d.defaclacl
    FROM pg_default_acl d
   WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
     AND (d.defaclnamespace = 0 OR d.defaclnamespace = 'public'::regnamespace)
),
objtype AS (
  SELECT * FROM (VALUES ('r', 'TABLES'), ('S', 'SEQUENCES'), ('f', 'FUNCTIONS'), ('T', 'TYPES')) v(t, word)
),
grants AS (
  SELECT d.defaclnamespace, o.word,
         CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END AS grantee,
         x.privilege_type
    FROM d
    JOIN objtype o ON o.t = d.defaclobjtype::text
    CROSS JOIN LATERAL aclexplode(d.defaclacl) x
),
stmts AS (
  -- a global row replaces the built-in default: start from nothing for PUBLIC
  SELECT 0 AS ord, format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON %s FROM PUBLIC;', o.word) AS line
    FROM d JOIN objtype o ON o.t = d.defaclobjtype::text
   WHERE d.defaclnamespace = 0
  UNION ALL
  SELECT 1, format('ALTER DEFAULT PRIVILEGES%s GRANT %s ON %s TO %s;',
                   CASE WHEN defaclnamespace = 0 THEN '' ELSE ' IN SCHEMA public' END,
                   string_agg(privilege_type, ', ' ORDER BY privilege_type), word, grantee)
    FROM grants
   WHERE grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
   GROUP BY defaclnamespace, word, grantee
)
SELECT line FROM stmts ORDER BY ord, line;
ROLLBACK;
