-- plpgsql_check over every plpgsql function in public that is not owned by an
-- extension (PostGIS etc.). Trigger functions are checked against a table
-- they are attached to; one attached to no table cannot be checked (and
-- plpgsql_check would abort the query), so it is skipped. One TSV row per
-- error: signature, sqlstate, message.
-- Needs the plpgsql_check extension in schema ci_tools (contracts job only).
\set ON_ERROR_STOP on
-- MATERIALIZED: the function list is fixed before plpgsql_check runs, so a
-- skipped function is never passed to it.
WITH fns AS MATERIALIZED (
  SELECT p.oid,
         coalesce((SELECT t.tgrelid FROM pg_trigger t WHERE t.tgfoid = p.oid AND NOT t.tgisinternal LIMIT 1), 0) AS relid
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_language l ON l.oid = p.prolang
  WHERE n.nspname = 'public'
    AND l.lanname = 'plpgsql'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    AND (p.prorettype <> 'trigger'::regtype
         OR EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgfoid = p.oid AND NOT t.tgisinternal))
)
SELECT f.oid::regprocedure AS signature, r.sqlstate,
       regexp_replace(r.message, '\s+', ' ', 'g') AS message
FROM fns f
CROSS JOIN LATERAL ci_tools.plpgsql_check_function_tb(f.oid, f.relid) r
WHERE r.level = 'error'
ORDER BY 1, 2, 3;
