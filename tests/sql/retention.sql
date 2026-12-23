-- tests/sql/retention.sql
--
-- retention_sweep(): counts rows older than each table's limit and deletes
-- them only when asked. Dry run (the default) deletes nothing; an applied
-- run deletes only old rows; keeps unacknowledged errors and anomalies, audit
-- rows a proposal points to and NOM-059 audit rows; deletes AI usage in
-- whole months after rewriting their monthly totals; only service_role may
-- call it. Run in db-validate
-- after schema apply, rolled back.

\set ON_ERROR_STOP on
\timing off

BEGIN;
SET LOCAL timezone = 'UTC';
CREATE TEMP TABLE ret_month AS
  SELECT date_trunc('month', now() - interval '15 months')::date AS m,
         date_trunc('month', now() - interval '15 months') AS start_utc;

INSERT INTO auth.users (id, email) VALUES
  ('a9000000-0000-0000-0000-0000000000c1', 'ret-admin@example.test')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, username) VALUES
  ('a9000000-0000-0000-0000-0000000000c1', 'ret_admin')
ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username;

INSERT INTO public.function_errors (function_name, code, acknowledged_at, created_at) VALUES
  ('ret-fn', 'old',         now() - interval '90 days', now() - interval '91 days'),
  ('ret-fn', 'old-unacked', NULL,                       now() - interval '91 days'),
  ('ret-fn', 'new',         now(),                      now() - interval '89 days');

INSERT INTO public.admin_anomalies (kind, window_start, window_end, event_count, acknowledged_at, created_at) VALUES
  ('ret-old-acked',   now() - interval '100 days', now() - interval '100 days', 1, now() - interval '95 days', now() - interval '100 days'),
  ('ret-old-unacked', now() - interval '100 days', now() - interval '100 days', 1, NULL,                        now() - interval '100 days'),
  ('ret-new-acked',   now() - interval '10 days',  now() - interval '10 days',  1, now(),                       now() - interval '10 days');

INSERT INTO public.surprise_events (user_id, kind, shown_at) VALUES
  ('a9000000-0000-0000-0000-0000000000c1', 'rarito', now() - interval '31 days'),
  ('a9000000-0000-0000-0000-0000000000c1', 'rarito', now() - interval '1 day');

INSERT INTO public.activity_events (actor_id, kind, created_at) VALUES
  ('a9000000-0000-0000-0000-0000000000c1', 'badge_earned', now() - interval '13 months'),
  ('a9000000-0000-0000-0000-0000000000c1', 'badge_earned', now() - interval '11 months');

INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, reason, created_at) VALUES
  ('a9000000-0000-0000-0000-0000000000c1', 'user_ban', 'user', 'ret-old-free', 'ret', now() - interval '25 months'),
  ('a9000000-0000-0000-0000-0000000000c1', 'user_ban', 'user', 'ret-old-held', 'ret', now() - interval '25 months'),
  ('a9000000-0000-0000-0000-0000000000c1', 'user_ban', 'user', 'ret-new',      'ret', now() - interval '23 months'),
  ('a9000000-0000-0000-0000-0000000000c1', 'taxon_conservation_set', 'taxon', 'ret-old-nom059', 'ret', now() - interval '25 months');

-- AI usage: two calls in a UTC month past the limit, one of them missed by
-- the nightly rollup (monthly says 1), and one call in the month the limit
-- falls in, which stays until its whole month is past. The first call is
-- 3 hours into the UTC month: still the month before in Mexico City, where
-- the applied sweep below runs.
INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id) VALUES
  ('a9000000-0000-0000-0000-00000000c0c1', 'a9000000-0000-0000-0000-0000000000c1',
   'anthropic', 'api_key', 'ret', gen_random_uuid());
INSERT INTO public.sponsorships (id, sponsor_id, beneficiary_id, credential_id, provider, monthly_call_cap) VALUES
  ('a9000000-0000-0000-0000-00000000c5c1', 'a9000000-0000-0000-0000-0000000000c1',
   'a9000000-0000-0000-0000-0000000000c1', 'a9000000-0000-0000-0000-00000000c0c1', 'anthropic', 100);
INSERT INTO public.ai_usage (sponsorship_id, sponsor_id, beneficiary_id, provider, tokens_in, tokens_out, occurred_at)
SELECT 'a9000000-0000-0000-0000-00000000c5c1', 'a9000000-0000-0000-0000-0000000000c1',
       'a9000000-0000-0000-0000-0000000000c1', 'anthropic', 10, 1, ts
  FROM (VALUES ((SELECT start_utc FROM ret_month) + interval '3 hours'),
               ((SELECT start_utc FROM ret_month) + interval '1 day'),
               (date_trunc('month', now() - interval '13 months'))) AS v(ts);
INSERT INTO public.ai_usage_monthly (sponsorship_id, year_month, calls, tokens_in, tokens_out) VALUES
  ('a9000000-0000-0000-0000-00000000c5c1', (SELECT m FROM ret_month), 1, 10, 1)
ON CONFLICT (sponsorship_id, year_month) DO UPDATE SET calls = 1, tokens_in = 10, tokens_out = 1;

INSERT INTO public.admin_action_proposals (proposer_id, op, target_type, target_id, payload, reason, status, executed_audit_id)
SELECT 'a9000000-0000-0000-0000-0000000000c1', 'user_ban', 'user', 'ret-old-held', '{}'::jsonb, 'ret', 'executed', a.id
  FROM public.admin_audit a WHERE a.target_id = 'ret-old-held';

CREATE TEMP TABLE ret_dry AS SELECT * FROM public.retention_sweep();

DO $t$
DECLARE
  n bigint;
BEGIN
  SELECT older_rows INTO n FROM ret_dry WHERE table_name = 'function_errors';
  IF n <> 1 THEN RAISE EXCEPTION 'dry run: function_errors older_rows = % (unacknowledged must not count), want 1', n; END IF;
  SELECT older_rows INTO n FROM ret_dry WHERE table_name = 'ai_usage';
  IF n <> 2 THEN RAISE EXCEPTION 'dry run: ai_usage older_rows = % (only whole months), want 2', n; END IF;
  SELECT older_rows INTO n FROM ret_dry WHERE table_name = 'admin_anomalies';
  IF n <> 1 THEN RAISE EXCEPTION 'dry run: admin_anomalies older_rows = % (unacknowledged must not count), want 1', n; END IF;
  SELECT older_rows INTO n FROM ret_dry WHERE table_name = 'admin_audit';
  IF n <> 1 THEN RAISE EXCEPTION 'dry run: admin_audit older_rows = % (proposal and NOM-059 rows must not count), want 1', n; END IF;
  SELECT older_rows INTO n FROM ret_dry WHERE table_name = 'surprise_events';
  IF n <> 1 THEN RAISE EXCEPTION 'dry run: surprise_events older_rows = %, want 1', n; END IF;
  SELECT older_rows INTO n FROM ret_dry WHERE table_name = 'activity_events';
  IF n <> 1 THEN RAISE EXCEPTION 'dry run: activity_events older_rows = %, want 1', n; END IF;
  SELECT sum(deleted) INTO n FROM ret_dry;
  IF n <> 0 THEN RAISE EXCEPTION 'dry run reported % deleted, want 0', n; END IF;
  SELECT count(*) INTO n FROM public.function_errors WHERE function_name = 'ret-fn';
  IF n <> 3 THEN RAISE EXCEPTION 'dry run deleted rows: % function_errors left, want 3', n; END IF;
  SELECT count(*) INTO n FROM public.admin_audit WHERE reason = 'ret';
  IF n <> 4 THEN RAISE EXCEPTION 'dry run deleted rows: % admin_audit left, want 4', n; END IF;
  SELECT calls INTO n FROM public.ai_usage_monthly
   WHERE sponsorship_id = 'a9000000-0000-0000-0000-00000000c5c1'
     AND year_month = (SELECT m FROM ret_month);
  IF n <> 1 THEN RAISE EXCEPTION 'dry run rewrote monthly totals: calls = %', n; END IF;
  IF EXISTS (SELECT 1 FROM ret_dry WHERE table_name IN
             ('karma_events', 'dwc_export_log', 'notifications', 'ai_usage_monthly',
              'pool_usage_daily', 'pool_user_usage')) THEN
    RAISE EXCEPTION 'the sweep lists a table it must never touch';
  END IF;
END
$t$;

SET LOCAL timezone = 'America/Mexico_City';
CREATE TEMP TABLE ret_apply AS SELECT * FROM public.retention_sweep(true);
SET LOCAL timezone = 'UTC';

DO $t$
DECLARE
  n bigint;
  s text;
BEGIN
  SELECT deleted INTO n FROM ret_apply WHERE table_name = 'function_errors';
  IF n <> 1 THEN RAISE EXCEPTION 'apply: function_errors deleted = %, want 1', n; END IF;
  SELECT string_agg(code, ',' ORDER BY code) INTO s FROM public.function_errors WHERE function_name = 'ret-fn';
  IF s IS DISTINCT FROM 'new,old-unacked' THEN RAISE EXCEPTION 'apply: function_errors left %, want new,old-unacked', s; END IF;
  SELECT string_agg(kind, ',' ORDER BY kind) INTO s FROM public.admin_anomalies WHERE kind LIKE 'ret-%';
  IF s IS DISTINCT FROM 'ret-new-acked,ret-old-unacked' THEN RAISE EXCEPTION 'apply: admin_anomalies left %', s; END IF;
  SELECT string_agg(target_id, ',' ORDER BY target_id) INTO s FROM public.admin_audit WHERE reason = 'ret';
  IF s IS DISTINCT FROM 'ret-new,ret-old-held,ret-old-nom059' THEN RAISE EXCEPTION 'apply: admin_audit left %', s; END IF;
  SELECT count(*) INTO n FROM public.ai_usage WHERE sponsorship_id = 'a9000000-0000-0000-0000-00000000c5c1';
  IF n <> 1 THEN RAISE EXCEPTION 'apply: % ai_usage rows left, want 1', n; END IF;
  SELECT calls || '/' || tokens_in || '/' || tokens_out INTO s FROM public.ai_usage_monthly
   WHERE sponsorship_id = 'a9000000-0000-0000-0000-00000000c5c1'
     AND year_month = (SELECT m FROM ret_month);
  IF s IS DISTINCT FROM '2/20/2' THEN RAISE EXCEPTION 'apply: monthly totals %, want 2/20/2 (rewritten from the rows, in UTC months, before deleting)', s; END IF;
  SELECT count(*) INTO n FROM public.ai_usage_monthly
   WHERE sponsorship_id = 'a9000000-0000-0000-0000-00000000c5c1'
     AND year_month <> (SELECT m FROM ret_month);
  IF n <> 0 THEN RAISE EXCEPTION 'apply: % monthly rows for other months (a call counted in a local month)', n; END IF;
  SELECT count(*) INTO n FROM public.surprise_events WHERE user_id = 'a9000000-0000-0000-0000-0000000000c1';
  IF n <> 1 THEN RAISE EXCEPTION 'apply: % surprise_events left, want 1', n; END IF;
  SELECT count(*) INTO n FROM public.activity_events WHERE actor_id = 'a9000000-0000-0000-0000-0000000000c1';
  IF n <> 1 THEN RAISE EXCEPTION 'apply: % activity_events left, want 1', n; END IF;
  SELECT sum(older_rows) INTO n FROM public.retention_sweep();
  IF n <> 0 THEN RAISE EXCEPTION 'after apply a dry run still counts % old rows', n; END IF;

  IF has_function_privilege('anon', 'public.retention_sweep(boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute retention_sweep';
  END IF;
  IF has_function_privilege('authenticated', 'public.retention_sweep(boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated can execute retention_sweep';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.retention_sweep(boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role cannot execute retention_sweep';
  END IF;
END
$t$;

ROLLBACK;

\echo 'retention: ok'
