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
-- once, on an actual promotion, and never on a repeated call.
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

DO $$ BEGIN RAISE NOTICE 'consensus suite: 7 of 7 cases passed'; END $$;

ROLLBACK;
