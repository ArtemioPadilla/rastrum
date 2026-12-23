-- tests/sql/retention.sql
--
-- retention_sweep(): counts rows older than each table's limit and deletes
-- them only when asked. Dry run (the default) deletes nothing; an applied
-- run deletes only old rows; keeps unacknowledged errors and anomalies, audit
-- rows a proposal points to and NOM-059 audit rows; deletes AI usage in
-- whole months after rewriting their monthly totals; only service_role may
-- call it. Then the nightly job, retention_sweep_nightly(): a row one day
-- inside each limit stays and one day past goes; member content is never in
-- scope; a table the guard holds (over the absolute cap, or more than 100
-- rows a week past their limit making up more than a quarter of the table)
-- keeps every row and is reported as held in the heartbeat, while a burst
-- that expires together passes; a person can release a table for one
-- session. Run in db-validate after schema apply, rolled back.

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

-- ── The nightly job ────────────────────────────────────────────────────────
BEGIN;
SET LOCAL timezone = 'UTC';
INSERT INTO auth.users (id, email) VALUES
  ('a9000000-0000-0000-0000-0000000000d1', 'ret-night-1@example.test'),
  ('a9000000-0000-0000-0000-0000000000d2', 'ret-night-2@example.test')
ON CONFLICT (id) DO NOTHING;

-- Each limit, from the sweep's own list: one row a day inside it ('in'),
-- one a day past it ('out').
CREATE TEMP TABLE ret_lim (tbl text PRIMARY KEY, keep interval);
INSERT INTO ret_lim SELECT table_name, keep_for FROM public.retention_sweep();

-- Member content, old enough to be past every limit. It must all stay.
INSERT INTO public.observations (id, observer_id, observed_at, created_at, location, sync_status)
VALUES ('a9000000-0000-0000-0000-0000000000e1', 'a9000000-0000-0000-0000-0000000000d1',
        now() - interval '5 years', now() - interval '5 years', 'SRID=4326;POINT(-99.2 19.0)', 'synced');
INSERT INTO public.media_files (observation_id, media_type, url, created_at) VALUES
  ('a9000000-0000-0000-0000-0000000000e1', 'photo', 'https://media.rastrum.org/observations/ret/1.jpg', now() - interval '5 years');
INSERT INTO public.identifications (observation_id, scientific_name, source, confidence, is_primary, created_at) VALUES
  ('a9000000-0000-0000-0000-0000000000e1', 'Retentio vetus', 'human', 0.9, true, now() - interval '5 years');
INSERT INTO public.observation_comments (observation_id, author_id, body, created_at) VALUES
  ('a9000000-0000-0000-0000-0000000000e1', 'a9000000-0000-0000-0000-0000000000d2', 'ret old', now() - interval '5 years');

INSERT INTO public.function_errors (function_name, code, acknowledged_at, created_at)
SELECT 'ret-night', v.tag, now(), now() - l.keep + v.shift
  FROM ret_lim l, (VALUES ('in', interval '1 day'), ('out', interval '-1 day')) v(tag, shift)
 WHERE l.tbl = 'function_errors';
INSERT INTO public.admin_anomalies (kind, window_start, window_end, event_count, acknowledged_at, created_at)
SELECT 'ret-night-' || v.tag, now(), now(), 1, now(), now() - l.keep + v.shift
  FROM ret_lim l, (VALUES ('in', interval '1 day'), ('out', interval '-1 day')) v(tag, shift)
 WHERE l.tbl = 'admin_anomalies';
INSERT INTO public.admin_webhooks (id, url, events, secret, created_by) VALUES
  ('a9000000-0000-0000-0000-0000000000f1', 'https://hooks.example.test/ret', ARRAY['user_ban'], 'x',
   'a9000000-0000-0000-0000-0000000000d1');
INSERT INTO public.admin_webhook_deliveries (webhook_id, event, payload, attempted_at)
SELECT 'a9000000-0000-0000-0000-0000000000f1', 'ret-night-' || v.tag, '{}'::jsonb, now() - l.keep + v.shift
  FROM ret_lim l, (VALUES ('in', interval '1 day'), ('out', interval '-1 day')) v(tag, shift)
 WHERE l.tbl = 'admin_webhook_deliveries';
INSERT INTO public.gc_orphan_media_log (prefix, scanned, run_at)
SELECT 'ret-night-' || v.tag, 0, now() - l.keep + v.shift
  FROM ret_lim l, (VALUES ('in', interval '1 day'), ('out', interval '-1 day')) v(tag, shift)
 WHERE l.tbl = 'gc_orphan_media_log';
INSERT INTO public.api_usage (date, provider)
SELECT (now() - l.keep + v.shift)::date, 'ret-night-' || v.tag
  FROM ret_lim l, (VALUES ('in', interval '1 day'), ('out', interval '-1 day')) v(tag, shift)
 WHERE l.tbl = 'api_usage';
INSERT INTO public.rate_limit_buckets (actor_id, updated_at)
SELECT v.actor, now() - l.keep + v.shift
  FROM ret_lim l, (VALUES ('a9000000-0000-0000-0000-0000000000d1'::uuid, interval '1 day'),
                          ('a9000000-0000-0000-0000-0000000000d2'::uuid, interval '-1 day')) v(actor, shift)
 WHERE l.tbl = 'rate_limit_buckets'
ON CONFLICT (actor_id) DO UPDATE SET updated_at = EXCLUDED.updated_at;
INSERT INTO public.surprise_events (user_id, kind, shown_at)
SELECT v.who, 'rarito', now() - l.keep + v.shift
  FROM ret_lim l, (VALUES ('a9000000-0000-0000-0000-0000000000d1'::uuid, interval '1 day'),
                          ('a9000000-0000-0000-0000-0000000000d2'::uuid, interval '-1 day')) v(who, shift)
 WHERE l.tbl = 'surprise_events';
-- Two past the limit here, so a cap of one holds this table back.
INSERT INTO public.activity_events (actor_id, kind, created_at)
SELECT v.who, 'badge_earned', now() - l.keep + v.shift
  FROM ret_lim l, (VALUES ('a9000000-0000-0000-0000-0000000000d1'::uuid, interval '1 day'),
                          ('a9000000-0000-0000-0000-0000000000d2'::uuid, interval '-1 day'),
                          ('a9000000-0000-0000-0000-0000000000d2'::uuid, interval '-2 days')) v(who, shift)
 WHERE l.tbl = 'activity_events';
INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, reason, created_at)
SELECT 'a9000000-0000-0000-0000-0000000000d1', 'user_ban', 'user', 'ret-night-' || v.tag, 'ret-night', now() - l.keep + v.shift
  FROM ret_lim l, (VALUES ('in', interval '1 day'), ('out', interval '-1 day')) v(tag, shift)
 WHERE l.tbl = 'admin_audit';
-- AI usage goes in whole UTC months: the first moment of the month the limit
-- falls in stays, the day before it goes.
INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id) VALUES
  ('a9000000-0000-0000-0000-00000000d0c1', 'a9000000-0000-0000-0000-0000000000d1',
   'anthropic', 'api_key', 'ret-night', gen_random_uuid());
INSERT INTO public.sponsorships (id, sponsor_id, beneficiary_id, credential_id, provider, monthly_call_cap) VALUES
  ('a9000000-0000-0000-0000-00000000d5c1', 'a9000000-0000-0000-0000-0000000000d1',
   'a9000000-0000-0000-0000-0000000000d2', 'a9000000-0000-0000-0000-00000000d0c1', 'anthropic', 100);
INSERT INTO public.ai_usage (sponsorship_id, sponsor_id, beneficiary_id, provider, tokens_in, tokens_out, occurred_at)
SELECT 'a9000000-0000-0000-0000-00000000d5c1', 'a9000000-0000-0000-0000-0000000000d1',
       'a9000000-0000-0000-0000-0000000000d2', 'anthropic', 1, 1, date_trunc('month', now() - l.keep) + v.shift
  FROM ret_lim l, (VALUES (interval '0'), (interval '-1 day')) v(shift)
 WHERE l.tbl = 'ai_usage';

-- With a cap of one, the table with two rows past its limit is held back.
SET LOCAL rastrum.retention_max_rows = 1;
CREATE TEMP TABLE ret_night AS SELECT public.retention_sweep_nightly() AS d;

DO $t$
DECLARE
  d jsonb := (SELECT d FROM ret_night);
  hb public.job_heartbeats%ROWTYPE;
  n bigint;
  s text;
BEGIN
  -- Member content is never in scope: not listed, and all of it still here.
  IF (SELECT array_agg(tbl ORDER BY tbl) FROM ret_lim) IS DISTINCT FROM ARRAY[
       'activity_events', 'admin_anomalies', 'admin_audit', 'admin_webhook_deliveries', 'ai_usage',
       'api_usage', 'function_errors', 'gc_orphan_media_log', 'rate_limit_buckets', 'surprise_events'] THEN
    RAISE EXCEPTION 'nightly: the sweep covers %, not the agreed tables', (SELECT array_agg(tbl ORDER BY tbl) FROM ret_lim);
  END IF;
  -- The limits the owner approved (docs/runbooks/data-retention.md, the
  -- privacy page): the rows below are placed around these.
  IF EXISTS (
       (SELECT tbl, keep FROM ret_lim
        EXCEPT SELECT * FROM (VALUES
          ('rate_limit_buckets', interval '30 days'), ('surprise_events', interval '30 days'),
          ('function_errors', interval '90 days'), ('admin_anomalies', interval '90 days'),
          ('admin_webhook_deliveries', interval '90 days'), ('gc_orphan_media_log', interval '90 days'),
          ('api_usage', interval '90 days'), ('activity_events', interval '1 year'),
          ('ai_usage', interval '13 months'), ('admin_audit', interval '2 years')) a(tbl, keep))) THEN
    RAISE EXCEPTION 'nightly: a limit differs from the approved one: %',
      (SELECT string_agg(tbl || ' ' || keep, ', ') FROM ret_lim);
  END IF;
  IF (SELECT count(*) FROM public.observations WHERE id = 'a9000000-0000-0000-0000-0000000000e1') <> 1
     OR (SELECT count(*) FROM public.media_files WHERE observation_id = 'a9000000-0000-0000-0000-0000000000e1') <> 1
     OR (SELECT count(*) FROM public.identifications WHERE observation_id = 'a9000000-0000-0000-0000-0000000000e1') <> 1
     OR (SELECT count(*) FROM public.observation_comments WHERE observation_id = 'a9000000-0000-0000-0000-0000000000e1') <> 1 THEN
    RAISE EXCEPTION 'nightly: member content was deleted';
  END IF;

  -- One day inside stays, one day past goes.
  SELECT string_agg(code, ',') INTO s FROM public.function_errors WHERE function_name = 'ret-night';
  IF s IS DISTINCT FROM 'in' THEN RAISE EXCEPTION 'nightly: function_errors left %, want in', s; END IF;
  SELECT string_agg(kind, ',') INTO s FROM public.admin_anomalies WHERE kind LIKE 'ret-night-%';
  IF s IS DISTINCT FROM 'ret-night-in' THEN RAISE EXCEPTION 'nightly: admin_anomalies left %', s; END IF;
  SELECT string_agg(event, ',') INTO s FROM public.admin_webhook_deliveries WHERE event LIKE 'ret-night-%';
  IF s IS DISTINCT FROM 'ret-night-in' THEN RAISE EXCEPTION 'nightly: admin_webhook_deliveries left %', s; END IF;
  SELECT string_agg(prefix, ',') INTO s FROM public.gc_orphan_media_log WHERE prefix LIKE 'ret-night-%';
  IF s IS DISTINCT FROM 'ret-night-in' THEN RAISE EXCEPTION 'nightly: gc_orphan_media_log left %', s; END IF;
  SELECT string_agg(provider, ',') INTO s FROM public.api_usage WHERE provider LIKE 'ret-night-%';
  IF s IS DISTINCT FROM 'ret-night-in' THEN RAISE EXCEPTION 'nightly: api_usage left %', s; END IF;
  SELECT string_agg(actor_id::text, ',') INTO s FROM public.rate_limit_buckets
   WHERE actor_id IN ('a9000000-0000-0000-0000-0000000000d1', 'a9000000-0000-0000-0000-0000000000d2');
  IF s IS DISTINCT FROM 'a9000000-0000-0000-0000-0000000000d1' THEN RAISE EXCEPTION 'nightly: rate_limit_buckets left %', s; END IF;
  SELECT string_agg(user_id::text, ',') INTO s FROM public.surprise_events
   WHERE user_id IN ('a9000000-0000-0000-0000-0000000000d1', 'a9000000-0000-0000-0000-0000000000d2');
  IF s IS DISTINCT FROM 'a9000000-0000-0000-0000-0000000000d1' THEN RAISE EXCEPTION 'nightly: surprise_events left %', s; END IF;
  SELECT string_agg(target_id, ',') INTO s FROM public.admin_audit WHERE reason = 'ret-night';
  IF s IS DISTINCT FROM 'ret-night-in' THEN RAISE EXCEPTION 'nightly: admin_audit left %', s; END IF;
  SELECT count(*) INTO n FROM public.ai_usage WHERE sponsorship_id = 'a9000000-0000-0000-0000-00000000d5c1';
  IF n <> 1 THEN RAISE EXCEPTION 'nightly: % ai_usage rows left, want 1 (the month the limit falls in)', n; END IF;

  -- Held: over the cap, nothing deleted from it, and reported.
  SELECT count(*) INTO n FROM public.activity_events
   WHERE actor_id IN ('a9000000-0000-0000-0000-0000000000d1', 'a9000000-0000-0000-0000-0000000000d2')
     AND created_at < now() - interval '300 days';
  IF n <> 3 THEN RAISE EXCEPTION 'nightly: activity_events over the cap lost rows (% left, want 3)', n; END IF;
  IF d->'held' IS DISTINCT FROM '["activity_events"]'::jsonb THEN
    RAISE EXCEPTION 'nightly: held = %, want ["activity_events"]', d->'held';
  END IF;
  IF d->'tables'->'activity_events' IS DISTINCT FROM '{"older": 2, "deleted": null}'::jsonb
     OR d->'tables'->'function_errors' IS DISTINCT FROM '{"older": 1, "deleted": 1}'::jsonb
     OR (d->>'max_rows')::bigint <> 1 THEN
    RAISE EXCEPTION 'nightly: counts %', d;
  END IF;
  SELECT * INTO hb FROM public.job_heartbeats WHERE job = 'retention-sweep-nightly';
  IF hb.detail IS DISTINCT FROM d OR hb.last_ok_at < now() - interval '1 minute' THEN
    RAISE EXCEPTION 'nightly: heartbeat not written (%)', hb.detail;
  END IF;
  -- The stale-artefact rule reads a held table as no result (ops-heartbeat red).
  IF EXISTS (SELECT 1 FROM public.job_heartbeats WHERE job = 'retention-sweep-nightly'
              AND coalesce(jsonb_array_length(detail->'held'), 0) = 0) THEN
    RAISE EXCEPTION 'nightly: the heartbeat rule would read this run as fine';
  END IF;

  IF has_function_privilege('anon', 'public.retention_sweep_nightly()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.retention_sweep_nightly()', 'EXECUTE') THEN
    RAISE EXCEPTION 'a client can execute retention_sweep_nightly';
  END IF;
END
$t$;

-- Under the cap again, the held rows go and nothing is held.
SET LOCAL rastrum.retention_max_rows = 100000;
DO $t$
DECLARE
  d jsonb := public.retention_sweep_nightly();
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.activity_events
   WHERE actor_id IN ('a9000000-0000-0000-0000-0000000000d1', 'a9000000-0000-0000-0000-0000000000d2')
     AND created_at < now() - interval '300 days';
  IF n <> 1 THEN RAISE EXCEPTION 'nightly under the cap: % activity_events left, want 1', n; END IF;
  IF d->'held' IS DISTINCT FROM '[]'::jsonb THEN RAISE EXCEPTION 'nightly under the cap: held = %', d->'held'; END IF;
  IF public.retention_max_rows() <> 100000 THEN RAISE EXCEPTION 'cap not read from the session'; END IF;
END
$t$;
RESET rastrum.retention_max_rows;
DO $t$
BEGIN
  IF public.retention_max_rows() <> 100000 THEN RAISE EXCEPTION 'default cap is %, want 100000', public.retention_max_rows(); END IF;
END
$t$;
ROLLBACK;

-- ── The relative guard, at the real ceiling ────────────────────────────────
BEGIN;
SET LOCAL timezone = 'UTC';
INSERT INTO auth.users (id, email) VALUES
  ('a9000000-0000-0000-0000-0000000000d3', 'ret-guard@example.test')
ON CONFLICT (id) DO NOTHING;
DELETE FROM public.gc_orphan_media_log;
DELETE FROM public.surprise_events;
DELETE FROM public.activity_events;
-- A small table where everything looks long past its limit (a wrong clock,
-- a long pause): 101 rows, 8 days past.
INSERT INTO public.gc_orphan_media_log (prefix, scanned, run_at)
SELECT 'ret-guard', 0, now() - interval '98 days' - g * interval '1 minute' FROM generate_series(1, 101) g;
-- 100 rows, all long past the limit: not more than 100, so swept.
INSERT INTO public.surprise_events (user_id, kind, shown_at)
SELECT 'a9000000-0000-0000-0000-0000000000d3', 'rarito', now() - interval '38 days' - g * interval '1 minute'
  FROM generate_series(1, 100) g;
-- A large table with 150 of 1000 rows long past the limit (15 %): swept.
INSERT INTO public.activity_events (actor_id, kind, created_at)
SELECT 'a9000000-0000-0000-0000-0000000000d3', 'badge_earned',
       CASE WHEN g <= 150 THEN now() - interval '1 year' - interval '8 days' ELSE now() - interval '1 day' END
  FROM generate_series(1, 1000) g;

DO $t$
DECLARE
  d jsonb := public.retention_sweep_nightly();
  n bigint;
BEGIN
  IF d->'held' IS DISTINCT FROM '["gc_orphan_media_log"]'::jsonb THEN
    RAISE EXCEPTION 'guard: held = %, want ["gc_orphan_media_log"]', d->'held';
  END IF;
  SELECT count(*) INTO n FROM public.gc_orphan_media_log;
  IF n <> 101 THEN RAISE EXCEPTION 'guard: the held table lost rows (% left, want 101)', n; END IF;
  IF d->'tables'->'gc_orphan_media_log' IS DISTINCT FROM '{"older": 101, "deleted": null}'::jsonb THEN
    RAISE EXCEPTION 'guard: gc_orphan_media_log counts %', d->'tables'->'gc_orphan_media_log';
  END IF;
  SELECT count(*) INTO n FROM public.surprise_events;
  IF n <> 0 THEN RAISE EXCEPTION 'guard: 100 old rows were not swept (% left)', n; END IF;
  SELECT count(*) INTO n FROM public.activity_events;
  IF n <> 850 THEN RAISE EXCEPTION 'guard: a normal night on a large table left % rows, want 850', n; END IF;
END
$t$;

-- Released for this session (after a long pause): swept, unless it is over
-- the absolute ceiling, which a release does not lift.
SET LOCAL rastrum.retention_release = 'gc_orphan_media_log';
SET LOCAL rastrum.retention_max_rows = 100;
DO $t$
DECLARE
  d jsonb := public.retention_sweep_nightly();
BEGIN
  IF d->'held' IS DISTINCT FROM '["gc_orphan_media_log"]'::jsonb THEN
    RAISE EXCEPTION 'release: the ceiling no longer holds a released table (held = %)', d->'held';
  END IF;
END
$t$;
SET LOCAL rastrum.retention_max_rows = 100000;
DO $t$
DECLARE
  d jsonb := public.retention_sweep_nightly();
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.gc_orphan_media_log;
  IF n <> 0 OR d->'held' IS DISTINCT FROM '[]'::jsonb THEN
    RAISE EXCEPTION 'release: % rows left, held = %', n, d->'held';
  END IF;
END
$t$;
ROLLBACK;

-- ── A burst that expires together passes; found late, it is held ──────────
BEGIN;
SET LOCAL timezone = 'UTC';
DELETE FROM public.function_errors;
DELETE FROM public.ai_usage;
INSERT INTO auth.users (id, email) VALUES
  ('a9000000-0000-0000-0000-0000000000d4', 'ret-burst@example.test')
ON CONFLICT (id) DO NOTHING;
-- One incident's 600 errors, in a 1400-row table, the night they expire.
INSERT INTO public.function_errors (function_name, code, acknowledged_at, created_at)
SELECT 'ret-burst', 'b', now(),
       CASE WHEN g <= 600 THEN now() - interval '90 days' - interval '1 hour' ELSE now() - interval '1 day' END
  FROM generate_series(1, 1400) g;
-- AI usage: a normal month change, the whole month just past at once
-- (150 calls), with 10 recent ones.
INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id) VALUES
  ('a9000000-0000-0000-0000-00000000d0c4', 'a9000000-0000-0000-0000-0000000000d4',
   'anthropic', 'api_key', 'ret-burst', gen_random_uuid());
INSERT INTO public.sponsorships (id, sponsor_id, beneficiary_id, credential_id, provider, monthly_call_cap) VALUES
  ('a9000000-0000-0000-0000-00000000d5c4', 'a9000000-0000-0000-0000-0000000000d4',
   'a9000000-0000-0000-0000-0000000000d4', 'a9000000-0000-0000-0000-00000000d0c4', 'anthropic', 1000);
INSERT INTO public.ai_usage (sponsorship_id, sponsor_id, beneficiary_id, provider, tokens_in, tokens_out, occurred_at)
SELECT 'a9000000-0000-0000-0000-00000000d5c4', 'a9000000-0000-0000-0000-0000000000d4',
       'a9000000-0000-0000-0000-0000000000d4', 'anthropic', 1, 1,
       CASE WHEN g <= 150 THEN date_trunc('month', now() - interval '13 months') - interval '1 month' + (g % 28) * interval '1 day'
            ELSE now() - interval '1 day' END
  FROM generate_series(1, 160) g;

DO $t$
DECLARE
  d jsonb := public.retention_sweep_nightly();
  n bigint;
BEGIN
  IF d->'held' IS DISTINCT FROM '[]'::jsonb THEN RAISE EXCEPTION 'burst: held = %, want none', d->'held'; END IF;
  SELECT count(*) INTO n FROM public.function_errors WHERE function_name = 'ret-burst';
  IF n <> 800 THEN RAISE EXCEPTION 'burst: % function_errors left, want 800 (the 600 swept the night they expire)', n; END IF;
  SELECT count(*) INTO n FROM public.ai_usage WHERE sponsorship_id = 'a9000000-0000-0000-0000-00000000d5c4';
  IF n <> 10 THEN RAISE EXCEPTION 'burst: % ai_usage rows left, want 10 (a normal month change is swept)', n; END IF;
END
$t$;

-- The same burst found 8 days late, and a month of AI usage found more than
-- a month and 7 days past its boundary: both held.
INSERT INTO public.function_errors (function_name, code, acknowledged_at, created_at)
SELECT 'ret-burst', 'late', now(), now() - interval '98 days' FROM generate_series(1, 600);
INSERT INTO public.ai_usage (sponsorship_id, sponsor_id, beneficiary_id, provider, tokens_in, tokens_out, occurred_at)
SELECT 'a9000000-0000-0000-0000-00000000d5c4', 'a9000000-0000-0000-0000-0000000000d4',
       'a9000000-0000-0000-0000-0000000000d4', 'anthropic', 1, 1,
       date_trunc('month', now() - interval '13 months') - interval '1 month' - interval '8 days'
  FROM generate_series(1, 150);

DO $t$
DECLARE
  d jsonb := public.retention_sweep_nightly();
  n bigint;
BEGIN
  IF d->'held' IS DISTINCT FROM '["function_errors", "ai_usage"]'::jsonb THEN
    RAISE EXCEPTION 'late: held = %, want ["function_errors", "ai_usage"]', d->'held';
  END IF;
  SELECT count(*) INTO n FROM public.function_errors WHERE function_name = 'ret-burst';
  IF n <> 1400 THEN RAISE EXCEPTION 'late: % function_errors left, want 1400', n; END IF;
  SELECT count(*) INTO n FROM public.ai_usage WHERE sponsorship_id = 'a9000000-0000-0000-0000-00000000d5c4';
  IF n <> 160 THEN RAISE EXCEPTION 'late: % ai_usage rows left, want 160', n; END IF;
END
$t$;
ROLLBACK;

\echo 'retention: ok'
