-- ════════════════════════════════════════════════════════════════════════
-- Rastrum cron schedules
-- ════════════════════════════════════════════════════════════════════════
-- Apply with:  make db-cron-schedule  (idempotent)
--
-- Calls the recompute-streaks and award-badges Edge Functions, which are
-- deployed with `--no-verify-jwt` so cron doesn't need to pass an Auth
-- header. Internal access control happens inside each function via the
-- auto-injected SUPABASE_SERVICE_ROLE_KEY.
--
-- Both functions are cron-only and not user-facing — there's nothing for
-- an external caller to gain by hitting the URL. If we ever expose them
-- to users, flip them back to verify_jwt = true and re-add the Bearer
-- header in this file.
--
-- ── Schedule registry ──────────────────────────────────────────────────
--   v1 (2026-04-25): initial 'streaks-nightly' (07:00 UTC) and
--                    'badges-nightly' (07:30 UTC). Bearer header.
--   v2 (2026-04-25): functions redeployed --no-verify-jwt; header dropped.
--   v3 (2026-04-27): added 'plantnet-quota-daily' (23:55 UTC) and
--                    'streak-push-nightly' (01:55 UTC ≈ 19:55 America/Mexico_City).
--   v4 (2026-04-27): added 'refresh-taxon-rarity-nightly' (03:00 UTC).
--   v5 (2026-04-29): added 'recompute-user-stats-nightly' (08:00 UTC) for M28.
--   v6 (2026-04-29): added 'admin-anomaly-detect-hourly' (every hour at :05)
--                    and 'admin-health-digest-weekly' (Mondays 09:00 UTC)
--                    for PR12 admin observability.
--   v7 (2026-04-29): added 'auto-revoke-expired-roles-daily' (08:15 UTC) and
--                    'expire-stale-proposals-hourly' (every hour at :25)
--                    for PR13 future-proofing.
--   v8 (2026-04-29): added 'reconcile-webhook-deliveries' (every 2 min) for
--                    PR14 — writes back async pg_net status_code into
--                    admin_webhook_deliveries and recomputes
--                    consecutive_failures.
--   v9 (2026-05-08): added 'kairos-fire-15min' (every 15 min) for #724 —
--                    fires golden-hour contextual push prompts.
--   v10 (2026-05-08): added 'refresh-taxon-ranges-weekly' (Sundays 04:00 UTC)
--                     for #742 — rebuilds the per-taxon convex-hull range
--                     index used by the submit-time outlier alert.
--   v11 (2026-12-20): added 'recompute-taxa-cache-nightly' (03:20 UTC). The
--                     EF and its schema comment always said nightly, but no
--                     job existed, so probable_taxa_cache never refreshed.
--                     Added 'ai-accuracy-weekly' (Mondays 09:30 UTC), plain
--                     SQL, snapshots public.ai_accuracy (plan 2.7).
--   v12 (2026-12-20): every cron net.http_post passes timeout_milliseconds
--                     := 120000. pg_net's default (5 s) cut off slow EFs and
--                     the first ops heartbeat counted 17 timeouts in 6 h.
--                     120 s stays under the Edge Function wall-clock limit.
--                     Guarded by tests/unit/cron-http-timeout.test.ts.
--   v13 (2026-12-20): added 'sync-gbif-regional-baseline-nightly' (05:10 UTC):
--                     ~30 GBIF requests 200 ms apart (~10 s), upserts on
--                     (region_code, kingdom). 05:10 sits between the 03:xx /
--                     04:30 maintenance jobs and the 06:00 enrich-taxa GBIF run.
--   v14 (2026-12-21): added 'weekly-validator-thanks' (Mondays 06:17 UTC):
--                     the weekly-expert-lottery EF draws one active validator
--                     and sends a thank-you note. Recognition only, no prize.
--                     Runbook: docs/runbooks/weekly-validator-thanks.md.
--   v15 (2026-12-22): 'plantnet-quota-daily' runs hourly at :55 (was 23:55
--                     UTC). PlantNet's day label did not match the UTC date
--                     at 23:55; the function now stores each count under
--                     PlantNet's day and alerts once per day.
--   v16 (2026-12-22): added 'research-grade-recheck-daily' (04:41 UTC), plain
--                     SQL: promotions held back by the validator account-age
--                     bar happen once the account comes of age.
--   v17 (2026-12-22): added 'enrich-environment-nightly' (02:47 UTC): moon and
--                     weather for up to 50 observations still missing them.
--   v18 (2026-12-22): added 'github-scheduler-watch-daily' (09:37 UTC), plain
--                     SQL: tells admins in the app when GitHub's scheduler
--                     stops running ops-heartbeat.
--   v19 (2026-12-22): added 'nom059-lists-daily' (06:13 UTC), plain SQL: the
--                     NOM-059 list in force by date (2027-06-19 switch).
-- ════════════════════════════════════════════════════════════════════════

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $migration$
DECLARE
  v_base text := 'https://reppvlqejgoqvitturxp.supabase.co/functions/v1';
BEGIN
  -- 1. streaks-nightly — 07:00 UTC
  PERFORM cron.unschedule('streaks-nightly') FROM cron.job WHERE jobname = 'streaks-nightly';
  PERFORM cron.schedule('streaks-nightly', '0 7 * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/recompute-streaks'));

  -- 2. badges-nightly — 07:30 UTC
  PERFORM cron.unschedule('badges-nightly') FROM cron.job WHERE jobname = 'badges-nightly';
  PERFORM cron.schedule('badges-nightly', '30 7 * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/award-badges'));

  -- 3. plantnet-quota-daily — hourly at :55
  --    Reads PlantNet's /v2/quota/daily (identify) and upserts api_usage under
  --    the day PlantNet names. Hourly, not once at 23:55 UTC: PlantNet's day
  --    label did not match the UTC date at 23:55, so no single time of day is
  --    safe; each run overwrites that day's row and the last one before
  --    PlantNet's day turns leaves its near-final count. Alerts (warn row,
  --    optional webhook at >= 80%) fire once per day inside the function. The
  --    name keeps "daily" (it tracks the daily quota) and keeps its history.
  PERFORM cron.unschedule('plantnet-quota-daily') FROM cron.job WHERE jobname = 'plantnet-quota-daily';
  PERFORM cron.schedule('plantnet-quota-daily', '55 * * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/plantnet-monitor'));

  -- 4. streak-push-nightly — hourly at :55; the EF sends to each push
  --    subscription in the run where its own local time is 19:55
  --    (push_subscriptions.tz), so every timezone gets the reminder once,
  --    before the 8 PM bell and outside the default 22–07 quiet hours.
  --    Body {"mode":"hourly"} selects that per-timezone filter (without it
  --    the EF sends to every subscription, the old once-a-day behaviour).
  --    (2026-12-21: was 01:55 UTC, i.e. 22:55 in UTC-3, inside quiet hours.)
  --    The name stays for run history; the heartbeat matches by URL.
  PERFORM cron.unschedule('streak-push-nightly') FROM cron.job WHERE jobname = 'streak-push-nightly';
  PERFORM cron.schedule('streak-push-nightly', '55 * * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{"mode":"hourly"}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/streak-push'));

  -- 5. refresh-taxon-rarity-nightly — 03:00 UTC
  --    Calls public.refresh_taxon_rarity() to recompute rarity scores from
  --    current observation counts. Runs before streak jobs so badges that
  --    depend on rarity thresholds see fresh values.
  PERFORM cron.unschedule('refresh-taxon-rarity-nightly') FROM cron.job WHERE jobname = 'refresh-taxon-rarity-nightly';
  PERFORM cron.schedule(
    'refresh-taxon-rarity-nightly',
    '0 3 * * *',
    $$ SELECT public.refresh_taxon_rarity(); $$
  );

  -- 6. recompute-user-stats-nightly — 08:00 UTC (M28)
  --    Recomputes denormalized counters (species_count, obs_count_7d,
  --    obs_count_30d), centroid_geog, and backfills country_code from
  --    region_primary via normalize_country_code(). Scheduled at 08:00
  --    UTC — after the 07:00/07:30 streaks/badges cluster so the per-user
  --    fields they read aren't being rewritten mid-run.
  PERFORM cron.unschedule('recompute-user-stats-nightly')
    FROM cron.job WHERE jobname = 'recompute-user-stats-nightly';
  PERFORM cron.schedule('recompute-user-stats-nightly', '0 8 * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/recompute-user-stats'));

  -- 7. admin-anomaly-detect-hourly — every hour at :05 (PR12)
  --    Scans the prior hour's admin_audit rows for high-rate / bulk-delete /
  --    off-hours signals and inserts into admin_anomalies. Idempotent on
  --    (kind, actor_id, window_start) so re-firing the same hour is a no-op.
  PERFORM cron.unschedule('admin-anomaly-detect-hourly')
    FROM cron.job WHERE jobname = 'admin-anomaly-detect-hourly';
  PERFORM cron.schedule(
    'admin-anomaly-detect-hourly',
    '5 * * * *',
    $$ SELECT public.detect_admin_anomalies(); $$
  );

  -- 8. admin-health-digest-weekly — Mondays at 09:00 UTC (PR12)
  --    Aggregates a 7-day platform-health snapshot into admin_health_digests.
  --    ON CONFLICT DO NOTHING on (period_start, period_end) makes manual
  --    re-runs safe.
  PERFORM cron.unschedule('admin-health-digest-weekly')
    FROM cron.job WHERE jobname = 'admin-health-digest-weekly';
  PERFORM cron.schedule(
    'admin-health-digest-weekly',
    '0 9 * * 1',
    $$ SELECT public.compute_admin_health_digest(); $$
  );

  -- 9. auto-revoke-expired-roles-daily — 08:15 UTC (PR13)
  --    Soft-revokes any user_roles row past its expires_at and writes
  --    one admin_audit row per revoke (op='role_revoke',
  --    auto_revoke_reason='expired'). Runs after the 07:30 badges and
  --    08:00 user-stats jobs so denormalised flags don't churn mid-run.
  PERFORM cron.unschedule('auto-revoke-expired-roles-daily')
    FROM cron.job WHERE jobname = 'auto-revoke-expired-roles-daily';
  PERFORM cron.schedule(
    'auto-revoke-expired-roles-daily',
    '15 8 * * *',
    $$ SELECT public.auto_revoke_expired_roles(); $$
  );

  -- 10. expire-stale-proposals-hourly — every hour at :25 (PR13)
  --     Flips admin_action_proposals rows to status='expired' once
  --     their 24-hour window lapses without an approve/reject.
  PERFORM cron.unschedule('expire-stale-proposals-hourly')
    FROM cron.job WHERE jobname = 'expire-stale-proposals-hourly';
  PERFORM cron.schedule(
    'expire-stale-proposals-hourly',
    '25 * * * *',
    $$ SELECT public.expire_stale_proposals(); $$
  );

  -- 11. reconcile-webhook-deliveries — every 2 minutes (PR14)
  --     pg_net.http_post is fire-and-forget; the response lands in
  --     net._http_response asynchronously. This cron writes the
  --     resolved status_code back into admin_webhook_deliveries and
  --     recomputes the parent webhook's consecutive_failures counter
  --     so the circuit breaker can do its job. Idempotent — rows
  --     with a non-NULL status_code are skipped.
  PERFORM cron.unschedule('reconcile-webhook-deliveries')
    FROM cron.job WHERE jobname = 'reconcile-webhook-deliveries';
  PERFORM cron.schedule(
    'reconcile-webhook-deliveries',
    '*/2 * * * *',
    $$ SELECT public.reconcile_webhook_deliveries(); $$
  );

  -- 13. refresh-taxon-ranges-weekly — Sundays 04:00 UTC (#742)
  --     Rebuilds per-taxon convex-hull range polygons from research-grade
  --     observations of the last 5 years. The submit-time outlier alert
  --     compares each new obs against this index. v1 source =
  --     `rastrum_proxy`; v1.1 will replace this with a curated GBIF ETL.
  PERFORM cron.unschedule('refresh-taxon-ranges-weekly')
    FROM cron.job WHERE jobname = 'refresh-taxon-ranges-weekly';
  PERFORM cron.schedule('refresh-taxon-ranges-weekly', '0 4 * * 0', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/refresh-taxon-ranges'));

  -- 12. kairos-fire-15min — every 15 minutes (#724)
  --     Sends one Web Push to opted-in users when sunset is 15-30 min away
  --     at the centroid of their most recent observation. Hard cap of one
  --     push/user/day enforced by `kairos_subscriptions.last_sent_at`.
  --     The EF is gated by `X-Cron-Secret` and exits as a no-op when the
  --     VAPID env vars are unset.
  PERFORM cron.unschedule('kairos-fire-15min') FROM cron.job WHERE jobname = 'kairos-fire-15min';
  PERFORM cron.schedule('kairos-fire-15min', '*/15 * * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/kairos-fire'));

  -- 13b. enrich-environment-nightly — 02:47 UTC
  --     Fills moon and weather for up to 50 synced observations still
  --     missing them (one Open-Meteo request per coarse cell and date).
  --     Rows that keep failing drop out after 5 attempts
  --     (environment_enrichment_attempts). 502 when Open-Meteo is down.
  PERFORM cron.unschedule('enrich-environment-nightly')
    FROM cron.job WHERE jobname = 'enrich-environment-nightly';
  PERFORM cron.schedule('enrich-environment-nightly', '47 2 * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{"batch":true}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/enrich-environment'));

  -- 14. recompute-taxa-cache-nightly — 03:20 UTC (#803)
  --     Rebuilds probable_taxa_cache per geohash5 cell via the
  --     recompute_probable_taxa_cache() RPC. 03:20 keeps it clear of the
  --     03:00 rarity refresh and the 03:45 rarity-tier recompute.
  PERFORM cron.unschedule('recompute-taxa-cache-nightly')
    FROM cron.job WHERE jobname = 'recompute-taxa-cache-nightly';
  PERFORM cron.schedule('recompute-taxa-cache-nightly', '20 3 * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/recompute-taxa-cache'));

  -- 16. sync-gbif-regional-baseline-nightly — 05:10 UTC (#802)
  --     Refreshes regional_taxa_baseline (per-country, per-kingdom GBIF
  --     occurrence counts) for falta-dex. Idempotent upserts; GBIF is polite-
  --     rate-limited inside the EF.
  PERFORM cron.unschedule('sync-gbif-regional-baseline-nightly')
    FROM cron.job WHERE jobname = 'sync-gbif-regional-baseline-nightly';
  PERFORM cron.schedule('sync-gbif-regional-baseline-nightly', '10 5 * * *', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/sync-gbif-regional-baseline'));

  -- 15. ai-accuracy-weekly — Mondays 09:30 UTC (plan 2.7)
  --     Plain SQL, no Edge Function: snapshot_ai_accuracy() replaces the
  --     current ISO week's rows in ai_accuracy_weekly, so a re-run is safe.
  PERFORM cron.unschedule('ai-accuracy-weekly')
    FROM cron.job WHERE jobname = 'ai-accuracy-weekly';
  PERFORM cron.schedule(
    'ai-accuracy-weekly',
    '30 9 * * 1',
    $$ SELECT public.snapshot_ai_accuracy(); $$
  );

  -- 16. weekly-validator-thanks — Mondays 06:17 UTC
  --     weekly-expert-lottery: one random validator among those with ≥3
  --     accepted IDs in the 7 days before the run gets a thank-you note
  --     (recognition only). One per ISO week (unique index), so a re-run
  --     the same week awards nobody new. Low-traffic slot, off the hour.
  PERFORM cron.unschedule('weekly-validator-thanks')
    FROM cron.job WHERE jobname = 'weekly-validator-thanks';
  PERFORM cron.schedule('weekly-validator-thanks', '17 6 * * 1', format($body$
    SELECT net.http_post(
      url     := %L,
      headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $body$, v_base || '/weekly-expert-lottery'));

  -- 17. research-grade-recheck-daily — 04:41 UTC
  --     Plain SQL: re-runs recompute_consensus for observations whose
  --     promotion waited on a validator's account age (supabase-schema.sql,
  --     "Research grade needs established validators"). Idempotent; a
  --     re-run promotes nothing new and pays nothing twice.
  PERFORM cron.unschedule('research-grade-recheck-daily')
    FROM cron.job WHERE jobname = 'research-grade-recheck-daily';
  PERFORM cron.schedule(
    'research-grade-recheck-daily',
    '41 4 * * *',
    $$ SELECT public.recheck_pending_research_grade(); $$
  );

  -- 18. github-scheduler-watch-daily — 09:37 UTC
  --     Plain SQL: Supabase's clock watching GitHub's. If ops-heartbeat.yml
  --     has not written its job_heartbeats row for 24 h, admins get one
  --     in-app notification per outage (docs/runbooks/ops-alerts.md).
  PERFORM cron.unschedule('github-scheduler-watch-daily')
    FROM cron.job WHERE jobname = 'github-scheduler-watch-daily';
  PERFORM cron.schedule(
    'github-scheduler-watch-daily',
    '37 9 * * *',
    $$ SELECT public.check_github_scheduler_heartbeat(); $$
  );

  -- 19. nom059-lists-daily — 06:13 UTC (00:13 in Mexico City)
  --     Plain SQL: the category shown follows the NOM-059 list in force
  --     that day, and a published list hides locations before its date
  --     (nom059_apply_lists, docs/runbooks/sensitive-species.md). Just
  --     after midnight in Mexico, so 2027-06-19 switches on the day.
  PERFORM cron.unschedule('nom059-lists-daily')
    FROM cron.job WHERE jobname = 'nom059-lists-daily';
  PERFORM cron.schedule(
    'nom059-lists-daily',
    '13 6 * * *',
    $$ SELECT public.nom059_apply_lists(); $$
  );

  RAISE NOTICE '✓ Cron schedules applied';
END
$migration$;

SELECT jobid, jobname, schedule, active
FROM cron.job
WHERE jobname IN ('streaks-nightly', 'badges-nightly', 'plantnet-quota-daily',
                  'streak-push-nightly', 'refresh-taxon-rarity-nightly',
                  'recompute-user-stats-nightly',
                  'admin-anomaly-detect-hourly', 'admin-health-digest-weekly',
                  'auto-revoke-expired-roles-daily', 'expire-stale-proposals-hourly',
                  'reconcile-webhook-deliveries',
                  'kairos-fire-15min',
                  'refresh-taxon-ranges-weekly',
                  'recompute-taxa-cache-nightly',
                  'ai-accuracy-weekly',
                  'sync-gbif-regional-baseline-nightly',
                  'weekly-validator-thanks', 'research-grade-recheck-daily',
                  'enrich-environment-nightly', 'github-scheduler-watch-daily',
                  'nom059-lists-daily')
ORDER BY jobname;

-- m26: prune read notifications older than 90 days, daily at 04:30 UTC.
SELECT cron.unschedule('prune_old_notifications')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'prune_old_notifications');
SELECT cron.schedule(
  'prune_old_notifications',
  '30 4 * * *',
  $$ SELECT public.prune_old_notifications(); $$
);

-- ============================================================
-- Module 27 — AI Sponsorships cron jobs
-- ============================================================

SELECT cron.unschedule('ai_rate_limits_cleanup')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ai_rate_limits_cleanup');
SELECT cron.schedule('ai_rate_limits_cleanup', '17 3 * * *',
  $$DELETE FROM public.ai_rate_limits WHERE bucket < now() - interval '24 hours'$$);

SELECT cron.unschedule('ai_usage_monthly_rollup')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ai_usage_monthly_rollup');
SELECT cron.schedule('ai_usage_monthly_rollup', '23 0 * * *',
  $$INSERT INTO public.ai_usage_monthly (sponsorship_id, year_month, calls, tokens_in, tokens_out)
    SELECT sponsorship_id, date_trunc('month', occurred_at)::date,
           count(*), sum(tokens_in), sum(tokens_out)
    FROM   public.ai_usage
    WHERE  occurred_at >= date_trunc('day', now() - interval '1 day')
      AND  occurred_at <  date_trunc('day', now())
    GROUP  BY 1, 2
    ON CONFLICT (sponsorship_id, year_month) DO UPDATE
      SET calls      = ai_usage_monthly.calls      + EXCLUDED.calls,
          tokens_in  = COALESCE(ai_usage_monthly.tokens_in,  0) + COALESCE(EXCLUDED.tokens_in,  0),
          tokens_out = COALESCE(ai_usage_monthly.tokens_out, 0) + COALESCE(EXCLUDED.tokens_out, 0)$$);

SELECT cron.unschedule('ai_credentials_heartbeat')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ai_credentials_heartbeat');
SELECT cron.schedule('ai_credentials_heartbeat', '0 4 * * 0',
  $$SELECT net.http_post(
    url := 'https://reppvlqejgoqvitturxp.supabase.co/functions/v1/sponsorships/heartbeat',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'sponsorships_cron_token' LIMIT 1)),
    timeout_milliseconds := 120000
  )$$);

SELECT cron.unschedule('ai_notifications_monthly_reset')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ai_notifications_monthly_reset');
SELECT cron.schedule('ai_notifications_monthly_reset', '5 0 1 * *',
  $$DELETE FROM public.notifications_sent WHERE year_month < date_trunc('month', now())::date$$);

SELECT cron.unschedule('ai_errors_log_cleanup')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ai_errors_log_cleanup');
SELECT cron.schedule('ai_errors_log_cleanup', '23 3 * * *',
  $$DELETE FROM public.ai_errors_log WHERE occurred_at < now() - interval '30 days'$$);

-- ─────────────────────────────────────────────────────────────────
-- M32 — sponsor_pools.monthly_reset (#153)
-- First-of-month at 00:05 UTC: reset `used` to 0 + flip exhausted →
-- active for any pool with monthly_reset = true. Idempotent —
-- pools without the flag are untouched.
-- ─────────────────────────────────────────────────────────────────
SELECT cron.unschedule('sponsor_pools_monthly_reset')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sponsor_pools_monthly_reset');
SELECT cron.schedule('sponsor_pools_monthly_reset', '5 0 1 * *',
  $$UPDATE public.sponsor_pools
       SET used = 0,
           status = CASE WHEN status = 'exhausted' THEN 'active' ELSE status END,
           updated_at = now()
     WHERE monthly_reset = true
       AND status IN ('active','exhausted')$$);

-- ─────────────────────────────────────────────────────────────────
-- M32 — pool_consumption vacuum (#154)
-- Daily at 03:30 UTC: drop rows older than 90 days. The daily-cap
-- check in `consume_pool_slot()` only consults `day = current_date`,
-- so older rows are pure dead weight.
-- ─────────────────────────────────────────────────────────────────
SELECT cron.unschedule('pool_consumption_vacuum')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'pool_consumption_vacuum');
SELECT cron.schedule('pool_consumption_vacuum', '30 3 * * *',
  $$DELETE FROM public.pool_consumption WHERE day < current_date - 90$$);

-- ─────────────────────────────────────────────────────────────────
-- M32 — Vertex AI access-token expiry monitor (#159)
-- Every 10 min: notify the sponsor if any vertex_ai credential's
-- stored access token expires within the next 5 minutes. A no-op if
-- the credential is already covered by the auto-rotation work
-- (#155); operator should disable this cron once #155 lands.
-- ─────────────────────────────────────────────────────────────────
SELECT cron.unschedule('vertex_token_expiry_monitor')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'vertex_token_expiry_monitor');
SELECT cron.schedule('vertex_token_expiry_monitor', '*/10 * * * *',
  $$INSERT INTO public.notifications (user_id, kind, payload)
    SELECT c.user_id, 'vertex_token_expiring',
           jsonb_build_object(
             'credential_id', c.id,
             'label', c.label,
             'expires_at', c.token_expires_at,
             'minutes_left', EXTRACT(EPOCH FROM (c.token_expires_at - now())) / 60
           )
      FROM public.sponsor_credentials c
     WHERE c.kind = 'vertex_ai'
       AND c.revoked_at IS NULL
       AND c.token_expires_at IS NOT NULL
       AND c.token_expires_at < now() + interval '5 minutes'
       AND c.token_expires_at > now()
       AND NOT EXISTS (
         SELECT 1 FROM public.notifications n
          WHERE n.user_id = c.user_id
            AND n.kind = 'vertex_token_expiring'
            AND n.payload->>'credential_id' = c.id::text
            AND n.created_at > now() - interval '15 minutes'
       )$$);

-- ─────────────────────────────────────────────────────────────────
-- v9 (2026-04-30): added 'gc-orphan-media' (Sundays 04:30 UTC)
--   for #163 — R2 GC for soft-deleted media + orphan blobs.
--   Token stored in vault under 'gc_orphan_media_cron_token'.
-- ─────────────────────────────────────────────────────────────────
SELECT cron.unschedule('gc_orphan_media')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'gc_orphan_media');
-- 2026-12-20: the EF checks X-Cron-Secret, but this job sent a Bearer
--   token, so every run got 403 since v9 and deleted photos stayed public
--   on R2 (audit 1.6 / S4). Same header as the other jobs.
-- 2026-12-20 (step 2): body {"mode":"delete"} turns deleting on. "Delete"
--   is reversible: objects are copied to trash/<date>/<random>/<key> and
--   the original is removed only after a confirmed copy; trash/ is purged
--   after 30 days. At most 50 objects per run (GC_MAX_DELETES). Restore:
--   docs/runbooks/gc-orphan-media-trash.md. To go back to counting only,
--   set the EF secret GC_DRY_RUN=true (wins over this body).
SELECT cron.schedule('gc_orphan_media', '30 4 * * 0',
  $$SELECT net.http_post(
    url     := 'https://reppvlqejgoqvitturxp.supabase.co/functions/v1/gc-orphan-media',
    headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
    body    := '{"mode":"delete"}'::jsonb,
    timeout_milliseconds := 120000
  )$$);

-- ─────────────────────────────────────────────────────────────────
-- v10 (2026-05-03): added 'retry-unidentified' (every 30 min)
--   Finds synced observations without any identification and
--   re-queues the identify cascade for each. Cost 0 to schedule —
--   identify itself selects cheapest available provider. Caps at
--   20 observations per run to avoid thundering herd.
--   Deployed --no-verify-jwt (cron-only).
-- ─────────────────────────────────────────────────────────────────
SELECT cron.unschedule('retry-unidentified')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'retry-unidentified');
-- 2026-12-19: the EF calls requireCronSecret() but this job sent no
--   X-Cron-Secret, so every run got 403 since v10 and the dormant-user
--   retry + 30-day 'abandoned' flip never happened. Same header pattern as
--   the jobs above. pg_net is async, so the job itself always looked
--   green — ops-heartbeat.yml now watches net._http_response for this.
SELECT cron.schedule('retry-unidentified', '*/30 * * * *',
  $$SELECT net.http_post(
    url     := 'https://reppvlqejgoqvitturxp.supabase.co/functions/v1/retry-unidentified',
    headers := ('{"Content-Type":"application/json","X-Cron-Secret":"' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret') || '"}')::jsonb,
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000
  )$$);

-- ─────────────────────────────────────────────────────────────────
-- v11 (2026-05-03): M-Loc-1 — 'refresh-place-stats' (every hour at :45)
--   Recomputes denormalized obs_count, species_count, observer_count,
--   first_obs_at, last_obs_at on public.places from synced observations
--   that have a place_id. Runs at :45 to avoid the :05/:25 cluster.
-- ─────────────────────────────────────────────────────────────────
SELECT cron.unschedule('refresh-place-stats')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refresh-place-stats');
SELECT cron.schedule(
  'refresh-place-stats',
  '45 * * * *',
  $$
  UPDATE public.places p
     SET obs_count      = s.obs_count,
         species_count  = s.species_count,
         observer_count = s.observer_count,
         first_obs_at   = s.first_obs_at,
         last_obs_at    = s.last_obs_at,
         updated_at     = now()
    FROM (
      SELECT place_id,
             COUNT(*)                        AS obs_count,
             COUNT(DISTINCT primary_taxon_id) AS species_count,
             COUNT(DISTINCT observer_id)      AS observer_count,
             MIN(observed_at)                 AS first_obs_at,
             MAX(observed_at)                 AS last_obs_at
        FROM public.observations
       WHERE sync_status = 'synced'
         AND place_id IS NOT NULL
       GROUP BY place_id
    ) s
   WHERE p.id = s.place_id;
  $$
);

-- ─────────────────────────────────────────────────────────────────
-- v12 (2026-05-04): #552 — 'refresh-karma-leaderboard-30d' (every 6h)
--   Refreshes the karma_leaderboard_30d materialized view that backs
--   the 30-day rolling tab on /community/leaderboard/. CONCURRENTLY
--   needs the unique index on user_id (created in supabase-schema.sql).
-- ─────────────────────────────────────────────────────────────────
SELECT cron.unschedule('refresh-karma-leaderboard-30d')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refresh-karma-leaderboard-30d');
SELECT cron.schedule(
  'refresh-karma-leaderboard-30d',
  '0 */6 * * *',
  $$ REFRESH MATERIALIZED VIEW CONCURRENTLY public.karma_leaderboard_30d $$
);

-- #581 — every-6h cleanup of anon_rate_limit rows older than 2 hours.
-- The longest window currently used is 1 hour (identify EF anon limit);
-- 2-hour TTL leaves margin if we add longer-window endpoints later.
DO $$
BEGIN
  PERFORM cron.unschedule('anon-rate-limit-cleanup')
    FROM cron.job WHERE jobname = 'anon-rate-limit-cleanup';
  PERFORM cron.schedule(
    'anon-rate-limit-cleanup',
    '0 */6 * * *',
    $body$DELETE FROM public.anon_rate_limit WHERE ts < now() - interval '2 hours'$body$
  );
END $$;

-- Recompute taxa rarity tiers (runs after recompute_user_stats)
SELECT cron.schedule(
  'recompute-taxa-rarity',
  '45 3 * * *',  -- 3:45 AM UTC daily, after recompute_user_stats (3:30 AM)
  $$SELECT public.recompute_taxa_rarity()$$
);
