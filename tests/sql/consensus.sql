-- tests/sql/consensus.sql
--
-- Runs public.recompute_consensus() on fixtures. Its expert-weight check
-- compared uuid with uuid[] (`= ANY (SELECT array_prepend(...))`), so every
-- call failed and research grade was never computed; nothing exercised it.
--
-- Rules asserted: votes are identifications with validated_by; a validator
-- with VERIFIED expertise anywhere in the taxon's lineage weighs 3.0, anyone
-- else (including auto-accrued, unverified expertise) 1.0; a unique top score >= 2.0 with >= 2
-- validators promotes the primary row; the research-grade floor (confidence
-- >= 0.4, enforce_rg_quality_trigger) still blocks promotion; karma is paid
-- once, on an actual promotion, and never on a repeated call. The
-- validator account-age bar (research_grade_validator_bar) is covered by
-- cases 8-13; the fixtures of cases 1-7 are established accounts.
--
-- Run by db-validate.yml after the schema apply:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/sql/consensus.sql
-- Everything runs in one transaction that is rolled back.

BEGIN;

DO $$
DECLARE
  g  CONSTANT uuid := 'c0c00000-0000-0000-0000-000000000001';  -- genus
  s  CONSTANT uuid := 'c0c00000-0000-0000-0000-000000000002';  -- species in g
  z  CONSTANT uuid := 'c0c00000-0000-0000-0000-000000000003';  -- other species in g
  obs CONSTANT uuid := 'c0c00000-0000-0000-0000-0000000000f0';
  ex CONSTANT uuid := 'c0c00000-0000-0000-0000-0000000000e1';  -- expert on g
  n  integer;
BEGIN
  -- Validators v01..v16 (…0000000000f01 style ids). Each case uses its own:
  -- a win grants the winners lineage expertise (award_karma), which would
  -- otherwise change the weights of a later case.
  INSERT INTO auth.users (id, email) VALUES (obs, 'cons-obs@test.rastrum'), (ex, 'cons-ex@test.rastrum'),
    ('c0c00000-0000-0000-0000-0000000000e2', 'cons-ux@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, username, display_name) VALUES (obs, 'cons_obs', 'Obs'), (ex, 'cons_ex', 'Expert'),
    ('c0c00000-0000-0000-0000-0000000000e2', 'cons_ux', 'Unverified')
  ON CONFLICT (id) DO NOTHING;
  FOR n IN 1..16 LOOP
    INSERT INTO auth.users (id, email)
      VALUES (format('c0c00000-0000-0000-0000-000000000f%s', lpad(n::text, 2, '0'))::uuid,
              format('cons-v%s@test.rastrum', n))
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.users (id, username, display_name)
      VALUES (format('c0c00000-0000-0000-0000-000000000f%s', lpad(n::text, 2, '0'))::uuid,
              format('cons_v%s', n), format('V%s', n))
    ON CONFLICT (id) DO NOTHING;
  END LOOP;
  INSERT INTO public.taxa (id, scientific_name, kingdom, parent_id) VALUES
    (g, 'Consensia',          'Plantae', NULL),
    (s, 'Consensia vera',     'Plantae', g),
    (z, 'Consensia altera',   'Plantae', g);
  -- Verified expertise on the genus (an ancestor of s): votes on s weigh 3.0.
  INSERT INTO public.user_expertise (user_id, taxon_id, verified_at) VALUES (ex, g, now());
  -- Unverified expertise on the same ancestor, as award_karma accrues it.
  INSERT INTO public.user_expertise (user_id, taxon_id) VALUES ('c0c00000-0000-0000-0000-0000000000e2', g);
  -- Established accounts, past the research-grade account-age bar.
  UPDATE public.users SET created_at = now() - interval '30 days' WHERE id::text LIKE 'c0c00000-%';
END $$;

-- Helper fixture per case: observation with a machine primary row.
CREATE TEMP TABLE _cons_case (k text PRIMARY KEY, obs_id uuid) ON COMMIT DROP;

DO $$
DECLARE
  observer CONSTANT uuid := 'c0c00000-0000-0000-0000-0000000000f0';
  s CONSTANT uuid := 'c0c00000-0000-0000-0000-000000000002';
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('two_validators', 'c0c00000-0000-0000-0000-0000000000a1'::uuid, 0.80),
      ('tie',            'c0c00000-0000-0000-0000-0000000000a2'::uuid, 0.80),
      ('expert_weight',  'c0c00000-0000-0000-0000-0000000000a3'::uuid, 0.80),
      ('floor',          'c0c00000-0000-0000-0000-0000000000a4'::uuid, 0.30),
      ('winner_not_primary', 'c0c00000-0000-0000-0000-0000000000a5'::uuid, 0.80),
      ('unverified_expert',  'c0c00000-0000-0000-0000-0000000000a6'::uuid, 0.80)
    ) AS t(k, id, conf)
  LOOP
    INSERT INTO public.observations (id, observer_id, sync_status) VALUES (r.id, observer, 'synced');
    INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary)
      VALUES (r.id, s, r.conf, 'claude_haiku', true);
    INSERT INTO pg_temp._cons_case VALUES (r.k, r.id);
  END LOOP;
END $$;

-- Community votes (non-primary rows with validated_by), as SuggestIdModal writes them.
DO $$
DECLARE
  s  CONSTANT uuid := 'c0c00000-0000-0000-0000-000000000002';
  z  CONSTANT uuid := 'c0c00000-0000-0000-0000-000000000003';
  ex CONSTANT uuid := 'c0c00000-0000-0000-0000-0000000000e1';
  v  uuid[] := ARRAY(SELECT format('c0c00000-0000-0000-0000-000000000f%s', lpad(n::text, 2, '0'))::uuid
                       FROM generate_series(1, 16) n);
  a1 uuid; a2 uuid; a3 uuid; a4 uuid; a5 uuid; a6 uuid;
  ux CONSTANT uuid := 'c0c00000-0000-0000-0000-0000000000e2';
BEGIN
  SELECT obs_id INTO a1 FROM pg_temp._cons_case WHERE k = 'two_validators';
  SELECT obs_id INTO a2 FROM pg_temp._cons_case WHERE k = 'tie';
  SELECT obs_id INTO a3 FROM pg_temp._cons_case WHERE k = 'expert_weight';
  SELECT obs_id INTO a4 FROM pg_temp._cons_case WHERE k = 'floor';
  SELECT obs_id INTO a5 FROM pg_temp._cons_case WHERE k = 'winner_not_primary';
  SELECT obs_id INTO a6 FROM pg_temp._cons_case WHERE k = 'unverified_expert';
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary, validated_by) VALUES
    -- two_validators: s 1+1 = 2.0, 2 validators -> RG
    (a1, s, 0.9, 'human', false, v[1]), (a1, s, 0.9, 'human', false, v[2]),
    -- tie: s 2.0 vs z 2.0 -> no RG
    (a2, s, 0.9, 'human', false, v[3]), (a2, s, 0.9, 'human', false, v[4]),
    (a2, z, 0.9, 'human', false, v[5]), (a2, z, 0.9, 'human', false, v[6]),
    -- expert_weight: s = 3.0 (expert on ancestor) + 1.0 vs z 1.0 + 1.0.
    -- Without the 3.0 weight this would be a 2-2 tie and not promote.
    (a3, s, 0.9, 'human', false, ex),   (a3, s, 0.9, 'human', false, v[7]),
    (a3, z, 0.9, 'human', false, v[8]), (a3, z, 0.9, 'human', false, v[9]),
    -- floor: s 2.0 with 2 validators, but the primary row is 0.30
    (a4, s, 0.9, 'human', false, v[10]), (a4, s, 0.9, 'human', false, v[11]),
    -- winner_not_primary: z wins 2.0 but the primary row is s, so nothing
    -- is promoted and no karma may be paid, however often it is called
    (a5, z, 0.9, 'human', false, v[12]), (a5, z, 0.9, 'human', false, v[13]),
    -- unverified_expert: same shape as expert_weight, but the expertise is
    -- unverified, so it weighs 1.0: s 2.0 vs z 2.0 -> tie -> no RG
    (a6, s, 0.9, 'human', false, ux),    (a6, s, 0.9, 'human', false, v[14]),
    (a6, z, 0.9, 'human', false, v[15]), (a6, z, 0.9, 'human', false, v[16]);
END $$;

-- Case 1: two agreeing validators promote the primary row. Called as
-- authenticated, the way SuggestIdModal calls it.
SET LOCAL ROLE authenticated;
DO $$ BEGIN IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'ROLE GUARD: expected authenticated, running as % (SET LOCAL ROLE outside a transaction is a no-op)', current_user; END IF; END $$;
SET LOCAL "request.jwt.claim.sub" = 'c0c00000-0000-0000-0000-000000000f01';
SELECT public.recompute_consensus('c0c00000-0000-0000-0000-0000000000a1');
RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.identifications
     WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000a1'
       AND is_primary AND is_research_grade
  ) THEN
    RAISE EXCEPTION 'FAIL [consensus two_validators]: primary row not promoted to research grade';
  END IF;
END $$;

-- Case 2: a tie at the top does not promote.
SELECT public.recompute_consensus('c0c00000-0000-0000-0000-0000000000a2');
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.identifications
     WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000a2' AND is_research_grade
  ) THEN
    RAISE EXCEPTION 'FAIL [consensus tie]: a tied vote promoted to research grade';
  END IF;
END $$;

-- Case 3: expertise on an ancestor weighs 3.0 and breaks the would-be tie.
SELECT public.recompute_consensus('c0c00000-0000-0000-0000-0000000000a3');
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.identifications
     WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000a3'
       AND is_primary AND is_research_grade
       AND taxon_id = 'c0c00000-0000-0000-0000-000000000002'
  ) THEN
    RAISE EXCEPTION 'FAIL [consensus expert_weight]: expert vote on an ancestor did not weigh 3.0';
  END IF;
END $$;

-- Case 4: the research-grade floor still blocks a primary row below 0.4.
DO $$
BEGIN
  BEGIN
    PERFORM public.recompute_consensus('c0c00000-0000-0000-0000-0000000000a4');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%research-grade with confidence < 0.4%' THEN
      RAISE;
    END IF;
  END;
  IF EXISTS (
    SELECT 1 FROM public.identifications
     WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000a4' AND is_research_grade
  ) THEN
    RAISE EXCEPTION 'FAIL [consensus floor]: a 0.30 primary row reached research grade';
  END IF;
END $$;

-- Case 5: repeated calls when the winner is not the primary taxon pay nothing.
SELECT public.recompute_consensus('c0c00000-0000-0000-0000-0000000000a5');
SELECT public.recompute_consensus('c0c00000-0000-0000-0000-0000000000a5');
DO $$
DECLARE
  n bigint;
BEGIN
  -- The observation's own +1 for being created names it too; only what
  -- recompute_consensus pays counts here.
  SELECT count(*) INTO n FROM public.karma_events
   WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000a5'
     AND reason <> 'observation_synced';
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL [consensus winner_not_primary]: % karma_events paid without a promotion', n;
  END IF;
END $$;

-- Case 6: re-running a promoted observation pays nothing new.
DO $$
DECLARE
  before bigint;
  after  bigint;
BEGIN
  SELECT count(*) INTO before FROM public.karma_events
   WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000a1';
  IF before = 0 THEN
    RAISE EXCEPTION 'FAIL [consensus repeat]: the promotion in case 1 paid no karma';
  END IF;
  PERFORM public.recompute_consensus('c0c00000-0000-0000-0000-0000000000a1');
  SELECT count(*) INTO after FROM public.karma_events
   WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000a1';
  IF after <> before THEN
    RAISE EXCEPTION 'FAIL [consensus repeat]: a second call paid % more karma_events', after - before;
  END IF;
END $$;

-- Case 7: unverified (auto-accrued) expertise weighs 1.0, not 3.0.
SELECT public.recompute_consensus('c0c00000-0000-0000-0000-0000000000a6');
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.identifications
     WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000a6' AND is_research_grade
  ) THEN
    RAISE EXCEPTION 'FAIL [consensus unverified_expert]: unverified expertise weighed 3.0';
  END IF;
END $$;

-- Cases 8-13: the validator account-age bar. Accounts: n1, n2 new (today);
-- o1..o4 established (30 days); xp new but holds the expert role. One
-- observation per case, primary = s at 0.80, agreeing votes on s.
DO $$
DECLARE
  observer CONSTANT uuid := 'c0c00000-0000-0000-0000-0000000000f0';
  s CONSTANT uuid := 'c0c00000-0000-0000-0000-000000000002';
  u record;
  c record;
BEGIN
  FOR u IN SELECT * FROM (VALUES
      ('c0c00000-0000-0000-0000-0000000000b1'::uuid, 'n1', 0),
      ('c0c00000-0000-0000-0000-0000000000b2'::uuid, 'n2', 0),
      ('c0c00000-0000-0000-0000-0000000000b3'::uuid, 'o1', 30),
      ('c0c00000-0000-0000-0000-0000000000b4'::uuid, 'o2', 30),
      ('c0c00000-0000-0000-0000-0000000000b5'::uuid, 'o3', 30),
      ('c0c00000-0000-0000-0000-0000000000b6'::uuid, 'o4', 30),
      ('c0c00000-0000-0000-0000-0000000000b7'::uuid, 'xp', 0)
    ) AS t(id, name, age_days)
  LOOP
    INSERT INTO auth.users (id, email) VALUES (u.id, 'cons-bar-' || u.name || '@test.rastrum') ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.users (id, username, display_name) VALUES (u.id, 'cons_bar_' || u.name, u.name)
      ON CONFLICT (id) DO NOTHING;
    UPDATE public.users SET created_at = now() - make_interval(days => u.age_days) WHERE id = u.id;
  END LOOP;
  INSERT INTO public.user_roles (user_id, role) VALUES ('c0c00000-0000-0000-0000-0000000000b7', 'expert');

  FOR c IN SELECT * FROM (VALUES
      ('c0c00000-0000-0000-0000-0000000000c1'::uuid, ARRAY['b1','b2']),  -- two new
      ('c0c00000-0000-0000-0000-0000000000c2'::uuid, ARRAY['b1','b3']),  -- new + old
      ('c0c00000-0000-0000-0000-0000000000c3'::uuid, ARRAY['b3','b4']),  -- two old
      ('c0c00000-0000-0000-0000-0000000000c4'::uuid, ARRAY['b7','b5']),  -- expert (new) + old
      ('c0c00000-0000-0000-0000-0000000000c5'::uuid, ARRAY['b2','b6'])   -- new + old, then a third
    ) AS t(id, voters)
  LOOP
    INSERT INTO public.observations (id, observer_id, sync_status) VALUES (c.id, observer, 'synced');
    INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary)
      VALUES (c.id, s, 0.80, 'claude_haiku', true);
    INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary, validated_by)
      SELECT c.id, s, 0.9, 'human', false, ('c0c00000-0000-0000-0000-0000000000' || v)::uuid
        FROM unnest(c.voters) v;
    PERFORM public.recompute_consensus(c.id);
  END LOOP;
END $$;

DO $$
DECLARE
  rg record;
BEGIN
  FOR rg IN
    SELECT o.id, o.k, o.want,
           coalesce((SELECT i.is_research_grade FROM public.identifications i
                      WHERE i.observation_id = o.id AND i.is_primary), false) AS got,
           (SELECT count(*) FROM public.karma_events k
             WHERE k.observation_id = o.id AND k.reason <> 'observation_synced') AS paid
      FROM (VALUES
        ('c0c00000-0000-0000-0000-0000000000c1'::uuid, 'two new accounts cannot promote',     false),
        ('c0c00000-0000-0000-0000-0000000000c2'::uuid, 'one new + one old cannot promote',    false),
        ('c0c00000-0000-0000-0000-0000000000c3'::uuid, 'two old accounts promote',            true),
        ('c0c00000-0000-0000-0000-0000000000c4'::uuid, 'an expert + one old promote',         true),
        ('c0c00000-0000-0000-0000-0000000000c5'::uuid, 'one new + one old cannot promote',    false)
      ) AS o(id, k, want)
  LOOP
    IF rg.got IS DISTINCT FROM rg.want THEN
      RAISE EXCEPTION 'FAIL [consensus rg_bar]: %: research grade is %', rg.k, rg.got;
    END IF;
    IF NOT rg.want AND rg.paid > 0 THEN
      RAISE EXCEPTION 'FAIL [consensus rg_bar]: %: % karma events paid without a promotion', rg.k, rg.paid;
    END IF;
  END LOOP;
END $$;

-- Case 12: a third, established validator agrees; the next
-- recompute_consensus (SuggestIdModal calls it after each suggestion)
-- promotes.
DO $$
BEGIN
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary, validated_by)
  VALUES ('c0c00000-0000-0000-0000-0000000000c5', 'c0c00000-0000-0000-0000-000000000002', 0.9, 'human', false,
          'c0c00000-0000-0000-0000-0000000000b5');
  PERFORM public.recompute_consensus('c0c00000-0000-0000-0000-0000000000c5');
  IF NOT (SELECT is_research_grade FROM public.identifications
           WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000c5' AND is_primary) THEN
    RAISE EXCEPTION 'FAIL [consensus rg_bar third_vote]: a third established validator did not promote';
  END IF;
END $$;

-- Case 13: the new account in c2 comes of age; the daily recheck promotes,
-- and a second run changes nothing.
DO $$
DECLARE
  k_before bigint;
  k_after  bigint;
BEGIN
  UPDATE public.users SET created_at = now() - interval '7 days 1 hour'
   WHERE id = 'c0c00000-0000-0000-0000-0000000000b1';
  PERFORM public.recheck_pending_research_grade();
  IF NOT (SELECT is_research_grade FROM public.identifications
           WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000c2' AND is_primary) THEN
    RAISE EXCEPTION 'FAIL [consensus rg_bar recheck]: the account came of age but the recheck did not promote';
  END IF;
  SELECT count(*) INTO k_before FROM public.karma_events WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000c2';
  PERFORM public.recheck_pending_research_grade();
  SELECT count(*) INTO k_after FROM public.karma_events WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000c2';
  IF k_after <> k_before THEN
    RAISE EXCEPTION 'FAIL [consensus rg_bar recheck]: a second recheck paid % more karma events', k_after - k_before;
  END IF;
  -- Case 13b: an account that is still new is not picked up (c1: n1 is now
  -- of age, n2 is not; c1 stays below the bar).
  IF (SELECT is_research_grade FROM public.identifications
       WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000c1' AND is_primary) THEN
    RAISE EXCEPTION 'FAIL [consensus rg_bar recheck]: promoted with one established validator';
  END IF;
END $$;

-- Case 14: the recheck is not limited to recent birthdays, so a missed run
-- only delays a promotion. (The 0.30 floor case is not selected at all.)
DO $$
DECLARE
  k_before bigint;
BEGIN
  -- c1: n2 came of age long ago, well past any look-back window.
  UPDATE public.users SET created_at = now() - interval '60 days'
   WHERE id = 'c0c00000-0000-0000-0000-0000000000b2';
  PERFORM public.recheck_pending_research_grade();
  IF NOT (SELECT is_research_grade FROM public.identifications
           WHERE observation_id = 'c0c00000-0000-0000-0000-0000000000c1' AND is_primary) THEN
    RAISE EXCEPTION 'FAIL [consensus rg_bar recheck]: a long-established pair was never rechecked';
  END IF;
END $$;

-- Case 15: when the bar holds a flag back, other columns in the same UPDATE
-- still change.
DO $$
DECLARE
  obs CONSTANT uuid := 'c0c00000-0000-0000-0000-0000000000c6';
  r record;
BEGIN
  INSERT INTO public.observations (id, observer_id, sync_status)
  VALUES (obs, 'c0c00000-0000-0000-0000-0000000000f0', 'synced');
  INSERT INTO public.identifications (observation_id, taxon_id, confidence, source, is_primary)
  VALUES (obs, 'c0c00000-0000-0000-0000-000000000002', 0.80, 'claude_haiku', true);
  UPDATE public.identifications SET is_research_grade = true, confidence = 0.85
   WHERE observation_id = obs AND is_primary;
  SELECT is_research_grade, confidence INTO r FROM public.identifications
   WHERE observation_id = obs AND is_primary;
  IF r.is_research_grade OR r.confidence <> 0.85 THEN
    RAISE EXCEPTION 'FAIL [consensus rg_bar]: held-back flag %, confidence %', r.is_research_grade, r.confidence;
  END IF;
END $$;

DO $$ BEGIN RAISE NOTICE 'consensus suite: 15 of 15 cases passed'; END $$;

ROLLBACK;
