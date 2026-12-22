-- Watches an apply of supabase-schema.sql for functions that open part-way.
--
-- db-apply runs the file statement by statement, so a GRANT that a REVOKE
-- further down takes back is live in between. db-validate loads this file
-- once the schema is applied, applies the schema again, and then runs
-- apply-window-check.sql.
--
-- What is watched: every SECURITY DEFINER function in public that anon or
-- authenticated may not execute once the schema is applied. After each
-- statement of the next apply, any of them that has become executable for
-- that role is recorded with the statement's tag.
CREATE SCHEMA IF NOT EXISTS apply_window;

CREATE TABLE apply_window.closed AS
SELECT p.oid::regprocedure::text AS fn, r.role
  FROM pg_proc p
 CROSS JOIN (VALUES ('anon'), ('authenticated')) AS r(role)
 WHERE p.pronamespace = 'public'::regnamespace
   AND p.prosecdef
   AND p.prokind IN ('f', 'p')
   AND p.prorettype <> 'trigger'::regtype
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
   AND NOT has_function_privilege(r.role, p.oid, 'EXECUTE');

CREATE TABLE apply_window.opened (fn text, role text, tag text, PRIMARY KEY (fn, role));

DO $$
BEGIN
  IF (SELECT count(*) FROM apply_window.closed WHERE role = 'authenticated') < 20 THEN
    RAISE EXCEPTION 'apply-window: too few server-only functions found; is the schema applied?';
  END IF;
END
$$;

CREATE FUNCTION apply_window.record_opened() RETURNS event_trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO apply_window.opened (fn, role, tag)
  SELECT c.fn, c.role, tg_tag
    FROM apply_window.closed c
   WHERE to_regprocedure(c.fn) IS NOT NULL
     AND has_function_privilege(c.role, to_regprocedure(c.fn), 'EXECUTE')
  ON CONFLICT DO NOTHING;
END
$$;

CREATE EVENT TRIGGER apply_window_watch ON ddl_command_end
  WHEN TAG IN ('GRANT', 'CREATE FUNCTION', 'CREATE PROCEDURE')
  EXECUTE FUNCTION apply_window.record_opened();
