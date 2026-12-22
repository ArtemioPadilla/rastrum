-- tests/sql/audit-search.sql
--
-- search_admin_audit(): the console audit-log search. admin_audit's RLS
-- decides who gets rows (admins); a member gets none, a visitor cannot call
-- it. Matches reason, target, op and the before/after JSON; % and _ are
-- matched as themselves; at least 3 characters; since date; newest first;
-- at most 500 rows. Run in db-validate after schema apply, rolled back.

\set ON_ERROR_STOP on
\timing off

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a8000000-0000-0000-0000-0000000000c1', 'as-admin@example.test'),
  ('a8000000-0000-0000-0000-0000000000c2', 'as-moderator@example.test'),
  ('a8000000-0000-0000-0000-0000000000b1', 'as-member@example.test')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, username) VALUES
  ('a8000000-0000-0000-0000-0000000000c1', 'as_admin'),
  ('a8000000-0000-0000-0000-0000000000c2', 'as_moderator'),
  ('a8000000-0000-0000-0000-0000000000b1', 'as_member')
ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username;
INSERT INTO public.user_roles (user_id, role) VALUES
  ('a8000000-0000-0000-0000-0000000000c1', 'admin'),
  ('a8000000-0000-0000-0000-0000000000c2', 'moderator')
ON CONFLICT (user_id, role) DO UPDATE SET revoked_at = NULL, expires_at = NULL;

INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, before, after, reason, created_at) VALUES
  ('a8000000-0000-0000-0000-0000000000c1', 'user_ban',   'user', 'tgt-qzxv-1', NULL, NULL,
   'reason qzxvreason', now() - interval '1 day'),
  ('a8000000-0000-0000-0000-0000000000c1', 'user_unban', 'user', 'tgt-qzxvtarget', NULL, NULL,
   'plain', now() - interval '2 days'),
  ('a8000000-0000-0000-0000-0000000000c1', 'comment_hide', 'comment', 'tgt-3', '{"note":"qzxvbefore"}', NULL,
   'plain', now() - interval '3 days'),
  ('a8000000-0000-0000-0000-0000000000c1', 'comment_lock', 'comment', 'tgt-4', NULL, '{"note":"qzxvafter"}',
   'plain', now() - interval '40 days'),
  ('a8000000-0000-0000-0000-0000000000c1', 'badge_revoke', 'badge', 'tgt-5', NULL, NULL,
   'qzxv 100%_% literal', now() - interval '5 days'),
  ('a8000000-0000-0000-0000-0000000000c1', 'badge_revoke', 'badge', 'tgt-6', NULL, NULL,
   'qzxv abc', now() - interval '6 days'),
  ('a8000000-0000-0000-0000-0000000000c1', 'badge_revoke', 'badge', 'tgt-7', NULL, NULL,
   'qzxv c:\dir', now() - interval '7 days');
INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, reason, created_at)
SELECT 'a8000000-0000-0000-0000-0000000000c1', 'cron_force_run', 'cron', 'bulk-' || g, 'wqmbulk',
       now() - g * interval '1 minute'
  FROM generate_series(1, 510) g;

-- The target_ids the current reader finds for p_query, in the order returned.
CREATE FUNCTION pg_temp.found(p_query text, p_since timestamptz DEFAULT NULL, p_limit int DEFAULT 500)
RETURNS text LANGUAGE sql AS $$
  SELECT coalesce(string_agg(s.target_id, ',' ORDER BY s.ordinality), '-')
    FROM public.search_admin_audit(p_query, p_since, p_limit) WITH ORDINALITY AS s
$$;
CREATE FUNCTION pg_temp.found_count(p_query text, p_limit int DEFAULT 500)
RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.search_admin_audit(p_query, NULL, p_limit)
$$;
GRANT EXECUTE ON FUNCTION pg_temp.found(text, timestamptz, int), pg_temp.found_count(text, int) TO anon, authenticated;

CREATE FUNCTION pg_temp.check(p_sub text, p_query text, p_since timestamptz, p_want text, p_what text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE got text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_sub, true);
  SET LOCAL ROLE authenticated;
  got := pg_temp.found(p_query, p_since);
  RESET ROLE;
  IF got IS DISTINCT FROM p_want THEN
    RAISE EXCEPTION 'FAIL [audit-search]: % finds %, want %', p_what, left(got, 200), p_want;
  END IF;
END $$;

-- An admin: every column searched, newest first.
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', 'qzxv', NULL,
  'tgt-qzxv-1,tgt-qzxvtarget,tgt-3,tgt-5,tgt-6,tgt-7,tgt-4', 'an admin searching all columns');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', 'qzxvreason', NULL, 'tgt-qzxv-1', 'an admin searching the reason');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', 'QZXVTARGET', NULL, 'tgt-qzxvtarget', 'an admin searching the target, any case');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', 'qzxvbefore', NULL, 'tgt-3', 'an admin searching before');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', 'qzxvafter', NULL, 'tgt-4', 'an admin searching after');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', '  user_unban  ', NULL, 'tgt-qzxvtarget', 'an admin searching the op');
-- Wildcards are text: % and _ match only themselves.
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', '%_%', NULL, 'tgt-5', 'an admin searching for %_%');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', 'qzxv a_c', NULL, '-', 'an admin searching with _');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', ':\d', NULL, 'tgt-7', 'an admin searching with a backslash');
-- Fewer than 3 characters after trimming: nothing.
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', '  qz  ', NULL, '-', 'an admin searching 2 characters');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', NULL, NULL, '-', 'an admin searching nothing');
-- The since date.
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c1', 'qzxv', now() - interval '30 days',
  'tgt-qzxv-1,tgt-qzxvtarget,tgt-3,tgt-5,tgt-6,tgt-7', 'an admin searching the last 30 days');

-- At most 500 rows, at least 1.
DO $$
DECLARE n int;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', 'a8000000-0000-0000-0000-0000000000c1', true);
  SET LOCAL ROLE authenticated;
  n := pg_temp.found_count('wqmbulk', 10000);
  IF n <> 500 THEN RAISE EXCEPTION 'FAIL [audit-search]: limit 10000 returns % rows, want 500', n; END IF;
  n := pg_temp.found_count('wqmbulk', NULL);
  IF n <> 500 THEN RAISE EXCEPTION 'FAIL [audit-search]: no limit returns % rows, want 500', n; END IF;
  n := pg_temp.found_count('wqmbulk', 0);
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [audit-search]: limit 0 returns % rows, want 1', n; END IF;
  RESET ROLE;
END $$;

-- A moderator and a member: admin_audit's RLS gives them nothing.
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000c2', 'qzxv', NULL, '-', 'a moderator');
SELECT pg_temp.check('a8000000-0000-0000-0000-0000000000b1', 'qzxv', NULL, '-', 'a member');

-- A visitor cannot call it.
DO $$
BEGIN
  SET LOCAL ROLE anon;
  BEGIN
    PERFORM public.search_admin_audit('qzxv', NULL, 500);
    RAISE EXCEPTION 'FAIL [audit-search]: a visitor can call search_admin_audit';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
END $$;

-- Invoker rights, so RLS applies.
DO $$
BEGIN
  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'public.search_admin_audit(text, timestamptz, int)'::regprocedure) THEN
    RAISE EXCEPTION 'FAIL [audit-search]: search_admin_audit is SECURITY DEFINER';
  END IF;
END $$;

\echo 'PASS [audit-search]'
ROLLBACK;
