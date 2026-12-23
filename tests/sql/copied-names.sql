-- tests/sql/copied-names.sql
--
-- remove_copied_names() takes the copied names and emails out of old rows
-- and nothing else: notifications lose actor_display_name and actor_handle
-- (other keys, read_at and created_at stay); old user_pii_read audit rows
-- lose the email values and keep who looked, at whom, when, why and which
-- fields were seen. Rows without a copy are not touched, and a second run
-- changes nothing. After it, the recipient still gets the actor's current
-- name through the usual path (users + member_names()), and nothing for a
-- deleted actor. Run in db-validate after schema apply, in one rolled-back
-- transaction.

\set ON_ERROR_STOP on
\timing off

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('c0900000-0000-4000-8000-0000000000a1', 'cn-recipient@example.test'),
  ('c0900000-0000-4000-8000-0000000000a2', 'cn-public@example.test'),
  ('c0900000-0000-4000-8000-0000000000a3', 'cn-private@example.test'),
  ('c0900000-0000-4000-8000-0000000000c1', 'cn-moderator@example.test')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, username, display_name) VALUES
  ('c0900000-0000-4000-8000-0000000000a1', 'cn_recipient', 'Recipient Name'),
  ('c0900000-0000-4000-8000-0000000000a2', 'cn_public',    'Current Public Name'),
  ('c0900000-0000-4000-8000-0000000000a3', 'cn_private',   'Current Private Name'),
  ('c0900000-0000-4000-8000-0000000000c1', 'cn_moderator', 'Moderator Name')
ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, display_name = EXCLUDED.display_name;
UPDATE public.users SET profile_privacy = profile_privacy || '{"real_name":"public"}'  WHERE id = 'c0900000-0000-4000-8000-0000000000a2';
UPDATE public.users SET profile_privacy = profile_privacy || '{"real_name":"private"}' WHERE id = 'c0900000-0000-4000-8000-0000000000a3';

-- Old rows, as an earlier version left them. The deleted actor (…d1) has no
-- users row any more.
INSERT INTO public.notifications (id, user_id, kind, payload, read_at, created_at) VALUES
  ('c0900000-0000-4000-8000-000000000101', 'c0900000-0000-4000-8000-0000000000a1', 'follow',
   '{"actor_id":"c0900000-0000-4000-8000-0000000000a2","tier":"follower","status":"accepted","actor_display_name":"Old Public Name","actor_handle":"old_public"}',
   '2026-03-01 10:00+00', '2026-02-01 10:00+00'),
  ('c0900000-0000-4000-8000-000000000102', 'c0900000-0000-4000-8000-0000000000a1', 'reaction',
   '{"actor_id":"c0900000-0000-4000-8000-0000000000a3","target_type":"observation","target_id":"x","kind":"like","actor_display_name":"Old Private Name"}',
   NULL, '2026-02-02 10:00+00'),
  ('c0900000-0000-4000-8000-000000000103', 'c0900000-0000-4000-8000-0000000000a1', 'follow',
   '{"actor_id":"c0900000-0000-4000-8000-0000000000d1","tier":"follower","status":"accepted","actor_handle":"old_deleted"}',
   NULL, '2026-02-03 10:00+00'),
  -- No copy: must not be touched.
  ('c0900000-0000-4000-8000-000000000104', 'c0900000-0000-4000-8000-0000000000a1', 'comment',
   '{"comment_id":"c","observation_id":"o","commenter_id":"c0900000-0000-4000-8000-0000000000a2"}',
   NULL, '2026-02-04 10:00+00');

INSERT INTO public.admin_audit (id, actor_id, op, target_type, target_id, before, after, reason, created_at) VALUES
  -- Old shape: the values read.
  (-901, 'c0900000-0000-4000-8000-0000000000c1', 'user_pii_read', 'user', 'c0900000-0000-4000-8000-0000000000a2', NULL,
   '{"id":"c0900000-0000-4000-8000-0000000000a2","email":"cn-public@example.test","email_confirmed_at":"2026-01-01T00:00:00Z","created_at":"2026-01-01T00:00:00Z","last_sign_in_at":"2026-02-01T00:00:00Z","identities":[{"provider":"github","email":"cn-public@example.test","created_at":"2026-01-01T00:00:00Z","last_sign_in_at":"2026-02-01T00:00:00Z"},{"provider":"email","email":"cn-public@example.test","created_at":"2026-01-01T00:00:00Z","last_sign_in_at":null}]}',
   'support ticket 12', '2026-02-05 10:00+00'),
  -- Old shape, no identities.
  (-902, 'c0900000-0000-4000-8000-0000000000c1', 'user_pii_read', 'user', 'c0900000-0000-4000-8000-0000000000a3', NULL,
   '{"id":"c0900000-0000-4000-8000-0000000000a3","email":"cn-private@example.test","email_confirmed_at":null,"created_at":"2026-01-01T00:00:00Z","last_sign_in_at":null,"identities":[]}',
   'abuse report', '2026-02-06 10:00+00'),
  -- Today's shape: must not be touched.
  (-903, 'c0900000-0000-4000-8000-0000000000c1', 'user_pii_read', 'user', 'c0900000-0000-4000-8000-0000000000a2', NULL,
   '{"fields_read":["email","email_confirmed_at","created_at","last_sign_in_at","identities.provider","identities.email","identities.created_at","identities.last_sign_in_at"],"identities":2}',
   'support ticket 13', '2026-02-07 10:00+00'),
  -- Another op holding an email: out of scope, must not be touched.
  (-904, 'c0900000-0000-4000-8000-0000000000c1', 'user_ban', 'user', 'c0900000-0000-4000-8000-0000000000a3', NULL,
   '{"email":"cn-private@example.test"}', 'spam', '2026-02-08 10:00+00');

CREATE TEMP TABLE cn_before ON COMMIT DROP AS
  SELECT 'n' AS t, id::text AS id, to_jsonb(n) AS r FROM public.notifications n WHERE id::text LIKE 'c0900000-%'
  UNION ALL
  SELECT 'a', id::text, to_jsonb(a) FROM public.admin_audit a WHERE id BETWEEN -904 AND -901;

DO $$
DECLARE
  res jsonb := public.remove_copied_names();
  again jsonb := public.remove_copied_names();
  p jsonb;
  a jsonb;
BEGIN
  -- copied-names-1: counts only, and exactly the rows with a copy.
  IF (res ->> 'notifications')::int <> 3 OR (res ->> 'admin_audit')::int <> 2 THEN
    RAISE EXCEPTION 'copied-names-1: expected 3 notifications and 2 audit rows, got %', res;
  END IF;
  -- copied-names-2: a second run changes nothing.
  IF (again ->> 'notifications')::int <> 0 OR (again ->> 'admin_audit')::int <> 0 THEN
    RAISE EXCEPTION 'copied-names-2: a second run changed rows: %', again;
  END IF;

  -- copied-names-3: notifications lose the two keys and nothing else.
  SELECT payload INTO p FROM public.notifications WHERE id = 'c0900000-0000-4000-8000-000000000101';
  IF p <> '{"actor_id":"c0900000-0000-4000-8000-0000000000a2","tier":"follower","status":"accepted"}'::jsonb THEN
    RAISE EXCEPTION 'copied-names-3: follow payload is %', p;
  END IF;
  SELECT payload INTO p FROM public.notifications WHERE id = 'c0900000-0000-4000-8000-000000000102';
  IF p <> '{"actor_id":"c0900000-0000-4000-8000-0000000000a3","target_type":"observation","target_id":"x","kind":"like"}'::jsonb THEN
    RAISE EXCEPTION 'copied-names-3: reaction payload is %', p;
  END IF;
  IF EXISTS (SELECT 1 FROM public.notifications WHERE id::text LIKE 'c0900000-%'
                AND payload ?| ARRAY['actor_display_name', 'actor_handle']) THEN
    RAISE EXCEPTION 'copied-names-3: a copied key is left';
  END IF;

  -- copied-names-4: every other column of every notification is unchanged,
  -- and the row without a copy is unchanged entirely.
  IF EXISTS (SELECT 1 FROM cn_before b JOIN public.notifications n ON b.t = 'n' AND n.id::text = b.id
              WHERE (to_jsonb(n) - 'payload') IS DISTINCT FROM (b.r - 'payload')) THEN
    RAISE EXCEPTION 'copied-names-4: a column other than payload changed (read_at, created_at, kind, user_id)';
  END IF;
  IF (SELECT to_jsonb(n) FROM public.notifications n WHERE id = 'c0900000-0000-4000-8000-000000000104')
     IS DISTINCT FROM (SELECT r FROM cn_before WHERE t = 'n' AND id = 'c0900000-0000-4000-8000-000000000104') THEN
    RAISE EXCEPTION 'copied-names-4: a notification without a copy changed';
  END IF;

  -- copied-names-5: the old audit rows keep the fields seen, the timestamps
  -- and providers, and lose every email.
  SELECT after INTO a FROM public.admin_audit WHERE id = -901;
  IF a::text LIKE '%@example.test%' THEN
    RAISE EXCEPTION 'copied-names-5: an email is left in the audit row';
  END IF;
  IF a -> 'fields_read' <> '["email","email_confirmed_at","created_at","last_sign_in_at","identities.provider","identities.email","identities.created_at","identities.last_sign_in_at"]'::jsonb
     OR a ->> 'last_sign_in_at' <> '2026-02-01T00:00:00Z'
     OR a ->> 'id' <> 'c0900000-0000-4000-8000-0000000000a2'
     OR jsonb_array_length(a -> 'identities') <> 2
     OR a #>> '{identities,0,provider}' <> 'github'
     OR a #> '{identities,1}' <> '{"provider":"email","created_at":"2026-01-01T00:00:00Z","last_sign_in_at":null}'::jsonb THEN
    RAISE EXCEPTION 'copied-names-5: old row 1 became %', a;
  END IF;
  SELECT after INTO a FROM public.admin_audit WHERE id = -902;
  IF a <> '{"id":"c0900000-0000-4000-8000-0000000000a3","email_confirmed_at":null,"created_at":"2026-01-01T00:00:00Z","last_sign_in_at":null,"identities":[],"fields_read":["email","email_confirmed_at","created_at","last_sign_in_at"]}'::jsonb THEN
    RAISE EXCEPTION 'copied-names-5: old row 2 became %', a;
  END IF;

  -- copied-names-6: who, at whom, when and why stay; today's rows and other
  -- ops are not touched.
  IF EXISTS (SELECT 1 FROM cn_before b JOIN public.admin_audit x ON b.t = 'a' AND x.id::text = b.id
              WHERE (to_jsonb(x) - 'after' - 'before') IS DISTINCT FROM (b.r - 'after' - 'before')) THEN
    RAISE EXCEPTION 'copied-names-6: actor, op, target, reason or time changed';
  END IF;
  IF EXISTS (SELECT 1 FROM cn_before b JOIN public.admin_audit x ON b.t = 'a' AND x.id::text = b.id
              WHERE x.id IN (-903, -904) AND to_jsonb(x) IS DISTINCT FROM b.r) THEN
    RAISE EXCEPTION 'copied-names-6: a row with nothing to remove changed';
  END IF;
END $$;

-- copied-names-7: the recipient gets the actors' current names through the
-- inbox's path: the users row (username) and member_names(). A public name
-- shows, a private one does not (the username does), a deleted actor gives
-- nothing.
DO $$ BEGIN
  PERFORM set_config('request.jwt.claim.sub', 'c0900000-0000-4000-8000-0000000000a1', true);
  PERFORM set_config('request.jwt.claims', '{"sub":"c0900000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
END $$;
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  ids uuid[] := ARRAY['c0900000-0000-4000-8000-0000000000a2', 'c0900000-0000-4000-8000-0000000000a3',
                      'c0900000-0000-4000-8000-0000000000d1']::uuid[];
  seen text;
BEGIN
  SELECT string_agg(u.username || '=' || coalesce(m.display_name, '-'), ',' ORDER BY u.username) INTO seen
    FROM public.users u
    LEFT JOIN public.member_names(ids) m ON m.id = u.id
   WHERE u.id = ANY (ids);
  IF seen IS DISTINCT FROM 'cn_private=-,cn_public=Current Public Name' THEN
    RAISE EXCEPTION 'copied-names-7: the inbox path gives %', seen;
  END IF;
  -- The recipient still reads their own rows, without the copies.
  IF (SELECT count(*) FROM public.notifications WHERE id::text LIKE 'c0900000-%') <> 4 THEN
    RAISE EXCEPTION 'copied-names-7: the recipient no longer reads their notifications';
  END IF;
END $$;
RESET ROLE;

ROLLBACK;
\echo 'copied-names: ok'
