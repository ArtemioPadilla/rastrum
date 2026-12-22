-- One JSON document describing the public schema, for
-- scripts/check-client-schema-contract.mjs. Read-only; run after the schema
-- apply in db-validate.
\set ON_ERROR_STOP on
WITH
rels AS (
  SELECT c.oid, c.relname, c.relkind
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
),
cols AS (
  SELECT r.relname, a.attname, a.attnum,
         format_type(a.atttypid, a.atttypmod) AS type,
         (SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = a.atttypid) AS enum_values,
         has_column_privilege('authenticated', r.oid, a.attnum, 'SELECT') AS auth_select,
         has_column_privilege('authenticated', r.oid, a.attnum, 'INSERT') AS auth_insert,
         has_column_privilege('authenticated', r.oid, a.attnum, 'UPDATE') AS auth_update
  FROM rels r JOIN pg_attribute a ON a.attrelid = r.oid
  WHERE a.attnum > 0 AND NOT a.attisdropped
),
-- Single-column CHECK constraints that are exactly a list of text literals,
-- as Postgres renders `col IN ('a', 'b')`:
--   CHECK ((col = ANY (ARRAY['a'::text, 'b'::text])))
--   CHECK (((col)::text = ANY ((ARRAY['a'::character varying, ...])::text[])))
-- A constraint with anything else in it (AND, OR, NULL tests) is ignored. A
-- value must pass every CHECK, so several lists on one column intersect.
check_lists AS (
  SELECT r.relname, a.attname, k.oid AS con, def
  FROM rels r
  JOIN pg_constraint k ON k.conrelid = r.oid AND k.contype = 'c' AND array_length(k.conkey, 1) = 1
  JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = k.conkey[1]
  CROSS JOIN LATERAL pg_get_constraintdef(k.oid) AS def
  WHERE def ~ ('^CHECK \(\(\(?' || regexp_replace(quote_ident(a.attname), '([^\w])', '\\\1', 'g')
               || '(\)::text)? = ANY \(\(?ARRAY\[(''(?:[^'']|'''')*''::[a-z ]+(, )?)+\](\)::text\[\])?\)\)?\)\)$')
),
check_values AS (
  SELECT cl.relname, cl.attname, cl.con, replace(m[1], '''''', '''') AS v
  FROM check_lists cl
  CROSS JOIN LATERAL regexp_matches(cl.def, '''((?:[^'']|'''')*)''::', 'g') AS m
),
checks AS (
  SELECT v.relname, v.attname, array_agg(v.v ORDER BY v.v) AS allowed
  FROM (SELECT relname, attname, v, count(DISTINCT con) AS n FROM check_values GROUP BY 1, 2, 3) v
  JOIN (SELECT relname, attname, count(*) AS total FROM check_lists GROUP BY 1, 2) t USING (relname, attname)
  WHERE v.n = t.total
  GROUP BY v.relname, v.attname
),
fks AS (
  SELECT src.relname AS from_rel, dst.relname AS to_rel, k.conname,
         (SELECT array_agg(a.attname ORDER BY x.ord) FROM unnest(k.conkey) WITH ORDINALITY x(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.attnum) AS from_cols
  FROM pg_constraint k
  JOIN rels src ON src.oid = k.conrelid
  JOIN pg_class dst ON dst.oid = k.confrelid
  JOIN pg_namespace dn ON dn.oid = dst.relnamespace AND dn.nspname = 'public'
  WHERE k.contype = 'f'
),
uniques AS (
  SELECT r.relname,
         (SELECT array_agg(a.attname ORDER BY x.ord) FROM unnest(i.indkey::int2[]) WITH ORDINALITY x(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = x.attnum) AS cols,
         i.indpred IS NOT NULL AS partial,
         0 = ANY(i.indkey::int2[]) AS has_expr
  FROM rels r JOIN pg_index i ON i.indrelid = r.oid
  WHERE i.indisunique
),
funcs AS (
  SELECT p.proname,
         coalesce(p.proargnames, '{}') AS argnames,
         coalesce(p.proargmodes::text[], '{}') AS argmodes,
         p.pronargs AS nargs,
         p.pronargdefaults AS ndefaults,
         has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_execute
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
)
SELECT json_build_object(
  'relations', (SELECT json_object_agg(r.relname, json_build_object(
      'kind', r.relkind,
      'auth', json_build_object(
        'select', has_table_privilege('authenticated', r.oid, 'SELECT'),
        'insert', has_table_privilege('authenticated', r.oid, 'INSERT'),
        'update', has_table_privilege('authenticated', r.oid, 'UPDATE'),
        'delete', has_table_privilege('authenticated', r.oid, 'DELETE')),
      'columns', (SELECT json_object_agg(c.attname, json_build_object(
          'type', c.type, 'enum', c.enum_values,
          'check', (SELECT ch.allowed FROM checks ch WHERE ch.relname = c.relname AND ch.attname = c.attname),
          'auth', json_build_object('select', c.auth_select, 'insert', c.auth_insert, 'update', c.auth_update)))
        FROM cols c WHERE c.relname = r.relname),
      'uniques', (SELECT coalesce(json_agg(json_build_object('cols', u.cols, 'partial', u.partial, 'expr', u.has_expr)), '[]') FROM uniques u WHERE u.relname = r.relname)
    )) FROM rels r),
  'fks', (SELECT coalesce(json_agg(json_build_object('from', f.from_rel, 'to', f.to_rel, 'name', f.conname, 'cols', f.from_cols)), '[]') FROM fks f),
  'functions', (SELECT json_object_agg(fn.proname, fn.overloads) FROM (
      SELECT proname, json_agg(json_build_object('argnames', argnames, 'argmodes', argmodes, 'nargs', nargs, 'ndefaults', ndefaults, 'auth', auth_execute)) AS overloads
      FROM funcs GROUP BY proname) fn)
);
