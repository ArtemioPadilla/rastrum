-- tests/sql/admin-roster.sql
--
-- The last admin: revoke_role refuses to revoke it and takes the
-- admin-roster lock (lock_admin_roster) that delete_account takes too; an
-- expired grant already stops counting, so the expiry job cannot change who
-- is an admin.
-- Every block is rolled back. Run by db-validate. The two-connection runs
-- are tests/sql/account-delete-admins.sh.

\set ON_ERROR_STOP on
\timing off

CREATE OR REPLACE FUNCTION pg_temp.roster_fixture() RETURNS void
LANGUAGE plpgsql AS $fx$
BEGIN
  -- Only these two count as admins in this transaction.
  UPDATE public.user_roles SET revoked_at = now() WHERE role = 'admin' AND revoked_at IS NULL;
  INSERT INTO auth.users (id, email) VALUES
    ('a7000000-0000-4000-8000-000000000001', 'r1@test.rastrum'),
    ('a7000000-0000-4000-8000-000000000002', 'r2@test.rastrum'),
    ('a7000000-0000-4000-8000-000000000003', 'r3@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('a7000000-0000-4000-8000-000000000001', 'roster_1'),
    ('a7000000-0000-4000-8000-000000000002', 'roster_2'),
    ('a7000000-0000-4000-8000-000000000003', 'roster_3')
    ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username;
  INSERT INTO public.user_roles (user_id, role) VALUES
    ('a7000000-0000-4000-8000-000000000001', 'admin'),
    ('a7000000-0000-4000-8000-000000000002', 'admin'),
    ('a7000000-0000-4000-8000-000000000003', 'moderator');
END;
$fx$;

CREATE OR REPLACE FUNCTION pg_temp.active_admins() RETURNS bigint
LANGUAGE sql AS $$
  SELECT count(*) FROM public.user_roles
   WHERE role = 'admin' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
     AND user_id <> public.former_member_id();
$$;

-- Test roster-1: one of two admins can be revoked; then the other cannot.
BEGIN;
SELECT pg_temp.roster_fixture();
DO $$
DECLARE refused boolean := false;
BEGIN
  IF NOT public.revoke_role('a7000000-0000-4000-8000-000000000001', 'admin') THEN
    RAISE EXCEPTION 'FAIL [roster-1]: an admin with another admin left was not revoked';
  END IF;
  BEGIN
    PERFORM public.revoke_role('a7000000-0000-4000-8000-000000000002', 'admin');
  EXCEPTION WHEN raise_exception THEN
    refused := SQLERRM = 'last_admin';
  END;
  IF NOT refused OR pg_temp.active_admins() <> 1 THEN
    RAISE EXCEPTION 'FAIL [roster-1]: the last admin was revoked';
  END IF;
  -- Other roles are not held back, and a revoked role revokes to false.
  IF NOT public.revoke_role('a7000000-0000-4000-8000-000000000003', 'moderator')
     OR public.revoke_role('a7000000-0000-4000-8000-000000000003', 'moderator') THEN
    RAISE EXCEPTION 'FAIL [roster-1]: other roles not revoked as expected';
  END IF;
END $$;
ROLLBACK;

-- Test roster-2: revoking an admin takes the roster lock.
BEGIN;
SELECT pg_temp.roster_fixture();
DO $$
BEGIN
  PERFORM public.revoke_role('a7000000-0000-4000-8000-000000000001', 'admin');
  IF NOT EXISTS (SELECT 1 FROM pg_locks
                  WHERE locktype = 'advisory' AND pid = pg_backend_pid()
                    AND objid = (hashtext('delete_account:last_admin')::bigint & 4294967295)::oid) THEN
    RAISE EXCEPTION 'FAIL [roster-2]: revoke_role does not take the admin-roster lock';
  END IF;
END $$;
ROLLBACK;

-- Test roster-3: an expired grant already stops counting (other_admin_exists
-- agrees with has_role), so the expiry job's revoke never changes who is an
-- admin, and it revokes every expired role as before.
BEGIN;
SELECT pg_temp.roster_fixture();
UPDATE public.user_roles SET expires_at = now() - interval '1 minute'
 WHERE user_id = 'a7000000-0000-4000-8000-000000000002';
DO $$
DECLARE n int;
BEGIN
  IF public.has_role('a7000000-0000-4000-8000-000000000002', 'admin')
     OR public.other_admin_exists('a7000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL [roster-3]: an expired admin grant still counts';
  END IF;
  n := public.auto_revoke_expired_roles();
  IF n <> 1 OR pg_temp.active_admins() <> 1 THEN
    RAISE EXCEPTION 'FAIL [roster-3]: the expiry job changed who is an admin (n=%)', n;
  END IF;
END $$;
ROLLBACK;

-- Test roster-4: delete_account and revoke_role share the check: an admin
-- whose role is gone cannot be counted as the other admin.
BEGIN;
SELECT pg_temp.roster_fixture();
DO $$
DECLARE refused boolean := false;
BEGIN
  PERFORM public.revoke_role('a7000000-0000-4000-8000-000000000002', 'admin');
  BEGIN
    PERFORM public.delete_account('a7000000-0000-4000-8000-000000000001', 'delete');
  EXCEPTION WHEN raise_exception THEN
    refused := SQLERRM = 'last_admin';
  END;
  IF NOT refused THEN
    RAISE EXCEPTION 'FAIL [roster-4]: the last admin deleted their account after the other was revoked';
  END IF;
END $$;
ROLLBACK;
