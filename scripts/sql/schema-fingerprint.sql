-- schema-drift-report: one line per object in schema public,
--   <kind>|<qualified name>|<md5 fingerprint>
-- sorted, for diffing production against a fresh apply of the schema file.
--
-- Read-only: one SELECT over the catalogs. Fingerprints are md5s of the
-- object's definition (types, defaults, bodies, quals, grants), so the
-- output can be printed by name without printing any definition, body or
-- row data (Actions logs are public). Grants are one line per grant, with
-- an empty fingerprint: their presence is the fact.
--
-- Extension-owned objects (pg_depend deptype 'e', e.g. PostGIS) are
-- excluded, and so is everything on an extension-owned relation.
--
-- pg_get_*def and format_type qualify a name only when its schema is not on
-- the search_path, so both databases must render with the same path
-- (production's default also has `extensions`, a fresh psql session does
-- not). SET is allowed in a read-only transaction. DISTINCT: aclexplode
-- returns one row per grantor, and the same grant can come from two.
--
-- Read-only by construction: everything runs in one READ ONLY transaction
-- that is rolled back, and the guard below aborts unless Postgres agrees it
-- is read-only. Session options (PGOPTIONS) are not enough on their own:
-- Supabase's connection pooler drops them. Settings are SET LOCAL for the
-- same reason.
\set QUIET on
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
DO $guard$
BEGIN
  IF current_setting('transaction_read_only') <> 'on' THEN
    RAISE EXCEPTION 'schema-fingerprint: transaction is not read-only';
  END IF;
END
$guard$;
SET LOCAL search_path = public, extensions, pg_temp;
SET LOCAL statement_timeout = '120s';
WITH
ns AS (
  SELECT oid FROM pg_namespace WHERE nspname = 'public'
),
ext_objs AS (
  SELECT classid, objid FROM pg_depend WHERE deptype = 'e'
),
rels AS (
  SELECT c.oid, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
         c.reloptions, c.relacl, c.relowner
    FROM pg_class c
   WHERE c.relnamespace = (SELECT oid FROM ns)
     AND NOT EXISTS (SELECT 1 FROM ext_objs e
                      WHERE e.classid = 'pg_class'::regclass AND e.objid = c.oid)
),
procs AS (
  SELECT p.oid, p.proname, p.prokind, p.prorettype, p.prolang, p.prosecdef,
         p.proconfig, p.prosrc, p.provolatile, p.proacl, p.proowner,
         format('public.%I(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) AS qname
    FROM pg_proc p
   WHERE p.pronamespace = (SELECT oid FROM ns)
     AND NOT EXISTS (SELECT 1 FROM ext_objs e
                      WHERE e.classid = 'pg_proc'::regclass AND e.objid = p.oid)
),
grantees AS (
  SELECT 0::oid AS oid, 'PUBLIC' AS name
  UNION ALL
  SELECT oid, rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
),
lines(kind, name, fp) AS (
  -- tables (incl. partitioned): RLS flags and options
  SELECT 'table', format('public.%I', r.relname),
         md5(concat_ws('|', r.relkind, r.relrowsecurity, r.relforcerowsecurity, r.reloptions::text))
    FROM rels r WHERE r.relkind IN ('r', 'p')

  UNION ALL
  -- columns of tables, views and matviews: type, not null, default, generated, identity
  SELECT 'column', format('public.%I.%I', r.relname, a.attname),
         md5(concat_ws('|', format_type(a.atttypid, a.atttypmod), a.attnotnull,
                       pg_get_expr(d.adbin, d.adrelid), a.attgenerated, a.attidentity))
    FROM rels r
    JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE r.relkind IN ('r', 'p', 'v', 'm')

  UNION ALL
  -- views and materialized views: definition and options (security_invoker)
  SELECT CASE r.relkind WHEN 'v' THEN 'view' ELSE 'matview' END, format('public.%I', r.relname),
         md5(concat_ws('|', pg_get_viewdef(r.oid), r.reloptions::text))
    FROM rels r WHERE r.relkind IN ('v', 'm')

  UNION ALL
  -- sequences (existence; their grants are listed below)
  SELECT 'sequence', format('public.%I', r.relname), ''
    FROM rels r WHERE r.relkind = 'S'

  UNION ALL
  -- indexes
  SELECT 'index', format('public.%I', i.relname), md5(pg_get_indexdef(i.oid))
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN rels r ON r.oid = x.indrelid

  UNION ALL
  -- constraints on tables (check, fk, pk, unique, exclusion, not-null in PG 18+)
  SELECT 'constraint', format('public.%I.%I', r.relname, c.conname), md5(pg_get_constraintdef(c.oid))
    FROM pg_constraint c JOIN rels r ON r.oid = c.conrelid

  UNION ALL
  -- functions and procedures: full signature (defaults included), return
  -- type, language, volatility, security definer, config, body
  SELECT CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' ELSE 'function' END,
         p.qname,
         md5(concat_ws('|', pg_get_function_arguments(p.oid), format_type(p.prorettype, NULL),
                       l.lanname, p.provolatile, p.prosecdef, p.proconfig::text, p.prosrc))
    FROM procs p JOIN pg_language l ON l.oid = p.prolang

  UNION ALL
  -- EXECUTE for PUBLIC / anon / authenticated (a NULL acl is the default:
  -- owner + PUBLIC)
  SELECT 'execute_grant', format('%s to %s', p.qname, g.name), ''
    FROM procs p
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
    JOIN grantees g ON g.oid = x.grantee
   WHERE x.privilege_type = 'EXECUTE'

  UNION ALL
  -- triggers (user-defined, not constraint-internal)
  SELECT 'trigger', format('public.%I.%I', r.relname, t.tgname),
         md5(concat_ws('|', t.tgenabled, pg_get_triggerdef(t.oid)))
    FROM pg_trigger t JOIN rels r ON r.oid = t.tgrelid
   WHERE NOT t.tgisinternal

  UNION ALL
  -- RLS policies
  SELECT 'policy', format('public.%I.%I', r.relname, p.polname),
         md5(concat_ws('|', p.polcmd, p.polpermissive,
                       (SELECT string_agg(CASE WHEN ro = 0 THEN 'public' ELSE ro::regrole::text END, ',' ORDER BY 1)
                          FROM unnest(p.polroles) ro),
                       pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)))
    FROM pg_policy p JOIN rels r ON r.oid = p.polrelid

  UNION ALL
  -- table, view and sequence privileges for PUBLIC / anon / authenticated
  SELECT 'table_grant', format('public.%I to %s: %s', r.relname, g.name, x.privilege_type), ''
    FROM rels r
    CROSS JOIN LATERAL aclexplode(coalesce(r.relacl,
      acldefault(CASE WHEN r.relkind = 'S' THEN 's' ELSE 'r' END::"char", r.relowner))) x
    JOIN grantees g ON g.oid = x.grantee
   WHERE r.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')

  UNION ALL
  -- column privileges for PUBLIC / anon / authenticated
  SELECT 'column_grant', format('public.%I.%I to %s: %s', r.relname, a.attname, g.name, x.privilege_type), ''
    FROM rels r
    JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
    CROSS JOIN LATERAL aclexplode(a.attacl) x
    JOIN grantees g ON g.oid = x.grantee
)
SELECT DISTINCT kind || '|' || name || '|' || fp AS line FROM lines ORDER BY line;
ROLLBACK;
