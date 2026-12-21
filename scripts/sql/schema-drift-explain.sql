-- schema-drift-report: facts about production-only objects, to help decide
-- whether to adopt, drop or allowlist them. Run with
--   psql -v targets='[{"kind":"index","name":"public.x"}, …]'
-- (the report's production-only list). Prints
--   <kind> <name>|<fact>|<value>
-- where every value is a name, a boolean or a count: never a definition, a
-- body or row data (Actions logs are public).
--
--   index     same_definition_as  other indexes identical apart from the name
--             same_columns_as     other indexes on the same table and keys,
--                                 ignoring UNIQUE and the access method
--   function  security_definer, execute_by (roles), depended_on_by (catalog
--             dependents: views, triggers, defaults, policies), mentioned_by
--             (other functions whose body names it)
--   table     rows, inbound_fks (constraints), depended_on_by (views,
--             matviews), mentioned_by (functions whose body names it)
--
-- Read-only, like schema-fingerprint.sql.
\set QUIET on
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
DO $guard$
BEGIN
  IF current_setting('transaction_read_only') <> 'on' THEN
    RAISE EXCEPTION 'schema-drift-explain: transaction is not read-only';
  END IF;
END
$guard$;
SET LOCAL search_path = public, extensions, pg_temp;
SET LOCAL statement_timeout = '120s';
WITH
targets AS (
  SELECT t->>'kind' AS kind, t->>'name' AS name
    FROM jsonb_array_elements(:'targets'::jsonb) t
),
rels AS (
  SELECT c.oid, c.relname, c.relkind, format('public.%I', c.relname) AS qname
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
),
procs AS (
  SELECT p.oid, p.proname, p.prosecdef, p.proacl, p.proowner, p.prosrc,
         format('public.%I(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) AS qname
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
),
-- index definitions without their own name, and without UNIQUE / method
idx AS (
  SELECT r.oid, r.qname, x.indrelid,
         regexp_replace(pg_get_indexdef(r.oid), '^CREATE (UNIQUE )?INDEX \S+ ON ', 'CREATE \1INDEX ON ') AS same_def,
         regexp_replace(regexp_replace(pg_get_indexdef(r.oid), '^CREATE (UNIQUE )?INDEX \S+ ON ', 'INDEX ON '),
                        ' USING \w+ ', ' ') AS same_cols
    FROM rels r JOIN pg_index x ON x.indexrelid = r.oid
),
t_index AS (
  SELECT t.kind, t.name, i.* FROM targets t JOIN idx i ON i.qname = t.name WHERE t.kind = 'index'
),
t_func AS (
  SELECT t.kind, t.name, p.* FROM targets t JOIN procs p ON p.qname = t.name
   WHERE t.kind IN ('function', 'procedure', 'aggregate')
),
t_table AS (
  SELECT t.kind, t.name, r.* FROM targets t JOIN rels r ON r.qname = t.name AND r.relkind IN ('r', 'p')
   WHERE t.kind = 'table'
),
facts(obj, fact, value) AS (
  -- indexes
  SELECT ti.kind || ' ' || ti.name, 'same_definition_as',
         coalesce((SELECT string_agg(o.qname, ', ' ORDER BY o.qname) FROM idx o
                    WHERE o.oid <> ti.oid AND o.same_def = ti.same_def), 'none')
    FROM t_index ti
  UNION ALL
  SELECT ti.kind || ' ' || ti.name, 'same_columns_as',
         coalesce((SELECT string_agg(o.qname, ', ' ORDER BY o.qname) FROM idx o
                    WHERE o.oid <> ti.oid AND o.indrelid = ti.indrelid AND o.same_cols = ti.same_cols), 'none')
    FROM t_index ti

  -- functions
  UNION ALL
  SELECT tf.kind || ' ' || tf.name, 'security_definer', tf.prosecdef::text FROM t_func tf
  UNION ALL
  SELECT tf.kind || ' ' || tf.name, 'execute_by',
         coalesce((SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END, ', ')
                     FROM aclexplode(coalesce(tf.proacl, acldefault('f', tf.proowner))) x
                    WHERE x.privilege_type = 'EXECUTE'), 'none')
    FROM t_func tf
  UNION ALL
  SELECT tf.kind || ' ' || tf.name, 'depended_on_by',
         coalesce((SELECT string_agg(DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid), '; ')
                     FROM pg_depend d
                    WHERE d.refclassid = 'pg_proc'::regclass AND d.refobjid = tf.oid AND d.deptype = 'n'), 'none')
    FROM t_func tf
  UNION ALL
  SELECT tf.kind || ' ' || tf.name, 'mentioned_by',
         coalesce((SELECT string_agg(o.qname, ', ' ORDER BY o.qname) FROM procs o
                    WHERE o.oid <> tf.oid AND o.prosrc ~* ('\m' || tf.proname || '\M')), 'none')
    FROM t_func tf

  -- tables
  UNION ALL
  SELECT tt.kind || ' ' || tt.name, 'rows',
         (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', tt.relname), false, true, '')))[1]::text
    FROM t_table tt
  UNION ALL
  SELECT tt.kind || ' ' || tt.name, 'inbound_fks',
         coalesce((SELECT string_agg(format('%s.%I', c.conrelid::regclass, c.conname), ', ' ORDER BY 1)
                     FROM pg_constraint c WHERE c.contype = 'f' AND c.confrelid = tt.oid AND c.conrelid <> tt.oid), 'none')
    FROM t_table tt
  UNION ALL
  SELECT tt.kind || ' ' || tt.name, 'depended_on_by',
         coalesce((SELECT string_agg(DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid), '; ')
                     FROM pg_depend d
                    WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = tt.oid
                      AND d.classid = 'pg_rewrite'::regclass), 'none')
    FROM t_table tt
  UNION ALL
  SELECT tt.kind || ' ' || tt.name, 'mentioned_by',
         coalesce((SELECT string_agg(o.qname, ', ' ORDER BY o.qname) FROM procs o
                    WHERE o.prosrc ~* ('\m' || tt.relname || '\M')), 'none')
    FROM t_table tt
)
SELECT obj || '|' || fact || '|' || replace(replace(value, E'\n', ' '), '|', '/') FROM facts ORDER BY obj, fact;
ROLLBACK;
