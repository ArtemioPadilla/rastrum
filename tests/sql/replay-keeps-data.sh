#!/usr/bin/env bash
# supabase-schema.sql and the other files db-apply.yml runs are applied again
# on every deploy. This check fills a copy of the database with choices that
# differ from every default (a member's settings, what an observer said, an
# admin's switches), runs a whole deploy over them, and fails if any row
# changed, naming the table and the columns.
#
# A new column members can write on public.users must be given a value in the
# fixture below: the check fails until it is.
#
# Run by db-validate. Usage: replay-keeps-data.sh "$DATABASE_URL"
set -euo pipefail
BASE="$1"
NAME="${BASE##*/}"; NAME="${NAME%%\?*}"
COPY="${NAME}_replay"
ADMIN="${BASE%/*}/postgres"
DB="${BASE%/*}/$COPY"
export PGOPTIONS='-c client_min_messages=warning'

psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"$COPY\"" -c "CREATE DATABASE \"$COPY\" TEMPLATE \"$NAME\""
trap 'psql "$ADMIN" -X -q -c "DROP DATABASE IF EXISTS \"$COPY\"" > /dev/null' EXIT

psql "$DB" -X -q -v ON_ERROR_STOP=1 > /dev/null <<'SQL'
BEGIN;
-- set: chose something other than the default everywhere. cleared: signed up
-- with a provider that sent a name and a photo, then removed both. blank: a
-- fresh account, the defaults to compare with.
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('5e700000-0000-4000-8000-000000000001', 'set@test.rastrum',     '{"full_name":"Provider Name","avatar_url":"https://x.test/p.png"}'),
  ('5e700000-0000-4000-8000-000000000002', 'cleared@test.rastrum', '{"full_name":"Provider Name","avatar_url":"https://x.test/p.png"}'),
  ('5e700000-0000-4000-8000-000000000003', 'blank@test.rastrum',   NULL);
UPDATE public.users SET
  username = 'replay_set', display_name = 'Chosen Name', bio = 'A bio',
  avatar_url = 'https://media.rastrum.org/avatars/5e700000-0000-4000-8000-000000000001/a.jpg',
  preferred_lang = 'zap', expert_taxa = ARRAY['Aves'], observer_license = 'CC0',
  profile_public = false,
  profile_privacy = (SELECT jsonb_object_agg(k, 'private') FROM jsonb_object_keys(profile_privacy) k),
  gamification_opt_in = NOT gamification_opt_in,
  streak_digest_opt_in = NOT streak_digest_opt_in,
  surprises_opt_in = NOT surprises_opt_in,
  hide_from_leaderboards = NOT hide_from_leaderboards,
  region_primary = 'Oaxaca', country_code = 'GT', country_code_source = 'user',
  timezone = 'America/Guatemala', birthday = '1990-05-05',
  notification_prefs = '{"replay":true}', last_observation_defaults = '{"habitat":"replay"}',
  dismissed_privacy_intro_at = '2026-01-01', onboarding_completed_at = '2026-01-01'
 WHERE id = '5e700000-0000-4000-8000-000000000001';
UPDATE public.users SET username = 'replay_cleared', display_name = NULL, avatar_url = NULL
 WHERE id = '5e700000-0000-4000-8000-000000000002';

DO $$
DECLARE missed text;
BEGIN
  SELECT string_agg(c.attname, ', ') INTO missed
    FROM pg_attribute c,
         (SELECT to_jsonb(u) r FROM public.users u WHERE id = '5e700000-0000-4000-8000-000000000001') s,
         (SELECT to_jsonb(u) r FROM public.users u WHERE id = '5e700000-0000-4000-8000-000000000003') b
   WHERE c.attrelid = 'public.users'::regclass AND c.attnum > 0 AND NOT c.attisdropped
     AND has_column_privilege('authenticated', c.attrelid, c.attnum, 'UPDATE')
     AND s.r -> c.attname::text IS NOT DISTINCT FROM b.r -> c.attname::text;
  IF missed IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [replay]: give these users columns a non-default value in the fixture: %', missed;
  END IF;
END $$;

INSERT INTO public.taxa (id, scientific_name, taxon_rank, kingdom) VALUES
  ('5e7a0000-0000-4000-8000-000000000001', 'Replayus testus', 'species', 'Animalia'),
  ('5e7a0000-0000-4000-8000-000000000002', 'Replayus alter',  'species', 'Animalia');
-- A named place around the points, so a deploy could attach one to them.
INSERT INTO public.places (id, slug, name, place_type, source, geometry) VALUES
  ('5e7b0000-0000-4000-8000-000000000001', 'replay-place', 'Replay place', 'protected_area', 'conanp',
   ST_Multi(ST_GeomFromText('POLYGON((-99.3 18.9,-99.1 18.9,-99.1 19.1,-99.3 19.1,-99.3 18.9))', 4326))::geography);

INSERT INTO public.observations
  (id, observer_id, observed_at, location, sync_status, obscure_level_requested,
   establishment_means, vital_status, life_stage, habitat, weather, notes, license, content_sensitive, review_requested, individual_count)
SELECT ('5e700000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid,
       '5e700000-0000-4000-8000-000000000001', '2026-02-02', 'SRID=4326;POINT(-99.2 19.0)', 'synced',
       (ARRAY['none', '5km', 'full'])[n], (ARRAY['cultivated', 'captive', 'uncertain'])[n],
       'dead', 'egg', 'replay habitat', 'replay weather', 'replay notes', 'CC0', true, true, 3
  FROM generate_series(1, 3) n;
-- Unidentified by their observer: one with a suggestion nobody has accepted,
-- one with two.
INSERT INTO public.observations (id, observer_id, observed_at, location, sync_status) VALUES
  ('5e700000-0000-4000-8000-000000000104', '5e700000-0000-4000-8000-000000000001', '2026-02-03', 'SRID=4326;POINT(-99.2 19.0)', 'synced'),
  ('5e700000-0000-4000-8000-000000000105', '5e700000-0000-4000-8000-000000000001', '2026-02-03', 'SRID=4326;POINT(-99.2 19.0)', 'synced');
INSERT INTO public.identifications (observation_id, taxon_id, scientific_name, source, confidence, is_primary) VALUES
  ('5e700000-0000-4000-8000-000000000101', '5e7a0000-0000-4000-8000-000000000001', 'Replayus testus', 'human', 0.9, true),
  ('5e700000-0000-4000-8000-000000000104', '5e7a0000-0000-4000-8000-000000000001', 'Replayus testus', 'human', 0.5, false),
  ('5e700000-0000-4000-8000-000000000105', '5e7a0000-0000-4000-8000-000000000001', 'Replayus testus', 'human', 0.5, false),
  ('5e700000-0000-4000-8000-000000000105', '5e7a0000-0000-4000-8000-000000000002', 'Replayus alter',  'human', 0.5, false);
INSERT INTO public.media_files (observation_id, media_type, url, sort_order, is_primary, deleted_at) VALUES
  ('5e700000-0000-4000-8000-000000000101', 'photo', 'https://media.rastrum.org/observations/r/1.jpg', 2, false, NULL),
  ('5e700000-0000-4000-8000-000000000101', 'photo', 'https://media.rastrum.org/observations/r/2.jpg', 3, false, '2026-03-03');
INSERT INTO public.observation_comments (observation_id, author_id, body, locked, deleted_at) VALUES
  ('5e700000-0000-4000-8000-000000000101', '5e700000-0000-4000-8000-000000000002', 'replay', true, '2026-03-03');

INSERT INTO public.user_location_prefs (user_id, location_precision) VALUES
  ('5e700000-0000-4000-8000-000000000001', 'exact')
  ON CONFLICT (user_id) DO UPDATE SET location_precision = 'exact';
INSERT INTO public.kairos_subscriptions (user_id, kind, opt_in) VALUES
  ('5e700000-0000-4000-8000-000000000001', 'golden_hour', true),
  ('5e700000-0000-4000-8000-000000000001', 'day3_nudge', false);
INSERT INTO public.watchlists (user_id, taxon_id, radius_km, digest_only) VALUES
  ('5e700000-0000-4000-8000-000000000001', '5e7a0000-0000-4000-8000-000000000001', 7, false);
INSERT INTO public.species_lists (user_id, name_en, slug, visibility) VALUES
  ('5e700000-0000-4000-8000-000000000001', 'Replay', 'replay', 'private');
INSERT INTO public.follows (follower_id, followee_id, tier, status) VALUES
  ('5e700000-0000-4000-8000-000000000002', '5e700000-0000-4000-8000-000000000001', 'collaborator', 'pending');
INSERT INTO public.blocks (blocker_id, blocked_id) VALUES
  ('5e700000-0000-4000-8000-000000000001', '5e700000-0000-4000-8000-000000000003');

-- An admin's switches and values.
UPDATE public.app_feature_flags SET value = NOT value;
UPDATE public.karma_config SET delta = 77;
UPDATE public.karma_thresholds SET min_karma = 77;
UPDATE public.karma_rarity_multipliers SET multiplier = 77;
UPDATE public.migration_windows SET enabled = NOT enabled;
COMMIT;
SQL

# Every row of every public table, by primary key.
snapshot() {
  psql "$DB" -X -q -v ON_ERROR_STOP=1 > /dev/null <<SQL
CREATE SCHEMA IF NOT EXISTS replay;
DROP TABLE IF EXISTS replay.$1;
CREATE TABLE replay.$1 (tbl text, id text, r jsonb);
DO \$\$
DECLARE t record;
BEGIN
  FOR t IN SELECT c.oid, c.relname,
                  coalesce((SELECT string_agg(format('%I::text', a.attname), ' || ''/'' || ' ORDER BY a.attnum)
                              FROM pg_index i JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (i.indkey)
                             WHERE i.indrelid = c.oid AND i.indisprimary), 'md5(x::text)') AS pk
             FROM pg_class c
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'spatial_ref_sys'
  LOOP
    EXECUTE format('INSERT INTO replay.$1 SELECT %L, %s, to_jsonb(x) FROM public.%I x', t.relname, t.pk, t.relname);
  END LOOP;
END \$\$;
SQL
}

# What db-apply.yml runs, in its order.
deploy() {
  local f s
  psql "$DB" -X -q -v ON_ERROR_STOP=1 -f docs/specs/infra/supabase-schema.sql > /dev/null
  grep -vE 'CREATE EXTENSION IF NOT EXISTS pg_(cron|net);' docs/specs/infra/cron-schedules.sql \
    | psql "$DB" -X -q -v ON_ERROR_STOP=1 > /dev/null
  for f in backfill-taxa-from-identifications backfill-primary-taxon-id backfill-place-id; do
    psql "$DB" -X -q -v ON_ERROR_STOP=1 -f "scripts/$f.sql" > /dev/null
  done
  for s in $(bash scripts/check-seed.sh --names); do
    psql "$DB" -X -q -v ON_ERROR_STOP=1 -f "$(bash scripts/check-seed.sh "$s" --file)" > /dev/null
  done
}

snapshot before
deploy
snapshot after

# derived: clocks, and values computed from other rows that no person sets.
psql "$DB" -X -q -v ON_ERROR_STOP=1 <<'SQL'
DO $$
DECLARE bad text;
BEGIN
  WITH derived(tbl, col) AS (VALUES
    ('*', 'updated_at'), ('job_heartbeats', 'last_ok_at'), ('job_heartbeats', 'detail'),
    ('taxa', 'slug'), ('taxa', 'rarity_tier'), ('users', 'grace_until'), ('users', 'centroid_geog')),
  diff AS (
    SELECT b.tbl, b.id, k.key AS col
      FROM replay.before b
      LEFT JOIN replay.after a ON a.tbl = b.tbl AND a.id = b.id
      CROSS JOIN LATERAL jsonb_each(b.r) k
     WHERE a.r IS NULL OR a.r -> k.key IS DISTINCT FROM k.value)
  SELECT string_agg(line, E'\n' ORDER BY line) INTO bad FROM (
    SELECT format('%s: %s (%s rows)', d.tbl, d.col, count(*)) AS line
      FROM diff d
     WHERE NOT EXISTS (SELECT 1 FROM derived v WHERE v.tbl IN ('*', d.tbl) AND v.col = d.col)
     GROUP BY d.tbl, d.col) s;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION E'FAIL [replay]: a deploy changed rows people had set:\n%', bad;
  END IF;
END $$;
SQL
echo "replay-keeps-data: a deploy left every row as it was"
