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

-- A's username: 'del_a', and on the second run 'status' (a word that is
-- also a JSON key and a common value in other people's records).
CREATE OR REPLACE FUNCTION pg_temp.a_name() RETURNS text
LANGUAGE sql AS $$ SELECT coalesce(nullif(current_setting('test.a_name', true), ''), 'del_a') $$;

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
  n  CONSTANT text := pg_temp.a_name();
  e  CONSTANT text := 'del-a@test.rastrum';
  sn CONSTANT text := 'Alice Leaving';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (a, 'del-a@test.rastrum'), (b, 'del-b@test.rastrum'), (c, 'del-c@test.rastrum'), (d, 'del-d@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES
    (a, n, sn), (b, 'del_b', 'Bea'), (c, 'del_c', 'Cy'), (d, 'del_d', 'Dee')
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
  -- B points a row of their own at A's photo (any address can be stored on
  -- one's own observation): it must not keep A's photo from being deleted.
  INSERT INTO public.media_files (observation_id, media_type, url) VALUES
    ('ad000000-0000-4000-8000-0000000000b1', 'photo',
     'https://media.rastrum.org/observations/ad000000-0000-4000-8000-00000000000a/2.jpg');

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
          jsonb_build_object('email', e, 'username', n),
          jsonb_build_object('user_id', a), 'asked by @' || n || ', ' || sn || ' (' || e || ')');
  INSERT INTO public.admin_action_proposals (proposer_id, op, target_type, target_id, payload, reason)
  VALUES (d, 'role_grant', 'user', a::text, jsonb_build_object('user_id', a), 'grant ' || sn || ' a role');
  INSERT INTO public.admin_anomalies (kind, window_start, window_end, event_count, details, ack_notes)
  VALUES ('bulk_hide', now() - interval '1 hour', now(), 3, jsonb_build_object('user_id', a), 'seen, @' || n);
  INSERT INTO public.admin_webhooks (id, url, events, secret, created_by)
  VALUES ('ad000000-0000-4000-8000-0000000000d7', 'https://hooks.test/x', ARRAY['role_grant'], gen_random_uuid()::text, d);
  INSERT INTO public.admin_webhook_deliveries (webhook_id, event, payload, error)
  VALUES ('ad000000-0000-4000-8000-0000000000d7', 'role_grant', jsonb_build_object('target_id', a), 'timeout for ' || e);
  INSERT INTO public.function_errors (function_name, code, context, error_message, ack_notes)
  VALUES ('test', 'x', jsonb_build_object('user', a), 'failed for ' || e, sn || ' again');
  INSERT INTO public.reports (reporter_id, target_type, target_id, reason, note)
  VALUES (b, 'user', a, 'spam', 'user @' || n || ' keeps posting this');
  INSERT INTO public.user_bans (id, user_id, reason, banned_by)
  VALUES ('ad000000-0000-4000-8000-0000000000d8', c, 'spam, like @' || n, d);
  INSERT INTO public.ban_appeals (ban_id, appellant_id, message, reviewer_note)
  VALUES ('ad000000-0000-4000-8000-0000000000d8', c, 'I am not the same as ' || sn || ', please lift it', 'checked against @' || n);
  INSERT INTO public.notifications (user_id, kind, payload) VALUES (b, 'reaction', jsonb_build_object('follower_id', a));
  INSERT INTO public.activity_events (actor_id, kind, payload, visibility)
  VALUES (b, 'badge_earned', jsonb_build_object('with', a), 'public');
  INSERT INTO public.surprise_events (user_id, kind, payload) VALUES (b, 'rarito', jsonb_build_object('observer_id', a));
  INSERT INTO public.wrapped_cache (user_id, year, payload)
  VALUES (b, 2026, jsonb_build_object('top_identifiers', jsonb_build_array(jsonb_build_object('username', n))));

  -- Near misses: other people's records that only look like A's. Each holds
  -- 'near-miss' and must stay byte for byte (others_snapshot): A's username
  -- as a JSON key and as a value under other keys, @ + A's username + more,
  -- a longer address ending in A's email, A's email followed by more
  -- domain, and A's display name in a record not about A.
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, before, after, reason)
  VALUES (d, 'role_grant', 'user', c::text,
          jsonb_build_object(n, 'x', 'kind', n, 'username', 'del_c', 'tag', 'near-miss'),
          jsonb_build_object('email', 'x' || e, 'note', '@' || n || 'b'),
          'near-miss: ' || sn || ', @' || n || 'b, x.' || e || ', ' || e || '.org');
  INSERT INTO public.admin_action_proposals (proposer_id, op, target_type, target_id, payload, reason)
  VALUES (d, 'role_grant', 'user', c::text, jsonb_build_object(n, 1, 'status', n, 'tag', 'near-miss'), 'near-miss ' || sn);
  INSERT INTO public.admin_anomalies (kind, window_start, window_end, event_count, details, ack_notes)
  VALUES ('bulk_hide', now() - interval '2 hours', now(), 1, jsonb_build_object(n, n, 'tag', 'near-miss'), 'near-miss @' || n || 'x');
  INSERT INTO public.admin_webhook_deliveries (webhook_id, event, payload, error)
  VALUES ('ad000000-0000-4000-8000-0000000000d7', 'role_grant', jsonb_build_object('event', n, 'tag', 'near-miss'), 'near-miss to x' || e);
  INSERT INTO public.function_errors (function_name, code, context, error_message, ack_notes)
  VALUES ('test', 'y', jsonb_build_object('kind', n, 'tag', 'near-miss'), 'near-miss ' || e || 'x', 'near-miss ' || sn);
  INSERT INTO public.reports (reporter_id, target_type, target_id, reason, note)
  VALUES (c, 'user', d, 'spam', 'near-miss ' || sn || ' @' || n || '_2');
  INSERT INTO public.user_bans (id, user_id, reason, banned_by)
  VALUES ('ad000000-0000-4000-8000-0000000000d9', d, 'near-miss ' || sn || ' x' || e, b);
  INSERT INTO public.ban_appeals (ban_id, appellant_id, message, reviewer_note)
  VALUES ('ad000000-0000-4000-8000-0000000000d9', d, 'near-miss: I am ' || sn || ', not @' || n || 'b, ok', 'near-miss ' || sn);
  INSERT INTO public.notifications (user_id, kind, payload)
  VALUES (c, 'reaction', jsonb_build_object(n, 'x', 'kind', n, 'tag', 'near-miss'));
  -- E: another member whose username differs from A's only in case
  -- (usernames are unique case-sensitively). Records about E stay.
  INSERT INTO auth.users (id, email) VALUES ('ad000000-0000-4000-8000-00000000000e', 'del-e@test.rastrum')
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username) VALUES ('ad000000-0000-4000-8000-00000000000e', upper(n))
    ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username;
  INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, after, reason)
  VALUES (d, 'role_grant', 'user', 'ad000000-0000-4000-8000-00000000000e',
          jsonb_build_object('username', upper(n), 'tag', 'near-miss'), 'near-miss: banned @' || upper(n) || ' for spam');
  INSERT INTO public.reports (reporter_id, target_type, target_id, reason, note)
  VALUES (c, 'user', 'ad000000-0000-4000-8000-00000000000e', 'spam', 'near-miss: @' || upper(n) || ' keeps posting spam');
  INSERT INTO public.notifications (user_id, kind, payload)
  VALUES (c, 'reaction', jsonb_build_object('username', upper(n), 'tag', 'near-miss'));
  INSERT INTO public.activity_events (actor_id, kind, payload, visibility)
  VALUES (c, 'badge_earned', jsonb_build_object('status', n, 'tag', 'near-miss'), 'public');
  INSERT INTO public.surprise_events (user_id, kind, payload) VALUES (c, 'rarito', jsonb_build_object(n, n, 'tag', 'near-miss'));
  INSERT INTO public.wrapped_cache (user_id, year, payload) VALUES (c, 2025, jsonb_build_object('top', n, 'tag', 'near-miss'));

  -- The archived leftover, where this database has it (production; CI after
  -- its drift step): A last changed a row.
  IF to_regclass('archive.cascade_config') IS NOT NULL THEN
    EXECUTE 'INSERT INTO archive.cascade_config (key, updated_by) VALUES (''del-test'', $1)' USING a;
  END IF;
END;
$fx$;

-- Every column of every base table in public that still names A, less what
-- is allowed (with the reason). Names A: A's id anywhere; A's email or
-- @username as whole words (account_deletion_rx; @username in exact case); A's username as the whole
-- value of a username column, or under a username key in json. A bare
-- username elsewhere, and a display name, are not unique to A and are not
-- taken for A (common-10 checks the records tied to A). A table added
-- later that keeps a person shows up here.
CREATE OR REPLACE FUNCTION pg_temp.leftovers(p_mode text) RETURNS text[]
LANGUAGE plpgsql AS $lo$
DECLARE
  a_id    CONSTANT text := 'ad000000-0000-4000-8000-00000000000a';
  a_name  CONSTANT text := pg_temp.a_name();
  a_mail  CONSTANT text := 'del-a@test.rastrum';
  rx_mail CONSTANT text := public.account_deletion_rx('email', a_mail);
  rx_at   CONSTANT text := public.account_deletion_rx('at', a_name);
  allowed text[] := ARRAY[
    -- The queue holds the keys and the auth account still to remove.
    'account_deletion_queue.value',
    -- Addresses: kept photos stay at their keys (observations/<id>/…) until
    -- the drain moves them (anonymous mode; the moves are queued, anon-9), and
    -- other people's own rows may hold any address, theirs included (B's
    -- row at A's photo below); those rows are B's.
    'media_files.url', 'media_files.thumbnail_url'
  ];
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
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE strpos(%I, $1) > 0 OR %I ~* $2 OR %I ~ $3'
                     ' OR ($5 AND %I = $4))', col.t, col.k, col.k, col.k, col.k)
        INTO hit USING a_id, rx_mail, rx_at, a_name, col.k LIKE '%username%';
    ELSE
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE strpos(%I::text, $1) > 0 OR %I::text ~* $2 OR %I::text ~ $3'
                     ' OR (jsonb_typeof(to_jsonb(%I)) IN (''object'', ''array'') AND jsonb_path_exists(to_jsonb(%I),'
                     ' ''$.** ? (@.type() == "object").keyvalue() ? (@.key like_regex "(^|_)(username|handle)$" && @.value == $u)'','
                     ' jsonb_build_object(''u'', $4::text))))', col.t, col.k, col.k, col.k, col.k, col.k)
        INTO hit USING a_id, rx_mail, rx_at, a_name;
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
    UNION ALL
    -- Other people's records that only look like A's: untouched.
    SELECT 'nm ' || x FROM (
      SELECT to_jsonb(t)::text AS x FROM public.admin_audit t
      UNION ALL SELECT to_jsonb(t)::text FROM public.admin_action_proposals t
      UNION ALL SELECT to_jsonb(t)::text FROM public.admin_anomalies t
      UNION ALL SELECT to_jsonb(t)::text FROM public.admin_webhook_deliveries t
      UNION ALL SELECT to_jsonb(t)::text FROM public.function_errors t
      UNION ALL SELECT to_jsonb(t)::text FROM public.reports t
      UNION ALL SELECT to_jsonb(t)::text FROM public.user_bans t
      UNION ALL SELECT to_jsonb(t)::text FROM public.ban_appeals t
      UNION ALL SELECT to_jsonb(t)::text FROM public.notifications t
      UNION ALL SELECT to_jsonb(t)::text FROM public.activity_events t
      UNION ALL SELECT to_jsonb(t)::text FROM public.surprise_events t
      UNION ALL SELECT to_jsonb(t)::text FROM public.wrapped_cache t
    ) nm WHERE x LIKE '%near-miss%'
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
     OR public.account_deletion_names_json(to_jsonb(aud), a::text, 'del-a@test.rastrum', pg_temp.a_name()) THEN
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
     -- C's own words stay as written; the reviewer's note is scrubbed.
     OR NOT EXISTS (SELECT 1 FROM public.ban_appeals
                     WHERE message = 'I am not the same as Alice Leaving, please lift it'
                       AND reviewer_note = 'checked against former member') THEN
    RAISE EXCEPTION 'FAIL [common-10 %]: a record about A was lost or still names A', p_mode;
  END IF;

  -- Test common-8: nothing in public still names A, outside the allowlist.
  IF cardinality(pg_temp.leftovers(p_mode)) > 0 THEN
    RAISE EXCEPTION 'FAIL [common-8 %]: still naming the deleted person: %', p_mode, pg_temp.leftovers(p_mode);
  END IF;
END;
$chk$;

-- Both modes, as 'del_a' and again as 'status': a username that is also a
-- JSON key and a common value must not reach anyone else's records.
\ir account-delete-modes.sql
SELECT set_config('test.a_name', 'status', false);
\ir account-delete-modes.sql
SELECT set_config('test.a_name', '', false);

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

-- ────────────────────────────────────────────────────────────────────────────
-- A deleted account's kept photos stay under observations/<its old id>/.
-- Someone who gives their own observation that id (ids are client-chosen)
-- and points a media row at a kept photo must not get it deleted with their
-- account, in either mode.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION pg_temp.kept_photo_case(p_mode text) RETURNS void
LANGUAGE plpgsql AS $kp$
DECLARE
  a    CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000a';
  fm   CONSTANT uuid := public.former_member_id();
  old  CONSTANT uuid := 'ad000000-0000-4000-8000-0000000000ee';   -- no user now
  kept CONSTANT uuid := 'ad000000-0000-4000-8000-0000000000e7';
  pt   CONSTANT text := 'SRID=4326;POINT(-99.1 19.4)';
  res  jsonb;
BEGIN
  INSERT INTO public.observations (id, observer_id, observed_at, location, obscure_level, sync_status)
  VALUES (kept, fm, now() - interval '9 days', pt::geography, 'none', 'synced'),
         (old, a, now() - interval '1 day', pt::geography, 'none', 'synced');
  INSERT INTO public.media_files (observation_id, media_type, url, thumbnail_url) VALUES
    (kept, 'photo', 'https://media.rastrum.org/observations/' || old || '/kept.jpg',
                    'https://media.rastrum.org/observations/' || old || '/kept-thumb.jpg');
  INSERT INTO public.media_files (observation_id, media_type, url, thumbnail_url, deleted_at) VALUES
    (old, 'photo', 'https://media.rastrum.org/observations/' || old || '/kept.jpg', NULL,
     CASE WHEN p_mode = 'anonymous' THEN now() END),
    (old, 'photo', 'https://media.rastrum.org/observations/' || old || '/mine.jpg', NULL,
     CASE WHEN p_mode = 'anonymous' THEN now() END);

  -- Test kept-1: the old id's folder is a kept folder; A's own folder is
  -- not, though B's row points into it; an unused one is not.
  IF NOT public.media_folder_kept(old)
     OR public.media_folder_kept(a)
     OR public.media_folder_kept('ad000000-0000-4000-8000-0000000000ef') THEN
    RAISE EXCEPTION 'FAIL [kept-1 %]: media_folder_kept is wrong', p_mode;
  END IF;

  res := public.delete_account(a, p_mode);
  -- Test kept-2: nothing in that folder is queued; the kept photo's rows stay.
  IF EXISTS (SELECT 1 FROM public.account_deletion_queue
              WHERE batch = (res->>'batch')::uuid AND value LIKE 'observations/' || old || '/%')
     OR (SELECT count(*) FROM public.media_files WHERE observation_id = kept) <> 1 THEN
    RAISE EXCEPTION 'FAIL [kept-2 %]: a key in a folder another account''s photos use was queued', p_mode;
  END IF;
END;
$kp$;

BEGIN;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (id uuid PRIMARY KEY);
SELECT pg_temp.account_delete_fixture();
SELECT pg_temp.kept_photo_case('delete');
ROLLBACK;
BEGIN;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (id uuid PRIMARY KEY);
SELECT pg_temp.account_delete_fixture();
SELECT pg_temp.kept_photo_case('anonymous');
ROLLBACK;

-- An admin leaving takes the last-admin lock, so two admins leaving at once
-- take turns and the second sees the first gone (the two-connection run is
-- tests/sql/account-delete-admins.sh in db-validate).
BEGIN;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (id uuid PRIMARY KEY);
SELECT pg_temp.account_delete_fixture();
DO $$
BEGIN
  PERFORM public.delete_account('ad000000-0000-4000-8000-00000000000a', 'delete');
  IF NOT EXISTS (SELECT 1 FROM pg_locks
                  WHERE locktype = 'advisory' AND pid = pg_backend_pid()
                    AND objid = (hashtext('delete_account:last_admin')::bigint & 4294967295)::oid) THEN
    RAISE EXCEPTION 'FAIL [admins-1]: an admin''s deletion does not take the last-admin lock';
  END IF;
END $$;
ROLLBACK;

-- The matching helpers on their own: @username in exact case (ana and Ana
-- are two people), email in any case.
DO $$
DECLARE
  id CONSTANT text := 'ad000000-0000-4000-8000-0000000000aa';
BEGIN
  IF public.account_deletion_names_text('banned @Ana for spam', id, 'ana@x.mx', 'ana')
     OR NOT public.account_deletion_names_text('banned @ana for spam', id, 'ana@x.mx', 'ana')
     OR NOT public.account_deletion_names_text('mail ANA@X.MX', id, 'ana@x.mx', 'ana')
     OR public.account_deletion_scrub('banned @Ana for spam', 'ana@x.mx', 'ana', NULL) <> 'banned @Ana for spam'
     OR public.account_deletion_scrub('banned @ana, ANA@X.MX', 'ana@x.mx', 'ana', NULL) <> 'banned former member, former member' THEN
    RAISE EXCEPTION 'FAIL [match-1]: @username must match in exact case, email in any case';
  END IF;
END $$;

-- B points a row of their own at A's photo, then B leaves anonymously: that
-- row is deleted, not handed to former member (which would make A's folder
-- a kept folder). A then deletes: A's photo is queued.
BEGIN;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (id uuid PRIMARY KEY);
SELECT pg_temp.account_delete_fixture();
DO $$
DECLARE
  a CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000a';
  b CONSTANT uuid := 'ad000000-0000-4000-8000-00000000000b';
  res jsonb;
BEGIN
  res := public.delete_account(b, 'anonymous');
  IF EXISTS (SELECT 1 FROM public.media_files
              WHERE url = 'https://media.rastrum.org/observations/' || a || '/2.jpg'
                AND observation_id = 'ad000000-0000-4000-8000-0000000000b1')
     OR public.media_folder_kept(a) THEN
    RAISE EXCEPTION 'FAIL [planted-1]: a row at someone else''s photo was handed to former member';
  END IF;
  -- B's own photos (none here) would pass; the observation itself does.
  IF (SELECT observer_id FROM public.observations WHERE id = 'ad000000-0000-4000-8000-0000000000b1')
       IS DISTINCT FROM public.former_member_id() THEN
    RAISE EXCEPTION 'FAIL [planted-1]: B''s observation was not kept';
  END IF;
  res := public.delete_account(a, 'delete');
  IF NOT EXISTS (SELECT 1 FROM public.account_deletion_queue
                  WHERE batch = (res->>'batch')::uuid AND kind = 'r2_object'
                    AND value = 'observations/' || a || '/2.jpg') THEN
    RAISE EXCEPTION 'FAIL [planted-2]: A''s photo was kept by a row someone else planted';
  END IF;
END $$;
ROLLBACK;

-- media_key_in_use: exact keys, from media rows and admin-set images.
BEGIN;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (id uuid PRIMARY KEY);
SELECT pg_temp.account_delete_fixture();
DO $$
DECLARE
  a CONSTANT text := 'ad000000-0000-4000-8000-00000000000a';
BEGIN
  -- Kept (former-member) photos and staff-set images count, exactly; what
  -- members write (their own media rows, their avatar) never does.
  UPDATE public.observations SET observer_id = public.former_member_id()
   WHERE id = 'ad000000-0000-4000-8000-0000000000a2';
  UPDATE public.users SET avatar_url = 'https://media.rastrum.org/observations/' || a || '/planted.jpg'
   WHERE id = 'ad000000-0000-4000-8000-00000000000b';
  INSERT INTO public.media_files (observation_id, media_type, url) VALUES
    ('ad000000-0000-4000-8000-0000000000b1', 'photo', 'https://media.rastrum.org/observations/' || a || '/planted2.jpg');
  UPDATE public.badges SET art_url = 'https://media.rastrum.org/observations/' || a || '/art.png'
   WHERE key = (SELECT key FROM public.badges ORDER BY key LIMIT 1);
  IF NOT public.media_key_in_use('observations/' || a || '/2.jpg')
     OR public.media_key_in_use('observations/' || a || '/2.jp')
     OR public.media_key_in_use('observations/' || a)
     OR public.media_key_in_use('observations/' || a || '/planted.jpg')
     OR public.media_key_in_use('observations/' || a || '/planted2.jpg')
     OR public.media_key_in_use('avatars/' || a || '/me.jpg')
     OR ((SELECT count(*) FROM public.badges) > 0 AND NOT public.media_key_in_use('observations/' || a || '/art.png')) THEN
    RAISE EXCEPTION 'FAIL [inuse-1]: media_key_in_use must count exact kept and staff-set keys only';
  END IF;
END $$;
ROLLBACK;
