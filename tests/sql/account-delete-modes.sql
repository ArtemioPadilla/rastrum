-- tests/sql/account-delete-modes.sql
--
-- Both modes of delete_account on the fixture, each in a transaction that is
-- rolled back. Included by account-delete.sql twice: with A's username
-- 'del_a', then 'status' (pg_temp.a_name()). Not run on its own.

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

  -- Test anon-9: the kept photo under A's own id is queued to move to a new
  -- folder that names no one; the photo in its observation's folder is not.
  IF (SELECT count(*) FROM public.account_deletion_queue WHERE batch = v_batch AND kind IN ('r2_move', 'storage_move')) <> 1
     OR NOT EXISTS (
       SELECT 1 FROM public.account_deletion_queue q
         JOIN public.media_files m ON m.id::text = split_part(q.value, E'\t', 1)
        WHERE q.batch = v_batch AND q.kind = 'r2_move'
          AND split_part(q.value, E'\t', 2) = 'url'
          AND split_part(q.value, E'\t', 3) = 'observations/' || a || '/2.jpg'
          AND split_part(q.value, E'\t', 4) ~ '^observations/[0-9a-f-]{36}/2\.jpg$'
          AND split_part(split_part(q.value, E'\t', 4), '/', 2) NOT IN (SELECT id::text FROM public.users)
          AND split_part(split_part(q.value, E'\t', 4), '/', 2) <> a::text
          AND m.observation_id = 'ad000000-0000-4000-8000-0000000000a2') THEN
    RAISE EXCEPTION 'FAIL [anon-9]: the move of a kept photo out of A''s folder is not queued as expected';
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

