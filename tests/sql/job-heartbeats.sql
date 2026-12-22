-- tests/sql/job-heartbeats.sql
--
-- check_github_scheduler_heartbeat() (pg_cron 'github-scheduler-watch-daily'):
-- Supabase's clock watching GitHub's. It must not look green while doing
-- nothing: fresh, stale, missing row, already told, cleared, no admin.
-- Run in db-validate.yml after schema apply, in one rolled-back transaction.

\set ON_ERROR_STOP on
\timing off

BEGIN;

DO $$
DECLARE
  a1   CONSTANT uuid := 'ed9e0004-0000-0000-0000-000000000001';
  a2   CONSTANT uuid := 'ed9e0004-0000-0000-0000-000000000002';
  gone CONSTANT uuid := 'ed9e0004-0000-0000-0000-000000000003';
  plain CONSTANT uuid := 'ed9e0004-0000-0000-0000-000000000004';
  v text;
  n integer;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (a1, 'jh-a1@test.rastrum'), (a2, 'jh-a2@test.rastrum'), (gone, 'jh-gone@test.rastrum'), (plain, 'jh-plain@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (a1, 'efr_jh_a1', 'A1'), (a2, 'efr_jh_a2', 'A2'), (gone, 'efr_jh_gone', 'Gone'), (plain, 'efr_jh_plain', 'Plain')
  ON CONFLICT (id) DO NOTHING;
  -- Only admins whose role is current are told.
  DELETE FROM public.user_roles WHERE role = 'admin';
  INSERT INTO public.user_roles (user_id, role) VALUES (a1, 'admin'), (a2, 'admin');
  INSERT INTO public.user_roles (user_id, role, revoked_at) VALUES (gone, 'admin', now() - interval '1 day');
  INSERT INTO public.user_roles (user_id, role) VALUES (plain, 'expert');
  DELETE FROM public.job_heartbeats;

  -- Missing row: starts the clock, tells nobody yet.
  v := public.check_github_scheduler_heartbeat();
  ASSERT v = 'started', format('missing row: %s', v);
  ASSERT (SELECT last_ok_at > now() - interval '1 minute' FROM public.job_heartbeats WHERE job = 'ops-heartbeat'), 'missing row: clock not started';
  ASSERT (SELECT count(*) FROM public.notifications WHERE kind = 'ops_watch_stale') = 0, 'missing row: told someone';

  -- Fresh.
  v := public.check_github_scheduler_heartbeat();
  ASSERT v = 'ok', format('fresh: %s', v);

  -- Stale: each current admin told once, nobody else.
  UPDATE public.job_heartbeats SET last_ok_at = now() - interval '25 hours' WHERE job = 'ops-heartbeat';
  v := public.check_github_scheduler_heartbeat();
  ASSERT v = 'alerted:2', format('stale: %s', v);
  ASSERT (SELECT array_agg(user_id ORDER BY user_id) FROM public.notifications WHERE kind = 'ops_watch_stale')
         = ARRAY[a1, a2], 'stale: the wrong people were told';
  ASSERT (SELECT alerted_at IS NOT NULL FROM public.job_heartbeats WHERE job = 'ops-heartbeat'), 'stale: alert not recorded';

  -- Already told: no second notification while the outage lasts.
  v := public.check_github_scheduler_heartbeat();
  ASSERT v = 'already_told', format('already told: %s', v);
  SELECT count(*) INTO n FROM public.notifications WHERE kind = 'ops_watch_stale';
  ASSERT n = 2, format('already told: %s notifications', n);

  -- Fresh again: the outage notifications are marked read and the alert cleared.
  UPDATE public.job_heartbeats SET last_ok_at = now() WHERE job = 'ops-heartbeat';
  v := public.check_github_scheduler_heartbeat();
  ASSERT v = 'cleared', format('recovery: %s', v);
  ASSERT (SELECT count(*) FROM public.notifications WHERE kind = 'ops_watch_stale' AND read_at IS NULL) = 0, 'recovery: still unread';
  ASSERT (SELECT alerted_at IS NULL FROM public.job_heartbeats WHERE job = 'ops-heartbeat'), 'recovery: alert not cleared';
  v := public.check_github_scheduler_heartbeat();
  ASSERT v = 'ok', format('after recovery: %s', v);

  -- The watcher leaves its own row every run, for the GitHub side.
  ASSERT (SELECT detail->>'outcome' FROM public.job_heartbeats WHERE job = 'github-scheduler-watch') = 'ok', 'watcher row missing';

  -- Stale with no admin: the run fails rather than passing silently.
  DELETE FROM public.user_roles WHERE role = 'admin';
  UPDATE public.job_heartbeats SET last_ok_at = now() - interval '25 hours', alerted_at = NULL WHERE job = 'ops-heartbeat';
  BEGIN
    v := public.check_github_scheduler_heartbeat();
    RAISE EXCEPTION 'no admin: returned % instead of raising', v;
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'no admin:%' THEN RAISE; END IF;
  END;

  -- Server-only.
  ASSERT NOT has_function_privilege('anon', 'public.check_github_scheduler_heartbeat(interval)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.check_github_scheduler_heartbeat(interval)', 'EXECUTE');
  ASSERT NOT has_table_privilege('authenticated', 'public.job_heartbeats', 'SELECT');
  ASSERT NOT has_table_privilege('anon', 'public.job_heartbeats', 'SELECT');
END $$;

ROLLBACK;

\echo 'job-heartbeats.sql: all assertions passed'
