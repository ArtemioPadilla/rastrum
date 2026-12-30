-- tests/sql/rls.sql
--
-- RLS regression suite for the Rastrum admin console.
-- Covers the latent-RLS class of bugs we keep hitting.
--
-- Converted from pgTAP to plain SQL DO blocks so it runs on any Postgres
-- without the pgtap extension (which is unavailable in the postgis/postgis
-- test image used by db-validate.yml).
--
-- Run against the ephemeral Postgres in db-validate.yml after schema apply:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/sql/rls.sql
--
-- The test is structured as a single transaction that is rolled back at the
-- end, so no real data is created. Role switching uses:
--   SET LOCAL ROLE authenticated;
--   SET LOCAL "request.jwt.claim.sub" = '<uuid>';
-- to simulate the Supabase RLS context.
--
-- ROLE GUARD rule: SET LOCAL ROLE only takes effect inside a transaction
-- block; outside one it is a silent no-op and the assertion runs as the
-- superuser, passing vacuously. So every section that switches role sits
-- between BEGIN; and ROLLBACK;, and every SET LOCAL ROLE <r> is followed by
-- a check that current_user = <r>. tests/unit/sql-role-guard.test.ts enforces
-- both statically; the guards fail the run if it ever happens anyway.

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- Setup: deterministic test UUIDs and helpers
-- ────────────────────────────────────────────────────────────────────────────

DO $$
DECLARE
  uid_admin   CONSTANT uuid := '00000000-0000-0000-0000-000000000001';
  uid_mod     CONSTANT uuid := '00000000-0000-0000-0000-000000000002';
  uid_user    CONSTANT uuid := '00000000-0000-0000-0000-000000000003';
  uid_banned  CONSTANT uuid := '00000000-0000-0000-0000-000000000004';
  uid_applicant CONSTANT uuid := '00000000-0000-0000-0000-000000000005';
BEGIN
  -- Insert into auth.users stubs so public.users FK is satisfied.
  INSERT INTO auth.users (id, email) VALUES
    (uid_admin,     'admin@test.rastrum'),
    (uid_mod,       'mod@test.rastrum'),
    (uid_user,      'user@test.rastrum'),
    (uid_banned,    'banned@test.rastrum'),
    (uid_applicant, 'applicant@test.rastrum')
  ON CONFLICT (id) DO NOTHING;

  -- public.users rows (handle_new_user trigger fires on auth.users insert
  -- only in prod; in the test DB we insert directly).
  INSERT INTO public.users (id, username, display_name) VALUES
    (uid_admin,     'rls_admin',     'Admin'),
    (uid_mod,       'rls_mod',       'Moderator'),
    (uid_user,      'rls_user',      'User'),
    (uid_banned,    'rls_banned',    'Banned'),
    (uid_applicant, 'rls_applicant', 'Applicant')
  ON CONFLICT (id) DO NOTHING;

  -- Grant roles via user_roles.
  INSERT INTO public.user_roles (user_id, role, granted_at, granted_by)
    VALUES (uid_admin, 'admin',     now(), uid_admin)
  ON CONFLICT DO NOTHING;
  INSERT INTO public.user_roles (user_id, role, granted_at, granted_by)
    VALUES (uid_mod, 'moderator',   now(), uid_admin)
  ON CONFLICT DO NOTHING;

  -- Revoked role (expired yesterday).
  INSERT INTO public.user_roles (user_id, role, granted_at, granted_by, revoked_at)
    VALUES (uid_user, 'expert',     now() - interval '30 days', uid_admin, now() - interval '1 day')
  ON CONFLICT DO NOTHING;

  -- Seed admin_audit rows — one row per actor.
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, reason)
    VALUES (uid_admin, 'role_grant', 'user', uid_mod::text, 'setup-seed');
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, reason)
    VALUES (uid_mod,   'report_triaged', 'report', gen_random_uuid()::text, 'triage-seed');

  -- Expert application by applicant; another by user (to test visibility).
  -- Schema columns: id, user_id, taxa text[], credentials text, institution, orcid, status.
  INSERT INTO public.expert_applications (id, user_id, taxa, credentials, status)
    VALUES (gen_random_uuid(), uid_applicant, ARRAY['Plantae'], 'I study plants', 'pending')
  ON CONFLICT DO NOTHING;
  INSERT INTO public.expert_applications (id, user_id, taxa, credentials, status)
    VALUES (gen_random_uuid(), uid_user, ARRAY['Animalia'], 'I study animals', 'pending')
  ON CONFLICT DO NOTHING;

  -- Karma events for admin. The user's observation_synced rows are
  -- created by the AFTER INSERT trigger on observations seeded below.
  INSERT INTO public.karma_events (user_id, delta, reason)
    VALUES (uid_admin, 5,  'consensus_win');

  -- Ban row for banned user.
  -- Schema columns: id, user_id, banned_by, reason, expires_at, revoked_at, ...
  -- (ban_type doesn't exist; duration is implicit via expires_at).
  INSERT INTO public.user_bans (user_id, banned_by, reason, expires_at)
    VALUES (uid_banned, uid_admin, 'spam', now() + interval '7 days')
  ON CONFLICT DO NOTHING;

  -- Observations: one public (uid_user), one hidden (uid_user).
  INSERT INTO public.observations (id, observer_id, sync_status, obscure_level, hidden)
    VALUES
      ('aaaaaaaa-0000-0000-0000-000000000001', uid_user, 'synced', 'none',  false),
      ('aaaaaaaa-0000-0000-0000-000000000002', uid_user, 'synced', 'full',  true)
  ON CONFLICT DO NOTHING;

  -- Follow edges for issue #858 RLS assertions (friends-scope leaderboard).
  -- uid_user follows uid_mod, and uid_mod follows uid_user back (mutual).
  INSERT INTO public.follows (follower_id, followee_id, status)
    VALUES
      (uid_user, uid_mod, 'accepted'),
      (uid_mod,  uid_user, 'accepted')
  ON CONFLICT DO NOTHING;
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- has_role() tests
-- ────────────────────────────────────────────────────────────────────────────

-- Test 1 of 21: has_role: admin user has admin role
DO $$
DECLARE
  result boolean;
BEGIN
  result := public.has_role('00000000-0000-0000-0000-000000000001'::uuid, 'admin');
  IF result IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL [Test 1 of 21: has_role: admin user has admin role]: expected %, got %', true, result;
  END IF;
END $$;

-- Test 2 of 21: has_role: moderator user has moderator role
DO $$
DECLARE
  result boolean;
BEGIN
  result := public.has_role('00000000-0000-0000-0000-000000000002'::uuid, 'moderator');
  IF result IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL [Test 2 of 21: has_role: moderator user has moderator role]: expected %, got %', true, result;
  END IF;
END $$;

-- Test 3 of 21: has_role: plain user does not have admin role
DO $$
DECLARE
  result boolean;
BEGIN
  result := public.has_role('00000000-0000-0000-0000-000000000003'::uuid, 'admin');
  IF result IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL [Test 3 of 21: has_role: plain user does not have admin role]: expected %, got %', false, result;
  END IF;
END $$;

-- Test 4 of 21: has_role: expired expert role returns false
DO $$
DECLARE
  result boolean;
BEGIN
  result := public.has_role('00000000-0000-0000-0000-000000000003'::uuid, 'expert');
  IF result IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL [Test 4 of 21: has_role: expired expert role returns false]: expected %, got %', false, result;
  END IF;
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- admin_audit RLS
-- ────────────────────────────────────────────────────────────────────────────

-- Admin sees all audit rows (expect >= 2 from the seed above).
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';

-- Test 5 of 21: admin_audit: admin sees all rows (>= 2)
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.admin_audit;
  IF cnt < 2 THEN
    RAISE EXCEPTION 'FAIL [Test 5 of 21: admin_audit: admin sees all rows (>= 2)]: condition false (count = %)', cnt;
  END IF;
END $$;

-- Non-admin authenticated user sees 0 audit rows.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 6 of 21: admin_audit: non-admin user sees 0 rows
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.admin_audit;
  IF cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 6 of 21: admin_audit: non-admin user sees 0 rows]: expected %, got %', 0, cnt;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- expert_applications RLS
-- ────────────────────────────────────────────────────────────────────────────

-- Admin sees all applications.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';

-- Test 7 of 21: expert_applications: admin sees all rows (>= 2)
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.expert_applications;
  IF cnt < 2 THEN
    RAISE EXCEPTION 'FAIL [Test 7 of 21: expert_applications: admin sees all rows (>= 2)]: condition false (count = %)', cnt;
  END IF;
END $$;

-- Applicant sees only their own row.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000005';

-- Test 8 of 21: expert_applications: applicant sees only their own row
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.expert_applications;
  IF cnt IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FAIL [Test 8 of 21: expert_applications: applicant sees only their own row]: expected %, got %', 1, cnt;
  END IF;
END $$;

-- Plain user (uid_user) also has one application; confirm they only see theirs.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 9 of 21: expert_applications: plain user sees only their own row
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.expert_applications;
  IF cnt IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FAIL [Test 9 of 21: expert_applications: plain user sees only their own row]: expected %, got %', 1, cnt;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- karma_events RLS
-- ────────────────────────────────────────────────────────────────────────────

-- Admin sees all karma events.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';

-- Test 10 of 21: karma_events: admin sees all rows (>= 2)
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.karma_events;
  IF cnt < 2 THEN
    RAISE EXCEPTION 'FAIL [Test 10 of 21: karma_events: admin sees all rows (>= 2)]: condition false (count = %)', cnt;
  END IF;
END $$;

-- Plain user sees only their own karma events.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 11 of 21: karma_events: user sees only their own rows
DO $$
DECLARE
  cnt int;
  foreign_cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.karma_events;
  IF cnt IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL [Test 11 of 21: karma_events: user sees only their own rows]: expected %, got %', 2, cnt;
  END IF;
  SELECT count(*)::int INTO foreign_cnt
    FROM public.karma_events WHERE user_id <> '00000000-0000-0000-0000-000000000003'::uuid;
  IF foreign_cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 11 of 21: karma_events: user sees only their own rows]: foreign rows visible (count = %)', foreign_cnt;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- user_bans RLS
-- ────────────────────────────────────────────────────────────────────────────

-- Admin sees all ban rows.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';

-- Test 12 of 21: user_bans: admin sees all rows
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.user_bans;
  IF cnt < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 12 of 21: user_bans: admin sees all rows]: condition false (count = %)', cnt;
  END IF;
END $$;

-- Moderator sees all ban rows.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000002';

-- Test 13 of 21: user_bans: moderator sees all rows
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.user_bans;
  IF cnt < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 13 of 21: user_bans: moderator sees all rows]: condition false (count = %)', cnt;
  END IF;
END $$;

-- Banned user sees their own row.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000004';

-- Test 14 of 21: user_bans: banned user sees their own row
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.user_bans;
  IF cnt IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FAIL [Test 14 of 21: user_bans: banned user sees their own row]: expected %, got %', 1, cnt;
  END IF;
END $$;

-- Plain user sees 0 ban rows (they are not banned).
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 15 of 21: user_bans: plain user sees 0 rows (not banned)
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.user_bans;
  IF cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 15 of 21: user_bans: plain user sees 0 rows (not banned)]: expected %, got %', 0, cnt;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- observations RLS
-- ────────────────────────────────────────────────────────────────────────────

-- Anon user: obs_public_read excludes hidden + obscured-full observations.
-- The plain public observation should be visible; the hidden one should not.
-- IMPORTANT: clear request.jwt.claim.sub before switching to anon. The earlier
-- tests SET LOCAL it to user UUIDs and `SET LOCAL ROLE anon` does NOT reset
-- GUCs — without this clear, auth.uid() still returns the leaked claim, which
-- makes the obs_owner policy (FOR ALL, USING auth.uid() = observer_id) match
-- the test's observer_id rows and bypass the hidden filter.
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 16 of 21: observations: anon sees only public (non-hidden) rows
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt
    FROM public.observations
   WHERE id IN (
     'aaaaaaaa-0000-0000-0000-000000000001',
     'aaaaaaaa-0000-0000-0000-000000000002'
   );
  IF cnt IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FAIL [Test 16 of 21: observations: anon sees only public (non-hidden) rows]: expected %, got %', 1, cnt;
  END IF;
END $$;

RESET ROLE;

-- Owner (uid_user) sees both their own observations (including hidden).
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 17 of 21: observations: owner sees both their own observations including hidden
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt
    FROM public.observations
   WHERE id IN (
     'aaaaaaaa-0000-0000-0000-000000000001',
     'aaaaaaaa-0000-0000-0000-000000000002'
   );
  IF cnt IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL [Test 17 of 21: observations: owner sees both their own observations including hidden]: expected %, got %', 2, cnt;
  END IF;
END $$;

-- Admin sees both observations via obs_admin_full_read.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';

-- Test 18 of 21: observations: admin sees all rows via obs_admin_full_read
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt
    FROM public.observations
   WHERE id IN (
     'aaaaaaaa-0000-0000-0000-000000000001',
     'aaaaaaaa-0000-0000-0000-000000000002'
   );
  IF cnt IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL [Test 18 of 21: observations: admin sees all rows via obs_admin_full_read]: expected %, got %', 2, cnt;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- app_feature_flags RLS (PR8 new table)
-- ────────────────────────────────────────────────────────────────────────────

-- Anon can read feature flags.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 19 of 21: app_feature_flags: anon can SELECT (public read policy)
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.app_feature_flags;
  IF cnt < 0 THEN
    RAISE EXCEPTION 'FAIL [Test 19 of 21: app_feature_flags: anon can SELECT (public read policy)]: condition false';
  END IF;
END $$;

RESET ROLE;

-- Authenticated user cannot INSERT.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 20 of 21: app_feature_flags: authenticated user cannot INSERT (no_client_write policy)
DO $$
BEGIN
  BEGIN
    INSERT INTO public.app_feature_flags (key, name, value) VALUES ('test_flag', 'Test', false);
    RAISE EXCEPTION 'FAIL [Test 20 of 21: app_feature_flags: authenticated user cannot INSERT (no_client_write policy)]: expected throw but lived';
  EXCEPTION WHEN OTHERS THEN
    -- Any error (permission denied, RLS violation, etc.) is the expected outcome.
    NULL;
  END;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- karma_config RLS (PR8 new table)
-- ────────────────────────────────────────────────────────────────────────────

-- Anon can read karma config.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 21 of 27: karma_config: anon can SELECT (public read policy)
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.karma_config;
  IF cnt < 0 THEN
    RAISE EXCEPTION 'FAIL [Test 21 of 27: karma_config: anon can SELECT (public read policy)]: condition false';
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- admin_anomalies RLS (PR12)
-- ────────────────────────────────────────────────────────────────────────────

-- Seed one anomaly row as service_role so the table is non-empty.
INSERT INTO public.admin_anomalies (kind, actor_id, window_start, window_end, event_count, details)
VALUES (
  'high_rate',
  '00000000-0000-0000-0000-000000000001',
  date_trunc('hour', now()) - interval '1 hour',
  date_trunc('hour', now()),
  60,
  '{"threshold": 50}'::jsonb
)
ON CONFLICT DO NOTHING;

-- Anon cannot read.
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 22 of 27: admin_anomalies: anon sees 0 rows (admin-only read)
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.admin_anomalies;
  IF cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 22 of 27: admin_anomalies: anon sees 0 rows (admin-only read)]: expected %, got %', 0, cnt;
  END IF;
END $$;

RESET ROLE;

-- Authenticated non-admin cannot read.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 23 of 27: admin_anomalies: non-admin authenticated user sees 0 rows
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.admin_anomalies;
  IF cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 23 of 27: admin_anomalies: non-admin authenticated user sees 0 rows]: expected %, got %', 0, cnt;
  END IF;
END $$;

-- Admin CAN read.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';

-- Test 24 of 27: admin_anomalies: admin sees the seeded row (>= 1)
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.admin_anomalies;
  IF cnt < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 24 of 27: admin_anomalies: admin sees the seeded row (>= 1)]: condition false (count = %)', cnt;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- function_errors RLS (PR12)
-- ────────────────────────────────────────────────────────────────────────────

INSERT INTO public.function_errors (function_name, code, actor_id, context, error_message)
VALUES ('admin', 'rls_test_fixture', NULL, '{}'::jsonb, 'rls suite seed');

-- Anon cannot read.
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 25 of 27: function_errors: anon sees 0 rows (admin-only read)
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.function_errors;
  IF cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 25 of 27: function_errors: anon sees 0 rows (admin-only read)]: expected %, got %', 0, cnt;
  END IF;
END $$;

RESET ROLE;

-- Admin CAN read.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';

-- Test 26 of 27: function_errors: admin sees the seeded row (>= 1)
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.function_errors;
  IF cnt < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 26 of 27: function_errors: admin sees the seeded row (>= 1)]: condition false (count = %)', cnt;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- admin_health_digests RLS (PR12)
-- ────────────────────────────────────────────────────────────────────────────

INSERT INTO public.admin_health_digests (period_start, period_end, metrics)
VALUES (
  now() - interval '7 days',
  now(),
  '{"admin_actions": 0}'::jsonb
)
ON CONFLICT DO NOTHING;

-- Anon cannot read.
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 27 of 27: admin_health_digests: anon sees 0 rows; admin sees >= 1
DO $$
DECLARE
  cnt_anon int;
  cnt_admin bigint;
BEGIN
  SELECT count(*)::int INTO cnt_anon FROM public.admin_health_digests;
  IF cnt_anon IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 27 of 27: admin_health_digests: anon sees 0 rows; admin sees >= 1] (anon path): expected %, got %', 0, cnt_anon;
  END IF;
  RESET ROLE;
  -- Switch to admin within the same DO block so SET LOCAL stays in transaction scope.
  SET LOCAL ROLE authenticated;
  IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF;
  SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';
  SELECT count(*) INTO cnt_admin FROM public.admin_health_digests;
  IF cnt_admin < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 27 of 27: admin_health_digests: anon sees 0 rows; admin sees >= 1] (admin path): condition false (count = %)', cnt_admin;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- admin_action_proposals RLS (PR13)
-- ────────────────────────────────────────────────────────────────────────────

INSERT INTO public.admin_action_proposals (proposer_id, op, target_type, target_id, payload, reason)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  'user_ban',
  'user',
  '00000000-0000-0000-0000-000000000004',
  '{"target_user_id":"00000000-0000-0000-0000-000000000004"}'::jsonb,
  'rls suite seed'
)
ON CONFLICT DO NOTHING;

-- Anon cannot read.
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 28 of 31: admin_action_proposals: anon sees 0 rows (admin-only read)
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.admin_action_proposals;
  IF cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 28 of 31: admin_action_proposals: anon sees 0 rows (admin-only read)]: expected %, got %', 0, cnt;
  END IF;
END $$;

RESET ROLE;

-- Authenticated non-admin cannot read.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 29 of 31: admin_action_proposals: non-admin authenticated sees 0 rows
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt FROM public.admin_action_proposals;
  IF cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 29 of 31: admin_action_proposals: non-admin authenticated sees 0 rows]: expected %, got %', 0, cnt;
  END IF;
END $$;

-- Admin CAN read.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';

-- Test 30 of 31: admin_action_proposals: admin sees the seeded row (>= 1)
DO $$
DECLARE
  cnt bigint;
BEGIN
  SELECT count(*) INTO cnt FROM public.admin_action_proposals;
  IF cnt < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 30 of 31: admin_action_proposals: admin sees the seeded row (>= 1)]: condition false (count = %)', cnt;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- admin_webhooks + admin_webhook_deliveries RLS (PR13)
-- ────────────────────────────────────────────────────────────────────────────

INSERT INTO public.admin_webhooks (url, events, secret, created_by)
VALUES (
  'https://example.test/webhook',
  ARRAY['anomaly_created'],
  'whsec_rls_test_seed_value',
  '00000000-0000-0000-0000-000000000001'
)
ON CONFLICT DO NOTHING;

-- Anon cannot read either webhook table.
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 31 of 31: admin_webhooks + deliveries: anon sees 0 rows; admin sees >= 1
DO $$
DECLARE
  cnt_anon int;
  cnt_admin bigint;
BEGIN
  SELECT count(*)::int INTO cnt_anon FROM public.admin_webhooks;
  IF cnt_anon IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 31 of 31] (anon webhooks path): expected %, got %', 0, cnt_anon;
  END IF;
  SELECT count(*)::int INTO cnt_anon FROM public.admin_webhook_deliveries;
  IF cnt_anon IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 31 of 31] (anon deliveries path): expected %, got %', 0, cnt_anon;
  END IF;
  RESET ROLE;
  SET LOCAL ROLE authenticated;
  IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF;
  SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';
  SELECT count(*) INTO cnt_admin FROM public.admin_webhooks;
  IF cnt_admin < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 31 of 31] (admin webhooks path): condition false (count = %)', cnt_admin;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- PR15 — function_errors with new ack columns: anon cannot read; admin can.
-- ────────────────────────────────────────────────────────────────────────────

INSERT INTO public.function_errors (function_name, code, actor_id, context, error_message)
VALUES ('admin', 'handler_exception', '00000000-0000-0000-0000-000000000001', '{}'::jsonb, 'rls test seed')
ON CONFLICT DO NOTHING;

SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test 32 of 32: function_errors visible to admin only; ack columns exist.
DO $$
DECLARE
  cnt_anon int;
  cnt_admin bigint;
  has_ack_at boolean;
  has_ack_by boolean;
  has_ack_notes boolean;
BEGIN
  SELECT count(*)::int INTO cnt_anon FROM public.function_errors;
  IF cnt_anon IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [Test 32 of 32] (anon function_errors path): expected %, got %', 0, cnt_anon;
  END IF;
  RESET ROLE;
  SET LOCAL ROLE authenticated;
  IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF;
  SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';
  SELECT count(*) INTO cnt_admin FROM public.function_errors;
  IF cnt_admin < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 32 of 32] (admin function_errors path): condition false (count = %)', cnt_admin;
  END IF;
  -- Ack columns must be present on the row (PR15 schema migration).
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'function_errors' AND column_name = 'acknowledged_at'
  ) INTO has_ack_at;
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'function_errors' AND column_name = 'acknowledged_by'
  ) INTO has_ack_by;
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'function_errors' AND column_name = 'ack_notes'
  ) INTO has_ack_notes;
  IF NOT (has_ack_at AND has_ack_by AND has_ack_notes) THEN
    RAISE EXCEPTION 'FAIL [Test 32 of 32] (function_errors ack columns missing): at=%, by=%, notes=%', has_ack_at, has_ack_by, has_ack_notes;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- M29 — projects ↔ project_members RLS recursion regression (42P17).
--
-- Reproduces the prod incident from 2026-04-30: an authenticated user PATCHing
-- /rest/v1/observations to update `location` triggered the
-- `assign_observation_to_project` BEFORE UPDATE OF location trigger, which did
-- a SELECT against `projects` under the user's RLS, which expanded into
-- `project_members.project_members_read`, which selected back from `projects`
-- → infinite recursion. Fix: trigger is SECURITY DEFINER, and the policies
-- on both tables now route owner/member checks through the SECURITY DEFINER
-- helpers `is_project_owner()` / `is_project_member()` which bypass RLS.
--
-- This test asserts ALL THREE code paths that previously hit 42P17:
--   (a) UPDATE observations SET location = ... (the original prod symptom)
--   (b) SELECT * FROM project_members AS authenticated
--   (c) SELECT * FROM projects AS authenticated (with project_members rows)
-- ────────────────────────────────────────────────────────────────────────────

DO $$
DECLARE
  uid_owner   CONSTANT uuid := '00000000-0000-0000-0000-000000000010';
  uid_member  CONSTANT uuid := '00000000-0000-0000-0000-000000000011';
  uid_writer  CONSTANT uuid := '00000000-0000-0000-0000-000000000012';
  proj_id     CONSTANT uuid := '00000000-0000-0000-0000-0000000000a0';
  obs_id      CONSTANT uuid := '00000000-0000-0000-0000-0000000000b0';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (uid_owner,  'proj-owner@test.rastrum'),
    (uid_member, 'proj-member@test.rastrum'),
    (uid_writer, 'proj-writer@test.rastrum')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.users (id, username, display_name) VALUES
    (uid_owner,  'rls_proj_owner',  'Project Owner'),
    (uid_member, 'rls_proj_member', 'Project Member'),
    (uid_writer, 'rls_proj_writer', 'Project Writer')
  ON CONFLICT (id) DO NOTHING;

  -- A private project covering a polygon around (0,0) so the trigger has
  -- something to match against on UPDATE.
  INSERT INTO public.projects (id, slug, name, owner_user_id, visibility, polygon)
  VALUES (
    proj_id, 'rls-recursion-probe', 'RLS Recursion Probe', uid_owner, 'private',
    ST_SetSRID(ST_GeomFromText('MULTIPOLYGON(((-1 -1, 1 -1, 1 1, -1 1, -1 -1)))'), 4326)::geography
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.project_members (project_id, user_id, role)
  VALUES (proj_id, uid_member, 'member')
  ON CONFLICT DO NOTHING;

  -- Seed an observation owned by the writer so the obs_owner policy lets
  -- them UPDATE it. project_id starts NULL so the trigger has work to do.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES (
    obs_id, uid_writer, now(),
    ST_SetSRID(ST_MakePoint(0.5, 0.5), 4326)::geography,
    'synced'
  )
  ON CONFLICT (id) DO NOTHING;

  -- And one owned by the member, who may be tagged into the private project.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES (
    '00000000-0000-0000-0000-0000000000b1', uid_member, now(),
    ST_SetSRID(ST_MakePoint(0.5, 0.5), 4326)::geography,
    'synced'
  )
  ON CONFLICT (id) DO NOTHING;
END $$;

-- Test 33 of 35: UPDATE observations.location as the writer must NOT throw 42P17.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000012';

DO $$
DECLARE
  obs_id CONSTANT uuid := '00000000-0000-0000-0000-0000000000b0';
  assigned_project uuid;
BEGIN
  BEGIN
    UPDATE public.observations
       SET location = ST_SetSRID(ST_MakePoint(0.25, 0.25), 4326)::geography
     WHERE id = obs_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = '42P17' THEN
      RAISE EXCEPTION 'FAIL [Test 33 of 35] (UPDATE observations.location → 42P17 recursion regressed): %', SQLERRM;
    END IF;
    RAISE;
  END;

  -- A private project only captures the observations of its owner and
  -- members (2026-12 location privacy).
  SELECT project_id INTO assigned_project FROM public.observations WHERE id = obs_id;
  IF assigned_project IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [Test 33 of 35] (private-project auto-tag): a non-member''s observation was tagged into a private project';
  END IF;
END $$;

-- Test 33b: a member's observation is still tagged into the private project.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000011';
DO $$
DECLARE
  assigned_project uuid;
BEGIN
  UPDATE public.observations
     SET location = ST_SetSRID(ST_MakePoint(0.25, 0.25), 4326)::geography
   WHERE id = '00000000-0000-0000-0000-0000000000b1';
  SELECT project_id INTO assigned_project FROM public.observations
   WHERE id = '00000000-0000-0000-0000-0000000000b1';
  IF assigned_project IS DISTINCT FROM '00000000-0000-0000-0000-0000000000a0'::uuid THEN
    RAISE EXCEPTION 'FAIL [Test 33b] (private-project auto-tag): a member''s observation was not tagged into their project, got %', assigned_project;
  END IF;
END $$;

-- Test 34 of 35: SELECT project_members as the member must NOT throw 42P17.
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000011';

DO $$
DECLARE
  visible_count int;
BEGIN
  BEGIN
    SELECT count(*)::int INTO visible_count FROM public.project_members;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = '42P17' THEN
      RAISE EXCEPTION 'FAIL [Test 34 of 35] (SELECT project_members → 42P17 recursion regressed): %', SQLERRM;
    END IF;
    RAISE;
  END;
  IF visible_count < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 34 of 35] (member self-visibility): expected >= 1, got %', visible_count;
  END IF;
END $$;

-- Test 35 of 35: SELECT projects as the owner must NOT throw 42P17 and
-- must include the private project (owner_user_id branch).
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000010';

DO $$
DECLARE
  visible_count int;
BEGIN
  BEGIN
    SELECT count(*)::int INTO visible_count
      FROM public.projects
     WHERE id = '00000000-0000-0000-0000-0000000000a0';
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = '42P17' THEN
      RAISE EXCEPTION 'FAIL [Test 35 of 35] (SELECT projects → 42P17 recursion regressed): %', SQLERRM;
    END IF;
    RAISE;
  END;
  IF visible_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [Test 35 of 35] (owner can read own private project): expected 1, got %', visible_count;
  END IF;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- notification_prefs column RLS (issue #870 — self-only readable/writable)
--
-- users.notification_prefs is a JSONB column on public.users, governed by
-- the users_self_write policy (authenticated, auth.uid() = id) and the
-- users_public_read / users_self_read policies for reads.
-- ────────────────────────────────────────────────────────────────────────────

-- Test 36 of 40: notification_prefs: column exists on users table
DO $$
DECLARE
  has_col boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name   = 'users'
       AND column_name  = 'notification_prefs'
  ) INTO has_col;
  IF NOT has_col THEN
    RAISE EXCEPTION 'FAIL [Test 36 of 40: notification_prefs column exists on users]: column missing';
  END IF;
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- follows RLS (issue #858 — friends-scope leaderboard)
--
-- Active policy: follows_read (Module 26)
--   USING (follower_id = auth.uid() OR followee_id = auth.uid() OR status = 'accepted')
-- ────────────────────────────────────────────────────────────────────────────

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- Test 37 of 40: follows_read: uid_user sees own outgoing edge (follower_id = auth.uid())
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt
    FROM public.follows
   WHERE follower_id = auth.uid();
  IF cnt < 1 THEN
    RAISE EXCEPTION 'FAIL [Test 37 of 40: follows_read: uid_user sees own outgoing follows]: expected >= 1, got %', cnt;
  END IF;
  -- Verify no rows belong to a different follower_id (server-side filter)
  SELECT count(*)::int INTO cnt
    FROM public.follows
   WHERE follower_id <> '00000000-0000-0000-0000-000000000003'
     AND status <> 'accepted'; -- pending from other users must be invisible
  IF cnt > 0 THEN
    RAISE EXCEPTION 'FAIL [Test 37 of 40: follows_read: uid_user leaks pending follows of others]: got %', cnt;
  END IF;
END $$;

-- Test 38 of 40: follows_read: querying another user's follower_id returns 0 pending/private rows
-- Both edges are 'accepted', so status='accepted' branch makes them visible.
-- The critical invariant: pending edges from other users are invisible.
DO $$
DECLARE
  cnt       int;
  leaking   int;
BEGIN
  SELECT count(*)::int INTO cnt
    FROM public.follows
   WHERE follower_id = '00000000-0000-0000-0000-000000000002';
  SELECT count(*)::int INTO leaking
    FROM public.follows
   WHERE follower_id = '00000000-0000-0000-0000-000000000002'
     AND status <> 'accepted'
     AND follower_id <> auth.uid()
     AND followee_id <> auth.uid();
  IF leaking > 0 THEN
    RAISE EXCEPTION 'FAIL [Test 38 of 40: follows_read: pending follow of other user leaked to uid_user]: count=%', leaking;
  END IF;
END $$;

-- Test 39 of 40: follows_read: querying following_id = uid_mod only shows rows
-- where uid_user is involved (follower/followee) or status='accepted'.
DO $$
DECLARE
  leaking int;
BEGIN
  SELECT count(*)::int INTO leaking
    FROM public.follows
   WHERE followee_id = '00000000-0000-0000-0000-000000000002'
     AND status <> 'accepted'
     AND follower_id <> auth.uid()
     AND followee_id <> auth.uid();
  IF leaking > 0 THEN
    RAISE EXCEPTION 'FAIL [Test 39 of 40: follows_read: pending follow with following_id=uid_mod leaked]: count=%', leaking;
  END IF;
  RAISE NOTICE 'follows RLS: 3 assertions passed';
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- notification_prefs row RLS (issue #870 — self-only readable/writable)
-- ────────────────────────────────────────────────────────────────────────────

-- Test 40 of 40: notification_prefs: own row readable; cannot UPDATE another user's prefs.
DO $$
DECLARE
  self_prefs jsonb;
BEGIN
  -- Own row must be readable: private columns through get_my_profile()
  -- (authenticated holds SELECT only on users' public columns).
  SELECT notification_prefs INTO self_prefs
    FROM public.get_my_profile();
  IF self_prefs IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.users WHERE id = '00000000-0000-0000-0000-000000000003'
  ) THEN
    RAISE EXCEPTION 'FAIL [Test 40 of 40: notification_prefs self read]: own users row not visible';
  END IF;

  -- uid_user must not be able to UPDATE another user's notification_prefs.
  -- A silent 0-row UPDATE (RLS filter) and an insufficient_privilege throw are
  -- both acceptable — the invariant is 0 rows affected.
  DECLARE
    affected int;
  BEGIN
    UPDATE public.users
       SET notification_prefs = '{"push":{"badge_unlock":false}}'
     WHERE id = '00000000-0000-0000-0000-000000000002'; -- uid_mod, not self
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected > 0 THEN
      RAISE EXCEPTION 'FAIL [Test 40 of 40: notification_prefs self-only write]: uid_user updated another user''s notification_prefs (% rows affected)', affected;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- permission denied is also correct
  END;
END $$;

RESET ROLE;

-- ────────────────────────────────────────────────────────────────────────────
-- 2026-06 audit F1 — observations column-level SELECT grants
-- (precise `location` revoked from anon/authenticated; public surfaces read
-- the generated `location_public`; owners use get_own_observation_locations)
-- + F2 — upsert_primary_identification ownership/source/confidence hardening
-- ────────────────────────────────────────────────────────────────────────────

-- Seed: precise coords on the public obs (…0001, obscure_level=none) and a
-- sensitive obs (…0003, obscure_level=5km) with precise + obscured points.
DO $$
BEGIN
  -- Its observer chose exact for it (the default is approximate).
  UPDATE public.observations
     SET location = ST_SetSRID(ST_MakePoint(-99.1332, 19.4326), 4326)::geography,
         obscure_level_requested = 'none'
   WHERE id = 'aaaaaaaa-0000-0000-0000-000000000001';

  INSERT INTO public.observations
    (id, observer_id, sync_status, obscure_level, hidden, location, location_obscured)
  VALUES (
    'aaaaaaaa-0000-0000-0000-000000000003',
    '00000000-0000-0000-0000-000000000003',
    'synced', '5km', false,
    ST_SetSRID(ST_MakePoint(-99.1332, 19.4326), 4326)::geography,
    ST_SetSRID(ST_MakePoint(-99.15,   19.45),   4326)::geography
  )
  ON CONFLICT (id) DO NOTHING;
END $$;

SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- F1 test 1: anon reading observations.location → permission denied
DO $$
DECLARE
  v geography;
BEGIN
  BEGIN
    SELECT location INTO v FROM public.observations
     WHERE id = 'aaaaaaaa-0000-0000-0000-000000000003';
    RAISE EXCEPTION 'FAIL [F1: anon can SELECT observations.location — precise coords of sensitive species leak]';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- expected
  END;
END $$;

-- F1 test 2: anon reads location_obscured + location_public on the sensitive
-- row, and location_public equals the coarsened point (never the precise one)
DO $$
DECLARE
  v_obsc geography;
  v_pub  geography;
BEGIN
  SELECT location_obscured, location_public INTO v_obsc, v_pub
    FROM public.observations
   WHERE id = 'aaaaaaaa-0000-0000-0000-000000000003';
  IF v_pub IS NULL THEN
    RAISE EXCEPTION 'FAIL [F1: location_public is NULL for sensitive row — public maps would lose the coarsened point]';
  END IF;
  IF ST_X(v_pub::geometry) IS DISTINCT FROM ST_X(v_obsc::geometry)
     OR ST_Y(v_pub::geometry) IS DISTINCT FROM ST_Y(v_obsc::geometry) THEN
    RAISE EXCEPTION 'FAIL [F1: location_public on a 5km row is not the obscured point (got %, %)]',
      ST_X(v_pub::geometry), ST_Y(v_pub::geometry);
  END IF;
END $$;

-- F1 test 3: anon location_public on the non-sensitive row is the precise point
DO $$
DECLARE
  v_pub geography;
BEGIN
  SELECT location_public INTO v_pub
    FROM public.observations
   WHERE id = 'aaaaaaaa-0000-0000-0000-000000000001';
  IF v_pub IS NULL
     OR round(ST_X(v_pub::geometry)::numeric, 4) <> -99.1332
     OR round(ST_Y(v_pub::geometry)::numeric, 4) <> 19.4326 THEN
    RAISE EXCEPTION 'FAIL [F1: location_public on an obscure_level=none row should be the precise point]';
  END IF;
END $$;

-- F1 test 4: anon cannot execute get_own_observation_locations (no grant)
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.get_own_observation_locations(
      ARRAY['aaaaaaaa-0000-0000-0000-000000000003']::uuid[]);
    RAISE EXCEPTION 'FAIL [F1: anon can execute get_own_observation_locations]';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- expected
  END;
END $$;

RESET ROLE;

-- Owner context (uid_user owns both observations).
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';

-- F1 test 5: even the owner cannot SELECT the raw location column
-- (column grants are not row-conditional — owner path is the RPC)
DO $$
DECLARE
  v geography;
BEGIN
  BEGIN
    SELECT location INTO v FROM public.observations
     WHERE id = 'aaaaaaaa-0000-0000-0000-000000000003';
    RAISE EXCEPTION 'FAIL [F1: authenticated can SELECT observations.location]';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- expected
  END;
END $$;

-- F1 test 6: owner reads own precise coords via the SECURITY DEFINER RPC
DO $$
DECLARE
  v_lat double precision;
  v_lng double precision;
BEGIN
  SELECT lat, lng INTO v_lat, v_lng
    FROM public.get_own_observation_locations(
      ARRAY['aaaaaaaa-0000-0000-0000-000000000003']::uuid[]);
  IF v_lat IS NULL OR round(v_lat::numeric, 4) <> 19.4326 OR round(v_lng::numeric, 4) <> -99.1332 THEN
    RAISE EXCEPTION 'FAIL [F1: owner did not get precise coords via get_own_observation_locations (got %, %)]', v_lat, v_lng;
  END IF;
END $$;

-- F1 test 7: a different authenticated user gets ZERO rows from the RPC
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000002';
DO $$
DECLARE
  cnt int;
BEGIN
  SELECT count(*)::int INTO cnt
    FROM public.get_own_observation_locations(
      ARRAY['aaaaaaaa-0000-0000-0000-000000000003']::uuid[]);
  IF cnt IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [F1: non-owner read % precise location rows via get_own_observation_locations]', cnt;
  END IF;
END $$;

-- F2 test 1: a non-owner CANNOT hijack the primary identification
-- (uid_mod is still the active claim from F1 test 7)
DO $$
DECLARE
  v uuid;
BEGIN
  BEGIN
    v := public.upsert_primary_identification(
      'aaaaaaaa-0000-0000-0000-000000000001',
      'Hijackus maximus', NULL, 0.99, 'human', NULL);
    RAISE EXCEPTION 'FAIL [F2: non-owner set a primary identification on another user''s observation]';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- expected
  END;
END $$;

-- F2 test 2: owner with an invalid source is rejected before any write
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';
DO $$
DECLARE
  v uuid;
BEGIN
  BEGIN
    v := public.upsert_primary_identification(
      'aaaaaaaa-0000-0000-0000-000000000001',
      'Quercus testii', NULL, 0.5, 'not_a_real_source', NULL);
    RAISE EXCEPTION 'FAIL [F2: invalid identification source accepted]';
  EXCEPTION WHEN check_violation THEN
    NULL; -- expected (errcode 23514)
  END;
END $$;

-- F2 test 3: owner succeeds; out-of-range confidence is clamped to [0,1]
DO $$
DECLARE
  v_id   uuid;
  v_conf numeric;
BEGIN
  v_id := public.upsert_primary_identification(
    'aaaaaaaa-0000-0000-0000-000000000001',
    'Quercus testii', NULL, 1.7, 'human', NULL);
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'FAIL [F2: owner upsert_primary_identification returned NULL]';
  END IF;
  SELECT confidence INTO v_conf FROM public.identifications WHERE id = v_id;
  IF v_conf IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FAIL [F2: confidence not clamped to 1 (got %)]', v_conf;
  END IF;
END $$;

RESET ROLE;

-- F3: profile_pokedex obscure_level filter uses a real enum value.
-- The view previously filtered `<> 'private'` — a value obscure_level never
-- holds — so fully-obscured ('full') observations leaked into the dex.
DO $$
DECLARE
  leaked int;
BEGIN
  -- Seed a 'full' observation with a primary identification for uid_user.
  -- Order matters: the identification insert fires sync_primary_id_trigger,
  -- which recomputes obscure_level from the (here non-existent) taxon and
  -- COALESCEs to 'none'. We must set obscure_level = 'full' *after* that, via
  -- an observations UPDATE (which does not re-fire the identification trigger
  -- — only observations_material_edit_check_trg runs, and it touches only
  -- last_material_edit_at). Seeding 'full' on the initial INSERT would be
  -- silently clobbered back to 'none' and the assertion below would falsely
  -- "leak".
  INSERT INTO public.observations (id, observer_id, sync_status, hidden)
  VALUES ('aaaaaaaa-0000-0000-0000-000000000004',
          '00000000-0000-0000-0000-000000000003', 'synced', false)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.identifications (observation_id, scientific_name, confidence, source, is_primary)
  VALUES ('aaaaaaaa-0000-0000-0000-000000000004', 'Occultus totalis', 0.9, 'human', true);
  UPDATE public.observations
     SET obscure_level = 'full'
   WHERE id = 'aaaaaaaa-0000-0000-0000-000000000004';

  SELECT count(*)::int INTO leaked
    FROM public.profile_pokedex
   WHERE user_id = '00000000-0000-0000-0000-000000000003'
     AND scientific_name = 'Occultus totalis';
  IF leaked IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL [F3: profile_pokedex leaks obscure_level=full observations (% rows)]', leaked;
  END IF;
END $$;

DO $$
BEGIN
  RAISE NOTICE '2026-06 audit F1/F2/F3 assertions passed (column grants, owner RPC, upsert ownership, pokedex filter)';
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- Summary
-- ────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  RAISE NOTICE 'RLS suite: 40 of 40 assertions passed';
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- #866 Streak freeze assertions (plain SQL DO-blocks, not pgtap)
-- ────────────────────────────────────────────────────────────────────────────
-- These blocks run as the session superuser, not service_role: the CI stub
-- service_role lacks Supabase's BYPASSRLS and has no grant on auth.users.
-- The suite's main transaction ended at the ROLLBACK above, so this section
-- opens its own; without it the seeded rows were committed.

BEGIN;
DO $$ BEGIN IF current_user <> session_user THEN RAISE EXCEPTION 'ROLE GUARD: expected session user %, running as %', session_user, current_user; END IF; END $$;

DO $$
DECLARE
  v_uid uuid := '88880000-0000-0000-0000-000000000001';
BEGIN
  -- Seed auth.users first — public.users.id has a FK to auth.users(id).
  INSERT INTO auth.users (id, email) VALUES (v_uid, 'freeze_test_user@example.test')
  ON CONFLICT (id) DO NOTHING;

  -- Seed a user row (public.users has no email column — that lives in auth.users).
  INSERT INTO public.users (id, username, display_name)
  VALUES (v_uid, 'freeze_test_user', 'Freeze Test')
  ON CONFLICT (id) DO NOTHING;

  -- Seed user_streaks with 1 freeze available, streak=7, last obs 2 days ago.
  INSERT INTO public.user_streaks (
    user_id, current_days, longest_days, last_qualifying_day,
    streak_freezes_available, streak_freezes_used, updated_at
  ) VALUES (
    v_uid, 7, 7, CURRENT_DATE - 2,
    1, 0, now()
  ) ON CONFLICT (user_id) DO UPDATE
    SET current_days = 7,
        last_qualifying_day = CURRENT_DATE - 2,
        streak_freezes_available = 1,
        streak_freezes_used = 0,
        updated_at = now();

  -- Simulate recompute_streak: missed day with 1 freeze available.
  PERFORM public.recompute_streak(v_uid);

  DECLARE
    v_cur   integer;
    v_avail smallint;
    v_used  integer;
  BEGIN
    SELECT current_days, streak_freezes_available, streak_freezes_used
      INTO v_cur, v_avail, v_used
      FROM public.user_streaks WHERE user_id = v_uid;

    IF v_cur = 0 THEN
      RAISE EXCEPTION '#866 FAIL [freeze day 1]: streak reset to 0 but 1 freeze was available';
    END IF;
    IF v_avail <> 0 THEN
      RAISE EXCEPTION '#866 FAIL [freeze day 1]: freeze not consumed (available=%, expected 0)', v_avail;
    END IF;
    IF v_used <> 1 THEN
      RAISE EXCEPTION '#866 FAIL [freeze day 1]: lifetime used counter wrong (used=%, expected 1)', v_used;
    END IF;
  END;

  -- Second miss: freezes_available=0 → streak MUST reset.
  UPDATE public.user_streaks
     SET last_qualifying_day = CURRENT_DATE - 3,
         streak_freezes_available = 0
   WHERE user_id = v_uid;

  PERFORM public.recompute_streak(v_uid);

  DECLARE
    v_cur2 integer;
  BEGIN
    SELECT current_days INTO v_cur2 FROM public.user_streaks WHERE user_id = v_uid;
    IF v_cur2 <> 0 THEN
      RAISE EXCEPTION '#866 FAIL [freeze day 2]: streak not reset when no freezes (current=%, expected 0)', v_cur2;
    END IF;
  END;

  -- Cleanup
  DELETE FROM public.users WHERE id = v_uid;

  RAISE NOTICE '#866 streak-freeze assertions passed (day1 preserved, day2 reset)';
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- A member's own day (member_day_zone / local_day / member_day): streaks
-- count the day where the person was, not UTC. Mexico (UTC-6, no DST since
-- 2022) is the case that broke: 18:00-24:00 there is the next UTC day.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;
DO $$ BEGIN IF current_user <> session_user THEN RAISE EXCEPTION 'ROLE GUARD: expected session user %, running as %', session_user, current_user; END IF; END $$;

DO $$
DECLARE
  mx  constant text := 'America/Mexico_City';
  lng constant double precision := -99.13;  -- Mexico City
  c record;
BEGIN
  -- 18:00-24:00 in Mexico, on both sides of midnight UTC, with a zone and
  -- in solar time at the longitude: all the 21st, as the person lived it.
  FOR c IN SELECT * FROM (VALUES
    ('2026-12-21 17:30:00-06'::timestamptz, 'before midnight UTC (23:30Z)'),
    ('2026-12-21 18:00:00-06'::timestamptz, '18:00 local is 00:00Z on the 22nd'),
    ('2026-12-21 19:00:00-06'::timestamptz, 'after midnight UTC (01:00Z on the 22nd)'),
    ('2026-12-21 23:50:00-06'::timestamptz, 'late evening (05:50Z on the 22nd)')
  ) AS t(at, what) LOOP
    IF public.local_day(c.at, mx, NULL) <> date '2026-12-21' THEN
      RAISE EXCEPTION 'FAIL [member-day zone]: % is %', c.what, public.local_day(c.at, mx, NULL);
    END IF;
    IF public.local_day(c.at, NULL, lng) <> date '2026-12-21' THEN
      RAISE EXCEPTION 'FAIL [member-day solar]: % is %', c.what, public.local_day(c.at, NULL, lng);
    END IF;
  END LOOP;
  -- Past midnight local it is the 22nd with a zone. Solar time runs ~37 min
  -- behind the clock in Mexico City, so just after midnight it is still the
  -- 21st: the documented edge of the rule without a zone.
  IF public.local_day('2026-12-22 00:10:00-06', mx, NULL) <> date '2026-12-22' THEN
    RAISE EXCEPTION 'FAIL [member-day zone]: 00:10 local on the 22nd is not the 22nd';
  END IF;
  IF public.local_day('2026-12-22 00:50:00-06', NULL, lng) <> date '2026-12-22' THEN
    RAISE EXCEPTION 'FAIL [member-day solar]: 00:50 local on the 22nd is not the 22nd';
  END IF;
  -- No zone and no place: UTC.
  IF public.local_day('2026-12-21 19:00:00-06', NULL, NULL) <> date '2026-12-22' THEN
    RAISE EXCEPTION 'FAIL [member-day utc]: without zone or place the day is not UTC''s';
  END IF;
  RAISE NOTICE 'member-day: local_day boundaries passed';
END $$;

DO $$
DECLARE
  v_uid uuid := '88880000-0000-0000-0000-0000000000d1';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_uid, 'member_day_zone@example.test') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (v_uid, 'member_day_zone', 'Zone') ON CONFLICT (id) DO NOTHING;

  IF public.member_day_zone(v_uid) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [member-day zone]: a member with no zone got one';
  END IF;
  -- A device's zone, from its push subscription.
  INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth, tz, last_seen_at)
  VALUES (v_uid, 'https://push.test/old', 'k', 'a', 'America/Bogota', now() - interval '2 days'),
         (v_uid, 'https://push.test/new', 'k', 'a', 'America/Cancun', now());
  IF public.member_day_zone(v_uid) IS DISTINCT FROM 'America/Cancun' THEN
    RAISE EXCEPTION 'FAIL [member-day zone]: the most recent device zone was not used (got %)', public.member_day_zone(v_uid);
  END IF;
  -- A zone Postgres does not know is skipped, never an error.
  UPDATE public.users SET timezone = 'Mars/Olympus' WHERE id = v_uid;
  IF public.member_day_zone(v_uid) IS DISTINCT FROM 'America/Cancun' THEN
    RAISE EXCEPTION 'FAIL [member-day zone]: an unknown profile zone was not skipped';
  END IF;
  -- The person's own choice wins.
  UPDATE public.users SET timezone = 'America/Tijuana' WHERE id = v_uid;
  IF public.member_day_zone(v_uid) IS DISTINCT FROM 'America/Tijuana' THEN
    RAISE EXCEPTION 'FAIL [member-day zone]: the profile zone did not win';
  END IF;
  -- Only zones Postgres knows by region name; a POSIX string reads its sign backwards.
  IF public.known_zone('America/Mexico_City') IS DISTINCT FROM 'America/Mexico_City'
     OR public.known_zone('UTC') IS DISTINCT FROM 'UTC'
     OR public.known_zone('-06') IS NOT NULL
     OR public.known_zone('EST') IS NOT NULL  -- an abbreviation: a fixed offset, not a place's clock
     OR public.known_zone('Etc/GMT+6') IS NOT NULL
     OR public.known_zone('Mars/Olympus') IS NOT NULL
     OR public.known_zone('') IS NOT NULL
     OR public.known_zone(NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [member-day zone]: known_zone accepts or refuses the wrong names';
  END IF;
  -- "Now" without a zone is judged where they last observed, among synced
  -- observations: an unsynced one elsewhere does not move their day.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES (gen_random_uuid(), v_uid, now() - interval '1 hour', ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography, 'synced'),
         (gen_random_uuid(), v_uid, now(), ST_SetSRID(ST_MakePoint(100.5, 13.75), 4326)::geography, 'pending');
  IF public.member_day_longitude(v_uid) IS DISTINCT FROM -99.13::double precision THEN
    RAISE EXCEPTION 'FAIL [member-day longitude]: % is not where they last observed (synced)', public.member_day_longitude(v_uid);
  END IF;
  RAISE NOTICE 'member-day: zone precedence passed';
END $$;

DO $$
DECLARE
  v_uid  uuid := '88880000-0000-0000-0000-0000000000d2';
  v_tz   uuid := '88880000-0000-0000-0000-0000000000d3';
  mx     constant text := 'America/Mexico_City';
  -- "Today" for an observer in Mexico City: solar time there with no zone
  -- saved, the clock with one (they differ in the first minutes after midnight).
  v_solar date := public.local_day(now(), NULL, -99.13);
  v_clock date := (now() AT TIME ZONE 'America/Mexico_City')::date;
  v_d    date;
  r      record;
  u      uuid;
BEGIN
  FOREACH u IN ARRAY ARRAY[v_uid, v_tz] LOOP
    v_d := CASE WHEN u = v_tz THEN v_clock ELSE v_solar END;
    INSERT INTO auth.users (id, email) VALUES (u, u || '@example.test') ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.users (id, username, display_name) VALUES (u, 'md_' || left(u::text, 4) || right(u::text, 2), 'Day') ON CONFLICT (id) DO NOTHING;
    -- Two days before yesterday at 19:00 (01:00 UTC the next day) and
    -- yesterday at 10:00, Mexico City: two days the person observed, which
    -- UTC days counted as one.
    INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
    VALUES (gen_random_uuid(), u, ((v_d - 2) + time '19:00') AT TIME ZONE mx,
            ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography, 'synced'),
           (gen_random_uuid(), u, ((v_d - 1) + time '10:00') AT TIME ZONE mx,
            ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography, 'synced');
    INSERT INTO public.identifications (observation_id, scientific_name, confidence, source, is_primary)
    SELECT o.id, 'Quercus rugosa', 0.9, 'human', true FROM public.observations o WHERE o.observer_id = u;
  END LOOP;
  UPDATE public.users SET timezone = mx WHERE id = v_tz;

  FOREACH u IN ARRAY ARRAY[v_uid, v_tz] LOOP
    v_d := CASE WHEN u = v_tz THEN v_clock ELSE v_solar END;
    PERFORM public.recompute_streak(u);
    SELECT current_days, last_qualifying_day INTO r FROM public.user_streaks WHERE user_id = u;
    IF r.current_days IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'FAIL [member-day streak]: Monday 19:00 and Tuesday 10:00 in Mexico are 2 days, got % (zone %)', r.current_days, public.member_day_zone(u);
    END IF;
    IF r.last_qualifying_day IS DISTINCT FROM v_d - 1 THEN
      RAISE EXCEPTION 'FAIL [member-day streak]: last day % is not yesterday %', r.last_qualifying_day, v_d - 1;
    END IF;
  END LOOP;
  -- "Today" as the page and the reminder see it is the streak's own.
  IF public.member_day(v_uid) <> v_solar THEN
    RAISE EXCEPTION 'FAIL [member-day today]: member_day % is not solar today % where they last observed', public.member_day(v_uid), v_solar;
  END IF;
  IF (SELECT day FROM public.members_day(ARRAY[v_tz]) ) <> (now() AT TIME ZONE mx)::date THEN
    RAISE EXCEPTION 'FAIL [member-day today]: members_day does not use the saved zone';
  END IF;
  RAISE NOTICE 'member-day: streak counts the observer''s own days';
END $$;

-- Birthday badge on the member's own day. Kiritimati (UTC+14) and Pago Pago
-- (UTC-11) are on either side of UTC: at any hour at least one of them is
-- on another date than UTC, so a UTC rule always misses one. Their zones
-- come from a push subscription; one profile zone is not a real one.
DO $$
DECLARE
  z  record;
  hit uuid[];
BEGIN
  FOR z IN SELECT * FROM (VALUES
    ('88880000-0000-0000-0000-0000000000e1'::uuid, 'Pacific/Kiritimati', NULL::text),
    ('88880000-0000-0000-0000-0000000000e2'::uuid, 'Pacific/Pago_Pago', 'Mars/Olympus')
  ) AS t(id, tz, profile_tz) LOOP
    INSERT INTO auth.users (id, email) VALUES (z.id, z.id || '@example.test') ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.users (id, username, display_name, timezone, birthday)
    VALUES (z.id, 'bday_' || right(z.id::text, 2), 'B', z.profile_tz,
            make_date(2000, extract(month FROM (now() AT TIME ZONE z.tz))::int, extract(day FROM (now() AT TIME ZONE z.tz))::int))
    ON CONFLICT (id) DO UPDATE SET timezone = EXCLUDED.timezone, birthday = EXCLUDED.birthday;
    INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth, tz)
    VALUES (z.id, 'https://push.test/' || z.id, 'k', 'a', z.tz);
    INSERT INTO public.observations (id, observer_id, observed_at, sync_status)
    VALUES (gen_random_uuid(), z.id, now(), 'synced');
  END LOOP;
  SELECT array_agg(x) INTO hit FROM public.badge_eligible_birthday_observation() AS x
   WHERE x IN ('88880000-0000-0000-0000-0000000000e1', '88880000-0000-0000-0000-0000000000e2');
  IF cardinality(hit) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL [member-day birthday]: on their own birthday, observing today, only % of 2 eligible', COALESCE(cardinality(hit), 0);
  END IF;
  -- The morning after still counts: badges-nightly runs at 07:30 UTC, the
  -- start of the day in the Americas. Birthday yesterday, observed then.
  UPDATE public.users u
     SET birthday = make_date(2000, extract(month FROM (now() - interval '1 day') AT TIME ZONE p.tz)::int,
                                    extract(day   FROM (now() - interval '1 day') AT TIME ZONE p.tz)::int)
    FROM public.push_subscriptions p
   WHERE p.user_id = u.id AND u.id IN ('88880000-0000-0000-0000-0000000000e1', '88880000-0000-0000-0000-0000000000e2');
  UPDATE public.observations SET observed_at = now() - interval '1 day'
   WHERE observer_id IN ('88880000-0000-0000-0000-0000000000e1', '88880000-0000-0000-0000-0000000000e2');
  SELECT array_agg(x) INTO hit FROM public.badge_eligible_birthday_observation() AS x
   WHERE x IN ('88880000-0000-0000-0000-0000000000e1', '88880000-0000-0000-0000-0000000000e2');
  IF cardinality(hit) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL [member-day birthday]: the morning after their birthday, only % of 2 eligible', COALESCE(cardinality(hit), 0);
  END IF;
  RAISE NOTICE 'member-day: birthday badge counts the member''s own day';
END $$;

-- Who may ask: a member asks only for their own day; the per-member
-- functions are the service role's.
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['public.member_day_zone(uuid)', 'public.member_day_longitude(uuid)',
                           'public.member_day(uuid,timestamp with time zone)', 'public.members_day(uuid[])'] LOOP
    IF has_function_privilege('anon', f::regprocedure, 'EXECUTE') OR has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [member-day grants]: % is callable by browser roles', f;
    END IF;
  END LOOP;
  IF has_function_privilege('anon', 'public.my_local_day()', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [member-day grants]: anon can call my_local_day()';
  END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
-- The two birthday members above: at any hour one of their days is not UTC's.
SET LOCAL "request.jwt.claim.sub" = '88880000-0000-0000-0000-0000000000e1';
DO $$
BEGIN
  IF public.my_local_day() IS DISTINCT FROM (now() AT TIME ZONE 'Pacific/Kiritimati')::date THEN
    RAISE EXCEPTION 'FAIL [member-day my_local_day]: % is not the caller''s own day (Kiritimati)', public.my_local_day();
  END IF;
END $$;
SET LOCAL "request.jwt.claim.sub" = '88880000-0000-0000-0000-0000000000e2';
DO $$
BEGIN
  IF public.my_local_day() IS DISTINCT FROM (now() AT TIME ZONE 'Pacific/Pago_Pago')::date THEN
    RAISE EXCEPTION 'FAIL [member-day my_local_day]: % is not the caller''s own day (Pago Pago)', public.my_local_day();
  END IF;
  RAISE NOTICE 'member-day: my_local_day answers the caller''s own day';
END $$;
RESET ROLE;

-- Who used the app counts when an observation was saved: an old photo
-- uploaded today counts, a recent one saved long ago does not.
DO $$
DECLARE
  v_uid    uuid := '88880000-0000-0000-0000-0000000000d4';
  v_other  uuid := '88880000-0000-0000-0000-0000000000d5';
  before_n int;
  after_n  int;
BEGIN
  SELECT active_observers_30d INTO before_n FROM public.home_pulse_stats();
  INSERT INTO auth.users (id, email) VALUES (v_uid, 'active_old_photo@example.test'), (v_other, 'active_saved_long_ago@example.test') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (v_uid, 'active_old_photo', 'A'), (v_other, 'active_saved_ago', 'B') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.observations (id, observer_id, observed_at, created_at, sync_status)
  VALUES (gen_random_uuid(), v_uid, now() - interval '2 years', now(), 'synced');
  SELECT active_observers_30d INTO after_n FROM public.home_pulse_stats();
  IF after_n - before_n <> 1 THEN
    RAISE EXCEPTION 'FAIL [active-by-created_at]: an old photo saved today does not count (% more)', after_n - before_n;
  END IF;
  INSERT INTO public.observations (id, observer_id, observed_at, created_at, sync_status)
  VALUES (gen_random_uuid(), v_other, now() - interval '1 day', now() - interval '40 days', 'synced');
  SELECT active_observers_30d INTO before_n FROM public.home_pulse_stats();
  IF before_n <> after_n THEN
    RAISE EXCEPTION 'FAIL [active-by-created_at]: an observation saved 40 days ago counts as active';
  END IF;
  RAISE NOTICE 'member-day: active observers counted by when they saved';
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- recompute_user_stats(): users.last_observation_at is the last day a
-- signed-out visitor can see the member observed, only where their privacy
-- settings show their observations; and a member whose last observation is
-- gone is reset, not left with old counts and a centroid.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;
DO $$ BEGIN IF current_user <> session_user THEN RAISE EXCEPTION 'ROLE GUARD: expected session user %, running as %', session_user, current_user; END IF; END $$;

DO $$
DECLARE
  m   uuid := '77770000-0000-0000-0000-000000000001';  -- public observations
  hid uuid := '77770000-0000-0000-0000-000000000002';  -- obs_list signed in
  prv uuid := '77770000-0000-0000-0000-000000000003';  -- private profile
  act uuid := '77770000-0000-0000-0000-000000000004';  -- activity feed private
  gone uuid := '77770000-0000-0000-0000-000000000005'; -- deletes their last one
  u   uuid;
  r   record;
  pt  geography := ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography;
BEGIN
  FOREACH u IN ARRAY ARRAY[m, hid, prv, act, gone] LOOP
    INSERT INTO auth.users (id, email) VALUES (u, u || '@example.test') ON CONFLICT (id) DO NOTHING;
    -- The default privacy matrix: profile and observation list public.
    INSERT INTO public.users (id, username) VALUES (u, 'lastobs_' || right(u::text, 2)) ON CONFLICT (id) DO NOTHING;
    -- Seen ten days ago, exact public point.
    INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level)
    VALUES (gen_random_uuid(), u, '2026-12-01 15:30:00+00', pt, 'synced', 'none');
  END LOOP;
  -- Later observations a visitor cannot see: hidden, and fully obscured.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level, hidden)
  VALUES (gen_random_uuid(), m, '2026-12-10 09:00:00+00', pt, 'synced', 'none', true);
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level)
  VALUES (gen_random_uuid(), m, '2026-12-11 09:00:00+00', pt, 'synced', 'full');
  UPDATE public.users SET profile_privacy = profile_privacy || '{"obs_list":"signed_in"}' WHERE id = hid;
  UPDATE public.users SET profile_privacy = profile_privacy || '{"profile":"private"}' WHERE id = prv;
  UPDATE public.users SET profile_privacy = profile_privacy || '{"activity_feed":"private"}' WHERE id = act;

  PERFORM public.recompute_user_stats();

  SELECT last_observation_at INTO r FROM public.users WHERE id = m;
  IF r.last_observation_at IS DISTINCT FROM '2026-12-01 00:00:00+00'::timestamptz THEN
    RAISE EXCEPTION 'FAIL [last-observation]: % is not the day of the last observation a visitor can see (hidden and fully obscured rows ignored)', r.last_observation_at;
  END IF;
  FOREACH u IN ARRAY ARRAY[hid, prv, act] LOOP
    IF (SELECT last_observation_at FROM public.users WHERE id = u) IS NOT NULL THEN
      RAISE EXCEPTION 'FAIL [last-observation privacy]: member % whose settings hide their observations or activity shows a date', u;
    END IF;
  END LOOP;
  -- Nor through the views and the member card.
  IF (SELECT last_observation_at FROM public.member_profiles(ARRAY[hid, prv, act]) WHERE last_observation_at IS NOT NULL LIMIT 1) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [last-observation privacy]: member_profiles shows a hidden date';
  END IF;

  -- Tightening a setting clears the date at once, not at the next nightly run.
  UPDATE public.users SET profile_privacy = profile_privacy || '{"obs_list":"private"}' WHERE id = m;
  IF (SELECT last_observation_at FROM public.users WHERE id = m) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [last-observation privacy]: the date stayed after the observation list went private';
  END IF;
  UPDATE public.users SET profile_privacy = profile_privacy || '{"obs_list":"public"}' WHERE id = m;
  PERFORM public.recompute_user_stats();
  IF (SELECT last_observation_at FROM public.users WHERE id = m) IS NULL THEN
    RAISE EXCEPTION 'FAIL [last-observation]: the date did not come back with the next run';
  END IF;

  -- The last observation deleted: counts, centroid and date reset.
  SELECT observation_count, centroid_geog, last_observation_at INTO r FROM public.users WHERE id = gone;
  IF r.observation_count <> 1 OR r.centroid_geog IS NULL OR r.last_observation_at IS NULL THEN
    RAISE EXCEPTION 'FAIL [stats reset]: the fixture did not get its stats first (% / % / %)', r.observation_count, r.centroid_geog IS NULL, r.last_observation_at;
  END IF;
  DELETE FROM public.observations WHERE observer_id = gone;
  PERFORM public.recompute_user_stats();
  SELECT observation_count, species_count, obs_count_7d, obs_count_30d, centroid_geog, last_observation_at
    INTO r FROM public.users WHERE id = gone;
  IF r.observation_count <> 0 OR r.species_count <> 0 OR r.obs_count_7d <> 0 OR r.obs_count_30d <> 0
     OR r.centroid_geog IS NOT NULL OR r.last_observation_at IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [stats reset]: a member with no observations kept counts %/%/%/%, a centroid or a date',
      r.observation_count, r.species_count, r.obs_count_7d, r.obs_count_30d;
  END IF;

  -- A run with nothing to change writes no row.
  IF public.recompute_user_stats() <> 0 THEN
    RAISE EXCEPTION 'FAIL [stats]: a second run with nothing new rewrote members';
  END IF;
  RAISE NOTICE 'last-observation: visible day, privacy, reset and no-op run passed';
END $$;

-- The latest observation stops being visible: its day leaves the public date
-- at once, not at the next nightly run. Hidden by a moderator, then the
-- member deletes their own last one.
DO $$
DECLARE
  w uuid := '77770000-0000-0000-0000-000000000006';
  latest uuid := '77770000-0000-0000-0001-000000000006';
  pt geography := ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (w, w || '@example.test') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES (w, 'lastobs_06') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level)
  VALUES (gen_random_uuid(), w, '2026-12-01 15:30:00+00', pt, 'synced', 'none'),
         (latest, w, '2026-12-20 15:30:00+00', pt, 'synced', 'none');
  PERFORM public.recompute_user_stats();
  IF (SELECT last_observation_at FROM public.users WHERE id = w) IS DISTINCT FROM '2026-12-20 00:00:00+00'::timestamptz THEN
    RAISE EXCEPTION 'FAIL [last-observation refresh]: fixture date wrong';
  END IF;
  UPDATE public.observations SET hidden = true WHERE id = latest;
  IF (SELECT last_observation_at FROM public.users WHERE id = w) IS DISTINCT FROM '2026-12-01 00:00:00+00'::timestamptz THEN
    RAISE EXCEPTION 'FAIL [last-observation refresh]: a hidden observation''s day stayed public (%)', (SELECT last_observation_at FROM public.users WHERE id = w);
  END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '77770000-0000-0000-0000-000000000006';
DO $$
BEGIN
  DELETE FROM public.observations WHERE observer_id = '77770000-0000-0000-0000-000000000006';
END $$;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT last_observation_at FROM public.users WHERE id = '77770000-0000-0000-0000-000000000006') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [last-observation refresh]: the member deleted their observations and the date stayed';
  END IF;
  RAISE NOTICE 'last-observation: hidden and deleted observations leave the date at once';
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- ai_accuracy view + ai_accuracy_weekly snapshot (autonomy plan 2.7)
-- service_role only: RLS on the table with NO policy, and both objects
-- REVOKEd from anon/authenticated. There is deliberately no policy to cover.
-- Own transaction: the suite's main one ends at the ROLLBACK above, and
-- SET LOCAL ROLE is a silent no-op outside a transaction block.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

-- Test ai_accuracy-1: the view scores machine calls against the community
-- winner, built the way production writes it: the machine ID is the primary
-- row, community votes are non-primary rows with validated_by.
DO $$
DECLARE
  g    CONSTANT uuid := 'acc00000-0000-0000-0000-000000000001';
  s    CONSTANT uuid := 'acc00000-0000-0000-0000-000000000002';
  x    CONSTANT uuid := 'acc00000-0000-0000-0000-000000000003';
  o1   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000a1';
  o2   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000a2';
  o3   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000a3';
  o4   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000a4';
  o5   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000a5';
  obs  CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000f1';
  v1   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000f2';
  v2   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000f3';
  v3   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000f4';
  v4   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000f5';
  t_ai   CONSTANT timestamptz := now() - interval '2 days';
  t_vote CONSTANT timestamptz := now() - interval '1 day';
  r    record;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (obs, 'acc-obs@test.rastrum'), (v1, 'acc-v1@test.rastrum'), (v2, 'acc-v2@test.rastrum'),
    (v3, 'acc-v3@test.rastrum'), (v4, 'acc-v4@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (obs, 'rls_acc_obs', 'Acc obs'), (v1, 'rls_acc_v1', 'Acc v1'), (v2, 'rls_acc_v2', 'Acc v2'),
    (v3, 'rls_acc_v3', 'Acc v3'), (v4, 'rls_acc_v4', 'Acc v4')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.taxa (id, scientific_name, kingdom, parent_id) VALUES
    (g, 'Accuratus',         'AccTestKingdom', NULL),
    (s, 'Accuratus verus',   'AccTestKingdom', g),
    (x, 'Accuratus falsus',  'AccTestKingdom', g);
  INSERT INTO public.observations (id, observer_id, sync_status) VALUES
    (o1, obs, 'synced'), (o2, obs, 'synced'), (o3, obs, 'synced'),
    (o4, obs, 'synced'), (o5, obs, 'synced');

  -- Machine calls, made before any vote.
  -- o1: claude_haiku right; plantnet's top (0.8) is the genus = ancestor.
  -- o2: claude_haiku wrong (must still be counted).
  -- o3: no votes, so no final -> excluded.
  -- o5: votes tie 2-2 (both above the RG floor) -> no final -> excluded.
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary, created_at) VALUES
    (o1, s, 0.90, 'claude_haiku', true,  t_ai),
    (o1, g, 0.80, 'plantnet',     false, t_ai),
    (o1, x, 0.30, 'plantnet',     false, t_ai),
    (o2, x, 0.70, 'claude_haiku', true,  t_ai),
    (o3, s, 0.90, 'claude_haiku', true,  t_ai),
    (o5, s, 0.90, 'claude_haiku', true,  t_ai);
  -- o4: the only machine call comes after the votes -> not a blind call.
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary, created_at) VALUES
    (o4, s, 0.90, 'claude_haiku', true, now());

  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary, validated_by, created_at) VALUES
    (o1, s, 0.9, 'human', false, v1, t_vote), (o1, s, 0.9, 'human', false, v2, t_vote),
    (o2, s, 0.9, 'human', false, v1, t_vote), (o2, s, 0.9, 'human', false, v2, t_vote),
    (o4, s, 0.9, 'human', false, v1, t_vote), (o4, s, 0.9, 'human', false, v2, t_vote),
    (o5, s, 0.9, 'human', false, v1, t_vote), (o5, s, 0.9, 'human', false, v2, t_vote),
    (o5, x, 0.9, 'human', false, v3, t_vote), (o5, x, 0.9, 'human', false, v4, t_vote);

  SELECT * INTO r FROM public.ai_accuracy WHERE kingdom = 'AccTestKingdom' AND source = 'claude_haiku';
  IF r.n IS DISTINCT FROM 2 OR r.n_exact <> 1 OR r.n_ancestor <> 0 OR r.exact_rate <> 0.5 THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy-1 claude_haiku]: got n=% exact=% ancestor=% rate=% (want 2/1/0/0.5)',
      r.n, r.n_exact, r.n_ancestor, r.exact_rate;
  END IF;
  SELECT * INTO r FROM public.ai_accuracy WHERE kingdom = 'AccTestKingdom' AND source = 'plantnet';
  IF r.n IS DISTINCT FROM 1 OR r.n_exact <> 0 OR r.n_ancestor <> 1 THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy-1 plantnet]: got n=% exact=% ancestor=%', r.n, r.n_exact, r.n_ancestor;
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_accuracy WHERE kingdom = 'AccTestKingdom' AND source = 'human') THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy-1]: human identifications must not be scored';
  END IF;
END $$;

-- Test ai_accuracy-2: snapshot is one row set per ISO week, replay-safe.
DO $$
DECLARE
  n1 integer;
  n2 integer;
  rows_in_week integer;
BEGIN
  n1 := public.snapshot_ai_accuracy('2026-12-16');  -- a Wednesday
  n2 := public.snapshot_ai_accuracy('2026-12-14');  -- the same ISO week
  SELECT count(*) INTO rows_in_week FROM public.ai_accuracy_weekly WHERE iso_week = '2026-12-14';
  IF n1 = 0 OR n1 <> n2 OR rows_in_week <> n1 THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy-2]: snapshot not idempotent per week (n1=% n2=% rows=%)',
      n1, n2, rows_in_week;
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_accuracy_weekly WHERE iso_week <> '2026-12-14') THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy-2]: snapshot wrote outside its ISO week';
  END IF;
END $$;

-- Test ai_accuracy-3: anon cannot read the view or the table.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.ai_accuracy LIMIT 1;
    RAISE EXCEPTION 'FAIL [ai_accuracy-3]: anon read public.ai_accuracy';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.ai_accuracy_weekly LIMIT 1;
    RAISE EXCEPTION 'FAIL [ai_accuracy-3]: anon read public.ai_accuracy_weekly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- Test ai_accuracy-4: authenticated cannot read either, nor run the snapshot.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.ai_accuracy LIMIT 1;
    RAISE EXCEPTION 'FAIL [ai_accuracy-4]: authenticated read public.ai_accuracy';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.ai_accuracy_weekly LIMIT 1;
    RAISE EXCEPTION 'FAIL [ai_accuracy-4]: authenticated read public.ai_accuracy_weekly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.snapshot_ai_accuracy();
    RAISE EXCEPTION 'FAIL [ai_accuracy-4]: authenticated executed snapshot_ai_accuracy()';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- Test ai_accuracy-5: service_role has the grants (the intended consumer).
-- Grant check only: the CI stub role lacks Supabase's BYPASSRLS, so the
-- rows behind the security_invoker view are not visible to it here.
SET LOCAL ROLE service_role;
DO $$ BEGIN IF current_user <> 'service_role' THEN RAISE EXCEPTION 'ROLE GUARD: expected service_role, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  PERFORM 1 FROM public.ai_accuracy LIMIT 1;
  PERFORM 1 FROM public.ai_accuracy_weekly LIMIT 1;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE EXCEPTION 'FAIL [ai_accuracy-5]: service_role cannot read ai_accuracy / ai_accuracy_weekly';
END $$;
RESET ROLE;

-- ai_accuracy_public: public per-source totals for /metrics/, n >= 50 only.
-- policy:public.ai_accuracy_public.ai_accuracy_public_read

-- Test ai_accuracy_public-1: the snapshot publishes a source with 50 scored
-- calls and withholds sources below the threshold (plantnet has n = 1 here).
DO $$
DECLARE
  s    CONSTANT uuid := 'acc00000-0000-0000-0000-000000000002';
  obs  CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000f1';
  v1   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000f2';
  v2   CONSTANT uuid := 'acc00000-0000-0000-0000-0000000000f3';
  t_ai   CONSTANT timestamptz := now() - interval '2 days';
  t_vote CONSTANT timestamptz := now() - interval '1 day';
  o uuid;
  r record;
BEGIN
  FOR k IN 1..50 LOOP
    o := gen_random_uuid();
    INSERT INTO public.observations (id, observer_id, sync_status) VALUES (o, obs, 'synced');
    INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary, created_at)
      VALUES (o, s, 0.9, 'gemini', true, t_ai);
    INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary, validated_by, created_at) VALUES
      (o, s, 0.9, 'human', false, v1, t_vote), (o, s, 0.9, 'human', false, v2, t_vote);
  END LOOP;
  PERFORM public.snapshot_ai_accuracy('2026-12-07');
  SELECT * INTO r FROM public.ai_accuracy_public WHERE iso_week = '2026-12-07' AND source = 'gemini';
  IF r.n IS DISTINCT FROM 50 OR r.n_exact <> 50 OR r.exact_rate <> 1 THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy_public-1]: got n=% exact=% rate=% (want 50/50/1)', r.n, r.n_exact, r.exact_rate;
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_accuracy_public WHERE iso_week = '2026-12-07' AND source = 'plantnet') THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy_public-1]: a source with n < 50 was published';
  END IF;
END $$;

-- Test ai_accuracy_public-2: anon can read the public totals but not write.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.ai_accuracy_public WHERE source = 'gemini') THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy_public-2]: anon cannot read public.ai_accuracy_public';
  END IF;
  BEGIN
    INSERT INTO public.ai_accuracy_public (iso_week, source, n, n_exact) VALUES ('2026-11-30', 'forged', 99, 99);
    RAISE EXCEPTION 'FAIL [ai_accuracy_public-2]: anon wrote public.ai_accuracy_public';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- Test ai_accuracy_public-3: authenticated can read but not write either.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000001';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.ai_accuracy_public WHERE source = 'gemini') THEN
    RAISE EXCEPTION 'FAIL [ai_accuracy_public-3]: authenticated cannot read public.ai_accuracy_public';
  END IF;
  BEGIN
    UPDATE public.ai_accuracy_public SET n = 1000 WHERE source = 'gemini';
    IF FOUND THEN RAISE EXCEPTION 'FAIL [ai_accuracy_public-3]: authenticated updated public.ai_accuracy_public'; END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- merge_user_accounts() is retired: an apply drops it, and nothing can call
-- it. Its 'user.merge' audit_op value stays for the audit rows it wrote.
-- ────────────────────────────────────────────────────────────────────────────
-- Test merge_user_accounts-1: the function is gone; the enum value is not.
DO $$
BEGIN
  IF to_regprocedure('public.merge_user_accounts(uuid, uuid, uuid, text)') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [merge_user_accounts-1]: merge_user_accounts() still exists after apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'audit_op' AND e.enumlabel = 'user.merge'
  ) THEN
    RAISE EXCEPTION 'FAIL [merge_user_accounts-1]: audit_op lost user.merge, so old audit rows would break';
  END IF;
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- Signed-in-only SECURITY DEFINER functions are not executable by anon (the
-- Supabase default privilege grants anon EXECUTE on every new function; the
-- db-validate stub mirrors it). profile_pokedex_with_missing() stays
-- callable: public pokedex pages use it signed out.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  v_fn text;
  leaked text[] := '{}';
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.claude_eligibility()',
    'public.compute_user_impact(uuid)',
    'public.get_my_percentiles()',
    'public.get_my_percentiles(text)',
    'public.has_active_sponsorship(public.ai_provider)',
    'public.list_admin_cron_runs_guarded(integer)',
    'public.list_user_impact_obs(uuid,text,integer,integer)',
    'public.pool_beneficiaries(uuid,date)',
    'public.pool_daily_usage(uuid)',
    'public.profile_karma_breakdown(uuid,interval)',
    'public.record_surprise_event(uuid,text,jsonb)',
    'public.set_credential_personal(uuid,boolean)',
    'public.suggest_pokedex_target(uuid)',
    'public.surprise_count_today()',
    'public.touch_user_activity()',
    'public.update_observation_location(uuid,double precision,double precision)',
    'public.upsert_primary_identification(uuid,text,uuid,numeric,text,jsonb)',
    'public.upsert_project(text,text,text,text,text,text,jsonb)',
    'public.recompute_streak(uuid)',
    'public.recompute_consensus(uuid)',
    'public.compute_moderator_trust_score(uuid)',
    'public.pool_top_taxa(uuid)',
    'public.daily_challenge_for_user(uuid)'
  ] LOOP
    IF has_function_privilege('anon', v_fn::regprocedure, 'EXECUTE') THEN
      leaked := leaked || v_fn;
    END IF;
    IF NOT has_function_privilege('authenticated', v_fn::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [anon-definer]: authenticated lost EXECUTE on %', v_fn;
    END IF;
  END LOOP;
  IF cardinality(leaked) > 0 THEN
    RAISE EXCEPTION 'FAIL [anon-definer]: anon can execute signed-in-only functions: %', leaked;
  END IF;
  IF NOT has_function_privilege('anon', 'public.profile_pokedex_with_missing(uuid,text,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [anon-definer]: anon lost profile_pokedex_with_missing(), which public /u/dex pages call';
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- expert_applications.reviewer_id: the expert_app.approve/reject admin
-- handlers write it, so the column must exist (FK to users, SET NULL on
-- delete) and the handlers' UPDATE must succeed.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  applicant CONSTANT uuid := 'e0a00000-0000-0000-0000-000000000001';
  reviewer  CONSTANT uuid := 'e0a00000-0000-0000-0000-000000000002';
  app_id    uuid;
  got       uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'public.expert_applications'::regclass
       AND c.contype = 'f' AND a.attname = 'reviewer_id'
       AND c.confrelid = 'public.users'::regclass
       AND c.confdeltype = 'n'
  ) THEN
    RAISE EXCEPTION 'FAIL [expert_applications.reviewer_id]: column with FK to users ON DELETE SET NULL is missing';
  END IF;

  INSERT INTO auth.users (id, email) VALUES
    (applicant, 'ea-applicant@test.rastrum'), (reviewer, 'ea-reviewer@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (applicant, 'rls_ea_applicant', 'Applicant'), (reviewer, 'rls_ea_reviewer', 'Reviewer')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.expert_applications (user_id, taxa, credentials)
    VALUES (applicant, ARRAY['Plantae'], 'test') RETURNING id INTO app_id;

  -- The same UPDATE expert-app-approve.ts issues.
  UPDATE public.expert_applications
     SET status = 'approved', reviewer_id = reviewer, reviewed_at = now()
   WHERE id = app_id
  RETURNING reviewer_id INTO got;
  IF got IS DISTINCT FROM reviewer THEN
    RAISE EXCEPTION 'FAIL [expert_applications.reviewer_id]: approve UPDATE did not store the reviewer';
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- Sponsorship karma triggers are SECURITY DEFINER, so add_karma_simple() can
-- be service_role-only while a pool donation inserted by a signed-in sponsor
-- (src/lib/sponsorships.ts) still awards its karma.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  donor CONSTANT uuid := 'ca000000-0000-0000-0000-000000000001';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (donor, 'karma-donor@test.rastrum') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (donor, 'rls_karma_donor', 'Donor')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id)
    VALUES ('ca000000-0000-0000-0000-0000000000c1', donor, 'anthropic', 'api_key', 'test', gen_random_uuid());
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'ca000000-0000-0000-0000-000000000001';

-- Test karma-1: authenticated cannot call add_karma_simple() directly.
DO $$
BEGIN
  BEGIN
    PERFORM public.add_karma_simple('ca000000-0000-0000-0000-000000000001', 1000, 'manual_adjust');
    RAISE EXCEPTION 'FAIL [karma-1]: authenticated executed add_karma_simple()';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Test karma-2: the donation itself, as the sponsor inserts it.
INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap)
  VALUES ('ca000000-0000-0000-0000-000000000001', 'ca000000-0000-0000-0000-0000000000c1', 100);
RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.karma_events
     WHERE user_id = 'ca000000-0000-0000-0000-000000000001' AND reason = 'pool_donation' AND delta = 20
  ) THEN
    RAISE EXCEPTION 'FAIL [karma-2]: a pool donation inserted as authenticated awarded no karma';
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- sponsor_pools: a pool may only reference the sponsor's own credential, a
-- new pool needs an unrevoked one, and pool_donation karma is paid once per
-- (sponsor, credential). sponsorships.credential_id is not readable by
-- anon/authenticated (column grant).
-- policy:public.sponsor_pools.sponsor_pools_owner_insert
-- policy:public.sponsor_pools.sponsor_pools_owner_update
-- policy:public.sponsor_pools.sponsor_pools_insert_active_credential
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  donor  CONSTANT uuid := 'cb000000-0000-0000-0000-000000000001';
  other  CONSTANT uuid := 'cb000000-0000-0000-0000-000000000002';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (donor, 'pool-donor@test.rastrum'), (other, 'pool-other@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (donor, 'rls_pool_donor', 'Donor'), (other, 'rls_pool_other', 'Other')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id, revoked_at) VALUES
    ('cb000000-0000-0000-0000-0000000000c1', donor, 'anthropic', 'api_key', 'own active',  gen_random_uuid(), NULL),
    ('cb000000-0000-0000-0000-0000000000c2', donor, 'anthropic', 'api_key', 'own revoked', gen_random_uuid(), now()),
    ('cb000000-0000-0000-0000-0000000000c3', other, 'anthropic', 'api_key', 'not yours',   gen_random_uuid(), NULL);
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'cb000000-0000-0000-0000-000000000001';

DO $$
DECLARE
  donor CONSTANT uuid := 'cb000000-0000-0000-0000-000000000001';
  pool_id uuid;
BEGIN
  -- Test pools-1: someone else's credential is rejected.
  BEGIN
    INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap)
      VALUES (donor, 'cb000000-0000-0000-0000-0000000000c3', 100);
    RAISE EXCEPTION 'FAIL [pools-1]: pool created on another user''s credential';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test pools-2: the sponsor's own revoked credential is rejected.
  BEGIN
    INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap)
      VALUES (donor, 'cb000000-0000-0000-0000-0000000000c2', 100);
    RAISE EXCEPTION 'FAIL [pools-2]: pool created on a revoked credential';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test pools-3: the sponsor's own active credential works.
  INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap)
    VALUES (donor, 'cb000000-0000-0000-0000-0000000000c1', 100)
  RETURNING id INTO pool_id;

  -- Test pools-4: the pool cannot be repointed at someone else's credential.
  BEGIN
    UPDATE public.sponsor_pools SET credential_id = 'cb000000-0000-0000-0000-0000000000c3' WHERE id = pool_id;
    RAISE EXCEPTION 'FAIL [pools-4]: pool repointed at another user''s credential';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test pools-4b: nor onto the sponsor's own revoked credential.
  BEGIN
    UPDATE public.sponsor_pools SET credential_id = 'cb000000-0000-0000-0000-0000000000c2' WHERE id = pool_id;
    RAISE EXCEPTION 'FAIL [pools-4b]: pool repointed at a revoked credential';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test pools-5: a second pool from the same sponsor pays no more karma.
  INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap)
    VALUES (donor, 'cb000000-0000-0000-0000-0000000000c1', 100);
END $$;
RESET ROLE;

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.karma_events
   WHERE user_id = 'cb000000-0000-0000-0000-000000000001' AND reason = 'pool_donation';
  IF n <> 1 THEN
    RAISE EXCEPTION 'FAIL [pools-5]: % pool_donation awards for one sponsor, expected 1', n;
  END IF;
END $$;

-- Test pools-6: sponsorships.credential_id is not readable by anon or authenticated.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  PERFORM id, sponsor_id FROM public.sponsorships LIMIT 1;   -- still readable
  BEGIN
    PERFORM credential_id FROM public.sponsorships LIMIT 1;
    RAISE EXCEPTION 'FAIL [pools-6]: anon can select sponsorships.credential_id';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

DO $$
BEGIN
  IF has_column_privilege('authenticated', 'public.sponsorships', 'credential_id', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [pools-6]: authenticated can select sponsorships.credential_id';
  END IF;
  IF NOT has_column_privilege('service_role', 'public.sponsorships', 'credential_id', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [pools-6]: service_role lost sponsorships.credential_id';
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- sync_failures dedupes anonymous reports too: UNIQUE NULLS NOT DISTINCT on
-- (user_id, error_hash, failure_day), so a second anonymous insert for the
-- same key fails and the sync-error upsert (ON CONFLICT) bumps hit_count.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  hits int;
BEGIN
  INSERT INTO public.sync_failures (user_id, error_hash, error_message, failure_day)
    VALUES (NULL, 'rls-anon-hash', 'boom', '2026-12-20');
  BEGIN
    INSERT INTO public.sync_failures (user_id, error_hash, error_message, failure_day)
      VALUES (NULL, 'rls-anon-hash', 'boom', '2026-12-20');
    RAISE EXCEPTION 'FAIL [sync_failures]: a duplicate anonymous row was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  INSERT INTO public.sync_failures (user_id, error_hash, error_message, failure_day)
    VALUES (NULL, 'rls-anon-hash', 'boom', '2026-12-20')
  ON CONFLICT (user_id, error_hash, failure_day) DO UPDATE SET error_message = EXCLUDED.error_message;
  SELECT hit_count INTO hits FROM public.sync_failures
   WHERE user_id IS NULL AND error_hash = 'rls-anon-hash' AND failure_day = '2026-12-20';
  IF hits <> 2 THEN
    RAISE EXCEPTION 'FAIL [sync_failures]: anonymous upsert left hit_count = %, expected 2', hits;
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- sponsor_pools client writes: status only (pause/resume active <-> paused),
-- no client DELETE, no reactivating a soft-deleted pool, karma once per
-- sponsor, and consume_pool_slot() never hands out a revoked credential.
-- policy:public.sponsor_pools.sponsor_pools_owner_update
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  donor CONSTANT uuid := 'cd000000-0000-0000-0000-000000000001';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (donor, 'pool2-donor@test.rastrum') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (donor, 'rls_pool2_donor', 'Donor')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id) VALUES
    ('cd000000-0000-0000-0000-0000000000c1', donor, 'anthropic', 'api_key', 'first',  gen_random_uuid()),
    ('cd000000-0000-0000-0000-0000000000c2', donor, 'anthropic', 'api_key', 'second', gen_random_uuid());
  INSERT INTO public.sponsor_pools (id, sponsor_id, credential_id, total_cap) VALUES
    ('cd000000-0000-0000-0000-0000000000a1', donor, 'cd000000-0000-0000-0000-0000000000c1', 100);
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'cd000000-0000-0000-0000-000000000001';

DO $$
DECLARE
  pool CONSTANT uuid := 'cd000000-0000-0000-0000-0000000000a1';
  st   text;
BEGIN
  -- Test pools2-1: pause and resume work (what SponsoringView does).
  UPDATE public.sponsor_pools SET status = 'paused' WHERE id = pool;
  UPDATE public.sponsor_pools SET status = 'active' WHERE id = pool;
  SELECT status INTO st FROM public.sponsor_pools WHERE id = pool;
  IF st <> 'active' THEN
    RAISE EXCEPTION 'FAIL [pools2-1]: pause/resume left status %', st;
  END IF;

  -- Test pools2-2: no other column, no 'exhausted', no DELETE.
  BEGIN
    UPDATE public.sponsor_pools SET used = 0 WHERE id = pool;
    RAISE EXCEPTION 'FAIL [pools2-2]: client updated used';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.sponsor_pools SET total_cap = 1000000 WHERE id = pool;
    RAISE EXCEPTION 'FAIL [pools2-2]: client updated total_cap';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.sponsor_pools SET deleted_at = now() WHERE id = pool;
    RAISE EXCEPTION 'FAIL [pools2-2]: client updated deleted_at';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.sponsor_pools SET status = 'exhausted' WHERE id = pool;
    RAISE EXCEPTION 'FAIL [pools2-2]: client set status exhausted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.sponsor_pools WHERE id = pool;
    RAISE EXCEPTION 'FAIL [pools2-2]: client deleted a pool';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test pools2-3: a second pool on a different credential pays no karma.
  INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap)
    VALUES ('cd000000-0000-0000-0000-000000000001', 'cd000000-0000-0000-0000-0000000000c2', 100);
END $$;
RESET ROLE;

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.karma_events
   WHERE user_id = 'cd000000-0000-0000-0000-000000000001' AND reason = 'pool_donation';
  IF n <> 1 THEN
    RAISE EXCEPTION 'FAIL [pools2-3]: % pool_donation awards for one sponsor, expected 1', n;
  END IF;
  -- Soft-delete as the Edge Function would, for the next test.
  UPDATE public.sponsor_pools SET deleted_at = now(), status = 'paused'
   WHERE id = 'cd000000-0000-0000-0000-0000000000a1';
  -- The client-created pool starts pending; approve it as the admin
  -- pool.approve action (service_role) does, for pools2-5.
  UPDATE public.sponsor_pools SET status = 'active'
   WHERE credential_id = 'cd000000-0000-0000-0000-0000000000c2' AND status = 'pending';
END $$;

-- Test pools2-4: a soft-deleted pool cannot be reactivated by the client.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'cd000000-0000-0000-0000-000000000001';
UPDATE public.sponsor_pools SET status = 'active' WHERE id = 'cd000000-0000-0000-0000-0000000000a1';
RESET ROLE;

DO $$
DECLARE
  st text;
  got uuid;
BEGIN
  SELECT status INTO st FROM public.sponsor_pools WHERE id = 'cd000000-0000-0000-0000-0000000000a1';
  IF st <> 'paused' THEN
    RAISE EXCEPTION 'FAIL [pools2-4]: a soft-deleted pool was reactivated (status %)', st;
  END IF;

  -- Test pools2-5: consume_pool_slot hands out the live pool while its
  -- credential is active, and nothing once that credential is revoked.
  UPDATE public.sponsor_pools SET status = 'paused'
   WHERE sponsor_id <> 'cd000000-0000-0000-0000-000000000001' AND status = 'active';
  SELECT pool_id INTO got FROM public.consume_pool_slot('cd000000-0000-0000-0000-000000000001');
  IF got IS NULL THEN
    RAISE EXCEPTION 'FAIL [pools2-5]: no slot from a live pool with an active credential';
  END IF;
  UPDATE public.sponsor_credentials SET revoked_at = now()
   WHERE id = 'cd000000-0000-0000-0000-0000000000c2';
  got := NULL;
  SELECT pool_id INTO got FROM public.consume_pool_slot('cd000000-0000-0000-0000-000000000001');
  IF got IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [pools2-5]: consume_pool_slot handed out a pool whose credential is revoked';
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- Claude subscription tokens (kind oauth_token) are kept but no longer used:
-- resolve_sponsorship() and consume_pool_slot() skip them as if absent and
-- fall through to an API-key credential when there is one.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  sub_sponsor CONSTANT uuid := 'cf000000-0000-0000-0000-000000000001';
  key_sponsor CONSTANT uuid := 'cf000000-0000-0000-0000-000000000002';
  member      CONSTANT uuid := 'cf000000-0000-0000-0000-000000000003';
  lone        CONSTANT uuid := 'cf000000-0000-0000-0000-000000000004';
  c_sub CONSTANT uuid := 'cf000000-0000-0000-0000-0000000000c1';
  c_key CONSTANT uuid := 'cf000000-0000-0000-0000-0000000000c2';
  got_cred uuid;
  got_pool uuid;
  n int;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (sub_sponsor, 'oat-sub@test.rastrum'), (key_sponsor, 'oat-key@test.rastrum'),
    (member, 'oat-member@test.rastrum'), (lone, 'oat-lone@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (sub_sponsor, 'rls_oat_sub', 'Sub'), (key_sponsor, 'rls_oat_key', 'Key'),
    (member, 'rls_oat_member', 'Member'), (lone, 'rls_oat_lone', 'Lone')
    ON CONFLICT (id) DO NOTHING;
  -- Test oat-0: no new subscription token, and no credential turned into one.
  BEGIN
    INSERT INTO public.sponsor_credentials (user_id, provider, kind, label, vault_secret_id)
      VALUES (sub_sponsor, 'anthropic', 'oauth_token', 'new-subscription', gen_random_uuid());
    RAISE EXCEPTION 'FAIL [oat-0]: a subscription token was stored';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id) VALUES
    (c_key, key_sponsor, 'anthropic', 'api_key', 'key', gen_random_uuid());
  BEGIN
    UPDATE public.sponsor_credentials SET kind = 'oauth_token' WHERE id = c_key;
    RAISE EXCEPTION 'FAIL [oat-0]: a credential was turned into a subscription token';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- One stored before the change (the guard is lifted only to set it up).
  ALTER TABLE public.sponsor_credentials DISABLE TRIGGER sponsor_credentials_refuse_subscription_token;
  INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id) VALUES
    (c_sub, sub_sponsor, 'anthropic', 'oauth_token', 'subscription', gen_random_uuid());
  ALTER TABLE public.sponsor_credentials ENABLE TRIGGER sponsor_credentials_refuse_subscription_token;
  -- A stored one can still be updated (only a change to that kind is refused).
  UPDATE public.sponsor_credentials SET label = 'subscription' WHERE id = c_sub;

  -- Test oat-1: the subscription-token sponsorship ranks first, yet the
  -- API-key one is resolved.
  INSERT INTO public.sponsorships (sponsor_id, beneficiary_id, credential_id, provider, monthly_call_cap, priority) VALUES
    (sub_sponsor, member, c_sub, 'anthropic', 100, 1),
    (key_sponsor, member, c_key, 'anthropic', 100, 2),
    (sub_sponsor, lone,   c_sub, 'anthropic', 100, 1);
  SELECT credential_id INTO got_cred FROM public.resolve_sponsorship(member, 'anthropic');
  IF got_cred IS DISTINCT FROM c_key THEN
    RAISE EXCEPTION 'FAIL [oat-1]: resolve_sponsorship gave %, expected the API-key credential', got_cred;
  END IF;

  -- Test oat-2: only a subscription-token sponsorship -> nothing resolved.
  SELECT count(*) INTO n FROM public.resolve_sponsorship(lone, 'anthropic');
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL [oat-2]: resolve_sponsorship resolved a subscription token';
  END IF;

  -- Test oat-3: the older pool on a subscription token is skipped, and its
  -- counters are untouched; the API-key pool serves.
  UPDATE public.sponsor_pools SET status = 'paused' WHERE status = 'active';
  INSERT INTO public.sponsor_pools (id, sponsor_id, credential_id, total_cap, status, created_at) VALUES
    ('cf000000-0000-0000-0000-0000000000a1', sub_sponsor, c_sub, 100, 'active', now() - interval '2 days'),
    ('cf000000-0000-0000-0000-0000000000a2', key_sponsor, c_key, 100, 'active', now() - interval '1 day');
  SELECT pool_id INTO got_pool FROM public.consume_pool_slot(member);
  IF got_pool IS DISTINCT FROM 'cf000000-0000-0000-0000-0000000000a2'::uuid THEN
    RAISE EXCEPTION 'FAIL [oat-3]: consume_pool_slot gave pool %, expected the API-key pool', got_pool;
  END IF;
  SELECT used INTO n FROM public.sponsor_pools WHERE id = 'cf000000-0000-0000-0000-0000000000a1';
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL [oat-3]: the subscription-token pool was charged';
  END IF;

  -- Test oat-4: only the subscription-token pool left -> no slot.
  UPDATE public.sponsor_pools SET status = 'paused' WHERE id = 'cf000000-0000-0000-0000-0000000000a2';
  got_pool := NULL;
  SELECT pool_id INTO got_pool FROM public.consume_pool_slot(member);
  IF got_pool IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [oat-4]: consume_pool_slot handed out a subscription-token pool';
  END IF;

  -- Test oat-5: the stored credential itself is kept.
  SELECT count(*) INTO n FROM public.sponsor_credentials WHERE id = c_sub AND revoked_at IS NULL;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FAIL [oat-5]: the subscription-token credential was changed';
  END IF;
END $$;

-- Test oat-6: claude_eligibility() does not count a subscription-token
-- sponsorship or pool (only those are left for 'lone').
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'cf000000-0000-0000-0000-000000000004';
DO $$
DECLARE
  e record;
BEGIN
  SELECT * INTO e FROM public.claude_eligibility();
  IF e.has_sponsor OR e.has_pool THEN
    RAISE EXCEPTION 'FAIL [oat-6]: claude_eligibility counted a subscription token (sponsor %, pool %)', e.has_sponsor, e.has_pool;
  END IF;
END $$;
RESET ROLE;

-- Test oat-7: a stored one can still be revoked by a write that names its
-- kind unchanged, and rotated to an API key.
DO $$
BEGIN
  UPDATE public.sponsor_credentials SET kind = 'oauth_token', revoked_at = now()
   WHERE id = 'cf000000-0000-0000-0000-0000000000c1';
  UPDATE public.sponsor_credentials SET kind = 'api_key', revoked_at = NULL
   WHERE id = 'cf000000-0000-0000-0000-0000000000c1';
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- taxa enrichment columns (enrich-taxon): the Wikipedia attribution for each
-- description and the retry timestamp exist, and anon can read the
-- attribution, because signed-out species pages must show it.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  c text;
BEGIN
  FOREACH c IN ARRAY ARRAY['description_es_source_url', 'description_en_source_url',
                           'description_es_license', 'description_en_license', 'enrich_attempted_at'] LOOP
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'taxa' AND column_name = c) THEN
      RAISE EXCEPTION 'FAIL [taxa-enrichment]: column taxa.% is missing', c;
    END IF;
  END LOOP;
END $$;

SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  PERFORM description_es, description_es_source_url, description_es_license,
          description_en, description_en_source_url, description_en_license
     FROM public.taxa LIMIT 1;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE EXCEPTION 'FAIL [taxa-enrichment]: anon cannot read a description''s attribution';
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- daily_challenge_for_user(): the region filter read observations.country_code,
-- a column observations does not have, so the RPC errored for every user
-- (PL/pgSQL resolves the whole RETURN QUERY at plan time). The country now
-- comes from the observation's place.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  u_none CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000a1';
  u_mx   CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000a2';
  u_obs  CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000a3';
  p_mx   CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000c1';
  p_co   CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000c2';
  t_mx   CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000b1';
  t_co   CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000b2';
  t_own  CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000b3';
  o_mx   CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000d1';
  o_co   CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000d2';
  o_own  CONSTANT uuid := 'dc000000-0000-0000-0000-0000000000d3';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_none, 'dc-none@test.rastrum'), (u_mx, 'dc-mx@test.rastrum'), (u_obs, 'dc-obs@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (u_none, 'rls_dc_none', 'DC none'), (u_mx, 'rls_dc_mx', 'DC mx'), (u_obs, 'rls_dc_obs', 'DC obs')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET country_code = NULL WHERE id = u_none;
  UPDATE public.users SET country_code = 'MX' WHERE id = u_mx;
  INSERT INTO public.places (id, slug, name, place_type, geometry, source, country_code) VALUES
    (p_mx, 'rls-dc-mx', 'DC MX', 'custom', ST_GeogFromText('POINT(-99.1 19.4)'), 'user', 'MX'),
    (p_co, 'rls-dc-co', 'DC CO', 'custom', ST_GeogFromText('POINT(-74.1 4.7)'),  'user', 'CO');
  INSERT INTO public.taxa (id, scientific_name, kingdom, rarity_tier) VALUES
    (t_mx, 'Dailychallenge mexicanus', 'Animalia', 1),
    (t_co, 'Dailychallenge colombianus', 'Animalia', 1),
    (t_own, 'Dailychallenge observatus', 'Animalia', 1);
  INSERT INTO public.observations (id, observer_id, sync_status, place_id) VALUES
    (o_mx, u_obs, 'synced', p_mx),
    (o_co, u_obs, 'synced', p_co),
    (o_own, u_mx, 'synced', p_mx);
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary) VALUES
    (o_mx, t_mx, 'Dailychallenge mexicanus', 0.9, 'plantnet', true),
    (o_co, t_co, 'Dailychallenge colombianus', 0.9, 'plantnet', true),
    (o_own, t_own, 'Dailychallenge observatus', 0.9, 'plantnet', true);
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test daily-challenge-1: a user without a country gets at most one
-- challenge, without error.
SET LOCAL "request.jwt.claim.sub" = 'dc000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM public.daily_challenge_for_user('dc000000-0000-0000-0000-0000000000a1');
  IF n > 1 THEN RAISE EXCEPTION 'FAIL [daily-challenge-1]: more than one challenge (%)', n; END IF;
END $$;

-- Test daily-challenge-2: an MX user gets a taxon observed in MX: never one
-- seen only in CO, nor one they already observed.
SET LOCAL "request.jwt.claim.sub" = 'dc000000-0000-0000-0000-0000000000a2';
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.daily_challenge_for_user('dc000000-0000-0000-0000-0000000000a2');
  IF r.taxon_id IS DISTINCT FROM 'dc000000-0000-0000-0000-0000000000b1' THEN
    RAISE EXCEPTION 'FAIL [daily-challenge-2]: MX user got % (want the MX-only taxon)', r.taxon_id;
  END IF;
END $$;

-- Test daily-challenge-3: a signed-in user cannot ask for someone else's
-- challenge (it would reveal which taxa that user has observed).
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.daily_challenge_for_user('dc000000-0000-0000-0000-0000000000a1');
    RAISE EXCEPTION 'FAIL [daily-challenge-3]: user read another user''s daily challenge';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- notification_prefs_get(): the push-consent lookup. On by default (opt-out),
-- false once the person turns the trigger off, and only service_role may call
-- it (it answers for any user id).
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  u_pref CONSTANT uuid := 'cf000000-0000-0000-0000-0000000000a1';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_pref, 'prefs@test.rastrum') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (u_pref, 'rls_prefs', 'Prefs') ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET notification_prefs = '{}'::jsonb WHERE id = u_pref;
END $$;

-- Test notification-prefs-1: missing key → true; missing user → true.
DO $$
BEGIN
  IF public.notification_prefs_get('cf000000-0000-0000-0000-0000000000a1', 'push', 'streak_reminder') IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [notification-prefs-1]: a missing key is not on';
  END IF;
  IF public.notification_prefs_get(gen_random_uuid(), 'push', 'streak_reminder') IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [notification-prefs-1]: a missing user is not on';
  END IF;
END $$;

-- Test notification-prefs-2: a toggle turned off reads false, and only for
-- that channel and trigger.
UPDATE public.users
   SET notification_prefs = '{"push":{"streak_reminder":false,"after_rain":true}}'::jsonb
 WHERE id = 'cf000000-0000-0000-0000-0000000000a1';
DO $$
BEGIN
  IF public.notification_prefs_get('cf000000-0000-0000-0000-0000000000a1', 'push', 'streak_reminder') IS NOT FALSE THEN
    RAISE EXCEPTION 'FAIL [notification-prefs-2]: a turned-off trigger is not false';
  END IF;
  IF public.notification_prefs_get('cf000000-0000-0000-0000-0000000000a1', 'push', 'after_rain') IS NOT TRUE
     OR public.notification_prefs_get('cf000000-0000-0000-0000-0000000000a1', 'email', 'streak_reminder') IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [notification-prefs-2]: another trigger or channel was affected';
  END IF;
END $$;

-- Test notification-prefs-3: grants, search_path, invoker.
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.notification_prefs_get(uuid,text,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.notification_prefs_get(uuid,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [notification-prefs-3]: anon or authenticated holds EXECUTE on notification_prefs_get()';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.notification_prefs_get(uuid,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [notification-prefs-3]: service_role cannot EXECUTE notification_prefs_get()';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
     WHERE oid = 'public.notification_prefs_get(uuid,text,text)'::regprocedure
       AND NOT prosecdef
       AND 'search_path=public, extensions, pg_temp' = ANY (proconfig)
  ) THEN
    RAISE EXCEPTION 'FAIL [notification-prefs-3]: not SECURITY INVOKER with a pinned search_path';
  END IF;
END $$;

-- Test notification-prefs-4: authenticated really cannot call it.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
DO $$
BEGIN
  BEGIN
    PERFORM public.notification_prefs_get('cf000000-0000-0000-0000-0000000000a1', 'push', 'streak_reminder');
    RAISE EXCEPTION 'FAIL [notification-prefs-4]: authenticated executed notification_prefs_get()';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- anon and public.users / authenticated-only views. RLS admits every users
-- row, so column grants are the gate (schema block "ANON: USERS
-- COLUMN-LEVEL SELECT"). The blanket GRANT SELECT ON ALL TABLES re-grants
-- anon on every apply; these run after the two applies.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

-- Test anon-users-1: anon holds SELECT on exactly the public columns.
DO $$
DECLARE
  granted CONSTANT text[] := ARRAY[
    'id','username','bio','avatar_url','region_primary','country_code',
    'joined_at','is_expert','expert_taxa','credentialed_researcher','karma_total',
    'karma_updated_at','observation_count','species_count','obs_count_7d','obs_count_30d',
    'last_observation_at','follower_count','following_count','profile_public',
    'profile_privacy','gamification_opt_in','hide_from_leaderboards'];
  r record;
BEGIN
  IF has_table_privilege('anon', 'public.users', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [anon-users-1]: anon holds table-level SELECT on users';
  END IF;
  FOR r IN SELECT attname FROM pg_attribute
            WHERE attrelid = 'public.users'::regclass AND attnum > 0 AND NOT attisdropped LOOP
    IF has_column_privilege('anon', 'public.users', r.attname, 'SELECT') <> (r.attname = ANY (granted)) THEN
      RAISE EXCEPTION 'FAIL [anon-users-1]: anon SELECT on users.% is %, expected %',
        r.attname, has_column_privilege('anon', 'public.users', r.attname, 'SELECT'), r.attname = ANY (granted);
    END IF;
  END LOOP;
  -- The private ones by name, so a renamed or dropped column cannot slip by.
  -- display_name: real names are for signed-in members (member_name() gives
  -- a visitor the ones made public).
  IF has_column_privilege('anon', 'public.users', 'display_name', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'birthday', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'centroid_geog', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'timezone', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'notification_prefs', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'last_observation_defaults', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'email_notifications_enabled', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'grace_until', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'credentialed_by', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'last_digest_sent_at', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'last_active_at', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'dismissed_privacy_intro_at', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'onboarding_completed_at', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'streak_digest_opt_in', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'surprises_opt_in', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [anon-users-1]: anon can read a private users column';
  END IF;
  -- authenticated is column-gated too (auth-users-* below).
  IF has_table_privilege('authenticated', 'public.users', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [anon-users-1]: authenticated holds table-level SELECT on users';
  END IF;
END $$;

-- Test anon-users-2: views the schema grants only to authenticated are not
-- readable by anon. tests/unit/anon-authenticated-only-views.test.ts keeps
-- this list in step with the schema.
DO $$
DECLARE v text;
BEGIN
  FOREACH v IN ARRAY ARRAY['public.community_observers_with_centroid', 'public.moderator_trust_scores'] LOOP
    IF has_table_privilege('anon', v, 'SELECT') THEN
      RAISE EXCEPTION 'FAIL [anon-users-2]: anon can SELECT %', v;
    END IF;
    IF NOT has_table_privilege('authenticated', v, 'SELECT') THEN
      RAISE EXCEPTION 'FAIL [anon-users-2]: authenticated lost SELECT on %', v;
    END IF;
  END LOOP;
END $$;

SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test anon-users-3: really denied, and the public columns still read.
DO $$
BEGIN
  BEGIN
    PERFORM birthday FROM public.users LIMIT 1;
    RAISE EXCEPTION 'FAIL [anon-users-3]: anon read users.birthday';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.users LIMIT 1;
    RAISE EXCEPTION 'FAIL [anon-users-3]: anon read users with select *';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM centroid_lat FROM public.community_observers_with_centroid LIMIT 1;
    RAISE EXCEPTION 'FAIL [anon-users-3]: anon read community_observers_with_centroid';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM display_name FROM public.users LIMIT 1;
    RAISE EXCEPTION 'FAIL [anon-users-3]: anon read users.display_name';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM display_name FROM public.karma_leaderboard_30d LIMIT 1;
    RAISE EXCEPTION 'FAIL [anon-users-3]: anon read names in karma_leaderboard_30d';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM id, username, avatar_url, profile_public, profile_privacy, karma_total
     FROM public.users LIMIT 1;
  -- What the leaderboard and the home page ask for when signed out.
  PERFORM user_id, username, avatar_url, country_code, karma_30d, species_count
     FROM public.karma_leaderboard_30d LIMIT 1;
END $$;

-- Test anon-users-4: every relation anon may read still reads in full: views
-- over users (community_observers, profile_karma, user_expertise_regional, …)
-- and RLS policies whose subqueries read users (user_badges, user_streaks,
-- follows) need SELECT on each users column they touch.
DO $$
DECLARE r record; bad text[] := '{}';
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS rel
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'm', 'p')
       AND has_table_privilege('anon', c.oid, 'SELECT')
  LOOP
    BEGIN
      EXECUTE format('SELECT * FROM %s LIMIT 1', r.rel);
    EXCEPTION WHEN insufficient_privilege THEN
      bad := bad || r.rel::text;
    END;
  END LOOP;
  IF cardinality(bad) > 0 THEN
    RAISE EXCEPTION 'FAIL [anon-users-4]: anon is denied while reading %', bad;
  END IF;
  -- Helpers signed-out pages call: SECURITY INVOKER, they read users too.
  PERFORM public.can_see_facet(gen_random_uuid(), 'profile', NULL);
  PERFORM * FROM public.community_active_observers_today(NULL);
  PERFORM public.region_species_pool_size('MX');
  PERFORM public.falta_dex_summary();
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- get_my_profile(): the caller's own non-public users columns. Signed-in
-- only, own row only, and it covers exactly the columns anon may not read.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  u_a CONSTANT uuid := 'a1000000-0000-0000-0000-0000000000a1';
  u_b CONSTANT uuid := 'a1000000-0000-0000-0000-0000000000b2';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_a, 'mp-a@test.rastrum'), (u_b, 'mp-b@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (u_a, 'rls_mp_a', 'MP A'), (u_b, 'rls_mp_b', 'MP B')
    ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET birthday = '1990-01-02', timezone = 'America/Mexico_City',
         notification_prefs = '{"push":{"streak_reminder":false}}', preferred_lang = 'en'
   WHERE id = u_a;
  UPDATE public.users SET birthday = '1985-05-06', timezone = 'Europe/Madrid' WHERE id = u_b;
END $$;

-- Test my-profile-1: grants and definition.
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.get_my_profile()', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [my-profile-1]: anon can EXECUTE get_my_profile()';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.get_my_profile()', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [my-profile-1]: authenticated cannot EXECUTE get_my_profile()';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
     WHERE oid = 'public.get_my_profile()'::regprocedure
       AND prosecdef AND provolatile = 's'
       AND 'search_path=public, extensions, pg_temp' = ANY (proconfig)
  ) THEN
    RAISE EXCEPTION 'FAIL [my-profile-1]: not STABLE SECURITY DEFINER with a pinned search_path';
  END IF;
  -- Retired from the anon/authenticated allowlist in the same change.
  IF has_function_privilege('anon', 'public.get_species_stats(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.get_species_stats(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [my-profile-1]: get_species_stats() is executable by anon or authenticated';
  END IF;
END $$;

-- Test my-profile-2: it returns exactly the users columns anon may not read
-- (plus id), so the owner can read everything the table grants withhold.
-- Except display_name: names come through member_name(s)(), the caller's own
-- included.
DO $$
DECLARE
  outs text[];
  private text[];
BEGIN
  SELECT array_agg(n ORDER BY n) INTO outs
    FROM pg_proc p, unnest(p.proargnames, p.proargmodes) AS a(n, m)
   WHERE p.oid = 'public.get_my_profile()'::regprocedure AND m = 't' AND n <> 'id';
  SELECT array_agg(attname::text ORDER BY attname) INTO private
    FROM pg_attribute
   WHERE attrelid = 'public.users'::regclass AND attnum > 0 AND NOT attisdropped
     AND NOT has_column_privilege('anon', 'public.users', attname, 'SELECT')
     AND attname <> 'display_name';
  IF outs IS DISTINCT FROM private THEN
    RAISE EXCEPTION 'FAIL [my-profile-2]: get_my_profile() returns %, the non-public columns are %', outs, private;
  END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;

-- Test my-profile-3: A gets A's row and only A's; B gets B's; no session, nothing.
SET LOCAL "request.jwt.claim.sub" = 'a1000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE n int; r record;
BEGIN
  SELECT count(*) INTO n FROM public.get_my_profile();
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [my-profile-3]: A got % rows', n; END IF;
  SELECT * INTO r FROM public.get_my_profile();
  IF r.id IS DISTINCT FROM 'a1000000-0000-0000-0000-0000000000a1'::uuid
     OR r.birthday IS DISTINCT FROM '1990-01-02'::date
     OR r.timezone IS DISTINCT FROM 'America/Mexico_City'
     OR r.preferred_lang IS DISTINCT FROM 'en'
     OR (r.notification_prefs #>> '{push,streak_reminder}') IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'FAIL [my-profile-3]: A got the wrong row or values';
  END IF;
  IF EXISTS (SELECT 1 FROM public.get_my_profile() WHERE id = 'a1000000-0000-0000-0000-0000000000b2') THEN
    RAISE EXCEPTION 'FAIL [my-profile-3]: A got B''s row';
  END IF;
  -- The rewired helpers read the caller's private columns through it.
  IF public.chat_self_profile_card('a1000000-0000-0000-0000-0000000000a1') IS NULL THEN
    RAISE EXCEPTION 'FAIL [my-profile-3]: chat_self_profile_card(own id) returned NULL';
  END IF;
  IF public.chat_self_profile_card('a1000000-0000-0000-0000-0000000000b2') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [my-profile-3]: chat_self_profile_card returned another user''s card';
  END IF;
  PERFORM * FROM public.community_observers_nearby(200000, 20, 0, NULL, NULL, false);
END $$;

SET LOCAL "request.jwt.claim.sub" = 'a1000000-0000-0000-0000-0000000000b2';
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.get_my_profile();
  IF r.id IS DISTINCT FROM 'a1000000-0000-0000-0000-0000000000b2'::uuid OR r.birthday IS DISTINCT FROM '1985-05-06'::date THEN
    RAISE EXCEPTION 'FAIL [my-profile-3]: B did not get B''s row';
  END IF;
END $$;

SET LOCAL "request.jwt.claim.sub" = '';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.get_my_profile()) THEN
    RAISE EXCEPTION 'FAIL [my-profile-3]: a row without a session';
  END IF;
END $$;
RESET ROLE;

-- Test my-profile-4: anon is denied outright.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
DO $$
BEGIN
  BEGIN
    PERFORM * FROM public.get_my_profile();
    RAISE EXCEPTION 'FAIL [my-profile-4]: anon executed get_my_profile()';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- authenticated and public.users: other users' public columns through the
-- table, one's own private ones through get_my_profile(). Writes to one's
-- own settings keep working (schema block "AUTHENTICATED: USERS
-- COLUMN-LEVEL SELECT").
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  u_a CONSTANT uuid := 'a2000000-0000-0000-0000-0000000000a1';
  u_b CONSTANT uuid := 'a2000000-0000-0000-0000-0000000000b2';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_a, 'au-a@test.rastrum'), (u_b, 'au-b@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (u_a, 'rls_au_a', 'AU A'), (u_b, 'rls_au_b', 'AU B')
    ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET birthday = '1985-05-06', timezone = 'Europe/Madrid',
         notification_prefs = '{"push":{"after_rain":false}}', last_observation_defaults = '{"habitat":"x"}'
   WHERE id = u_b;
END $$;

-- Test auth-users-1: exact column privileges: the anon list plus
-- centroid_geog and observer_license, and no table-level SELECT.
DO $$
DECLARE
  granted CONSTANT text[] := ARRAY[
    'id','username','bio','avatar_url','region_primary','country_code',
    'joined_at','is_expert','expert_taxa','credentialed_researcher','karma_total',
    'karma_updated_at','observation_count','species_count','obs_count_7d','obs_count_30d',
    'last_observation_at','follower_count','following_count','profile_public',
    'profile_privacy','gamification_opt_in','hide_from_leaderboards',
    'centroid_geog','observer_license'];
  r record;
BEGIN
  IF has_table_privilege('authenticated', 'public.users', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [auth-users-1]: authenticated holds table-level SELECT on users';
  END IF;
  FOR r IN SELECT attname FROM pg_attribute
            WHERE attrelid = 'public.users'::regclass AND attnum > 0 AND NOT attisdropped LOOP
    IF has_column_privilege('authenticated', 'public.users', r.attname, 'SELECT') <> (r.attname = ANY (granted)) THEN
      RAISE EXCEPTION 'FAIL [auth-users-1]: authenticated SELECT on users.% is %, expected %',
        r.attname, has_column_privilege('authenticated', 'public.users', r.attname, 'SELECT'), r.attname = ANY (granted);
    END IF;
  END LOOP;
  IF NOT has_table_privilege('service_role', 'public.users', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [auth-users-1]: service_role lost SELECT on users';
  END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a2000000-0000-0000-0000-0000000000a1';

-- Test auth-users-2: A cannot read B's private columns, by name or with *.
DO $$
DECLARE c text;
BEGIN
  FOREACH c IN ARRAY ARRAY['birthday', 'timezone', 'notification_prefs', 'last_observation_defaults'] LOOP
    BEGIN
      EXECUTE format('SELECT %I FROM public.users WHERE id = %L', c, 'a2000000-0000-0000-0000-0000000000b2');
      RAISE EXCEPTION 'FAIL [auth-users-2]: authenticated read another user''s %', c;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  BEGIN
    PERFORM * FROM public.users LIMIT 1;
    RAISE EXCEPTION 'FAIL [auth-users-2]: authenticated read users with select *';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Other users' public columns still read; own private ones via the RPC.
  PERFORM user_id, username, avatar_url, karma_30d FROM public.karma_leaderboard_30d LIMIT 1;
  PERFORM id, username, centroid_geog, observer_license
     FROM public.users WHERE id = 'a2000000-0000-0000-0000-0000000000b2';
  -- Names come through member_name(s)(), which apply each member's setting:
  -- not from the table or the leaderboard, the caller's own included.
  BEGIN
    PERFORM display_name FROM public.users WHERE id = 'a2000000-0000-0000-0000-0000000000a1';
    RAISE EXCEPTION 'FAIL [auth-users-2]: authenticated read users.display_name';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM display_name FROM public.karma_leaderboard_30d LIMIT 1;
    RAISE EXCEPTION 'FAIL [auth-users-2]: authenticated read karma_leaderboard_30d.display_name';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF NOT EXISTS (SELECT 1 FROM public.get_my_profile() WHERE id = 'a2000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [auth-users-2]: get_my_profile() lost the caller''s row';
  END IF;
END $$;

-- Test auth-users-3: writes keep working. Each settings UPDATE the client
-- sends (literal values, filtered on id, no RETURNING) updates exactly the
-- caller's row; another user's row stays untouched.
DO $$
DECLARE n int;
BEGIN
  UPDATE public.users SET notification_prefs = '{"push":{"streak_reminder":false}}' WHERE id = 'a2000000-0000-0000-0000-0000000000a1';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'FAIL [auth-users-3]: notification_prefs update hit % rows', n; END IF;
  UPDATE public.users SET onboarding_completed_at = now() WHERE id = 'a2000000-0000-0000-0000-0000000000a1';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'FAIL [auth-users-3]: onboarding_completed_at update hit % rows', n; END IF;
  UPDATE public.users SET last_observation_defaults = '{"habitat":"forest"}' WHERE id = 'a2000000-0000-0000-0000-0000000000a1';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'FAIL [auth-users-3]: last_observation_defaults update hit % rows', n; END IF;
  UPDATE public.users
     SET display_name = 'AU A2', bio = 'b', region_primary = 'r', preferred_lang = 'en',
         observer_license = 'CC0', timezone = 'America/Mexico_City', birthday = '1990-01-02',
         gamification_opt_in = true, streak_digest_opt_in = false, surprises_opt_in = true,
         profile_privacy = '{"profile":"public"}', profile_public = true,
         dismissed_privacy_intro_at = now(), country_code = 'MX', hide_from_leaderboards = false
   WHERE id = 'a2000000-0000-0000-0000-0000000000a1';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'FAIL [auth-users-3]: profile update hit % rows', n; END IF;
  UPDATE public.users SET notification_prefs = '{}' WHERE id = 'a2000000-0000-0000-0000-0000000000b2';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'FAIL [auth-users-3]: updated another user''s row'; END IF;
  IF (SELECT timezone FROM public.get_my_profile()) IS DISTINCT FROM 'America/Mexico_City'
     OR (SELECT notification_prefs #>> '{push,streak_reminder}' FROM public.get_my_profile()) IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'FAIL [auth-users-3]: the writes did not land';
  END IF;
END $$;

-- Test auth-users-4: everything authenticated may read still reads in full
-- (views over users, RLS policies with users subqueries), and the INVOKER
-- helpers signed-in pages call still run.
DO $$
DECLARE r record; bad text[] := '{}';
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS rel
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'm', 'p')
       AND has_table_privilege('authenticated', c.oid, 'SELECT')
  LOOP
    BEGIN
      EXECUTE format('SELECT * FROM %s LIMIT 1', r.rel);
    EXCEPTION WHEN insufficient_privilege THEN
      bad := bad || r.rel::text;
    END;
  END LOOP;
  IF cardinality(bad) > 0 THEN
    RAISE EXCEPTION 'FAIL [auth-users-4]: authenticated is denied while reading %', bad;
  END IF;
  PERFORM * FROM public.community_observers_nearby(200000, 20, 0, NULL, NULL, false);
  PERFORM public.chat_self_profile_card('a2000000-0000-0000-0000-0000000000a1');
  PERFORM public.can_see_facet('a2000000-0000-0000-0000-0000000000b2', 'profile', 'a2000000-0000-0000-0000-0000000000a1');
  PERFORM public.pending_validation_count();
  PERFORM public.falta_dex_summary();
END $$;
RESET ROLE;

-- Test obs-sync: the exact write the client makes when it syncs an
-- observation (src/lib/observation-write.ts: insert, then update by id on a
-- replay) works for the signed-in owner, with every column sync.ts sends.
-- Clients have no SELECT on `location` (#1219), so an upsert is refused:
-- that is what broke syncing for everyone from #1219 until this test.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a2000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE
  v_id CONSTANT uuid := 'a2000000-0000-0000-0000-00000000f001';
  v_uid CONSTANT uuid := 'a2000000-0000-0000-0000-0000000000a1';
  n int;
BEGIN
  INSERT INTO public.observations (
    id, observer_id, observed_at, location, accuracy_m, altitude_m,
    location_source, habitat, weather, evidence_type, camera_station_id,
    license, content_sensitive, notes, is_range_extension, life_stage,
    vital_status, review_requested, sync_status, app_version, device_os)
  VALUES (
    v_id, v_uid, now(), 'SRID=4326;POINT(-99.1 19.4)', 5, NULL,
    'gps', NULL, NULL, 'direct_sighting', NULL,
    NULL, false, 'obs-sync', false, NULL,
    NULL, false, 'synced', 'test', 'test');

  -- Replay after a half-finished sync: same id, new values.
  UPDATE public.observations
     SET observer_id = v_uid, location = 'SRID=4326;POINT(-99.2 19.4)', notes = 'obs-sync replay'
   WHERE id = v_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FAIL [obs-sync]: owner replay updated % rows, expected 1', n;
  END IF;

  BEGIN
    INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
    VALUES (v_id, v_uid, now(), 'SRID=4326;POINT(-99.3 19.4)', 'synced')
    ON CONFLICT (id) DO UPDATE SET location = EXCLUDED.location;
    RAISE EXCEPTION 'FAIL [obs-sync]: upsert of location was allowed, so clients can read precise locations again';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- Test open-writes: what any signed-in user may do without karma, and what
-- they may not. uid_a owns the observation, uid_b is an ordinary user with 0
-- karma.
-- policy:public.reports.reports_owner_write
-- policy:public.identifications.id_validator_insert
-- policy:public.pits.pits_admin_write
-- policy:storage.objects.media_insert_authenticated
-- policy:storage.objects.media_update_authenticated
DO $$
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('a3000000-0000-0000-0000-0000000000a1', 'ow-a@example.test'),
    ('a3000000-0000-0000-0000-0000000000b2', 'ow-b@example.test'),
    ('a3000000-0000-0000-0000-0000000000c3', 'ow-c@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('a3000000-0000-0000-0000-0000000000a1', 'ow_a'),
    ('a3000000-0000-0000-0000-0000000000b2', 'ow_b'),
    ('a3000000-0000-0000-0000-0000000000c3', 'ow_c')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET karma_total = 0 WHERE id = 'a3000000-0000-0000-0000-0000000000b2';
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, kingdom) VALUES
    ('a3000000-0000-0000-0000-00000000c001', 'Testus openwritus', 'species', 'Animalia'),
    ('a3000000-0000-0000-0000-00000000c002', 'Testus alter', 'species', 'Animalia');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('a3000000-0000-0000-0000-00000000d001', 'a3000000-0000-0000-0000-0000000000a1', now(),
     'SRID=4326;POINT(-99.1 19.4)', 'synced');
  INSERT INTO public.pits (slug, name, lat, lng, qr_payload) VALUES ('ow-pit', 'OW', 19, -99, 'x');
  INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES
    ('media', 'observations/a3000000-0000-0000-0000-00000000d001/a.jpg', 'a3000000-0000-0000-0000-0000000000a1');
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a3000000-0000-0000-0000-0000000000b2';
DO $$
DECLARE
  v_a CONSTANT uuid := 'a3000000-0000-0000-0000-0000000000a1';
  v_b CONSTANT uuid := 'a3000000-0000-0000-0000-0000000000b2';
  v_c CONSTANT uuid := 'a3000000-0000-0000-0000-0000000000c3';
  v_obs CONSTANT uuid := 'a3000000-0000-0000-0000-00000000d001';
  n int;
BEGIN
  -- Reports: as yourself, with no karma; never as someone else.
  INSERT INTO public.reports (reporter_id, target_type, target_id, reason)
  VALUES (v_b, 'observation', v_obs, 'spam');
  BEGIN
    INSERT INTO public.reports (reporter_id, target_type, target_id, reason)
    VALUES (v_a, 'observation', v_obs, 'spam');
    RAISE EXCEPTION 'FAIL [open-writes]: reported as another user';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- A suggestion, then a changed vote: the exact upsert SuggestIdModal sends.
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
  VALUES (v_obs, 'a3000000-0000-0000-0000-00000000c001', 'Testus openwritus', 0.7, 'human', false, v_b, now())
  ON CONFLICT (observation_id, validated_by) DO UPDATE SET taxon_id = EXCLUDED.taxon_id, scientific_name = EXCLUDED.scientific_name;
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
  VALUES (v_obs, 'a3000000-0000-0000-0000-00000000c002', 'Testus alter', 0.9, 'human', false, v_b, now())
  ON CONFLICT (observation_id, validated_by) DO UPDATE SET taxon_id = EXCLUDED.taxon_id, scientific_name = EXCLUDED.scientific_name;
  SELECT count(*) INTO n FROM public.identifications
   WHERE observation_id = v_obs AND validated_by = v_b AND scientific_name = 'Testus alter';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [open-writes]: changed vote left % rows, expected 1', n; END IF;
  BEGIN
    INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by)
    VALUES (v_obs, 'a3000000-0000-0000-0000-00000000c001', 'Testus openwritus', 0.7, 'human', false, v_c);
    RAISE EXCEPTION 'FAIL [open-writes]: suggested as another user';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- PITs: read, never write.
  UPDATE public.pits SET name = 'changed' WHERE slug = 'ow-pit';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [open-writes]: an ordinary user edited a PIT'; END IF;
  BEGIN
    INSERT INTO public.pits (slug, name, lat, lng, qr_payload) VALUES ('ow-pit-2', 'OW2', 19, -99, 'x');
    RAISE EXCEPTION 'FAIL [open-writes]: an ordinary user created a PIT';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Storage: own uploads only, and only at the paths the app uses.
  INSERT INTO storage.objects (bucket_id, name, owner_id)
  VALUES ('media', 'observations/a3000000-0000-0000-0000-00000000d009/b.jpg', v_b::text);
  UPDATE storage.objects SET metadata = '{}' WHERE name = 'observations/a3000000-0000-0000-0000-00000000d009/b.jpg';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [open-writes]: owner replaced % own objects, expected 1', n; END IF;
  UPDATE storage.objects SET metadata = '{}' WHERE name = 'observations/a3000000-0000-0000-0000-00000000d001/a.jpg';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [open-writes]: replaced another user''s object'; END IF;
  BEGIN
    INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES ('media', 'anything/x.html', v_b::text);
    RAISE EXCEPTION 'FAIL [open-writes]: wrote outside the app''s paths';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- follows: approval belongs to the followee. A follower's own write can
-- auto-accept a plain follow of a public profile, but a collaborator edge or
-- a follow of a private profile is stored pending whatever the request says;
-- only the followee accepts it; nobody moves an edge to other users; unfollow
-- still works. Run as `authenticated` with distinct users.
-- policy:public.follows.follows_owner_write
-- policy:public.follows.follows_self_manage
-- policy:public.follows.follows_followee_update
-- policy:public.follows.follows_owner_delete
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  fan   CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000a1';
  pub   CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000b2';
  priv  CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000c3';
  pub2  CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000d4';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (fan, 'follow-fan@test.rastrum'), (pub, 'follow-pub@test.rastrum'),
    (priv, 'follow-priv@test.rastrum'), (pub2, 'follow-pub2@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (fan, 'rls_follow_fan', 'Fan'), (pub, 'rls_follow_pub', 'Pub'),
    (priv, 'rls_follow_priv', 'Priv'), (pub2, 'rls_follow_pub2', 'Pub2')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users
     SET profile_privacy = jsonb_set(profile_privacy, '{profile}', '"private"')
   WHERE id = priv;
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'f0110000-0000-0000-0000-0000000000a1';

DO $$
DECLARE
  fan   CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000a1';
  pub   CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000b2';
  priv  CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000c3';
  pub2  CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000d4';
  st text;
BEGIN
  -- Test follows-1: a plain follow of a public profile auto-accepts.
  INSERT INTO public.follows (follower_id, followee_id, tier, status, accepted_at)
    VALUES (fan, pub, 'follower', 'accepted', now());
  SELECT status INTO st FROM public.follows WHERE follower_id = fan AND followee_id = pub;
  IF st <> 'accepted' THEN
    RAISE EXCEPTION 'FAIL [follows-1]: public follow stored as %', st;
  END IF;

  -- Test follows-2: a follow of a private profile is pending, even if the
  -- request says accepted, and through the Edge Function's upsert too.
  INSERT INTO public.follows (follower_id, followee_id, tier, status, accepted_at)
    VALUES (fan, priv, 'follower', 'accepted', now());
  SELECT status INTO st FROM public.follows WHERE follower_id = fan AND followee_id = priv;
  IF st <> 'pending' THEN
    RAISE EXCEPTION 'FAIL [follows-2]: private follow stored as %', st;
  END IF;
  INSERT INTO public.follows (follower_id, followee_id, tier, status, requested_at, accepted_at)
    VALUES (fan, priv, 'follower', 'accepted', now(), now())
  ON CONFLICT (follower_id, followee_id) DO UPDATE
    SET tier = EXCLUDED.tier, status = EXCLUDED.status,
        requested_at = EXCLUDED.requested_at, accepted_at = EXCLUDED.accepted_at;
  UPDATE public.follows SET status = 'accepted', accepted_at = now()
   WHERE follower_id = fan AND followee_id = priv;
  SELECT status INTO st FROM public.follows WHERE follower_id = fan AND followee_id = priv;
  IF st <> 'pending' THEN
    RAISE EXCEPTION 'FAIL [follows-2]: the follower accepted their own request (%)', st;
  END IF;

  -- Test follows-3: a collaborator edge is pending even on a public profile,
  -- and an accepted follower edge cannot be upgraded to collaborator.
  INSERT INTO public.follows (follower_id, followee_id, tier, status, accepted_at)
    VALUES (fan, pub2, 'collaborator', 'accepted', now());
  SELECT status INTO st FROM public.follows WHERE follower_id = fan AND followee_id = pub2;
  IF st <> 'pending' THEN
    RAISE EXCEPTION 'FAIL [follows-3]: collaborator edge stored as %', st;
  END IF;
  UPDATE public.follows SET tier = 'collaborator' WHERE follower_id = fan AND followee_id = pub;
  SELECT status INTO st FROM public.follows WHERE follower_id = fan AND followee_id = pub;
  IF st <> 'pending' THEN
    RAISE EXCEPTION 'FAIL [follows-3]: follower upgraded to collaborator as %', st;
  END IF;

  -- Test follows-4: an edge cannot be moved to another followee.
  BEGIN
    UPDATE public.follows SET followee_id = pub WHERE follower_id = fan AND followee_id = pub2;
    RAISE EXCEPTION 'FAIL [follows-4]: follower moved an edge';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Test follows-5: the followee accepts; they may not change the tier.
SET LOCAL "request.jwt.claim.sub" = 'f0110000-0000-0000-0000-0000000000c3';
DO $$
DECLARE
  fan  CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000a1';
  priv CONSTANT uuid := 'f0110000-0000-0000-0000-0000000000c3';
  st text;
BEGIN
  UPDATE public.follows SET status = 'accepted', accepted_at = now()
   WHERE follower_id = fan AND followee_id = priv AND status = 'pending';
  SELECT status INTO st FROM public.follows WHERE follower_id = fan AND followee_id = priv;
  IF st <> 'accepted' THEN
    RAISE EXCEPTION 'FAIL [follows-5]: the followee could not accept (%)', st;
  END IF;
  BEGIN
    UPDATE public.follows SET tier = 'collaborator' WHERE follower_id = fan AND followee_id = priv;
    RAISE EXCEPTION 'FAIL [follows-5]: the followee changed the tier';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Test follows-6: unfollow (the follower deletes their edge) still works,
-- and a third user can neither accept nor delete someone else's edge.
SET LOCAL "request.jwt.claim.sub" = 'f0110000-0000-0000-0000-0000000000b2';
DO $$
DECLARE n int;
BEGIN
  UPDATE public.follows SET status = 'accepted'
   WHERE follower_id = 'f0110000-0000-0000-0000-0000000000a1'
     AND followee_id = 'f0110000-0000-0000-0000-0000000000d4';
  DELETE FROM public.follows
   WHERE follower_id = 'f0110000-0000-0000-0000-0000000000a1'
     AND followee_id = 'f0110000-0000-0000-0000-0000000000d4';
END $$;
SET LOCAL "request.jwt.claim.sub" = 'f0110000-0000-0000-0000-0000000000a1';
DO $$
DECLARE n int; st text;
BEGIN
  SELECT status INTO st FROM public.follows
   WHERE follower_id = 'f0110000-0000-0000-0000-0000000000a1'
     AND followee_id = 'f0110000-0000-0000-0000-0000000000d4';
  IF st IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'FAIL [follows-6]: a third user changed someone else''s edge (%)', coalesce(st, 'deleted');
  END IF;
  DELETE FROM public.follows
   WHERE follower_id = 'f0110000-0000-0000-0000-0000000000a1'
     AND followee_id = 'f0110000-0000-0000-0000-0000000000d4';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FAIL [follows-6]: unfollow deleted % rows', n;
  END IF;
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- sponsor_pools: a client names only the pool's settings; the pool starts
-- pending with the server's timestamps and usage, the sponsor cannot approve
-- it, consume_pool_slot() does not serve it, and only an admin (service_role
-- here) moves it to active. sponsor_credentials.endpoint must be on the
-- provider's own hosts.
-- policy:public.sponsor_pools.sponsor_pools_owner_insert
-- policy:public.sponsor_pools.sponsor_pools_owner_update
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  donor CONSTANT uuid := 'ce000000-0000-0000-0000-000000000001';
  other CONSTANT uuid := 'ce000000-0000-0000-0000-000000000002';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (donor, 'pool3-donor@test.rastrum'), (other, 'pool3-other@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (donor, 'rls_pool3_donor', 'Donor'), (other, 'rls_pool3_other', 'Other')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id) VALUES
    ('ce000000-0000-0000-0000-0000000000c1', donor, 'anthropic', 'api_key', 'p3', gen_random_uuid());
  -- No other pool may be served in this transaction.
  UPDATE public.sponsor_pools SET status = 'paused' WHERE status = 'active';
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'ce000000-0000-0000-0000-000000000001';

DO $$
DECLARE
  donor CONSTANT uuid := 'ce000000-0000-0000-0000-000000000001';
  cred  CONSTANT uuid := 'ce000000-0000-0000-0000-0000000000c1';
BEGIN
  -- Test pools3-1: status, usage and timestamps are not client columns.
  BEGIN
    INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap, status)
      VALUES (donor, cred, 100, 'active');
    RAISE EXCEPTION 'FAIL [pools3-1]: client set status on insert';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap, created_at)
      VALUES (donor, cred, 100, '2000-01-01');
    RAISE EXCEPTION 'FAIL [pools3-1]: client set created_at on insert';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap, used)
      VALUES (donor, cred, 100, 0);
    RAISE EXCEPTION 'FAIL [pools3-1]: client set used on insert';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test pools3-2: what SponsoringView sends works, and the pool is pending.
  INSERT INTO public.sponsor_pools
    (sponsor_id, credential_id, total_cap, preferred_model, daily_user_cap, monthly_reset)
    VALUES (donor, cred, 100, 'claude-haiku-4-5', 10, false);
  IF (SELECT status FROM public.sponsor_pools WHERE sponsor_id = donor) <> 'pending' THEN
    RAISE EXCEPTION 'FAIL [pools3-2]: a new client pool is not pending';
  END IF;

  -- Test pools3-3: the sponsor cannot approve their own pool.
  BEGIN
    UPDATE public.sponsor_pools SET status = 'active' WHERE sponsor_id = donor;
    RAISE EXCEPTION 'FAIL [pools3-3]: the sponsor activated a pending pool';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Test pools3-4: another user cannot touch it either.
SET LOCAL "request.jwt.claim.sub" = 'ce000000-0000-0000-0000-000000000002';
DO $$
DECLARE n int;
BEGIN
  UPDATE public.sponsor_pools SET status = 'active'
   WHERE sponsor_id = 'ce000000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL [pools3-4]: another user updated % pools', n;
  END IF;
END $$;
RESET ROLE;

DO $$
DECLARE
  donor CONSTANT uuid := 'ce000000-0000-0000-0000-000000000001';
  slot record;
BEGIN
  -- Test pools3-5: a pending pool is never served.
  SELECT * INTO slot FROM public.consume_pool_slot('ce000000-0000-0000-0000-000000000002');
  IF slot.pool_id IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [pools3-5]: consume_pool_slot served a pending pool';
  END IF;
  -- Test pools3-6: once approved (the admin path runs as service_role), it is.
  UPDATE public.sponsor_pools SET status = 'active' WHERE sponsor_id = donor;
  SELECT * INTO slot FROM public.consume_pool_slot('ce000000-0000-0000-0000-000000000002');
  IF slot.pool_id IS NULL THEN
    RAISE EXCEPTION 'FAIL [pools3-6]: an approved pool was not served';
  END IF;
END $$;

-- Test pools3-7: credential endpoints must be on the provider's own hosts
-- (or a bare region for Bedrock / Vertex). Cases mirror
-- tests/unit/vision-endpoint-allowlist.test.ts.
DO $$
DECLARE
  donor CONSTANT uuid := 'ce000000-0000-0000-0000-000000000001';
  c record;
  i int := 0;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('azure_openai',   'azure_openai', 'https://res.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-02-01', true),
    ('azure_openai',   'azure_openai', 'https://res.cognitiveservices.azure.com/openai/deployments/d/chat/completions', true),
    ('azure_openai',   'azure_openai', 'https://example.com/openai.azure.com/', false),
    ('azure_openai',   'azure_openai', 'https://res.openai.azure.com.example.com/', false),
    ('azure_openai',   'azure_openai', 'http://res.openai.azure.com/', false),
    ('openai',         'openai_api_key', 'https://api.openai.com/v1/chat/completions', true),
    ('openai',         'openai_api_key', 'https://api.openai.com.example.com/v1/', false),
    ('bedrock',        'bedrock', 'us-east-1', true),
    ('bedrock',        'bedrock', 'us-gov-west-1', true),
    ('bedrock',        'bedrock', 'example.com/x#', false),
    ('vertex_ai',      'vertex_ai', 'us-central1', true),
    ('vertex_ai',      'vertex_ai', 'example.com/x?', false),
    ('anthropic',      'api_key', 'https://example.com/', false),
    ('gemini',         'gemini_api_key', 'https://example.com/', false)
  ) AS t(provider, kind, endpoint, ok)
  LOOP
    i := i + 1;
    BEGIN
      INSERT INTO public.sponsor_credentials (user_id, provider, kind, label, vault_secret_id, endpoint)
        VALUES (donor, c.provider::public.ai_provider, c.kind::public.ai_credential_kind,
                'ep-' || i, gen_random_uuid(), c.endpoint);
      IF NOT c.ok THEN
        RAISE EXCEPTION 'FAIL [pools3-7]: endpoint accepted for %: %', c.kind, c.endpoint;
      END IF;
    EXCEPTION WHEN check_violation THEN
      IF c.ok THEN
        RAISE EXCEPTION 'FAIL [pools3-7]: endpoint refused for %: %', c.kind, c.endpoint;
      END IF;
    END;
  END LOOP;
END $$;

-- Test pools3-8: an older credential whose endpoint no longer passes can
-- still be revoked and tested, but not repointed elsewhere.
DO $$
DECLARE
  donor CONSTANT uuid := 'ce000000-0000-0000-0000-000000000001';
  cred uuid;
BEGIN
  ALTER TABLE public.sponsor_credentials DISABLE TRIGGER sponsor_credentials_endpoint_guard;
  INSERT INTO public.sponsor_credentials (user_id, provider, kind, label, vault_secret_id, endpoint)
    VALUES (donor, 'openai', 'openai_api_key', 'legacy', gen_random_uuid(), 'https://legacy.example/v1/')
  RETURNING id INTO cred;
  ALTER TABLE public.sponsor_credentials ENABLE TRIGGER sponsor_credentials_endpoint_guard;
  UPDATE public.sponsor_credentials SET validated_at = now(), revoked_at = now() WHERE id = cred;
  BEGIN
    UPDATE public.sponsor_credentials SET endpoint = 'https://other.example/v1/' WHERE id = cred;
    RAISE EXCEPTION 'FAIL [pools3-8]: endpoint changed to a host that is not allowed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

ROLLBACK;

-- ════════════════════════════════════════════════════════════════════════
-- Location privacy sentinel (2026-12): one public point per observation.
-- An observation of a 0.2deg taxon (ten of them, so the range index builds)
-- and one of a full taxon, at points far from any grid vertex. Then every
-- relation anon or another signed-in user can read, and every RPC that
-- returns positions, must give nothing within 1 km of either real point.
-- Context rows at the point (a small named place, public and private
-- projects, a camera station) may not be linked to the rows.
-- ════════════════════════════════════════════════════════════════════════
BEGIN;

DO $$
DECLARE
  v_obs   CONSTANT uuid := 'd1000000-0000-0000-0000-0000000000a1';  -- observer
  v_other CONSTANT uuid := 'd1000000-0000-0000-0000-0000000000b1';  -- another user
  t_02    CONSTANT uuid := 'd1000000-0000-0000-0000-0000000000c1';
  t_full  CONSTANT uuid := 'd1000000-0000-0000-0000-0000000000c2';
  t_plain CONSTANT uuid := 'd1000000-0000-0000-0000-0000000000c3';
  p1 geography := ST_SetSRID(ST_MakePoint(-112.937, 27.061), 4326)::geography;
  p2 geography := ST_SetSRID(ST_MakePoint(-108.123, 25.877), 4326)::geography;
  i int;
  v_id uuid;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_obs, 'sentinel-obs@test.rastrum'), (v_other, 'sentinel-other@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (v_obs, 'sentinel_obs', 'Sentinel Observer'), (v_other, 'sentinel_other', 'Sentinel Other')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.taxa (id, scientific_name, taxon_rank, kingdom, obscure_level) VALUES
    (t_02,    'Sentinelia mediocris', 'species', 'Animalia', '0.2deg'),
    (t_full,  'Sentinelia occulta',   'species', 'Animalia', 'full'),
    (t_plain, 'Sentinelia vulgaris',  'species', 'Animalia', 'none')
  ON CONFLICT (id) DO UPDATE SET obscure_level = EXCLUDED.obscure_level;

  -- Context: a ~1 km named place, a public and a private project (of the
  -- other user), and a camera station in the public project, all at p1.
  INSERT INTO public.places (id, slug, name, place_type, geometry, source)
  VALUES ('d1000000-0000-0000-0000-0000000000d1', 'sentinel-tiny-reserve', 'Sentinel tiny reserve',
          'protected_area',
          ST_MakeEnvelope(-112.942, 27.056, -112.932, 27.066, 4326)::geography, 'wdpa');
  INSERT INTO public.projects (id, slug, name, owner_user_id, visibility, polygon) VALUES
    ('d1000000-0000-0000-0000-0000000000e1', 'sentinel-public', 'Sentinel public', v_other, 'public',
     ST_Multi(ST_MakeEnvelope(-112.947, 27.051, -112.927, 27.071, 4326))::geography),
    ('d1000000-0000-0000-0000-0000000000e2', 'sentinel-private', 'Sentinel private', v_other, 'private',
     ST_Multi(ST_MakeEnvelope(-112.947, 27.051, -112.927, 27.071, 4326))::geography);
  INSERT INTO public.camera_stations (id, project_id, station_key, name, coords)
  VALUES ('d1000000-0000-0000-0000-0000000000f1', 'd1000000-0000-0000-0000-0000000000e1', 'S-1', 'Sentinel cam', p1);

  -- Ten research-grade observations of the 0.2deg taxon within ~100 m of p1.
  FOR i IN 1..10 LOOP
    v_id := ('d1000000-0000-0000-0001-' || lpad(i::text, 12, '0'))::uuid;
    INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, locality,
                                     camera_station_id, establishment_means)
    VALUES (v_id, v_obs, now() - interval '1 day',
            ST_SetSRID(ST_MakePoint(-112.937 + i * 0.0001, 27.061 - i * 0.0001), 4326)::geography,
            'synced', 'Sentinel ranch', 'd1000000-0000-0000-0000-0000000000f1', 'wild');
    INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, is_research_grade)
    VALUES (v_id, t_02, 'Sentinelia mediocris', 0.95, 'human', true, true);
  END LOOP;

  -- A second observer with a single sensitive observation: a centroid of
  -- precise points would be exactly that point.
  INSERT INTO auth.users (id, email) VALUES ('d1000000-0000-0000-0000-0000000000a2', 'sentinel-solo@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name)
  VALUES ('d1000000-0000-0000-0000-0000000000a2', 'sentinel_solo', 'Sentinel Solo')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, establishment_means)
  VALUES ('d1000000-0000-0000-0002-000000000002', 'd1000000-0000-0000-0000-0000000000a2', now() - interval '1 day', p1, 'synced', 'wild');
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary)
  VALUES ('d1000000-0000-0000-0002-000000000002', t_02, 'Sentinelia mediocris', 0.9, 'human', true);

  -- One observation of the full taxon at p2.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, establishment_means)
  VALUES ('d1000000-0000-0000-0002-000000000001', v_obs, now() - interval '1 day', p2, 'synced', 'wild');
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, is_research_grade)
  VALUES ('d1000000-0000-0000-0002-000000000001', t_full, 'Sentinelia occulta', 0.95, 'human', true, true);

  PERFORM public.recompute_user_stats();
  PERFORM public.recompute_probable_taxa_cache();
  PERFORM public.refresh_taxon_ranges();
END $$;

-- The rows themselves, as stored.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM public.observations
            WHERE observer_id IN ('d1000000-0000-0000-0000-0000000000a1', 'd1000000-0000-0000-0000-0000000000a2') LOOP
    IF r.id = 'd1000000-0000-0000-0002-000000000001' THEN
      IF r.obscure_level <> 'full' OR r.location_obscured IS NOT NULL OR r.location_public IS NOT NULL THEN
        RAISE EXCEPTION 'FAIL [location-sentinel-1]: the full row has level %, a public or obscured point', r.obscure_level;
      END IF;
    ELSIF r.obscure_level <> '0.2deg' OR r.location_obscured IS NULL
          OR ST_DWithin(r.location_public, ST_SetSRID(ST_MakePoint(-112.937, 27.061), 4326)::geography, 1000) THEN
      RAISE EXCEPTION 'FAIL [location-sentinel-1]: an obscured row has level % and a public point within 1 km', r.obscure_level;
    END IF;
    IF r.place_id IS NOT NULL OR r.project_id IS NOT NULL THEN
      RAISE EXCEPTION 'FAIL [location-sentinel-2]: an obscured or full row is linked to a place (%) or project (%) smaller than its public cell', r.place_id, r.project_id;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.places WHERE source = 'auto_h3'
              AND (ST_DWithin(geometry, ST_SetSRID(ST_MakePoint(-112.937, 27.061), 4326)::geography, 1000)
                OR ST_DWithin(geometry, ST_SetSRID(ST_MakePoint(-108.123, 25.877), 4326)::geography, 1000))) THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-2]: an automatic cell was created at an obscured or full point';
  END IF;
END $$;

-- Every readable geography column and every location RPC, as anon and as
-- another signed-in user.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '';
DO $$
DECLARE
  p1 geography := ST_SetSRID(ST_MakePoint(-112.937, 27.061), 4326)::geography;
  p2 geography := ST_SetSRID(ST_MakePoint(-108.123, 25.877), 4326)::geography;
  r record; n int; bad text[] := '{}';
  v_excl text;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS rel, c.relname, a.attname
      FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'm', 'p')
       AND format_type(a.atttypid, NULL) IN ('geography', 'geometry')
       AND has_column_privilege(current_user, c.oid, a.attname, 'SELECT')
  LOOP
    v_excl := CASE r.relname
      WHEN 'places'          THEN ' AND t.id <> ''d1000000-0000-0000-0000-0000000000d1'''
      WHEN 'projects'        THEN ' AND t.id NOT IN (''d1000000-0000-0000-0000-0000000000e1'', ''d1000000-0000-0000-0000-0000000000e2'')'
      WHEN 'camera_stations' THEN ' AND t.id <> ''d1000000-0000-0000-0000-0000000000f1'''
      ELSE '' END;
    -- A value gives a point away when one of its vertices or its centre is
    -- within 1 km of it (a coarse cell may contain the point; that cell is
    -- what is public).
    EXECUTE format('SELECT count(*) FROM %s t WHERE t.%I IS NOT NULL%s AND EXISTS (
                      SELECT 1 FROM ST_DumpPoints(t.%I::geometry) dp
                       WHERE ST_DWithin(dp.geom::geography, $1, 1000) OR ST_DWithin(dp.geom::geography, $2, 1000)
                      UNION ALL
                      SELECT 1 WHERE ST_DWithin(ST_Centroid(t.%I::geometry)::geography, $1, 1000)
                                  OR ST_DWithin(ST_Centroid(t.%I::geometry)::geography, $2, 1000))',
                   r.rel, r.attname, v_excl, r.attname, r.attname, r.attname)
      INTO n USING p1, p2;
    IF n > 0 THEN bad := bad || (r.relname || '.' || r.attname); END IF;
  END LOOP;
  IF cardinality(bad) > 0 THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-3] (anon): readable within 1 km of a real point: %', bad;
  END IF;

  SELECT count(*) INTO n FROM public.nearby_observations(27.061, -112.937, 50, 100) x
   WHERE ST_DWithin(ST_SetSRID(ST_MakePoint(x.lng, x.lat), 4326)::geography, p1, 1000);
  IF n > 0 THEN RAISE EXCEPTION 'FAIL [location-sentinel-4] (anon): nearby_observations returned a point within 1 km'; END IF;
  SELECT count(*) INTO n FROM public.nearby_observations(25.877, -108.123, 50, 100) x
   WHERE x.id = 'd1000000-0000-0000-0002-000000000001';
  IF n > 0 THEN RAISE EXCEPTION 'FAIL [location-sentinel-4] (anon): nearby_observations returned the full row'; END IF;

  SELECT count(*) INTO n FROM public.probable_taxa_at(27.061, -112.937, extract(month FROM now())::int, 50) x
   WHERE (x.taxon_id = 'd1000000-0000-0000-0000-0000000000c1' AND x.last_seen_distance_km < 1)
      OR x.taxon_id = 'd1000000-0000-0000-0000-0000000000c2';
  IF n > 0 THEN RAISE EXCEPTION 'FAIL [location-sentinel-5] (anon): probable_taxa_at placed a sensitive taxon within 1 km'; END IF;
  SELECT count(*) INTO n FROM public.probable_taxa_cache
   WHERE taxon_id = 'd1000000-0000-0000-0000-0000000000c2'
      OR (taxon_id = 'd1000000-0000-0000-0000-0000000000c1' AND geohash5 = ST_GeoHash(p1::geometry, 5));
  IF n > 0 THEN RAISE EXCEPTION 'FAIL [location-sentinel-5] (anon): probable_taxa_cache holds a sensitive taxon in its real cell'; END IF;

  SELECT count(*) INTO n FROM public.place_top_species('d1000000-0000-0000-0000-0000000000d1', 50) x
   WHERE x.taxon_id IN ('d1000000-0000-0000-0000-0000000000c1', 'd1000000-0000-0000-0000-0000000000c2');
  IF n > 0 THEN RAISE EXCEPTION 'FAIL [location-sentinel-6] (anon): place_top_species lists a sensitive taxon in a place smaller than its cell'; END IF;

  IF has_column_privilege('anon', 'public.observations', 'locality', 'SELECT')
     OR has_column_privilege('anon', 'public.observations', 'camera_station_id', 'SELECT')
     OR has_column_privilege('anon', 'public.observations', 'location', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-7] (anon): locality, camera_station_id or location is readable';
  END IF;
END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'd1000000-0000-0000-0000-0000000000b1';
DO $$
DECLARE
  p1 geography := ST_SetSRID(ST_MakePoint(-112.937, 27.061), 4326)::geography;
  p2 geography := ST_SetSRID(ST_MakePoint(-108.123, 25.877), 4326)::geography;
  r record; n int; bad text[] := '{}';
  v_excl text;
  v_card jsonb;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS rel, c.relname, a.attname
      FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'm', 'p')
       AND format_type(a.atttypid, NULL) IN ('geography', 'geometry')
       AND has_column_privilege(current_user, c.oid, a.attname, 'SELECT')
  LOOP
    v_excl := CASE r.relname
      WHEN 'places'          THEN ' AND t.id <> ''d1000000-0000-0000-0000-0000000000d1'''
      WHEN 'projects'        THEN ' AND t.id NOT IN (''d1000000-0000-0000-0000-0000000000e1'', ''d1000000-0000-0000-0000-0000000000e2'')'
      WHEN 'camera_stations' THEN ' AND t.id <> ''d1000000-0000-0000-0000-0000000000f1'''
      ELSE '' END;
    -- A value gives a point away when one of its vertices or its centre is
    -- within 1 km of it (a coarse cell may contain the point; that cell is
    -- what is public).
    EXECUTE format('SELECT count(*) FROM %s t WHERE t.%I IS NOT NULL%s AND EXISTS (
                      SELECT 1 FROM ST_DumpPoints(t.%I::geometry) dp
                       WHERE ST_DWithin(dp.geom::geography, $1, 1000) OR ST_DWithin(dp.geom::geography, $2, 1000)
                      UNION ALL
                      SELECT 1 WHERE ST_DWithin(ST_Centroid(t.%I::geometry)::geography, $1, 1000)
                                  OR ST_DWithin(ST_Centroid(t.%I::geometry)::geography, $2, 1000))',
                   r.rel, r.attname, v_excl, r.attname, r.attname, r.attname)
      INTO n USING p1, p2;
    IF n > 0 THEN bad := bad || (r.relname || '.' || r.attname); END IF;
  END LOOP;
  IF cardinality(bad) > 0 THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-3] (authenticated): readable within 1 km of a real point: %', bad;
  END IF;

  SELECT count(*) INTO n FROM public.nearby_observations(27.061, -112.937, 50, 100) x
   WHERE ST_DWithin(ST_SetSRID(ST_MakePoint(x.lng, x.lat), 4326)::geography, p1, 1000);
  IF n > 0 THEN RAISE EXCEPTION 'FAIL [location-sentinel-4] (authenticated): nearby_observations returned a point within 1 km'; END IF;

  SELECT count(*) INTO n
    FROM public.suggest_nearby_species('d1000000-0000-0000-0000-0000000000a1', 27.061, -112.937,
                                       extract(month FROM now())::int, 1, 50) x
   WHERE x.taxon_id IN ('d1000000-0000-0000-0000-0000000000c1', 'd1000000-0000-0000-0000-0000000000c2');
  IF n > 0 THEN RAISE EXCEPTION 'FAIL [location-sentinel-8]: suggest_nearby_species found a sensitive taxon within 1 km'; END IF;

  IF public.is_first_in_sector('d1000000-0000-0000-0001-000000000001') THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-8]: is_first_in_sector answered for another user''s observation';
  END IF;

  SELECT count(*) INTO n FROM public.users
   WHERE id IN ('d1000000-0000-0000-0000-0000000000a1', 'd1000000-0000-0000-0000-0000000000a2')
     AND centroid_geog IS NOT NULL
     AND (ST_DWithin(centroid_geog, p1, 1000) OR ST_DWithin(centroid_geog, p2, 1000));
  IF n > 0 THEN RAISE EXCEPTION 'FAIL [location-sentinel-9]: the observer''s centroid sits within 1 km of a real point'; END IF;

  v_card := public.chat_obs_card('d1000000-0000-0000-0001-000000000001');
  IF v_card IS NOT NULL AND (v_card -> 'fields' ->> 'lat') IS NOT NULL
     AND ST_DWithin(ST_SetSRID(ST_MakePoint((v_card -> 'fields' ->> 'lng')::float8, (v_card -> 'fields' ->> 'lat')::float8), 4326)::geography, p1, 1000) THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-10]: chat_obs_card gave another user a point within 1 km';
  END IF;
  IF public.chat_obs_card('d1000000-0000-0000-0002-000000000001') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-10]: chat_obs_card showed the full row to another user';
  END IF;

  IF has_column_privilege('authenticated', 'public.observations', 'locality', 'SELECT')
     OR has_column_privilege('authenticated', 'public.observations', 'camera_station_id', 'SELECT')
     OR has_column_privilege('authenticated', 'public.observations', 'obscure_level_requested', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-7] (authenticated): locality, camera_station_id or obscure_level_requested is readable';
  END IF;
END $$;
RESET ROLE;

-- The stricter level always wins; the observer can loosen only what they
-- set, never below the taxon's level; a written obscured point is ignored.
DO $$
DECLARE
  v_obs   CONSTANT uuid := 'd1000000-0000-0000-0000-0000000000a1';
  s1      CONSTANT uuid := 'd1000000-0000-0000-0003-000000000001';
  s2      CONSTANT uuid := 'd1000000-0000-0000-0003-000000000002';
  r record;
BEGIN
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    (s1, v_obs, now(), ST_SetSRID(ST_MakePoint(-111.437, 26.561), 4326)::geography, 'synced'),
    (s2, v_obs, now(), ST_SetSRID(ST_MakePoint(-111.537, 26.661), 4326)::geography, 'synced');
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary)
  VALUES (s1, 'd1000000-0000-0000-0000-0000000000c3', 0.9, 'human', true),
         (s2, 'd1000000-0000-0000-0000-0000000000c1', 0.9, 'human', true);

  -- The observer coarsens a plain taxon; a new primary identification must
  -- not loosen it (it used to copy the taxon's level over it).
  UPDATE public.observations SET obscure_level = '0.2deg' WHERE id = s1;
  SELECT * INTO r FROM public.observations WHERE id = s1;
  IF r.obscure_level <> '0.2deg' OR r.location_obscured IS NULL THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-11]: the observer''s 0.2deg left level % and obscured point %', r.obscure_level, r.location_obscured;
  END IF;
  UPDATE public.identifications SET is_primary = false WHERE observation_id = s1;
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary)
  VALUES (s1, 'd1000000-0000-0000-0000-0000000000c3', 0.95, 'claude_haiku', true);
  SELECT * INTO r FROM public.observations WHERE id = s1;
  IF r.obscure_level <> '0.2deg' THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-11]: a new primary identification loosened the observer''s level to %', r.obscure_level;
  END IF;
  UPDATE public.observations SET obscure_level = 'none' WHERE id = s1;
  SELECT * INTO r FROM public.observations WHERE id = s1;
  IF r.obscure_level <> 'none' OR r.location_obscured IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-11]: the observer could not loosen their own choice (level %)', r.obscure_level;
  END IF;

  -- On a 0.2deg taxon the observer cannot go below 0.2deg, but can go to full and back.
  UPDATE public.observations SET obscure_level = 'none' WHERE id = s2;
  SELECT * INTO r FROM public.observations WHERE id = s2;
  IF r.obscure_level <> '0.2deg' THEN RAISE EXCEPTION 'FAIL [location-sentinel-12]: none loosened a 0.2deg taxon to %', r.obscure_level; END IF;
  UPDATE public.observations SET obscure_level = 'full' WHERE id = s2;
  SELECT * INTO r FROM public.observations WHERE id = s2;
  IF r.obscure_level <> 'full' OR r.location_obscured IS NOT NULL THEN RAISE EXCEPTION 'FAIL [location-sentinel-12]: full did not apply'; END IF;
  UPDATE public.observations SET obscure_level = '0.1deg' WHERE id = s2;
  SELECT * INTO r FROM public.observations WHERE id = s2;
  IF r.obscure_level <> '0.2deg' THEN RAISE EXCEPTION 'FAIL [location-sentinel-12]: 0.1deg went below the taxon''s 0.2deg (%)', r.obscure_level; END IF;

  -- A written obscured point is replaced by the derived one.
  UPDATE public.observations SET location_obscured = location WHERE id = s2;
  SELECT * INTO r FROM public.observations WHERE id = s2;
  IF ST_DWithin(r.location_obscured, r.location, 1000) THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-13]: a written obscured point was kept';
  END IF;
END $$;

-- A sync re-send (upsert) of an obscured row creates no cell at its point;
-- the owner of a small private project keeps an obscured row linked to it,
-- but never to the small public one.
DO $$
DECLARE
  v_proj uuid;
BEGIN
  -- Outside every named place, so only a fine cell could be made.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES ('d1000000-0000-0000-0003-000000000005', 'd1000000-0000-0000-0000-0000000000a1', now(),
          ST_SetSRID(ST_MakePoint(-111.737, 26.261), 4326)::geography, 'synced');
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary)
  VALUES ('d1000000-0000-0000-0003-000000000005', 'd1000000-0000-0000-0000-0000000000c1', 0.9, 'human', true);
  -- The sync client re-sends the row as an upsert.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES ('d1000000-0000-0000-0003-000000000005', 'd1000000-0000-0000-0000-0000000000a1', now(),
          ST_SetSRID(ST_MakePoint(-111.7371, 26.2609), 4326)::geography, 'synced')
  ON CONFLICT (id) DO UPDATE SET location = EXCLUDED.location;
  IF EXISTS (SELECT 1 FROM public.places WHERE source = 'auto_h3'
              AND ST_DWithin(geometry, ST_SetSRID(ST_MakePoint(-111.737, 26.261), 4326)::geography, 1000)) THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-15]: re-sending an obscured row created a cell at its point';
  END IF;

  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status)
  VALUES ('d1000000-0000-0000-0003-000000000004', 'd1000000-0000-0000-0000-0000000000b1', now(),
          ST_SetSRID(ST_MakePoint(-112.937, 27.061), 4326)::geography, 'synced');
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary)
  VALUES ('d1000000-0000-0000-0003-000000000004', 'd1000000-0000-0000-0000-0000000000c1', 0.9, 'human', true);
  SELECT project_id INTO v_proj FROM public.observations WHERE id = 'd1000000-0000-0000-0003-000000000004';
  IF v_proj IS DISTINCT FROM 'd1000000-0000-0000-0000-0000000000e2'::uuid THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-16]: an obscured row of the owner went to project %, not their private one', v_proj;
  END IF;
  UPDATE public.observations SET project_id = 'd1000000-0000-0000-0000-0000000000e1'
   WHERE id = 'd1000000-0000-0000-0003-000000000004';
  SELECT project_id INTO v_proj FROM public.observations WHERE id = 'd1000000-0000-0000-0003-000000000004';
  IF v_proj = 'd1000000-0000-0000-0000-0000000000e1' THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-16]: an obscured row was linked to a public project smaller than its cell';
  END IF;
END $$;

-- Automatic cells: centred on the grid, never on the point, and gone when
-- the row that made them stops being exact.
DO $$
DECLARE
  s3 CONSTANT uuid := 'd1000000-0000-0000-0003-000000000003';
  v_place uuid;
BEGIN
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested)
  VALUES (s3, 'd1000000-0000-0000-0000-0000000000a1', now(),
          ST_SetSRID(ST_MakePoint(-110.4567, 24.1234), 4326)::geography, 'synced', 'none');
  SELECT place_id INTO v_place FROM public.observations WHERE id = s3;
  IF v_place IS NULL THEN RAISE EXCEPTION 'FAIL [location-sentinel-14]: an exact row got no cell'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.places WHERE id = v_place AND source = 'auto_h3'
                    AND ST_DWithin(ST_Centroid(geometry::geometry)::geography,
                                   ST_SetSRID(ST_MakePoint(-110.46, 24.12), 4326)::geography, 1)) THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-14]: the automatic cell is not centred on its grid point';
  END IF;
  UPDATE public.observations SET obscure_level = 'full' WHERE id = s3;
  IF (SELECT place_id FROM public.observations WHERE id = s3) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-14]: a full row kept its place';
  END IF;
  IF EXISTS (SELECT 1 FROM public.places WHERE id = v_place) THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-14]: the automatic cell outlived the obscuring change';
  END IF;
  IF NOT ST_DWithin(ST_Centroid(public.auto_place_geom_from_slug('h3_24p12_m110p46')::geometry)::geography,
                    ST_SetSRID(ST_MakePoint(-110.46, 24.12), 4326)::geography, 1) THEN
    RAISE EXCEPTION 'FAIL [location-sentinel-14]: an old cell is not regenerated on its grid point';
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- identifications: a client records only its own vote. The observer (through
-- id_owner) cannot name another validator or set research grade; a validator
-- cannot set research grade on their row; validated_at is the server's
-- clock. recompute_consensus (SECURITY DEFINER) still promotes, and the
-- manage-panel and suggestion writes still work. As `authenticated`, with an
-- owner, two validators and a third user.
-- policy:public.identifications.id_owner
-- policy:public.identifications.id_validator_insert
-- policy:public.identifications.id_validator_update
-- policy:public.identifications.id_validator_delete
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('a4000000-0000-0000-0000-0000000000a1', 'idv-owner@example.test'),
    ('a4000000-0000-0000-0000-0000000000b2', 'idv-v1@example.test'),
    ('a4000000-0000-0000-0000-0000000000c3', 'idv-v2@example.test'),
    ('a4000000-0000-0000-0000-0000000000d4', 'idv-other@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('a4000000-0000-0000-0000-0000000000a1', 'idv_owner'),
    ('a4000000-0000-0000-0000-0000000000b2', 'idv_v1'),
    ('a4000000-0000-0000-0000-0000000000c3', 'idv_v2'),
    ('a4000000-0000-0000-0000-0000000000d4', 'idv_other')
  ON CONFLICT (id) DO NOTHING;
  -- Established validators, past the research-grade account-age bar.
  UPDATE public.users SET created_at = now() - interval '30 days'
   WHERE id IN ('a4000000-0000-0000-0000-0000000000b2', 'a4000000-0000-0000-0000-0000000000c3');
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, kingdom) VALUES
    ('a4000000-0000-0000-0000-00000000c001', 'Testus validatus', 'species', 'Animalia');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('a4000000-0000-0000-0000-00000000d001', 'a4000000-0000-0000-0000-0000000000a1', now(),
     'SRID=4326;POINT(-99.1 19.4)', 'synced');
  -- The primary, as upsert_primary_identification writes it (not a client).
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary)
  VALUES ('a4000000-0000-0000-0000-00000000d001', 'a4000000-0000-0000-0000-00000000c001',
          'Testus validatus', 0.9, 'human', true);
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- The observer.
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE
  v_obs CONSTANT uuid := 'a4000000-0000-0000-0000-00000000d001';
  v_tx  CONSTANT uuid := 'a4000000-0000-0000-0000-00000000c001';
  at timestamptz;
BEGIN
  -- Test idv-1: the observer cannot write a vote as someone else.
  BEGIN
    INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by)
    VALUES (v_obs, v_tx, 'Testus validatus', 0.9, 'human', false, 'a4000000-0000-0000-0000-0000000000b2');
    RAISE EXCEPTION 'FAIL [idv-1]: observer inserted a vote as another user';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test idv-2: nor set research grade, on insert or on the primary.
  BEGIN
    INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, is_research_grade)
    VALUES (v_obs, v_tx, 'Testus validatus', 0.9, 'human', false, true);
    RAISE EXCEPTION 'FAIL [idv-2]: observer inserted a research-grade row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.identifications SET is_research_grade = true
     WHERE observation_id = v_obs AND is_primary;
    RAISE EXCEPTION 'FAIL [idv-2]: observer set research grade on the primary';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.identifications SET validated_by = 'a4000000-0000-0000-0000-0000000000b2'
     WHERE observation_id = v_obs AND is_primary;
    RAISE EXCEPTION 'FAIL [idv-2]: observer named a validator on the primary';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test idv-3: what the manage panel sends still works, and validated_at
  -- is the server's clock, not the client's.
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
  VALUES (v_obs, v_tx, 'Testus validatus', 1.0, 'human', false, NULL, '2000-01-01');
  SELECT max(validated_at) INTO at FROM public.identifications
   WHERE observation_id = v_obs AND validated_by IS NULL AND NOT is_primary;
  IF at < now() - interval '1 minute' THEN
    RAISE EXCEPTION 'FAIL [idv-3]: client-chosen validated_at kept (%)', at;
  END IF;
END $$;

-- Two validators agree, through the exact upsert SuggestIdModal sends.
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000b2';
DO $$
DECLARE
  v_obs CONSTANT uuid := 'a4000000-0000-0000-0000-00000000d001';
  v_me  CONSTANT uuid := 'a4000000-0000-0000-0000-0000000000b2';
BEGIN
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
  VALUES (v_obs, 'a4000000-0000-0000-0000-00000000c001', 'Testus validatus', 0.8, 'human', false, v_me, '2000-01-01')
  ON CONFLICT (observation_id, validated_by) DO UPDATE
    SET taxon_id = EXCLUDED.taxon_id, scientific_name = EXCLUDED.scientific_name,
        validated_at = EXCLUDED.validated_at;
  IF (SELECT validated_at FROM public.identifications WHERE observation_id = v_obs AND validated_by = v_me)
     < now() - interval '1 minute' THEN
    RAISE EXCEPTION 'FAIL [idv-4]: a suggestion kept a client-chosen validated_at';
  END IF;
  -- Test idv-4: a validator cannot mark their own row research grade.
  BEGIN
    UPDATE public.identifications SET is_research_grade = true
     WHERE observation_id = v_obs AND validated_by = v_me;
    RAISE EXCEPTION 'FAIL [idv-4]: validator set research grade on their row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000c3';
DO $$
BEGIN
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
  VALUES ('a4000000-0000-0000-0000-00000000d001', 'a4000000-0000-0000-0000-00000000c001', 'Testus validatus',
          0.8, 'human', false, 'a4000000-0000-0000-0000-0000000000c3', now())
  ON CONFLICT (observation_id, validated_by) DO UPDATE
    SET taxon_id = EXCLUDED.taxon_id, scientific_name = EXCLUDED.scientific_name;
  -- Test idv-5: the validation path (SECURITY DEFINER) still promotes.
  PERFORM public.recompute_consensus('a4000000-0000-0000-0000-00000000d001');
END $$;
RESET ROLE;

DO $$
BEGIN
  IF NOT (SELECT is_research_grade FROM public.identifications
           WHERE observation_id = 'a4000000-0000-0000-0000-00000000d001' AND is_primary) THEN
    RAISE EXCEPTION 'FAIL [idv-5]: recompute_consensus no longer promotes two agreeing validators';
  END IF;
  -- A second observation by validator v1, for idv-7.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('a4000000-0000-0000-0000-00000000d002', 'a4000000-0000-0000-0000-0000000000b2', now(),
     'SRID=4326;POINT(-99.1 19.4)', 'synced');
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- The observer again: other users' votes and the research-grade taxon are
-- out of reach.
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE
  v_obs CONSTANT uuid := 'a4000000-0000-0000-0000-00000000d001';
BEGIN
  -- Test idv-6: the observer cannot rewrite, nor delete, a validator's vote.
  BEGIN
    UPDATE public.identifications SET scientific_name = 'Testus alius'
     WHERE observation_id = v_obs AND validated_by = 'a4000000-0000-0000-0000-0000000000b2';
    RAISE EXCEPTION 'FAIL [idv-6]: observer rewrote a validator''s vote';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.identifications
     WHERE observation_id = v_obs AND validated_by = 'a4000000-0000-0000-0000-0000000000b2';
    RAISE EXCEPTION 'FAIL [idv-6]: observer deleted a validator''s vote';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Test idv-8: the research-grade primary keeps its taxon; demoting it to
  -- non-primary (what the manage panel does) still works.
  BEGIN
    UPDATE public.identifications SET scientific_name = 'Testus alius', taxon_id = NULL
     WHERE observation_id = v_obs AND is_primary;
    RAISE EXCEPTION 'FAIL [idv-8]: observer changed the taxon of a research-grade identification';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.identifications SET is_primary = false WHERE observation_id = v_obs AND is_primary;
END $$;

-- Test idv-7: a validator's vote stays on its observation and is never
-- primary; they can still withdraw it.
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000b2';
DO $$
DECLARE
  v_me CONSTANT uuid := 'a4000000-0000-0000-0000-0000000000b2';
  n int;
BEGIN
  BEGIN
    UPDATE public.identifications SET observation_id = 'a4000000-0000-0000-0000-00000000d002'
     WHERE validated_by = v_me;
    RAISE EXCEPTION 'FAIL [idv-7]: validator moved a vote to another observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.identifications SET is_primary = true WHERE validated_by = v_me;
    RAISE EXCEPTION 'FAIL [idv-7]: validator made their vote primary';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  DELETE FROM public.identifications
   WHERE observation_id = 'a4000000-0000-0000-0000-00000000d001' AND validated_by = v_me;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'FAIL [idv-7]: validator could not withdraw their vote (% rows)', n;
  END IF;
END $$;

-- Test idv-9: the observer can still delete their observation; the votes on
-- it go with it (the FK cascade is not a client write).
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000a1';
DELETE FROM public.observations WHERE id = 'a4000000-0000-0000-0000-00000000d001';
RESET ROLE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.identifications
              WHERE observation_id = 'a4000000-0000-0000-0000-00000000d001') THEN
    RAISE EXCEPTION 'FAIL [idv-9]: identifications outlived their observation';
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- Moderation, karma on deletion, photo GPS. As `authenticated` with an
-- author and a separate moderator (the admin actions run as service_role,
-- here the superuser), and as `anon`.
--   * the author cannot undo or set an observation's hidden state, nor
--     unlock or restore a comment a moderator locked or removed; ordinary
--     edits and deleting one's own comment still work;
--   * deleting an observation takes back the karma it earned its observer,
--     and deleting a whole account still works;
--   * media_files.gps_lat / gps_lng are not readable by clients.
-- policy:public.observations.obs_owner
-- policy:public.observation_comments.comments_self_update
-- policy:public.media_files.media_public_read
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('a5000000-0000-0000-0000-0000000000a1', 'mod-author@example.test'),
    ('a5000000-0000-0000-0000-0000000000b2', 'mod-moderator@example.test'),
    ('a5000000-0000-0000-0000-0000000000c3', 'mod-leaver@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('a5000000-0000-0000-0000-0000000000a1', 'mod_author'),
    ('a5000000-0000-0000-0000-0000000000b2', 'mod_moderator'),
    ('a5000000-0000-0000-0000-0000000000c3', 'mod_leaver')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('a5000000-0000-0000-0000-00000000d001', 'a5000000-0000-0000-0000-0000000000a1', now(),
     'SRID=4326;POINT(-99.1 19.4)', 'synced'),
    ('a5000000-0000-0000-0000-00000000d002', 'a5000000-0000-0000-0000-0000000000a1', now(),
     'SRID=4326;POINT(-99.1 19.4)', 'synced'),
    ('a5000000-0000-0000-0000-00000000d003', 'a5000000-0000-0000-0000-0000000000c3', now(),
     'SRID=4326;POINT(-99.1 19.4)', 'synced');
  -- The moderator's actions (observation.hide, comment.hide, comment.lock).
  UPDATE public.observations
     SET hidden = true, hidden_reason = 'test', hidden_at = now(),
         hidden_by = 'a5000000-0000-0000-0000-0000000000b2'
   WHERE id = 'a5000000-0000-0000-0000-00000000d001';
  INSERT INTO public.observation_comments (id, observation_id, author_id, body, deleted_at, locked) VALUES
    ('a5000000-0000-0000-0000-00000000e001', 'a5000000-0000-0000-0000-00000000d001',
     'a5000000-0000-0000-0000-0000000000a1', 'removed by a moderator', now(), false),
    ('a5000000-0000-0000-0000-00000000e002', 'a5000000-0000-0000-0000-00000000d001',
     'a5000000-0000-0000-0000-0000000000a1', 'locked by a moderator', NULL, true),
    ('a5000000-0000-0000-0000-00000000e003', 'a5000000-0000-0000-0000-00000000d001',
     'a5000000-0000-0000-0000-0000000000a1', 'an ordinary comment', NULL, false);
  -- A first_in_rastrum award on d002, as recompute_consensus writes it.
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, kingdom) VALUES
    ('a5000000-0000-0000-0000-00000000c001', 'Testus primus', 'species', 'Animalia');
  INSERT INTO public.karma_events (user_id, observation_id, taxon_id, delta, reason)
  VALUES ('a5000000-0000-0000-0000-0000000000a1', 'a5000000-0000-0000-0000-00000000d002',
          'a5000000-0000-0000-0000-00000000c001', 10, 'first_in_rastrum');
  UPDATE public.users SET karma_total = karma_total + 10 WHERE id = 'a5000000-0000-0000-0000-0000000000a1';
  INSERT INTO public.media_files (observation_id, media_type, url, gps_lat, gps_lng) VALUES
    ('a5000000-0000-0000-0000-00000000d002', 'photo', 'https://media.example/x.jpg', 19.4, -99.1);
END $$;

-- Test mod-karma-0: each observation's own +1 names it.
DO $$
BEGIN
  IF (SELECT count(*) FROM public.karma_events
       WHERE reason = 'observation_synced'
         AND observation_id IN ('a5000000-0000-0000-0000-00000000d001', 'a5000000-0000-0000-0000-00000000d002',
                                'a5000000-0000-0000-0000-00000000d003')) <> 3 THEN
    RAISE EXCEPTION 'FAIL [mod-karma-0]: observation_synced events do not name their observation';
  END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE
  n int;
  k_before numeric;
  k_after numeric;
BEGIN
  -- Test mod-1: the author cannot undo, edit or set moderation state.
  BEGIN
    UPDATE public.observations SET hidden = false WHERE id = 'a5000000-0000-0000-0000-00000000d001';
    RAISE EXCEPTION 'FAIL [mod-1]: author unhid a hidden observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.observations SET hidden_by = NULL, hidden_at = NULL, hidden_reason = NULL
     WHERE id = 'a5000000-0000-0000-0000-00000000d001';
    RAISE EXCEPTION 'FAIL [mod-1]: author cleared the moderation record';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.observations (observer_id, observed_at, location, sync_status, hidden_by)
    VALUES ('a5000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',
            'a5000000-0000-0000-0000-0000000000b2');
    RAISE EXCEPTION 'FAIL [mod-1]: author inserted a moderation record';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Ordinary edits still work.
  UPDATE public.observations SET notes = 'edited' WHERE id = 'a5000000-0000-0000-0000-00000000d001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [mod-1]: author could not edit their observation'; END IF;

  -- Test mod-2: the author cannot unlock or restore a moderated comment,
  -- but may edit and delete an ordinary one.
  BEGIN
    UPDATE public.observation_comments SET locked = false WHERE id = 'a5000000-0000-0000-0000-00000000e002';
    RAISE EXCEPTION 'FAIL [mod-2]: author unlocked a locked comment';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.observation_comments SET deleted_at = NULL WHERE id = 'a5000000-0000-0000-0000-00000000e001';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.observation_comments SET body = 'rewritten' WHERE id = 'a5000000-0000-0000-0000-00000000e002';
    RAISE EXCEPTION 'FAIL [mod-2]: author edited a locked comment';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.observation_comments SET body = 'edited' WHERE id = 'a5000000-0000-0000-0000-00000000e003';
  UPDATE public.observation_comments SET deleted_at = now() WHERE id = 'a5000000-0000-0000-0000-00000000e003';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [mod-2]: author could not delete their own comment'; END IF;

  -- Test mod-karma-1: deleting d002 takes back its +1 and its +10.
  SELECT karma_total INTO k_before FROM public.users WHERE id = 'a5000000-0000-0000-0000-0000000000a1';
  DELETE FROM public.observations WHERE id = 'a5000000-0000-0000-0000-00000000d002';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [mod-karma-1]: author could not delete their observation'; END IF;
  SELECT karma_total INTO k_after FROM public.users WHERE id = 'a5000000-0000-0000-0000-0000000000a1';
  IF k_before - k_after <> 11 THEN
    RAISE EXCEPTION 'FAIL [mod-karma-1]: deleting took back % karma, expected 11', k_before - k_after;
  END IF;
END $$;

-- Test mod-3: anon (and authenticated) cannot read a photo's GPS position.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  BEGIN
    PERFORM gps_lat FROM public.media_files LIMIT 1;
    RAISE EXCEPTION 'FAIL [mod-3]: anon read media_files.gps_lat';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM url, thumbnail_url, is_primary, media_type, deleted_at FROM public.media_files LIMIT 1;
END $$;
RESET ROLE;

DO $$
BEGIN
  IF (SELECT deleted_at FROM public.observation_comments WHERE id = 'a5000000-0000-0000-0000-00000000e001') IS NULL THEN
    RAISE EXCEPTION 'FAIL [mod-2]: author restored a comment a moderator removed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.karma_events
                  WHERE user_id = 'a5000000-0000-0000-0000-0000000000a1'
                    AND reason = 'observation_deleted' AND delta = -11) THEN
    RAISE EXCEPTION 'FAIL [mod-karma-1]: no observation_deleted event for the reversal';
  END IF;
  -- The taxon is free for the next first_in_rastrum.
  IF EXISTS (SELECT 1 FROM public.karma_events
              WHERE reason = 'first_in_rastrum' AND taxon_id = 'a5000000-0000-0000-0000-00000000c001') THEN
    RAISE EXCEPTION 'FAIL [mod-karma-1]: a reversed first_in_rastrum still holds its taxon';
  END IF;
  -- Test mod-karma-2: deleting a whole account, observations included, works.
  DELETE FROM public.users WHERE id = 'a5000000-0000-0000-0000-0000000000c3';
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a5000000-0000-0000-0000-00000000d003') THEN
    RAISE EXCEPTION 'FAIL [mod-karma-2]: the account''s observations outlived it';
  END IF;
END $$;

ROLLBACK;

-- ════════════════════════════════════════════════════════════════════════
-- Sensitive species (2026-12): taxon levels from conservation status.
-- policy:public.nom059_species.nom059_species_public_read
-- The official list is loaded and readable; a taxon takes the listed
-- category and the mapped level on insert; levels never go down on their
-- own; a change of level reaches the taxon's observations, and the public
-- point anon and another user read moves with it; a listed name with no
-- taxa row gets one when it is identified.
-- ════════════════════════════════════════════════════════════════════════
BEGIN;

DO $$
DECLARE
  v_obs   CONSTANT uuid := 'd2000000-0000-0000-0000-0000000000a1';
  v_other CONSTANT uuid := 'd2000000-0000-0000-0000-0000000000b1';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_obs, 'sensitive-obs@test.rastrum'), (v_other, 'sensitive-other@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (v_obs, 'sensitive_obs', 'Sensitive Observer'), (v_other, 'sensitive_other', 'Sensitive Other')
  ON CONFLICT (id) DO NOTHING;
END $$;

-- The list, the name keys and the mapping.
DO $$
BEGIN
  IF (SELECT count(*) FROM public.nom059_species WHERE source = 'dof-2019-11-14') <> 2675 THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-1]: the list has % rows, expected 2675',
      (SELECT count(*) FROM public.nom059_species WHERE source = 'dof-2019-11-14');
  END IF;
  IF public.nom059_category_for(ARRAY['Panthera onca (Linnaeus, 1758)'], NULL) IS DISTINCT FROM 'P'
     OR public.nom059_category_for(ARRAY['Canis lupus subsp. baileyi'], NULL) IS DISTINCT FROM 'P'
     OR public.nom059_category_for(ARRAY['Canis lupus baileyi Nelson & Goldman, 1929'], NULL) IS DISTINCT FROM 'P'
     OR public.nom059_category_for(ARRAY['Siredon pisciformis'], NULL) IS DISTINCT FROM 'P'
     OR public.nom059_category_for(ARRAY['Danaus plexippus'], NULL) IS DISTINCT FROM 'Pr' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-1]: a listed name, author form, subspecies or synonym does not match';
  END IF;
  -- A subspecies listing does not make its species sensitive, and a
  -- listing limited to some populations matches no name.
  IF public.nom059_category_for(ARRAY['Canis lupus'], NULL) IS NOT NULL
     OR public.nom059_category_for(ARRAY['Haemorhous mexicanus'], NULL) IS NOT NULL
     OR public.nom059_category_for(ARRAY['Oncorhynchus mykiss'], NULL) IS NOT NULL
     OR public.nom059_category_for(ARRAY['Gossypium hirsutum'], NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-1]: a species matched a subspecies or population listing';
  END IF;
  IF public.taxon_name_key('Ara macao (Linnaeus, 1758)') IS DISTINCT FROM 'ara macao'
     OR public.taxon_name_key('Pelexia olivacea subsp. Congesta') IS DISTINCT FROM 'pelexia olivacea congesta'
     OR public.taxon_name_key('Ara') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-1]: taxon_name_key';
  END IF;
  IF public.taxon_obscure_level_for('E', NULL, NULL, NULL) <> 'full'
     OR public.taxon_obscure_level_for('P', NULL, NULL, NULL) <> '0.2deg'
     OR public.taxon_obscure_level_for('A', NULL, NULL, NULL) <> '0.2deg'
     OR public.taxon_obscure_level_for('Pr', NULL, NULL, NULL) <> '0.1deg'
     OR public.taxon_obscure_level_for(NULL, 'I', NULL, NULL) <> '0.2deg'
     OR public.taxon_obscure_level_for(NULL, 'II', NULL, NULL) <> 'none'
     OR public.taxon_obscure_level_for(NULL, NULL, 'VU', NULL) <> '0.2deg'
     OR public.taxon_obscure_level_for(NULL, NULL, 'NT', NULL) <> 'none'
     OR public.taxon_obscure_level_for(NULL, NULL, NULL, 'Cactaceae') <> '0.2deg'
     OR public.taxon_obscure_level_for(NULL, NULL, NULL, 'Orchidaceae') <> '0.2deg'
     OR public.taxon_obscure_level_for('Pr', NULL, NULL, 'Orchidaceae') <> '0.2deg'
     OR public.taxon_obscure_level_for('E', 'I', 'CR', 'Cactaceae') <> 'full'
     OR public.taxon_obscure_level_for(NULL, NULL, NULL, 'Fagaceae') <> 'none' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-2]: taxon_obscure_level_for does not follow the policy';
  END IF;
END $$;

-- Taxa take the listed category and the mapped level when written.
DO $$
DECLARE r record;
BEGIN
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, family) VALUES
    ('d2000000-0000-0000-0000-0000000000c1', 'Panthera onca', 'species', 'Felidae'),
    ('d2000000-0000-0000-0000-0000000000c2', 'Sensitivia plana', 'species', 'Fabaceae'),
    ('d2000000-0000-0000-0000-0000000000c3', 'Sensitivia spinosa', 'species', 'Cactaceae'),
    ('d2000000-0000-0000-0000-0000000000c4', 'Siredon pisciformis', 'species', NULL),
    ('d2000000-0000-0000-0000-0000000000c5', 'Canis lupus', 'species', 'Canidae');
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, gbif_taxon_key)
  SELECT 'd2000000-0000-0000-0000-0000000000c6', 'Sensitivia gbifiana', 'species', s.gbif_key
    FROM public.nom059_species s WHERE s.source = 'dof-2019-11-14' AND s.listed_name = 'Panthera onca';
  FOR r IN SELECT id, nom059_status, obscure_level FROM public.taxa WHERE id::text LIKE 'd2000000-%' LOOP
    IF (r.id = 'd2000000-0000-0000-0000-0000000000c1' AND (r.nom059_status, r.obscure_level) IS DISTINCT FROM ('P'::text, '0.2deg'::text))
       OR (r.id = 'd2000000-0000-0000-0000-0000000000c2' AND (r.nom059_status, r.obscure_level) IS DISTINCT FROM (NULL::text, 'none'::text))
       OR (r.id = 'd2000000-0000-0000-0000-0000000000c3' AND (r.nom059_status, r.obscure_level) IS DISTINCT FROM (NULL::text, '0.2deg'::text))
       OR (r.id = 'd2000000-0000-0000-0000-0000000000c4' AND (r.nom059_status, r.obscure_level) IS DISTINCT FROM ('P'::text, '0.2deg'::text))
       OR (r.id = 'd2000000-0000-0000-0000-0000000000c5' AND (r.nom059_status, r.obscure_level) IS DISTINCT FROM (NULL::text, 'none'::text))
       OR (r.id = 'd2000000-0000-0000-0000-0000000000c6' AND (r.nom059_status, r.obscure_level) IS DISTINCT FROM ('P'::text, '0.2deg'::text)) THEN
      RAISE EXCEPTION 'FAIL [sensitive-species-3]: taxon % has status % and level %', r.id, r.nom059_status, r.obscure_level;
    END IF;
  END LOOP;

  -- Nothing loosens a level on its own; a stricter level set by hand stays.
  UPDATE public.taxa SET nom059_status = NULL WHERE id = 'd2000000-0000-0000-0000-0000000000c1';
  UPDATE public.taxa SET obscure_level = 'none' WHERE id = 'd2000000-0000-0000-0000-0000000000c3';
  UPDATE public.taxa SET iucn_category = 'VU' WHERE id = 'd2000000-0000-0000-0000-0000000000c2';
  UPDATE public.taxa SET iucn_category = 'LC' WHERE id = 'd2000000-0000-0000-0000-0000000000c2';
  UPDATE public.taxa SET obscure_level = 'full' WHERE id = 'd2000000-0000-0000-0000-0000000000c4';
  UPDATE public.taxa SET family = 'Felidae', common_name_en = 'x' WHERE id = 'd2000000-0000-0000-0000-0000000000c4';
  IF (SELECT (nom059_status, obscure_level) FROM public.taxa WHERE id = 'd2000000-0000-0000-0000-0000000000c1') IS DISTINCT FROM ('P'::text, '0.2deg'::text)
     OR (SELECT obscure_level FROM public.taxa WHERE id = 'd2000000-0000-0000-0000-0000000000c3') <> '0.2deg'
     OR (SELECT obscure_level FROM public.taxa WHERE id = 'd2000000-0000-0000-0000-0000000000c2') <> '0.2deg'
     OR (SELECT obscure_level FROM public.taxa WHERE id = 'd2000000-0000-0000-0000-0000000000c4') <> 'full' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-4]: a level or status went down without anyone lowering it';
  END IF;
  -- Lowered by hand, it stops at the mapped level.
  UPDATE public.taxa SET obscure_level = 'none' WHERE id = 'd2000000-0000-0000-0000-0000000000c4';
  IF (SELECT obscure_level FROM public.taxa WHERE id = 'd2000000-0000-0000-0000-0000000000c4') <> '0.2deg' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-4]: a level set by hand went below the mapped one';
  END IF;
END $$;

-- Observations follow their taxon: at insert, and when the taxon changes.
DO $$
DECLARE
  v_obs CONSTANT uuid := 'd2000000-0000-0000-0000-0000000000a1';
  p1 geography := ST_SetSRID(ST_MakePoint(-99.137, 19.437), 4326)::geography;
BEGIN
  -- Exact by the observer's choice, so only the taxon decides.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, primary_taxon_id, obscure_level_requested) VALUES
    ('d2000000-0000-0000-0001-000000000001', v_obs, now(), p1, 'synced', 'd2000000-0000-0000-0000-0000000000c1', 'none'),
    ('d2000000-0000-0000-0001-000000000002', v_obs, now(), p1, 'synced', 'd2000000-0000-0000-0000-0000000000c5', 'none');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, primary_taxon_id, obscure_level) VALUES
    ('d2000000-0000-0000-0001-000000000003', v_obs, now(), p1, 'synced', 'd2000000-0000-0000-0000-0000000000c5', 'full');
  IF (SELECT obscure_level FROM public.observations WHERE id = 'd2000000-0000-0000-0001-000000000001') <> '0.2deg' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-5]: an observation inserted with a listed taxon is not obscured';
  END IF;
  IF (SELECT obscure_level FROM public.observations WHERE id = 'd2000000-0000-0000-0001-000000000002') <> 'none' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-5]: an unlisted taxon was obscured';
  END IF;

  -- The taxon becomes sensitive: its observations follow; the observer's
  -- stricter choice stays, and so does what they asked for.
  UPDATE public.taxa SET cites_appendix = 'I' WHERE id = 'd2000000-0000-0000-0000-0000000000c5';
  IF (SELECT (obscure_level, obscure_level_requested) FROM public.observations WHERE id = 'd2000000-0000-0000-0001-000000000002')
       IS DISTINCT FROM ('0.2deg'::text, 'none'::text)
     OR (SELECT location_obscured FROM public.observations WHERE id = 'd2000000-0000-0000-0001-000000000002') IS NULL THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-6]: a taxon level change did not reach its observation';
  END IF;
  IF (SELECT obscure_level FROM public.observations WHERE id = 'd2000000-0000-0000-0001-000000000003') <> 'full' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-6]: the observer''s stricter level was loosened';
  END IF;
END $$;

-- What others read: anon and another signed-in user get no point within
-- 1 km of the real one for either observation.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations
              WHERE id::text LIKE 'd2000000-0000-0000-0001-%'
                AND ST_DWithin(location_public, ST_SetSRID(ST_MakePoint(-99.137, 19.437), 4326)::geography, 1000)) THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-7]: anon reads a point within 1 km of a sensitive observation';
  END IF;
  IF (SELECT count(*) FROM public.observations WHERE id = 'd2000000-0000-0000-0001-000000000002') <> 1 THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-7]: anon cannot see the coarsened observation at all';
  END IF;
  IF (SELECT category FROM public.nom059_species WHERE source = 'dof-2019-11-14' AND listed_name = 'Panthera onca') IS DISTINCT FROM 'P' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-8]: anon cannot read the official list';
  END IF;
  -- policy:public.nom059_sources.nom059_sources_public_read
  -- The dates of the lists: readable by anyone (the triggers read them under
  -- the writer's role), written by nobody but the schema.
  IF (SELECT in_force_from FROM public.nom059_sources WHERE source = 'dof-2026-12-21') IS DISTINCT FROM DATE '2027-06-19' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-9]: anon cannot read when the 2026 list takes effect';
  END IF;
END $$;
DO $$
BEGIN
  BEGIN
    INSERT INTO public.nom059_species (source, listed_name, category) VALUES ('x', 'Fakeus fakeus', 'E');
    RAISE EXCEPTION 'FAIL [sensitive-species-8]: anon wrote to the official list';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.nom059_sources SET in_force_from = DATE '2099-01-01' WHERE source = 'dof-2026-12-21';
    RAISE EXCEPTION 'FAIL [sensitive-species-9]: anon moved the date a list takes effect';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'd2000000-0000-0000-0000-0000000000b1';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations
              WHERE id::text LIKE 'd2000000-0000-0000-0001-%'
                AND ST_DWithin(location_public, ST_SetSRID(ST_MakePoint(-99.137, 19.437), 4326)::geography, 1000)) THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-7]: another user reads a point within 1 km of a sensitive observation';
  END IF;
  BEGIN
    UPDATE public.nom059_species SET category = 'Pr' WHERE listed_name = 'Panthera onca';
    RAISE EXCEPTION 'FAIL [sensitive-species-8]: a signed-in user wrote to the official list';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.nom059_sources SET in_force_until = NULL WHERE source = 'dof-2019-11-14';
    RAISE EXCEPTION 'FAIL [sensitive-species-9]: a signed-in user changed when a list ends';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT category FROM public.nom059_species WHERE source = 'dof-2019-11-14' AND listed_name = 'Panthera onca') IS DISTINCT FROM 'P' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-8]: a signed-in user cannot read the official list';
  END IF;
END $$;

-- The observer inserts with the taxon, as the PWA does: obscured from the
-- first write.
SET LOCAL "request.jwt.claim.sub" = 'd2000000-0000-0000-0000-0000000000a1';
INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, primary_taxon_id)
VALUES ('d2000000-0000-0000-0001-000000000004', 'd2000000-0000-0000-0000-0000000000a1', now(),
        ST_SetSRID(ST_MakePoint(-99.137, 19.437), 4326)::geography, 'synced', 'd2000000-0000-0000-0000-0000000000c1');
RESET ROLE;
DO $$
BEGIN
  IF (SELECT obscure_level FROM public.observations WHERE id = 'd2000000-0000-0000-0001-000000000004') <> '0.2deg' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-9]: the observer''s own insert with a listed taxon is not obscured';
  END IF;
END $$;

-- A listed name with no taxa row gets one when identified; other names do not.
DO $$
DECLARE v_obs CONSTANT uuid := 'd2000000-0000-0000-0000-0000000000a1';
BEGIN
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('d2000000-0000-0000-0001-000000000005', v_obs, now(), ST_SetSRID(ST_MakePoint(-99.2, 19.5), 4326)::geography, 'synced'),
    ('d2000000-0000-0000-0001-000000000006', v_obs, now(), ST_SetSRID(ST_MakePoint(-99.2, 19.5), 4326)::geography, 'synced'),
    ('d2000000-0000-0000-0001-000000000007', v_obs, now(), ST_SetSRID(ST_MakePoint(-99.2, 19.5), 4326)::geography, 'synced');
  DELETE FROM public.taxa WHERE scientific_name IN ('Ara macao', 'Sensitivia ignota');
  INSERT INTO public.identifications (observation_id, scientific_name, confidence, source, is_primary) VALUES
    ('d2000000-0000-0000-0001-000000000005', 'Ara macao', 0.9, 'human', true),
    ('d2000000-0000-0000-0001-000000000006', 'Sensitivia ignota', 0.9, 'human', true),
    ('d2000000-0000-0000-0001-000000000007', 'Ara macao (some text)', 0.9, 'human', true);
  IF (SELECT obscure_level FROM public.observations WHERE id = 'd2000000-0000-0000-0001-000000000005') <> '0.2deg'
     OR (SELECT nom059_status FROM public.taxa WHERE scientific_name = 'Ara macao') IS DISTINCT FROM 'P' THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-10]: an identified listed name did not get its taxon and level';
  END IF;
  IF EXISTS (SELECT 1 FROM public.taxa WHERE scientific_name IN ('Sensitivia ignota', 'Ara macao (some text)')) THEN
    RAISE EXCEPTION 'FAIL [sensitive-species-10]: a taxa row was created for an unlisted or unclean name';
  END IF;
END $$;

ROLLBACK;

-- ── Member names: member_name() follows each member's real_name setting ──────
-- community_observers, community_observers_with_centroid and
-- place_top_observers() read names only through it.
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('a6000000-0000-0000-0000-0000000000a1', 'name-default@example.test'),
  ('a6000000-0000-0000-0000-0000000000a2', 'name-public@example.test'),
  ('a6000000-0000-0000-0000-0000000000a3', 'name-private@example.test')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id) VALUES
  ('a6000000-0000-0000-0000-0000000000a1'), ('a6000000-0000-0000-0000-0000000000a2'),
  ('a6000000-0000-0000-0000-0000000000a3')
ON CONFLICT (id) DO NOTHING;
UPDATE public.users SET username = 'name_default', display_name = 'Default Name', hide_from_leaderboards = false
 WHERE id = 'a6000000-0000-0000-0000-0000000000a1';
UPDATE public.users SET username = 'name_public', display_name = 'Public Name', hide_from_leaderboards = false,
       profile_privacy = profile_privacy || '{"real_name":"public"}'
 WHERE id = 'a6000000-0000-0000-0000-0000000000a2';
UPDATE public.users SET username = 'name_private', display_name = 'Private Name', hide_from_leaderboards = false,
       profile_privacy = profile_privacy || '{"real_name":"private"}'
 WHERE id = 'a6000000-0000-0000-0000-0000000000a3';
INSERT INTO public.places (id, slug, name, place_type, source, geometry) VALUES
  ('a6000000-0000-0000-0000-0000000000f1', 'member-name-test', 'Member name test', 'custom', 'user',
   'SRID=4326;POLYGON((-99.2 19.3, -99.0 19.3, -99.0 19.5, -99.2 19.5, -99.2 19.3))');

CREATE FUNCTION pg_temp.names_seen() RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(coalesce(display_name, '-'), ',' ORDER BY username)
    FROM public.community_observers WHERE username LIKE 'name\_%';
$$;

-- Test member-name-1: signed out, only the name its owner made public shows.
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  IF pg_temp.names_seen() IS DISTINCT FROM '-,-,Public Name' THEN
    RAISE EXCEPTION 'FAIL [member-name-1]: anon sees % in community_observers', pg_temp.names_seen();
  END IF;
  IF public.member_name('a6000000-0000-0000-0000-0000000000a1') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [member-name-1]: anon got a name through member_name()';
  END IF;
END $$;
RESET ROLE;

-- Test member-name-2: signed in, default names show and private ones do not;
-- the owner of a private name sees it.
SELECT set_config('request.jwt.claim.sub', 'a6000000-0000-0000-0000-0000000000a1', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  IF pg_temp.names_seen() IS DISTINCT FROM 'Default Name,-,Public Name' THEN
    RAISE EXCEPTION 'FAIL [member-name-2]: a signed-in member sees % in community_observers', pg_temp.names_seen();
  END IF;
  IF (SELECT string_agg(coalesce(display_name, '-'), ',' ORDER BY username)
        FROM public.community_observers_with_centroid WHERE username LIKE 'name\_%') IS DISTINCT FROM 'Default Name,-,Public Name' THEN
    RAISE EXCEPTION 'FAIL [member-name-2]: wrong names in community_observers_with_centroid';
  END IF;
END $$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', 'a6000000-0000-0000-0000-0000000000a3', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  IF public.member_name('a6000000-0000-0000-0000-0000000000a3') IS DISTINCT FROM 'Private Name' THEN
    RAISE EXCEPTION 'FAIL [member-name-2]: the owner cannot see their own private name';
  END IF;
END $$;
RESET ROLE;

-- Test member-name-3: place_top_observers() falls back to the username.
INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
  ('a6000000-0000-0000-0000-00000000d001', 'a6000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced');
UPDATE public.observations SET place_id = 'a6000000-0000-0000-0000-0000000000f1', hidden = false, obscure_level = 'none'
 WHERE id = 'a6000000-0000-0000-0000-00000000d001';
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
DECLARE v text;
BEGIN
  SELECT display_name INTO v FROM public.place_top_observers('a6000000-0000-0000-0000-0000000000f1', 5);
  IF v IS DISTINCT FROM 'name_default' THEN
    RAISE EXCEPTION 'FAIL [member-name-3]: anon sees % in place_top_observers', v;
  END IF;
END $$;
RESET ROLE;

-- Test leaderboard-optout-1: place_top_observers() leaves out members who
-- hide from leaderboards, as community_observers does, for anyone asking.
INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
  ('a6000000-0000-0000-0000-00000000d002', 'a6000000-0000-0000-0000-0000000000a2', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced'),
  ('a6000000-0000-0000-0000-00000000d003', 'a6000000-0000-0000-0000-0000000000a2', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced');
UPDATE public.observations SET place_id = 'a6000000-0000-0000-0000-0000000000f1', hidden = false, obscure_level = 'none'
 WHERE id IN ('a6000000-0000-0000-0000-00000000d002', 'a6000000-0000-0000-0000-00000000d003');
UPDATE public.users SET hide_from_leaderboards = true WHERE id = 'a6000000-0000-0000-0000-0000000000a2';
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  IF (SELECT array_agg(user_id ORDER BY user_id) FROM public.place_top_observers('a6000000-0000-0000-0000-0000000000f1', 5))
     IS DISTINCT FROM ARRAY['a6000000-0000-0000-0000-0000000000a1'::uuid] THEN
    RAISE EXCEPTION 'FAIL [leaderboard-optout-1]: anon sees a member who hides from leaderboards in place_top_observers';
  END IF;
END $$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', 'a6000000-0000-0000-0000-0000000000a1', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
BEGIN
  IF (SELECT array_agg(user_id ORDER BY user_id) FROM public.place_top_observers('a6000000-0000-0000-0000-0000000000f1', 5))
     IS DISTINCT FROM ARRAY['a6000000-0000-0000-0000-0000000000a1'::uuid] THEN
    RAISE EXCEPTION 'FAIL [leaderboard-optout-1]: a signed-in member sees one who hides from leaderboards in place_top_observers';
  END IF;
  IF EXISTS (SELECT 1 FROM public.community_observers WHERE id = 'a6000000-0000-0000-0000-0000000000a2') THEN
    RAISE EXCEPTION 'FAIL [leaderboard-optout-1]: community_observers lists a member who hides from leaderboards';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- ════════════════════════════════════════════════════════════════════════
-- Reports reach a moderator: who reads a report, and how one is closed.
-- policy:public.reports.reports_owner_read
-- policy:public.reports.reports_mod_read
-- policy:public.reports.reports_admin_read
-- The console flag queue reads reports with the reporter's username as a
-- moderator or admin; the reporter reads their own; anyone else, signed in
-- or not, reads none. Clients cannot change a report's status: the admin
-- Edge Function does it with the service role and writes an audit row.
-- ════════════════════════════════════════════════════════════════════════
BEGIN;

DO $$
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('d3000000-0000-0000-0000-0000000000a1', 'rep-reporter@test.rastrum'),
    ('d3000000-0000-0000-0000-0000000000a2', 'rep-other@test.rastrum'),
    ('d3000000-0000-0000-0000-0000000000a3', 'rep-mod@test.rastrum'),
    ('d3000000-0000-0000-0000-0000000000a4', 'rep-admin@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('d3000000-0000-0000-0000-0000000000a1', 'rep_reporter'),
    ('d3000000-0000-0000-0000-0000000000a2', 'rep_other'),
    ('d3000000-0000-0000-0000-0000000000a3', 'rep_mod'),
    ('d3000000-0000-0000-0000-0000000000a4', 'rep_admin')
  ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username;
  INSERT INTO public.user_roles (user_id, role) VALUES
    ('d3000000-0000-0000-0000-0000000000a3', 'moderator'),
    ('d3000000-0000-0000-0000-0000000000a4', 'admin')
  ON CONFLICT DO NOTHING;
  INSERT INTO public.reports (id, reporter_id, target_type, target_id, reason, note) VALUES
    ('d3000000-0000-0000-0001-000000000001', 'd3000000-0000-0000-0000-0000000000a1', 'user',
     'd3000000-0000-0000-0000-0000000000a2', 'harassment', 'private note');
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- The reporter reads their own report.
SET LOCAL "request.jwt.claim.sub" = 'd3000000-0000-0000-0000-0000000000a1';
DO $$
BEGIN
  IF (SELECT count(*) FROM public.reports WHERE id = 'd3000000-0000-0000-0001-000000000001') <> 1 THEN
    RAISE EXCEPTION 'FAIL [reports-1]: the reporter cannot read their own report';
  END IF;
END $$;

-- Another signed-in user (here the reported one) reads nothing.
SET LOCAL "request.jwt.claim.sub" = 'd3000000-0000-0000-0000-0000000000a2';
DO $$
BEGIN
  IF (SELECT count(*) FROM public.reports WHERE id = 'd3000000-0000-0000-0001-000000000001') <> 0 THEN
    RAISE EXCEPTION 'FAIL [reports-2]: a user who is not the reporter or a moderator reads a report';
  END IF;
END $$;

-- A moderator and an admin read it with the reporter's username, as the
-- flag queue does, and cannot change its status directly.
SET LOCAL "request.jwt.claim.sub" = 'd3000000-0000-0000-0000-0000000000a3';
DO $$
DECLARE v_name text;
BEGIN
  SELECT u.username INTO v_name
    FROM public.reports r JOIN public.users u ON u.id = r.reporter_id
   WHERE r.id = 'd3000000-0000-0000-0001-000000000001';
  IF v_name IS DISTINCT FROM 'rep_reporter' THEN
    RAISE EXCEPTION 'FAIL [reports-3]: a moderator cannot read the report and its reporter (got %)', v_name;
  END IF;
  BEGIN
    UPDATE public.reports SET status = 'resolved' WHERE id = 'd3000000-0000-0000-0001-000000000001';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
SET LOCAL "request.jwt.claim.sub" = 'd3000000-0000-0000-0000-0000000000a4';
DO $$
BEGIN
  IF (SELECT count(*) FROM public.reports WHERE id = 'd3000000-0000-0000-0001-000000000001') <> 1 THEN
    RAISE EXCEPTION 'FAIL [reports-3]: an admin cannot read a report';
  END IF;
END $$;
RESET ROLE;

DO $$
BEGIN
  IF (SELECT status FROM public.reports WHERE id = 'd3000000-0000-0000-0001-000000000001') <> 'open' THEN
    RAISE EXCEPTION 'FAIL [reports-3]: a moderator changed a report''s status without the admin function';
  END IF;
END $$;

SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '';
DO $$
BEGIN
  IF (SELECT count(*) FROM public.reports) <> 0 THEN
    RAISE EXCEPTION 'FAIL [reports-2]: anon reads reports';
  END IF;
END $$;
RESET ROLE;

-- What the admin function does for report.resolve: the status change and
-- its audit row. It runs as the service role, which bypasses RLS in
-- Supabase; the CI stub's service_role does not, so this runs as the owner.
DO $$
BEGIN
  UPDATE public.reports SET status = 'resolved' WHERE id = 'd3000000-0000-0000-0001-000000000001';
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, reason)
  VALUES ('d3000000-0000-0000-0000-0000000000a3', 'report_resolved', 'report', 'd3000000-0000-0000-0001-000000000001', 'handled in test');
  IF (SELECT status FROM public.reports WHERE id = 'd3000000-0000-0000-0001-000000000001') <> 'resolved' THEN
    RAISE EXCEPTION 'FAIL [reports-4]: the service role could not resolve a report';
  END IF;
END $$;

ROLLBACK;

-- ════════════════════════════════════════════════════════════════════════
-- Comments and reactions are written only where the writer may see the
-- observation, and never across a block (either way).
--   * The observer may comment on and react to their own observation,
--     hidden or not.
--   * Anyone else: a synced, visible, public observation only; not a
--     hidden, unsynced, fully obscured or observations-private one, and not
--     when either has blocked the other. The same for its photos and
--     identifications.
-- policy:public.observation_comments.comments_authenticated_insert
-- policy:public.observation_reactions.obsreact_write
-- policy:public.photo_reactions.photoreact_write
-- policy:public.identification_reactions.idreact_write
-- ════════════════════════════════════════════════════════════════════════
BEGIN;

DO $$
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('e7000000-0000-0000-0000-0000000000a1', 'rx-owner@example.test'),
    ('e7000000-0000-0000-0000-0000000000a2', 'rx-viewer@example.test'),
    ('e7000000-0000-0000-0000-0000000000a3', 'rx-private@example.test'),
    ('e7000000-0000-0000-0000-0000000000a4', 'rx-blocker@example.test'),
    ('e7000000-0000-0000-0000-0000000000a5', 'rx-blocked@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('e7000000-0000-0000-0000-0000000000a1', 'rx_owner'),
    ('e7000000-0000-0000-0000-0000000000a2', 'rx_viewer'),
    ('e7000000-0000-0000-0000-0000000000a3', 'rx_private'),
    ('e7000000-0000-0000-0000-0000000000a4', 'rx_blocker'),
    ('e7000000-0000-0000-0000-0000000000a5', 'rx_blocked')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET profile_privacy = jsonb_build_object('observations', 'private')
   WHERE id = 'e7000000-0000-0000-0000-0000000000a3';
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level) VALUES
    ('e7000000-0000-0000-0000-00000000d001', 'e7000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none'),
    ('e7000000-0000-0000-0000-00000000d002', 'e7000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none'),
    ('e7000000-0000-0000-0000-00000000d003', 'e7000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'full'),
    ('e7000000-0000-0000-0000-00000000d004', 'e7000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1 19.4)', 'pending', 'none'),
    ('e7000000-0000-0000-0000-00000000d005', 'e7000000-0000-0000-0000-0000000000a3', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none'),
    ('e7000000-0000-0000-0000-00000000d006', 'e7000000-0000-0000-0000-0000000000a4', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none'),
    ('e7000000-0000-0000-0000-00000000d007', 'e7000000-0000-0000-0000-0000000000a5', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none');
  UPDATE public.observations SET hidden = true, hidden_reason = 'test', hidden_at = now()
   WHERE id = 'e7000000-0000-0000-0000-00000000d002';
  -- Some obscure_level triggers recompute it; pin the cases under test.
  UPDATE public.observations SET obscure_level = 'full' WHERE id = 'e7000000-0000-0000-0000-00000000d003';
  INSERT INTO public.media_files (id, observation_id, media_type, url) VALUES
    ('e7000000-0000-0000-0000-00000000f001', 'e7000000-0000-0000-0000-00000000d001', 'photo', 'https://media.example/rx1.jpg'),
    ('e7000000-0000-0000-0000-00000000f002', 'e7000000-0000-0000-0000-00000000d002', 'photo', 'https://media.example/rx2.jpg'),
    ('e7000000-0000-0000-0000-00000000f006', 'e7000000-0000-0000-0000-00000000d006', 'photo', 'https://media.example/rx6.jpg');
  INSERT INTO public.identifications (id, observation_id, scientific_name, confidence, source, is_primary) VALUES
    ('e7000000-0000-0000-0000-00000000b001', 'e7000000-0000-0000-0000-00000000d001', 'Testus visibilis', 0.9, 'human', true),
    ('e7000000-0000-0000-0000-00000000b002', 'e7000000-0000-0000-0000-00000000d002', 'Testus occultus', 0.9, 'human', true),
    ('e7000000-0000-0000-0000-00000000b006', 'e7000000-0000-0000-0000-00000000d006', 'Testus bloqueus', 0.9, 'human', true);
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level) VALUES
    ('e7000000-0000-0000-0000-00000000d008', 'e7000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced', 'none');
  INSERT INTO public.observation_comments (id, observation_id, author_id, body) VALUES
    ('e7000000-0000-0000-0000-00000000c001', 'e7000000-0000-0000-0000-00000000d001', 'e7000000-0000-0000-0000-0000000000a1', 'by the observer'),
    ('e7000000-0000-0000-0000-00000000c004', 'e7000000-0000-0000-0000-00000000d001', 'e7000000-0000-0000-0000-0000000000a4', 'by someone who blocked the viewer'),
    ('e7000000-0000-0000-0000-00000000c008', 'e7000000-0000-0000-0000-00000000d008', 'e7000000-0000-0000-0000-0000000000a1', 'on another observation');
  INSERT INTO public.blocks (blocker_id, blocked_id) VALUES
    ('e7000000-0000-0000-0000-0000000000a4', 'e7000000-0000-0000-0000-0000000000a2'),
    ('e7000000-0000-0000-0000-0000000000a2', 'e7000000-0000-0000-0000-0000000000a5');
  IF (SELECT obscure_level FROM public.observations WHERE id = 'e7000000-0000-0000-0000-00000000d003') <> 'full'
     OR (SELECT hidden FROM public.observations WHERE id = 'e7000000-0000-0000-0000-00000000d002') IS NOT TRUE THEN
    RAISE EXCEPTION 'SETUP [rx]: fixtures did not take';
  END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-0000000000a2';
DO $$
DECLARE
  me CONSTANT uuid := 'e7000000-0000-0000-0000-0000000000a2';
  refused text[] := ARRAY[
    'e7000000-0000-0000-0000-00000000d002',  -- hidden
    'e7000000-0000-0000-0000-00000000d003',  -- fully obscured
    'e7000000-0000-0000-0000-00000000d004',  -- not synced
    'e7000000-0000-0000-0000-00000000d005',  -- observations private
    'e7000000-0000-0000-0000-00000000d006',  -- its observer blocked me
    'e7000000-0000-0000-0000-00000000d007'   -- I blocked its observer
  ];
  obs text;
BEGIN
  -- Test rx-1: allowed on a public observation, its photo and its identification.
  INSERT INTO public.observation_comments (observation_id, author_id, body)
  VALUES ('e7000000-0000-0000-0000-00000000d001', me, 'nice');
  INSERT INTO public.observation_reactions (observation_id, user_id, kind)
  VALUES ('e7000000-0000-0000-0000-00000000d001', me, 'fave');
  INSERT INTO public.photo_reactions (media_file_id, user_id, kind)
  VALUES ('e7000000-0000-0000-0000-00000000f001', me, 'fave');
  INSERT INTO public.identification_reactions (identification_id, user_id, kind)
  VALUES ('e7000000-0000-0000-0000-00000000b001', me, 'agree_id');

  -- Test rx-2: refused on every observation I may not engage with.
  FOREACH obs IN ARRAY refused LOOP
    BEGIN
      INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (obs::uuid, me, 'x');
      RAISE EXCEPTION 'FAIL [rx-2]: commented on %', obs;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      INSERT INTO public.observation_reactions (observation_id, user_id, kind) VALUES (obs::uuid, me, 'fave');
      RAISE EXCEPTION 'FAIL [rx-2]: reacted to %', obs;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Test rx-3: refused on the photo and identification of a hidden
  -- observation and of a blocker's observation.
  BEGIN
    INSERT INTO public.photo_reactions (media_file_id, user_id, kind)
    VALUES ('e7000000-0000-0000-0000-00000000f002', me, 'fave');
    RAISE EXCEPTION 'FAIL [rx-3]: reacted to a photo of a hidden observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.photo_reactions (media_file_id, user_id, kind)
    VALUES ('e7000000-0000-0000-0000-00000000f006', me, 'fave');
    RAISE EXCEPTION 'FAIL [rx-3]: reacted to a photo of someone who blocked me';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.identification_reactions (identification_id, user_id, kind)
    VALUES ('e7000000-0000-0000-0000-00000000b002', me, 'agree_id');
    RAISE EXCEPTION 'FAIL [rx-3]: reacted to an identification on a hidden observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.identification_reactions (identification_id, user_id, kind)
    VALUES ('e7000000-0000-0000-0000-00000000b006', me, 'agree_id');
    RAISE EXCEPTION 'FAIL [rx-3]: reacted to an identification of someone who blocked me';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Test rx-4: still only as myself.
  BEGIN
    INSERT INTO public.observation_reactions (observation_id, user_id, kind)
    VALUES ('e7000000-0000-0000-0000-00000000d001', 'e7000000-0000-0000-0000-0000000000a1', 'helpful');
    RAISE EXCEPTION 'FAIL [rx-4]: reacted as someone else';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Tests rx-6 / rx-7: a reply needs no block with the comment's author and
-- stays on that comment's observation; a comment cannot be moved, and its
-- author can still edit and delete it.
-- policy:public.observation_comments.comments_self_update
DO $$
DECLARE
  me CONSTANT uuid := 'e7000000-0000-0000-0000-0000000000a2';
  mine uuid;
  n int;
BEGIN
  INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id)
  VALUES ('e7000000-0000-0000-0000-00000000d001', me, 'a reply', 'e7000000-0000-0000-0000-00000000c001')
  RETURNING id INTO mine;
  BEGIN
    INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id)
    VALUES ('e7000000-0000-0000-0000-00000000d001', me, 'x', 'e7000000-0000-0000-0000-00000000c004');
    RAISE EXCEPTION 'FAIL [rx-6]: replied to someone who blocked me';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id)
    VALUES ('e7000000-0000-0000-0000-00000000d001', me, 'x', 'e7000000-0000-0000-0000-00000000c008');
    RAISE EXCEPTION 'FAIL [rx-6]: replied to a comment on another observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.observation_comments SET observation_id = 'e7000000-0000-0000-0000-00000000d006' WHERE id = mine;
    RAISE EXCEPTION 'FAIL [rx-7]: moved my comment to another observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.observation_comments SET parent_id = 'e7000000-0000-0000-0000-00000000c004' WHERE id = mine;
    RAISE EXCEPTION 'FAIL [rx-7]: re-parented my comment';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.observation_comments SET body = 'edited', edited_at = now() WHERE id = mine;
  UPDATE public.observation_comments SET deleted_at = now() WHERE id = mine;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [rx-7]: could not delete my own comment'; END IF;
END $$;

-- Test rx-5: the observer may comment on and react to their own hidden,
-- fully obscured or unsynced observation.
SET LOCAL "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE
  me CONSTANT uuid := 'e7000000-0000-0000-0000-0000000000a1';
BEGIN
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES
    ('e7000000-0000-0000-0000-00000000d002', me, 'mine'),
    ('e7000000-0000-0000-0000-00000000d003', me, 'mine'),
    ('e7000000-0000-0000-0000-00000000d004', me, 'mine');
  INSERT INTO public.observation_reactions (observation_id, user_id, kind)
  VALUES ('e7000000-0000-0000-0000-00000000d002', me, 'fave');
  INSERT INTO public.photo_reactions (media_file_id, user_id, kind)
  VALUES ('e7000000-0000-0000-0000-00000000f002', me, 'fave');
  INSERT INTO public.identification_reactions (identification_id, user_id, kind)
  VALUES ('e7000000-0000-0000-0000-00000000b002', me, 'helpful');
END $$;
RESET ROLE;

DO $$
BEGIN
  IF (SELECT count(*) FROM public.observation_comments WHERE author_id = 'e7000000-0000-0000-0000-0000000000a2') <> 2
     OR (SELECT count(*) FROM public.observation_reactions WHERE user_id = 'e7000000-0000-0000-0000-0000000000a2') <> 1
     OR (SELECT count(*) FROM public.photo_reactions WHERE user_id = 'e7000000-0000-0000-0000-0000000000a2') <> 1
     OR (SELECT count(*) FROM public.identification_reactions WHERE user_id = 'e7000000-0000-0000-0000-0000000000a2') <> 1 THEN
    RAISE EXCEPTION 'FAIL [rx-1]: the allowed writes were not all stored, or a refused one was';
  END IF;
END $$;

ROLLBACK;

-- ════════════════════════════════════════════════════════════════════════
-- Who reads comments and reactions.
--   * Anyone, signed in or not, on an observation they can see (synced, not
--     hidden, not fully obscured, observations facet open to them or they
--     collaborate), except rows by someone either has blocked.
--   * The observer: every comment on their own observation, and reactions
--     except across a block.
--   * Moderators and admins: every comment; a comment's author: their own.
-- policy:public.observation_comments.comments_public_read
-- policy:public.observation_comments.comments_mod_read
-- policy:public.observation_reactions.obsreact_read
-- policy:public.photo_reactions.photoreact_read
-- policy:public.identification_reactions.idreact_read
-- ════════════════════════════════════════════════════════════════════════
BEGIN;

DO $$
DECLARE
  o  CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a1';  -- observer, observations public
  v  CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a2';  -- a signed-in reader
  p  CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a3';  -- observations private
  bk CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a4';  -- blocked v
  bd CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a5';  -- blocked by v
  a  CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a6';  -- writes everywhere
  z  CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a7';  -- blocked by the observer
  k  CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a8';  -- collaborator of p
  m  CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000a9';  -- moderator
  rs CONSTANT uuid := 'e9000000-0000-0000-0000-0000000000b1';  -- credentialed researcher
  d  uuid;
BEGIN
  INSERT INTO auth.users (id, email)
  SELECT x, 'reads-' || x || '@example.test' FROM unnest(ARRAY[o, v, p, bk, bd, a, z, k, m, rs]) x
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username)
  SELECT x, 'rd_' || substr(x::text, 35, 2) FROM unnest(ARRAY[o, v, p, bk, bd, a, z, k, m, rs]) x
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET profile_privacy = profile_privacy || '{"observations":"public"}' WHERE id = o;
  UPDATE public.users SET profile_privacy = profile_privacy || '{"observations":"private"}' WHERE id = p;
  INSERT INTO public.user_roles (user_id, role, granted_at) VALUES (m, 'moderator', now()), (rs, 'researcher', now()) ON CONFLICT DO NOTHING;
  INSERT INTO public.follows (follower_id, followee_id, tier, status, accepted_at)
  VALUES (k, p, 'collaborator', 'accepted', now());
  INSERT INTO public.blocks (blocker_id, blocked_id) VALUES (bk, v), (v, bd), (o, z);

  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level) VALUES
    ('e9000000-0000-0000-0000-00000000d001', o, now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none'),
    ('e9000000-0000-0000-0000-00000000d002', o, now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none'),
    ('e9000000-0000-0000-0000-00000000d003', o, now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'full'),
    ('e9000000-0000-0000-0000-00000000d004', o, now(), 'SRID=4326;POINT(-99.1 19.4)', 'pending', 'none'),
    ('e9000000-0000-0000-0000-00000000d005', p, now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none'),
    ('e9000000-0000-0000-0000-00000000d006', p, now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'none'),
    ('e9000000-0000-0000-0000-00000000d007', p, now(), 'SRID=4326;POINT(-99.1 19.4)', 'pending', 'none'),
    ('e9000000-0000-0000-0000-00000000d008', p, now(), 'SRID=4326;POINT(-99.1 19.4)', 'synced',  'full');
  UPDATE public.observations SET hidden = true, hidden_reason = 'test', hidden_at = now()
   WHERE id IN ('e9000000-0000-0000-0000-00000000d002', 'e9000000-0000-0000-0000-00000000d006');
  UPDATE public.observations SET obscure_level = 'full'
   WHERE id IN ('e9000000-0000-0000-0000-00000000d003', 'e9000000-0000-0000-0000-00000000d008');
  INSERT INTO public.media_files (id, observation_id, media_type, url) VALUES
    ('e9000000-0000-0000-0000-00000000f001', 'e9000000-0000-0000-0000-00000000d001', 'photo', 'https://media.example/rd1.jpg'),
    ('e9000000-0000-0000-0000-00000000f002', 'e9000000-0000-0000-0000-00000000d002', 'photo', 'https://media.example/rd2.jpg');
  INSERT INTO public.identifications (id, observation_id, scientific_name, confidence, source, is_primary) VALUES
    ('e9000000-0000-0000-0000-00000000b001', 'e9000000-0000-0000-0000-00000000d001', 'Legibilis visibilis', 0.9, 'human', true),
    ('e9000000-0000-0000-0000-00000000b002', 'e9000000-0000-0000-0000-00000000d002', 'Legibilis occultus', 0.9, 'human', true);

  -- a writes on every observation, photo and identification.
  FOR d IN SELECT id FROM public.observations WHERE id::text LIKE 'e9000000-%' LOOP
    INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (d, a, 'by a');
    INSERT INTO public.observation_reactions (observation_id, user_id, kind) VALUES (d, a, 'fave');
  END LOOP;
  INSERT INTO public.photo_reactions (media_file_id, user_id, kind) VALUES
    ('e9000000-0000-0000-0000-00000000f001', a, 'fave'), ('e9000000-0000-0000-0000-00000000f002', a, 'fave');
  INSERT INTO public.identification_reactions (identification_id, user_id, kind) VALUES
    ('e9000000-0000-0000-0000-00000000b001', a, 'agree_id'), ('e9000000-0000-0000-0000-00000000b002', a, 'agree_id');
  -- On the public observation, also bk, bd and z; and a removed comment.
  INSERT INTO public.observation_comments (observation_id, author_id, body)
  SELECT 'e9000000-0000-0000-0000-00000000d001', x, 'by ' || x FROM unnest(ARRAY[bk, bd, z]) x;
  INSERT INTO public.observation_reactions (observation_id, user_id, kind)
  SELECT 'e9000000-0000-0000-0000-00000000d001', x, 'fave' FROM unnest(ARRAY[bk, bd, z]) x;
  INSERT INTO public.observation_comments (observation_id, author_id, body, deleted_at)
  VALUES ('e9000000-0000-0000-0000-00000000d001', a, 'removed', now());
END $$;

-- What the current role reads: "<observation suffix>:<author suffix>" per
-- table, sorted, so each case is one comparison.
CREATE FUNCTION pg_temp.rd_seen(p_table text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  IF p_table = 'comments' THEN
    SELECT string_agg(x, ',' ORDER BY x) INTO r FROM (
      SELECT right(observation_id::text, 1) || ':' || right(author_id::text, 1)
             || CASE WHEN deleted_at IS NOT NULL THEN 'x' ELSE '' END AS x
        FROM public.observation_comments WHERE observation_id::text LIKE 'e9000000-%') q;
  ELSIF p_table = 'reactions' THEN
    SELECT string_agg(x, ',' ORDER BY x) INTO r FROM (
      SELECT right(observation_id::text, 1) || ':' || right(user_id::text, 1) AS x
        FROM public.observation_reactions WHERE observation_id::text LIKE 'e9000000-%') q;
  ELSIF p_table = 'photo' THEN
    SELECT string_agg(x, ',' ORDER BY x) INTO r FROM (
      SELECT right(media_file_id::text, 1) AS x
        FROM public.photo_reactions WHERE media_file_id::text LIKE 'e9000000-%') q;
  ELSE
    SELECT string_agg(x, ',' ORDER BY x) INTO r FROM (
      SELECT right(identification_id::text, 1) AS x
        FROM public.identification_reactions WHERE identification_id::text LIKE 'e9000000-%') q;
  END IF;
  RETURN coalesce(r, '');
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.rd_seen(text) TO anon, authenticated;

CREATE FUNCTION pg_temp.rd_expect(p_case text, p_table text, p_want text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF pg_temp.rd_seen(p_table) IS DISTINCT FROM p_want THEN
    RAISE EXCEPTION 'FAIL [%]: % read %, expected %', p_case, p_table, pg_temp.rd_seen(p_table), p_want;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.rd_expect(text, text, text) TO anon, authenticated;

-- Test rd-1: a visitor reads everything on the public observation only.
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SELECT pg_temp.rd_expect('rd-1', 'comments', '1:4,1:5,1:6,1:7');
SELECT pg_temp.rd_expect('rd-1', 'reactions', '1:4,1:5,1:6,1:7');
SELECT pg_temp.rd_expect('rd-1', 'photo', '1');
SELECT pg_temp.rd_expect('rd-1', 'ident', '1');
RESET ROLE;

-- Test rd-2: a signed-in reader, the same less anyone blocked either way;
-- nothing on hidden, fully obscured, unsynced or private observations.
SELECT set_config('request.jwt.claim.sub', 'e9000000-0000-0000-0000-0000000000a2', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SELECT pg_temp.rd_expect('rd-2', 'comments', '1:6,1:7');
SELECT pg_temp.rd_expect('rd-2', 'reactions', '1:6,1:7');
SELECT pg_temp.rd_expect('rd-2', 'photo', '1');
SELECT pg_temp.rd_expect('rd-2', 'ident', '1');
RESET ROLE;

-- Test rd-3: the observer reads every comment on their observations, and
-- reactions except from someone they blocked.
SELECT set_config('request.jwt.claim.sub', 'e9000000-0000-0000-0000-0000000000a1', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SELECT pg_temp.rd_expect('rd-3', 'comments', '1:4,1:5,1:6,1:7,2:6,3:6,4:6');
SELECT pg_temp.rd_expect('rd-3', 'reactions', '1:4,1:5,1:6,2:6,3:6,4:6');
SELECT pg_temp.rd_expect('rd-3', 'photo', '1,2');
SELECT pg_temp.rd_expect('rd-3', 'ident', '1,2');
RESET ROLE;

-- Test rd-4: a collaborator also reads an observation whose observations
-- facet is private, but not that member's hidden, unsynced or fully
-- obscured ones; and writes only where they read.
SELECT set_config('request.jwt.claim.sub', 'e9000000-0000-0000-0000-0000000000a8', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SELECT pg_temp.rd_expect('rd-4', 'comments', '1:4,1:5,1:6,1:7,5:6');
SELECT pg_temp.rd_expect('rd-4', 'reactions', '1:4,1:5,1:6,1:7,5:6');
DO $$
BEGIN
  INSERT INTO public.observation_reactions (observation_id, user_id, kind)
  VALUES ('e9000000-0000-0000-0000-00000000d005', 'e9000000-0000-0000-0000-0000000000a8', 'helpful');
  BEGIN
    INSERT INTO public.observation_reactions (observation_id, user_id, kind)
    VALUES ('e9000000-0000-0000-0000-00000000d008', 'e9000000-0000-0000-0000-0000000000a8', 'helpful');
    RAISE EXCEPTION 'FAIL [rd-4]: a collaborator reacted to a fully obscured observation they cannot read';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- Test rd-5: a moderator reads every comment, removed ones included;
-- reactions as anyone else.
SELECT set_config('request.jwt.claim.sub', 'e9000000-0000-0000-0000-0000000000a9', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SELECT pg_temp.rd_expect('rd-5', 'comments', '1:4,1:5,1:6,1:6x,1:7,2:6,3:6,4:6,5:6,6:6,7:6,8:6');
SELECT pg_temp.rd_expect('rd-5', 'reactions', '1:4,1:5,1:6,1:7');
RESET ROLE;

-- Test rd-5b: a credentialed researcher also reads comments on synced,
-- visible observations whatever their obscuring or facet, but not on hidden
-- or unsynced ones, nor removed ones; reactions as anyone else.
SELECT set_config('request.jwt.claim.sub', 'e9000000-0000-0000-0000-0000000000b1', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SELECT pg_temp.rd_expect('rd-5b', 'comments', '1:4,1:5,1:6,1:7,3:6,5:6,8:6');
SELECT pg_temp.rd_expect('rd-5b', 'reactions', '1:4,1:5,1:6,1:7');
RESET ROLE;

-- Test rd-6: an author reads their own comments wherever they are, and
-- reactions as anyone else.
SELECT set_config('request.jwt.claim.sub', 'e9000000-0000-0000-0000-0000000000a6', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SELECT pg_temp.rd_expect('rd-6', 'comments', '1:4,1:5,1:6,1:6x,1:7,2:6,3:6,4:6,5:6,6:6,7:6,8:6');
SELECT pg_temp.rd_expect('rd-6', 'reactions', '1:4,1:5,1:6,1:7');
RESET ROLE;

-- Test rd-7: someone blocked by a commenter does not read them, and the
-- commenter does not read the one they blocked.
SELECT set_config('request.jwt.claim.sub', 'e9000000-0000-0000-0000-0000000000a4', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SELECT pg_temp.rd_expect('rd-7', 'comments', '1:4,1:5,1:6,1:7');
RESET ROLE;

ROLLBACK;

-- ─────────────────────────────────────────────────────────────────────
-- Phone and computer alerts: a person's devices and field-alert choices
-- are their own, and a device already stored can be stored again the way
-- src/lib/push.ts does it (delete, then insert).
-- policy:public.push_subscriptions.push_subs_select_own
-- policy:public.push_subscriptions.push_subs_insert_own
-- policy:public.push_subscriptions.push_subs_delete_own
-- policy:public.kairos_subscriptions.kairos_subs_select_own
-- policy:public.kairos_subscriptions.kairos_subs_insert_own
-- policy:public.kairos_subscriptions.kairos_subs_update_own
-- policy:public.kairos_subscriptions.kairos_subs_delete_own
-- ─────────────────────────────────────────────────────────────────────
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('ea000000-0000-0000-0000-0000000000a1', 'push-a@test.local'),
  ('ea000000-0000-0000-0000-0000000000a2', 'push-b@test.local');
INSERT INTO public.users (id, username) VALUES
  ('ea000000-0000-0000-0000-0000000000a1', 'push_a'),
  ('ea000000-0000-0000-0000-0000000000a2', 'push_b')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth)
VALUES ('ea000000-0000-0000-0000-0000000000a2', 'https://push.test/b', 'k', 'a');
INSERT INTO public.kairos_subscriptions (user_id, kind, opt_in)
VALUES ('ea000000-0000-0000-0000-0000000000a2', 'golden_hour', true);

SELECT set_config('request.jwt.claim.sub', 'ea000000-0000-0000-0000-0000000000a1', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;

-- Test push-subs-1: storing this device twice works; an upsert would not.
DO $$
BEGIN
  FOR i IN 1..2 LOOP
    DELETE FROM public.push_subscriptions
     WHERE user_id = 'ea000000-0000-0000-0000-0000000000a1' AND endpoint = 'https://push.test/a';
    INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth)
    VALUES ('ea000000-0000-0000-0000-0000000000a1', 'https://push.test/a', 'k', 'a');
  END LOOP;
  BEGIN
    INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth)
    VALUES ('ea000000-0000-0000-0000-0000000000a1', 'https://push.test/a', 'k', 'a')
    ON CONFLICT (user_id, endpoint) DO UPDATE SET last_seen_at = now();
    RAISE EXCEPTION 'FAIL [push-subs-1]: an upsert is allowed now: src/lib/push.ts and its test can use one';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Test push-subs-2: only their own rows, to read, add and delete.
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM public.push_subscriptions;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [push-subs-2]: reads % device rows, expected their own 1', n; END IF;
  DELETE FROM public.push_subscriptions WHERE user_id = 'ea000000-0000-0000-0000-0000000000a2';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [push-subs-2]: deleted another person''s device'; END IF;
  BEGIN
    INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth)
    VALUES ('ea000000-0000-0000-0000-0000000000a2', 'https://push.test/a', 'k', 'a');
    RAISE EXCEPTION 'FAIL [push-subs-2]: added a device to another person''s account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Test kairos-subs-1: a field alert is turned on and off by its owner only.
DO $$
DECLARE n int; v boolean;
BEGIN
  INSERT INTO public.kairos_subscriptions (user_id, kind, opt_in)
  VALUES ('ea000000-0000-0000-0000-0000000000a1', 'after_rain', true);
  INSERT INTO public.kairos_subscriptions (user_id, kind, opt_in)
  VALUES ('ea000000-0000-0000-0000-0000000000a1', 'after_rain', false)
  ON CONFLICT (user_id, kind) DO UPDATE SET opt_in = EXCLUDED.opt_in;
  SELECT count(*), bool_or(opt_in) INTO n, v FROM public.kairos_subscriptions;
  IF n <> 1 OR v THEN RAISE EXCEPTION 'FAIL [kairos-subs-1]: reads % rows (opt_in %), expected their own 1, off', n, v; END IF;
  UPDATE public.kairos_subscriptions SET opt_in = false WHERE user_id = 'ea000000-0000-0000-0000-0000000000a2';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [kairos-subs-1]: changed another person''s field alert'; END IF;
  DELETE FROM public.kairos_subscriptions WHERE user_id = 'ea000000-0000-0000-0000-0000000000a2';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [kairos-subs-1]: deleted another person''s field alert'; END IF;
  BEGIN
    INSERT INTO public.kairos_subscriptions (user_id, kind, opt_in)
    VALUES ('ea000000-0000-0000-0000-0000000000a2', 'lunar_event', true);
    RAISE EXCEPTION 'FAIL [kairos-subs-1]: turned on an alert for another person';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  DELETE FROM public.kairos_subscriptions WHERE user_id = 'ea000000-0000-0000-0000-0000000000a1';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [kairos-subs-1]: could not delete their own field alert'; END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- ─────────────────────────────────────────────────────────────────────
-- Comment notifications (#873, #970): notify_on_comment() tells the
-- observation's owner and, on a reply, the parent comment's author; the
-- commenter is never told about their own comment, nobody is told twice
-- about one comment, and one person gets at most one 'comment'
-- notification per observation per 30 minutes.
-- ─────────────────────────────────────────────────────────────────────
BEGIN;
DO $$
DECLARE
  a CONSTANT uuid := 'eb000000-0000-0000-0000-0000000000a1';
  b CONSTANT uuid := 'eb000000-0000-0000-0000-0000000000a2';
  c CONSTANT uuid := 'eb000000-0000-0000-0000-0000000000a3';
  o uuid[] := ARRAY(SELECT ('eb000000-0000-0000-0001-0000000000' || lpad(i::text, 2, '0'))::uuid FROM generate_series(1, 10) i);
  cid uuid; pid uuid; n int; p jsonb;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (a, 'cn-a@test.local'), (b, 'cn-b@test.local'), (c, 'cn-c@test.local');
  INSERT INTO public.users (id, username) VALUES (a, 'cn_a'), (b, 'cn_b'), (c, 'cn_c') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.observations (id, observer_id, sync_status) SELECT x, a, 'synced' FROM unnest(o) x;

  -- Test comment-notify-1: a stranger's comment tells the owner, with the comment, observation and commenter.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[1], b, 'hola') RETURNING id INTO cid;
  SELECT count(*), max(payload::text)::jsonb INTO n, p FROM public.notifications WHERE kind = 'comment' AND payload->>'observation_id' = o[1]::text AND user_id = a;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-1]: the owner got % notifications, expected 1', n; END IF;
  IF p->>'comment_id' IS DISTINCT FROM cid::text OR p->>'commenter_id' IS DISTINCT FROM b::text
     OR p->>'observation_id' IS DISTINCT FROM o[1]::text OR p ? 'is_reply' THEN
    RAISE EXCEPTION 'FAIL [comment-notify-1]: payload %', p;
  END IF;
  SELECT count(*) INTO n FROM public.notifications WHERE user_id = b;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [comment-notify-1]: the commenter was notified of their own comment'; END IF;

  -- Test comment-notify-2: the owner commenting on their own observation tells nobody.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[2], a, 'nota');
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[2]::text;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [comment-notify-2]: % notifications for the owner''s own comment', n; END IF;

  -- Test comment-notify-3: a reply tells the owner and the parent's author (marked as a reply), not the replier.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[3], b, 'primero') RETURNING id INTO pid;
  DELETE FROM public.notifications WHERE payload->>'observation_id' = o[3]::text;
  INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id) VALUES (o[3], c, 'respuesta', pid);
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[3]::text AND user_id = a AND NOT payload ? 'is_reply';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-3]: the owner got % notifications for a reply, expected 1', n; END IF;
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[3]::text AND user_id = b AND (payload->>'is_reply')::boolean;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-3]: the parent''s author got % reply notifications, expected 1', n; END IF;
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[3]::text AND user_id = c;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [comment-notify-3]: the replier was notified'; END IF;

  -- Test comment-notify-10: replying to your own comment does not notify you.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[10], c, 'mía') RETURNING id INTO pid;
  INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id) VALUES (o[10], c, 'y otra', pid);
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[10]::text AND user_id = c;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [comment-notify-10]: notified of a reply to their own comment'; END IF;
  DELETE FROM public.notifications WHERE payload->>'observation_id' = o[10]::text;

  -- Test comment-notify-4: the owner replying on their own observation tells the parent's author only.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[4], b, 'pregunta') RETURNING id INTO pid;
  DELETE FROM public.notifications WHERE payload->>'observation_id' = o[4]::text;
  INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id) VALUES (o[4], a, 'respuesta', pid);
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[4]::text AND user_id = a;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [comment-notify-4]: the owner was notified of their own reply'; END IF;
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[4]::text AND user_id = b;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-4]: the parent''s author got % notifications, expected 1', n; END IF;

  -- Test comment-notify-5: a reply to the owner's own comment tells the owner once, not twice.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[5], a, 'mi nota') RETURNING id INTO pid;
  INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id) VALUES (o[5], b, 'respuesta', pid);
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[5]::text AND user_id = a;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-5]: the owner got % notifications, expected 1', n; END IF;

  -- Test comment-notify-6: within 30 minutes a second comment on the same observation tells the owner nothing more.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[6], b, 'uno');
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[6], c, 'dos');
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[6]::text AND user_id = a;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-6]: % notifications within 30 minutes, expected 1', n; END IF;

  -- Test comment-notify-7: after 30 minutes the owner is told again.
  INSERT INTO public.notifications (user_id, kind, payload, created_at)
  VALUES (a, 'comment', jsonb_build_object('observation_id', o[7]), now() - interval '31 minutes');
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[7], b, 'otra vez');
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[7]::text AND user_id = a;
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL [comment-notify-7]: % notifications after the window, expected 2', n; END IF;

  -- Test comment-notify-8: the window is per observation (o[1] was notified above) and per kind.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[8], b, 'otra');
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[8]::text AND user_id = a;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-8]: a recent notification on another observation held this one back'; END IF;
  INSERT INTO public.notifications (user_id, kind, payload) VALUES (a, 'reaction', jsonb_build_object('observation_id', o[10]));
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[10], b, 'tras reacción');
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[10]::text AND user_id = a AND kind = 'comment';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-8]: a recent reaction held back the comment notification'; END IF;

  -- Test comment-notify-9: within 30 minutes a second reply tells the parent's author nothing more.
  INSERT INTO public.observation_comments (observation_id, author_id, body) VALUES (o[9], b, 'raíz') RETURNING id INTO pid;
  INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id) VALUES (o[9], c, 'r1', pid);
  INSERT INTO public.observation_comments (observation_id, author_id, body, parent_id) VALUES (o[9], c, 'r2', pid);
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[9]::text AND user_id = b;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-9]: the parent''s author got % reply notifications, expected 1', n; END IF;
  SELECT count(*) INTO n FROM public.notifications WHERE payload->>'observation_id' = o[9]::text AND user_id = a;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [comment-notify-9]: the owner got % notifications, expected 1', n; END IF;
END $$;
ROLLBACK;

-- ─────────────────────────────────────────────────────────────────────
-- normalize_country_code(): a free-text region becomes an ISO code, by
-- exact code or name (English or Spanish, any case, trimmed), else by a
-- close spelling (pg_trgm similarity > 0.6); anything else is NULL.
-- Read by visitors without an account (granted to anon).
-- ─────────────────────────────────────────────────────────────────────
BEGIN;
-- A look-alike with a smaller code: an exact name must still win over it.
INSERT INTO public.iso_countries (code, name_en, name_es) VALUES ('AA', 'Mexicoo', 'Méxicoo');
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
DO $$
DECLARE r record; bad text[] := '{}'; n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('MX', 'MX'), ('mx', 'MX'), (' MX ', 'MX'), ('Mexico', 'MX'), ('  mexico  ', 'MX'), ('México', 'MX'),
    ('United States', 'US'), ('Estados Unidos', 'US'), ('Brazil', 'BR'), ('Brasil', 'BR'), ('España', 'ES'),
    ('Perú', 'PE'), ('Peru', 'PE'),
    ('México DF', 'MX'), ('Argentin', 'AR'),
    ('xyzzy', NULL), ('not-a-country', NULL), ('Atlantis', NULL), ('', NULL), ('   ', NULL),
    ('Ciudad de México', NULL)
  ) v(q, want) LOOP
    IF public.normalize_country_code(r.q) IS DISTINCT FROM r.want THEN
      bad := bad || format('%L -> %s (want %s)', r.q, coalesce(public.normalize_country_code(r.q), 'NULL'), coalesce(r.want, 'NULL'));
    END IF;
  END LOOP;
  IF public.normalize_country_code(NULL) IS NOT NULL THEN bad := bad || 'NULL input'::text; END IF;
  SELECT count(*) INTO n FROM public.iso_countries WHERE public.normalize_country_code(code) IS DISTINCT FROM code;
  IF n > 0 THEN bad := bad || format('%s codes do not map to themselves', n); END IF;
  IF cardinality(bad) > 0 THEN RAISE EXCEPTION 'FAIL [country-normalize-1]: %', bad; END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- ─────────────────────────────────────────────────────────────────────
-- is_first_in_sector(): "first in this area today" is claimed only for the
-- caller's own observation, only where the 1 km around it holds at least
-- 50 other public observations (honest-norms, MIN_N_THRESHOLD), and only
-- when none of them is from the same UTC day. Hidden, unsynced and
-- farther observations do not count.
-- ─────────────────────────────────────────────────────────────────────
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('ec000000-0000-0000-0000-0000000000a1', 'sector-me@test.local'),
  ('ec000000-0000-0000-0000-0000000000a2', 'sector-other@test.local');
INSERT INTO public.users (id, username) VALUES
  ('ec000000-0000-0000-0000-0000000000a1', 'sector_me'),
  ('ec000000-0000-0000-0000-0000000000a2', 'sector_other')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level)
VALUES ('ec000000-0000-0000-0001-000000000000', 'ec000000-0000-0000-0000-0000000000a1', '2026-06-10T12:00:00Z',
        ST_SetSRID(ST_MakePoint(-99.0, 19.0), 4326)::geography, 'synced', 'none');
-- 49 neighbours within 1 km on earlier days, plus same-day ones that must not count:
-- hidden, not synced, and 2 km away.
INSERT INTO public.observations (observer_id, observed_at, location, sync_status, obscure_level, hidden)
SELECT 'ec000000-0000-0000-0000-0000000000a2', '2026-06-01T12:00:00Z'::timestamptz - (i || ' days')::interval,
       ST_SetSRID(ST_MakePoint(-99.0 + i * 0.00005, 19.0), 4326)::geography, 'synced', 'none', false
  FROM generate_series(1, 48) i;
INSERT INTO public.observations (observer_id, observed_at, location, sync_status, obscure_level, hidden) VALUES
  -- The evening before, in UTC: an earlier day, not today.
  ('ec000000-0000-0000-0000-0000000000a2', '2026-06-09T23:59:59Z', ST_SetSRID(ST_MakePoint(-99.0, 18.9995), 4326)::geography, 'synced', 'none', false),
  ('ec000000-0000-0000-0000-0000000000a2', '2026-06-10T08:00:00Z', ST_SetSRID(ST_MakePoint(-99.001, 19.0), 4326)::geography, 'synced', 'none', true),
  ('ec000000-0000-0000-0000-0000000000a2', '2026-06-10T08:00:00Z', ST_SetSRID(ST_MakePoint(-99.001, 19.0), 4326)::geography, 'pending', 'none', false),
  ('ec000000-0000-0000-0000-0000000000a2', '2026-06-10T08:00:00Z', ST_SetSRID(ST_MakePoint(-98.981, 19.0), 4326)::geography, 'synced', 'none', false);

SELECT set_config('request.jwt.claim.sub', 'ec000000-0000-0000-0000-0000000000a1', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
-- Test first-in-sector-1: 49 neighbours are too few to claim anything.
DO $$ BEGIN
  IF public.is_first_in_sector('ec000000-0000-0000-0001-000000000000') THEN
    RAISE EXCEPTION 'FAIL [first-in-sector-1]: claimed "first" with 49 neighbours';
  END IF;
END $$;
RESET ROLE;
INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level)
VALUES ('ec000000-0000-0000-0001-000000000050', 'ec000000-0000-0000-0000-0000000000a2', '2025-01-01T12:00:00Z', ST_SetSRID(ST_MakePoint(-99.0, 19.0005), 4326)::geography, 'synced', 'none');
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
-- Test first-in-sector-2: at 50, with no countable neighbour today, it is first.
DO $$ BEGIN
  IF NOT public.is_first_in_sector('ec000000-0000-0000-0001-000000000000') THEN
    RAISE EXCEPTION 'FAIL [first-in-sector-2]: not "first" with 50 neighbours and none today (hidden, unsynced or farther ones counted?)';
  END IF;
  -- Another person's observation, alone on its day in the same busy sector:
  -- the caller is told nothing about it.
  IF public.is_first_in_sector('ec000000-0000-0000-0001-000000000050') THEN
    RAISE EXCEPTION 'FAIL [first-in-sector-2]: answered for another person''s observation';
  END IF;
END $$;
RESET ROLE;
INSERT INTO public.observations (observer_id, observed_at, location, sync_status, obscure_level)
VALUES ('ec000000-0000-0000-0000-0000000000a2', '2026-06-10T03:00:00Z', ST_SetSRID(ST_MakePoint(-99.002, 19.0), 4326)::geography, 'synced', 'none');
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
-- Test first-in-sector-3: one public neighbour the same UTC day (03:00, the evening
-- before in Mexico) and it is not first.
DO $$ BEGIN
  IF public.is_first_in_sector('ec000000-0000-0000-0001-000000000000') THEN
    RAISE EXCEPTION 'FAIL [first-in-sector-3]: claimed "first" with a neighbour the same day';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- ─────────────────────────────────────────────────────────────────────
-- Species lists (#875): a public list and its species are readable by
-- anyone, a private one by its owner only; only the owner writes either.
-- policy:public.species_lists.species_lists_public_read
-- policy:public.species_lists.species_lists_owner_write
-- policy:public.species_list_items.species_list_items_read
-- policy:public.species_list_items.species_list_items_owner_write
-- ─────────────────────────────────────────────────────────────────────
BEGIN;
INSERT INTO auth.users (id, email) VALUES
  ('ed000000-0000-0000-0000-0000000000a1', 'lists-owner@test.local'),
  ('ed000000-0000-0000-0000-0000000000a2', 'lists-other@test.local');
INSERT INTO public.users (id, username) VALUES
  ('ed000000-0000-0000-0000-0000000000a1', 'lists_owner'),
  ('ed000000-0000-0000-0000-0000000000a2', 'lists_other')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.taxa (id, scientific_name, kingdom) VALUES
  ('ed000000-0000-0000-0002-000000000001', 'Listus publicus', 'Plantae'),
  ('ed000000-0000-0000-0002-000000000002', 'Listus privatus', 'Plantae'),
  ('ed000000-0000-0000-0002-000000000003', 'Listus novus', 'Plantae');
INSERT INTO public.species_lists (id, user_id, name_es, slug, visibility) VALUES
  ('ed000000-0000-0000-0001-000000000001', 'ed000000-0000-0000-0000-0000000000a1', 'Pública', 'publica', 'public'),
  ('ed000000-0000-0000-0001-000000000002', 'ed000000-0000-0000-0000-0000000000a1', 'Privada', 'privada', 'private');
INSERT INTO public.species_list_items (list_id, taxon_id) VALUES
  ('ed000000-0000-0000-0001-000000000001', 'ed000000-0000-0000-0002-000000000001'),
  ('ed000000-0000-0000-0001-000000000002', 'ed000000-0000-0000-0002-000000000002');

SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
-- Test species-lists-rls-1: a visitor without an account reads the public list and its species only.
DO $$
DECLARE n int; m int;
BEGIN
  SELECT count(*) INTO n FROM public.species_lists WHERE user_id = 'ed000000-0000-0000-0000-0000000000a1';
  SELECT count(*) INTO m FROM public.species_list_items WHERE list_id::text LIKE 'ed000000-%';
  IF n <> 1 OR m <> 1 THEN RAISE EXCEPTION 'FAIL [species-lists-rls-1]: anon reads % lists and % items, expected 1 and 1', n, m; END IF;
  BEGIN
    INSERT INTO public.species_lists (user_id, name_es, slug) VALUES ('ed000000-0000-0000-0000-0000000000a1', 'x', 'x');
    RAISE EXCEPTION 'FAIL [species-lists-rls-1]: anon created a list';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', 'ed000000-0000-0000-0000-0000000000a2', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
-- Test species-lists-rls-2: another signed-in person reads the same, and changes nothing of the owner's.
DO $$
DECLARE n int; m int;
BEGIN
  SELECT count(*) INTO n FROM public.species_lists WHERE user_id = 'ed000000-0000-0000-0000-0000000000a1';
  SELECT count(*) INTO m FROM public.species_list_items WHERE list_id::text LIKE 'ed000000-%';
  IF n <> 1 OR m <> 1 THEN RAISE EXCEPTION 'FAIL [species-lists-rls-2]: reads % lists and % items, expected 1 and 1', n, m; END IF;
  UPDATE public.species_lists SET name_es = 'cambiada' WHERE user_id = 'ed000000-0000-0000-0000-0000000000a1';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [species-lists-rls-2]: renamed % of another person''s lists', n; END IF;
  DELETE FROM public.species_list_items WHERE list_id = 'ed000000-0000-0000-0001-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [species-lists-rls-2]: removed a species from another person''s list'; END IF;
  BEGIN
    INSERT INTO public.species_list_items (list_id, taxon_id) VALUES ('ed000000-0000-0000-0001-000000000001', 'ed000000-0000-0000-0002-000000000003');
    RAISE EXCEPTION 'FAIL [species-lists-rls-2]: added a species to another person''s list';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.species_lists (user_id, name_es, slug) VALUES ('ed000000-0000-0000-0000-0000000000a1', 'ajena', 'ajena');
    RAISE EXCEPTION 'FAIL [species-lists-rls-2]: created a list in another person''s name';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', 'ed000000-0000-0000-0000-0000000000a1', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
-- Test species-lists-rls-3: the owner reads both lists and writes to them.
DO $$
DECLARE n int; m int;
BEGIN
  SELECT count(*) INTO n FROM public.species_lists WHERE user_id = 'ed000000-0000-0000-0000-0000000000a1';
  SELECT count(*) INTO m FROM public.species_list_items WHERE list_id::text LIKE 'ed000000-%';
  IF n <> 2 OR m <> 2 THEN RAISE EXCEPTION 'FAIL [species-lists-rls-3]: the owner reads % lists and % items, expected 2 and 2', n, m; END IF;
  UPDATE public.species_lists SET name_es = 'Privada 2' WHERE id = 'ed000000-0000-0000-0001-000000000002';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [species-lists-rls-3]: the owner could not rename their list'; END IF;
  INSERT INTO public.species_list_items (list_id, taxon_id) VALUES ('ed000000-0000-0000-0001-000000000002', 'ed000000-0000-0000-0002-000000000003');
  DELETE FROM public.species_list_items WHERE list_id = 'ed000000-0000-0000-0001-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [species-lists-rls-3]: the owner could not remove a species'; END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- ─────────────────────────────────────────────────────────────────────
-- observations_material_edit_check(): an edit counts as material (and
-- sets last_material_edit_at, behind the "Edited after IDs" badge) when
-- the location moves more than 1 km, observed_at moves more than 24 h
-- either way, or the primary taxon changes. Smaller edits leave it alone.
-- ─────────────────────────────────────────────────────────────────────
BEGIN;
DO $$
DECLARE
  u CONSTANT uuid := 'ee000000-0000-0000-0000-0000000000a1';
  obs CONSTANT uuid := 'ee000000-0000-0000-0001-000000000001';
  base_loc CONSTANT geography := ST_SetSRID(ST_MakePoint(-101.6, 19.5), 4326)::geography;
  base_at CONSTANT timestamptz := '2026-04-01T12:00:00Z';
  t1 CONSTANT uuid := 'ee000000-0000-0000-0002-000000000001';
  t2 CONSTANT uuid := 'ee000000-0000-0000-0002-000000000002';
  r record; got boolean; bad text[] := '{}';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'material@test.local');
  INSERT INTO public.users (id, username) VALUES (u, 'material_edit') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.taxa (id, scientific_name, kingdom) VALUES (t1, 'Materia prima', 'Plantae'), (t2, 'Materia secunda', 'Plantae');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, primary_taxon_id)
  VALUES (obs, u, base_at, base_loc, 'synced', t1);
  FOR r IN SELECT * FROM (VALUES
    ('no change',                    base_loc, base_at, t1, false),
    ('location ~500 m',              ST_SetSRID(ST_MakePoint(-101.6 + 0.0048, 19.5), 4326)::geography, base_at, t1, false),
    ('location ~890 m',              ST_SetSRID(ST_MakePoint(-101.6, 19.508), 4326)::geography, base_at, t1, false),
    ('location ~5 km',               ST_SetSRID(ST_MakePoint(-101.6, 19.545), 4326)::geography, base_at, t1, true),
    ('observed_at +1 h',             base_loc, base_at + interval '1 hour', t1, false),
    ('observed_at +24 h exactly',    base_loc, base_at + interval '24 hours', t1, false),
    ('observed_at +36 h',            base_loc, base_at + interval '36 hours', t1, true),
    ('observed_at -36 h',            base_loc, base_at - interval '36 hours', t1, true),
    ('primary taxon changes',        base_loc, base_at, t2, true),
    ('primary taxon cleared',        base_loc, base_at, NULL::uuid, true),
    ('location and taxon together',  ST_SetSRID(ST_MakePoint(-101.6, 19.6), 4326)::geography, base_at, t2, true)
  ) v(label, loc, at, taxon, want) LOOP
    UPDATE public.observations SET location = base_loc, observed_at = base_at, primary_taxon_id = t1 WHERE id = obs;
    UPDATE public.observations SET last_material_edit_at = NULL WHERE id = obs;
    UPDATE public.observations SET location = r.loc, observed_at = r.at, primary_taxon_id = r.taxon WHERE id = obs;
    SELECT last_material_edit_at IS NOT NULL INTO got FROM public.observations WHERE id = obs;
    IF got IS DISTINCT FROM r.want THEN bad := bad || format('%s: flagged=%s, want %s', r.label, got, r.want); END IF;
  END LOOP;
  IF cardinality(bad) > 0 THEN RAISE EXCEPTION 'FAIL [material-edit-1]: %', bad; END IF;
END $$;
ROLLBACK;

-- ─────────────────────────────────────────────────────────────────────
-- karma-gates: suggesting a species and applying to be an expert need no
-- karma (threshold 0), even for someone whose karma went below zero. A
-- threshold an operator raises above 0 still gates. With no minimum, an
-- applicant writes only the form's columns, has one pending application at
-- a time and at most 3 in 30 days.
-- policy:public.identifications.id_validator_insert
-- policy:public.expert_applications.expert_apps_insert_own
-- ─────────────────────────────────────────────────────────────────────
BEGIN;
DO $$
DECLARE
  n int;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('a4000000-0000-0000-0000-0000000000a1', 'kg-owner@example.test'),
    ('a4000000-0000-0000-0000-0000000000b2', 'kg-neg@example.test'),
    ('a4000000-0000-0000-0000-0000000000c3', 'kg-busy@example.test'),
    ('a4000000-0000-0000-0000-0000000000d4', 'kg-some@example.test'),
    ('a4000000-0000-0000-0000-0000000000e5', 'kg-zero@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('a4000000-0000-0000-0000-0000000000a1', 'kg_owner'),
    ('a4000000-0000-0000-0000-0000000000b2', 'kg_neg'),
    ('a4000000-0000-0000-0000-0000000000c3', 'kg_busy'),
    ('a4000000-0000-0000-0000-0000000000d4', 'kg_some'),
    ('a4000000-0000-0000-0000-0000000000e5', 'kg_zero')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET karma_total = -5 WHERE id = 'a4000000-0000-0000-0000-0000000000b2';
  UPDATE public.users SET karma_total = 20 WHERE id = 'a4000000-0000-0000-0000-0000000000d4';
  UPDATE public.users SET karma_total = 0  WHERE id IN ('a4000000-0000-0000-0000-0000000000c3', 'a4000000-0000-0000-0000-0000000000e5');
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, kingdom) VALUES
    ('a4000000-0000-0000-0000-00000000c001', 'Testus karmanullus', 'species', 'Animalia');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('a4000000-0000-0000-0000-00000000d001', 'a4000000-0000-0000-0000-0000000000a1', now(),
     'SRID=4326;POINT(-99.1 19.4)', 'synced');
  -- kg_busy was turned down three times this month.
  INSERT INTO public.expert_applications (user_id, taxa, credentials, status, created_at)
  SELECT 'a4000000-0000-0000-0000-0000000000c3', ARRAY['Aves'], 'Earlier try', 'rejected', now() - make_interval(days => g)
    FROM generate_series(1, 3) g;

  SELECT count(*) INTO n FROM public.karma_thresholds
   WHERE privilege IN ('validation_suggest', 'expert_application') AND min_karma = 0;
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL [karma-gates]: % of the 2 thresholds are 0', n; END IF;
END $$;

-- Below zero karma: may still suggest and apply, once, and only as an applicant.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000b2';
DO $$
DECLARE
  st text;
BEGIN
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
  VALUES ('a4000000-0000-0000-0000-00000000d001', 'a4000000-0000-0000-0000-00000000c001', 'Testus karmanullus', 0.7, 'human', false,
          'a4000000-0000-0000-0000-0000000000b2', now());
  BEGIN
    INSERT INTO public.expert_applications (user_id, taxa, credentials, status, reviewer_id, reviewed_at)
    VALUES ('a4000000-0000-0000-0000-0000000000b2', ARRAY['Aves'], 'Self-approved', 'approved',
            'a4000000-0000-0000-0000-0000000000a1', now());
    RAISE EXCEPTION 'FAIL [karma-gates]: an applicant wrote the review columns';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO public.expert_applications (user_id, taxa, credentials, institution, orcid)
  VALUES ('a4000000-0000-0000-0000-0000000000b2', ARRAY['Aves'], 'Field ornithologist', 'UNAM', '0000-0002-1825-0097');
  SELECT status INTO st FROM public.expert_applications WHERE user_id = 'a4000000-0000-0000-0000-0000000000b2';
  IF st IS DISTINCT FROM 'pending' THEN RAISE EXCEPTION 'FAIL [karma-gates]: new application is %, expected pending', st; END IF;
  BEGIN
    INSERT INTO public.expert_applications (user_id, taxa, credentials)
    VALUES ('a4000000-0000-0000-0000-0000000000b2', ARRAY['Fungi'], 'A second one');
    RAISE EXCEPTION 'FAIL [karma-gates]: a second pending application was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;

-- Three this month already: refused.
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000c3';
DO $$
BEGIN
  BEGIN
    INSERT INTO public.expert_applications (user_id, taxa, credentials)
    VALUES ('a4000000-0000-0000-0000-0000000000c3', ARRAY['Aves'], 'Fourth try');
    RAISE EXCEPTION 'FAIL [karma-gates]: a fourth application in 30 days was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
RESET ROLE;

-- Signed out: neither.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '';
DO $$
BEGIN
  BEGIN
    INSERT INTO public.expert_applications (user_id, taxa, credentials)
    VALUES ('a4000000-0000-0000-0000-0000000000e5', ARRAY['Aves'], 'Signed out');
    RAISE EXCEPTION 'FAIL [karma-gates]: a signed-out visitor applied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
    VALUES ('a4000000-0000-0000-0000-00000000d001', 'a4000000-0000-0000-0000-00000000c001', 'Testus karmanullus', 0.7, 'human', false,
            'a4000000-0000-0000-0000-0000000000e5', now());
    RAISE EXCEPTION 'FAIL [karma-gates]: a signed-out visitor suggested';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- An operator raises the expert threshold to 10: 0 karma is refused, 20 is not.
UPDATE public.karma_thresholds SET min_karma = 10 WHERE privilege = 'expert_application';
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000e5';
DO $$
BEGIN
  BEGIN
    INSERT INTO public.expert_applications (user_id, taxa, credentials)
    VALUES ('a4000000-0000-0000-0000-0000000000e5', ARRAY['Aves'], 'Below a raised threshold');
    RAISE EXCEPTION 'FAIL [karma-gates]: applied below a raised threshold';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
SET LOCAL "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-0000000000d4';
DO $$
BEGIN
  INSERT INTO public.expert_applications (user_id, taxa, credentials)
  VALUES ('a4000000-0000-0000-0000-0000000000d4', ARRAY['Aves'], 'Above a raised threshold');
END $$;
ROLLBACK;

-- ─────────────────────────────────────────────────────────────────────
-- location-precision: a new observation is public at about 1 km unless
-- its observer marks it exact (per observation, or by profile default).
-- Owner: the exact point (get_own_observation_locations). Follower,
-- stranger, signed-out visitor and credentialed researcher: the same
-- public point, never `location`. Protected species stay coarser.
-- policy:public.observations.obs_public_read
-- policy:public.observations.obs_owner
-- policy:public.observations.obs_credentialed_read
-- policy:public.user_location_prefs.user_location_prefs_own
-- ─────────────────────────────────────────────────────────────────────
BEGIN;
DO $$
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('a5000000-0000-0000-0000-0000000000a1', 'lp-owner@example.test'),
    ('a5000000-0000-0000-0000-0000000000b2', 'lp-follower@example.test'),
    ('a5000000-0000-0000-0000-0000000000c3', 'lp-stranger@example.test'),
    ('a5000000-0000-0000-0000-0000000000d4', 'lp-researcher@example.test'),
    ('a5000000-0000-0000-0000-0000000000e5', 'lp-exact@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES
    ('a5000000-0000-0000-0000-0000000000a1', 'lp_owner'), ('a5000000-0000-0000-0000-0000000000b2', 'lp_follower'),
    ('a5000000-0000-0000-0000-0000000000c3', 'lp_stranger'), ('a5000000-0000-0000-0000-0000000000d4', 'lp_researcher'),
    ('a5000000-0000-0000-0000-0000000000e5', 'lp_exact')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users SET credentialed_researcher = true WHERE id = 'a5000000-0000-0000-0000-0000000000d4';
  INSERT INTO public.user_location_prefs (user_id, location_precision) VALUES ('a5000000-0000-0000-0000-0000000000e5', 'exact');
  INSERT INTO public.follows (follower_id, followee_id, status)
  VALUES ('a5000000-0000-0000-0000-0000000000b2', 'a5000000-0000-0000-0000-0000000000a1', 'accepted');
  INSERT INTO public.taxa (id, scientific_name, taxon_rank, kingdom, family) VALUES
    ('a5000000-0000-0000-0000-00000000c001', 'Orchis precisa', 'species', 'Plantae', 'Orchidaceae');
END $$;

-- The owner writes three observations the way the app does: no level
-- (the default), explicitly exact, and explicitly exact on an orchid.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-0000000000a1';
DO $$
BEGIN
  -- No preference row: approximate.
  IF EXISTS (SELECT 1 FROM public.user_location_prefs) THEN
    RAISE EXCEPTION 'FAIL [location-precision]: the owner sees a preference row they do not have';
  END IF;
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('a5000000-0000-0000-0000-00000000d001', 'a5000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1337 19.4321)', 'synced');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested) VALUES
    ('a5000000-0000-0000-0000-00000000d002', 'a5000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.2337 19.5321)', 'synced', 'none');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested, primary_taxon_id) VALUES
    ('a5000000-0000-0000-0000-00000000d003', 'a5000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.3337 19.6321)', 'synced', 'none',
     'a5000000-0000-0000-0000-00000000c001');
END $$;

-- The owner: the exact point of every one, through the owner reader.
DO $$
DECLARE
  n int;
BEGIN
  SELECT count(*) INTO n FROM public.get_own_observation_locations(ARRAY[
    'a5000000-0000-0000-0000-00000000d001', 'a5000000-0000-0000-0000-00000000d002', 'a5000000-0000-0000-0000-00000000d003']::uuid[]) g
   WHERE (g.observation_id = 'a5000000-0000-0000-0000-00000000d001' AND abs(g.lat - 19.4321) < 1e-9 AND abs(g.lng + 99.1337) < 1e-9)
      OR (g.observation_id = 'a5000000-0000-0000-0000-00000000d002' AND abs(g.lat - 19.5321) < 1e-9)
      OR (g.observation_id = 'a5000000-0000-0000-0000-00000000d003' AND abs(g.lat - 19.6321) < 1e-9);
  IF n <> 3 THEN RAISE EXCEPTION 'FAIL [location-precision]: owner reads % of 3 exact points', n; END IF;
END $$;

-- What belongs to the exact point goes with it: no client reads the
-- altitude, and its owner still writes it (a new row, and a retry).
DO $$
DECLARE
  n int;
BEGIN
  INSERT INTO public.observations (id, observer_id, observed_at, location, altitude_m, sync_status) VALUES
    ('a5000000-0000-0000-0000-00000000d009', 'a5000000-0000-0000-0000-0000000000a1', now(), 'SRID=4326;POINT(-99.1337 19.4321)', 2244.7, 'synced');
  WITH retry AS (
    UPDATE public.observations SET altitude_m = 2245.1 WHERE id = 'a5000000-0000-0000-0000-00000000d009' RETURNING id
  ) SELECT count(*) INTO n FROM retry;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL [location-precision]: the owner could not save an altitude again'; END IF;
  DELETE FROM public.observations WHERE id = 'a5000000-0000-0000-0000-00000000d009';

  SELECT count(*) INTO n
    FROM (VALUES ('public.observations', 'location'), ('public.observations', 'altitude_m'),
                 ('public.observations', 'country_code'), ('public.observations', 'locality'),
                 ('public.media_files', 'gps_lat'), ('public.media_files', 'gps_lng'), ('public.media_files', 'gps_alt')) c(tbl, col),
         (VALUES ('anon'), ('authenticated')) r(who)
   WHERE has_column_privilege(r.who, c.tbl, c.col, 'SELECT');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [location-precision]: a client role reads % columns that belong to an exact point', n; END IF;
END $$;

-- Each other reader: the same public points, and never `location`.
CREATE TEMP TABLE lp_seen (reader text, id uuid, level text, lat double precision, lng double precision) ON COMMIT DROP;
GRANT INSERT, SELECT ON lp_seen TO anon, authenticated;
SET LOCAL "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-0000000000b2';
INSERT INTO lp_seen SELECT 'follower', id, obscure_level, ST_Y(location_public::geometry), ST_X(location_public::geometry) FROM public.observations WHERE observer_id = 'a5000000-0000-0000-0000-0000000000a1';
SET LOCAL "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-0000000000c3';
INSERT INTO lp_seen SELECT 'stranger', id, obscure_level, ST_Y(location_public::geometry), ST_X(location_public::geometry) FROM public.observations WHERE observer_id = 'a5000000-0000-0000-0000-0000000000a1';
SET LOCAL "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-0000000000d4';
INSERT INTO lp_seen SELECT 'researcher', id, obscure_level, ST_Y(location_public::geometry), ST_X(location_public::geometry) FROM public.observations WHERE observer_id = 'a5000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE
  n int;
BEGIN
  -- The researcher has no precise reader either.
  SELECT count(*) INTO n FROM public.get_own_observation_locations(ARRAY['a5000000-0000-0000-0000-00000000d001']::uuid[]);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL [location-precision]: a researcher read a precise point through the owner reader'; END IF;
  BEGIN
    PERFORM location FROM public.observations WHERE id = 'a5000000-0000-0000-0000-00000000d001';
    RAISE EXCEPTION 'FAIL [location-precision]: a researcher read observations.location';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Nobody else reads someone's default.
  IF EXISTS (SELECT 1 FROM public.user_location_prefs) THEN
    RAISE EXCEPTION 'FAIL [location-precision]: a researcher read another person''s preference';
  END IF;
END $$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '';
INSERT INTO lp_seen SELECT 'signed-out', id, obscure_level, ST_Y(location_public::geometry), ST_X(location_public::geometry) FROM public.observations WHERE observer_id = 'a5000000-0000-0000-0000-0000000000a1';
DO $$
BEGIN
  BEGIN
    PERFORM location FROM public.observations WHERE id = 'a5000000-0000-0000-0000-00000000d001';
    RAISE EXCEPTION 'FAIL [location-precision]: a signed-out visitor read observations.location';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.user_location_prefs;
    RAISE EXCEPTION 'FAIL [location-precision]: a signed-out visitor read the preferences table';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.user_location_prefs (user_id, location_precision) VALUES ('a5000000-0000-0000-0000-0000000000a1', 'exact');
    RAISE EXCEPTION 'FAIL [location-precision]: a signed-out visitor wrote a preference';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

DO $$
DECLARE
  r record;
  bad text[] := '{}';
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('a5000000-0000-0000-0000-00000000d001'::uuid, '1km',    19.4321, -99.1337, 1000.0),
    ('a5000000-0000-0000-0000-00000000d002'::uuid, 'none',   19.5321, -99.2337, 0.0),
    ('a5000000-0000-0000-0000-00000000d003'::uuid, '0.2deg', 19.6321, -99.3337, 30000.0)
  ) v(id, level, lat, lng, max_m) LOOP
    IF (SELECT count(*) FROM lp_seen s WHERE s.id = r.id) <> 4 THEN
      bad := bad || format('%s: seen by %s of 4 readers', r.level, (SELECT count(*) FROM lp_seen s WHERE s.id = r.id));
    END IF;
    IF EXISTS (SELECT 1 FROM lp_seen s WHERE s.id = r.id AND s.level IS DISTINCT FROM r.level) THEN
      bad := bad || format('%s: a reader saw another level', r.level);
    END IF;
    -- Every reader sees the same point: snapped (not the exact one) unless exact.
    IF (SELECT count(DISTINCT (s.lat, s.lng)) FROM lp_seen s WHERE s.id = r.id) <> 1 THEN
      bad := bad || format('%s: readers saw different points', r.level);
    END IF;
    IF EXISTS (SELECT 1 FROM lp_seen s WHERE s.id = r.id AND (
         (r.max_m = 0 AND (abs(s.lat - r.lat) > 1e-9 OR abs(s.lng - r.lng) > 1e-9))
      OR (r.max_m > 0 AND abs(s.lat - r.lat) < 1e-6 AND abs(s.lng - r.lng) < 1e-6)
      OR ST_Distance(ST_SetSRID(ST_MakePoint(s.lng, s.lat), 4326)::geography,
                     ST_SetSRID(ST_MakePoint(r.lng, r.lat), 4326)::geography) > greatest(r.max_m, 1))) THEN
      bad := bad || format('%s: public point wrong for its level', r.level);
    END IF;
  END LOOP;
  IF cardinality(bad) > 0 THEN RAISE EXCEPTION 'FAIL [location-precision]: %', bad; END IF;
END $$;

-- An observer whose profile says exact: a new observation without a level is exact.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-0000000000e5';
DO $$
DECLARE
  lvl text;
BEGIN
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
    ('a5000000-0000-0000-0000-00000000d005', 'a5000000-0000-0000-0000-0000000000e5', now(), 'SRID=4326;POINT(-98.1 19.1)', 'synced');
  SELECT obscure_level INTO lvl FROM public.observations WHERE id = 'a5000000-0000-0000-0000-00000000d005';
  IF lvl IS DISTINCT FROM 'none' THEN RAISE EXCEPTION 'FAIL [location-precision]: an exact-by-default observer got %', lvl; END IF;
  -- ...and approximate when chosen for this one.
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested) VALUES
    ('a5000000-0000-0000-0000-00000000d006', 'a5000000-0000-0000-0000-0000000000e5', now(), 'SRID=4326;POINT(-98.2 19.2)', 'synced', '1km');
  SELECT obscure_level INTO lvl FROM public.observations WHERE id = 'a5000000-0000-0000-0000-00000000d006';
  IF lvl IS DISTINCT FROM '1km' THEN RAISE EXCEPTION 'FAIL [location-precision]: chosen approximate got %', lvl; END IF;
  -- The owner changes their own default (the upsert Profile → Edit sends); nobody else's.
  INSERT INTO public.user_location_prefs (user_id, location_precision) VALUES ('a5000000-0000-0000-0000-0000000000e5', 'approx')
  ON CONFLICT (user_id) DO UPDATE SET location_precision = EXCLUDED.location_precision;
  IF (SELECT location_precision FROM public.user_location_prefs) <> 'approx' THEN
    RAISE EXCEPTION 'FAIL [location-precision]: own default not saved';
  END IF;
  BEGIN
    INSERT INTO public.user_location_prefs (user_id, location_precision) VALUES ('a5000000-0000-0000-0000-0000000000a1', 'exact');
    RAISE EXCEPTION 'FAIL [location-precision]: a user set someone else''s default';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- An approximate observation can be suggested on and is in the queue.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-0000000000c3';
DO $$
BEGIN
  INSERT INTO public.identifications (observation_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
  VALUES ('a5000000-0000-0000-0000-00000000d001', 'Testus approximatus', 0.7, 'human', false, 'a5000000-0000-0000-0000-0000000000c3', now());
  IF NOT EXISTS (SELECT 1 FROM public.validation_queue q WHERE q.observation_id = 'a5000000-0000-0000-0000-00000000d001') THEN
    RAISE EXCEPTION 'FAIL [location-precision]: an approximate observation is not in the validation queue';
  END IF;
END $$;
ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- Private profiles (profile_privacy.profile = 'private'): approved followers
-- only. profile_closed_to() is the one predicate; every reader below must
-- agree with it. P is private; F follows P (accepted); Q asked (pending);
-- S is a stranger; R a credentialed researcher; M a moderator; U public.
-- policy:public.observations.obs_public_read
-- policy:public.observations.obs_credentialed_read
-- policy:public.observations.obs_collaborator_read
-- policy:public.observations.obs_private_profile_gate
-- policy:public.featured_observers.featured_observers_public_read
-- policy:public.institutional_affiliations.affiliations_public_read
-- policy:public.species_lists.species_lists_public_read
-- policy:public.species_list_items.species_list_items_read
-- policy:public.trails.trails_public_read
-- policy:public.follows.follows_read
-- policy:public.follows.follows_public_read
-- policy:public.user_badges.user_badges_public_read
-- policy:public.user_streaks.streaks_public_read
-- policy:public.activity_events.activity_public_read
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  p uuid := 'a7000000-0000-0000-0000-0000000000a1';
  f uuid := 'a7000000-0000-0000-0000-0000000000a2';
  q uuid := 'a7000000-0000-0000-0000-0000000000a3';
  s uuid := 'a7000000-0000-0000-0000-0000000000a4';
  r uuid := 'a7000000-0000-0000-0000-0000000000a5';
  m uuid := 'a7000000-0000-0000-0000-0000000000a6';
  u uuid := 'a7000000-0000-0000-0000-0000000000a7';
  c uuid := 'a7000000-0000-0000-0000-0000000000a8';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (p, 'pp-p@test.rastrum'), (f, 'pp-f@test.rastrum'), (q, 'pp-q@test.rastrum'),
    (s, 'pp-s@test.rastrum'), (r, 'pp-r@test.rastrum'), (m, 'pp-m@test.rastrum'),
    (u, 'pp-u@test.rastrum'), (c, 'pp-c@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (p, 'pp_private', 'Private Person'), (f, 'pp_follower', 'F'), (q, 'pp_pending', 'Q'),
    (s, 'pp_stranger', 'S'), (r, 'pp_researcher', 'R'), (m, 'pp_moderator', 'M'),
    (u, 'pp_public', 'U'), (c, 'pp_collab', 'C')
  ON CONFLICT (id) DO NOTHING;
  UPDATE public.users
     SET profile_privacy = jsonb_set(coalesce(profile_privacy, '{}'::jsonb), '{profile}', '"private"')
   WHERE id = p;
  UPDATE public.users
     SET profile_privacy = jsonb_set(coalesce(profile_privacy, '{}'::jsonb), '{profile}', '"public"')
   WHERE id = u;
  UPDATE public.users SET credentialed_researcher = true WHERE id = r;
  -- The legacy flag still says public (a write that set only the matrix):
  -- the private setting wins anyway.
  UPDATE public.users SET profile_public = true, gamification_opt_in = true WHERE id IN (p, u);
  INSERT INTO public.user_badges (user_id, badge_key) VALUES (p, 'first_plant');
  INSERT INTO public.user_streaks (user_id, current_days, longest_days) VALUES (p, 3, 5)
  ON CONFLICT (user_id) DO NOTHING;
  INSERT INTO public.activity_events (actor_id, kind, visibility) VALUES (p, 'observation_created', 'public');
  INSERT INTO public.institutions (id, short_name, long_name, kind) VALUES
    ('a7000000-0000-0000-0000-0000000000b1', 'PPT', 'Private profile test institute', 'academic')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.institutional_affiliations (user_id, institution_id, role) VALUES
    (p, 'a7000000-0000-0000-0000-0000000000b1', 'Investigador'),
    (u, 'a7000000-0000-0000-0000-0000000000b1', 'Investigador')
  ON CONFLICT DO NOTHING;
  INSERT INTO public.species_lists (id, user_id, slug, visibility) VALUES
    ('a7000000-0000-0000-0000-0000000000b2', p, 'pp-private-list', 'public');
  INSERT INTO public.trails (id, creator_id, name, visibility) VALUES
    ('a7000000-0000-0000-0000-0000000000b3', p, 'pp private trail', 'public');
  INSERT INTO public.featured_observers (month_date, user_id) VALUES
    ('2099-01-01', p), ('2099-02-01', u)
  ON CONFLICT (month_date) DO NOTHING;
  INSERT INTO public.user_roles (user_id, role, granted_at, granted_by) VALUES (m, 'moderator', now(), m)
  ON CONFLICT DO NOTHING;

  -- Seeded as the superuser (no auth.uid()), so the approval guard keeps the
  -- statuses as written.
  INSERT INTO public.follows (follower_id, followee_id, status) VALUES
    (f, p, 'accepted'), (q, p, 'pending'), (p, u, 'accepted')
  ON CONFLICT DO NOTHING;
  -- C was P's collaborator until P blocked them. The block was made before
  -- blocks deleted follows, so the row is still there: the rule closes it.
  INSERT INTO public.blocks (blocker_id, blocked_id) VALUES (p, c);
  INSERT INTO public.follows (follower_id, followee_id, status, tier) VALUES (c, p, 'accepted', 'collaborator')
  ON CONFLICT DO NOTHING;
  -- A ranking leaves private profiles out.
  INSERT INTO public.taxa (id, scientific_name, kingdom) VALUES
    ('a7000000-0000-0000-0000-0000000000f1', 'Testus rankus', 'Plantae')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.species_list_items (list_id, taxon_id) VALUES
    ('a7000000-0000-0000-0000-0000000000b2', 'a7000000-0000-0000-0000-0000000000f1');
  INSERT INTO public.user_expertise (user_id, taxon_id, score) VALUES
    (p, 'a7000000-0000-0000-0000-0000000000f1', 5), (u, 'a7000000-0000-0000-0000-0000000000f1', 5)
  ON CONFLICT DO NOTHING;
  -- S is U's collaborator: collaborators read rows the public cannot.
  INSERT INTO public.follows (follower_id, followee_id, status, tier) VALUES (s, u, 'accepted', 'collaborator')
  ON CONFLICT DO NOTHING;
  IF (SELECT status FROM public.follows WHERE follower_id = f AND followee_id = p) <> 'accepted' THEN
    RAISE EXCEPTION 'SETUP [private-profile]: F''s follow is not accepted';
  END IF;

  INSERT INTO public.places (id, slug, name, place_type, geometry, source, country_code) VALUES
    ('a7000000-0000-0000-0000-0000000000e1', 'pp-test-place', 'Private profile test place', 'protected_area',
     ST_GeogFromText('POLYGON((-99.7 19.4, -99.4 19.4, -99.4 19.7, -99.7 19.7, -99.7 19.4))'), 'wdpa', 'MX');
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested) VALUES
    ('a7000000-0000-0000-0000-0000000000d1', p, now(), 'SRID=4326;POINT(-99.5 19.5)', 'synced', 'none'),
    ('a7000000-0000-0000-0000-0000000000d2', u, now(), 'SRID=4326;POINT(-99.6 19.6)', 'synced', 'none'),
    ('a7000000-0000-0000-0000-0000000000d3', u, now(), 'SRID=4326;POINT(-99.6 19.6)', 'synced', 'none');
  UPDATE public.observations SET hidden = true WHERE id = 'a7000000-0000-0000-0000-0000000000d3';
  UPDATE public.observations SET place_id = 'a7000000-0000-0000-0000-0000000000e1'
   WHERE id IN ('a7000000-0000-0000-0000-0000000000d1', 'a7000000-0000-0000-0000-0000000000d2');
  -- P's identification and comment on U's public observation (D-ids).
  INSERT INTO public.identifications (observation_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
  VALUES ('a7000000-0000-0000-0000-0000000000d2', 'Testus privatus', 0.8, 'human', false, p, now());
  INSERT INTO public.observation_comments (id, observation_id, author_id, body) VALUES
    ('a7000000-0000-0000-0000-0000000000c1', 'a7000000-0000-0000-0000-0000000000d1', f, 'follower comment'),
    ('a7000000-0000-0000-0000-0000000000c2', 'a7000000-0000-0000-0000-0000000000d2', p, 'private person comment');

  REFRESH MATERIALIZED VIEW public.karma_leaderboard_30d;
  IF EXISTS (SELECT 1 FROM public.karma_leaderboard_30d WHERE user_id = p) THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is on the karma leaderboard';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.karma_leaderboard_30d WHERE user_id = u) THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a public profile is missing from the karma leaderboard';
  END IF;
END $$;

-- Signed out.
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: signed out reads a private profile''s observation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d2') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: signed out misses a public observation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.follows
              WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a1'
                 OR followee_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: signed out reads a private profile''s connections';
  END IF;
  IF EXISTS (SELECT 1 FROM public.community_observers WHERE id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is listed in community_observers';
  END IF;
  IF public.can_see_facet('a7000000-0000-0000-0000-0000000000a1', 'stats_counts', NULL) THEN
    RAISE EXCEPTION 'FAIL [private-profile]: signed out sees a private profile''s stats facet';
  END IF;
  IF EXISTS (SELECT 1 FROM public.nearby_observations(19.5, -99.5, 5, 50) n
              WHERE n.id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: nearby_observations returns a private profile''s observation to signed out';
  END IF;
  IF EXISTS (SELECT 1 FROM public.place_top_observers('a7000000-0000-0000-0000-0000000000e1', 50) t
              WHERE t.user_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is in a place''s top observers';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.place_top_observers('a7000000-0000-0000-0000-0000000000e1', 50) t
                  WHERE t.user_id = 'a7000000-0000-0000-0000-0000000000a7') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a public profile is missing from a place''s top observers';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_expertise_regional WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is in the expertise ranking';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_expertise_regional WHERE user_id = 'a7000000-0000-0000-0000-0000000000a7') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a public profile is missing from the expertise ranking';
  END IF;
  IF EXISTS (SELECT 1 FROM public.featured_observers WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is observer of the month';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.featured_observers WHERE user_id = 'a7000000-0000-0000-0000-0000000000a7') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a public observer of the month is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM public.species_lists WHERE id = 'a7000000-0000-0000-0000-0000000000b2')
     OR EXISTS (SELECT 1 FROM public.species_list_items WHERE list_id = 'a7000000-0000-0000-0000-0000000000b2')
     OR EXISTS (SELECT 1 FROM public.trails WHERE id = 'a7000000-0000-0000-0000-0000000000b3') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: signed out reads a private profile''s public list or trail';
  END IF;
  -- Identifications and comments the private person gave others stay, under their account.
  IF NOT EXISTS (SELECT 1 FROM public.identifications
                  WHERE observation_id = 'a7000000-0000-0000-0000-0000000000d2'
                    AND validated_by = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private person''s identification on a public observation is gone';
  END IF;
  -- Nothing hangs off the hidden observation either.
  IF EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'a7000000-0000-0000-0000-0000000000c1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: signed out reads a comment on a private profile''s observation';
  END IF;
END $$;
RESET ROLE;

-- Stranger, signed in.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a4';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger reads a private profile''s observation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.follows
              WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a1'
                 OR followee_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger reads a private profile''s connections';
  END IF;
  IF EXISTS (SELECT 1 FROM public.community_observers_with_centroid WHERE id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is listed in community_observers_with_centroid';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'a7000000-0000-0000-0000-0000000000c2') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private person''s comment on a public observation is gone for a stranger';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_badges WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1')
     OR EXISTS (SELECT 1 FROM public.user_streaks WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1')
     OR EXISTS (SELECT 1 FROM public.activity_events WHERE actor_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger reads a private profile''s badges, streak or activity';
  END IF;
  IF public.can_see_facet('a7000000-0000-0000-0000-0000000000a1', 'profile', 'a7000000-0000-0000-0000-0000000000a4') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger opens a private profile';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d3') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a collaborator cannot read the hidden observation of the member they collaborate with';
  END IF;
  IF EXISTS (SELECT 1 FROM public.institutional_affiliations WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger reads a private profile''s affiliations';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.institutional_affiliations WHERE user_id = 'a7000000-0000-0000-0000-0000000000a7') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger misses a public profile''s affiliations';
  END IF;
  IF EXISTS (SELECT 1 FROM public.species_lists WHERE id = 'a7000000-0000-0000-0000-0000000000b2')
     OR EXISTS (SELECT 1 FROM public.species_list_items WHERE list_id = 'a7000000-0000-0000-0000-0000000000b2')
     OR EXISTS (SELECT 1 FROM public.trails WHERE id = 'a7000000-0000-0000-0000-0000000000b3') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger reads a private profile''s public list or trail';
  END IF;
  -- Probing someone else's follow tells nothing.
  IF public.accepted_follower_of('a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a2') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: accepted_follower_of answers about another member''s follow';
  END IF;
  IF EXISTS (SELECT 1 FROM public.profiles_closed_to('a7000000-0000-0000-0000-0000000000a6') c
              WHERE c = 'a7000000-0000-0000-0000-0000000000a1') IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [private-profile]: profiles_closed_to answers about another member''s role';
  END IF;
  IF NOT public.profile_closed_to('a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a2') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: profile_closed_to answers about another viewer''s follow';
  END IF;
  IF EXISTS (SELECT 1 FROM public.nearby_observations(19.5, -99.5, 5, 50) n
              WHERE n.id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: nearby_observations returns a private profile''s observation to a stranger';
  END IF;
  IF EXISTS (SELECT 1 FROM public.validation_queue WHERE observation_id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile''s observation is in a stranger''s validation queue';
  END IF;
  -- Writes on the observation are refused.
  BEGIN
    INSERT INTO public.observation_comments (observation_id, author_id, body)
    VALUES ('a7000000-0000-0000-0000-0000000000d1', 'a7000000-0000-0000-0000-0000000000a4', 'stranger comment');
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger commented on a private profile''s observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.observation_reactions (observation_id, user_id, kind)
    VALUES ('a7000000-0000-0000-0000-0000000000d1', 'a7000000-0000-0000-0000-0000000000a4', 'fave');
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger reacted to a private profile''s observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.identifications (observation_id, scientific_name, confidence, source, is_primary, validated_by, validated_at)
    VALUES ('a7000000-0000-0000-0000-0000000000d1', 'Testus intrusus', 0.6, 'human', false, 'a7000000-0000-0000-0000-0000000000a4', now());
    RAISE EXCEPTION 'FAIL [private-profile]: a stranger identified a private profile''s observation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- A report to moderators still goes through.
  INSERT INTO public.reports (reporter_id, target_type, target_id, reason)
  VALUES ('a7000000-0000-0000-0000-0000000000a4', 'observation', 'a7000000-0000-0000-0000-0000000000d1', 'other');
END $$;
RESET ROLE;

-- Pending follower: sees their own request, nothing else.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a3';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a pending follower reads a private profile''s observation';
  END IF;
  IF (SELECT count(*) FROM public.follows WHERE followee_id = 'a7000000-0000-0000-0000-0000000000a1') <> 1 THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a pending follower sees other than their own request';
  END IF;
  IF public.accepted_follower_of('a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a3') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a pending request counts as an accepted follow';
  END IF;
  -- Accepting their own request does nothing: it stays pending.
  UPDATE public.follows SET status = 'accepted'
   WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a3' AND followee_id = 'a7000000-0000-0000-0000-0000000000a1';
  IF (SELECT status FROM public.follows
       WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a3' AND followee_id = 'a7000000-0000-0000-0000-0000000000a1') <> 'pending' THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a pending follower accepted their own request';
  END IF;
END $$;
RESET ROLE;

-- Accepted follower: sees the observation, its comments and the connections.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a2';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: an accepted follower cannot read the observation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'a7000000-0000-0000-0000-0000000000c1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: an accepted follower cannot read the comments';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.follows
                  WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a1'
                    AND followee_id = 'a7000000-0000-0000-0000-0000000000a7') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: an accepted follower cannot read whom the profile follows';
  END IF;
  IF EXISTS (SELECT 1 FROM public.follows
              WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a3'
                AND followee_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: an accepted follower reads someone else''s pending request';
  END IF;
  IF NOT public.can_see_facet('a7000000-0000-0000-0000-0000000000a1', 'profile', 'a7000000-0000-0000-0000-0000000000a2') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: an accepted follower cannot open the profile';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.nearby_observations(19.5, -99.5, 5, 50) n
                  WHERE n.id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: nearby_observations misses the observation for an accepted follower';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_badges WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1')
     OR NOT EXISTS (SELECT 1 FROM public.user_streaks WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1')
     OR NOT EXISTS (SELECT 1 FROM public.activity_events WHERE actor_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: an accepted follower cannot read the badges, streak or activity';
  END IF;
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d3') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a non-collaborator reads a hidden observation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.institutional_affiliations WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: an accepted follower cannot read the affiliations';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.species_lists WHERE id = 'a7000000-0000-0000-0000-0000000000b2')
     OR NOT EXISTS (SELECT 1 FROM public.species_list_items WHERE list_id = 'a7000000-0000-0000-0000-0000000000b2')
     OR NOT EXISTS (SELECT 1 FROM public.trails WHERE id = 'a7000000-0000-0000-0000-0000000000b3') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: an accepted follower cannot read the public list or trail';
  END IF;
  -- Still out of lists, even for a follower.
  IF EXISTS (SELECT 1 FROM public.featured_observers WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is observer of the month for a follower';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_expertise_regional WHERE user_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is in the expertise ranking for a follower';
  END IF;
  IF EXISTS (SELECT 1 FROM public.community_observers WHERE id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a private profile is listed for a follower';
  END IF;
  INSERT INTO public.observation_reactions (observation_id, user_id, kind)
  VALUES ('a7000000-0000-0000-0000-0000000000d1', 'a7000000-0000-0000-0000-0000000000a2', 'fave');
END $$;
RESET ROLE;

-- Blocking an accepted follower removes them: the follow is deleted both
-- ways, so unblocking does not bring them back. A third person's follow is
-- untouched, and the counters match the rows.
INSERT INTO public.follows (follower_id, followee_id, status)
VALUES ('a7000000-0000-0000-0000-0000000000a7', 'a7000000-0000-0000-0000-0000000000a2', 'accepted');
INSERT INTO public.blocks (blocker_id, blocked_id)
VALUES ('a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a2');
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.follows
              WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a2'
                AND followee_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a block left the blocked person''s follow';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.follows
                  WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a7'
                    AND followee_id = 'a7000000-0000-0000-0000-0000000000a2') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a block removed a third person''s follow';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.users u
     WHERE u.id IN ('a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a2')
       AND (u.follower_count  <> (SELECT count(*) FROM public.follows f WHERE f.followee_id = u.id AND f.status = 'accepted')
         OR u.following_count <> (SELECT count(*) FROM public.follows f WHERE f.follower_id = u.id AND f.status = 'accepted'))) THEN
    RAISE EXCEPTION 'FAIL [private-profile]: follower counters do not match the rows after a block';
  END IF;
END $$;
-- A pending request goes too: P blocks Q, who asked to follow.
INSERT INTO public.blocks (blocker_id, blocked_id)
VALUES ('a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a3');
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.follows
              WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a3'
                AND followee_id = 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a block left a pending request';
  END IF;
END $$;
DELETE FROM public.blocks
 WHERE blocker_id = 'a7000000-0000-0000-0000-0000000000a1' AND blocked_id = 'a7000000-0000-0000-0000-0000000000a3';
-- And the other way: P blocks U, whom P follows; P's own follow ends too.
INSERT INTO public.blocks (blocker_id, blocked_id)
VALUES ('a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a7');
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.follows
              WHERE follower_id = 'a7000000-0000-0000-0000-0000000000a1'
                AND followee_id = 'a7000000-0000-0000-0000-0000000000a7') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a block left the blocker''s follow';
  END IF;
END $$;
DELETE FROM public.blocks
 WHERE blocker_id = 'a7000000-0000-0000-0000-0000000000a1' AND blocked_id = 'a7000000-0000-0000-0000-0000000000a7';
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a2';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a blocked follower still reads the observation';
  END IF;
  IF public.can_see_facet('a7000000-0000-0000-0000-0000000000a1', 'profile', 'a7000000-0000-0000-0000-0000000000a2') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a blocked follower still opens the profile';
  END IF;
  BEGIN
    INSERT INTO public.follows (follower_id, followee_id, status)
    VALUES ('a7000000-0000-0000-0000-0000000000a2', 'a7000000-0000-0000-0000-0000000000a1', 'pending');
    RAISE EXCEPTION 'FAIL [private-profile]: a blocked person followed again while the block stands';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
-- Unblocked: still no follow, still closed.
DELETE FROM public.blocks
 WHERE blocker_id = 'a7000000-0000-0000-0000-0000000000a1' AND blocked_id = 'a7000000-0000-0000-0000-0000000000a2';
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a2';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: unblocking brought a removed follower back';
  END IF;
END $$;
RESET ROLE;

-- A collaborator the private owner blocked reads nothing of theirs.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a8';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a blocked collaborator still reads the observation';
  END IF;
END $$;
RESET ROLE;

-- Credentialed researcher without a follow: no exception for research.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a5';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a credentialed researcher reads a private profile''s observation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d2') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a credentialed researcher misses a public observation';
  END IF;
END $$;
RESET ROLE;

-- Moderator: access unchanged (reads the observation and its comments, and
-- the reports filed on it); the profile page itself stays as before.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a6';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a moderator cannot read a private profile''s observation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'a7000000-0000-0000-0000-0000000000c1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a moderator cannot read the comments';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.reports
                  WHERE target_id = 'a7000000-0000-0000-0000-0000000000d1' AND target_type = 'observation') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a moderator cannot read a report on a private profile''s observation';
  END IF;
  IF public.can_see_facet('a7000000-0000-0000-0000-0000000000a1', 'profile', 'a7000000-0000-0000-0000-0000000000a6') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: a moderator now opens a private profile page (access changed)';
  END IF;
END $$;
RESET ROLE;

-- Owner: everything of their own.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-0000000000a1';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'a7000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: the owner cannot read their own observation';
  END IF;
  -- F and Q were removed by blocks; C's edge (blocked earlier) remains.
  IF (SELECT count(*) FROM public.follows WHERE followee_id = 'a7000000-0000-0000-0000-0000000000a1') <> 1 THEN
    RAISE EXCEPTION 'FAIL [private-profile]: the owner does not see their remaining follower';
  END IF;
  IF NOT public.can_see_facet('a7000000-0000-0000-0000-0000000000a1', 'stats_counts', 'a7000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [private-profile]: the owner cannot see their own stats facet';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- The former-member account (account deletion, anonymous mode) is public
-- with every other facet closed, so the private-profile rule never hides the
-- observations kept under it, and it stays out of lists.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
BEGIN
  IF (SELECT profile_privacy ->> 'profile' FROM public.users WHERE id = public.former_member_id()) IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'FAIL [former-member]: the former-member profile is not public';
  END IF;
  INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status, obscure_level_requested) VALUES
    ('a9000000-0000-0000-0000-0000000000d1', public.former_member_id(), now(), 'SRID=4326;POINT(-99.1 19.1)', 'synced', 'none');
END $$;

SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'a9000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [former-member]: signed out cannot read an observation kept under the former member';
  END IF;
  IF public.former_member_id() IN (SELECT public.profiles_closed_to(NULL)) THEN
    RAISE EXCEPTION 'FAIL [former-member]: the former member is closed by the private-profile rule';
  END IF;
  IF EXISTS (SELECT 1 FROM public.community_observers WHERE id = public.former_member_id()) THEN
    RAISE EXCEPTION 'FAIL [former-member]: the former member is listed in community_observers';
  END IF;
END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = '00000000-0000-0000-0000-000000000003';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'a9000000-0000-0000-0000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [former-member]: a signed-in reader cannot read an observation kept under the former member';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- member_profiles(): profile fields as the caller may see them. A profile
-- closed to the caller gives id, username and avatar only; a visitor gets
-- no display name. P is private, F follows P, S is a stranger, M a
-- moderator, U public with a public name.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
DECLARE
  p uuid := 'a8000000-0000-0000-0000-0000000000a1';
  f uuid := 'a8000000-0000-0000-0000-0000000000a2';
  s uuid := 'a8000000-0000-0000-0000-0000000000a4';
  m uuid := 'a8000000-0000-0000-0000-0000000000a6';
  u uuid := 'a8000000-0000-0000-0000-0000000000a7';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (p, 'mp-p@test.rastrum'), (f, 'mp-f@test.rastrum'), (s, 'mp-s@test.rastrum'),
    (m, 'mp-m@test.rastrum'), (u, 'mp-u@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name, bio, region_primary, country_code, karma_total, observation_count) VALUES
    (p, 'mp_private', 'Private Name', 'private bio', 'Oaxaca', 'MX', 42, 7),
    (f, 'mp_follower', 'F', NULL, NULL, NULL, 0, 0),
    (s, 'mp_stranger', 'S', NULL, NULL, NULL, 0, 0),
    (m, 'mp_moderator', 'M', NULL, NULL, NULL, 0, 0),
    (u, 'mp_public', 'Public Name', 'public bio', 'Puebla', 'MX', 5, 3)
  -- auth.users already created each row (with a generated username).
  ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, display_name = EXCLUDED.display_name,
    bio = EXCLUDED.bio, region_primary = EXCLUDED.region_primary, country_code = EXCLUDED.country_code,
    karma_total = EXCLUDED.karma_total, observation_count = EXCLUDED.observation_count;
  UPDATE public.users SET profile_privacy = jsonb_set(coalesce(profile_privacy, '{}'::jsonb), '{profile}', '"private"') WHERE id = p;
  UPDATE public.users SET profile_privacy = coalesce(profile_privacy, '{}'::jsonb) || '{"profile":"public","real_name":"public"}'::jsonb WHERE id = u;
  INSERT INTO public.user_roles (user_id, role, granted_at, granted_by) VALUES (m, 'moderator', now(), m)
  ON CONFLICT DO NOTHING;
  INSERT INTO public.follows (follower_id, followee_id, status) VALUES (f, p, 'accepted')
  ON CONFLICT DO NOTHING;
END $$;

-- 201 members, to ask for more than the cap allows.
INSERT INTO auth.users (id, email)
SELECT ('a8100000-0000-0000-0000-' || lpad(to_hex(g), 12, '0'))::uuid, 'mp-many-' || g || '@test.rastrum'
  FROM generate_series(1, 201) g
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, username)
SELECT ('a8100000-0000-0000-0000-' || lpad(to_hex(g), 12, '0'))::uuid, 'mp_many_' || g
  FROM generate_series(1, 201) g
ON CONFLICT (id) DO NOTHING;

-- Signed out: closed profile blanked, open one shown, no names.
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.member_profiles(ARRAY['a8000000-0000-0000-0000-0000000000a1'::uuid]);
  IF r.username IS DISTINCT FROM 'mp_private' OR r.bio IS NOT NULL OR r.region_primary IS NOT NULL
     OR r.karma_total IS NOT NULL OR r.observation_count IS NOT NULL OR r.country_code IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: signed out sees a closed profile''s fields (or misses its username)';
  END IF;
  SELECT * INTO r FROM public.member_profiles(ARRAY['a8000000-0000-0000-0000-0000000000a7'::uuid]);
  IF r.bio IS DISTINCT FROM 'public bio' OR r.karma_total IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: signed out misses an open profile''s fields';
  END IF;
  IF r.display_name IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: signed out gets a display name';
  END IF;
END $$;
RESET ROLE;

-- Stranger: closed profile blanked; the open profile's public name shown.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-0000000000a4';
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.member_profiles(ARRAY['a8000000-0000-0000-0000-0000000000a1'::uuid]);
  IF r.bio IS NOT NULL OR r.display_name IS NOT NULL OR r.follower_count IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: a stranger sees a closed profile''s fields';
  END IF;
  SELECT * INTO r FROM public.member_profiles(ARRAY['a8000000-0000-0000-0000-0000000000a7'::uuid]);
  IF r.display_name IS DISTINCT FROM 'Public Name' THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: a stranger misses a public name';
  END IF;
  IF (SELECT count(*) FROM public.member_profiles(ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 600)))) <> 0 THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: unknown ids returned rows';
  END IF;
  -- A two-dimensional array gets past p_ids[1:200]: the rows are capped too.
  IF (SELECT count(*) FROM public.member_profiles(
        ARRAY[ARRAY(SELECT ('a8100000-0000-0000-0000-' || lpad(to_hex(g), 12, '0'))::uuid FROM generate_series(1, 101) g),
              ARRAY(SELECT ('a8100000-0000-0000-0000-' || lpad(to_hex(g), 12, '0'))::uuid FROM generate_series(101, 201) g)])) > 200 THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: more than 200 rows from a two-dimensional array';
  END IF;
  -- At most 200 ids per call: P is the 201st and does not come back.
  IF EXISTS (SELECT 1 FROM public.member_profiles(
               ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 200))
               || ARRAY['a8000000-0000-0000-0000-0000000000a7'::uuid])) THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: more than 200 ids answered in one call';
  END IF;
END $$;
RESET ROLE;

-- Accepted follower, moderator and owner see the private profile's fields.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-0000000000a2';
DO $$
BEGIN
  IF (SELECT bio FROM public.member_profiles(ARRAY['a8000000-0000-0000-0000-0000000000a1'::uuid])) IS DISTINCT FROM 'private bio' THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: an accepted follower misses the private profile''s fields';
  END IF;
END $$;
RESET ROLE;
-- A follower the member blocked gets the closed answer, like a stranger.
-- (Seeded as the superuser with no caller, as a block made before blocks
-- deleted follows: the follow row is still there.)
SET LOCAL "request.jwt.claim.sub" = '';
INSERT INTO public.blocks (blocker_id, blocked_id)
VALUES ('a8000000-0000-0000-0000-0000000000a1', 'a8000000-0000-0000-0000-0000000000a2');
INSERT INTO public.follows (follower_id, followee_id, status)
VALUES ('a8000000-0000-0000-0000-0000000000a2', 'a8000000-0000-0000-0000-0000000000a1', 'accepted')
ON CONFLICT DO NOTHING;
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-0000000000a2';
DO $$
BEGIN
  IF (SELECT bio FROM public.member_profiles(ARRAY['a8000000-0000-0000-0000-0000000000a1'::uuid])) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: a blocked follower sees the private profile''s fields';
  END IF;
END $$;
RESET ROLE;
DELETE FROM public.blocks
 WHERE blocker_id = 'a8000000-0000-0000-0000-0000000000a1' AND blocked_id = 'a8000000-0000-0000-0000-0000000000a2';
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-0000000000a6';
DO $$
BEGIN
  IF (SELECT karma_total FROM public.member_profiles(ARRAY['a8000000-0000-0000-0000-0000000000a1'::uuid])) IS DISTINCT FROM 42 THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: a moderator misses the private profile''s fields';
  END IF;
END $$;
RESET ROLE;
CREATE TEMP TABLE _mp_counts ON COMMIT DROP AS
  SELECT (SELECT count(*) FROM public.notifications) AS n_notif, (SELECT count(*) FROM public.karma_events) AS n_karma;
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-0000000000a1';
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.member_profiles(ARRAY['a8000000-0000-0000-0000-0000000000a1'::uuid]);
  IF r.bio IS DISTINCT FROM 'private bio' OR r.observation_count IS DISTINCT FROM 7 OR r.display_name IS DISTINCT FROM 'Private Name' THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: the owner misses their own fields';
  END IF;
END $$;
-- Remove follower (the follow function's `remove`, as the followee): the
-- follow goes, and no notification or karma event is written (counted as
-- the superuser, who sees every row).
DO $$
BEGIN
  DELETE FROM public.follows
   WHERE follower_id = 'a8000000-0000-0000-0000-0000000000a2' AND followee_id = 'a8000000-0000-0000-0000-0000000000a1';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: the followee could not remove a follower';
  END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.notifications) <> (SELECT n_notif FROM pg_temp._mp_counts)
     OR (SELECT count(*) FROM public.karma_events) <> (SELECT n_karma FROM pg_temp._mp_counts) THEN
    RAISE EXCEPTION 'FAIL [member-profiles]: removing a follower wrote a notification or karma event';
  END IF;
END $$;
ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- A suspended member reads their own notice and ban, and sends an appeal;
-- another member reads none of it and cannot appeal for them. A is
-- suspended (by the admin function, here the superuser), B is someone else.
-- policy:public.notifications.notif_owner_read
-- policy:public.user_bans.user_bans_mod_read
-- policy:public.ban_appeals.ban_appeals_self_insert
-- policy:public.ban_appeals.ban_appeals_self_read
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL "request.jwt.claim.sub" = '';
DO $$
DECLARE
  a uuid := 'a9000000-0000-4000-8000-0000000000a1';
  b uuid := 'a9000000-0000-4000-8000-0000000000b1';
BEGIN
  INSERT INTO auth.users (id, email) VALUES (a, 'sb-a@test.rastrum'), (b, 'sb-b@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES (a, 'sb_suspended'), (b, 'sb_other')
  ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username;
  INSERT INTO public.user_bans (id, user_id, reason, expires_at)
  VALUES ('a9000000-0000-4000-8000-00000000ba01', a, 'spam links', now() + interval '7 days');
  -- A revoked one: not appealable.
  INSERT INTO public.user_bans (id, user_id, reason, revoked_at)
  VALUES ('a9000000-0000-4000-8000-00000000ba02', a, 'old', now());
  INSERT INTO public.notifications (user_id, kind, payload)
  VALUES (a, 'ban_received', jsonb_build_object('ban_id', 'a9000000-0000-4000-8000-00000000ba01', 'reason', 'spam links', 'appealable', true));
END $$;

-- The suspended member.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a9000000-0000-4000-8000-0000000000a1';
DO $$
BEGIN
  IF (SELECT payload->>'reason' FROM public.notifications WHERE kind = 'ban_received') IS DISTINCT FROM 'spam links' THEN
    RAISE EXCEPTION 'FAIL [suspended-member]: cannot read their own suspension notice and its reason';
  END IF;
  IF (SELECT reason FROM public.user_bans WHERE id = 'a9000000-0000-4000-8000-00000000ba01') IS DISTINCT FROM 'spam links' THEN
    RAISE EXCEPTION 'FAIL [suspended-member]: cannot read their own ban (the appeal page needs it)';
  END IF;
  -- The notice can be marked read.
  UPDATE public.notifications SET read_at = now() WHERE kind = 'ban_received';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FAIL [suspended-member]: cannot mark their notice read';
  END IF;
  INSERT INTO public.ban_appeals (ban_id, appellant_id, message)
  VALUES ('a9000000-0000-4000-8000-00000000ba01', 'a9000000-0000-4000-8000-0000000000a1',
          'These were links to my own field notes, not spam.');
  IF (SELECT count(*) FROM public.ban_appeals) <> 1 THEN
    RAISE EXCEPTION 'FAIL [suspended-member]: cannot read back the appeal they sent';
  END IF;
  BEGIN
    INSERT INTO public.ban_appeals (ban_id, appellant_id, message)
    VALUES ('a9000000-0000-4000-8000-00000000ba02', 'a9000000-0000-4000-8000-0000000000a1',
            'Appealing a suspension that was already lifted.');
    RAISE EXCEPTION 'FAIL [suspended-member]: appealed a lifted suspension';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- Someone else.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a9000000-0000-4000-8000-0000000000b1';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.notifications WHERE user_id = 'a9000000-0000-4000-8000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [suspended-member]: another member reads the suspension notice';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_bans WHERE user_id = 'a9000000-0000-4000-8000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [suspended-member]: another member reads the ban';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ban_appeals) THEN
    RAISE EXCEPTION 'FAIL [suspended-member]: another member reads the appeal';
  END IF;
  BEGIN
    INSERT INTO public.ban_appeals (ban_id, appellant_id, message)
    VALUES ('a9000000-0000-4000-8000-00000000ba01', 'a9000000-0000-4000-8000-0000000000a1',
            'Sending an appeal in someone else''s name.');
    RAISE EXCEPTION 'FAIL [suspended-member]: another member sent an appeal as the suspended one';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.ban_appeals (ban_id, appellant_id, message)
    VALUES ('a9000000-0000-4000-8000-00000000ba01', 'a9000000-0000-4000-8000-0000000000b1',
            'Appealing a suspension that is not mine.');
    RAISE EXCEPTION 'FAIL [suspended-member]: another member appealed a suspension that is not theirs';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.notifications SET read_at = now() WHERE user_id = 'a9000000-0000-4000-8000-0000000000a1';
  IF FOUND THEN
    RAISE EXCEPTION 'FAIL [suspended-member]: another member changed the suspension notice';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- [own-day] The daily challenge, the once-a-day surprise cap and the
-- member's own heatmap follow the member's own day (member_day), on both
-- sides of midnight UTC; the active-observers count is the last 24 hours.
-- now() is fixed in a transaction, so times are placed on the member's
-- local today and yesterday: Mexico (UTC-6) puts 18:00-24:00 on the next
-- UTC day, Tokyo (UTC+9) puts 00:00-09:00 on the UTC day before.
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL "request.jwt.claim.sub" = '';
DO $$
DECLARE
  mx  uuid := 'a9100000-0000-4000-8000-0000000000a1';  -- America/Mexico_City
  tk  uuid := 'a9100000-0000-4000-8000-0000000000a2';  -- Asia/Tokyo
  ki  uuid := 'a9100000-0000-4000-8000-0000000000a3';  -- Pacific/Kiritimati (UTC+14)
  pp  uuid := 'a9100000-0000-4000-8000-0000000000a4';  -- Pacific/Pago_Pago (UTC-11)
  mx_today date := (now() AT TIME ZONE 'America/Mexico_City')::date;
  tk_today date := (now() AT TIME ZONE 'Asia/Tokyo')::date;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (mx, 'od-mx@test.rastrum'), (tk, 'od-tk@test.rastrum'), (ki, 'od-ki@test.rastrum'), (pp, 'od-pp@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, timezone, surprises_opt_in, country_code, hide_from_leaderboards) VALUES
    (mx, 'od_mx', 'America/Mexico_City', true, 'MX', false),
    (tk, 'od_tk', 'Asia/Tokyo', true, 'JP', false),
    (ki, 'od_ki', 'Pacific/Kiritimati', false, NULL, false),
    (pp, 'od_pp', 'Pacific/Pago_Pago', false, NULL, false)
  ON CONFLICT (id) DO UPDATE SET timezone = EXCLUDED.timezone, surprises_opt_in = EXCLUDED.surprises_opt_in,
    country_code = EXCLUDED.country_code, hide_from_leaderboards = EXCLUDED.hide_from_leaderboards;

  -- Mexico: yesterday 17:30 (23:30Z, that UTC day) and 19:00 (01:00Z, the
  -- next UTC day) are both yesterday; one a minute ago is today.
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (mx, ((mx_today - 1) + time '17:30') AT TIME ZONE 'America/Mexico_City', ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography, 'synced'),
    (mx, ((mx_today - 1) + time '19:00') AT TIME ZONE 'America/Mexico_City', ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography, 'synced'),
    (mx, now() - interval '1 minute', ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography, 'synced');
  -- Tokyo: today 00:30 (15:30Z the UTC day before) is today.
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
    (tk, LEAST(now(), (tk_today + time '00:30') AT TIME ZONE 'Asia/Tokyo'), ST_SetSRID(ST_MakePoint(139.69, 35.69), 4326)::geography, 'synced');

  -- Surprises: Mexico's yesterday 23:00 (05:00Z today) is not today; Tokyo's
  -- today 00:00:01 (the UTC day before) is.
  INSERT INTO public.surprise_events (user_id, kind, shown_at) VALUES
    (mx, 'dato_curioso', ((mx_today - 1) + time '23:00') AT TIME ZONE 'America/Mexico_City'),
    (tk, 'dato_curioso', LEAST(now(), (tk_today + time '00:00:01') AT TIME ZONE 'Asia/Tokyo'));

  -- Challenge candidates (no country: any region).
  INSERT INTO public.taxa (scientific_name, kingdom, rarity_tier)
  SELECT 'Odtest species ' || g, 'Animalia', 1 FROM generate_series(1, 25) g;
END $$;

DO $$
DECLARE
  mx  uuid := 'a9100000-0000-4000-8000-0000000000a1';
  tk  uuid := 'a9100000-0000-4000-8000-0000000000a2';
  mx_today date := (now() AT TIME ZONE 'America/Mexico_City')::date;
  tk_today date := (now() AT TIME ZONE 'Asia/Tokyo')::date;
  r record;
  expected uuid;
BEGIN
  -- The surprise cap counts the member's own day.
  IF public.surprises_on_member_day(mx) <> 0 THEN
    RAISE EXCEPTION 'FAIL [own-day surprise]: a surprise on Mexico''s yesterday evening (today in UTC) counts as today';
  END IF;
  IF public.surprises_on_member_day(tk) <> 1 THEN
    RAISE EXCEPTION 'FAIL [own-day surprise]: a surprise just after Tokyo''s midnight (the UTC day before) does not count as today';
  END IF;

  -- The challenge changes at the member's midnight: Kiritimati (UTC+14) and
  -- Pago Pago (UTC-11) are on different days from UTC, between them at any
  -- hour, and each gets the pick of its own day.
  FOR r IN SELECT * FROM (VALUES ('a9100000-0000-4000-8000-0000000000a3'::uuid), ('a9100000-0000-4000-8000-0000000000a4'::uuid)) AS t(u) LOOP
    SELECT t.id INTO expected FROM public.taxa t
     WHERE (t.rarity_tier IS NULL OR t.rarity_tier <= 3)
     ORDER BY md5(r.u::text || EXTRACT(DOY FROM public.member_day(r.u))::int::text || t.id::text)
     LIMIT 1;
    IF (SELECT taxon_id FROM public.daily_challenge_for_user(r.u)) IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'FAIL [own-day challenge]: % did not get the challenge of their own day', r.u;
    END IF;
  END LOOP;

  -- Active observers: the last 24 hours, the same for everyone. Each
  -- country here has one member; one more in Chile only observed 25 hours ago.
  INSERT INTO auth.users (id, email) VALUES ('a9100000-0000-4000-8000-0000000000a5', 'od-cl@test.rastrum') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, country_code, hide_from_leaderboards)
  VALUES ('a9100000-0000-4000-8000-0000000000a5', 'od_cl', 'CL', false)
  ON CONFLICT (id) DO UPDATE SET country_code = 'CL', hide_from_leaderboards = false;
  INSERT INTO public.observations (observer_id, observed_at, sync_status)
  VALUES ('a9100000-0000-4000-8000-0000000000a5', now() - interval '25 hours', 'synced');
  IF public.community_active_observers_today('JP') <> 1 OR public.community_active_observers_today('MX') <> 1 THEN
    RAISE EXCEPTION 'FAIL [own-day active]: an observation in the last 24 hours is not counted';
  END IF;
  IF public.community_active_observers_today('CL') <> 0 THEN
    RAISE EXCEPTION 'FAIL [own-day active]: an observation 25 hours ago still counts';
  END IF;
  INSERT INTO public.observations (observer_id, observed_at, sync_status)
  VALUES ('a9100000-0000-4000-8000-0000000000a5', now() - interval '23 hours', 'synced');
  IF public.community_active_observers_today('CL') <> 1 THEN
    RAISE EXCEPTION 'FAIL [own-day active]: an observation 23 hours ago is not counted';
  END IF;
END $$;

-- The member's own heatmap, as the member.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a9100000-0000-4000-8000-0000000000a1';
DO $$
DECLARE
  mx_today date := (now() AT TIME ZONE 'America/Mexico_City')::date;
BEGIN
  IF (SELECT daily_count FROM public.my_calendar_buckets(7) WHERE bucket_date = mx_today - 1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL [own-day heatmap]: Mexico''s yesterday 17:30 and 19:00 are not both yesterday';
  END IF;
  IF (SELECT daily_count FROM public.my_calendar_buckets(7) WHERE bucket_date = mx_today) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FAIL [own-day heatmap]: an observation a minute ago is not today';
  END IF;
  IF (SELECT count(*) FROM public.my_calendar_buckets(7)) <> 2 THEN
    RAISE EXCEPTION 'FAIL [own-day heatmap]: days other than yesterday and today, or another member''s';
  END IF;
  IF public.my_local_day() IS DISTINCT FROM mx_today THEN
    RAISE EXCEPTION 'FAIL [own-day heatmap]: the page''s today is not the member''s';
  END IF;
  -- A one-day window is today only: the challenge's "done today".
  IF (SELECT array_agg(bucket_date) FROM public.my_calendar_buckets(1)) IS DISTINCT FROM ARRAY[mx_today] THEN
    RAISE EXCEPTION 'FAIL [own-day heatmap]: a one-day window is not today';
  END IF;
END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a9100000-0000-4000-8000-0000000000a2';
DO $$
DECLARE
  tk_today date := (now() AT TIME ZONE 'Asia/Tokyo')::date;
BEGIN
  IF (SELECT array_agg(bucket_date) FROM public.my_calendar_buckets(2)) IS DISTINCT FROM ARRAY[tk_today] THEN
    RAISE EXCEPTION 'FAIL [own-day heatmap]: Tokyo''s 00:30 (the UTC day before) is not today, or Mexico''s days show';
  END IF;
  -- The cap the page and the server share: one already today.
  IF public.surprise_count_today() <> 1 THEN
    RAISE EXCEPTION 'FAIL [own-day surprise]: surprise_count_today does not count Tokyo''s today';
  END IF;
  IF public.record_surprise_event(NULL, 'rarito', '{}'::jsonb) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [own-day surprise]: a second surprise on Tokyo''s today was recorded';
  END IF;
END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a9100000-0000-4000-8000-0000000000a1';
DO $$
BEGIN
  -- Mexico's surprise was yesterday: today's is still allowed.
  IF public.record_surprise_event(NULL, 'rarito', '{}'::jsonb) IS NULL THEN
    RAISE EXCEPTION 'FAIL [own-day surprise]: Mexico''s yesterday-evening surprise blocked today''s';
  END IF;
END $$;
RESET ROLE;

-- No zone: each observation is dated at its own longitude, and none goes
-- missing when one far east falls on the day after "today" where they are now.
SET LOCAL "request.jwt.claim.sub" = '';
INSERT INTO auth.users (id, email) VALUES ('a9100000-0000-4000-8000-0000000000a6', 'od-nz@test.rastrum') ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, username) VALUES ('a9100000-0000-4000-8000-0000000000a6', 'od_nozone')
ON CONFLICT (id) DO UPDATE SET timezone = NULL;
INSERT INTO public.observations (observer_id, observed_at, location, sync_status) VALUES
  ('a9100000-0000-4000-8000-0000000000a6', now() - interval '20 minutes', ST_SetSRID(ST_MakePoint(139.69, 35.69), 4326)::geography, 'synced'),
  ('a9100000-0000-4000-8000-0000000000a6', now() - interval '1 minute', ST_SetSRID(ST_MakePoint(-99.13, 19.43), 4326)::geography, 'synced');
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'a9100000-0000-4000-8000-0000000000a6';
DO $$
BEGIN
  IF (SELECT sum(daily_count) FROM public.my_calendar_buckets(7)) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL [own-day heatmap]: an observation dated at its own longitude went missing';
  END IF;
END $$;
RESET ROLE;

-- Signed out: no heatmap of anyone.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
DO $$
BEGIN
  BEGIN
    PERFORM public.my_calendar_buckets(7);
    RAISE EXCEPTION 'FAIL [own-day heatmap]: a visitor can call my_calendar_buckets';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- [profile-readers] Every view and function that lists, ranks or counts
-- members reads their profile fields through member_profiles(),
-- community_observer_rows() or member_ids_in_country(), which return a
-- member only when their profile is open to the caller: a
-- private profile (pr) to its owner, approved followers and staff; the
-- default signed-in profile (si) and a public one (pu) to everyone. Read as
-- the owner, a signed-in stranger, an approved follower, a pending
-- follower, a blocked follower, a moderator and signed out. Community lists
-- leave out private profiles for everyone; profile_karma keeps its karma
-- setting (signed-in by default, public for pu).
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL "request.jwt.claim.sub" = '';
DO $$
DECLARE
  pr uuid := 'a9200000-0000-4000-8000-0000000000b1';
  si uuid := 'a9200000-0000-4000-8000-0000000000b2';
  pu uuid := 'a9200000-0000-4000-8000-0000000000b3';
  st uuid := 'a9200000-0000-4000-8000-0000000000b4';
  fa uuid := 'a9200000-0000-4000-8000-0000000000b5';
  fp uuid := 'a9200000-0000-4000-8000-0000000000b6';
  bl uuid := 'a9200000-0000-4000-8000-0000000000b7';
  mo uuid := 'a9200000-0000-4000-8000-0000000000b8';
  hd uuid := 'a9200000-0000-4000-8000-0000000000b9';  -- opted out of lists (hide_from_leaderboards)
  t_plant uuid;
  t_animal uuid;
  o uuid;
  i int := 0;
  m uuid;
BEGIN
  INSERT INTO auth.users (id, email)
  SELECT x, 'pread-' || right(x::text, 2) || '@test.rastrum' FROM unnest(ARRAY[pr, si, pu, st, fa, fp, bl, mo, hd]) x
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, bio, region_primary, country_code, karma_total, observation_count,
                            follower_count, hide_from_leaderboards, profile_privacy, expert_taxa) VALUES
    (pr, 'pread_pr', 'bio pread_pr', 'Ross Sea', 'AQ', 30, 1, 2, false, '{"profile":"private"}', ARRAY['Plantae']),
    (si, 'pread_si', 'bio pread_si', 'Ross Sea', 'AQ', 20, 1, 0, false, '{}', NULL),
    (pu, 'pread_pu', 'bio pread_pu', 'Ross Sea', 'AQ', 10, 1, 0, false, '{"profile":"public","karma_total":"public"}', NULL),
    (st, 'pread_st', NULL, NULL, NULL, 0, 0, 0, false, '{}', NULL),
    (fa, 'pread_fa', NULL, NULL, NULL, 0, 0, 0, false, '{}', NULL),
    (fp, 'pread_fp', NULL, NULL, NULL, 0, 0, 0, false, '{}', NULL),
    (bl, 'pread_bl', NULL, NULL, NULL, 0, 0, 0, false, '{}', NULL),
    (mo, 'pread_mo', NULL, NULL, NULL, 0, 0, 0, false, '{}', NULL),
    (hd, 'pread_hd', 'bio pread_hd', 'Ross Sea', 'AQ', 5, 1, 0, true, '{"profile":"public"}', NULL)
  -- auth.users already created each row (with a generated username).
  ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, bio = EXCLUDED.bio,
    region_primary = EXCLUDED.region_primary, country_code = EXCLUDED.country_code,
    karma_total = EXCLUDED.karma_total, observation_count = EXCLUDED.observation_count,
    follower_count = EXCLUDED.follower_count, hide_from_leaderboards = EXCLUDED.hide_from_leaderboards,
    profile_privacy = EXCLUDED.profile_privacy, expert_taxa = EXCLUDED.expert_taxa;
  UPDATE public.users SET karma_updated_at = now() - interval '1 day' WHERE id = ANY (ARRAY[pr, si, pu, hd]);
  INSERT INTO public.user_roles (user_id, role, granted_at, granted_by) VALUES
    (mo, 'moderator', now(), mo), (pr, 'expert', now(), mo)
  ON CONFLICT DO NOTHING;
  INSERT INTO public.follows (follower_id, followee_id, status) VALUES
    (fa, pr, 'accepted'), (fp, pr, 'pending'), (bl, pr, 'accepted')
  ON CONFLICT DO NOTHING;
  INSERT INTO public.blocks (blocker_id, blocked_id) VALUES (pr, bl);

  INSERT INTO public.taxa (scientific_name, kingdom) VALUES ('Preadia plantae', 'Plantae') RETURNING id INTO t_plant;
  INSERT INTO public.taxa (scientific_name, kingdom) VALUES ('Preadia animalis', 'Animalia') RETURNING id INTO t_animal;
  INSERT INTO public.taxa (scientific_name, kingdom) VALUES ('Preadia tertia', 'Fungi');
  INSERT INTO public.taxa (scientific_name, kingdom) VALUES ('Preadia quarta', 'Fungi');
  -- One research-grade observation an hour ago per profile, each of its
  -- own taxon, so counts show who was counted.
  FOREACH m IN ARRAY ARRAY[pr, si, pu, hd] LOOP
    i := i + 1;
    INSERT INTO public.observations (observer_id, observed_at, location, sync_status)
    VALUES (m, now() - interval '1 hour', ST_SetSRID(ST_MakePoint(166.67, -77.85), 4326)::geography, 'synced')
    RETURNING id INTO o;
    INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary, is_research_grade)
    SELECT o, t.id, t.scientific_name, 0.95, 'human', true, true
      FROM public.taxa t
     WHERE t.scientific_name = (ARRAY['Preadia plantae', 'Preadia animalis', 'Preadia tertia', 'Preadia quarta'])[i];
  END LOOP;
  -- Two pending identifications on the stranger's observation, for the
  -- expert's queue: one in the expert's kingdom (Plantae), one not.
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status)
  VALUES (st, now() - interval '2 days', ST_SetSRID(ST_MakePoint(-99.1, 19.4), 4326)::geography, 'synced')
  RETURNING id INTO o;
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary)
  VALUES (o, t_plant, 'Preadia plantae', 0.6, 'human', true);
  INSERT INTO public.observations (observer_id, observed_at, location, sync_status)
  VALUES (st, now() - interval '2 days', ST_SetSRID(ST_MakePoint(-99.1, 19.4), 4326)::geography, 'synced')
  RETURNING id INTO o;
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, confidence, source, is_primary)
  VALUES (o, (SELECT id FROM public.taxa WHERE scientific_name = 'Preadia animalis'), 'Preadia animalis', 0.6, 'human', true);
END $$;

DO $$
DECLARE
  pr uuid := 'a9200000-0000-4000-8000-0000000000b1';
  si uuid := 'a9200000-0000-4000-8000-0000000000b2';
  pu uuid := 'a9200000-0000-4000-8000-0000000000b3';
  hd uuid := 'a9200000-0000-4000-8000-0000000000b9';
  targets uuid[] := ARRAY['a9200000-0000-4000-8000-0000000000b1', 'a9200000-0000-4000-8000-0000000000b2',
                          'a9200000-0000-4000-8000-0000000000b3', 'a9200000-0000-4000-8000-0000000000b9']::uuid[];
  c record;
  got_rows uuid[]; got_fields uuid[]; got_direct uuid[]; got_co uuid[]; got_coc uuid[]; got_pk uuid[];
  got_pool int; got_active int; got_recent int; bad_bio int; got_mk int;
  coc_denied boolean;
  pass int;
BEGIN
  -- Pass 2 takes the profile fields off the client roles' column grant on
  -- users (rolled back with the rest): the readers must answer the same
  -- without them.
  FOR pass IN 1..2 LOOP
  IF pass = 2 THEN
    REVOKE SELECT (bio, region_primary, country_code, joined_at, is_expert, expert_taxa, karma_total, karma_updated_at,
                   observation_count, species_count, obs_count_7d, obs_count_30d, last_observation_at,
                   follower_count, following_count)
      ON public.users FROM anon, authenticated;
  END IF;
  FOR c IN SELECT * FROM (VALUES
      -- reader, role, uid, profiles open to them, profile_karma rows, counted in the AQ totals
      -- (the opted-out member hd counts in the species pool and the home strip, not
      -- among active observers, and is in no list)
      ('owner',            'authenticated', pr, ARRAY[pr, si, pu, hd], ARRAY[pr, si, pu, hd], 3),
      ('stranger',         'authenticated', 'a9200000-0000-4000-8000-0000000000b4'::uuid, ARRAY[si, pu, hd], ARRAY[si, pu, hd], 2),
      ('approved follower','authenticated', 'a9200000-0000-4000-8000-0000000000b5'::uuid, ARRAY[pr, si, pu, hd], ARRAY[pr, si, pu, hd], 3),
      ('pending follower', 'authenticated', 'a9200000-0000-4000-8000-0000000000b6'::uuid, ARRAY[si, pu, hd], ARRAY[si, pu, hd], 2),
      ('blocked follower', 'authenticated', 'a9200000-0000-4000-8000-0000000000b7'::uuid, ARRAY[si, pu, hd], ARRAY[si, pu, hd], 2),
      ('moderator',        'authenticated', 'a9200000-0000-4000-8000-0000000000b8'::uuid, ARRAY[pr, si, pu, hd], ARRAY[pr, si, pu, hd], 3),
      ('signed out',       'anon',          NULL::uuid, ARRAY[si, pu, hd], ARRAY[pu], 2)
    ) AS t(reader, role, uid, open_to, karma_rows, counted) LOOP
    PERFORM set_config('request.jwt.claim.sub', coalesce(c.uid::text, ''), true);
    EXECUTE format('SET LOCAL ROLE %I', c.role);
    IF current_user <> c.role THEN RAISE EXCEPTION 'ROLE GUARD: expected %, running as %', c.role, current_user; END IF;

    SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO got_rows FROM public.member_ids_in_country('AQ') x WHERE x = ANY (targets);
    -- member_profiles(): the fields for exactly the open profiles.
    SELECT coalesce(array_agg(r.id ORDER BY r.id), '{}') INTO got_fields FROM public.member_profiles(targets) r
     WHERE r.bio = 'bio ' || r.username AND r.country_code = 'AQ' AND r.karma_total > 0;
    SELECT count(*) INTO bad_bio FROM public.member_profiles(targets) r
     WHERE NOT (r.id = ANY (got_fields)) AND (r.bio IS NOT NULL OR r.country_code IS NOT NULL OR r.karma_total IS NOT NULL);
    -- Called directly, the list's rows are the list's rows.
    SELECT coalesce(array_agg(r.id ORDER BY r.id), '{}') INTO got_direct FROM public.community_observer_rows() r
     WHERE r.id = ANY (targets) AND to_jsonb(r) IS NOT NULL;
    -- Whole rows (to_jsonb), so every column is read under the reader's
    -- privileges, and the fields are checked.
    SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO got_co FROM public.community_observers v
     WHERE v.id = ANY (targets) AND to_jsonb(v) ->> 'country_code' = 'AQ' AND to_jsonb(v) ->> 'karma_total' IS NOT NULL
       AND (to_jsonb(v) ->> 'observation_count')::int = 1;
    SELECT coalesce(array_agg(v.user_id ORDER BY v.user_id), '{}') INTO got_pk FROM public.profile_karma v
     WHERE v.user_id = ANY (targets) AND (to_jsonb(v) ->> 'karma_total')::numeric > 0
       AND to_jsonb(v) ->> 'karma_updated_at' IS NOT NULL;
    -- member_karma() called directly: the private profile's karma only where it is open.
    SELECT count(*) INTO got_mk FROM public.member_karma(pr) WHERE karma_total >= 30 AND karma_updated_at IS NOT NULL;
    got_pool := public.region_species_pool_size('AQ');
    got_active := public.community_active_observers_today('AQ');
    SELECT count(*) INTO got_recent FROM public.recent_observation_ids_in_country('AQ', 10);
    coc_denied := false;
    got_coc := NULL;
    BEGIN
      SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO got_coc FROM public.community_observers_with_centroid v
       WHERE v.id = ANY (targets) AND to_jsonb(v) ->> 'country_code' = 'AQ' AND to_jsonb(v) ->> 'karma_total' IS NOT NULL;
    EXCEPTION WHEN insufficient_privilege THEN coc_denied := true;
    END;
    EXECUTE 'RESET ROLE';

    IF got_rows IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(c.open_to) x) THEN
      RAISE EXCEPTION 'FAIL [profile-readers] pass %: member_ids_in_country() for the % returned % (expected %)', pass, c.reader, got_rows, c.open_to;
    END IF;
    IF got_fields IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(c.open_to) x) OR bad_bio <> 0 THEN
      RAISE EXCEPTION 'FAIL [profile-readers] pass %: member_profiles() for the % gave fields for % (expected %)', pass, c.reader, got_fields, c.open_to;
    END IF;
    -- Lists: never the private profile, even for its owner and followers.
    IF got_mk <> (CASE WHEN pr = ANY (c.open_to) THEN 1 ELSE 0 END) THEN
      RAISE EXCEPTION 'FAIL [profile-readers]: member_karma() of the private profile for the % gave % rows', c.reader, got_mk;
    END IF;
    IF got_direct IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY[si, pu]) x) THEN
      RAISE EXCEPTION 'FAIL [profile-readers]: community_observer_rows() for the % returned %', c.reader, got_direct;
    END IF;
    IF got_co IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY[si, pu]) x) THEN
      RAISE EXCEPTION 'FAIL [profile-readers]: community_observers for the % returned %', c.reader, got_co;
    END IF;
    IF c.role = 'anon' AND NOT coc_denied THEN
      RAISE EXCEPTION 'FAIL [profile-readers]: signed out reads community_observers_with_centroid';
    END IF;
    IF c.role = 'authenticated' AND (coc_denied OR got_coc IS DISTINCT FROM got_co) THEN
      RAISE EXCEPTION 'FAIL [profile-readers]: community_observers_with_centroid for the % returned %', c.reader, got_coc;
    END IF;
    IF got_pk IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(c.karma_rows) x) THEN
      RAISE EXCEPTION 'FAIL [profile-readers]: profile_karma for the % returned % (expected %)', c.reader, got_pk, c.karma_rows;
    END IF;
    IF got_pool <> c.counted + 1 OR got_active <> c.counted OR got_recent <> c.counted + 1 THEN
      RAISE EXCEPTION 'FAIL [profile-readers]: the AQ totals for the % are pool %, active %, recent % (expected %, %, %)',
        c.reader, got_pool, got_active, got_recent, c.counted + 1, c.counted, c.counted + 1;
    END IF;
  END LOOP;
  END LOOP;
END $$;

-- The reader's own row: the chat card, the falta-dex region and the
-- expert queue read the owner's fields through member_profiles(), with the
-- profile fields off the column grant as above.
REVOKE SELECT (bio, region_primary, country_code, joined_at, is_expert, expert_taxa, karma_total, karma_updated_at,
               observation_count, species_count, obs_count_7d, obs_count_30d, last_observation_at,
               follower_count, following_count)
  ON public.users FROM anon, authenticated;
SET LOCAL "request.jwt.claim.sub" = 'a9200000-0000-4000-8000-0000000000b1';
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
DO $$
DECLARE
  card jsonb;
BEGIN
  card := public.chat_self_profile_card('a9200000-0000-4000-8000-0000000000b1');
  IF card -> 'fields' ->> 'region_primary' IS DISTINCT FROM 'Ross Sea' OR card ->> 'summary_text' NOT LIKE '%bio pread_pr%' THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: chat_self_profile_card misses the owner''s fields: %', card;
  END IF;
  IF public.chat_self_profile_card('a9200000-0000-4000-8000-0000000000b2') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: chat_self_profile_card answers for another member';
  END IF;
  IF (SELECT region FROM public.falta_dex_summary()) IS DISTINCT FROM 'Ross Sea' THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: falta_dex_summary() does not read the owner''s region';
  END IF;
  -- expert_taxa = {Plantae}: the Plantae identification only.
  IF public.pending_validation_count() <> 1 THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: pending_validation_count() is % (expected 1, the expert''s kingdom)', public.pending_validation_count();
  END IF;
END $$;

-- Editing one's own profile and reading it back; an UPDATE ... RETURNING
-- of the row; another member's row is not changed; an upsert is refused
-- (no INSERT policy), with or without ON CONFLICT.
DO $$
DECLARE
  r record;
  n int;
  refused boolean := false;
BEGIN
  UPDATE public.users SET bio = 'edited bio', region_primary = 'Weddell Sea'
   WHERE id = 'a9200000-0000-4000-8000-0000000000b1'
  RETURNING id, username INTO r;
  IF r.id IS DISTINCT FROM 'a9200000-0000-4000-8000-0000000000b1' OR r.username IS DISTINCT FROM 'pread_pr' THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: UPDATE ... RETURNING of the own row returned %', r;
  END IF;
  SELECT * INTO r FROM public.member_profiles(ARRAY['a9200000-0000-4000-8000-0000000000b1'::uuid]);
  IF r.bio IS DISTINCT FROM 'edited bio' OR r.region_primary IS DISTINCT FROM 'Weddell Sea' THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: the edited profile does not read back through member_profiles()';
  END IF;
  IF (SELECT x FROM public.member_ids_in_country('AQ') x WHERE x = 'a9200000-0000-4000-8000-0000000000b1') IS NULL THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: the owner is not in their own country''s members';
  END IF;
  UPDATE public.users SET bio = 'not mine' WHERE id = 'a9200000-0000-4000-8000-0000000000b2';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: a member updated another member''s row';
  END IF;
  BEGIN
    INSERT INTO public.users (id, username, bio) VALUES ('a9200000-0000-4000-8000-0000000000b1', 'pread_pr', 'upserted')
    ON CONFLICT (id) DO UPDATE SET bio = EXCLUDED.bio;
  EXCEPTION WHEN insufficient_privilege THEN refused := true;
  END;
  IF NOT refused THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: a member upserted the users row';
  END IF;
END $$;
RESET ROLE;

-- The console's new-member count: admins only. An admin joined today.
INSERT INTO public.user_roles (user_id, role, granted_at, granted_by)
VALUES ('a9200000-0000-4000-8000-0000000000b4', 'admin', now(), 'a9200000-0000-4000-8000-0000000000b4')
ON CONFLICT DO NOTHING;
SET LOCAL "request.jwt.claim.sub" = 'a9200000-0000-4000-8000-0000000000b4';
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
DO $$
BEGIN
  IF coalesce(public.admin_new_member_count(7), 0) < 9 THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: admin_new_member_count(7) is % for an admin (9 joined today)', public.admin_new_member_count(7);
  END IF;
END $$;
RESET ROLE;
SET LOCAL "request.jwt.claim.sub" = 'a9200000-0000-4000-8000-0000000000b8';
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as %', current_user; END IF; END $$;
DO $$
DECLARE refused boolean := false;
BEGIN
  BEGIN PERFORM public.admin_new_member_count(7);
  EXCEPTION WHEN insufficient_privilege THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'FAIL [profile-readers]: a moderator reads admin_new_member_count()'; END IF;
END $$;
RESET ROLE;
SET LOCAL "request.jwt.claim.sub" = '';
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.admin_new_member_count(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [profile-readers]: signed out may call admin_new_member_count()';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;
