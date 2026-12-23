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

-- Test roster-5: grant_role refuses an expiring admin grant unless another
-- person holds admin without an expiry; a first permanent grant and an
-- expiring grant beside a permanent admin go through; a re-grant keeps
-- granted_by.
BEGIN;
SELECT pg_temp.roster_fixture();
DO $$
DECLARE
  r1 CONSTANT uuid := 'a7000000-0000-4000-8000-000000000001';
  r2 CONSTANT uuid := 'a7000000-0000-4000-8000-000000000002';
  r3 CONSTANT uuid := 'a7000000-0000-4000-8000-000000000003';
  refused boolean;
BEGIN
  -- r1 and r2 are permanent admins: r1 can be made expiring (r2 stays).
  PERFORM public.grant_role(r1, 'admin', now() + interval '7 days', r2);
  -- Now r2 is the only permanent admin: r2 cannot be made expiring.
  refused := false;
  BEGIN
    PERFORM public.grant_role(r2, 'admin', now() + interval '7 days', r1);
  EXCEPTION WHEN raise_exception THEN refused := SQLERRM = 'last_admin';
  END;
  IF NOT refused OR (SELECT expires_at FROM public.user_roles WHERE user_id = r2 AND role = 'admin') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [roster-5]: the last permanent admin was made expiring';
  END IF;
  -- An expiring admin grant to someone new while r2 is permanent: fine.
  PERFORM public.grant_role(r3, 'admin', now() + interval '1 day', r2);
  -- Other roles are not held back.
  PERFORM public.grant_role(r3, 'expert', now() + interval '1 day', r2);
  -- A re-grant after a revoke clears revoked_at and keeps granted_by.
  UPDATE public.user_roles SET granted_by = r2 WHERE user_id = r3 AND role = 'moderator';
  PERFORM public.revoke_role(r3, 'moderator');
  PERFORM public.grant_role(r3, 'moderator', NULL, r1);
  IF (SELECT revoked_at IS NOT NULL OR granted_by <> r2 FROM public.user_roles WHERE user_id = r3 AND role = 'moderator') THEN
    RAISE EXCEPTION 'FAIL [roster-5]: a re-grant did not keep granted_by or clear revoked_at';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
                    AND objid = (hashtext('delete_account:last_admin')::bigint & 4294967295)::oid) THEN
    RAISE EXCEPTION 'FAIL [roster-5]: grant_role does not take the admin-roster lock';
  END IF;
END $$;
ROLLBACK;

-- Test roster-6: with no admin at all, a first permanent grant goes
-- through; a first expiring one does not.
BEGIN;
SELECT pg_temp.roster_fixture();
UPDATE public.user_roles SET revoked_at = now() WHERE role = 'admin';
DO $$
DECLARE refused boolean := false;
BEGIN
  BEGIN
    PERFORM public.grant_role('a7000000-0000-4000-8000-000000000003', 'admin', now() + interval '1 day', NULL);
  EXCEPTION WHEN raise_exception THEN refused := SQLERRM = 'last_admin';
  END;
  IF NOT refused THEN
    RAISE EXCEPTION 'FAIL [roster-6]: a first admin grant with an expiry went through';
  END IF;
  PERFORM public.grant_role('a7000000-0000-4000-8000-000000000003', 'admin', NULL, NULL);
  IF pg_temp.active_admins() <> 1 THEN
    RAISE EXCEPTION 'FAIL [roster-6]: a first permanent admin grant did not go through';
  END IF;
END $$;
ROLLBACK;

-- Test roster-7: with A permanent and B expiring, A is the last admin
-- without an expiry: revoking A's role or deleting A's account is refused
-- (when B expired there would be none); revoking B is allowed.
BEGIN;
SELECT pg_temp.roster_fixture();
UPDATE public.user_roles SET expires_at = now() + interval '7 days'
 WHERE user_id = 'a7000000-0000-4000-8000-000000000002' AND role = 'admin';
DO $$
DECLARE
  a CONSTANT uuid := 'a7000000-0000-4000-8000-000000000001';
  b CONSTANT uuid := 'a7000000-0000-4000-8000-000000000002';
  refused boolean;
BEGIN
  refused := false;
  BEGIN
    PERFORM public.revoke_role(a, 'admin');
  EXCEPTION WHEN raise_exception THEN refused := SQLERRM = 'last_admin';
  END;
  IF NOT refused THEN RAISE EXCEPTION 'FAIL [roster-7]: the last permanent admin''s role was revoked'; END IF;
  refused := false;
  BEGIN
    PERFORM public.delete_account(a, 'delete');
  EXCEPTION WHEN raise_exception THEN refused := SQLERRM = 'last_admin';
  END;
  IF NOT refused THEN RAISE EXCEPTION 'FAIL [roster-7]: the last permanent admin deleted their account'; END IF;
  IF NOT public.revoke_role(b, 'admin') THEN
    RAISE EXCEPTION 'FAIL [roster-7]: an expiring admin beside a permanent one was not revoked';
  END IF;
END $$;
ROLLBACK;
