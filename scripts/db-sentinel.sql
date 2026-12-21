-- ════════════════════════════════════════════════════════════════════════
-- Sentinel verify — single source of truth for both db-apply.yml (production
-- post-apply check) and db-validate.yml (per-PR pre-merge check).
--
-- Asserts that critical tables and functions exist after a schema apply.
-- If any are missing the script raises an exception, which fails the calling
-- workflow step. Catches partial-apply states (e.g. when an apply errored
-- mid-stream and only some objects landed).
--
-- When you add a new module, register its load-bearing tables/functions
-- here so a regression in that module's schema gets caught.
-- ════════════════════════════════════════════════════════════════════════

DO $$
DECLARE
  missing text[] := ARRAY[]::text[];
BEGIN
  -- array_append() instead of `missing || 'literal'` because Postgres
  -- can't disambiguate text[] || text vs text[] || text[] when the LHS
  -- is empty, and tries to parse the literal as an array literal,
  -- failing with "malformed array literal".

  -- Auth + core (every module depends on these)
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'users')              THEN missing := array_append(missing, 'public.users'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'observations')       THEN missing := array_append(missing, 'public.observations'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'taxa')               THEN missing := array_append(missing, 'public.taxa'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'identifications')    THEN missing := array_append(missing, 'public.identifications'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'media_files')        THEN missing := array_append(missing, 'public.media_files'); END IF;

  -- Gamification (module 08)
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'badges')             THEN missing := array_append(missing, 'public.badges'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'user_badges')        THEN missing := array_append(missing, 'public.user_badges'); END IF;

  -- Social graph (module 26 — follows/reactions/blocks/reports). The
  -- `comments` table is planned in PR #63 (m26 v2) — add to this list
  -- once that PR lands.
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'follows')                THEN missing := array_append(missing, 'public.follows'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'watchlists')             THEN missing := array_append(missing, 'public.watchlists'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'observation_reactions')  THEN missing := array_append(missing, 'public.observation_reactions'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'identification_reactions') THEN missing := array_append(missing, 'public.identification_reactions'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'blocks')                 THEN missing := array_append(missing, 'public.blocks'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'reports')                THEN missing := array_append(missing, 'public.reports'); END IF;

  -- Expert track (module 22 + 23)
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'expert_applications')    THEN missing := array_append(missing, 'public.expert_applications'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'karma_events')          THEN missing := array_append(missing, 'public.karma_events'); END IF;

  -- Console (module 24 — admin/moderator/expert)
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'user_roles')             THEN missing := array_append(missing, 'public.user_roles'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_audit')            THEN missing := array_append(missing, 'public.admin_audit'); END IF;

  -- Console PR5 — moderator surface
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'user_bans')              THEN missing := array_append(missing, 'public.user_bans'); END IF;

  -- PR10 — subject UX: ban appeals
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'ban_appeals')            THEN missing := array_append(missing, 'public.ban_appeals'); END IF;

  -- PR11 — durable admin rate limit buckets (admin Edge Function dispatcher)
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'rate_limit_buckets')     THEN missing := array_append(missing, 'public.rate_limit_buckets'); END IF;

  -- PR12 — admin observability (anomalies, weekly health digest, function-error sink)
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_anomalies')        THEN missing := array_append(missing, 'public.admin_anomalies'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_health_digests')   THEN missing := array_append(missing, 'public.admin_health_digests'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'function_errors')        THEN missing := array_append(missing, 'public.function_errors'); END IF;

  -- PR13 — future-proofing (expiring roles, two-person rule, webhooks, trust scores)
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_action_proposals')    THEN missing := array_append(missing, 'public.admin_action_proposals'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_webhooks')            THEN missing := array_append(missing, 'public.admin_webhooks'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_webhook_deliveries')  THEN missing := array_append(missing, 'public.admin_webhook_deliveries'); END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'user_roles'
      AND column_name  = 'expires_at'
  ) THEN missing := array_append(missing, 'public.user_roles.expires_at'); END IF;

  -- PR14 — deferred cleanups (per-admin tz, webhook replay protection)
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'users'
      AND column_name  = 'timezone'
  ) THEN missing := array_append(missing, 'public.users.timezone'); END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'admin_webhook_deliveries'
      AND column_name  = 'nonce'
  ) THEN missing := array_append(missing, 'public.admin_webhook_deliveries.nonce'); END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'admin_webhook_deliveries'
      AND column_name  = 'request_id'
  ) THEN missing := array_append(missing, 'public.admin_webhook_deliveries.request_id'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'reconcile_webhook_deliveries')
    THEN missing := array_append(missing, 'public.reconcile_webhook_deliveries()'); END IF;

  -- PR15 — observability UI (function_errors ack columns drive the Errors tab)
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'function_errors'
      AND column_name  = 'acknowledged_at'
  ) THEN missing := array_append(missing, 'public.function_errors.acknowledged_at'); END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'function_errors'
      AND column_name  = 'acknowledged_by'
  ) THEN missing := array_append(missing, 'public.function_errors.acknowledged_by'); END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'function_errors'
      AND column_name  = 'ack_notes'
  ) THEN missing := array_append(missing, 'public.function_errors.ack_notes'); END IF;

  -- Console PR8 — feature flags + karma config DB tables
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'app_feature_flags')      THEN missing := array_append(missing, 'public.app_feature_flags'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'karma_config')           THEN missing := array_append(missing, 'public.karma_config'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'karma_rarity_multipliers') THEN missing := array_append(missing, 'public.karma_rarity_multipliers'); END IF;

  -- Module 26 — observation_comments.locked column added in PR #77
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'observation_comments'
      AND column_name = 'locked'
  ) THEN
    missing := array_append(missing, 'public.observation_comments.locked');
  END IF;

  -- Functions used by RLS predicates and Edge Functions
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'has_role')             THEN missing := array_append(missing, 'public.has_role()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'recompute_consensus')  THEN missing := array_append(missing, 'public.recompute_consensus()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'handle_new_user')      THEN missing := array_append(missing, 'public.handle_new_user()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'list_admin_cron_runs')         THEN missing := array_append(missing, 'public.list_admin_cron_runs()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'list_admin_cron_runs_guarded') THEN missing := array_append(missing, 'public.list_admin_cron_runs_guarded()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_user_banned')               THEN missing := array_append(missing, 'public.is_user_banned()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'consume_rate_limit_token')    THEN missing := array_append(missing, 'public.consume_rate_limit_token()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'detect_admin_anomalies')      THEN missing := array_append(missing, 'public.detect_admin_anomalies()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'compute_admin_health_digest') THEN missing := array_append(missing, 'public.compute_admin_health_digest()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'auto_revoke_expired_roles')   THEN missing := array_append(missing, 'public.auto_revoke_expired_roles()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'expire_stale_proposals')      THEN missing := array_append(missing, 'public.expire_stale_proposals()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'dispatch_admin_webhooks')     THEN missing := array_append(missing, 'public.dispatch_admin_webhooks()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'compute_moderator_trust_score') THEN missing := array_append(missing, 'public.compute_moderator_trust_score()'); END IF;

  -- Edge Function RPCs created at the end of the schema file: a partial apply
  -- stops before them. The badge predicate also exists out of band in
  -- production (#867, with a parameter DEFAULT); only ours has none.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname = 'refresh_materialized_view_safely')
    THEN missing := array_append(missing, 'public.refresh_materialized_view_safely()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname = 'badge_eligible_country_diversity'
                    AND p.pronargdefaults = 0)
    THEN missing := array_append(missing, 'public.badge_eligible_country_diversity() (schema version, no parameter default)'); END IF;
  -- #867 adopted: observations.country_code is kept by the schema's trigger.
  -- Checked by definition, not name: production's hand-made trigger may carry
  -- the same name with another body.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger tg JOIN pg_proc p ON p.oid = tg.tgfoid
                  WHERE tg.tgrelid = 'public.observations'::regclass
                    AND tg.tgname = 'fill_observation_country_code_trigger' AND NOT tg.tgisinternal
                    AND pg_get_triggerdef(tg.oid) LIKE '%BEFORE INSERT OR UPDATE OF location, country_code%'
                    AND p.prosrc LIKE '%country_code_at(NEW.location)%')
    THEN missing := array_append(missing, 'public.observations trigger fill_observation_country_code_trigger (schema definition)'); END IF;
  -- ...and no other trigger writes the column behind its back (the schema
  -- warns about such a trigger but does not drop it: it may do more).
  IF EXISTS (SELECT 1 FROM pg_trigger tg JOIN pg_proc p ON p.oid = tg.tgfoid
              WHERE tg.tgrelid = 'public.observations'::regclass AND NOT tg.tgisinternal
                AND tg.tgname <> 'fill_observation_country_code_trigger'
                AND p.prosrc ~* '(?n)(NEW\.country_code\s*:=|INTO\s+NEW\.country_code\M|(^|;|\mBEGIN|\mTHEN|\mELSE|\mLOOP)\s*NEW\.country_code\s*=)')
    THEN missing := array_append(missing, 'no other observations trigger setting country_code (see docs/runbooks/schema-drift.md)'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.observations'::regclass
                  AND conname = 'observations_country_code_check'
                  AND pg_get_constraintdef(oid) = 'CHECK ((country_code ~ ''^[A-Z]{2}$''::text))')
    THEN missing := array_append(missing, 'public.observations constraint observations_country_code_check (schema definition)'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_obs_country_code'
                  AND indexdef = 'CREATE INDEX idx_obs_country_code ON public.observations USING btree (country_code)')
    THEN missing := array_append(missing, 'public.idx_obs_country_code (schema definition)'); END IF;

  -- #766 and out-of-band leftovers live in the private archive schema
  -- (owner decision 2026-12-21); none of them may be back in public.
  IF to_regclass('public.cascade_config') IS NOT NULL
    THEN missing := array_append(missing, 'public.cascade_config archived'); END IF;
  IF to_regclass('public.taxon_pair_disambiguations') IS NOT NULL
    THEN missing := array_append(missing, 'public.taxon_pair_disambiguations archived'); END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'nearby_similar_species')
    THEN missing := array_append(missing, 'public.nearby_similar_species() archived'); END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'jsonb_to_geography')
    THEN missing := array_append(missing, 'public.jsonb_to_geography() archived'); END IF;
  -- Duplicate places indexes: only a provable duplicate (the schema's own
  -- test) counts; one the schema kept on purpose, with a warning, does not.
  IF to_regclass('public.places_geo_idx') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_index g WHERE g.indexrelid = to_regclass('public.idx_places_geometry') AND g.indisvalid)
     AND replace(pg_get_indexdef(to_regclass('public.places_geo_idx')), 'places_geo_idx', 'idx_places_geometry')
       = pg_get_indexdef(to_regclass('public.idx_places_geometry'))
    THEN missing := array_append(missing, 'public.places_geo_idx dropped (duplicate of idx_places_geometry)'); END IF;
  IF to_regclass('public.places_slug_idx') IS NOT NULL AND EXISTS (
       SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_am am ON am.oid = ic.relam,
                     pg_index u
        WHERE i.indexrelid = to_regclass('public.places_slug_idx') AND NOT i.indisunique AND am.amname = 'btree'
          AND i.indnatts = 1 AND i.indexprs IS NULL AND i.indpred IS NULL
          AND u.indrelid = i.indrelid AND u.indisunique AND u.indisvalid AND u.indnatts = 1 AND u.indkey[0] = i.indkey[0]
          AND u.indexprs IS NULL AND u.indpred IS NULL
          AND u.indclass = i.indclass AND u.indcollation = i.indcollation)
    THEN missing := array_append(missing, 'public.places_slug_idx dropped (duplicate of the places slug key)'); END IF;

  -- Module 28 — Community discovery (Nearby RPCs, both centroid- and GPS-based)
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'community_observers_nearby')    THEN missing := array_append(missing, 'public.community_observers_nearby()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'community_observers_nearby_at') THEN missing := array_append(missing, 'public.community_observers_nearby_at()'); END IF;

  -- PR16 — admin entity browser hot-path indexes. If a future schema
  -- change drops one of these the corresponding admin browser tab silently
  -- regresses to a sequential scan. Sentinel keeps that observable.
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_id_created_desc')              THEN missing := array_append(missing, 'public.idx_id_created_desc'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_notifications_kind_created')   THEN missing := array_append(missing, 'public.idx_notifications_kind_created'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_media_active_created')         THEN missing := array_append(missing, 'public.idx_media_active_created'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_follows_created_desc')         THEN missing := array_append(missing, 'public.idx_follows_created_desc'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_projects_created_desc')        THEN missing := array_append(missing, 'public.idx_projects_created_desc'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_comments_author_created')      THEN missing := array_append(missing, 'public.idx_comments_author_created'); END IF;

  IF array_length(missing, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'Sentinel verify failed — missing objects: %', missing;
  END IF;
END $$;

-- RLS coverage summary (informational; spots tables that lost RLS).
SELECT
  count(*) FILTER (WHERE rowsecurity)     AS tables_with_rls,
  count(*) FILTER (WHERE NOT rowsecurity) AS tables_without_rls,
  count(*)                                AS public_tables_total
FROM pg_tables
WHERE schemaname = 'public';

-- Verify has_active_sponsorship exists (client-side isAvailable check).
SELECT proname FROM pg_proc
  JOIN pg_namespace ON pg_namespace.oid = pg_proc.pronamespace
  WHERE nspname = 'public' AND proname = 'has_active_sponsorship';

-- Live check of the users read/write paths as a signed-in user (schema
-- block "AUTHENTICATED: USERS COLUMN-LEVEL SELECT"). For one existing user,
-- acting as authenticated: their own private columns come through
-- get_my_profile(), SELECT birthday FROM users is denied, and an UPDATE of
-- their own notification_prefs works (rolled back). Prints only
-- pass / skipped (no users); raises on failure. Role and claims are local to
-- this block's transaction.
DO $users_live_check$
DECLARE
  v_uid uuid;
  n int;
  denied boolean := false;
BEGIN
  SELECT id INTO v_uid FROM public.users ORDER BY created_at LIMIT 1;
  IF v_uid IS NULL THEN
    RAISE NOTICE 'users live check: skipped (no users)';
    RETURN;
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_uid::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  SELECT count(*) INTO n FROM public.get_my_profile();
  IF n <> 1 THEN
    RAISE EXCEPTION 'users live check failed: get_my_profile()';
  END IF;

  BEGIN
    PERFORM birthday FROM public.users WHERE id = v_uid;
  EXCEPTION WHEN insufficient_privilege THEN denied := true;
  END;
  IF NOT denied THEN
    RAISE EXCEPTION 'users live check failed: birthday readable through the table';
  END IF;

  BEGIN
    UPDATE public.users SET notification_prefs = '{"sentinel":true}'::jsonb WHERE id = v_uid;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 1 THEN
      RAISE EXCEPTION 'users live check failed: notification_prefs update';
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'sentinel-rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sentinel-rollback' THEN RAISE; END IF;
  END;

  EXECUTE 'RESET ROLE';
  RAISE NOTICE 'users live check: pass';
END
$users_live_check$;

SELECT 'sentinel ok' AS status;
