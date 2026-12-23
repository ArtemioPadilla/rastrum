-- tests/sql/account-delete.sql
--
-- delete_account(user, mode), the database step of "Delete my account",
-- against the applied schema. Every block runs in a transaction that is
-- rolled back. Run by db-validate.yml after the schema is applied.
--
-- One fixture (pg_temp.account_delete_fixture) for both modes: A deletes
-- their account; B and C are other people whose rows must stay as they were,
-- except the consensus of an observation where A had an identification
-- (checked against recompute_consensus on the identifications left).

\set ON_ERROR_STOP on
\timing off

CREATE OR REPLACE FUNCTION pg_temp.account_delete_fixture() RETURNS void
LANGUAGE plpgsql AS $fx$
DECLARE
  a  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000a';
  b  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000b';
  c  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000c';
  d  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000d';
  t1 CONSTANT uuid := 'ad000000-0000-4000-8000-0000000000e1';
  t2 CONSTANT uuid := 'ad000000-0000-4000-8000-0000000000e2';
  poly CONSTANT text := 'SRID=4326;MULTIPOLYGON(((-100 19,-98 19,-98 21,-100 21,-100 19)))';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (a, 'del-a@test.rastrum'), (b, 'del-b@test.rastrum'), (c, 'del-c@test.rastrum'), (d, 'del-d@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (a, 'del_a', 'Alice Leaving'), (b, 'del_b', 'Bea'), (c, 'del_c', 'Cy'), (d, 'del_d', 'Dee')
    ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, display_name = EXCLUDED.display_name;
  INSERT INTO public.taxa (id, scientific_name) VALUES (t1, 'Quercus rugosa'), (t2, 'Quercus laurina')
    ON CONFLICT (id) DO NOTHING;

  -- A shares exact positions where no level is asked for (the default is
  -- about 1 km), so a1 stays at its precise point.
  INSERT INTO public.user_location_prefs (user_id, location_precision) VALUES (a, 'exact')
    ON CONFLICT (user_id) DO UPDATE SET location_precision = 'exact';

  -- A's observations: public point, coarsened point, hidden point; and one
  -- whose client-chosen id is C's user id (its folder is C's, never A's).
  INSERT INTO public.observations (id, observer_id, observed_at, location, accuracy_m, altitude_m,
                                   obscure_level, notes, device_make, device_model, sync_status) VALUES
    ('ad000000-0000-4000-8000-0000000000a1', a, now() - interval '3 days', 'SRID=4326;POINT(-99.13321 19.43261)', 5, 2240,
     'none', 'Behind my house', 'Acme', 'Phone 9', 'synced'),
    ('ad000000-0000-4000-8000-0000000000a2', a, now() - interval '3 days', 'SRID=4326;POINT(-99.13321 19.43261)', 5, 2240,
     '0.2deg', 'near the school', 'Acme', 'Phone 9', 'synced'),
    ('ad000000-0000-4000-8000-0000000000a3', a, now() - interval '3 days', 'SRID=4326;POINT(-99.13321 19.43261)', 5, 2240,
     'full', NULL, NULL, NULL, 'synced'),
    (c, a, now() - interval '3 days', 'SRID=4326;POINT(-99.2 19.5)', NULL, NULL, '5km', NULL, NULL, NULL, 'synced');
  INSERT INTO public.media_files (observation_id, media_type, url, exif_data, gps_lat, gps_lng, device_make, original_filename) VALUES
    ('ad000000-0000-4000-8000-0000000000a1', 'photo',
     'https://media.rastrum.org/observations/ad000000-0000-4000-8000-0000000000a1/1.jpg',
     '{"Make":"Acme"}', 19.43261, -99.13321, 'Acme', 'IMG_0001.jpg'),
    -- in A's own folder, and on another host (never touched)
    ('ad000000-0000-4000-8000-0000000000a2', 'photo',
     'https://media.rastrum.org/observations/ad000000-0000-4000-8000-00000000000a/2.jpg', NULL, NULL, NULL, NULL, NULL),
    ('ad000000-0000-4000-8000-0000000000a3', 'photo', 'https://elsewhere.example/a.jpg', NULL, NULL, NULL, NULL, NULL),
    -- under the observation whose id is C's user id: C's folder
    (c, 'photo', 'https://media.rastrum.org/observations/ad000000-0000-4000-8000-00000000000c/p.jpg', NULL, NULL, NULL, NULL, NULL),
    -- stored by the early Supabase Storage fallback
    ('ad000000-0000-4000-8000-0000000000a1', 'photo',
     'https://abcdefgh.supabase.co/storage/v1/object/public/media/observations/ad000000-0000-4000-8000-0000000000a1/s.jpg',
     NULL, NULL, NULL, NULL, NULL);
  -- A photo they had already deleted.
  INSERT INTO public.media_files (id, observation_id, media_type, url, deleted_at) VALUES
    ('ad000000-0000-4000-8000-0000000000e9', 'ad000000-0000-4000-8000-0000000000a2', 'photo',
     'https://media.rastrum.org/observations/ad000000-0000-4000-8000-0000000000a2/old.jpg', now());
  UPDATE public.users SET avatar_url = 'https://media.rastrum.org/avatars/ad000000-0000-4000-8000-00000000000a/me.jpg'
   WHERE id = a;

  -- B's and C's observations.
  INSERT INTO public.observations (id, observer_id, observed_at, location, obscure_level, notes, sync_status) VALUES
    ('ad000000-0000-4000-8000-0000000000b1', b, now() - interval '2 days', 'SRID=4326;POINT(-99.1 19.4)', 'none', 'B note', 'synced'),
    ('ad000000-0000-4000-8000-0000000000c1', c, now() - interval '2 days', 'SRID=4326;POINT(-99.15 19.45)', 'none', 'C note', 'synced');

  -- Identifications: on B's b1 a primary machine one, A, C and D; B on A's a1.
  -- A is a verified expert in t2, so A's dissent (weight 3) outweighs C and D
  -- agreeing on the primary t1: not research grade while A's identification
  -- stands; research grade once it is gone and consensus is recomputed.
  INSERT INTO public.user_expertise (user_id, taxon_id, verified_at) VALUES (a, t2, now());
  INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, source, confidence, validated_by, validated_at, is_primary) VALUES
    ('ad000000-0000-4000-8000-0000000000b1', t1, 'Quercus rugosa',  'plantnet', 0.9, NULL, NULL, true),
    ('ad000000-0000-4000-8000-0000000000b1', t2, 'Quercus laurina', 'human', 0.9, a, now(), false),
    ('ad000000-0000-4000-8000-0000000000b1', t1, 'Quercus rugosa',  'human', 0.9, c, now(), false),
    ('ad000000-0000-4000-8000-0000000000b1', t1, 'Quercus rugosa',  'human', 0.9, d, now(), false),
    ('ad000000-0000-4000-8000-0000000000a1', t1, 'Quercus rugosa',  'human', 0.9, b, now(), false);
  PERFORM public.recompute_consensus('ad000000-0000-4000-8000-0000000000b1');

  -- Comments: A on b1 with a reply by B, A on b1 alone, B on a1.
  INSERT INTO public.observation_comments (id, observation_id, author_id, body) VALUES
    ('ad000000-0000-4000-8000-0000000000f1', 'ad000000-0000-4000-8000-0000000000b1', a, 'Nice oak, Alice here'),
    ('ad000000-0000-4000-8000-0000000000f3', 'ad000000-0000-4000-8000-0000000000b1', a, 'Alone'),
    ('ad000000-0000-4000-8000-0000000000f4', 'ad000000-0000-4000-8000-0000000000a1', b, 'B on A');
  INSERT INTO public.observation_comments (id, observation_id, author_id, body, parent_id) VALUES
    ('ad000000-0000-4000-8000-0000000000f2', 'ad000000-0000-4000-8000-0000000000b1', b, 'Thanks', 'ad000000-0000-4000-8000-0000000000f1');
  -- A thread: A, A replying to themselves, then C below that.
  INSERT INTO public.observation_comments (id, observation_id, author_id, body) VALUES
    ('ad000000-0000-4000-8000-0000000000f5', 'ad000000-0000-4000-8000-0000000000c1', a, 'Thread start');
  INSERT INTO public.observation_comments (id, observation_id, author_id, body, parent_id) VALUES
    ('ad000000-0000-4000-8000-0000000000f6', 'ad000000-0000-4000-8000-0000000000c1', a, 'Me again', 'ad000000-0000-4000-8000-0000000000f5');
  INSERT INTO public.observation_comments (id, observation_id, author_id, body, parent_id) VALUES
    ('ad000000-0000-4000-8000-0000000000f7', 'ad000000-0000-4000-8000-0000000000c1', c, 'C below', 'ad000000-0000-4000-8000-0000000000f6');

  -- Social and personal rows.
  INSERT INTO public.follows (follower_id, followee_id) VALUES (a, b), (b, a), (b, c);
  INSERT INTO public.blocks (blocker_id, blocked_id) VALUES (a, c);
  INSERT INTO public.notifications (user_id, kind, payload) VALUES
    (b, 'reaction', jsonb_build_object('actor_id', a)), (b, 'reaction', jsonb_build_object('actor_id', c));
  INSERT INTO public.user_api_tokens (user_id, token_hash, prefix, scopes) VALUES (a, 'hash-a', 'rst_a', ARRAY['observe']);
  INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (a, 'https://push.test/a', 'k', 's');

  -- Sponsoring: A sponsors B with a credential whose secret is in Vault.
  INSERT INTO vault.secrets (id) VALUES ('ad000000-0000-4000-8000-0000000000d1');
  INSERT INTO public.sponsor_credentials (id, user_id, provider, kind, label, vault_secret_id) VALUES
    ('ad000000-0000-4000-8000-0000000000d2', a, 'anthropic', 'api_key', 'mine', 'ad000000-0000-4000-8000-0000000000d1');
  INSERT INTO public.sponsorships (sponsor_id, beneficiary_id, credential_id, provider, monthly_call_cap) VALUES
    (a, b, 'ad000000-0000-4000-8000-0000000000d2', 'anthropic', 100);
  INSERT INTO public.sponsor_pools (sponsor_id, credential_id, total_cap) VALUES
    (a, 'ad000000-0000-4000-8000-0000000000d2', 100);

  -- Projects: shared with B (earliest) and C, others' observations only,
  -- solo.
  INSERT INTO public.projects (id, slug, name, polygon, owner_user_id) VALUES
    ('ad000000-0000-4000-8000-000000000091', 'del-shared', 'Shared', poly::geography, a),
    ('ad000000-0000-4000-8000-000000000092', 'del-others', 'Others', poly::geography, a),
    ('ad000000-0000-4000-8000-000000000093', 'del-solo', 'Solo', poly::geography, a);
  INSERT INTO public.project_members (project_id, user_id, added_at) VALUES
    ('ad000000-0000-4000-8000-000000000091', c, now() - interval '1 day'),
    ('ad000000-0000-4000-8000-000000000091', b, now() - interval '9 days');
  UPDATE public.observations SET project_id = 'ad000000-0000-4000-8000-000000000092'
   WHERE id = 'ad000000-0000-4000-8000-0000000000c1';
  -- The solo project holds A's own observation only.
  UPDATE public.observations SET project_id = 'ad000000-0000-4000-8000-000000000093'
   WHERE id = 'ad000000-0000-4000-8000-0000000000a1';

  -- B's private project, A a member, holding A's coarsened observation.
  INSERT INTO public.projects (id, slug, name, polygon, owner_user_id, visibility) VALUES
    ('ad000000-0000-4000-8000-000000000094', 'del-private', 'Private', poly::geography, b, 'private');
  INSERT INTO public.project_members (project_id, user_id) VALUES ('ad000000-0000-4000-8000-000000000094', a);
  UPDATE public.observations SET project_id = 'ad000000-0000-4000-8000-000000000094'
   WHERE id = 'ad000000-0000-4000-8000-0000000000a2';

  -- A private project former member already owns (from an earlier
  -- deletion) over the same area: A's unassigned observations stay out of it.
  INSERT INTO public.projects (id, slug, name, polygon, owner_user_id, visibility) VALUES
    ('ad000000-0000-4000-8000-000000000095', 'del-fm-private', 'Earlier', poly::geography, public.former_member_id(), 'private');

  -- A publishes under CC BY-NC by default; place names on two observations.
  UPDATE public.users SET observer_license = 'CC BY-NC 4.0' WHERE id = a;
  UPDATE public.observations SET locality = 'Centro' WHERE id = 'ad000000-0000-4000-8000-0000000000a1';
  UPDATE public.observations SET locality = 'Rancho X, km 3' WHERE id = 'ad000000-0000-4000-8000-0000000000a2';

  -- Roles: A and D are admins; A granted C a role; A hid C's observation.
  INSERT INTO public.user_roles (user_id, role, granted_by) VALUES (a, 'admin', NULL), (d, 'admin', NULL), (c, 'moderator', a);
  UPDATE public.observations SET hidden_by = a WHERE id = 'ad000000-0000-4000-8000-0000000000c1';
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, reason, ip, user_agent)
  VALUES (a, 'role_grant', 'user', c::text, 'test', '10.0.0.1', 'UA');
  -- Records about A (A as the target, or named in someone else's row): they
  -- stay, without A. Covered: admin_audit (target_id, before, after,
  -- reason), admin_action_proposals (target_id, payload, reason),
  -- admin_anomalies (details, ack_notes), admin_webhook_deliveries (payload,
  -- error), function_errors (context, error_message, ack_notes), reports
  -- (target_id, note), ban_appeals (message, reviewer_note), user_bans
  -- (reason) of others; others' notifications, activity_events,
  -- surprise_events and wrapped_cache that name A go.
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, before, after, reason)
  VALUES (d, 'role_grant', 'user', a::text,
          jsonb_build_object('email', 'del-a@test.rastrum', 'username', 'del_a'),
          jsonb_build_object('user_id', a), 'asked by @del_a, Alice Leaving (del-a@test.rastrum)');
  INSERT INTO public.admin_action_proposals (proposer_id, op, target_type, target_id, payload, reason)
  VALUES (d, 'role_grant', 'user', a::text, jsonb_build_object('user_id', a), 'grant Alice Leaving a role');
  INSERT INTO public.admin_anomalies (kind, window_start, window_end, event_count, details, ack_notes)
  VALUES ('bulk_hide', now() - interval '1 hour', now(), 3, jsonb_build_object('user_id', a), 'seen, @del_a');
  INSERT INTO public.admin_webhooks (id, url, events, secret, created_by)
  VALUES ('ad000000-0000-4000-8000-0000000000d7', 'https://hooks.test/x', ARRAY['role_grant'], gen_random_uuid()::text, d);
  INSERT INTO public.admin_webhook_deliveries (webhook_id, event, payload, error)
  VALUES ('ad000000-0000-4000-8000-0000000000d7', 'role_grant', jsonb_build_object('target_id', a), 'timeout for del-a@test.rastrum');
  INSERT INTO public.function_errors (function_name, code, context, error_message, ack_notes)
  VALUES ('test', 'x', jsonb_build_object('user', a), 'failed for del-a@test.rastrum', 'Alice Leaving again');
  INSERT INTO public.reports (reporter_id, target_type, target_id, reason, note)
  VALUES (b, 'user', a, 'spam', 'user @del_a keeps posting this');
  INSERT INTO public.user_bans (id, user_id, reason, banned_by)
  VALUES ('ad000000-0000-4000-8000-0000000000d8', c, 'spam, like @del_a', d);
  INSERT INTO public.ban_appeals (ban_id, appellant_id, message, reviewer_note)
  VALUES ('ad000000-0000-4000-8000-0000000000d8', c, 'I am not the same as Alice Leaving, please lift it', 'checked against @del_a');
  INSERT INTO public.notifications (user_id, kind, payload) VALUES (b, 'reaction', jsonb_build_object('follower_id', a));
  INSERT INTO public.activity_events (actor_id, kind, payload, visibility)
  VALUES (b, 'badge_earned', jsonb_build_object('with', a), 'public');
  INSERT INTO public.surprise_events (user_id, kind, payload) VALUES (b, 'rarito', jsonb_build_object('from', 'del_a'));
  INSERT INTO public.wrapped_cache (user_id, year, payload) VALUES (b, 2026, jsonb_build_object('top_identifier', 'del_a'));

  -- The archived leftover, where this database has it (production; CI after
  -- its drift step): A last changed a row.
  IF to_regclass('archive.cascade_config') IS NOT NULL THEN
    EXECUTE 'INSERT INTO archive.cascade_config (key, updated_by) VALUES (''del-test'', $1)' USING a;
  END IF;
END;
$fx$;

-- Every column of every base table in public that still holds A's id,
-- username, display name or email after the deletion, less what is allowed
-- (with the reason). A table added later that keeps a person shows up here.
CREATE OR REPLACE FUNCTION pg_temp.leftovers(p_mode text) RETURNS text[]
LANGUAGE plpgsql AS $lo$
DECLARE
  a_id    CONSTANT text := 'ad000000-0000-4000-8000-00000000000a';
  a_name  CONSTANT text := 'del_a';
  a_shown CONSTANT text := 'Alice Leaving';
  a_mail  CONSTANT text := 'del-a@test.rastrum';
  allowed text[] := ARRAY[
    -- The queue holds the keys and the auth account still to remove.
    'account_deletion_queue.value'
  ] || CASE WHEN p_mode = 'anonymous' THEN ARRAY[
    -- Kept photos stay at their keys (observations/<id>/…) until the
    -- follow-up moves them; the page says so.
    'media_files.url', 'media_files.thumbnail_url'
  ] ELSE ARRAY[]::text[] END;
  col record;
  hit boolean;
  found text[] := '{}';
BEGIN
  FOR col IN
    SELECT c.table_name AS t, c.column_name AS k, c.data_type AS ty
      FROM information_schema.columns c
      JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
     WHERE c.table_schema = 'public' AND tb.table_type = 'BASE TABLE'
       AND (c.data_type IN ('uuid', 'text', 'character varying', 'character', 'jsonb', 'json', 'ARRAY'))
  LOOP
    IF col.ty = 'uuid' THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE %I = $1::uuid)', col.t, col.k) INTO hit USING a_id;
    ELSIF col.ty IN ('text', 'character varying', 'character') THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE %I = $2 OR strpos(%I, $1) > 0 OR strpos(%I, $3) > 0'
                     ' OR strpos(lower(%I), $4) > 0 OR strpos(lower(%I), ''@'' || $2) > 0)',
                     col.t, col.k, col.k, col.k, col.k, col.k)
        INTO hit USING a_id, a_name, a_shown, a_mail;
    ELSE
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE strpos(%I::text, $1) > 0 OR strpos(%I::text, $2) > 0 OR strpos(%I::text, $3) > 0 OR strpos(%I::text, $4) > 0)',
                     col.t, col.k, col.k, col.k, col.k)
        INTO hit USING a_id, '"' || a_name || '"', a_shown, a_mail;
    END IF;
    IF hit AND NOT (col.t || '.' || col.k) = ANY (allowed) THEN
      found := found || (col.t || '.' || col.k);
    END IF;
  END LOOP;
  RETURN found;
END;
$lo$;

-- Every row of B, C and D that the deletion must leave as it was. Columns
-- that change by design are left out and checked on their own: consensus on
-- an observation where A had an identification, who-did-this columns that
-- pointed at A, and counters kept by triggers.
CREATE OR REPLACE FUNCTION pg_temp.others_snapshot() RETURNS text
LANGUAGE sql AS $snap$
  -- Rows on A's own observations go with them in delete mode, by design.
  WITH a_obs AS (SELECT unnest(ARRAY['ad000000-0000-4000-8000-0000000000a1', 'ad000000-0000-4000-8000-0000000000a2',
                                     'ad000000-0000-4000-8000-0000000000a3', 'ad000000-0000-4000-8000-00000000000c']::uuid[]) AS id),
  others AS (SELECT unnest(ARRAY['ad000000-0000-4000-8000-00000000000b',
                                      'ad000000-0000-4000-8000-00000000000c',
                                      'ad000000-0000-4000-8000-00000000000d']::uuid[]) AS id)
  SELECT md5(string_agg(x, E'\n' ORDER BY x)) FROM (
    SELECT 'u ' || (to_jsonb(u) - ARRAY['follower_count','following_count','updated_at','karma_total',
                                         'karma_updated_at','stats_json','stats_cached_at','credentialed_by',
                                         'vote_count'])::text AS x
      FROM public.users u WHERE u.id IN (SELECT id FROM others)
    UNION ALL
    SELECT 'o ' || (to_jsonb(o) - ARRAY['primary_taxon_id','identification_status','last_material_edit_at',
                                         'updated_at','hidden_by'])::text
      FROM public.observations o WHERE o.observer_id IN (SELECT id FROM others)
    UNION ALL
    SELECT 'i ' || (to_jsonb(i) - ARRAY['is_primary','is_research_grade'])::text
      FROM public.identifications i WHERE i.validated_by IN (SELECT id FROM others)
       AND i.observation_id NOT IN (SELECT id FROM a_obs)
    UNION ALL
    SELECT 'c ' || to_jsonb(k)::text FROM public.observation_comments k WHERE k.author_id IN (SELECT id FROM others)
       AND k.observation_id NOT IN (SELECT id FROM a_obs)
    UNION ALL
    SELECT 'f ' || to_jsonb(f)::text FROM public.follows f
     WHERE f.follower_id IN (SELECT id FROM others) AND f.followee_id IN (SELECT id FROM others)
    UNION ALL
    SELECT 'n ' || (to_jsonb(n) - 'read_at')::text FROM public.notifications n
     WHERE n.user_id IN (SELECT id FROM others) AND n.kind <> 'project_owner'
       -- one that names A goes, by design
       AND strpos(n.payload::text, 'ad000000-0000-4000-8000-00000000000a') = 0
    UNION ALL
    SELECT 'r ' || (to_jsonb(r) - 'granted_by')::text FROM public.user_roles r WHERE r.user_id IN (SELECT id FROM others)
  ) s;
$snap$;

-- What both modes must leave: B's, C's and D's rows as they were, consensus
-- recomputed where A had an identification, projects handed on, who-did-this
-- pointing at former member, an audit row without personal data, and a
-- second call that changes nothing.
CREATE OR REPLACE FUNCTION pg_temp.check_common(p_mode text) RETURNS void
LANGUAGE plpgsql AS $chk$
DECLARE
  a  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000a';
  b  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000b';
  c  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000c';
  fm CONSTANT uuid := public.former_member_id();
  b1 CONSTANT uuid := 'ad000000-0000-4000-8000-0000000000b1';
  cons_before text;
  cons_after  text;
  aud record;
  res jsonb;
BEGIN
  -- Test common-1: others' rows are as they were.
  IF pg_temp.others_snapshot() IS DISTINCT FROM (SELECT s FROM before_snap) THEN
    RAISE EXCEPTION 'FAIL [common-1 %]: a row of B, C or D changed', p_mode;
  END IF;

  -- Test common-2: A's identification on B's observation is gone and its
  -- consensus is what recompute_consensus gives for what is left.
  IF EXISTS (SELECT 1 FROM public.identifications WHERE observation_id = b1 AND validated_by IN (a, fm)) THEN
    RAISE EXCEPTION 'FAIL [common-2 %]: A''s identification on B''s observation is left', p_mode;
  END IF;
  SELECT to_jsonb(o)->>'primary_taxon_id' || '|' ||
         (SELECT string_agg(i.id || ':' || i.is_primary || ':' || i.is_research_grade, ',' ORDER BY i.id)
            FROM public.identifications i WHERE i.observation_id = b1)
    INTO cons_before FROM public.observations o WHERE o.id = b1;
  PERFORM public.recompute_consensus(b1);
  SELECT to_jsonb(o)->>'primary_taxon_id' || '|' ||
         (SELECT string_agg(i.id || ':' || i.is_primary || ':' || i.is_research_grade, ',' ORDER BY i.id)
            FROM public.identifications i WHERE i.observation_id = b1)
    INTO cons_after FROM public.observations o WHERE o.id = b1;
  IF cons_before IS DISTINCT FROM cons_after THEN
    RAISE EXCEPTION 'FAIL [common-2 %]: consensus was not recomputed (% vs %)', p_mode, cons_before, cons_after;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.identifications WHERE observation_id = b1 AND is_primary AND is_research_grade) THEN
    RAISE EXCEPTION 'FAIL [common-2 %]: without A''s dissent the observation should be research grade', p_mode;
  END IF;

  -- Test common-3: comments. The one B replied to stays, emptied, under
  -- former member; the other is gone; B's reply is there.
  IF NOT EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'ad000000-0000-4000-8000-0000000000f1'
                  AND author_id = fm AND body = '[deleted]' AND deleted_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'ad000000-0000-4000-8000-0000000000f3')
     OR NOT EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'ad000000-0000-4000-8000-0000000000f2')
     -- the whole thread above C's reply stays, emptied
     OR (SELECT count(*) FROM public.observation_comments
          WHERE id IN ('ad000000-0000-4000-8000-0000000000f5', 'ad000000-0000-4000-8000-0000000000f6')
            AND author_id = fm AND body = '[deleted]') <> 2
     OR NOT EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'ad000000-0000-4000-8000-0000000000f7') THEN
    RAISE EXCEPTION 'FAIL [common-3 %]: comments not handled as designed', p_mode;
  END IF;

  -- Test common-4: projects. Shared -> B (longest-standing member, notified
  -- without A's name); others' observations -> former member; one holding
  -- only A's observations -> former member when they are kept, else gone.
  IF (SELECT owner_user_id FROM public.projects WHERE id = 'ad000000-0000-4000-8000-000000000091') IS DISTINCT FROM b
     OR (SELECT owner_user_id FROM public.projects WHERE id = 'ad000000-0000-4000-8000-000000000092') IS DISTINCT FROM fm
     OR (p_mode = 'delete' AND EXISTS (SELECT 1 FROM public.projects WHERE id = 'ad000000-0000-4000-8000-000000000093'))
     OR (p_mode = 'anonymous' AND (SELECT owner_user_id FROM public.projects
                                    WHERE id = 'ad000000-0000-4000-8000-000000000093') IS DISTINCT FROM fm) THEN
    RAISE EXCEPTION 'FAIL [common-4 %]: projects not handed on as designed', p_mode;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE user_id = b AND kind = 'project_owner'
                  AND payload->>'project_id' = 'ad000000-0000-4000-8000-000000000091'
                  AND payload::text NOT LIKE '%' || a || '%' AND payload::text NOT ILIKE '%alice%') THEN
    RAISE EXCEPTION 'FAIL [common-4 %]: the new owner was not told, or was told who left', p_mode;
  END IF;

  -- Test common-5: who-did-this points at former member.
  IF (SELECT hidden_by FROM public.observations WHERE id = 'ad000000-0000-4000-8000-0000000000c1') IS DISTINCT FROM fm
     OR (SELECT granted_by FROM public.user_roles WHERE user_id = c AND role = 'moderator') IS DISTINCT FROM fm
     OR NOT EXISTS (SELECT 1 FROM public.admin_audit WHERE actor_id = fm AND op = 'role_grant'
                     AND target_id = c::text AND ip IS NULL AND user_agent IS NULL) THEN
    RAISE EXCEPTION 'FAIL [common-5 %]: who-did-this not moved to former member', p_mode;
  END IF;

  -- Test common-6: the audit row says what happened, not who.
  SELECT * INTO aud FROM public.admin_audit WHERE op = 'account_delete' ORDER BY created_at DESC LIMIT 1;
  IF aud.actor_id IS DISTINCT FROM fm OR aud.target_id IS NOT NULL OR aud.after->>'mode' <> p_mode
     OR to_jsonb(aud)::text LIKE '%' || a || '%' OR to_jsonb(aud)::text ILIKE '%alice%'
     OR to_jsonb(aud)::text ILIKE '%del_a%' THEN
    RAISE EXCEPTION 'FAIL [common-6 %]: the audit row is missing or holds personal data: %', p_mode, to_jsonb(aud);
  END IF;

  -- Test common-7: a second call changes nothing.
  res := public.delete_account(a, p_mode);
  IF res->>'status' <> 'already_deleted' OR pg_temp.others_snapshot() IS DISTINCT FROM (SELECT s FROM before_snap) THEN
    RAISE EXCEPTION 'FAIL [common-7 %]: a second call was not a no-op: %', p_mode, res;
  END IF;

  -- Test common-9: until the drain removes it, the auth account is banned.
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = a AND banned_until > now() + interval '100 years') THEN
    RAISE EXCEPTION 'FAIL [common-9 %]: the auth account is not banned while it waits in the queue', p_mode;
  END IF;

  -- Test common-10: records about A stay, without A: same op and actor,
  -- target former member, reason kept with A's name replaced.
  IF NOT EXISTS (SELECT 1 FROM public.admin_audit
                  WHERE actor_id = 'ad000000-0000-4000-8000-00000000000d' AND op = 'role_grant'
                    AND target_id = fm::text AND before IS NULL AND after IS NULL
                    AND reason = 'asked by former member, former member (former member)')
     OR NOT EXISTS (SELECT 1 FROM public.reports WHERE target_type = 'user' AND target_id = fm
                     AND note = 'user former member keeps posting this')
     OR NOT EXISTS (SELECT 1 FROM public.admin_action_proposals WHERE target_id = fm::text
                     AND reason = 'grant former member a role' AND payload = '{}'::jsonb)
     OR NOT EXISTS (SELECT 1 FROM public.ban_appeals
                     WHERE message = 'I am not the same as former member, please lift it') THEN
    RAISE EXCEPTION 'FAIL [common-10 %]: a record about A was lost or still names A', p_mode;
  END IF;

  -- Test common-8: nothing in public still names A, outside the allowlist.
  IF cardinality(pg_temp.leftovers(p_mode)) > 0 THEN
    RAISE EXCEPTION 'FAIL [common-8 %]: still naming the deleted person: %', p_mode, pg_temp.leftovers(p_mode);
  END IF;
END;
$chk$;

-- CI's Postgres has no Supabase Vault: a stand-in table, created in each
-- transaction below and rolled back with it.

-- ────────────────────────────────────────────────────────────────────────────
-- Mode 'anonymous'
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (id uuid PRIMARY KEY);
SELECT pg_temp.account_delete_fixture();
CREATE TEMP TABLE before_snap AS SELECT pg_temp.others_snapshot() AS s;
CREATE TEMP TABLE before_pub AS
  SELECT id, location_public FROM public.observations WHERE observer_id = 'ad000000-0000-4000-8000-00000000000a';
CREATE TEMP TABLE result AS
  SELECT public.delete_account('ad000000-0000-4000-8000-00000000000a', 'anonymous') AS r;

DO $$
DECLARE
  a   CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000a';
  fm  CONSTANT uuid := public.former_member_id();
  res jsonb := (SELECT r FROM result);
  n   int;
  obs record;
  v_batch uuid := (res->>'batch')::uuid;
BEGIN
  IF res->>'status' <> 'deleted' THEN RAISE EXCEPTION 'FAIL [anon-0]: %', res; END IF;

  -- Test anon-1: nothing of A's is left under A.
  IF EXISTS (SELECT 1 FROM public.users WHERE id = a)
     OR EXISTS (SELECT 1 FROM public.observations WHERE observer_id = a)
     OR EXISTS (SELECT 1 FROM public.identifications WHERE validated_by = a)
     OR EXISTS (SELECT 1 FROM public.observation_comments WHERE author_id = a)
     OR EXISTS (SELECT 1 FROM public.follows WHERE a IN (follower_id, followee_id))
     OR EXISTS (SELECT 1 FROM public.blocks WHERE a IN (blocker_id, blocked_id))
     OR EXISTS (SELECT 1 FROM public.user_api_tokens WHERE user_id = a)
     OR EXISTS (SELECT 1 FROM public.push_subscriptions WHERE user_id = a)
     OR EXISTS (SELECT 1 FROM public.sponsor_credentials WHERE user_id = a)
     OR EXISTS (SELECT 1 FROM public.sponsorships WHERE a IN (sponsor_id, beneficiary_id))
     OR EXISTS (SELECT 1 FROM public.sponsor_pools WHERE sponsor_id = a)
     OR EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = a OR granted_by = a)
     OR EXISTS (SELECT 1 FROM public.notifications WHERE payload->>'actor_id' = a::text)
     OR EXISTS (SELECT 1 FROM public.admin_audit WHERE actor_id = a)
     OR EXISTS (SELECT 1 FROM vault.secrets WHERE id = 'ad000000-0000-4000-8000-0000000000d1') THEN
    RAISE EXCEPTION 'FAIL [anon-1]: a row of A''s is left';
  END IF;

  -- Test anon-2: their observations stay, under former member, at the public
  -- point (none for 'full'), without notes or device data.
  SELECT count(*) INTO n FROM public.observations WHERE observer_id = fm
     AND id IN (SELECT id FROM before_pub);
  IF n <> 4 THEN RAISE EXCEPTION 'FAIL [anon-2]: % of 4 observations kept under former member', n; END IF;
  FOR obs IN SELECT o.*, b.location_public AS was_public FROM public.observations o JOIN before_pub b USING (id) LOOP
    IF obs.location IS DISTINCT FROM obs.was_public THEN
      RAISE EXCEPTION 'FAIL [anon-2]: observation % kept a location other than its public point', obs.id;
    END IF;
    IF obs.notes IS NOT NULL OR obs.device_make IS NOT NULL OR obs.device_model IS NOT NULL THEN
      RAISE EXCEPTION 'FAIL [anon-2]: observation % kept notes or device data', obs.id;
    END IF;
    IF obs.obscure_level <> 'none' AND (obs.accuracy_m IS NOT NULL OR obs.altitude_m IS NOT NULL) THEN
      RAISE EXCEPTION 'FAIL [anon-2]: obscured observation % kept accuracy or altitude', obs.id;
    END IF;
  END LOOP;
  IF (SELECT location FROM public.observations WHERE id = 'ad000000-0000-4000-8000-0000000000a3') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [anon-2]: a ''full'' observation kept a point';
  END IF;
  -- Their licence and their projects stay with the observations; a place
  -- name only where the point is public.
  IF EXISTS (SELECT 1 FROM public.observations WHERE id IN (SELECT id FROM before_pub)
              AND license IS DISTINCT FROM 'CC BY-NC 4.0') THEN
    RAISE EXCEPTION 'FAIL [anon-5]: a kept observation changed licence';
  END IF;
  IF (SELECT project_id FROM public.observations WHERE id = 'ad000000-0000-4000-8000-0000000000a2')
       IS DISTINCT FROM 'ad000000-0000-4000-8000-000000000094'
     OR (SELECT project_id FROM public.observations WHERE id = 'ad000000-0000-4000-8000-0000000000a1')
       IS DISTINCT FROM 'ad000000-0000-4000-8000-000000000093' THEN
    RAISE EXCEPTION 'FAIL [anon-6]: a kept observation left its project';
  END IF;
  IF (SELECT project_id FROM public.observations WHERE id = 'ad000000-0000-4000-8000-00000000000c') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [anon-8]: a kept observation joined a project it was not in';
  END IF;
  IF (SELECT locality FROM public.observations WHERE id = 'ad000000-0000-4000-8000-0000000000a2') IS NOT NULL
     OR (SELECT locality FROM public.observations WHERE id = 'ad000000-0000-4000-8000-0000000000a1') IS DISTINCT FROM 'Centro' THEN
    RAISE EXCEPTION 'FAIL [anon-7]: place names not as expected';
  END IF;
  -- Moving to the public point is not an edit.
  IF EXISTS (SELECT 1 FROM public.observations WHERE id IN (SELECT id FROM before_pub) AND last_material_edit_at IS NOT NULL) THEN
    RAISE EXCEPTION 'FAIL [anon-2]: anonymising marked an observation as edited';
  END IF;
  IF EXISTS (SELECT 1 FROM public.media_files WHERE observation_id = 'ad000000-0000-4000-8000-0000000000a1'
              AND (exif_data IS NOT NULL OR gps_lat IS NOT NULL OR device_make IS NOT NULL OR original_filename IS NOT NULL)) THEN
    RAISE EXCEPTION 'FAIL [anon-2]: a photo kept EXIF, GPS, device or file name';
  END IF;
  -- B's identification on an anonymised observation stays.
  IF NOT EXISTS (SELECT 1 FROM public.identifications
                  WHERE observation_id = 'ad000000-0000-4000-8000-0000000000a1'
                    AND validated_by = 'ad000000-0000-4000-8000-00000000000b') THEN
    RAISE EXCEPTION 'FAIL [anon-2]: another person''s identification on an anonymised observation went';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.observation_comments
                  WHERE id = 'ad000000-0000-4000-8000-0000000000f4' AND body = 'B on A') THEN
    RAISE EXCEPTION 'FAIL [anon-2]: another person''s comment on an anonymised observation went';
  END IF;

  -- Test anon-3: R2 work queued: the avatar, the share cards, the photo
  -- they had already deleted (its row goes too), the auth account; no photo
  -- that stays.
  IF (SELECT count(*) FROM public.account_deletion_queue WHERE batch = v_batch AND kind = 'r2_object') <> 6
     OR NOT EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch
                     AND value = 'observations/ad000000-0000-4000-8000-0000000000a2/old.jpg')
     OR EXISTS (SELECT 1 FROM public.media_files WHERE id = 'ad000000-0000-4000-8000-0000000000e9')
     OR EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND kind = 'storage_object')
     OR NOT EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND kind = 'r2_object' AND value = 'avatars/' || a || '/me.jpg')
     OR NOT EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND kind = 'auth_user' AND value = a::text)
     OR EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND value LIKE 'observations/%'
                 AND value <> 'observations/ad000000-0000-4000-8000-0000000000a2/old.jpg') THEN
    RAISE EXCEPTION 'FAIL [anon-3]: the queue for this deletion is not as expected';
  END IF;
END $$;
SELECT pg_temp.check_common('anonymous');

-- Test anon-4: an anonymised observation stays visible to someone signed out.
SET LOCAL ROLE anon;
DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'ROLE GUARD: expected anon, running as %', current_user; END IF; END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.observations WHERE id = 'ad000000-0000-4000-8000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL [anon-4]: an anonymised observation is not visible signed out';
  END IF;
END $$;
RESET ROLE;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- Mode 'delete'
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (id uuid PRIMARY KEY);
SELECT pg_temp.account_delete_fixture();
CREATE TEMP TABLE before_snap AS SELECT pg_temp.others_snapshot() AS s;
CREATE TEMP TABLE result AS
  SELECT public.delete_account('ad000000-0000-4000-8000-00000000000a', 'delete') AS r;

DO $$
DECLARE
  a  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000a';
  c  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000c';
  fm CONSTANT uuid := public.former_member_id();
  res jsonb := (SELECT r FROM result);
  v_batch uuid := (res->>'batch')::uuid;
BEGIN
  IF res->>'status' <> 'deleted' THEN RAISE EXCEPTION 'FAIL [delete-0]: %', res; END IF;

  -- Test delete-1: their observations are gone, with B's identification
  -- and comment on them; nothing went to former member.
  IF EXISTS (SELECT 1 FROM public.observations WHERE id IN ('ad000000-0000-4000-8000-0000000000a1',
               'ad000000-0000-4000-8000-0000000000a2', 'ad000000-0000-4000-8000-0000000000a3', c))
     OR EXISTS (SELECT 1 FROM public.observations WHERE observer_id IN (a, fm))
     OR EXISTS (SELECT 1 FROM public.media_files WHERE observation_id = 'ad000000-0000-4000-8000-0000000000a1')
     OR EXISTS (SELECT 1 FROM public.observation_comments WHERE id = 'ad000000-0000-4000-8000-0000000000f4') THEN
    RAISE EXCEPTION 'FAIL [delete-1]: an observation of A''s, or what was on it, is left';
  END IF;

  -- Test delete-2: their photos are queued (their observation's folder and
  -- their own folder); not one on another host, and not one in the folder
  -- of the observation whose id is C's user id (C's folder).
  IF NOT EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND kind = 'r2_object'
                  AND value = 'observations/ad000000-0000-4000-8000-0000000000a1/1.jpg')
     OR NOT EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND kind = 'r2_object'
                  AND value = 'observations/' || a || '/2.jpg')
     OR EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND value LIKE '%' || c || '/%')
     OR EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND value LIKE '%elsewhere%')
     OR (SELECT count(*) FROM public.account_deletion_queue WHERE batch = v_batch AND kind = 'r2_object') <> 8
     OR NOT EXISTS (SELECT 1 FROM public.account_deletion_queue WHERE batch = v_batch AND kind = 'storage_object'
                     AND value = 'observations/ad000000-0000-4000-8000-0000000000a1/s.jpg') THEN
    RAISE EXCEPTION 'FAIL [delete-2]: the photos queued are not as expected';
  END IF;
END $$;

SELECT pg_temp.check_common('delete');

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- Refusals and the former-member account
-- ────────────────────────────────────────────────────────────────────────────
BEGIN;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (id uuid PRIMARY KEY);
SELECT pg_temp.account_delete_fixture();

DO $$
DECLARE
  a  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000a';
  b  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000b';
  d  CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000d';
  fm CONSTANT uuid := public.former_member_id();
BEGIN
  -- Test refuse-1: the last admin is refused, and nothing changes.
  UPDATE public.user_roles SET revoked_at = now() WHERE user_id = d AND role = 'admin';
  BEGIN
    PERFORM public.delete_account(a, 'delete');
    RAISE EXCEPTION 'FAIL [refuse-1]: the last admin deleted their account';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'last_admin' THEN RAISE; END IF;
  END;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = a) THEN
    RAISE EXCEPTION 'FAIL [refuse-1]: the refusal left changes behind';
  END IF;

  -- Test refuse-2: no mode but the two, and never the former-member account.
  BEGIN
    PERFORM public.delete_account(b, 'everything');
    RAISE EXCEPTION 'FAIL [refuse-2]: an unknown mode was accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.delete_account(fm, 'delete');
    RAISE EXCEPTION 'FAIL [refuse-2]: the former-member account was deleted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  -- Test former-1: the former-member account cannot be followed or
  -- blocked, and gets no notifications or karma.
  BEGIN
    INSERT INTO public.follows (follower_id, followee_id) VALUES (b, fm);
    RAISE EXCEPTION 'FAIL [former-1]: the former-member account was followed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.blocks (blocker_id, blocked_id) VALUES (b, fm);
    RAISE EXCEPTION 'FAIL [former-1]: the former-member account was blocked';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO public.notifications (user_id, kind) VALUES (fm, 'badge');
  IF EXISTS (SELECT 1 FROM public.notifications WHERE user_id = fm) THEN
    RAISE EXCEPTION 'FAIL [former-1]: the former-member account got a notification';
  END IF;
  -- Test former-2: nobody else can take the name.
  BEGIN
    UPDATE public.users SET username = 'Former_Member_2' WHERE id = b;
    RAISE EXCEPTION 'FAIL [former-2]: a reserved username was taken';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  IF (SELECT username FROM public.users WHERE id = fm) <> 'former_member' THEN
    RAISE EXCEPTION 'FAIL [former-2]: the former-member account does not hold its name';
  END IF;
  IF (SELECT hide_from_leaderboards AND profile_public AND profile_privacy->>'obs_list' = 'private'
        FROM public.users WHERE id = fm) IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [former-1]: the former-member profile is not public with facets closed and off leaderboards';
  END IF;
END $$;

-- Test refuse-3: no API role can run it, or read the queue.
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.delete_account(uuid, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.delete_account(uuid, text)', 'EXECUTE')
     OR has_table_privilege('anon', 'public.account_deletion_queue', 'SELECT')
     OR has_table_privilege('authenticated', 'public.account_deletion_queue', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL [refuse-3]: an API role can run delete_account or read its queue';
  END IF;
END $$;

ROLLBACK;

-- ────────────────────────────────────────────────────────────────────────────
-- Every foreign key to a user that neither cascades nor nulls is one
-- delete_account handles (it would otherwise refuse the deletion, or keep
-- the person). A new one fails here until it is handled and listed.
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  handled CONSTANT text[] := ARRAY[
    'admin_action_proposals.approver_id', 'admin_anomalies.acknowledged_by', 'admin_anomalies.actor_id',
    'admin_audit.actor_id', 'admin_webhooks.created_by', 'app_feature_flags.updated_by',
    'archive.cascade_config.updated_by', 'ban_appeals.reviewer_id', 'featured_observers.picked_by_admin',
    'function_errors.acknowledged_by', 'identifications.validated_by', 'institutional_affiliations.verified_by_admin',
    'karma_config.updated_by', 'observations.hidden_by', 'places.created_by', 'user_bans.banned_by',
    'user_bans.revoked_by', 'user_expertise.verified_by', 'user_roles.granted_by', 'users.credentialed_by'];
  body text := pg_get_functiondef('public.delete_account(uuid,text)'::regprocedure);
  r record;
BEGIN
  FOR r IN
    SELECT c.conrelid::regclass::text AS t, a.attname::text AS k
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.contype = 'f' AND c.confrelid IN ('public.users'::regclass, 'auth.users'::regclass)
       AND c.confdeltype NOT IN ('c', 'n')
       AND c.connamespace::regnamespace::text NOT IN ('auth', 'storage')
  LOOP
    IF NOT (r.t || '.' || r.k) = ANY (handled) THEN
      RAISE EXCEPTION 'FAIL [fk-1]: %.% references a user without CASCADE or SET NULL and is not handled by delete_account', r.t, r.k;
    END IF;
    -- Archived tables are handled through the catalog (their names may not
    -- appear in a public function), the rest by name.
    IF r.t LIKE 'archive.%' THEN
      IF strpos(body, $q$c.connamespace::regnamespace::text = 'archive'$q$) = 0 THEN
        RAISE EXCEPTION 'FAIL [fk-2]: delete_account does not handle archived %.%', r.t, r.k;
      END IF;
    ELSIF strpos(body, r.t) = 0 OR strpos(body, r.k) = 0 THEN
      RAISE EXCEPTION 'FAIL [fk-2]: delete_account does not name %.%', r.t, r.k;
    END IF;
  END LOOP;
END $$;

-- The former-member account is not counted as a person.
DO $$
BEGIN
  IF (public.admin_platform_metrics()->>'total_users')::bigint
       <> (SELECT count(*) FROM public.users WHERE id <> public.former_member_id()) THEN
    RAISE EXCEPTION 'FAIL [count-1]: former member counted among users';
  END IF;
END $$;
