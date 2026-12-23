-- tests/sql/member-names.sql
--
-- Names follow each member's real_name setting for every reader:
-- member_name(), member_names(), find_members() and the views and RPCs built
-- on them (moderator_trust_scores, pool_beneficiaries). Readers: a visitor,
-- a signed-in member, a follower, the member themself, an admin and a
-- moderator in the console. Run in db-validate after schema apply, in one
-- rolled-back transaction.

\set ON_ERROR_STOP on
\timing off

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a7000000-0000-0000-0000-0000000000a1', 'mn-default@example.test'),
  ('a7000000-0000-0000-0000-0000000000a2', 'mn-public@example.test'),
  ('a7000000-0000-0000-0000-0000000000a3', 'mn-private@example.test'),
  ('a7000000-0000-0000-0000-0000000000b1', 'mn-reader@example.test'),
  ('a7000000-0000-0000-0000-0000000000b2', 'mn-follower@example.test'),
  ('a7000000-0000-0000-0000-0000000000c1', 'mn-admin@example.test'),
  ('a7000000-0000-0000-0000-0000000000c2', 'mn-moderator@example.test')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, username, display_name) VALUES
  ('a7000000-0000-0000-0000-0000000000a1', 'mn_default',   'Default Name'),
  ('a7000000-0000-0000-0000-0000000000a2', 'mn_public',    'Public Name'),
  ('a7000000-0000-0000-0000-0000000000a3', 'mn_private',   'Private Name'),
  ('a7000000-0000-0000-0000-0000000000b1', 'mn_reader',    'Reader Name'),
  ('a7000000-0000-0000-0000-0000000000b2', 'mn_follower',  'Follower Name'),
  ('a7000000-0000-0000-0000-0000000000c1', 'mn_admin',     'Admin Name'),
  ('a7000000-0000-0000-0000-0000000000c2', 'mn_moderator', 'Moderator Name')
ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, display_name = EXCLUDED.display_name;
UPDATE public.users SET profile_privacy = profile_privacy || '{"real_name":"public"}'  WHERE id = 'a7000000-0000-0000-0000-0000000000a2';
UPDATE public.users SET profile_privacy = profile_privacy || '{"real_name":"private"}' WHERE id = 'a7000000-0000-0000-0000-0000000000a3';
INSERT INTO public.follows (follower_id, followee_id) VALUES
  ('a7000000-0000-0000-0000-0000000000b2', 'a7000000-0000-0000-0000-0000000000a3')
ON CONFLICT DO NOTHING;
INSERT INTO public.user_roles (user_id, role) VALUES
  ('a7000000-0000-0000-0000-0000000000c1', 'admin'),
  ('a7000000-0000-0000-0000-0000000000c2', 'moderator')
ON CONFLICT (user_id, role) DO UPDATE SET revoked_at = NULL, expires_at = NULL;

-- The names of the three members, as the current reader gets them from
-- member_names() and member_name(); '-' where none is returned.
CREATE FUNCTION pg_temp.seen() RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(coalesce(n.display_name, '-'), ',' ORDER BY x.ord)
    FROM unnest(ARRAY['a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a2',
                      'a7000000-0000-0000-0000-0000000000a3']::uuid[]) WITH ORDINALITY AS x(id, ord)
    LEFT JOIN public.member_names(ARRAY['a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a2',
                                        'a7000000-0000-0000-0000-0000000000a3']::uuid[]) n ON n.id = x.id;
$$;
CREATE FUNCTION pg_temp.seen_one() RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(coalesce(public.member_name(x.id), '-'), ',' ORDER BY x.ord)
    FROM unnest(ARRAY['a7000000-0000-0000-0000-0000000000a1', 'a7000000-0000-0000-0000-0000000000a2',
                      'a7000000-0000-0000-0000-0000000000a3']::uuid[]) WITH ORDINALITY AS x(id, ord);
$$;
GRANT EXECUTE ON FUNCTION pg_temp.seen(), pg_temp.seen_one() TO anon, authenticated;

CREATE FUNCTION pg_temp.check_reader(p_sub text, p_role text, p_want text, p_who text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE got text; got_one text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_sub, true);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  got := pg_temp.seen();
  got_one := pg_temp.seen_one();
  RESET ROLE;
  IF got IS DISTINCT FROM p_want THEN
    RAISE EXCEPTION 'FAIL [member-names]: % gets % from member_names(), want %', p_who, got, p_want;
  END IF;
  IF got_one IS DISTINCT FROM p_want THEN
    RAISE EXCEPTION 'FAIL [member-names]: % gets % from member_name(), want %', p_who, got_one, p_want;
  END IF;
END $$;

-- Who sees which name: default (signed_in), public, private.
SELECT pg_temp.check_reader('', 'anon', '-,Public Name,-', 'a visitor');
SELECT pg_temp.check_reader('a7000000-0000-0000-0000-0000000000b1', 'authenticated', 'Default Name,Public Name,-', 'a signed-in member');
SELECT pg_temp.check_reader('a7000000-0000-0000-0000-0000000000b2', 'authenticated', 'Default Name,Public Name,-', 'a follower of the private member');
SELECT pg_temp.check_reader('a7000000-0000-0000-0000-0000000000a3', 'authenticated', 'Default Name,Public Name,Private Name', 'the private member themself');
SELECT pg_temp.check_reader('a7000000-0000-0000-0000-0000000000c1', 'authenticated', 'Default Name,Public Name,Private Name', 'an admin');
SELECT pg_temp.check_reader('a7000000-0000-0000-0000-0000000000c2', 'authenticated', 'Default Name,Public Name,Private Name', 'a moderator');

-- A revoked role sees what any member sees.
UPDATE public.user_roles SET revoked_at = now() - interval '1 minute' WHERE user_id = 'a7000000-0000-0000-0000-0000000000c2';
SELECT pg_temp.check_reader('a7000000-0000-0000-0000-0000000000c2', 'authenticated', 'Default Name,Public Name,-', 'a former moderator');
UPDATE public.user_roles SET revoked_at = NULL WHERE user_id = 'a7000000-0000-0000-0000-0000000000c2';

-- find_members(): staff search by username or name; nobody else gets rows.
CREATE FUNCTION pg_temp.found(p_sub text, p_role text, p_q text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_sub, true);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  SELECT count(*) INTO n FROM public.find_members(p_q, 100) f
   WHERE f.id::text LIKE 'a7000000-%';
  RESET ROLE;
  RETURN n;
END $$;
-- Thirty more members, to see the cap.
INSERT INTO auth.users (id, email)
SELECT ('a7000000-0000-0000-0000-0000000001' || lpad(g::text, 2, '0'))::uuid, 'mn-bulk-' || g || '@example.test'
  FROM generate_series(1, 30) g ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, username)
SELECT ('a7000000-0000-0000-0000-0000000001' || lpad(g::text, 2, '0'))::uuid, 'mnbulk_' || g
  FROM generate_series(1, 30) g ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username;
DO $$
BEGIN
  IF pg_temp.found('a7000000-0000-0000-0000-0000000000c1', 'authenticated', 'Private Na') <> 1 THEN
    RAISE EXCEPTION 'FAIL [member-names]: an admin cannot find a member by a private name';
  END IF;
  IF pg_temp.found('a7000000-0000-0000-0000-0000000000c1', 'authenticated', 'mnbulk') <> 25 THEN
    RAISE EXCEPTION 'FAIL [member-names]: find_members() is not capped at 25 ids';
  END IF;
  IF pg_temp.found('a7000000-0000-0000-0000-0000000000c2', 'authenticated', 'mn_') <> 7 THEN
    RAISE EXCEPTION 'FAIL [member-names]: a moderator cannot find members by username';
  END IF;
  IF pg_temp.found('a7000000-0000-0000-0000-0000000000c1', 'authenticated', 'mn') <> 0
     OR pg_temp.found('a7000000-0000-0000-0000-0000000000c1', 'authenticated', '  mn  ') <> 0
     OR pg_temp.found('a7000000-0000-0000-0000-0000000000c1', 'authenticated', '') <> 0 THEN
    RAISE EXCEPTION 'FAIL [member-names]: find_members() answered a query shorter than 3 characters';
  END IF;
  IF pg_temp.found('a7000000-0000-0000-0000-0000000000c1', 'authenticated', 'mnb') = 0 THEN
    RAISE EXCEPTION 'FAIL [member-names]: find_members() refused a 3-character query';
  END IF;
  IF pg_temp.found('a7000000-0000-0000-0000-0000000000c1', 'authenticated', 'mn\_%') <> 0
     OR pg_temp.found('a7000000-0000-0000-0000-0000000000c1', 'authenticated', '%') <> 0 THEN
    RAISE EXCEPTION 'FAIL [member-names]: find_members() treats %% and _ as wildcards';
  END IF;
  IF pg_temp.found('a7000000-0000-0000-0000-0000000000b1', 'authenticated', 'Private') <> 0
     OR pg_temp.found('a7000000-0000-0000-0000-0000000000b1', 'authenticated', 'mn_') <> 0 THEN
    RAISE EXCEPTION 'FAIL [member-names]: a member who is not staff got rows from find_members()';
  END IF;
  IF has_function_privilege('anon', 'public.find_members(text, int)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [member-names]: a visitor can call find_members()';
  END IF;
END $$;

-- moderator_trust_scores: a moderator with a private name; staff see it, and
-- it is staff that read this view.
UPDATE public.users SET profile_privacy = profile_privacy || '{"real_name":"private"}' WHERE id = 'a7000000-0000-0000-0000-0000000000c2';
DO $$
DECLARE v text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', 'a7000000-0000-0000-0000-0000000000c1', true);
  SET LOCAL ROLE authenticated;
  SELECT display_name INTO v FROM public.moderator_trust_scores WHERE user_id = 'a7000000-0000-0000-0000-0000000000c2';
  RESET ROLE;
  IF v IS DISTINCT FROM 'Moderator Name' THEN
    RAISE EXCEPTION 'FAIL [member-names]: an admin sees % for a moderator in moderator_trust_scores', v;
  END IF;
  PERFORM set_config('request.jwt.claim.sub', 'a7000000-0000-0000-0000-0000000000b1', true);
  SET LOCAL ROLE authenticated;
  SELECT display_name INTO v FROM public.moderator_trust_scores WHERE user_id = 'a7000000-0000-0000-0000-0000000000c2';
  RESET ROLE;
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [member-names]: a member sees the private name % in moderator_trust_scores', v;
  END IF;
END $$;

-- pool_beneficiaries: the pool's sponsor sees beneficiaries' names as any
-- member would.
-- The pool's credential is not part of the test: foreign keys off for the fixture.
SET LOCAL session_replication_role = replica;
INSERT INTO public.sponsor_pools (id, sponsor_id, credential_id, total_cap) VALUES
  ('a7000000-0000-0000-0000-0000000000e1', 'a7000000-0000-0000-0000-0000000000b1', 'a7000000-0000-0000-0000-0000000000e2', 10);
INSERT INTO public.pool_user_usage (pool_id, user_id, day, count) VALUES
  ('a7000000-0000-0000-0000-0000000000e1', 'a7000000-0000-0000-0000-0000000000a1', current_date, 1),
  ('a7000000-0000-0000-0000-0000000000e1', 'a7000000-0000-0000-0000-0000000000a3', current_date, 2);
SET LOCAL session_replication_role = origin;
DO $$
DECLARE v text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', 'a7000000-0000-0000-0000-0000000000b1', true);
  SET LOCAL ROLE authenticated;
  SELECT string_agg(username || '=' || coalesce(display_name, '-'), ',' ORDER BY username) INTO v
    FROM public.pool_beneficiaries('a7000000-0000-0000-0000-0000000000e1');
  RESET ROLE;
  IF v IS DISTINCT FROM 'mn_default=Default Name,mn_private=-' THEN
    RAISE EXCEPTION 'FAIL [member-names]: the sponsor sees % in pool_beneficiaries', v;
  END IF;
END $$;

-- A member with no profile row yet: no name, no error.
DO $$
DECLARE v text; n int;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', 'a7000000-0000-0000-0000-0000000000ff', true);
  SET LOCAL ROLE authenticated;
  v := public.member_name('a7000000-0000-0000-0000-0000000000ff');
  SELECT count(*) INTO n FROM public.member_names(ARRAY['a7000000-0000-0000-0000-0000000000ff']::uuid[]);
  RESET ROLE;
  IF v IS NOT NULL OR n <> 0 THEN
    RAISE EXCEPTION 'FAIL [member-names]: a member without a profile row got % / % rows', v, n;
  END IF;
END $$;

-- Rehearsal of the later step: with display_name off the signed-in grants on
-- users and the 30-day leaderboard, every path that names someone still works
-- (own name included), and the column itself is refused.
REVOKE SELECT (display_name) ON public.users FROM authenticated;
REVOKE SELECT ON public.karma_leaderboard_30d FROM authenticated;
GRANT SELECT (user_id, username, avatar_url, country_code, species_count, karma_30d, wins_30d, events_30d)
  ON public.karma_leaderboard_30d TO authenticated;
DO $$
DECLARE v text; card jsonb;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', 'a7000000-0000-0000-0000-0000000000a3', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM display_name FROM public.users WHERE id = 'a7000000-0000-0000-0000-0000000000a3';
    RAISE EXCEPTION 'FAIL [member-names]: rehearsal: display_name still readable from users';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- The header and the home greeting: own row without the name, then the name.
  PERFORM username, avatar_url, karma_total FROM public.users WHERE id = 'a7000000-0000-0000-0000-0000000000a3';
  v := public.member_name('a7000000-0000-0000-0000-0000000000a3');
  IF v IS DISTINCT FROM 'Private Name' THEN
    RAISE EXCEPTION 'FAIL [member-names]: rehearsal: own name is %', v;
  END IF;
  card := public.chat_self_profile_card('a7000000-0000-0000-0000-0000000000a3');
  IF card->'fields'->>'display_name' IS DISTINCT FROM 'Private Name' THEN
    RAISE EXCEPTION 'FAIL [member-names]: rehearsal: chat self card names %', card->'fields'->>'display_name';
  END IF;
  PERFORM display_name FROM public.community_observers LIMIT 1;
  PERFORM user_id, username, avatar_url, karma_30d FROM public.karma_leaderboard_30d LIMIT 1;
  PERFORM count(*) FROM public.member_names(ARRAY['a7000000-0000-0000-0000-0000000000a1']::uuid[]);
  RESET ROLE;
END $$;

ROLLBACK;

\echo 'member-names.sql: all assertions passed'
