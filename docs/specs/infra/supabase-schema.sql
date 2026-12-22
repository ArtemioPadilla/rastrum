-- Rastrum v0.1 Supabase Schema
-- Apply with: `make db-apply` (or `psql "$SUPABASE_DB" -f <this-file>`)
-- Region: us-east-1 (dev) — consider sa-east-1 / mx-central-1 for LGPDPPSO later.
--
-- Scope: v0.1 ships a plain (non-partitioned) observations table. Partitioning
-- is deferred until the table exceeds ~1M rows — see docs/specs/infra/future-migrations.md
-- pgvector is also deferred; enabled at v0.5 when Scout/RAG lands.
--
-- Idempotency: this file is safe to replay. Tables use IF NOT EXISTS, policies
-- and triggers drop-before-create. Data is never touched.

-- ============================================================
-- EXTENSIONS
-- ============================================================
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "postgis";
-- Deferred: pg_partman (v0.8+, when observations table crosses ~1M rows)
-- Deferred: pgvector (v0.5+, when Scout AI RAG lands)

-- The `extensions` schema holds relocated extensions (pg_trgm — see the
-- "Security Advisor remediation" block at the end of this file). We create
-- it here, and pre-add it to the session search_path, so that any DDL
-- referencing pg_trgm operators / opclasses resolves whether or not the
-- extension has already been moved on this database. Idempotent.
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
SET search_path TO public, extensions, pg_temp;

-- ============================================================
-- USERS
-- ============================================================
CREATE TABLE IF NOT EXISTS public.users (
  id                uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  username          text UNIQUE CHECK (username ~ '^[a-zA-Z0-9_]{3,30}$'),
  display_name      text CHECK (length(display_name) <= 80),
  bio               text CHECK (length(bio) <= 500),
  avatar_url        text,
  preferred_lang    text NOT NULL DEFAULT 'es'
                    CHECK (preferred_lang IN ('es','en','zap','mix','nah','myn','tzo','tze')),
  is_expert         boolean NOT NULL DEFAULT false,
  expert_taxa       text[],                       -- e.g. ARRAY['Aves','Plantae']
  observer_license  text NOT NULL DEFAULT 'CC BY 4.0'
                    CHECK (observer_license IN ('CC BY 4.0','CC BY-NC 4.0','CC0')),
  observation_count integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Profile / gamification additive columns (module 08 v0.1 slice).
-- See docs/specs/modules/08-profile-activity-gamification.md.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS profile_public        boolean  NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS gamification_opt_in   boolean  NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS streak_digest_opt_in  boolean  NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS region_primary        text,
  ADD COLUMN IF NOT EXISTS joined_at             timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_observation_at   timestamptz,
  ADD COLUMN IF NOT EXISTS stats_cached_at       timestamptz,
  ADD COLUMN IF NOT EXISTS stats_json            jsonb,
  -- v1.0: credentialed researcher tier — when true, RLS gates open up to
  -- precise coordinates of NOM-059/CITES species (still subject to BC/TK
  -- notices). Set by an admin after ID verification (no self-serve).
  ADD COLUMN IF NOT EXISTS credentialed_researcher boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS credentialed_at       timestamptz,
  ADD COLUMN IF NOT EXISTS credentialed_by       uuid REFERENCES public.users(id),
  -- v1.1: granular notification preferences. Per-toggle key/value JSON
  -- (push_after_rain, push_migration_window, email_weekly_digest, …).
  -- Read/written only by the row owner — gated by users_self_read /
  -- users_self_update policies, never exposed via users_public_read.
  ADD COLUMN IF NOT EXISTS notification_prefs    jsonb NOT NULL DEFAULT '{}'::jsonb;

-- The signed-in user's own non-public columns (every users column anon may
-- not read: see "ANON: USERS COLUMN-LEVEL SELECT" at the end of this file).
-- One row for auth.uid(), none without a session. This is the read path for
-- one's own private settings, so table grants on users can narrow to public
-- columns without breaking the owner. SECURITY DEFINER (it must read columns
-- the caller cannot), EXECUTE for authenticated only (end of file). plpgsql
-- resolves columns at run time, so it can sit here, before the columns added
-- further down and before the SQL functions that call it.
-- MAINTENANCE: a new users column that is not public goes here too;
-- tests/sql/rls.sql (my-profile-*) checks this list against the anon grant.
CREATE OR REPLACE FUNCTION public.get_my_profile()
RETURNS TABLE (
  id                          uuid,
  created_at                  timestamptz,
  updated_at                  timestamptz,
  preferred_lang              text,
  observer_license            text,
  streak_digest_opt_in        boolean,
  stats_cached_at             timestamptz,
  stats_json                  jsonb,
  credentialed_at             timestamptz,
  credentialed_by             uuid,
  notification_prefs          jsonb,
  grace_until                 timestamptz,
  vote_count                  integer,
  dismissed_privacy_intro_at  timestamptz,
  onboarding_completed_at     timestamptz,
  centroid_geog               geography,
  country_code_source         text,
  timezone                    text,
  last_active_at              timestamptz,
  surprises_opt_in            boolean,
  last_observation_defaults   jsonb,
  email_notifications_enabled boolean,
  last_digest_sent_at         timestamptz,
  birthday                    date
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT u.id, u.created_at, u.updated_at, u.preferred_lang, u.observer_license,
           u.streak_digest_opt_in, u.stats_cached_at, u.stats_json, u.credentialed_at,
           u.credentialed_by, u.notification_prefs, u.grace_until, u.vote_count,
           u.dismissed_privacy_intro_at, u.onboarding_completed_at, u.centroid_geog,
           u.country_code_source, u.timezone, u.last_active_at, u.surprises_opt_in,
           u.last_observation_defaults, u.email_notifications_enabled,
           u.last_digest_sent_at, u.birthday
      FROM public.users u
     WHERE u.id = v_uid;
END
$$;

-- Auto-create user profile on sign-up. Pulls avatar + display name from
-- the OAuth provider's metadata when present:
--   Google → user_metadata.picture (preferred) or .avatar_url
--   GitHub → user_metadata.avatar_url
--   Magic link / OTP → no metadata, falls through to NULL (UI shows initials)
-- ON CONFLICT updates only fields that are still NULL, so a user who later
-- uploaded their own avatar isn't overwritten on next OAuth re-link.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger AS $$
DECLARE
  meta jsonb := COALESCE(NEW.raw_user_meta_data, '{}'::jsonb);
  picked_avatar text := COALESCE(
    meta->>'avatar_url',
    meta->>'picture'
  );
  picked_name text := COALESCE(
    meta->>'full_name',
    meta->>'name',
    meta->>'user_name',
    NULLIF(split_part(NEW.email, '@', 1), '')
  );
  -- Adjectives (nature/character themed, Spanish — ASCII only, no accents)
  adjectives text[] := ARRAY[
    'valiente','curioso','brillante','veloz','silencioso','audaz','sereno',
    'agil','fiero','noble','alerta','sagaz','vibrante','tenaz','libre'
  ];
  -- Mexican/LATAM fauna & flora (ASCII only, no accents or hyphens)
  especies text[] := ARRAY[
    'quetzal','ajolote','teporingo','coati','cenzontle','ocelote','tapir',
    'jaguar','manati','vaquita','guacamaya','tlacuache','armadillo','tejon',
    'coyote','puma','venado','iguana','boa','tortuga','pelicano','fragata',
    'colibri','tucan','flamenco','axolotl','cacomixtle','tlalcoyote'
  ];
  gen_username text;
  attempts int := 0;
BEGIN
  -- Generate a unique <adjective>_<species>_<3digits> username
  -- Format matches users_username_check: ^[a-zA-Z0-9_]{3,30}$
  LOOP
    gen_username := (adjectives)[1 + floor(random() * array_length(adjectives, 1))::int]
                   || '_'
                   || (especies)[1 + floor(random() * array_length(especies, 1))::int]
                   || '_'
                   || floor(random() * 900 + 100)::text;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.users WHERE username = gen_username);
    attempts := attempts + 1;
    IF attempts >= 10 THEN
      -- Fallback: timestamp suffix guarantees uniqueness
      gen_username := (adjectives)[1 + floor(random() * array_length(adjectives, 1))::int]
                     || '_'
                     || (especies)[1 + floor(random() * array_length(especies, 1))::int]
                     || '_'
                     || extract(epoch from now())::bigint % 1000000;
      EXIT;
    END IF;
  END LOOP;

  INSERT INTO public.users (id, avatar_url, display_name, username)
  VALUES (NEW.id, picked_avatar, picked_name, gen_username)
  ON CONFLICT (id) DO UPDATE SET
    avatar_url   = COALESCE(public.users.avatar_url,   EXCLUDED.avatar_url),
    display_name = COALESCE(public.users.display_name, EXCLUDED.display_name),
    username     = COALESCE(public.users.username,     EXCLUDED.username);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- Also fire on raw_user_meta_data updates so existing users who re-auth
-- pick up an avatar they didn't have before. Same COALESCE guard so the
-- user's own custom avatar wins.
DROP TRIGGER IF EXISTS on_auth_user_updated ON auth.users;
CREATE TRIGGER on_auth_user_updated
  AFTER UPDATE OF raw_user_meta_data ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- One-shot backfill for users who signed up before this trigger existed:
-- copy any avatar / name in auth.users.raw_user_meta_data into
-- public.users where the public row's value is still NULL.
UPDATE public.users u
SET avatar_url = COALESCE(
      au.raw_user_meta_data->>'avatar_url',
      au.raw_user_meta_data->>'picture'
    ),
    display_name = COALESCE(
      u.display_name,
      au.raw_user_meta_data->>'full_name',
      au.raw_user_meta_data->>'name',
      au.raw_user_meta_data->>'user_name',
      NULLIF(split_part(au.email, '@', 1), '')
    )
FROM auth.users au
WHERE au.id = u.id
  AND (u.avatar_url IS NULL OR u.display_name IS NULL);

-- ============================================================
-- TAXA
-- ============================================================
CREATE TABLE IF NOT EXISTS public.taxa (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  gbif_taxon_key        integer UNIQUE,
  scientific_name       text NOT NULL,
  scientific_name_with_author text,
  canonical_name        text,
  taxon_rank            text NOT NULL DEFAULT 'species',  -- species|genus|family|order|class|phylum|kingdom
  kingdom               text,
  phylum                text,
  class                 text,
  "order"               text,
  family                text,
  genus                 text,
  specific_epithet      text,
  infraspecific_epithet text,
  common_name_es        text,
  common_name_en        text,
  nom059_status         text CHECK (nom059_status IN ('E','P','A','Pr')),  -- NOM-059 categories
  cites_appendix        text CHECK (cites_appendix IN ('I','II','III')),
  iucn_category         text CHECK (iucn_category IN ('EX','EW','CR','EN','VU','NT','LC','DD','NE')),
  is_endemic_mexico     boolean DEFAULT false,
  description_es        text,
  description_en        text,
  -- Obscuration flags (derived from status)
  obscure_level         text NOT NULL DEFAULT 'none'
                        CHECK (obscure_level IN ('none','0.1deg','0.2deg','5km','full')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_taxa_scientific_name ON taxa(scientific_name);
CREATE INDEX IF NOT EXISTS idx_taxa_gbif ON taxa(gbif_taxon_key);
CREATE INDEX IF NOT EXISTS idx_taxa_family ON taxa(family);

-- Enrichment bookkeeping (enrich-taxon Edge Function). description_<lang>
-- may come from the Wikipedia REST summary, which is CC BY-SA 4.0: the
-- source page and licence are stored alongside so every place that shows
-- the description can attribute it. NULL source/licence = written by hand.
-- enrich_attempted_at lets the nightly batch skip taxa it tried recently
-- (30 days) instead of re-querying names GBIF/Wikipedia cannot resolve.
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS description_es_source_url text;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS description_en_source_url text;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS description_es_license text;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS description_en_license text;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS enrich_attempted_at timestamptz;

-- Taxon usage history (never rewrite historical IDs)
CREATE TABLE IF NOT EXISTS public.taxon_usage_history (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  observation_id      uuid NOT NULL,
  original_name       text NOT NULL,
  original_taxon_id   uuid,
  current_accepted_id uuid REFERENCES taxa(id),
  synonym_since       date,
  created_at          timestamptz NOT NULL DEFAULT now()
);
-- RLS for `public.taxon_usage_history` is enabled below in the RLS
-- POLICIES section once `public.observations` exists (its read policy
-- references that table; defining it here would forward-reference).

-- ============================================================
-- OBSERVATIONS (plain table; partition later if >1M rows)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.observations (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  observer_id           uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  observed_at           timestamptz NOT NULL DEFAULT now(),

  -- Location (PostGIS geography for spherical accuracy)
  location              geography(Point, 4326),
  location_obscured     geography(Point, 4326),   -- NULL if not sensitive
  accuracy_m            numeric,
  altitude_m            numeric,
  location_source       text DEFAULT 'gps'
                        CHECK (location_source IN ('gps','exif','manual')),
  state_province        text,
  municipality          text,
  locality              text,

  -- Primary taxon denormalized from identifications (for RLS + fast read paths).
  -- Updated by trigger when the primary identification changes.
  primary_taxon_id      uuid REFERENCES public.taxa(id),
  obscure_level         text NOT NULL DEFAULT 'none'
                        CHECK (obscure_level IN ('none','0.1deg','0.2deg','5km','full')),

  -- Field context
  habitat               text,
  weather               text,
  notes                 text CHECK (length(notes) <= 2000),
  individual_count      integer CHECK (individual_count > 0),

  -- Evidence type (v0.5+)
  evidence_type         text DEFAULT 'direct_sighting'
                        CHECK (evidence_type IN
                          ('direct_sighting','track','scat','burrow','nest','feather','bone','sound','camera_trap')),

  -- Content sensitivity (v1.1+): blur/gate graphic photos (dead animals, predation, wounds)
  content_sensitive  boolean NOT NULL DEFAULT false,

  -- Per-observation license override (v1.0.x). NULL = use observer's default.
  license               text CHECK (license IN ('CC BY 4.0','CC BY-NC 4.0','CC0')),

  -- Environmental enrichment (auto-filled)
  moon_phase            text,
  moon_illumination     numeric CHECK (moon_illumination BETWEEN 0 AND 1),
  photoperiod_hours     numeric,
  temp_celsius          numeric,
  precipitation_24h_mm  numeric,
  precipitation_7d_mm   numeric,
  days_since_rain       integer,
  post_rain_flag        boolean DEFAULT false,
  weather_tag           text,
  ndvi_value            numeric,
  phenological_season   text,
  fire_proximity_km     numeric,

  -- EXIF metadata
  captured_at           timestamptz,
  device_make           text,
  device_model          text,
  gps_direction_deg     numeric,
  media_quality_score   numeric,

  -- Sync
  sync_status           text NOT NULL DEFAULT 'pending'
                        CHECK (sync_status IN ('pending','synced','error')),
  app_version           text,
  device_os             text,

  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_obs_observer ON observations(observer_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_obs_location ON observations USING GIST(location);
CREATE INDEX IF NOT EXISTS idx_obs_location_obs ON observations USING GIST(location_obscured);
CREATE INDEX IF NOT EXISTS idx_obs_sync ON observations(sync_status) WHERE sync_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_obs_primary_taxon ON observations(primary_taxon_id);
CREATE INDEX IF NOT EXISTS idx_obs_public ON observations(sync_status, obscure_level)
  WHERE sync_status = 'synced';

-- Idempotent column add for existing databases (v1.1+)
ALTER TABLE public.observations ADD COLUMN IF NOT EXISTS content_sensitive boolean NOT NULL DEFAULT false;

-- Idempotent column add for existing databases (v1.0.x)
ALTER TABLE public.observations ADD COLUMN IF NOT EXISTS license text CHECK (license IN ('CC BY 4.0','CC BY-NC 4.0','CC0'));

-- #1126 — observer-set "please have the community review this ID" flag.
-- Distinct from the system-set identifications.needs_review: this is an
-- explicit observer intent (the card's "I don't know — ask for review"
-- action). Pure routing/visibility — it does NOT participate in
-- recompute_consensus nor the research-grade floor. Owner write is
-- covered by the existing "obs_owner" FOR ALL policy; reads by the
-- existing obs_public_read / obs_credentialed_read policies.
ALTER TABLE public.observations ADD COLUMN IF NOT EXISTS review_requested boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_obs_review_requested
  ON public.observations(review_requested) WHERE review_requested = true;

-- ── 2026-06 audit F1: public-safe coordinate column ─────────────────────────
-- RLS gates rows, not columns: obs_public_read admits sensitive rows whose
-- location_obscured is set, but the table-level SELECT grant exposed the
-- precise `location` column on those very rows
-- (GET /rest/v1/observations?select=location&obscure_level=eq.5km leaked
-- exact coordinates). The fix is column-level SELECT grants (see the
-- "OBSERVATIONS COLUMN-LEVEL SELECT" block near the end of this file —
-- it must run AFTER every ADD COLUMN, so it lives at the bottom).
--
-- `location_public` is the always-safe coordinate every public surface
-- (explore map, species map, share page, pins view, chat cards) reads
-- instead of `location`:
--   obscure_level = 'none'  → precise location (observer opted into public)
--   anything else           → location_obscured (NULL if not yet coarsened,
--                             in which case obs_public_read hides the row
--                             from non-owners anyway)
-- GENERATED ALWAYS … STORED keeps it in sync with zero trigger surface.
ALTER TABLE public.observations ADD COLUMN IF NOT EXISTS location_public
  geography(Point, 4326) GENERATED ALWAYS AS (
    CASE WHEN obscure_level = 'none' THEN location ELSE location_obscured END
  ) STORED;
CREATE INDEX IF NOT EXISTS idx_obs_location_public
  ON public.observations USING GIST(location_public);

-- Owner-only precise-coordinate reader. Column grants cannot be
-- row-conditional, so after `location` is revoked from anon/authenticated
-- the observer reads their own precise coords through this SECURITY DEFINER
-- function (a security_invoker view would re-check the column grant and
-- fail). Internal observer_id = auth.uid() filter means a non-owner gets
-- zero rows, never an error. NULL p_observation_ids = all own observations
-- (used by the DwC export).
CREATE OR REPLACE FUNCTION public.get_own_observation_locations(
  p_observation_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (observation_id uuid, lat double precision, lng double precision)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT o.id, ST_Y(o.location::geometry), ST_X(o.location::geometry)
  FROM public.observations o
  WHERE o.observer_id = (SELECT auth.uid())
    AND o.location IS NOT NULL
    AND (p_observation_ids IS NULL OR o.id = ANY(p_observation_ids));
$$;

REVOKE ALL ON FUNCTION public.get_own_observation_locations(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_own_observation_locations(uuid[]) TO authenticated, service_role;

-- What the observer (or an admin) asked for, kept apart from the level the
-- row carries (`obscure_level`), which is the strictest of this and the
-- taxon's level. Writers keep writing `obscure_level`; the privacy trigger
-- below records a changed value here, so a later identification can never
-- loosen the observer's choice, and the observer can only loosen what they
-- set themselves, never below the taxon's level.
ALTER TABLE public.observations ADD COLUMN IF NOT EXISTS obscure_level_requested text
  CHECK (obscure_level_requested IN ('none','0.1deg','0.2deg','5km','full'));

-- ============================================================
-- IDENTIFICATIONS
-- ============================================================
CREATE TABLE IF NOT EXISTS public.identifications (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  observation_id  uuid NOT NULL,
  taxon_id        uuid REFERENCES taxa(id),
  scientific_name text,                    -- denormalized, stored at ID time
  confidence      numeric CHECK (confidence BETWEEN 0 AND 1),
  source          text NOT NULL
                  CHECK (source IN (
                    -- Server-side cascade
                    'plantnet','claude_haiku','claude_sonnet','onnx_offline','human',
                    -- Client-side identifiers
                    'birdnet_lite','onnx_efficientnet_lite0','camera_trap_megadetector','phi_vision',
                    'webllm_phi35_vision','onnx_gemma4_vision','speciesnet_distilled',
                    -- M32 multi-provider vision (each provider tags its result with its kind)
                    'bedrock','openai','azure_openai','gemini','vertex_ai'
                  )),
  raw_response    jsonb,                   -- full API response
  is_primary      boolean NOT NULL DEFAULT true,
  is_research_grade boolean DEFAULT false,
  validated_by    uuid REFERENCES users(id),
  validated_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_id_observation ON identifications(observation_id);
CREATE INDEX IF NOT EXISTS idx_id_taxon ON identifications(taxon_id);

-- FK from identifications.observation_id → observations.id. Without
-- this, PostgREST's nested-select introspection refuses to embed
-- identifications in observations queries, breaking every observation
-- list page with "Could not find a relationship between
-- 'observations' and 'identifications' in the schema cache".
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'identifications_observation_id_fkey'
      AND conrelid = 'public.identifications'::regclass
  ) THEN
    ALTER TABLE public.identifications
      ADD CONSTRAINT identifications_observation_id_fkey
      FOREIGN KEY (observation_id)
      REFERENCES public.observations(id) ON DELETE CASCADE;
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';

-- ============================================================
-- MEDIA FILES
-- ============================================================
CREATE TABLE IF NOT EXISTS public.media_files (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  observation_id      uuid NOT NULL,
  media_type          text NOT NULL CHECK (media_type IN ('photo','audio','video')),
  url                 text NOT NULL,         -- Cloudflare R2 URL
  thumbnail_url       text,
  original_filename   text,
  mime_type           text,
  file_size_bytes     bigint,
  duration_s          numeric,               -- audio/video
  sample_rate_hz      integer,               -- audio
  resolution_px       integer,               -- megapixels
  -- EXIF
  exif_data           jsonb,
  gps_lat             numeric,
  gps_lng             numeric,
  gps_alt             numeric,
  captured_at         timestamptz,
  device_make         text,
  device_model        text,
  gps_direction_deg   numeric,
  metadata_redacted   boolean DEFAULT false,
  -- Order
  sort_order          integer NOT NULL DEFAULT 0,
  is_primary          boolean NOT NULL DEFAULT false,
  -- Source photo tracking (M03 v1.1): when a media_file is a crop or
  -- derivative of another photo (e.g., MegaDetector bbox crop), this
  -- points to the original. NULL for original uploads.
  source_photo_id     uuid REFERENCES public.media_files(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_media_observation ON media_files(observation_id);

-- Idempotent column add for existing databases (M03 v1.1)
ALTER TABLE public.media_files ADD COLUMN IF NOT EXISTS source_photo_id uuid REFERENCES public.media_files(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_media_source_photo ON media_files(source_photo_id) WHERE source_photo_id IS NOT NULL;

-- Same FK story as identifications above — needed so PostgREST can
-- embed media_files in observations queries.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'media_files_observation_id_fkey'
      AND conrelid = 'public.media_files'::regclass
  ) THEN
    ALTER TABLE public.media_files
      ADD CONSTRAINT media_files_observation_id_fkey
      FOREIGN KEY (observation_id)
      REFERENCES public.observations(id) ON DELETE CASCADE;
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';

-- ============================================================
-- RLS POLICIES
-- ============================================================

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.identifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.taxa ENABLE ROW LEVEL SECURITY;

-- Users: public read, self-update
DROP POLICY IF EXISTS "users_public_read" ON public.users;
CREATE POLICY "users_public_read" ON public.users FOR SELECT USING (true);
DROP POLICY IF EXISTS "users_self_update" ON public.users;
CREATE POLICY "users_self_update" ON public.users FOR UPDATE
  USING ((SELECT auth.uid()) = id);

-- Taxa: public read
DROP POLICY IF EXISTS "taxa_public_read" ON public.taxa;
CREATE POLICY "taxa_public_read" ON public.taxa FOR SELECT USING (true);

-- Observations: owner full access, public read for synced non-sensitive rows.
-- obscure_level is denormalized onto observations (see trigger below) so the
-- policy can stay single-table and inexpensive.
DROP POLICY IF EXISTS "obs_owner" ON public.observations;
CREATE POLICY "obs_owner" ON public.observations FOR ALL
  USING    ((SELECT auth.uid()) = observer_id)
  -- Explicit WITH CHECK prevents Postgres from falling back to the USING clause
  -- on INSERT/UPDATE, which in complex policy environments can trigger 42P17
  -- infinite recursion when other permissive policies subquery this table.
  WITH CHECK ((SELECT auth.uid()) = observer_id);

-- Credentialed researchers get precise coords on sensitive observations.
-- Same dataset shape, just no obscuration. Admin sets credentialed_researcher
-- after ID verification (no self-serve toggle).
DROP POLICY IF EXISTS "obs_credentialed_read" ON public.observations;
-- Fixed 2026-04-30: replaced correlated subquery with EXISTS (42P17 prevention)
CREATE POLICY "obs_credentialed_read" ON public.observations FOR SELECT
  USING (
    sync_status = 'synced'
    AND EXISTS (
      SELECT 1 FROM public.users
      WHERE id = auth.uid()
        AND credentialed_researcher = true
    )
  );

-- Identifications: tied to observation access
DROP POLICY IF EXISTS "id_owner" ON public.identifications;
-- Fixed 2026-04-30: IN (SELECT id FROM observations ...) → EXISTS to prevent 42P17
-- recursion. The IN subquery re-evaluates RLS on observations during INSERT,
-- causing infinite recursion (42P17). EXISTS breaks the cycle.
CREATE POLICY "id_owner" ON public.identifications FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.observations o
      WHERE o.id = observation_id
        AND (SELECT auth.uid()) = o.observer_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.observations o
      WHERE o.id = observation_id
        AND (SELECT auth.uid()) = o.observer_id
    )
  );

DROP POLICY IF EXISTS "id_public_read" ON public.identifications;
-- Fixed 2026-04-30: IN (SELECT) → EXISTS to prevent 42P17 chain
CREATE POLICY "id_public_read" ON public.identifications FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.observations o
      WHERE o.id = observation_id
        AND o.sync_status = 'synced'
    )
  );

-- Media: same as observations
DROP POLICY IF EXISTS "media_owner" ON public.media_files;
-- Fixed 2026-04-30: same EXISTS fix as id_owner (42P17 recursion prevention)
CREATE POLICY "media_owner" ON public.media_files FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.observations o
      WHERE o.id = observation_id
        AND (SELECT auth.uid()) = o.observer_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.observations o
      WHERE o.id = observation_id
        AND (SELECT auth.uid()) = o.observer_id
    )
  );

DROP POLICY IF EXISTS "media_public_read" ON public.media_files;
-- Fixed 2026-04-30: IN (SELECT) → EXISTS to prevent 42P17 chain
CREATE POLICY "media_public_read" ON public.media_files FOR SELECT
  USING (
    metadata_redacted = false
    AND EXISTS (
      SELECT 1 FROM public.observations o
      WHERE o.id = observation_id
        AND o.sync_status = 'synced'
    )
  );

-- Taxon usage history (taxonomy renames/synonyms bookkeeping). Read
-- gate matches the obs_public_read pattern via correlated EXISTS:
-- a row is readable iff its linked observation is publicly viewable.
-- No write policy → RLS default-deny blocks all client writes; rows
-- are populated by future server-side rename triggers / admin ops.
--
-- Surfaced by Supabase's `rls_disabled_in_public` lint on 2026-04-27;
-- the table predates the table-by-table RLS audit and was missed.
ALTER TABLE public.taxon_usage_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS taxon_usage_history_public_read ON public.taxon_usage_history;
CREATE POLICY taxon_usage_history_public_read ON public.taxon_usage_history FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.observations o
       WHERE o.id = taxon_usage_history.observation_id
         AND o.sync_status = 'synced'
         AND o.obscure_level <> 'full'
    )
  );

-- ============================================================
-- ROLE-LEVEL GRANTS
-- ============================================================
-- Required because we deliberately turned OFF "Automatically expose new
-- tables and functions" when we created the project. PostgREST won't grant
-- anything by default, so anon/authenticated requests get 403 even though
-- RLS is configured correctly. RLS still does the row-level gating; these
-- GRANTs only expose the tables to the API.

-- Schema usage
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- Anonymous: read-only — RLS will gate which rows are actually returned.
GRANT SELECT ON ALL TABLES    IN SCHEMA public TO anon;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO anon;

-- Authenticated: full CRUD — RLS gates rows. Functions need EXECUTE.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES    IN SCHEMA public TO authenticated;
GRANT USAGE,  SELECT                  ON ALL SEQUENCES IN SCHEMA public TO authenticated;
-- Functions: only those nobody has set permissions on yet (a first install).
-- Every other one keeps the permissions it has, so an apply never widens
-- them, not even until a REVOKE further down.
DO $grant_functions_without_acl$
DECLARE r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS fn FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proacl IS NULL
  LOOP
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO authenticated', r.fn);
  END LOOP;
END
$grant_functions_without_acl$;

-- Future tables/sequences/functions inherit the same grants automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT ON TABLES TO anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO authenticated;

-- Service role (trusted backend / Edge Functions) — full access; it bypasses
-- RLS by design and is never exposed to the browser. The block above grants
-- anon/authenticated in bulk but omitted service_role, so any table without
-- a piecemeal per-table grant (kairos_subscriptions, push_subscriptions,
-- observations writes, …) returned "permission denied for table" to cron
-- Edge Functions using the service_role key. Blanket + default privileges so
-- current AND future tables are covered idempotently on every db-apply,
-- instead of relying on someone remembering a per-table grant.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES    IN SCHEMA public TO service_role;
GRANT USAGE,  SELECT                  ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE                         ON ALL FUNCTIONS IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO service_role;

-- Defensive: revoke privileges that Supabase's legacy project init may have
-- granted to anon. None are reachable via PostgREST today, but minimal
-- privilege is a basic hygiene principle. Repeated at the end of this file:
-- here, most tables do not exist yet, and Supabase's default privileges
-- grant ALL on each table created later.
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE INSERT, UPDATE, DELETE          ON ALL TABLES IN SCHEMA public FROM anon;

-- ════════════════════════════════════════════════════════════════════════
-- USERS: NARROW SELECT RIGHT AFTER THE BLANKET GRANTS (guarded)
-- ════════════════════════════════════════════════════════════════════════
-- The blanket grants above give anon and authenticated table-level SELECT on
-- public.users. RLS (users_public_read) admits every row, so columns are the
-- only gate: narrow it here, straight away, so a full read never survives
-- the rest of the apply (or an apply that stops part-way). The column lists
-- are restated at the end of this file ("ANON: USERS COLUMN-LEVEL SELECT"
-- and "AUTHENTICATED: USERS COLUMN-LEVEL SELECT"), where the reasons live;
-- keep all three lists and MY_PUBLIC_COLUMNS (src/lib/my-profile.ts) in step
-- (tests/unit/users-select-explicit.test.ts checks).
--
-- Only columns that already exist are granted (on a fresh database most are
-- added further down; the end-of-file grants cover them).
--
-- Guarded, all or nothing, for authenticated: a signed-in user's own private
-- columns come only from get_my_profile() (defined near the users table, so
-- already current here). When an existing user is found and every column
-- get_my_profile() returns exists, the block first proves, as authenticated
-- for that user, that get_my_profile() returns the row and that the table
-- read the client makes succeeds; then revokes and grants; then checks
-- again under the new grants (get_my_profile(), the client's read, birthday
-- denied, and an UPDATE filtered on id, rolled back, still works without
-- SELECT on the other columns). Any failure raises, the whole block rolls
-- back, and with ON_ERROR_STOP the apply stops before anything else runs,
-- leaving authenticated's access as it was. anon is narrowed first, in its
-- own block. Table-level UPDATE is narrowed further down (column UPDATE
-- grants), so scripts/db-sentinel.sql repeats the live checks, including the
-- notification_prefs UPDATE, against the final grants after the apply.
-- anon first, in its own block, so a guard failure below cannot leave anon
-- with the blanket full read.
DO $narrow_users_select_anon$
DECLARE
  v_public CONSTANT text[] := ARRAY[
    'id', 'username', 'display_name', 'bio', 'avatar_url', 'region_primary',
    'country_code', 'joined_at', 'is_expert', 'expert_taxa', 'credentialed_researcher',
    'karma_total', 'karma_updated_at', 'observation_count', 'species_count',
    'obs_count_7d', 'obs_count_30d', 'last_observation_at', 'follower_count',
    'following_count', 'profile_public', 'profile_privacy', 'gamification_opt_in',
    'hide_from_leaderboards'];
  v_all       text;
  v_anon_cols text;
BEGIN
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum),
         string_agg(quote_ident(attname), ', ' ORDER BY attnum) FILTER (WHERE attname = ANY (v_public))
    INTO v_all, v_anon_cols
    FROM pg_attribute
   WHERE attrelid = 'public.users'::regclass AND attnum > 0 AND NOT attisdropped;
  REVOKE SELECT ON public.users FROM anon;
  EXECUTE format('REVOKE SELECT (%s) ON public.users FROM anon', v_all);
  IF v_anon_cols IS NOT NULL THEN
    EXECUTE format('GRANT SELECT (%s) ON public.users TO anon', v_anon_cols);
  END IF;
END
$narrow_users_select_anon$;

DO $narrow_users_select$
DECLARE
  v_public CONSTANT text[] := ARRAY[
    'id', 'username', 'display_name', 'bio', 'avatar_url', 'region_primary',
    'country_code', 'joined_at', 'is_expert', 'expert_taxa', 'credentialed_researcher',
    'karma_total', 'karma_updated_at', 'observation_count', 'species_count',
    'obs_count_7d', 'obs_count_30d', 'last_observation_at', 'follower_count',
    'following_count', 'profile_public', 'profile_privacy', 'gamification_opt_in',
    'hide_from_leaderboards'];
  v_auth_extra CONSTANT text[] := ARRAY['centroid_geog', 'observer_license'];
  v_all        text;
  v_auth_cols  text;
  v_read_cols  text;
  v_uid        uuid;
  v_check      boolean;
  n            int;
  denied       boolean;
BEGIN
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum),
         string_agg(quote_ident(attname), ', ' ORDER BY attnum) FILTER (WHERE attname = ANY (v_public || v_auth_extra))
    INTO v_all, v_auth_cols
    FROM pg_attribute
   WHERE attrelid = 'public.users'::regclass AND attnum > 0 AND NOT attisdropped;

  SELECT id INTO v_uid FROM public.users ORDER BY created_at LIMIT 1;

  -- Checks run when there is a user and every column the client reads and
  -- get_my_profile() returns exists (always, on a deployed database).
  SELECT bool_and(a.attname IS NOT NULL) INTO v_check
    FROM (SELECT x.name
            FROM pg_proc p, unnest(p.proargnames, p.proargmodes) AS x(name, mode)
           WHERE p.oid = 'public.get_my_profile()'::regprocedure AND x.mode = 't'
          UNION
          SELECT unnest(v_public || ARRAY['birthday', 'notification_prefs'])) c
    LEFT JOIN pg_attribute a
      ON a.attrelid = 'public.users'::regclass AND a.attname = c.name
     AND a.attnum > 0 AND NOT a.attisdropped;
  v_check := v_uid IS NOT NULL AND coalesce(v_check, false);
  v_read_cols := array_to_string(v_public, ', ');

  -- 1. Before: the replacement path works for an existing user.
  IF v_check THEN
    PERFORM set_config('request.jwt.claim.sub', v_uid::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO n FROM public.get_my_profile();
    IF n <> 1 THEN
      RAISE EXCEPTION 'guard: get_my_profile() returned % rows for an existing user before the revoke', n;
    END IF;
    EXECUTE format('SELECT count(*) FROM (SELECT %s FROM public.users WHERE id = $1) s', v_read_cols) INTO n USING v_uid;
    IF n <> 1 THEN
      RAISE EXCEPTION 'guard: the client table read failed before the revoke';
    END IF;
    EXECUTE 'RESET ROLE';
  END IF;

  -- 2. Revoke table-level and every column, then grant the list.
  REVOKE SELECT ON public.users FROM authenticated;
  EXECUTE format('REVOKE SELECT (%s) ON public.users FROM authenticated', v_all);
  IF v_auth_cols IS NOT NULL THEN
    EXECUTE format('GRANT SELECT (%s) ON public.users TO authenticated', v_auth_cols);
  END IF;

  -- 3. After: same checks under the new grants, plus a denial and a write.
  IF v_check THEN
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO n FROM public.get_my_profile() WHERE birthday IS NOT DISTINCT FROM birthday;
    IF n <> 1 THEN
      RAISE EXCEPTION 'guard: get_my_profile() failed after the revoke';
    END IF;
    EXECUTE format('SELECT count(*) FROM (SELECT %s FROM public.users WHERE id = $1) s', v_read_cols) INTO n USING v_uid;
    IF n <> 1 THEN
      RAISE EXCEPTION 'guard: the client table read failed after the revoke';
    END IF;
    denied := false;
    BEGIN
      PERFORM birthday FROM public.users WHERE id = v_uid;
    EXCEPTION WHEN insufficient_privilege THEN denied := true;
    END;
    IF NOT denied THEN
      RAISE EXCEPTION 'guard: authenticated can still read users.birthday';
    END IF;
    BEGIN
      -- As the client does: a literal value (rolled back right after).
      UPDATE public.users SET notification_prefs = '{"guard":true}'::jsonb WHERE id = v_uid;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'guard-rollback';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'guard-rollback' THEN RAISE; END IF;
    END;
    EXECUTE 'RESET ROLE';
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claims', '', true);
  END IF;
END
$narrow_users_select$;

-- ════════════════════════════════════════════════════════════════════════
-- OTHER COLUMN-GATED OBJECTS: NARROW RIGHT AFTER THE BLANKET GRANTS
-- ════════════════════════════════════════════════════════════════════════
-- Same reason as the users block above. db-apply runs this file statement by
-- statement, so the blanket grants above are live until each object's own
-- narrowing further down: for the whole apply, or until the next good one if
-- an apply stops part-way. For these objects RLS admits the rows and the
-- column (or object) grant is the only gate, so they are narrowed here,
-- straight away, to exactly the grants restated further down:
--
--   observations  SELECT  anon, authenticated  -> columns (no precise location)
--   users         UPDATE  authenticated        -> columns (no is_expert,
--                                                 credentialed_researcher, ...)
--   sponsorships  SELECT  anon, authenticated  -> columns (no credential_id)
--   sponsor_pools UPDATE  authenticated        -> status only
--   materialized views without RLS             -> no client privilege
--
-- Each list is the union of the column grants for that object further down
-- (tests/unit/early-narrowing.test.ts keeps them equal; a new late narrowing
-- of a blanket grant needs an entry here or a reason in that test, and no
-- table-level grant further down may re-open what this narrows). Only
-- columns and objects that already exist are touched: on a fresh database
-- most are created further down, with default privileges, and stay open
-- until their late grants; that window only exists on a first install,
-- when those tables are still empty. Every re-apply (production) is
-- narrowed here.
DO $narrow_column_gated$
DECLARE
  v_obs_select CONSTANT text[] := ARRAY[
    'id', 'observer_id', 'observed_at', 'location_obscured', 'location_public',
    'accuracy_m', 'altitude_m', 'location_source', 'state_province',
    'municipality', 'primary_taxon_id', 'obscure_level', 'habitat',
    'weather', 'notes', 'individual_count', 'evidence_type', 'content_sensitive',
    'license', 'moon_phase', 'moon_illumination', 'photoperiod_hours',
    'temp_celsius', 'precipitation_24h_mm', 'precipitation_7d_mm',
    'days_since_rain', 'post_rain_flag', 'weather_tag', 'ndvi_value',
    'phenological_season', 'fire_proximity_km', 'captured_at', 'device_make',
    'device_model', 'gps_direction_deg', 'media_quality_score', 'sync_status',
    'app_version', 'device_os', 'created_at', 'updated_at', 'review_requested',
    'establishment_means', 'hidden', 'hidden_reason', 'hidden_at', 'hidden_by',
    'last_material_edit_at', 'project_id', 'place_id',
    'identification_status', 'is_range_extension', 'life_stage', 'vital_status'];
  v_users_update CONSTANT text[] := ARRAY[
    'username', 'display_name', 'bio', 'avatar_url', 'region_primary',
    'preferred_lang', 'observer_license', 'profile_public', 'gamification_opt_in',
    'streak_digest_opt_in', 'profile_privacy', 'dismissed_privacy_intro_at',
    'expert_taxa', 'country_code', 'country_code_source', 'hide_from_leaderboards',
    'timezone', 'surprises_opt_in', 'birthday', 'notification_prefs',
    'onboarding_completed_at', 'last_observation_defaults'];
  v_sponsorships_select CONSTANT text[] := ARRAY[
    'id', 'sponsor_id', 'beneficiary_id', 'provider', 'monthly_call_cap',
    'priority', 'status', 'paused_reason', 'paused_at', 'beneficiary_public',
    'sponsor_public', 'created_at', 'updated_at'];
  v_sponsor_pools_update CONSTANT text[] := ARRAY[
    'status'];
  v_media_select CONSTANT text[] := ARRAY[
    'id', 'observation_id', 'media_type', 'url', 'thumbnail_url',
    'original_filename', 'mime_type', 'file_size_bytes', 'duration_s',
    'sample_rate_hz', 'resolution_px', 'exif_data', 'gps_alt', 'captured_at',
    'device_make', 'device_model', 'gps_direction_deg', 'metadata_redacted',
    'sort_order', 'is_primary', 'source_photo_id', 'created_at', 'deleted_at'];
  v_sponsor_pools_insert CONSTANT text[] := ARRAY[
    'sponsor_id', 'credential_id', 'total_cap', 'preferred_model', 'daily_user_cap', 'monthly_reset'];
  -- Same privilege the late block revokes: SELECT on the two MVs, ALL on the
  -- percentile pair.
  v_no_client_select CONSTANT text[] := ARRAY[
    'mv_user_observation_counts', 'mv_recent_species'];
  v_no_client_all CONSTANT text[] := ARRAY[
    'user_metrics_percentile', 'user_metrics_percentile_state'];
  r record;
  v_all text;
  v_keep text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('observations',  'SELECT', 'anon, authenticated', v_obs_select),
      ('users',         'UPDATE', 'authenticated',       v_users_update),
      ('sponsorships',  'SELECT', 'anon, authenticated', v_sponsorships_select),
      ('media_files',   'SELECT', 'anon, authenticated', v_media_select),
      ('sponsor_pools', 'UPDATE', 'authenticated',       v_sponsor_pools_update),
      ('sponsor_pools', 'INSERT', 'authenticated',       v_sponsor_pools_insert)
    ) AS t(tbl, priv, roles, cols)
  LOOP
    CONTINUE WHEN to_regclass('public.' || r.tbl) IS NULL;
    SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum),
           string_agg(quote_ident(attname), ', ' ORDER BY attnum) FILTER (WHERE attname = ANY (r.cols))
      INTO v_all, v_keep
      FROM pg_attribute
     WHERE attrelid = ('public.' || r.tbl)::regclass AND attnum > 0 AND NOT attisdropped;
    EXECUTE format('REVOKE %s ON public.%I FROM %s', r.priv, r.tbl, r.roles);
    EXECUTE format('REVOKE %s (%s) ON public.%I FROM %s', r.priv, v_all, r.tbl, r.roles);
    IF v_keep IS NOT NULL THEN
      EXECUTE format('GRANT %s (%s) ON public.%I TO %s', r.priv, v_keep, r.tbl, r.roles);
    END IF;
  END LOOP;

  FOR r IN SELECT c.oid::regclass AS rel,
                  CASE WHEN c.relname = ANY (v_no_client_all) THEN 'ALL' ELSE 'SELECT' END AS priv
             FROM pg_catalog.pg_class c
            WHERE c.relnamespace = 'public'::regnamespace
              AND c.relname = ANY (v_no_client_select || v_no_client_all) LOOP
    EXECUTE format('REVOKE %s ON %s FROM PUBLIC, anon, authenticated', r.priv, r.rel);
  END LOOP;
END
$narrow_column_gated$;

-- ============================================================
-- HELPER FUNCTIONS
-- ============================================================

-- Obscure a point to a grid cell
CREATE OR REPLACE FUNCTION public.obscure_point(
  pt geometry,
  cell_size_deg numeric DEFAULT 0.2
)
RETURNS geometry
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ST_SetSRID(
    ST_MakePoint(
      round(ST_X(pt) / cell_size_deg) * cell_size_deg,
      round(ST_Y(pt) / cell_size_deg) * cell_size_deg
    ),
    4326
  );
$$;

-- ── One public point per observation ─────────────────────────────────────
-- Every public read of an observation's position goes through one rule:
--   none   → the point itself (the observer chose to publish it)
--   5km    → snapped to a 5/111° grid      (~5 km)
--   0.1deg → snapped to a 0.1° grid        (~11 km)
--   0.2deg → snapped to a 0.2° grid        (~22 km)
--   full   → no public point at all
-- Strictness, most to least: full > 0.2deg > 0.1deg > 5km > none. The
-- level an observation carries is the strictest of what its observer (or
-- an admin) asked for and what its taxon requires; see
-- observation_location_privacy() below.

CREATE OR REPLACE FUNCTION public.obscure_rank(p_level text)
RETURNS int
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT CASE p_level
    WHEN 'full'   THEN 4
    WHEN '0.2deg' THEN 3
    WHEN '0.1deg' THEN 2
    WHEN '5km'    THEN 1
    WHEN 'none'   THEN 0
    ELSE 0
  END;
$$;

CREATE OR REPLACE FUNCTION public.strictest_obscure_level(p_a text, p_b text)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT CASE WHEN public.obscure_rank(coalesce(p_a, 'none')) >= public.obscure_rank(coalesce(p_b, 'none'))
              THEN coalesce(p_a, 'none') ELSE coalesce(p_b, 'none') END;
$$;

-- Grid size in degrees of a coarsening level; NULL for none and full.
CREATE OR REPLACE FUNCTION public.obscure_cell_deg(p_level text)
RETURNS numeric
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT CASE p_level
    WHEN '0.2deg' THEN 0.2
    WHEN '0.1deg' THEN 0.1
    WHEN '5km'    THEN 5.0 / 111.0
  END;
$$;

-- ── Sensitive species: mapping, the official list and name matching ──
-- Defined here, ahead of sync_primary_identification(), which reads them.
-- The triggers that apply them to taxa, and the list's rows, are in the
-- SENSITIVE SPECIES section near the end of the file.

-- Strictness of a NOM-059 category: E > P > A > Pr.
CREATE OR REPLACE FUNCTION public.nom059_rank(p_category text)
RETURNS int
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT CASE p_category WHEN 'E' THEN 4 WHEN 'P' THEN 3 WHEN 'A' THEN 2 WHEN 'Pr' THEN 1 ELSE 0 END;
$$;

CREATE OR REPLACE FUNCTION public.strictest_nom059(p_a text, p_b text)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT CASE WHEN public.nom059_rank(p_a) >= public.nom059_rank(p_b) THEN p_a ELSE p_b END;
$$;

-- The level a taxon's status and family call for (the strictest that
-- applies):
--   NOM-059 E (probably extinct in the wild)        → full (no public point)
--   NOM-059 P (endangered) or A (threatened)         → 0.2deg
--   NOM-059 Pr (subject to special protection)       → 0.1deg
--   CITES Appendix I                                 → 0.2deg
--   IUCN CR, EN or VU                                → 0.2deg
--   family Cactaceae or Orchidaceae, listed or not   → 0.2deg
CREATE OR REPLACE FUNCTION public.taxon_obscure_level_for(
  p_nom059 text, p_cites text, p_iucn text, p_family text)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT public.strictest_obscure_level(
    public.strictest_obscure_level(
      CASE p_nom059 WHEN 'E' THEN 'full' WHEN 'P' THEN '0.2deg' WHEN 'A' THEN '0.2deg'
                    WHEN 'Pr' THEN '0.1deg' ELSE 'none' END,
      CASE WHEN p_cites = 'I' THEN '0.2deg' ELSE 'none' END),
    public.strictest_obscure_level(
      CASE WHEN p_iucn IN ('CR', 'EN', 'VU') THEN '0.2deg' ELSE 'none' END,
      CASE WHEN lower(btrim(p_family)) IN ('cactaceae', 'orchidaceae') THEN '0.2deg' ELSE 'none' END));
$$;

-- The comparable form of a scientific name: genus, epithet and (when
-- present) the infraspecific epithet, lowercased, without rank markers,
-- parenthesised subgenera or authors. 'Canis lupus subsp. baileyi',
-- 'Canis lupus baileyi Nelson & Goldman, 1929' → 'canis lupus baileyi';
-- 'Ara macao (Linnaeus, 1758)' → 'ara macao'. NULL below species rank.
CREATE OR REPLACE FUNCTION public.taxon_name_key(p_name text)
RETURNS text
LANGUAGE plpgsql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_out        text[] := '{}';
  v_after_rank boolean := false;
  w            text;
BEGIN
  IF p_name IS NULL THEN
    RETURN NULL;
  END IF;
  FOREACH w IN ARRAY regexp_split_to_array(btrim(regexp_replace(p_name, '\([^)]*\)|×', ' ', 'g')), '\s+') LOOP
    CONTINUE WHEN w = '';
    IF cardinality(v_out) >= 2 AND lower(w) IN ('subsp.', 'ssp.', 'var.', 'f.', 'forma', 'subvar.') THEN
      v_after_rank := true;
      CONTINUE;
    END IF;
    IF cardinality(v_out) = 0 THEN
      EXIT WHEN w !~ '^[A-Za-z][a-z-]+$';
    ELSIF v_after_rank THEN
      EXIT WHEN w !~ '^[A-Za-z][a-z-]+$';
    ELSE
      EXIT WHEN w !~ '^[a-z][a-z-]*$';
    END IF;
    v_out := v_out || lower(w);
    v_after_rank := false;
    EXIT WHEN cardinality(v_out) = 3;
  END LOOP;
  RETURN CASE WHEN cardinality(v_out) >= 2 THEN array_to_string(v_out, ' ') END;
END;
$$;

-- The official list of species at risk, one row per listing, as published
-- (see the CSV header for the source, its date and the GBIF match). names
-- holds the names a taxon can be matched by; name_keys their
-- taxon_name_key(). A listing matches a taxon by name at its own rank
-- (a subspecies listing does not make the whole species sensitive) or by
-- the GBIF accepted usage key.
CREATE TABLE IF NOT EXISTS public.nom059_species (
  source      text    NOT NULL,
  listed_name text    NOT NULL,
  category    text    NOT NULL CHECK (category IN ('E', 'P', 'A', 'Pr')),
  gbif_key    integer,
  names       text[]  NOT NULL DEFAULT '{}',
  name_keys   text[]  NOT NULL DEFAULT '{}',
  PRIMARY KEY (source, listed_name)
);
CREATE INDEX IF NOT EXISTS nom059_species_name_keys_idx ON public.nom059_species USING gin (name_keys);
CREATE INDEX IF NOT EXISTS nom059_species_gbif_key_idx ON public.nom059_species (gbif_key);

ALTER TABLE public.nom059_species ENABLE ROW LEVEL SECURITY;
-- An official public list: anyone may read it, nobody but the schema
-- writes it (client write grants are revoked in the SENSITIVE SPECIES
-- section, after the blanket table grants).
DROP POLICY IF EXISTS nom059_species_public_read ON public.nom059_species;
CREATE POLICY nom059_species_public_read ON public.nom059_species FOR SELECT USING (true);

-- The strictest category listed for a taxon, from its names and its GBIF key.
CREATE OR REPLACE FUNCTION public.nom059_category_for(p_names text[], p_gbif_key integer)
RETURNS text
LANGUAGE sql STABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT s.category
    FROM public.nom059_species s
   WHERE s.name_keys && ARRAY(SELECT k FROM unnest(p_names) n, public.taxon_name_key(n) k WHERE k IS NOT NULL)
      OR (p_gbif_key IS NOT NULL AND s.gbif_key = p_gbif_key)
   ORDER BY public.nom059_rank(s.category) DESC
   LIMIT 1;
$$;

-- The public point of a position at a level (NULL for full).
CREATE OR REPLACE FUNCTION public.public_point(p_level text, p_location geography)
RETURNS geography
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT CASE
    WHEN p_location IS NULL OR p_level = 'full' THEN NULL
    WHEN public.obscure_cell_deg(p_level) IS NULL THEN p_location
    ELSE public.obscure_point(p_location::geometry, public.obscure_cell_deg(p_level))::geography
  END;
$$;

-- Everything the public point says about where the observation is: the
-- point itself for none, the grid cell around the snapped point for a
-- coarsening level (the true point lies inside it), NULL for full. A
-- place or project may be linked to an obscured observation only if it
-- covers this whole cell, so the link reveals nothing finer.
CREATE OR REPLACE FUNCTION public.public_cell(p_level text, p_location geography)
RETURNS geography
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT CASE
    WHEN p_location IS NULL OR p_level = 'full' THEN NULL
    WHEN public.obscure_cell_deg(p_level) IS NULL THEN p_location
    ELSE ST_MakeEnvelope(
           ST_X(pp) - public.obscure_cell_deg(p_level) / 2, ST_Y(pp) - public.obscure_cell_deg(p_level) / 2,
           ST_X(pp) + public.obscure_cell_deg(p_level) / 2, ST_Y(pp) + public.obscure_cell_deg(p_level) / 2,
           4326)::geography
  END
  FROM (SELECT public.public_point(p_level, p_location)::geometry AS pp) x;
$$;

-- Update observation count on user
CREATE OR REPLACE FUNCTION public.update_user_obs_count()
RETURNS trigger AS $$
BEGIN
  UPDATE public.users
  SET observation_count = (
    SELECT COUNT(*) FROM public.observations
    WHERE observer_id = NEW.observer_id AND sync_status = 'synced'
  ),
  updated_at = now()
  WHERE id = NEW.observer_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS update_obs_count_trigger ON public.observations;
CREATE TRIGGER update_obs_count_trigger
  AFTER INSERT OR UPDATE OF sync_status ON public.observations
  FOR EACH ROW
  WHEN (NEW.sync_status = 'synced')
  EXECUTE FUNCTION public.update_user_obs_count();

-- Auto-resolve taxon_id from scientific_name when an identification is
-- inserted without an explicit taxon_id. This ensures the profile_pokedex
-- view (which JOINs on taxa) can find the row.
CREATE OR REPLACE FUNCTION public.resolve_identification_taxon()
RETURNS trigger AS $$
BEGIN
  IF NEW.taxon_id IS NULL AND NEW.scientific_name IS NOT NULL THEN
    SELECT id INTO NEW.taxon_id
    FROM public.taxa
    WHERE scientific_name = NEW.scientific_name
    LIMIT 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS resolve_id_taxon_trigger ON public.identifications;
CREATE TRIGGER resolve_id_taxon_trigger
  BEFORE INSERT OR UPDATE OF scientific_name ON public.identifications
  FOR EACH ROW
  EXECUTE FUNCTION public.resolve_identification_taxon();

-- Backfill: resolve taxon_id for existing identifications that were inserted
-- before the resolve_id_taxon_trigger existed.
UPDATE public.identifications i
SET taxon_id = t.id
FROM public.taxa t
WHERE i.taxon_id IS NULL
  AND i.scientific_name IS NOT NULL
  AND t.scientific_name = i.scientific_name;

-- Keep observations.primary_taxon_id / obscure_level / location_obscured
-- in sync with the primary identification. Runs whenever an identification
-- row is flagged is_primary = true.
CREATE OR REPLACE FUNCTION public.sync_primary_identification()
RETURNS trigger AS $$
DECLARE
  v_taxon_id      uuid;
BEGIN
  IF NOT NEW.is_primary THEN
    RETURN NEW;
  END IF;

  -- Resolve taxon_id: use the explicit value if present, otherwise look up
  -- by scientific_name. This handles Edge Function / client inserts that
  -- supply scientific_name but not taxon_id (identify EF, sync.ts client).
  -- Without this fallback, observations.primary_taxon_id stays NULL and
  -- the /explore/species/ grid shows no species. See issue #475.
  v_taxon_id := NEW.taxon_id;
  IF v_taxon_id IS NULL AND NEW.scientific_name IS NOT NULL THEN
    SELECT id INTO v_taxon_id
    FROM public.taxa
    WHERE scientific_name = NEW.scientific_name
    LIMIT 1;
  END IF;

  -- A name on the official list of species at risk that has no taxa row
  -- yet gets one, so the observation takes the listed level now instead
  -- of when some later job creates the taxon. Only plain names (genus,
  -- epithet, optional infraspecific epithet) qualify.
  IF v_taxon_id IS NULL
     AND NEW.scientific_name ~ '^[A-Z][a-z-]+ [a-z-]+( (subsp\.|var\.|f\.) [a-z-]+| [a-z-]+)?$'
     AND public.nom059_category_for(ARRAY[NEW.scientific_name], NULL) IS NOT NULL THEN
    INSERT INTO public.taxa (scientific_name, canonical_name, taxon_rank)
    VALUES (NEW.scientific_name, NEW.scientific_name,
            CASE WHEN NEW.scientific_name ~ ' var\. ' THEN 'variety'
                 WHEN NEW.scientific_name ~ ' f\. ' THEN 'form'
                 WHEN NEW.scientific_name ~ '^\S+ \S+ ' THEN 'subspecies'
                 ELSE 'species' END)
    ON CONFLICT (scientific_name) DO NOTHING
    RETURNING id INTO v_taxon_id;
    IF v_taxon_id IS NULL THEN
      SELECT id INTO v_taxon_id FROM public.taxa WHERE scientific_name = NEW.scientific_name;
    END IF;
  END IF;

  -- Only the taxon moves here. The level and the public point follow from
  -- it in observation_location_privacy() (BEFORE UPDATE OF
  -- primary_taxon_id), which keeps the observer's own choice when it is
  -- stricter than the taxon's.
  UPDATE public.observations
  SET primary_taxon_id = v_taxon_id,
      updated_at = now()
  WHERE id = NEW.observation_id;

  -- Also patch the identification row so taxon_id is persisted for future
  -- trigger runs (e.g. if is_primary flips again on the same row).
  IF v_taxon_id IS NOT NULL AND NEW.taxon_id IS NULL THEN
    UPDATE public.identifications
    SET taxon_id = v_taxon_id
    WHERE id = NEW.id;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS sync_primary_id_trigger ON public.identifications;
CREATE TRIGGER sync_primary_id_trigger
  AFTER INSERT OR UPDATE OF is_primary, taxon_id ON public.identifications
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_primary_identification();

-- ── observation_location_privacy: the level and the public point ────────
-- The one place an observation's obscure_level and location_obscured are
-- decided, on every insert and on any change to its position, its taxon or
-- a requested level:
--   requested := the value a writer put in obscure_level (or in
--                obscure_level_requested), kept when nobody changed it
--   level     := strictest(requested, the taxon's level)
--   obscured  := public_point(level, location) for a coarsening level,
--                NULL for none (the point is public) and full (no point)
-- The trigger's name sorts first on purpose: BEFORE triggers fire in name
-- order, and the place and project assignment triggers read the level
-- set here.
CREATE OR REPLACE FUNCTION public.observation_location_privacy()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_taxon_level text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.obscure_level_requested := coalesce(NEW.obscure_level_requested, NEW.obscure_level, 'none');
  ELSIF NEW.obscure_level IS DISTINCT FROM OLD.obscure_level THEN
    NEW.obscure_level_requested := coalesce(NEW.obscure_level, 'none');
  ELSE
    NEW.obscure_level_requested := coalesce(NEW.obscure_level_requested, OLD.obscure_level_requested, OLD.obscure_level, 'none');
  END IF;

  SELECT t.obscure_level INTO v_taxon_level FROM public.taxa t WHERE t.id = NEW.primary_taxon_id;
  NEW.obscure_level := public.strictest_obscure_level(NEW.obscure_level_requested, v_taxon_level);
  NEW.location_obscured := CASE
    WHEN public.obscure_cell_deg(NEW.obscure_level) IS NULL THEN NULL
    ELSE public.public_point(NEW.obscure_level, NEW.location)
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a_observation_location_privacy_trigger ON public.observations;
CREATE TRIGGER a_observation_location_privacy_trigger
  BEFORE INSERT OR UPDATE OF location, obscure_level, obscure_level_requested, primary_taxon_id, location_obscured
  ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.observation_location_privacy();

-- Only one primary identification per observation.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_primary_id_per_obs
  ON public.identifications(observation_id)
  WHERE is_primary = true;

-- ============================================================
-- BADGES + USER_BADGES (v0.5 — module 08)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.badges (
  key            text PRIMARY KEY,
  name_es        text NOT NULL,
  name_en        text NOT NULL,
  description_es text NOT NULL,
  description_en text NOT NULL,
  category       text NOT NULL CHECK (category IN
                 ('discovery','mastery','contribution','community','governance')),
  tier           text NOT NULL DEFAULT 'bronze'
                 CHECK (tier IN ('bronze','silver','gold','platinum')),
  art_url        text,
  rule_json      jsonb NOT NULL,
  retired_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.user_badges (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id        uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  badge_key      text NOT NULL REFERENCES public.badges(key),
  awarded_at     timestamptz NOT NULL DEFAULT now(),
  trigger_obs_id uuid REFERENCES public.observations(id) ON DELETE SET NULL,
  revoked_at     timestamptz,
  revoke_reason  text,
  CONSTRAINT uniq_user_badge UNIQUE (user_id, badge_key)
);

CREATE INDEX IF NOT EXISTS idx_user_badges_user ON user_badges(user_id, awarded_at DESC);

ALTER TABLE public.badges      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_badges ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS badges_public_read ON public.badges;
CREATE POLICY badges_public_read ON public.badges FOR SELECT USING (true);

DROP POLICY IF EXISTS user_badges_self_read ON public.user_badges;
CREATE POLICY user_badges_self_read ON public.user_badges FOR SELECT
  USING ((SELECT auth.uid()) = user_id);

-- Anti-sybil: a user cannot validate their own observation's identification.
-- Implemented as a BEFORE INSERT/UPDATE trigger because CHECK constraints
-- can't reference other tables.
CREATE OR REPLACE FUNCTION public.prevent_self_validation()
RETURNS trigger AS $$
DECLARE
  observer_id uuid;
BEGIN
  IF NEW.validated_by IS NULL THEN RETURN NEW; END IF;
  SELECT o.observer_id INTO observer_id FROM public.observations o WHERE o.id = NEW.observation_id;
  IF observer_id = NEW.validated_by THEN
    RAISE EXCEPTION 'A user cannot validate their own observation (anti-sybil rule)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS prevent_self_validation_trigger ON public.identifications;
CREATE TRIGGER prevent_self_validation_trigger
  BEFORE INSERT OR UPDATE OF validated_by ON public.identifications
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_self_validation();

-- Quality gate: observations with confidence < 0.4 cannot be marked
-- research-grade. Enforced at the identification level.
CREATE OR REPLACE FUNCTION public.enforce_research_grade_quality()
RETURNS trigger AS $$
BEGIN
  IF NEW.is_research_grade = true AND COALESCE(NEW.confidence, 0) < 0.4 THEN
    RAISE EXCEPTION 'Cannot mark research-grade with confidence < 0.4';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS enforce_rg_quality_trigger ON public.identifications;
CREATE TRIGGER enforce_rg_quality_trigger
  BEFORE INSERT OR UPDATE OF is_research_grade ON public.identifications
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_research_grade_quality();

-- Who decides a vote. A signed-in client (the observer through id_owner, a
-- validator through id_validator_*) may record only its own vote:
--   * validated_by is the caller or nothing; validated_at is the server's
--     clock;
--   * research grade is never set or cleared by a client, and the taxon of
--     a research-grade row is not changed under it;
--   * another user's vote is neither changed nor deleted (id_owner is FOR
--     ALL over the observer's observation), and a validator's own vote is
--     not moved to another observation or made primary.
-- The validation path itself (recompute_consensus, upsert_primary_
-- identification and delete_photo_atomic are SECURITY DEFINER; the Edge
-- Functions run as service_role; FK cascades run as the table owner) does
-- not run as a client role and is left alone, so consensus and the
-- research-grade floor are unchanged. Not SECURITY DEFINER on purpose:
-- current_user is what tells the two apart.
CREATE OR REPLACE FUNCTION public.identifications_validation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.validated_by IS NOT NULL AND OLD.validated_by IS DISTINCT FROM v_uid THEN
      RAISE EXCEPTION 'identifications: another user''s vote cannot be removed'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.validated_by IS NOT NULL AND NEW.validated_by IS DISTINCT FROM v_uid THEN
      RAISE EXCEPTION 'identifications: validated_by must be the caller'
        USING ERRCODE = '42501';
    END IF;
    IF coalesce(NEW.is_research_grade, false) THEN
      RAISE EXCEPTION 'identifications: research grade is set by consensus only'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.validated_at IS NOT NULL THEN
      NEW.validated_at := now();
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.validated_by IS NOT NULL AND OLD.validated_by IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'identifications: another user''s vote cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.validated_by IS DISTINCT FROM OLD.validated_by
     AND NOT (NEW.validated_by = v_uid
              OR (NEW.validated_by IS NULL AND OLD.validated_by = v_uid)) THEN
    RAISE EXCEPTION 'identifications: validated_by must be the caller'
      USING ERRCODE = '42501';
  END IF;
  IF OLD.validated_by IS NOT NULL
     AND (NEW.observation_id IS DISTINCT FROM OLD.observation_id
          OR NEW.is_primary IS DISTINCT FROM OLD.is_primary) THEN
    RAISE EXCEPTION 'identifications: a vote stays on its observation and is never primary'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.is_research_grade IS DISTINCT FROM OLD.is_research_grade THEN
    RAISE EXCEPTION 'identifications: research grade is set by consensus only'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(OLD.is_research_grade, false)
     AND (NEW.taxon_id IS DISTINCT FROM OLD.taxon_id
          OR NEW.scientific_name IS DISTINCT FROM OLD.scientific_name
          OR NEW.observation_id IS DISTINCT FROM OLD.observation_id) THEN
    RAISE EXCEPTION 'identifications: a research-grade identification keeps its taxon'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.validated_at IS DISTINCT FROM OLD.validated_at THEN
    NEW.validated_at := CASE WHEN NEW.validated_at IS NULL THEN NULL ELSE now() END;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS identifications_validation_guard ON public.identifications;
CREATE TRIGGER identifications_validation_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.identifications
  FOR EACH ROW
  EXECUTE FUNCTION public.identifications_validation_guard();

-- ============================================================
-- STREAKS (v1.0 — module 08)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.user_streaks (
  user_id             uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  current_days        integer NOT NULL DEFAULT 0,
  longest_days        integer NOT NULL DEFAULT 0,
  last_qualifying_day date,
  grace_used_at       timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_streaks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS streaks_self_read ON public.user_streaks;
CREATE POLICY streaks_self_read ON public.user_streaks FOR SELECT
  USING ((SELECT auth.uid()) = user_id);

-- ============================================================
-- BIOBLITZ EVENTS (v1.0 — module 08)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.events (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  slug            text UNIQUE NOT NULL,
  name            text NOT NULL,
  description_md  text,
  organiser_id    uuid REFERENCES public.users(id) ON DELETE SET NULL,
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  region_geojson  geography(Polygon, 4326) NOT NULL,
  kind            text NOT NULL DEFAULT 'bioblitz'
                  CHECK (kind IN ('bioblitz','survey','challenge')),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_events_time   ON events(starts_at, ends_at);
CREATE INDEX IF NOT EXISTS idx_events_region ON events USING GIST(region_geojson);

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS events_public_read ON public.events;
CREATE POLICY events_public_read ON public.events FOR SELECT USING (true);

-- ============================================================
-- SOCIAL: follows + comments + watchlists (v1.0 — module 08)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.follows (
  follower_id  uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  followee_id  uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_id, followee_id),
  CHECK (follower_id <> followee_id)
);

ALTER TABLE public.follows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS follows_self_manage ON public.follows;
CREATE POLICY follows_self_manage ON public.follows FOR ALL
  USING ((SELECT auth.uid()) = follower_id);

CREATE TABLE IF NOT EXISTS public.observation_comments (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  observation_id  uuid NOT NULL REFERENCES public.observations(id) ON DELETE CASCADE,
  author_id       uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  body            text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  helpful_count   integer NOT NULL DEFAULT 0,
  parent_id       uuid REFERENCES public.observation_comments(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  edited_at       timestamptz,
  deleted_at      timestamptz
);
CREATE INDEX IF NOT EXISTS idx_comments_obs ON observation_comments(observation_id, created_at);

ALTER TABLE public.observation_comments ENABLE ROW LEVEL SECURITY;

-- Whether the caller may comment on or react to an observation, or to one
-- of its photos or identifications, or reply to one of its comments: the
-- observer always may; anyone else only on an observation they can see
-- (synced, not hidden, not fully obscured unless they collaborate,
-- observations facet open to them) and when neither has blocked the other.
-- A reply also needs no block either way with the comment's author. SECURITY DEFINER because blocks and
-- private rows are not readable by the caller; it answers only for
-- auth.uid(), which a refused write would tell them anyway. plpgsql so the
-- body (hidden, blocks, is_collaborator_of come later in this file) is
-- resolved when called.
CREATE OR REPLACE FUNCTION public.may_interact_with(p_target text, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_me     uuid := auth.uid();
  v_obs    uuid;
  v_author uuid;
  o        record;
BEGIN
  IF v_me IS NULL OR p_id IS NULL THEN RETURN false; END IF;
  IF p_target = 'comment' THEN
    SELECT c.observation_id, c.author_id INTO v_obs, v_author
      FROM public.observation_comments c WHERE c.id = p_id;
    IF v_author IS DISTINCT FROM v_me AND EXISTS (
      SELECT 1 FROM public.blocks b
       WHERE (b.blocker_id = v_author AND b.blocked_id = v_me)
          OR (b.blocker_id = v_me AND b.blocked_id = v_author)
    ) THEN
      RETURN false;
    END IF;
  ELSE
    v_obs := CASE p_target
      WHEN 'observation'    THEN p_id
      WHEN 'media'          THEN (SELECT m.observation_id FROM public.media_files m WHERE m.id = p_id)
      WHEN 'identification' THEN (SELECT i.observation_id FROM public.identifications i WHERE i.id = p_id)
    END;
  END IF;
  SELECT observer_id, hidden, sync_status, obscure_level INTO o
    FROM public.observations WHERE id = v_obs;
  IF NOT FOUND THEN RETURN false; END IF;
  IF o.observer_id = v_me THEN RETURN true; END IF;
  RETURN o.hidden = false
     AND o.sync_status = 'synced'
     AND (
       (o.obscure_level <> 'full' AND public.can_see_facet(o.observer_id, 'observations', v_me))
       OR public.is_collaborator_of(v_me, o.observer_id)
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.blocks b
        WHERE (b.blocker_id = o.observer_id AND b.blocked_id = v_me)
           OR (b.blocker_id = v_me AND b.blocked_id = o.observer_id)
     );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.may_interact_with(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.may_interact_with(text, uuid) TO authenticated;

DROP POLICY IF EXISTS comments_authenticated_insert ON public.observation_comments;
CREATE POLICY comments_authenticated_insert ON public.observation_comments FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = author_id
    AND public.may_interact_with('observation', observation_id)
    AND (parent_id IS NULL OR public.may_interact_with('comment', parent_id))
  );

DROP POLICY IF EXISTS comments_self_update ON public.observation_comments;
CREATE POLICY comments_self_update ON public.observation_comments FOR UPDATE
  USING ((SELECT auth.uid()) = author_id);

DROP POLICY IF EXISTS comments_public_read ON public.observation_comments;
-- Fixed 2026-04-30: IN (SELECT) → EXISTS to prevent 42P17 chain
CREATE POLICY comments_public_read ON public.observation_comments FOR SELECT
  USING (
    deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.observations o
      WHERE o.id = observation_id
        AND o.sync_status = 'synced'
    )
  );

CREATE TABLE IF NOT EXISTS public.watchlists (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id       uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  taxon_id      uuid REFERENCES public.taxa(id) ON DELETE CASCADE,
  scientific_name text,                       -- denorm fallback when taxon not linked
  radius_km     integer DEFAULT 50 CHECK (radius_km BETWEEN 1 AND 500),
  digest_only   boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (taxon_id IS NOT NULL OR scientific_name IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_watchlists_user ON watchlists(user_id);

ALTER TABLE public.watchlists ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS watchlists_self ON public.watchlists;
CREATE POLICY watchlists_self ON public.watchlists FOR ALL
  USING ((SELECT auth.uid()) = user_id);

-- ============================================================
-- BADGE PREDICATES (v0.5 — called from award-badges Edge Function)
-- ============================================================
CREATE OR REPLACE FUNCTION public.badge_eligible_kingdom_first(p_kingdom text)
RETURNS SETOF uuid AS $$
  SELECT DISTINCT o.observer_id
  FROM public.observations o
  JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary
  JOIN public.taxa t ON t.id = i.taxon_id
  WHERE o.sync_status = 'synced' AND t.kingdom = p_kingdom;
$$ LANGUAGE sql STABLE SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.badge_eligible_rg_count(
  p_kingdom text DEFAULT NULL, p_class text DEFAULT NULL, p_threshold integer DEFAULT 10
)
RETURNS SETOF uuid AS $$
  SELECT o.observer_id
  FROM public.observations o
  JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary AND i.is_research_grade
  JOIN public.taxa t ON t.id = i.taxon_id
  WHERE o.sync_status = 'synced'
    AND (p_kingdom IS NULL OR t.kingdom = p_kingdom)
    AND (p_class   IS NULL OR t.class   = p_class)
  GROUP BY o.observer_id
  HAVING count(*) >= p_threshold;
$$ LANGUAGE sql STABLE SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.badge_eligible_species_count(p_threshold integer)
RETURNS SETOF uuid AS $$
  SELECT o.observer_id
  FROM public.observations o
  JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary
  WHERE o.sync_status = 'synced' AND i.taxon_id IS NOT NULL
  GROUP BY o.observer_id
  HAVING count(DISTINCT i.taxon_id) >= p_threshold;
$$ LANGUAGE sql STABLE SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.badge_eligible_kingdom_diversity(p_min integer)
RETURNS SETOF uuid AS $$
  WITH per_kingdom AS (
    SELECT o.observer_id, t.kingdom, count(*) AS n
    FROM public.observations o
    JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary
    JOIN public.taxa t ON t.id = i.taxon_id
    WHERE o.sync_status = 'synced' AND t.kingdom IN ('Plantae','Animalia','Fungi')
    GROUP BY o.observer_id, t.kingdom
  )
  SELECT observer_id
  FROM per_kingdom
  WHERE n >= p_min
  GROUP BY observer_id
  HAVING count(DISTINCT kingdom) >= 3;
$$ LANGUAGE sql STABLE SECURITY DEFINER;

-- Permission for the service role to invoke
GRANT EXECUTE ON FUNCTION public.badge_eligible_kingdom_first(text)            TO service_role;
GRANT EXECUTE ON FUNCTION public.badge_eligible_rg_count(text,text,integer)    TO service_role;
GRANT EXECUTE ON FUNCTION public.badge_eligible_species_count(integer)         TO service_role;
GRANT EXECUTE ON FUNCTION public.badge_eligible_kingdom_diversity(integer)     TO service_role;

-- ─────────────────────────────────────────────────────────────────────
-- Streak / diversity / easter-egg predicates (#701)
-- ─────────────────────────────────────────────────────────────────────
-- All return SETOF uuid — list of users currently eligible. The award-badges
-- Edge Function diffs against user_badges and inserts new rows.
CREATE OR REPLACE FUNCTION public.badge_eligible_streak(p_min integer)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  RETURN QUERY
    SELECT s.user_id
      FROM public.user_streaks s
     WHERE s.current_days >= p_min;
END
$$;

CREATE OR REPLACE FUNCTION public.badge_eligible_state_diversity(p_min integer)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  RETURN QUERY
    SELECT o.observer_id
      FROM public.observations o
     WHERE o.sync_status = 'synced'
       AND o.state_province IS NOT NULL
       AND length(btrim(o.state_province)) > 0
     GROUP BY o.observer_id
    HAVING count(DISTINCT btrim(o.state_province)) >= p_min;
END
$$;

CREATE OR REPLACE FUNCTION public.badge_eligible_midnight_observation(p_user_id uuid DEFAULT NULL)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  -- Midnight is evaluated in the observer's timezone (falls back to UTC when
  -- users.timezone is NULL). Mirrors the pattern in detect_admin_anomalies()
  -- so a user observing at 1am their local time qualifies regardless of UTC.
  RETURN QUERY
    SELECT DISTINCT o.observer_id
      FROM public.observations o
      LEFT JOIN public.users u ON u.id = o.observer_id
     WHERE o.sync_status = 'synced'
       AND EXTRACT(HOUR FROM o.observed_at AT TIME ZONE COALESCE(u.timezone, 'UTC')) BETWEEN 0 AND 4
       AND (p_user_id IS NULL OR o.observer_id = p_user_id);
END
$$;

REVOKE EXECUTE ON FUNCTION public.badge_eligible_streak(integer)               FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.badge_eligible_state_diversity(integer)      FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.badge_eligible_midnight_observation(uuid)    FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.badge_eligible_streak(integer)                TO service_role;
GRANT EXECUTE ON FUNCTION public.badge_eligible_state_diversity(integer)       TO service_role;
GRANT EXECUTE ON FUNCTION public.badge_eligible_midnight_observation(uuid)     TO service_role;

-- recompute_consensus() (expert-weighted community consensus) is defined once,
-- further down, after the karma and expertise tables it reads.

-- ============================================================
-- ACTIVITY FEED (v0.3 — module 08)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.activity_events (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  actor_id   uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  subject_id uuid,
  kind       text NOT NULL CHECK (kind IN (
    'observation_created','observation_id_accepted','observation_id_changed',
    'observation_research_grade','badge_earned','streak_milestone',
    'first_of_species_in_region','first_observation_of_day',
    'comment_received','validation_given','validation_received',
    'follow_received'
  )),
  payload    jsonb,
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  visibility text NOT NULL DEFAULT 'self'
             CHECK (visibility IN ('self','followers','public'))
);

CREATE INDEX IF NOT EXISTS idx_activity_actor       ON activity_events(actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_unread      ON activity_events(actor_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_activity_public_feed ON activity_events(created_at DESC) WHERE visibility = 'public';

ALTER TABLE public.activity_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS activity_self_read ON public.activity_events;
CREATE POLICY activity_self_read ON public.activity_events FOR SELECT
  USING ((SELECT auth.uid()) = actor_id);

DROP POLICY IF EXISTS activity_self_update ON public.activity_events;
CREATE POLICY activity_self_update ON public.activity_events FOR UPDATE
  USING ((SELECT auth.uid()) = actor_id);

-- Auto-fire activity_events from observation insert.
CREATE OR REPLACE FUNCTION public.fire_observation_created()
RETURNS trigger AS $$
BEGIN
  INSERT INTO public.activity_events (actor_id, subject_id, kind, payload, visibility)
  VALUES (
    NEW.observer_id,
    NEW.id,
    'observation_created',
    jsonb_build_object(
      'state_province', NEW.state_province,
      'habitat', NEW.habitat
    ),
    'self'
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS fire_observation_created_trigger ON public.observations;
CREATE TRIGGER fire_observation_created_trigger
  AFTER INSERT ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.fire_observation_created();

-- Promote to public visibility once the observation reaches research-grade.
CREATE OR REPLACE FUNCTION public.fire_research_grade()
RETURNS trigger AS $$
BEGIN
  IF NEW.is_research_grade IS DISTINCT FROM OLD.is_research_grade
     AND NEW.is_research_grade = true THEN
    INSERT INTO public.activity_events (actor_id, subject_id, kind, payload, visibility)
    SELECT o.observer_id,
           o.id,
           'observation_research_grade',
           jsonb_build_object('scientific_name', NEW.scientific_name),
           'public'
    FROM public.observations o WHERE o.id = NEW.observation_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS fire_research_grade_trigger ON public.identifications;
CREATE TRIGGER fire_research_grade_trigger
  AFTER UPDATE OF is_research_grade ON public.identifications
  FOR EACH ROW
  EXECUTE FUNCTION public.fire_research_grade();

-- ============================================================
-- STORAGE BUCKET + POLICIES (v0.1: Supabase Storage; v0.3 migrates to R2)
-- ============================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('media', 'media', true, 20 * 1024 * 1024,
        ARRAY['image/jpeg','image/png','image/webp','audio/mpeg','audio/wav'])
ON CONFLICT (id) DO NOTHING;

-- Authenticated users can upload to their own folder: observations/<obs-id>/<blob-id>
-- The blob is uploaded before its observation row exists, so INSERT can only
-- check the shape of the path; UPDATE (upsert of an existing object) is
-- limited to whoever uploaded it.
DROP POLICY IF EXISTS "media_insert_authenticated" ON storage.objects;
CREATE POLICY "media_insert_authenticated" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'media'
    AND name ~ '^(observations/[0-9a-fA-F-]{36}/[^/]+|og/[0-9a-fA-F-]{36}\.png|og/u/[^/]+\.png)$'
  );

DROP POLICY IF EXISTS "media_update_authenticated" ON storage.objects;
CREATE POLICY "media_update_authenticated" ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'media' AND owner_id = (SELECT auth.uid())::text)
  WITH CHECK (
    bucket_id = 'media'
    AND owner_id = (SELECT auth.uid())::text
    AND name ~ '^(observations/[0-9a-fA-F-]{36}/[^/]+|og/[0-9a-fA-F-]{36}\.png|og/u/[^/]+\.png)$'
  );

DROP POLICY IF EXISTS "media_public_read" ON storage.objects;
CREATE POLICY "media_public_read" ON storage.objects
  FOR SELECT USING (bucket_id = 'media');

-- #830 — Restrict anonymous LIST on media bucket.
-- Individual object reads stay public (required for CDN / direct <img> URLs);
-- listing (bulk enumeration) is restricted to authenticated users to prevent
-- unauthenticated harvesting of all uploaded observation photos.
-- See docs/runbooks/storage-security.md for verification steps.
DROP POLICY IF EXISTS "media_authenticated_list" ON storage.objects;
CREATE POLICY "media_authenticated_list" ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'media'
    AND (storage.foldername(name))[1] != '.keep'
  );

-- #831 — Leaked Password Protection (HIBP) is enabled via the Supabase
-- Dashboard (Auth → Settings → Security → Enable Leaked Password Protection).
-- It uses k-anonymity prefix queries against the Have I Been Pwned API;
-- the full password hash never leaves Supabase infrastructure.
-- See docs/runbooks/leaked-password-protection.md for the enable procedure
-- and verification steps.
-- NOTE: This is a project-level configuration toggle, not a SQL setting.

-- ============================================================
-- MODULE 14 — USER API TOKENS
-- ============================================================
CREATE TABLE IF NOT EXISTS public.user_api_tokens (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name         text NOT NULL DEFAULT 'API Token',
  token_hash   text NOT NULL UNIQUE,
  prefix       text NOT NULL,
  scopes       text[] NOT NULL DEFAULT '{observe,identify,export}',
  last_used_at timestamptz,
  expires_at   timestamptz,
  created_at   timestamptz DEFAULT now(),
  revoked_at   timestamptz
);

CREATE INDEX IF NOT EXISTS idx_tokens_user ON public.user_api_tokens(user_id)
  WHERE revoked_at IS NULL;
-- Note: idx_tokens_hash not needed — token_hash UNIQUE constraint creates its own index.

ALTER TABLE public.user_api_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tokens_select_own" ON public.user_api_tokens;
CREATE POLICY "tokens_select_own" ON public.user_api_tokens
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "tokens_delete_own" ON public.user_api_tokens;
CREATE POLICY "tokens_delete_own" ON public.user_api_tokens
  FOR UPDATE TO authenticated USING (auth.uid() = user_id);

-- Edge Function uses service_role key; authenticated needs SELECT for the
-- RLS policies to fire (read own tokens list in the UI via direct client).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_api_tokens TO service_role;
GRANT SELECT, UPDATE                 ON public.user_api_tokens TO authenticated;

-- ─────────────────────────────────────────────────────────────────────
-- Expert applications (module 08 — credentialed-tier review queue)
-- Users submit one application per request. Admins review out-of-band
-- (no admin UI yet) and on approval flip users.is_expert + expert_taxa.
-- ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.expert_applications (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  taxa          text[] NOT NULL,                    -- ['Aves','Mammalia',…]
  credentials   text   NOT NULL,                    -- free-text bio / cv blurb
  institution   text,
  orcid         text,                               -- 0000-0000-0000-0000
  status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','approved','rejected','withdrawn')),
  reviewer_note text,                               -- admin-set on transition
  created_at    timestamptz NOT NULL DEFAULT now(),
  reviewed_at   timestamptz
);

CREATE INDEX IF NOT EXISTS idx_expert_apps_user
  ON public.expert_applications(user_id, status);
CREATE INDEX IF NOT EXISTS idx_expert_apps_pending
  ON public.expert_applications(created_at)
  WHERE status = 'pending';

-- Reviewer of the approve/reject transition. The expert_app.approve/reject
-- admin handlers have always written it; without the column every review
-- failed at its own UPDATE. Mirrors ban_appeals.reviewer_id.
ALTER TABLE public.expert_applications
  ADD COLUMN IF NOT EXISTS reviewer_id uuid REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.expert_applications ENABLE ROW LEVEL SECURITY;

-- A user reads & inserts their own applications. UPDATE is admin-only
-- (we let the user 'withdraw' by inserting a fresh row with status set,
-- which keeps the audit trail intact).
DROP POLICY IF EXISTS "expert_apps_read_own" ON public.expert_applications;
CREATE POLICY "expert_apps_read_own" ON public.expert_applications
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

-- Service-role bypasses RLS for admin ops; no UPDATE/DELETE policy for
-- regular users by design. The admin read policy lives in the admin-console
-- foundation block at the bottom of this file (after has_role() is defined).

GRANT SELECT, INSERT ON public.expert_applications TO authenticated;

-- ─────────────────────────────────────────────────────────────────────
-- API usage log (v1.0.x — `plantnet-quota-monitor`)
-- One row per (date, provider). The `plantnet-monitor` Edge Function
-- upserts the daily probe; admins read for dashboards. anon never reads.
-- ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.api_usage (
  date       date NOT NULL,
  provider   text NOT NULL,                    -- 'plantnet' (more later)
  used       integer NOT NULL DEFAULT 0,
  quota      integer NOT NULL DEFAULT 0,
  remaining  integer NOT NULL DEFAULT 0,
  raw        jsonb,                            -- verbatim provider response
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, provider)
);

CREATE INDEX IF NOT EXISTS idx_api_usage_provider_date
  ON public.api_usage(provider, date DESC);

ALTER TABLE public.api_usage ENABLE ROW LEVEL SECURITY;

-- Read policy: admins (proxied today by users.is_expert) can read; service
-- role bypasses RLS for the EF write path. anon never reads. When the
-- proper users.is_admin column lands (see expert-app-admin-ui notes), swap
-- the predicate.
DROP POLICY IF EXISTS "api_usage_read_admin" ON public.api_usage;
CREATE POLICY "api_usage_read_admin" ON public.api_usage
  FOR SELECT TO authenticated
  USING (
    auth.uid() IN (
      SELECT id FROM public.users WHERE is_expert = true
    )
  );

GRANT SELECT ON public.api_usage TO authenticated;
-- service_role retains the implicit bypass — no INSERT grant for anon/auth.

-- ─────────────────────────────────────────────────────────────────────
-- Push subscriptions (v1.1 — `ux-streak-push`)
-- One row per (user, endpoint). The PWA upserts on opt-in; the
-- `streak-push` Edge Function reads to fan out at 19:55 local time.
-- ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  endpoint    text NOT NULL,                  -- unique per browser/device
  p256dh      text NOT NULL,                  -- public key for the subscription
  auth        text NOT NULL,                  -- shared secret
  user_agent  text,
  -- IANA tz; defaults to America/Mexico_City for v1.0.x scope. The EF
  -- batches subscribers by tz so 8 PM local fires once per zone.
  tz          text NOT NULL DEFAULT 'America/Mexico_City',
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, endpoint)
);

CREATE INDEX IF NOT EXISTS idx_push_subs_tz
  ON public.push_subscriptions(tz);

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "push_subs_select_own" ON public.push_subscriptions;
CREATE POLICY "push_subs_select_own" ON public.push_subscriptions
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "push_subs_insert_own" ON public.push_subscriptions;
CREATE POLICY "push_subs_insert_own" ON public.push_subscriptions
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "push_subs_delete_own" ON public.push_subscriptions;
CREATE POLICY "push_subs_delete_own" ON public.push_subscriptions
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

GRANT SELECT, INSERT, DELETE ON public.push_subscriptions TO authenticated;

-- ─────────────────────────────────────────────────────────────────────
-- Sync failures (post-launch #2 — runbook docs/runbooks/post-launch-improvements.md)
-- Aggregated per (user, error_hash, day) so a single retry storm collapses
-- into one row. Service role only — written by the sync-error Edge Function.
-- ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.sync_failures (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid REFERENCES public.users(id) ON DELETE SET NULL,
  error_hash     text NOT NULL,
  error_message  text NOT NULL,
  blob_count     int  NOT NULL DEFAULT 0,
  sync_attempts  int  NOT NULL DEFAULT 1,
  app_version    text,
  failure_day    date NOT NULL,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  hit_count      int NOT NULL DEFAULT 1,
  UNIQUE NULLS NOT DISTINCT (user_id, error_hash, failure_day)
);

CREATE INDEX IF NOT EXISTS idx_sync_failures_day
  ON public.sync_failures(failure_day DESC);
CREATE INDEX IF NOT EXISTS idx_sync_failures_user
  ON public.sync_failures(user_id, failure_day DESC);

-- On conflict, bump hit_count + refresh last_seen_at instead of duplicating.
CREATE OR REPLACE FUNCTION public.tg_sync_failures_upsert()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Triggered by a no-op upsert; we let the Edge Function call upsert with
  -- onConflict — this trigger fires on UPDATE of the same key to bump the
  -- counter. Without it, a retry storm would only show as one row regardless
  -- of how loud the error was.
  IF TG_OP = 'UPDATE' THEN
    NEW.hit_count := COALESCE(OLD.hit_count, 0) + 1;
    NEW.last_seen_at := now();
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS sync_failures_upsert_trigger ON public.sync_failures;
CREATE TRIGGER sync_failures_upsert_trigger
  BEFORE UPDATE ON public.sync_failures
  FOR EACH ROW EXECUTE FUNCTION public.tg_sync_failures_upsert();

-- Anonymous reports (user_id NULL; sync-error accepts them since #1258) must
-- dedupe too, but a plain UNIQUE treats NULLs as distinct. Existing tables
-- get UNIQUE NULLS NOT DISTINCT (PG15+) after collapsing any anonymous
-- duplicates: one merged row per (error_hash, failure_day) with hit_count
-- summed, first/last seen widened and the latest message/app version kept.
-- Insert-then-delete, because the BEFORE UPDATE trigger above would
-- overwrite a summed hit_count. Both steps are no-ops once applied.
WITH dup AS (
  SELECT error_hash, failure_day
    FROM public.sync_failures
   WHERE user_id IS NULL
   GROUP BY error_hash, failure_day
  HAVING count(*) > 1
), merged AS (
  INSERT INTO public.sync_failures
    (user_id, error_hash, error_message, blob_count, sync_attempts, app_version,
     failure_day, first_seen_at, last_seen_at, hit_count)
  SELECT NULL, f.error_hash,
         (array_agg(f.error_message ORDER BY f.last_seen_at DESC))[1],
         max(f.blob_count), max(f.sync_attempts),
         (array_agg(f.app_version ORDER BY f.last_seen_at DESC))[1],
         f.failure_day, min(f.first_seen_at), max(f.last_seen_at), sum(f.hit_count)
    FROM public.sync_failures f
    JOIN dup USING (error_hash, failure_day)
   WHERE f.user_id IS NULL
   GROUP BY f.error_hash, f.failure_day
  RETURNING id
)
DELETE FROM public.sync_failures f
 USING dup
 WHERE f.user_id IS NULL
   AND f.error_hash = dup.error_hash
   AND f.failure_day = dup.failure_day
   AND f.id NOT IN (SELECT id FROM merged);

DO $sync_failures_nnd$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_index i ON i.indexrelid = c.conindid
     WHERE c.conrelid = 'public.sync_failures'::regclass
       AND c.conname = 'sync_failures_user_id_error_hash_failure_day_key'
       AND i.indnullsnotdistinct
  ) THEN
    ALTER TABLE public.sync_failures
      DROP CONSTRAINT IF EXISTS sync_failures_user_id_error_hash_failure_day_key;
    ALTER TABLE public.sync_failures
      ADD CONSTRAINT sync_failures_user_id_error_hash_failure_day_key
      UNIQUE NULLS NOT DISTINCT (user_id, error_hash, failure_day);
  END IF;
END
$sync_failures_nnd$;

ALTER TABLE public.sync_failures ENABLE ROW LEVEL SECURITY;

-- Read: experts only (operators triaging incidents).
DROP POLICY IF EXISTS "sync_failures_read_admin" ON public.sync_failures;
CREATE POLICY "sync_failures_read_admin" ON public.sync_failures
  FOR SELECT TO authenticated
  USING (
    auth.uid() IN (SELECT id FROM public.users WHERE is_expert = true)
  );

-- Write: service_role only (the Edge Function bypasses RLS via service key).
GRANT SELECT ON public.sync_failures TO authenticated;
-- No INSERT/UPDATE grant for anon/authenticated.


-- ─────────────────────────────────────────────────────────────────────
-- Module 22 — Community validation (expert ID queue)
-- See docs/specs/modules/22-community-validation.md
--
-- This migration is INTENTIONALLY MINIMAL. It reuses these existing
-- pieces (do NOT redefine them):
--   • prevent_self_validation() / prevent_self_validation_trigger     (line ~599)
--   • enforce_research_grade_quality() / enforce_rg_quality_trigger   (line ~621)
--   • fire_research_grade() / fire_research_grade_trigger             (line ~998)
--   • recompute_consensus(uuid)                                       (line ~893)
--
-- Adds (all idempotent):
--   • validation_queue VIEW              — server-side eligibility
--   • id_validator_insert/update/delete  — RLS policies for the
--                                          community-vote write path
--   • partial UNIQUE index on (observation_id, validated_by)
--   • tie-handling guard in recompute_consensus() (its one definition is
--     further down)
--
-- ─────────────────────────────────────────────────────────────────────

-- Eligibility view used by ValidationQueueView. RLS on the underlying
-- observations table (obs_public_read) gates visibility — private obs
-- never appear. Predicate: an observation is in the queue when it's
-- synced + not fully redacted AND
--   (no primary identification) OR
--   (primary ID is not research-grade AND its confidence is < 0.5)
-- The two-clause "needs help" test avoids re-queueing already-promoted
-- rows whose confidence happens to sit between 0.4 and 0.5.
--
-- DROP VIEW first because the column shape evolved (PR #258 reordered
-- columns to add `current_taxon_id` before `current_scientific_name`;
-- #1126 appended `review_requested` + `current_kingdom` last)
-- and Postgres CREATE OR REPLACE VIEW does not permit column renames /
-- reordering. Without this DROP, db-apply.yml fails on existing DBs
-- with "cannot change name of view column …". Idempotent: IF EXISTS
-- makes the DROP safe on first apply.
DROP VIEW IF EXISTS public.validation_queue CASCADE;
CREATE OR REPLACE VIEW public.validation_queue AS
SELECT
  o.id                               AS observation_id,
  o.observer_id,
  o.observed_at,
  o.state_province,
  o.habitat,
  o.obscure_level,
  i.id                               AS primary_id_id,
  i.taxon_id                         AS current_taxon_id,
  i.scientific_name                  AS current_scientific_name,
  i.confidence                       AS current_confidence,
  COALESCE(i.is_research_grade, false) AS is_research_grade,
  (SELECT count(*)
     FROM public.identifications x
    WHERE x.observation_id = o.id
      AND x.validated_by IS NOT NULL)         AS suggestion_count,
  (SELECT count(DISTINCT x.validated_by)
     FROM public.identifications x
    WHERE x.observation_id = o.id
      AND x.validated_by IS NOT NULL)         AS distinct_voter_count,
  o.review_requested                          AS review_requested,
  t.kingdom                                   AS current_kingdom,
  i.source                                    AS current_source
FROM public.observations o
LEFT JOIN public.identifications i
       ON i.observation_id = o.id AND i.is_primary = true
LEFT JOIN public.taxa t
       ON t.id = i.taxon_id
WHERE o.sync_status = 'synced'
  AND o.obscure_level IN ('none','0.1deg','0.2deg','5km')
  AND COALESCE(i.is_research_grade, false) = false
  AND (
       i.id IS NULL
    OR COALESCE(i.confidence, 0) < 0.5
    OR o.review_requested = true
  );

GRANT SELECT ON public.validation_queue TO authenticated, anon;

-- Validator UPDATE: own-row only.
DROP POLICY IF EXISTS "id_validator_update" ON public.identifications;
CREATE POLICY "id_validator_update" ON public.identifications
  FOR UPDATE TO authenticated
  USING (
    validated_by IS NOT NULL
    AND (SELECT auth.uid()) = validated_by
  )
  WITH CHECK (
    (SELECT auth.uid()) = validated_by
  );

-- Validator DELETE: vote retraction.
DROP POLICY IF EXISTS "id_validator_delete" ON public.identifications;
CREATE POLICY "id_validator_delete" ON public.identifications
  FOR DELETE TO authenticated
  USING (
    validated_by IS NOT NULL
    AND (SELECT auth.uid()) = validated_by
  );

-- One suggestion per (user, observation). UPDATE the existing row to
-- change a vote.
-- Not partial: PostgREST's on_conflict cannot name an index predicate, so a
-- partial index is never a valid conflict target (42P10) and every suggestion
-- failed. NULLs are distinct, so rows without a validator stay unconstrained.
DO $uniq_validator$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
     WHERE indexrelid = to_regclass('public.uniq_id_obs_validator')
       AND indpred IS NOT NULL
  ) THEN
    DROP INDEX public.uniq_id_obs_validator;
  END IF;
END
$uniq_validator$;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_id_obs_validator
  ON public.identifications(observation_id, validated_by);

-- ============================================================
-- KARMA + EXPERTISE + RARITY (module 23) — additive Phase 1
-- ============================================================

-- 1. user_expertise: continuous score per (user, taxon).
CREATE TABLE IF NOT EXISTS public.user_expertise (
  user_id      uuid    NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  taxon_id     uuid    NOT NULL REFERENCES public.taxa(id)  ON DELETE CASCADE,
  score        numeric NOT NULL DEFAULT 0,
  verified_at  timestamptz,
  verified_by  uuid    REFERENCES public.users(id),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, taxon_id)
);
CREATE INDEX IF NOT EXISTS idx_user_expertise_taxon
  ON public.user_expertise(taxon_id);
CREATE INDEX IF NOT EXISTS idx_user_expertise_score
  ON public.user_expertise(user_id, score DESC);

ALTER TABLE public.user_expertise ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_expertise_self_read   ON public.user_expertise;
DROP POLICY IF EXISTS user_expertise_public_read ON public.user_expertise;

-- Self-read: a user always sees their own expertise rows.
CREATE POLICY user_expertise_self_read ON public.user_expertise FOR SELECT
  USING ((SELECT auth.uid()) = user_id);

-- Public read: only when the user has opted into both a public profile
-- AND gamification surfaces (mirrors user_badges_public_read at L587 and
-- streaks_public_read at L656).
CREATE POLICY user_expertise_public_read ON public.user_expertise FOR SELECT
  USING (
    user_id IN (
      SELECT id FROM public.users
      WHERE profile_public = true AND gamification_opt_in = true
    )
  );

-- INSERT/UPDATE/DELETE are intentionally NOT exposed to clients —
-- user_expertise rows are written by the in-database award_karma()
-- helper running under SECURITY DEFINER (added in a later task).

-- 2. taxa.parent_id + ancestor_path: graph + precomputed walk.
-- parent_id is a self-FK that lets us walk the lineage. Existing taxa
-- rows store the lineage as denormalized text columns (kingdom, phylum,
-- class, "order", family, genus) — we backfill parent_id by joining
-- each row to the next-shallower-rank row that exists in the table.
ALTER TABLE public.taxa
  ADD COLUMN IF NOT EXISTS parent_id     uuid REFERENCES public.taxa(id),
  ADD COLUMN IF NOT EXISTS ancestor_path uuid[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS idx_taxa_parent_id
  ON public.taxa(parent_id);
CREATE INDEX IF NOT EXISTS idx_taxa_ancestor_path
  ON public.taxa USING GIN (ancestor_path);

-- One-shot parent_id backfill: for each non-kingdom row, find the row
-- whose taxon_rank is the immediate parent rank and whose
-- scientific_name matches the parent's name in the denormalized
-- columns. Rows without a matching parent in the table keep parent_id
-- NULL — that's fine, ancestor_path will be '{}' and the consensus
-- engine falls back to 1× weight, which is correct.
UPDATE public.taxa t
   SET parent_id = (
     SELECT a.id FROM public.taxa a
     WHERE a.taxon_rank = (
       CASE t.taxon_rank
         WHEN 'species' THEN 'genus'
         WHEN 'genus'   THEN 'family'
         WHEN 'family'  THEN 'order'
         WHEN 'order'   THEN 'class'
         WHEN 'class'   THEN 'phylum'
         WHEN 'phylum'  THEN 'kingdom'
       END
     )
       AND a.scientific_name = (
         CASE t.taxon_rank
           WHEN 'species' THEN t.genus
           WHEN 'genus'   THEN t.family
           WHEN 'family'  THEN t."order"
           WHEN 'order'   THEN t.class
           WHEN 'class'   THEN t.phylum
           WHEN 'phylum'  THEN t.kingdom
         END
       )
     LIMIT 1
   )
 WHERE t.parent_id IS NULL
   AND t.taxon_rank IS NOT NULL
   AND t.taxon_rank <> 'kingdom';

-- 3. taxon_rarity: nightly-materialized rarity buckets and multipliers.
CREATE TABLE IF NOT EXISTS public.taxon_rarity (
  taxon_id      uuid PRIMARY KEY REFERENCES public.taxa(id) ON DELETE CASCADE,
  obs_count     integer NOT NULL,
  percentile    numeric NOT NULL,
  bucket        smallint NOT NULL CHECK (bucket BETWEEN 1 AND 5),
  multiplier    numeric NOT NULL,
  refreshed_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.taxon_rarity ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS taxon_rarity_public_read ON public.taxon_rarity;
CREATE POLICY taxon_rarity_public_read ON public.taxon_rarity
  FOR SELECT USING (true);

-- 4. karma_events: append-only ledger.
CREATE TABLE IF NOT EXISTS public.karma_events (
  id              bigserial PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  observation_id  uuid REFERENCES public.observations(id) ON DELETE SET NULL,
  taxon_id        uuid REFERENCES public.taxa(id) ON DELETE SET NULL,
  delta           numeric NOT NULL,
  reason          text NOT NULL CHECK (reason IN (
    'consensus_win','consensus_loss','first_in_rastrum',
    'observation_synced','comment_reaction','manual_adjust'
  )),
  rarity_bucket   smallint,
  expertise_rank  integer,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_karma_events_user
  ON public.karma_events(user_id, created_at DESC);

ALTER TABLE public.karma_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS karma_events_self_read ON public.karma_events;
CREATE POLICY karma_events_self_read ON public.karma_events
  FOR SELECT USING (auth.uid() = user_id);

-- INSERT into karma_events is restricted to service_role / SECURITY DEFINER
-- functions (award_karma). The append-only ledger has no client-write policy.

-- karma_events realtime publication membership.
-- Required so signed-in users can subscribe to their own INSERTs via
-- supabase-js Realtime (see src/lib/karma-toast.ts subscribeToKarmaEvents).
-- The `karma_events_self_read` RLS policy above + server-side filter
-- `user_id=eq.<auth.uid()>` on the channel together gate access; the
-- publication just makes the WAL stream available to the broker.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'karma_events'
     ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.karma_events';
  END IF;
END $$;

-- 5. users: karma_total + grace columns.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS karma_total      numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS karma_updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS grace_until      timestamptz,
  ADD COLUMN IF NOT EXISTS vote_count       integer NOT NULL DEFAULT 0;

-- 6. Backfill grace_until for existing users (only the first time).
UPDATE public.users
   SET grace_until = COALESCE(grace_until, created_at + INTERVAL '30 days')
 WHERE grace_until IS NULL;

GRANT SELECT ON public.user_expertise TO anon, authenticated;
GRANT SELECT ON public.taxon_rarity   TO anon, authenticated;
GRANT SELECT ON public.karma_events   TO authenticated;

-- ============================================================
-- ancestor_path computation: walk parent_id chain on INSERT/UPDATE.
-- ============================================================
-- compute_ancestor_path: given a taxon's IMMEDIATE PARENT id, walk the
-- parent_id chain upward and return the array of ancestor ids
-- (most-specific first → root last). Designed to be safe inside a
-- BEFORE-trigger where NEW.id may not exist in the table yet.
-- Pass NULL to get '{}' (used for kingdom rows).
CREATE OR REPLACE FUNCTION public.compute_ancestor_path(p_parent_id uuid)
RETURNS uuid[] AS $$
DECLARE
  result uuid[] := '{}';
  current_id uuid := p_parent_id;
  pid uuid;
  guard int := 0;
BEGIN
  WHILE current_id IS NOT NULL LOOP
    result := array_append(result, current_id);
    SELECT t.parent_id INTO pid FROM public.taxa t WHERE t.id = current_id;
    current_id := pid;
    guard := guard + 1;
    IF guard > 30 THEN
      RAISE EXCEPTION 'compute_ancestor_path: cycle or runaway from parent %', p_parent_id;
    END IF;
  END LOOP;
  RETURN result;
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE FUNCTION public.taxa_set_ancestor_path()
RETURNS trigger AS $$
BEGIN
  NEW.ancestor_path := public.compute_ancestor_path(NEW.parent_id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_taxa_ancestor_path ON public.taxa;
CREATE TRIGGER trg_taxa_ancestor_path
  BEFORE INSERT OR UPDATE OF parent_id ON public.taxa
  FOR EACH ROW EXECUTE FUNCTION public.taxa_set_ancestor_path();

-- One-shot backfill of every existing taxa row.
UPDATE public.taxa SET ancestor_path = public.compute_ancestor_path(parent_id);

-- ============================================================
-- One-time migration: hydrate user_expertise from is_expert + expert_taxa.
-- Idempotent thanks to ON CONFLICT DO NOTHING.
-- ============================================================
INSERT INTO public.user_expertise (user_id, taxon_id, score, verified_at, verified_by)
SELECT u.id,
       t.id,
       50,
       now(),
       NULL
FROM   public.users u
CROSS JOIN LATERAL unnest(u.expert_taxa) AS kingdom_name
JOIN   public.taxa t
       ON  t.kingdom = kingdom_name
       AND t.taxon_rank = 'kingdom'
WHERE  u.is_expert = true
  AND  u.expert_taxa IS NOT NULL
ON CONFLICT (user_id, taxon_id) DO NOTHING;

-- ============================================================
-- refresh_taxon_rarity: nightly recompute of percentile buckets.
-- Buckets:
--   1 = top 10% most common  → multiplier 1.0
--   2 = percentile 50–90     → multiplier 1.5
--   3 = percentile 10–50     → multiplier 2.5
--   4 = top 10% rarest       → multiplier 4.0
--   5 = obs_count < 5        → multiplier 5.0  (overrides bucket 4)
-- ============================================================
CREATE OR REPLACE FUNCTION public.refresh_taxon_rarity()
RETURNS void AS $$
BEGIN
  WITH counts AS (
    SELECT t.id AS taxon_id,
           COALESCE(c.n, 0) AS obs_count
    FROM   public.taxa t
    LEFT JOIN (
      SELECT taxon_id, count(*) AS n
      FROM   public.identifications
      WHERE  taxon_id IS NOT NULL
      GROUP BY taxon_id
    ) c ON c.taxon_id = t.id
  ),
  ranked AS (
    SELECT taxon_id, obs_count,
           CASE WHEN obs_count = 0 THEN 100.0
                ELSE 100.0 * (1.0 - percent_rank() OVER (ORDER BY obs_count DESC))
           END AS percentile
    FROM   counts
  ),
  bucketed AS (
    SELECT taxon_id, obs_count, percentile,
      CASE
        WHEN obs_count > 0 AND obs_count < 5 THEN 5
        WHEN percentile >= 90              THEN 1   -- top 10% common
        WHEN percentile >= 50              THEN 2   -- 50–90
        WHEN percentile >= 10              THEN 3   -- 10–50
        ELSE                                    4   -- bottom 10% (rarest)
      END AS bucket
    FROM ranked
  )
  INSERT INTO public.taxon_rarity AS tr (taxon_id, obs_count, percentile, bucket, multiplier, refreshed_at)
  SELECT taxon_id,
         obs_count,
         percentile,
         bucket,
         CASE bucket
           WHEN 1 THEN 1.0
           WHEN 2 THEN 1.5
           WHEN 3 THEN 2.5
           WHEN 4 THEN 4.0
           WHEN 5 THEN 5.0
         END,
         now()
  FROM   bucketed
  ON CONFLICT (taxon_id) DO UPDATE
    SET obs_count    = EXCLUDED.obs_count,
        percentile   = EXCLUDED.percentile,
        bucket       = EXCLUDED.bucket,
        multiplier   = EXCLUDED.multiplier,
        refreshed_at = EXCLUDED.refreshed_at;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- ═════════════════════════════════════════════════════════════════════
-- ADMIN CONSOLE FOUNDATION (PR1)
-- See docs/superpowers/specs/2026-04-27-admin-console-design.md
-- ═════════════════════════════════════════════════════════════════════

-- 1. user_role enum
DO $$ BEGIN
  CREATE TYPE public.user_role AS ENUM ('admin', 'moderator', 'expert', 'researcher');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. user_roles join table
CREATE TABLE IF NOT EXISTS public.user_roles (
  user_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role        public.user_role NOT NULL,
  granted_at  timestamptz NOT NULL DEFAULT now(),
  granted_by  uuid REFERENCES public.users(id),
  revoked_at  timestamptz,
  notes       text,
  PRIMARY KEY (user_id, role)
);

ALTER TABLE public.user_roles
  ADD COLUMN IF NOT EXISTS expires_at         timestamptz;
ALTER TABLE public.user_roles
  ADD COLUMN IF NOT EXISTS auto_revoke_reason text;

CREATE INDEX IF NOT EXISTS user_roles_expires_at_idx
  ON public.user_roles (expires_at)
  WHERE expires_at IS NOT NULL AND revoked_at IS NULL;

-- Partial index restricted to permanently-active rows (NULL revoked_at). Future-dated revocations are rare; has_role() handles the > now() check at query time.
CREATE INDEX IF NOT EXISTS user_roles_active_idx
  ON public.user_roles (role)
  WHERE revoked_at IS NULL;

ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

-- 3. has_role() helper, callable from RLS predicates
CREATE OR REPLACE FUNCTION public.has_role(uid uuid, r public.user_role)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = uid
      AND role = r
      AND (revoked_at IS NULL OR revoked_at > now())
      AND (expires_at IS NULL OR expires_at > now())
  );
$$;
REVOKE ALL ON FUNCTION public.has_role(uuid, public.user_role) FROM public;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.user_role) TO authenticated, service_role;

-- 4. audit_op enum
DO $$ BEGIN
  CREATE TYPE public.audit_op AS ENUM (
    'role_grant', 'role_revoke',
    'user_ban', 'user_unban', 'user_delete',
    'observation_hide', 'observation_unhide',
    'observation_obscure', 'observation_force_unobscure',
    'observation_license_override', 'observation_hard_delete',
    'comment_hide', 'comment_lock', 'comment_unlock',
    'badge_award_manual', 'badge_revoke',
    'token_force_revoke',
    'feature_flag_toggle',
    'cron_force_run',
    'precise_coords_read',
    'user_pii_read',
    'token_list_read',
    'user_audit_read'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 5. admin_audit table
CREATE TABLE IF NOT EXISTS public.admin_audit (
  id          bigserial PRIMARY KEY,
  actor_id    uuid NOT NULL REFERENCES public.users(id),
  op          public.audit_op NOT NULL,
  target_type text,
  target_id   text,
  before      jsonb,
  after       jsonb,
  reason      text NOT NULL,
  ip          inet,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_audit_actor_idx ON public.admin_audit (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_target_idx ON public.admin_audit (target_type, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_op_idx ON public.admin_audit (op, created_at DESC);

ALTER TABLE public.admin_audit ENABLE ROW LEVEL SECURITY;

-- 6. Sync trigger keeps users.is_expert / .credentialed_researcher cached
CREATE OR REPLACE FUNCTION public.sync_user_role_flags() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF (TG_OP = 'INSERT' OR TG_OP = 'UPDATE') THEN
    UPDATE public.users
       SET is_expert = public.has_role(NEW.user_id, 'expert'),
           credentialed_researcher = public.has_role(NEW.user_id, 'researcher')
     WHERE id = NEW.user_id;
  ELSIF (TG_OP = 'DELETE') THEN
    UPDATE public.users
       SET is_expert = public.has_role(OLD.user_id, 'expert'),
           credentialed_researcher = public.has_role(OLD.user_id, 'researcher')
     WHERE id = OLD.user_id;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

-- The trigger fires on changes to revoked_at because that's the only
-- time the active-roles set changes for a given user. The PRIMARY KEY
-- (user_id, role) prevents direct role-column mutations. If the schema
-- ever adds an alternative deactivation column (e.g., is_active), this
-- trigger needs to expand the UPDATE OF list.
DROP TRIGGER IF EXISTS user_roles_sync_flags ON public.user_roles;
CREATE TRIGGER user_roles_sync_flags
AFTER INSERT OR UPDATE OF revoked_at OR DELETE ON public.user_roles
FOR EACH ROW EXECUTE FUNCTION public.sync_user_role_flags();

-- Self-healing definer-privilege guarantee for sync_user_role_flags().
-- The function UPDATEs the locked columns users.is_expert /
-- .credentialed_researcher, which `REVOKE UPDATE ON public.users FROM
-- authenticated` (see the locked-columns grants block below) gates out
-- of the column GRANT. SECURITY DEFINER only bypasses that if the
-- function's OWNER holds the column privilege — and CREATE OR REPLACE
-- cannot change an existing function's owner, so a production object
-- created under a non-owning role keeps failing every db-apply
-- ("permission denied for table users" from the user_roles_sync_flags
-- trigger; issue #1071). Reassert SECURITY DEFINER + search_path, force
-- ownership to the public.users table owner, and explicitly grant the
-- two locked columns to service_role so the bypass holds even if
-- ownership drifts again. All statements idempotent / replay-safe.
ALTER FUNCTION public.sync_user_role_flags()
  SECURITY DEFINER
  SET search_path = public, extensions, pg_temp;

DO $sync_role_owner$
DECLARE
  tbl_owner text;
BEGIN
  SELECT pg_get_userbyid(c.relowner)
    INTO tbl_owner
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'users';
  IF tbl_owner IS NOT NULL THEN
    EXECUTE format(
      'ALTER FUNCTION public.sync_user_role_flags() OWNER TO %I', tbl_owner);
  END IF;
END
$sync_role_owner$;

GRANT UPDATE (is_expert, credentialed_researcher)
  ON public.users TO service_role;

-- 7. RLS policies
DROP POLICY IF EXISTS user_roles_admin_or_self_read ON public.user_roles;
CREATE POLICY user_roles_admin_or_self_read ON public.user_roles
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin') OR user_id = auth.uid());

DROP POLICY IF EXISTS user_roles_no_self_write ON public.user_roles;
CREATE POLICY user_roles_no_self_write ON public.user_roles
  FOR ALL TO authenticated
  USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS admin_audit_admin_read ON public.admin_audit;
CREATE POLICY admin_audit_admin_read ON public.admin_audit
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS admin_audit_no_client_write ON public.admin_audit;
CREATE POLICY admin_audit_no_client_write ON public.admin_audit
  FOR ALL TO authenticated
  USING (false) WITH CHECK (false);

-- 8. Refactor existing api_usage / sync_failures predicates from is_expert → admin role
--    Note: the original policies were named with a different convention; we drop
--    both the historical and the new name for idempotency.
DROP POLICY IF EXISTS "api_usage_read_admin"     ON public.api_usage;
DROP POLICY IF EXISTS api_usage_expert_read       ON public.api_usage;
DROP POLICY IF EXISTS api_usage_admin_read        ON public.api_usage;
CREATE POLICY api_usage_admin_read ON public.api_usage
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS "sync_failures_read_admin" ON public.sync_failures;
DROP POLICY IF EXISTS sync_failures_expert_read   ON public.sync_failures;
DROP POLICY IF EXISTS sync_failures_admin_read    ON public.sync_failures;
CREATE POLICY sync_failures_admin_read ON public.sync_failures
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- 8b. expert_applications admin-read (PR #83)
-- Originally only had read_own RLS, so the admin overview's "pending expert
-- apps" KPI couldn't read from the client (the Experts queue tab worked
-- only because it queries via the service-role-bypassing AdminExpertsView).
-- Lives in this block (post-has_role()) to avoid the forward reference
-- bug that would happen if defined alongside the table at line ~1140.
DROP POLICY IF EXISTS "expert_apps_read_admin" ON public.expert_applications;
CREATE POLICY "expert_apps_read_admin" ON public.expert_applications
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- 8c. karma_events admin-read (PR #86 review)
-- Originally only had self_read RLS, so the admin karma view's
-- "last 50 events" panel filtered down to the admin's own events.
-- This policy lets admins see platform-wide karma activity.
-- Lives in this block (post-has_role()) to avoid the forward reference
-- bug that would happen if defined alongside the table at line ~1592.
DROP POLICY IF EXISTS "karma_events_admin_read" ON public.karma_events;
CREATE POLICY "karma_events_admin_read" ON public.karma_events
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- 9. Grants
GRANT SELECT                          ON public.user_roles  TO authenticated;
GRANT SELECT                          ON public.admin_audit TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE  ON public.user_roles  TO service_role;
GRANT SELECT, INSERT                  ON public.admin_audit TO service_role;

GRANT EXECUTE ON FUNCTION public.refresh_taxon_rarity() TO service_role;

-- =====================================================================
-- Module 25 — Profile Privacy & Public Profile (v1.2.0)
-- See docs/specs/modules/25-profile-privacy.md
-- =====================================================================

-- 19-key privacy matrix on users. Backed by JSONB so new facets are
-- additive (a missing key falls back to 'public' in can_see_facet).
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS profile_privacy jsonb NOT NULL DEFAULT '{
    "profile":          "public",
    "real_name":        "signed_in",
    "bio":              "public",
    "location":         "signed_in",
    "stats_counts":     "public",
    "observation_map":  "public",
    "calendar_heatmap": "public",
    "taxonomic_donut":  "public",
    "top_species":      "public",
    "streak":           "signed_in",
    "badges":           "public",
    "activity_feed":    "signed_in",
    "validation_rep":   "public",
    "obs_list":         "public",
    "watchlist":        "private",
    "goals":            "private",
    "karma_total":      "public",
    "expertise":        "public",
    "pokedex":          "public"
  }'::jsonb,
  ADD COLUMN IF NOT EXISTS dismissed_privacy_intro_at timestamptz;

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS onboarding_completed_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_users_profile_privacy
  ON public.users USING gin (profile_privacy jsonb_path_ops);

-- One-shot backfill of profile facet from the legacy boolean. The
-- WHERE guard makes this idempotent — only rows whose facet still
-- disagrees with the boolean are touched.
UPDATE public.users
SET profile_privacy = jsonb_set(
  profile_privacy,
  '{profile}',
  CASE WHEN profile_public THEN '"public"'::jsonb ELSE '"signed_in"'::jsonb END
)
WHERE profile_privacy ->> 'profile' IS DISTINCT FROM
      CASE WHEN profile_public THEN 'public' ELSE 'signed_in' END;

-- Single source of truth for facet visibility. Owner always passes;
-- anyone else gets the matrix's per-facet level. Missing key →
-- 'signed_in' (forward-compat: new facets shipped before a migration
-- backfills the matrix default to opt-in privacy for anonymous viewers).
CREATE OR REPLACE FUNCTION public.can_see_facet(
  target uuid,
  facet  text,
  viewer uuid DEFAULT NULL
) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT CASE
    WHEN viewer IS NOT NULL AND viewer = target THEN true
    ELSE (
      SELECT CASE COALESCE(profile_privacy ->> facet, 'signed_in')
        WHEN 'public'    THEN true
        WHEN 'signed_in' THEN viewer IS NOT NULL
        WHEN 'private'   THEN false
        ELSE false
      END
      FROM public.users
      WHERE id = target
    )
  END;
$$;

GRANT EXECUTE ON FUNCTION public.can_see_facet(uuid, text, uuid)
  TO anon, authenticated;

-- Batched companion — one round-trip for all facets a page needs.
CREATE OR REPLACE FUNCTION public.can_see_facets(
  target uuid,
  facets text[],
  viewer uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT jsonb_object_agg(f, public.can_see_facet(target, f, viewer))
  FROM unnest(facets) AS f;
$$;

GRANT EXECUTE ON FUNCTION public.can_see_facets(uuid, text[], uuid)
  TO anon, authenticated;

-- A member's display name, as far as the caller may see it: NULL unless the
-- member's own `real_name` setting allows it (signed-in people by default).
-- Use this, not users.display_name, wherever a view or RPC that signed-out
-- visitors can read returns a name.
CREATE OR REPLACE FUNCTION public.member_name(p_user_id uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT u.display_name
    FROM public.users u
   WHERE u.id = p_user_id
     AND public.can_see_facet(u.id, 'real_name', auth.uid());
$$;
REVOKE EXECUTE ON FUNCTION public.member_name(uuid) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.member_name(uuid) TO anon, authenticated, service_role;

-- Owner-only updates of the matrix.
DROP POLICY IF EXISTS "users_update_self_privacy" ON public.users;
CREATE POLICY "users_update_self_privacy" ON public.users
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = id)
  WITH CHECK ((SELECT auth.uid()) = id);

-- Column-level UPDATE grant for `authenticated`. RLS WITH CHECK can only
-- gate rows, not columns, so column-level GRANTs are the mechanism that
-- prevents a user from self-elevating `is_expert` /
-- `credentialed_researcher` / `karma_total` / streak counters etc. via a
-- handcrafted REST call. The ALL-TABLES grant earlier in this file
-- (`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public
-- TO authenticated`) covers everything else; here we narrow public.users
-- specifically.
--
-- **Inventory:** see `docs/specs/infra/users-column-grants.md` for the
-- full per-column writer table + the SECURITY DEFINER checklist for new
-- triggers. Adding a column to either side here MUST update that doc.
REVOKE UPDATE ON public.users FROM authenticated;
GRANT UPDATE (
  username,
  display_name,
  bio,
  avatar_url,
  region_primary,
  preferred_lang,
  observer_license,
  profile_public,
  gamification_opt_in,
  streak_digest_opt_in,
  profile_privacy,
  dismissed_privacy_intro_at,
  expert_taxa
) ON public.users TO authenticated;
-- M28 columns (country_code, country_code_source, hide_from_leaderboards)
-- are GRANTed separately in the M28 block far below, after their ALTER
-- TABLE … ADD COLUMN runs. Don't list them here — would forward-reference
-- columns that don't exist yet on a fresh apply.

-- Observation pins for the public observation_map facet. Honours
-- obscure_level + location_obscured: sensitive species → coarsened to
-- ~11 km grid, 'private' obs filtered out entirely. Visibility gate
-- runs in the WHERE clause itself so client code never sees a row it
-- shouldn't.
CREATE OR REPLACE VIEW public.profile_observation_pins AS
SELECT
  o.observer_id,
  o.id AS observation_id,
  -- 2026-06 audit F1: location_public (obscured for sensitive rows, precise
  -- only when obscure_level='none'). The previous CASE fell back to the
  -- precise location when a sensitive row had no obscured point, and — being
  -- a security_invoker view — would now fail the column-level SELECT grant.
  o.location_public AS location,
  i.scientific_name,
  i.is_research_grade,
  o.observed_at
FROM public.observations o
LEFT JOIN public.identifications i
  ON i.observation_id = o.id AND i.is_primary = true
WHERE
  o.sync_status = 'synced'
  AND o.obscure_level <> 'full'
  AND public.can_see_facet(o.observer_id, 'observation_map', (SELECT auth.uid()));

GRANT SELECT ON public.profile_observation_pins TO anon, authenticated;

-- Aggregate counts gated by the stats_counts facet. The
-- kingdoms_validated count is the distinct-kingdom set across the
-- user's research-grade IDs; matches the "kingdoms" stat module 22
-- derives elsewhere.
CREATE OR REPLACE VIEW public.profile_stats_counts AS
SELECT
  u.id AS owner_id,
  COALESCE((
    SELECT count(*) FROM public.observations o
     WHERE o.observer_id = u.id
       AND o.sync_status = 'synced'
       AND o.obscure_level <> 'full'
  ), 0) AS total_observations,
  COALESCE((
    SELECT count(*) FROM public.observations o
     JOIN public.identifications i
       ON i.observation_id = o.id AND i.is_primary = true
     WHERE o.observer_id = u.id
       AND o.sync_status = 'synced'
       AND o.obscure_level <> 'full'
       AND i.is_research_grade = true
  ), 0) AS research_grade_count,
  COALESCE((
    SELECT count(DISTINCT t.kingdom) FROM public.observations o
     JOIN public.identifications i
       ON i.observation_id = o.id AND i.is_primary = true
     JOIN public.taxa t ON t.id = i.taxon_id
     WHERE o.observer_id = u.id
       AND o.sync_status = 'synced'
       AND o.obscure_level <> 'full'
       AND i.is_research_grade = true
       AND t.kingdom IS NOT NULL
  ), 0) AS kingdoms_validated
FROM public.users u
WHERE public.can_see_facet(u.id, 'stats_counts', (SELECT auth.uid()));

GRANT SELECT ON public.profile_stats_counts TO anon, authenticated;

-- Module 23 hand-off: replace the open user_expertise_public_read
-- policy with a facet-gated equivalent. The drop+create is idempotent;
-- re-running module 23's migration after this lands does not regress
-- the gate (its policy creation also DROPs first, but the name has
-- diverged — superseded by user_expertise_facet_read here).
DROP POLICY IF EXISTS user_expertise_public_read ON public.user_expertise;
DROP POLICY IF EXISTS user_expertise_facet_read  ON public.user_expertise;
CREATE POLICY user_expertise_facet_read ON public.user_expertise
  FOR SELECT USING (
    public.can_see_facet(user_id, 'expertise', (SELECT auth.uid()))
  );

-- Defence-in-depth: fold the privacy-matrix `profile` facet into the four
-- legacy public-read policies that still gate on `users.profile_public`.
-- The matrix and the boolean stay dual-written by PrivacyMatrix.astro and
-- StreakCard.astro during the deprecation window, so either side opening
-- the gate is enough — but if PrivacyMatrix forgets to flip the boolean,
-- can_see_facet still does the right thing.
DROP POLICY IF EXISTS user_badges_public_read ON public.user_badges;
CREATE POLICY user_badges_public_read ON public.user_badges FOR SELECT
  USING (
    revoked_at IS NULL
    AND user_id IN (
      SELECT id FROM public.users
      WHERE gamification_opt_in = true
        AND (
          profile_public = true
          OR public.can_see_facet(id, 'profile', (SELECT auth.uid()))
        )
    )
  );

DROP POLICY IF EXISTS streaks_public_read ON public.user_streaks;
CREATE POLICY streaks_public_read ON public.user_streaks FOR SELECT
  USING (
    user_id IN (
      SELECT id FROM public.users
      WHERE gamification_opt_in = true
        AND (
          profile_public = true
          OR public.can_see_facet(id, 'profile', (SELECT auth.uid()))
        )
    )
  );

DROP POLICY IF EXISTS follows_public_read ON public.follows;
CREATE POLICY follows_public_read ON public.follows FOR SELECT
  USING (
    follower_id IN (
      SELECT id FROM public.users
      WHERE profile_public = true
         OR public.can_see_facet(id, 'profile', (SELECT auth.uid()))
    )
    OR followee_id IN (
      SELECT id FROM public.users
      WHERE profile_public = true
         OR public.can_see_facet(id, 'profile', (SELECT auth.uid()))
    )
  );

DROP POLICY IF EXISTS activity_public_read ON public.activity_events;
CREATE POLICY activity_public_read ON public.activity_events FOR SELECT
  USING (
    visibility = 'public'
    AND actor_id IN (
      SELECT id FROM public.users
      WHERE profile_public = true
         OR public.can_see_facet(id, 'profile', (SELECT auth.uid()))
    )
  );
-- ============ Module 25 v1.2.1 — richer profile views ============
-- Depends on v1.2.0 (sister PR): users.profile_privacy, can_see_facet(),
-- can_see_facets(), profile_observation_pins, profile_stats_counts,
-- users_update_self_privacy policy, user_expertise_facet_read policy.
-- This block is append-only; v1.2.0 lands its block before this one.

-- Calendar heatmap — daily bucket of synced observations, last 365 days.
CREATE OR REPLACE VIEW public.profile_calendar_buckets AS
SELECT
  o.observer_id          AS user_id,
  (o.observed_at AT TIME ZONE 'UTC')::date AS bucket_date,
  COUNT(*)::int          AS daily_count
FROM public.observations o
WHERE
  o.sync_status = 'synced'
  AND o.observed_at >= (now() - interval '365 days')
  AND public.can_see_facet(o.observer_id, 'calendar_heatmap', (SELECT auth.uid()))
GROUP BY o.observer_id, (o.observed_at AT TIME ZONE 'UTC')::date;

GRANT SELECT ON public.profile_calendar_buckets TO anon, authenticated;

-- Taxonomic donut — kingdom-level breakdown of synced obs.
CREATE OR REPLACE VIEW public.profile_taxonomic_donut AS
SELECT
  o.observer_id   AS user_id,
  COALESCE(t.kingdom, 'Unknown') AS kingdom,
  COUNT(*)::int   AS obs_count,
  COUNT(DISTINCT i.taxon_id)::int AS species_count
FROM public.observations o
JOIN public.identifications i
  ON i.observation_id = o.id AND i.is_primary = true
LEFT JOIN public.taxa t ON t.id = i.taxon_id
WHERE
  o.sync_status = 'synced'
  AND public.can_see_facet(o.observer_id, 'taxonomic_donut', (SELECT auth.uid()))
GROUP BY o.observer_id, COALESCE(t.kingdom, 'Unknown');

GRANT SELECT ON public.profile_taxonomic_donut TO anon, authenticated;

-- Top species — top 12 species per user, with thumbnail from primary photo.
CREATE OR REPLACE VIEW public.profile_top_species AS
WITH counted AS (
  SELECT
    o.observer_id AS user_id,
    i.taxon_id,
    i.scientific_name,
    COUNT(*)::int AS obs_count,
    -- Postgres has no min(uuid); cast through text. Surgical fix; semantic
    -- (smallest uuid lexicographically) is unchanged from the prior code.
    MIN(o.id::text)::uuid AS sample_obs_id
  FROM public.observations o
  JOIN public.identifications i
    ON i.observation_id = o.id AND i.is_primary = true
  WHERE
    o.sync_status = 'synced'
    AND o.obscure_level <> 'full'
    AND public.can_see_facet(o.observer_id, 'top_species', (SELECT auth.uid()))
  GROUP BY o.observer_id, i.taxon_id, i.scientific_name
),
ranked AS (
  SELECT *,
         row_number() OVER (PARTITION BY user_id ORDER BY obs_count DESC, scientific_name ASC) AS rnk
  FROM counted
)
SELECT
  r.user_id,
  r.taxon_id,
  r.scientific_name,
  r.obs_count,
  m.url AS thumbnail_url
FROM ranked r
LEFT JOIN LATERAL (
  SELECT mf.url FROM public.media_files mf
  WHERE mf.observation_id = r.sample_obs_id
  ORDER BY mf.is_primary DESC NULLS LAST, mf.created_at ASC
  LIMIT 1
) m ON true
WHERE r.rnk <= 12;

GRANT SELECT ON public.profile_top_species TO anon, authenticated;

-- Validation reputation — counts of identifications submitted as voter and
-- those that promoted to research-grade.
CREATE OR REPLACE VIEW public.profile_validation_reputation AS
SELECT
  i.validated_by AS user_id,
  COUNT(*)::int  AS identifications_submitted,
  COUNT(*) FILTER (WHERE i.is_research_grade = true)::int AS promoted_research_grade,
  COUNT(*) FILTER (WHERE i.is_primary = true)::int AS accepted_as_primary
FROM public.identifications i
WHERE
  i.validated_by IS NOT NULL
  AND public.can_see_facet(i.validated_by, 'validation_rep', (SELECT auth.uid()))
GROUP BY i.validated_by;

GRANT SELECT ON public.profile_validation_reputation TO anon, authenticated;

-- Badges visible — list of unlocked badges per user.
CREATE OR REPLACE VIEW public.profile_badges_visible AS
SELECT
  ub.user_id,
  ub.badge_key,
  b.tier,
  b.category,
  b.name_en,
  b.name_es,
  b.description_en,
  b.description_es,
  ub.awarded_at
FROM public.user_badges ub
JOIN public.badges b ON b.key = ub.badge_key
WHERE
  ub.revoked_at IS NULL
  AND public.can_see_facet(ub.user_id, 'badges', (SELECT auth.uid()));

GRANT SELECT ON public.profile_badges_visible TO anon, authenticated;

-- Activity feed — recent activity_events filtered by the activity_feed facet.
CREATE OR REPLACE VIEW public.profile_activity_feed AS
SELECT
  ae.actor_id     AS user_id,
  ae.id           AS event_id,
  ae.kind         AS event_kind,
  ae.subject_id,
  ae.payload,
  ae.created_at
FROM public.activity_events ae
WHERE public.can_see_facet(ae.actor_id, 'activity_feed', (SELECT auth.uid()));

GRANT SELECT ON public.profile_activity_feed TO anon, authenticated;

-- Karma + top expertise — gated by karma_total facet. When karma_total is
-- hidden, no row is emitted; when it's visible but expertise is hidden, the
-- top_expertise aggregate is returned as an empty array.
CREATE OR REPLACE VIEW public.profile_karma AS
SELECT
  u.id               AS user_id,
  u.username,
  u.karma_total,
  u.karma_updated_at,
  CASE
    WHEN public.can_see_facet(u.id, 'expertise', (SELECT auth.uid()))
      THEN (
        SELECT jsonb_agg(jsonb_build_object(
                 'taxon_id',        e.taxon_id,
                 'scientific_name', t.scientific_name,
                 'score',           e.score
               ) ORDER BY e.score DESC)
        FROM (
          SELECT * FROM public.user_expertise
          WHERE user_id = u.id
          ORDER BY score DESC
          LIMIT 5
        ) e
        JOIN public.taxa t ON t.id = e.taxon_id
      )
    ELSE '[]'::jsonb
  END AS top_expertise
FROM public.users u
WHERE public.can_see_facet(u.id, 'karma_total', (SELECT auth.uid()));

GRANT SELECT ON public.profile_karma TO anon, authenticated;

-- M34 dependency — forward-declare taxa.slug before profile_pokedex / taxa_thumbnails
-- reference it. The canonical ALTER lives later in the file (idempotent), but
-- db-validate's top-to-bottom replay needs the column to exist here.
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS slug text;

-- #1221 dependency — forward-declare observations.vital_status (canonical
-- ALTER with the same CHECK lives in the #941 block below) so the views
-- here can skip dead-organism photos on a fresh top-to-bottom apply.
ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS vital_status text
    CHECK (vital_status IN ('alive','dead','injured','unknown'));

-- Pokédex — every taxon the user has observed, joined to taxon_rarity.
-- M34 (2026-05-06): added common_name_*, slug, endemic_mx, nom059_status,
-- thumbnail_url for the visual redesign. Existing column order preserved.
CREATE OR REPLACE VIEW public.profile_pokedex AS
WITH base AS (
  SELECT
    o.observer_id    AS user_id,
    i.taxon_id,
    COALESCE(t.scientific_name, i.scientific_name) AS scientific_name,
    t.kingdom,
    tr.bucket        AS rarity_bucket,
    MIN(o.observed_at)    AS first_observed_at,
    -- sample_obs_id picks the user's earliest observation of this taxon as
    -- the source of the dex thumbnail. Same MIN(uuid::text)::uuid trick as
    -- profile_top_species — Postgres has no min(uuid).
    MIN(o.id::text)::uuid AS sample_obs_id,
    COUNT(*)::int    AS obs_count,
    t.common_name_es,
    t.common_name_en,
    t.slug,
    t.is_endemic_mexico   AS endemic_mx,
    t.nom059_status
  FROM public.observations o
  JOIN public.identifications i
    ON i.observation_id = o.id AND i.is_primary = true
  LEFT JOIN public.taxa t          ON t.id = i.taxon_id
  LEFT JOIN public.taxon_rarity tr ON tr.taxon_id = i.taxon_id
  WHERE
    o.sync_status = 'synced'
    -- 2026-06 audit F3: was `<> 'private'` — a value the obscure_level enum
    -- never holds (none/0.1deg/0.2deg/5km/full), so the filter was a no-op
    -- and fully-obscured observations leaked into the dex. Sibling views
    -- (profile_observation_pins, profile_stats_counts) use `<> 'full'`.
    AND o.obscure_level <> 'full'
    AND i.scientific_name IS NOT NULL
    AND public.can_see_facet(o.observer_id, 'pokedex', (SELECT auth.uid()))
  GROUP BY
    o.observer_id, i.taxon_id,
    COALESCE(t.scientific_name, i.scientific_name),
    t.kingdom, tr.bucket,
    t.common_name_es, t.common_name_en, t.slug,
    t.is_endemic_mexico, t.nom059_status
)
SELECT
  b.user_id,
  b.taxon_id,
  b.scientific_name,
  b.kingdom,
  b.rarity_bucket,
  b.first_observed_at,
  b.obs_count,
  b.common_name_es,
  b.common_name_en,
  b.slug,
  b.endemic_mx,
  b.nom059_status,
  -- #1221: the dex is public (/u/dex/), so the thumbnail is the earliest
  -- non-sensitive photo of this taxon by this observer (not just the
  -- sample observation, which may be graphic or a dead organism).
  (SELECT mf.url
     FROM public.media_files mf
     JOIN public.observations so ON so.id = mf.observation_id
     JOIN public.identifications si
       ON si.observation_id = so.id AND si.is_primary = true
    WHERE so.observer_id = b.user_id
      AND (si.taxon_id = b.taxon_id
           OR (b.taxon_id IS NULL AND si.taxon_id IS NULL AND si.scientific_name = b.scientific_name))
      AND so.sync_status = 'synced'
      AND so.obscure_level <> 'full'
      AND so.content_sensitive = false
      AND so.vital_status IS DISTINCT FROM 'dead'
    ORDER BY so.observed_at ASC, mf.is_primary DESC NULLS LAST, mf.created_at ASC
    LIMIT 1) AS thumbnail_url
FROM base b;

GRANT SELECT ON public.profile_pokedex TO anon, authenticated;


-- ═════════════════════════════════════════════════════════════════════
-- Module 34 — Pokédex/Especies visual redesign (2026-05-06)
-- Adds: taxa_thumbnails, featured_species_current, mv_platform_stats,
-- suggest_pokedex_target, and extends profile_pokedex.
-- Spec: docs/superpowers/specs/2026-05-06-pokedex-especies-visual-design.md
-- ═════════════════════════════════════════════════════════════════════

-- taxa_thumbnails: one representative photo URL per taxon, picked from the
-- most-recent synced primary identification's primary photo. Used by
-- ExploreSpeciesView and FeaturedSpeciesCard.
CREATE OR REPLACE VIEW public.taxa_thumbnails AS
SELECT
  t.id AS taxon_id,
  (SELECT mf.url
     FROM public.media_files mf
     JOIN public.observations o ON o.id = mf.observation_id
     JOIN public.identifications i ON i.observation_id = o.id
    WHERE i.is_primary = true
      AND i.taxon_id = t.id
      AND o.sync_status = 'synced'
      AND o.obscure_level <> 'full'
      -- #1221: never pick a graphic / dead-organism photo as the species image.
      AND o.content_sensitive = false
      AND o.vital_status IS DISTINCT FROM 'dead'
    ORDER BY mf.is_primary DESC NULLS LAST, mf.created_at DESC
    LIMIT 1) AS thumbnail_url
FROM public.taxa t;

GRANT SELECT ON public.taxa_thumbnails TO anon, authenticated;

-- featured_species_current: weekly-stable random pick of one species that's
-- rare/endemic/protected AND has at least one synced obs with a photo in
-- the last 90 days. Selection is deterministic per ISO week, so the same
-- species shows for everyone Mon–Sun. Used by EspeciesHero.
CREATE OR REPLACE VIEW public.featured_species_current AS
WITH eligible AS (
  SELECT
    t.id            AS taxon_id,
    t.scientific_name,
    t.common_name_es,
    t.common_name_en,
    t.slug,
    t.kingdom,
    t.is_endemic_mexico,
    t.nom059_status,
    tr.bucket       AS rarity_bucket
  FROM public.taxa t
  LEFT JOIN public.taxon_rarity tr ON tr.taxon_id = t.id
  WHERE EXISTS (
    SELECT 1
      FROM public.media_files mf
      JOIN public.observations o   ON o.id = mf.observation_id
      JOIN public.identifications i ON i.observation_id = o.id
     WHERE i.is_primary = true
       AND i.taxon_id = t.id
       AND o.sync_status = 'synced'
       AND o.obscure_level <> 'full'
       AND o.content_sensitive = false
       AND o.vital_status IS DISTINCT FROM 'dead'
       AND o.observed_at > now() - interval '90 days'
  )
  AND (
    COALESCE(tr.bucket, 1) >= 4
    OR t.is_endemic_mexico = true
    OR t.nom059_status IN ('E', 'A', 'Pr')
  )
)
SELECT
  e.*,
  (SELECT mf.url
     FROM public.media_files mf
     JOIN public.observations o   ON o.id = mf.observation_id
     JOIN public.identifications i ON i.observation_id = o.id
    WHERE i.is_primary = true
      AND i.taxon_id = e.taxon_id
      AND o.sync_status = 'synced'
      AND o.obscure_level <> 'full'
      AND o.content_sensitive = false
      AND o.vital_status IS DISTINCT FROM 'dead'
    ORDER BY mf.is_primary DESC NULLS LAST, mf.created_at DESC
    LIMIT 1) AS thumbnail_url
FROM eligible e
ORDER BY md5(e.taxon_id::text || to_char(date_trunc('week', now()), 'YYYY-IW'))
LIMIT 1;

GRANT SELECT ON public.featured_species_current TO anon, authenticated;


-- ═════════════════════════════════════════════════════════════════════
-- Module 27 — Establishment Means (organism origin)
-- Requested by Eugenio Padilla, 2026-04-28.
-- Darwin Core: establishmentMeans / occurrenceStatus field.
-- ═════════════════════════════════════════════════════════════════════

ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS establishment_means text NOT NULL DEFAULT 'wild'
    CHECK (establishment_means IN ('wild','cultivated','captive','uncertain'));

COMMENT ON COLUMN public.observations.establishment_means IS
  'Darwin Core establishmentMeans. wild=native wild individual; '
  'cultivated=planted/cultivated plant or managed population; '
  'captive=domestic animal, zoo, aquarium; uncertain=observer not sure.';

-- Backfill existing rows (all pre-existing observations assumed wild —
-- the only reasonable default for a biodiversity app in the field).
UPDATE public.observations SET establishment_means = 'wild'
  WHERE establishment_means IS DISTINCT FROM 'wild';

-- Index for diversity queries filtering by establishment_means = 'wild'.
CREATE INDEX IF NOT EXISTS idx_obs_establishment_means
  ON public.observations(establishment_means);

-- =====================================================================
-- Module 26 — social graph + reactions (2026-04-28)
-- =====================================================================

-- 1) follows
-- Note: public.follows was first defined in v1.0 (module 08, line ~792)
-- with only (follower_id, followee_id, created_at). Module 26 extends it
-- with tier/status/requested_at/accepted_at + CHECK constraints. We use
-- ALTER TABLE ADD COLUMN IF NOT EXISTS so existing prod DBs (where the
-- v1.0 definition already created the table) get the new columns rather
-- than silently no-op'ing on CREATE TABLE IF NOT EXISTS.
ALTER TABLE public.follows
  ADD COLUMN IF NOT EXISTS tier         text        NOT NULL DEFAULT 'follower',
  ADD COLUMN IF NOT EXISTS status       text        NOT NULL DEFAULT 'accepted',
  ADD COLUMN IF NOT EXISTS requested_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS accepted_at  timestamptz;

DO $$ BEGIN
  ALTER TABLE public.follows ADD CONSTRAINT follows_tier_check   CHECK (tier IN ('follower', 'collaborator'));
EXCEPTION WHEN duplicate_object OR invalid_table_definition THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.follows ADD CONSTRAINT follows_status_check CHECK (status IN ('pending', 'accepted'));
EXCEPTION WHEN duplicate_object OR invalid_table_definition THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.follows ADD CONSTRAINT follows_no_self      CHECK (follower_id <> followee_id);
EXCEPTION WHEN duplicate_object OR invalid_table_definition THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_follows_followee_status
  ON public.follows(followee_id, status);
CREATE INDEX IF NOT EXISTS idx_follows_follower_status
  ON public.follows(follower_id, status);

ALTER TABLE public.follows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS follows_read ON public.follows;
CREATE POLICY follows_read ON public.follows FOR SELECT USING (
  -- Owners always see their edges; everyone else sees only accepted edges
  follower_id = auth.uid()
  OR followee_id = auth.uid()
  OR status = 'accepted'
);

DROP POLICY IF EXISTS follows_owner_write ON public.follows;
CREATE POLICY follows_owner_write ON public.follows FOR INSERT
  WITH CHECK (follower_id = auth.uid());

DROP POLICY IF EXISTS follows_followee_update ON public.follows;
CREATE POLICY follows_followee_update ON public.follows FOR UPDATE
  USING (followee_id = auth.uid())
  WITH CHECK (followee_id = auth.uid());

DROP POLICY IF EXISTS follows_owner_delete ON public.follows;
CREATE POLICY follows_owner_delete ON public.follows FOR DELETE
  USING (follower_id = auth.uid() OR followee_id = auth.uid());

-- Approval is the followee's to give. Every client write runs as the
-- signed-in user (the follow Edge Function forwards the caller's JWT), and
-- RLS lets a follower insert or update their own row, so the rules live
-- here: a follower's edge that needs approval (collaborator tier, or a
-- private profile) is stored as pending whatever the request says, the
-- followee may only accept or keep it, and neither side may move an edge to
-- another pair of users. Writes without a JWT (service_role, cron, admin)
-- are left alone.
CREATE OR REPLACE FUNCTION public.follows_approval_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_needs_approval boolean;
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND (NEW.follower_id IS DISTINCT FROM OLD.follower_id
                           OR NEW.followee_id IS DISTINCT FROM OLD.followee_id) THEN
    RAISE EXCEPTION 'follows: an edge cannot be moved to other users'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' AND v_uid = OLD.followee_id AND v_uid <> OLD.follower_id THEN
    IF NEW.tier IS DISTINCT FROM OLD.tier
       OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
      RAISE EXCEPTION 'follows: the followee may only accept a request'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  SELECT NEW.tier = 'collaborator'
         OR coalesce(u.profile_privacy ->> 'profile', 'signed_in') = 'private'
    INTO v_needs_approval
    FROM public.users u
   WHERE u.id = NEW.followee_id;

  IF coalesce(v_needs_approval, NEW.tier = 'collaborator')
     AND NEW.status = 'accepted'
     AND NOT (TG_OP = 'UPDATE' AND OLD.status = 'accepted' AND OLD.tier = NEW.tier) THEN
    NEW.status := 'pending';
    NEW.accepted_at := NULL;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS follows_approval_guard ON public.follows;
CREATE TRIGGER follows_approval_guard
  BEFORE INSERT OR UPDATE ON public.follows
  FOR EACH ROW EXECUTE FUNCTION public.follows_approval_guard();

-- 2) Counters on users
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS follower_count   integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS following_count  integer NOT NULL DEFAULT 0;

-- 3) Counter trigger.
-- SECURITY DEFINER is REQUIRED because the function UPDATEs
-- public.users.{follower_count, following_count}, which the column-level
-- REVOKE/GRANT pattern (`grants_locked_columns` block above) does NOT
-- expose to invoker roles. Without this, the trigger fails with
-- "permission denied for table users" and the parent INSERT into
-- follows is rolled back — surfaces as a 400 from the follow Edge
-- Function.
CREATE OR REPLACE FUNCTION public.tg_follows_counter()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF (TG_OP = 'INSERT') THEN
    IF NEW.status = 'accepted' THEN
      UPDATE public.users SET follower_count  = follower_count  + 1 WHERE id = NEW.followee_id;
      UPDATE public.users SET following_count = following_count + 1 WHERE id = NEW.follower_id;
    END IF;
    RETURN NEW;
  ELSIF (TG_OP = 'UPDATE') THEN
    IF OLD.status <> 'accepted' AND NEW.status = 'accepted' THEN
      UPDATE public.users SET follower_count  = follower_count  + 1 WHERE id = NEW.followee_id;
      UPDATE public.users SET following_count = following_count + 1 WHERE id = NEW.follower_id;
    ELSIF OLD.status = 'accepted' AND NEW.status <> 'accepted' THEN
      UPDATE public.users SET follower_count  = GREATEST(follower_count  - 1, 0) WHERE id = NEW.followee_id;
      UPDATE public.users SET following_count = GREATEST(following_count - 1, 0) WHERE id = NEW.follower_id;
    END IF;
    RETURN NEW;
  ELSIF (TG_OP = 'DELETE') THEN
    IF OLD.status = 'accepted' THEN
      UPDATE public.users SET follower_count  = GREATEST(follower_count  - 1, 0) WHERE id = OLD.followee_id;
      UPDATE public.users SET following_count = GREATEST(following_count - 1, 0) WHERE id = OLD.follower_id;
    END IF;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS follows_counter_trigger ON public.follows;
CREATE TRIGGER follows_counter_trigger
  AFTER INSERT OR UPDATE OR DELETE ON public.follows
  FOR EACH ROW EXECUTE FUNCTION public.tg_follows_counter();

-- 4) Backfill counters (idempotent)
UPDATE public.users u SET
  follower_count  = (SELECT count(*) FROM public.follows WHERE followee_id = u.id AND status = 'accepted'),
  following_count = (SELECT count(*) FROM public.follows WHERE follower_id = u.id AND status = 'accepted');

-- 5) Social privacy helpers
CREATE OR REPLACE FUNCTION public.social_visible_to(viewer uuid, owner uuid)
RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT
    viewer IS NOT NULL AND (
      viewer = owner
      OR EXISTS (
        SELECT 1 FROM public.follows f
         WHERE f.follower_id = viewer
           AND f.followee_id = owner
           AND f.status      = 'accepted'
      )
    );
$$;

CREATE OR REPLACE FUNCTION public.is_collaborator_of(viewer uuid, owner uuid)
RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT viewer IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.follows f
     WHERE f.follower_id = viewer
       AND f.followee_id = owner
       AND f.tier        = 'collaborator'
       AND f.status      = 'accepted'
  );
$$;

GRANT EXECUTE ON FUNCTION public.social_visible_to(uuid, uuid) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_collaborator_of(uuid, uuid) TO anon, authenticated;

-- 6) Collaborators inherit credentialed-researcher coord-precision unlock
DROP POLICY IF EXISTS obs_collaborator_read ON public.observations;
CREATE POLICY obs_collaborator_read ON public.observations FOR SELECT
  USING (
    obscure_level <> 'full'
    AND public.is_collaborator_of(auth.uid(), observer_id)
  );

-- 7-pre) blocks (must exist before any reaction policy that references it)
-- Originally defined as section 10 below — moved up because the reaction
-- policies in sections 7/8/9 subquery public.blocks. Keeping CREATE TABLE
-- here and policies further down would also work, but co-locating keeps
-- the section coherent.
CREATE TABLE IF NOT EXISTS public.blocks (
  blocker_id  uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  blocked_id  uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON public.blocks(blocked_id);

ALTER TABLE public.blocks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS blocks_owner_read ON public.blocks;
CREATE POLICY blocks_owner_read ON public.blocks FOR SELECT
  USING (blocker_id = auth.uid());

DROP POLICY IF EXISTS blocks_owner_write ON public.blocks;
CREATE POLICY blocks_owner_write ON public.blocks FOR INSERT
  WITH CHECK (blocker_id = auth.uid());

DROP POLICY IF EXISTS blocks_owner_delete ON public.blocks;
CREATE POLICY blocks_owner_delete ON public.blocks FOR DELETE
  USING (blocker_id = auth.uid());

-- 7) observation_reactions
CREATE TABLE IF NOT EXISTS public.observation_reactions (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid        NOT NULL REFERENCES public.users(id)        ON DELETE CASCADE,
  observation_id uuid        NOT NULL REFERENCES public.observations(id) ON DELETE CASCADE,
  kind           text        NOT NULL
                             CHECK (kind IN ('fave','agree_id','needs_id','confirm_id','helpful')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id, observation_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_obsreact_obs_kind
  ON public.observation_reactions(observation_id, kind);
CREATE INDEX IF NOT EXISTS idx_obsreact_user
  ON public.observation_reactions(user_id, created_at DESC);

ALTER TABLE public.observation_reactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS obsreact_read ON public.observation_reactions;
CREATE POLICY obsreact_read ON public.observation_reactions FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.observations o
       WHERE o.id = observation_reactions.observation_id
         AND (
           o.observer_id = auth.uid()
           OR (
             o.obscure_level <> 'full'
             AND public.can_see_facet(o.observer_id, 'observations', auth.uid())
           )
           OR public.is_collaborator_of(auth.uid(), o.observer_id)
         )
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.blocks b
       WHERE (b.blocker_id = auth.uid() AND b.blocked_id = observation_reactions.user_id)
          OR (b.blocked_id = auth.uid() AND b.blocker_id = observation_reactions.user_id)
    )
  );

DROP POLICY IF EXISTS obsreact_write ON public.observation_reactions;
CREATE POLICY obsreact_write ON public.observation_reactions FOR INSERT
  WITH CHECK (user_id = auth.uid() AND public.may_interact_with('observation', observation_id));

DROP POLICY IF EXISTS obsreact_delete ON public.observation_reactions;
CREATE POLICY obsreact_delete ON public.observation_reactions FOR DELETE
  USING (user_id = auth.uid());

-- 8) photo_reactions (against media_files)
CREATE TABLE IF NOT EXISTS public.photo_reactions (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid        NOT NULL REFERENCES public.users(id)       ON DELETE CASCADE,
  media_file_id   uuid        NOT NULL REFERENCES public.media_files(id) ON DELETE CASCADE,
  kind            text        NOT NULL CHECK (kind IN ('fave','helpful','best_shot')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id, media_file_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_photoreact_media_kind
  ON public.photo_reactions(media_file_id, kind);

ALTER TABLE public.photo_reactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS photoreact_read ON public.photo_reactions;
CREATE POLICY photoreact_read ON public.photo_reactions FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.media_files m
        JOIN public.observations o ON o.id = m.observation_id
       WHERE m.id = photo_reactions.media_file_id
         AND (
           o.observer_id = auth.uid()
           OR (
             o.obscure_level <> 'full'
             AND public.can_see_facet(o.observer_id, 'observations', auth.uid())
           )
           OR public.is_collaborator_of(auth.uid(), o.observer_id)
         )
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.blocks b
       WHERE (b.blocker_id = auth.uid() AND b.blocked_id = photo_reactions.user_id)
          OR (b.blocked_id = auth.uid() AND b.blocker_id = photo_reactions.user_id)
    )
  );

DROP POLICY IF EXISTS photoreact_write ON public.photo_reactions;
CREATE POLICY photoreact_write ON public.photo_reactions FOR INSERT
  WITH CHECK (user_id = auth.uid() AND public.may_interact_with('media', media_file_id));

DROP POLICY IF EXISTS photoreact_delete ON public.photo_reactions;
CREATE POLICY photoreact_delete ON public.photo_reactions FOR DELETE
  USING (user_id = auth.uid());

-- 9) identification_reactions
CREATE TABLE IF NOT EXISTS public.identification_reactions (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid        NOT NULL REFERENCES public.users(id)           ON DELETE CASCADE,
  identification_id uuid        NOT NULL REFERENCES public.identifications(id) ON DELETE CASCADE,
  kind              text        NOT NULL CHECK (kind IN ('agree_id','disagree_id','helpful')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id, identification_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_idreact_id_kind
  ON public.identification_reactions(identification_id, kind);

ALTER TABLE public.identification_reactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS idreact_read ON public.identification_reactions;
CREATE POLICY idreact_read ON public.identification_reactions FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.identifications i
        JOIN public.observations o ON o.id = i.observation_id
       WHERE i.id = identification_reactions.identification_id
         AND (
           o.observer_id = auth.uid()
           OR (
             o.obscure_level <> 'full'
             AND public.can_see_facet(o.observer_id, 'observations', auth.uid())
           )
           OR public.is_collaborator_of(auth.uid(), o.observer_id)
         )
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.blocks b
       WHERE (b.blocker_id = auth.uid() AND b.blocked_id = identification_reactions.user_id)
          OR (b.blocked_id = auth.uid() AND b.blocker_id = identification_reactions.user_id)
    )
  );

DROP POLICY IF EXISTS idreact_write ON public.identification_reactions;
CREATE POLICY idreact_write ON public.identification_reactions FOR INSERT
  WITH CHECK (user_id = auth.uid() AND public.may_interact_with('identification', identification_id));

DROP POLICY IF EXISTS idreact_delete ON public.identification_reactions;
CREATE POLICY idreact_delete ON public.identification_reactions FOR DELETE
  USING (user_id = auth.uid());

-- 10) blocks — moved up to "7-pre" so reactions policies (sections 7/8/9)
-- can reference public.blocks before it's referenced. Section number kept
-- as a marker for the original module-26 ordering.

-- 11) reports
CREATE TABLE IF NOT EXISTS public.reports (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id  uuid                 REFERENCES public.users(id) ON DELETE SET NULL,
  target_type  text        NOT NULL
                           CHECK (target_type IN ('user','observation','photo','identification','comment')),
  target_id    uuid        NOT NULL,
  reason       text        NOT NULL
                           CHECK (reason IN ('spam','harassment','wrong_id','privacy_violation','copyright','other')),
  note         text,
  status       text        NOT NULL DEFAULT 'open'
                           CHECK (status IN ('open','triaged','resolved','dismissed')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_reports_status_created
  ON public.reports(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reports_reporter
  ON public.reports(reporter_id, created_at DESC);

ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;

-- Reporters can see their own reports; nobody else (operators read via service role).
DROP POLICY IF EXISTS reports_owner_read ON public.reports;
CREATE POLICY reports_owner_read ON public.reports FOR SELECT
  USING (reporter_id = auth.uid());

-- Admins and moderators can read all reports (powers the /consola/banderas/ view).
DROP POLICY IF EXISTS reports_admin_read ON public.reports;
CREATE POLICY reports_admin_read ON public.reports FOR SELECT
  TO authenticated
  USING (
    public.has_role(auth.uid(), 'admin')
    OR public.has_role(auth.uid(), 'moderator')
  );

-- 12) notifications
CREATE TABLE IF NOT EXISTS public.notifications (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  kind        text        NOT NULL
                          CHECK (kind IN ('follow','follow_accepted','reaction','comment','mention',
                                          'identification','badge','digest',
                                          'vertex_token_expiring')),
  payload     jsonb       NOT NULL DEFAULT '{}',
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON public.notifications(user_id, read_at) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON public.notifications(user_id, created_at DESC);

-- M32 v1.1 (#159): widen the kind CHECK to include
-- 'vertex_token_expiring'. Idempotent — drops the existing
-- constraint by name (auto-named when CREATE TABLE first ran) then
-- adds the new one. Existing rows are unchanged.
DO $$
BEGIN
  ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
EXCEPTION WHEN others THEN NULL; END $$;
ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_kind_check CHECK (
    kind IN ('follow','follow_accepted','reaction','comment','mention',
             'identification','badge','digest',
             'vertex_token_expiring')
  );

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notif_owner_read ON public.notifications;
CREATE POLICY notif_owner_read ON public.notifications FOR SELECT
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS notif_owner_update ON public.notifications;
CREATE POLICY notif_owner_update ON public.notifications FOR UPDATE
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS notif_owner_delete ON public.notifications;
CREATE POLICY notif_owner_delete ON public.notifications FOR DELETE
  USING (user_id = auth.uid());

-- Server-side inserts (Edge Functions) use service role and bypass RLS;
-- explicitly forbid client-side inserts.
DROP POLICY IF EXISTS notif_no_client_insert ON public.notifications;
CREATE POLICY notif_no_client_insert ON public.notifications FOR INSERT
  WITH CHECK (false);

CREATE OR REPLACE FUNCTION public.prune_old_notifications()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM public.notifications
   WHERE read_at IS NOT NULL
     AND read_at < now() - interval '90 days';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- 13) Fan-out: follow → notification
CREATE OR REPLACE FUNCTION public.tg_follow_notify()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  -- Skip if recipient has blocked the actor.
  IF EXISTS (SELECT 1 FROM public.blocks
              WHERE blocker_id = NEW.followee_id AND blocked_id = NEW.follower_id) THEN
    RETURN NEW;
  END IF;

  IF (TG_OP = 'INSERT' AND NEW.status = 'pending') THEN
    INSERT INTO public.notifications(user_id, kind, payload)
    VALUES (NEW.followee_id, 'follow',
            jsonb_build_object('actor_id', NEW.follower_id, 'tier', NEW.tier, 'status', 'pending'));
  ELSIF (TG_OP = 'INSERT' AND NEW.status = 'accepted') THEN
    INSERT INTO public.notifications(user_id, kind, payload)
    VALUES (NEW.followee_id, 'follow',
            jsonb_build_object('actor_id', NEW.follower_id, 'tier', NEW.tier, 'status', 'accepted'));
  ELSIF (TG_OP = 'UPDATE' AND OLD.status = 'pending' AND NEW.status = 'accepted') THEN
    INSERT INTO public.notifications(user_id, kind, payload)
    VALUES (NEW.follower_id, 'follow_accepted',
            jsonb_build_object('actor_id', NEW.followee_id, 'tier', NEW.tier));
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS follows_notify_trigger ON public.follows;
CREATE TRIGGER follows_notify_trigger
  AFTER INSERT OR UPDATE ON public.follows
  FOR EACH ROW EXECUTE FUNCTION public.tg_follow_notify();

-- 14) Fan-out: observation_reactions → notification
CREATE OR REPLACE FUNCTION public.tg_obsreact_notify()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_owner uuid;
BEGIN
  SELECT observer_id INTO v_owner FROM public.observations
   WHERE id = NEW.observation_id;
  IF v_owner IS NULL OR v_owner = NEW.user_id THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.blocks
              WHERE blocker_id = v_owner AND blocked_id = NEW.user_id) THEN
    RETURN NEW;
  END IF;
  INSERT INTO public.notifications(user_id, kind, payload)
  VALUES (v_owner, 'reaction',
          jsonb_build_object(
            'actor_id', NEW.user_id,
            'target_type', 'observation',
            'target_id', NEW.observation_id,
            'kind', NEW.kind
          ));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS obsreact_notify_trigger ON public.observation_reactions;
CREATE TRIGGER obsreact_notify_trigger
  AFTER INSERT ON public.observation_reactions
  FOR EACH ROW EXECUTE FUNCTION public.tg_obsreact_notify();

-- 15) Audit columns. The column-level GRANT on `public.users`
-- intentionally does NOT include `updated_at` (it's an audit column
-- — clients shouldn't dictate it). Without this BEFORE UPDATE trigger
-- the column would silently rot. The trigger sets NEW.updated_at on
-- every row update so the DB owns the timestamp.
--
-- See docs/specs/infra/users-column-grants.md for the column inventory.
CREATE OR REPLACE FUNCTION public.tg_users_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS users_touch_updated_at ON public.users;
CREATE TRIGGER users_touch_updated_at
  BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.tg_users_touch_updated_at();

-- ═════════════════════════════════════════════════════════════════════
-- Module 27 — Expertise Legends (regional rankings)
-- Issue #47 — "Top identificador de Fabaceae en Oaxaca"
-- ═════════════════════════════════════════════════════════════════════

-- View: user_expertise_regional
-- Computes per-user, per-taxon, per-region score and rank.
-- Region = state_province of the observations the user has made for that taxon.
-- Only covers users with profile_public=true AND gamification_opt_in=true.
CREATE OR REPLACE VIEW public.user_expertise_regional AS
SELECT
  ue.user_id,
  ue.taxon_id,
  t.scientific_name                              AS taxon_name,
  COALESCE(t.family, t.scientific_name)          AS taxon_family,
  t.taxon_rank,
  COALESCE(o.state_province, 'México')           AS region,
  ue.score,
  rank() OVER (
    PARTITION BY ue.taxon_id, COALESCE(o.state_province, 'México')
    ORDER BY ue.score DESC
  )                                              AS region_rank,
  rank() OVER (
    PARTITION BY ue.taxon_id
    ORDER BY ue.score DESC
  )                                              AS national_rank
FROM public.user_expertise ue
JOIN public.taxa t ON t.id = ue.taxon_id
LEFT JOIN LATERAL (
  SELECT state_province
  FROM public.observations
  WHERE observer_id = ue.user_id
    AND primary_taxon_id = ue.taxon_id
    AND state_province IS NOT NULL
  GROUP BY state_province
  ORDER BY COUNT(*) DESC
  LIMIT 1
) o ON true
JOIN public.users u ON u.id = ue.user_id
WHERE u.profile_public = true
  AND u.gamification_opt_in = true
  AND ue.score > 0;

GRANT SELECT ON public.user_expertise_regional TO anon, authenticated;

-- Function: top_expertise_legend(user_id)
-- Returns the single highest-ranked legend for a user (for badge display).
CREATE OR REPLACE FUNCTION public.top_expertise_legend(p_user_id uuid)
RETURNS TABLE (
  taxon_name   text,
  taxon_family text,
  taxon_rank   text,
  region       text,
  score        numeric,
  region_rank  bigint,
  tier         text   -- 'legend' | 'expert' | 'reference' | 'active'
)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT
    taxon_name,
    taxon_family,
    taxon_rank,
    region,
    score,
    region_rank,
    CASE
      WHEN region_rank = 1  THEN 'legend'
      WHEN region_rank <= 3 THEN 'expert'
      WHEN region_rank <= 10 THEN 'reference'
      ELSE 'active'
    END AS tier
  FROM public.user_expertise_regional
  WHERE user_id = p_user_id
  ORDER BY region_rank ASC, score DESC
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.top_expertise_legend(uuid) TO anon, authenticated;

-- ═════════════════════════════════════════════════════════════════════
-- Backfill: assign default usernames to existing users without one
-- Run once after deploying handle_new_user() update.
-- ═════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  adjectives text[] := ARRAY[
    'valiente','curioso','brillante','veloz','silencioso','audaz','sereno',
    'agil','fiero','noble','alerta','sagaz','vibrante','tenaz','libre'
  ];
  especies text[] := ARRAY[
    'quetzal','ajolote','teporingo','coati','cenzontle','ocelote','tapir',
    'jaguar','manati','vaquita','guacamaya','tlacuache','armadillo','tejon',
    'coyote','puma','venado','iguana','boa','tortuga','pelicano','fragata',
    'colibri','tucan','flamenco','axolotl','cacomixtle','tlalcoyote'
  ];
  rec RECORD;
  gen_username text;
  attempts int;
BEGIN
  FOR rec IN SELECT id FROM public.users WHERE username IS NULL OR username = '' LOOP
    attempts := 0;
    LOOP
      gen_username := (adjectives)[1 + floor(random() * array_length(adjectives, 1))::int]
                     || '_'
                     || (especies)[1 + floor(random() * array_length(especies, 1))::int]
                     || '_'
                     || floor(random() * 900 + 100)::text;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM public.users WHERE username = gen_username);
      attempts := attempts + 1;
      IF attempts >= 10 THEN
        gen_username := (adjectives)[1 + floor(random() * array_length(adjectives, 1))::int]
                       || '_'
                       || (especies)[1 + floor(random() * array_length(especies, 1))::int]
                       || '_'
                       || extract(epoch from now())::bigint % 1000000;
        EXIT;
      END IF;
    END LOOP;
    UPDATE public.users SET username = gen_username WHERE id = rec.id;
  END LOOP;
END;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- ADMIN CONSOLE PR3 — read-only ops views (cron status)
-- ═════════════════════════════════════════════════════════════════════

-- Cron runs view — exposes pg_cron's job_run_details to admins via a
-- SECURITY DEFINER function. Filtered to rastrum-relevant jobnames so
-- the operator sees only their jobs, not Supabase internals.
CREATE OR REPLACE FUNCTION public.list_admin_cron_runs(p_limit int DEFAULT 50)
RETURNS TABLE (
  jobname          text,
  schedule         text,
  last_run_at      timestamptz,
  last_status      text,
  last_duration_ms int,
  return_message   text,
  runs_today       int,
  success_rate_24h numeric
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, cron
AS $$
  WITH relevant_jobs AS (
    SELECT j.jobid, j.jobname, j.schedule
    FROM cron.job j
    WHERE j.jobname ~ '^(streaks?-|badges-|enrich-|plantnet-|recompute-|refresh-|nightly-)'
  ),
  last_runs AS (
    SELECT DISTINCT ON (r.jobid)
      r.jobid, r.status, r.start_time, r.end_time, r.return_message,
      EXTRACT(EPOCH FROM (r.end_time - r.start_time)) * 1000 AS duration_ms
    FROM cron.job_run_details r
    WHERE r.jobid IN (SELECT jobid FROM relevant_jobs)
    ORDER BY r.jobid, r.start_time DESC
  ),
  today_stats AS (
    SELECT
      r.jobid,
      COUNT(*)::int AS runs_today,
      (COUNT(*) FILTER (WHERE r.status = 'succeeded'))::numeric
        / NULLIF(COUNT(*), 0) AS success_rate_24h
    FROM cron.job_run_details r
    WHERE r.jobid IN (SELECT jobid FROM relevant_jobs)
      AND r.start_time > now() - interval '24 hours'
    GROUP BY r.jobid
  )
  SELECT
    j.jobname,
    j.schedule,
    l.start_time      AS last_run_at,
    l.status::text    AS last_status,
    l.duration_ms::int,
    l.return_message,
    COALESCE(t.runs_today, 0)       AS runs_today,
    COALESCE(t.success_rate_24h, 0) AS success_rate_24h
  FROM relevant_jobs j
  LEFT JOIN last_runs l    ON l.jobid = j.jobid
  LEFT JOIN today_stats t  ON t.jobid = j.jobid
  ORDER BY j.jobname
  LIMIT p_limit;
$$;

REVOKE ALL ON FUNCTION public.list_admin_cron_runs(int) FROM public;
-- Intentionally NOT granted to authenticated — only the _guarded wrapper below
-- should be callable by end users. Granting authenticated on the inner function
-- would let any logged-in user bypass the has_role check entirely.
GRANT EXECUTE ON FUNCTION public.list_admin_cron_runs(int) TO service_role;

-- Why STABLE on list_admin_cron_runs_guarded:
--   auth.uid() reads a session GUC (request.jwt.claims) that is set once
--   per PostgREST request and does not change within a single query
--   execution. STABLE is therefore correct — the function returns the same
--   result for the same p_limit within one statement.
--
--   VOLATILE would be wrong: it suppresses inlining and forces a
--   materialisation barrier, degrading query optimization for no benefit.
--
--   The has_role check runs once per call (not per row) because it lives in
--   the BEGIN block before the RETURN QUERY — any admin check failure raises
--   immediately, before any rows from the inner function are fetched.
--
--   The inner list_admin_cron_runs (unguarded) is SECURITY DEFINER so it
--   can read the cron schema; it must NOT be granted to authenticated
--   directly — only service_role. All authenticated callers must go through
--   this _guarded wrapper.
CREATE OR REPLACE FUNCTION public.list_admin_cron_runs_guarded(p_limit int DEFAULT 50)
RETURNS TABLE (
  jobname          text,
  schedule         text,
  last_run_at      timestamptz,
  last_status      text,
  last_duration_ms int,
  return_message   text,
  runs_today       int,
  success_rate_24h numeric
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, cron
AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'requires admin role';
  END IF;
  RETURN QUERY SELECT * FROM public.list_admin_cron_runs(p_limit);
END;
$$;

REVOKE ALL ON FUNCTION public.list_admin_cron_runs_guarded(int) FROM public;
GRANT EXECUTE ON FUNCTION public.list_admin_cron_runs_guarded(int) TO authenticated;

-- ═════════════════════════════════════════════════════════════════════
-- ADMIN CONSOLE PR4 — observations admin actions (hide/obscure/license)
-- ═════════════════════════════════════════════════════════════════════

-- Admin moderation columns (additive, idempotent).
ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS hidden        boolean    NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hidden_reason text,
  ADD COLUMN IF NOT EXISTS hidden_at     timestamptz,
  ADD COLUMN IF NOT EXISTS hidden_by     uuid REFERENCES public.users(id);

CREATE INDEX IF NOT EXISTS idx_observations_hidden
  ON public.observations(hidden, sync_status)
  WHERE hidden = true;

-- Public-read gate: extend obs_public_read so hidden observations are
-- excluded from anon/authenticated feeds. Owner can still see their own.
DROP POLICY IF EXISTS "obs_public_read" ON public.observations;
CREATE POLICY "obs_public_read" ON public.observations
  FOR SELECT
  TO anon, authenticated
  USING (
    sync_status = 'synced'
    AND hidden = false
    AND (
      obscure_level = 'none'
      OR location_obscured IS NOT NULL
    )
  );

-- Owner can read all of their own observations regardless of hidden state.
-- The existing obs_owner policy covers FOR ALL (SELECT + write), but we
-- add this explicit SELECT policy so the hidden gate above doesn't
-- accidentally block the owner's own read when obs_owner's USING clause
-- is evaluated under the default-deny model with multiple policies.
-- (Postgres ORs policies of the same permissive type, so the owner's
-- ALL policy already allows reads; this is belt-and-suspenders clarity.)

-- Admin can SELECT everything (including hidden) for the moderation tab.
DROP POLICY IF EXISTS "obs_admin_full_read" ON public.observations;
CREATE POLICY "obs_admin_full_read" ON public.observations
  FOR SELECT
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- ═════════════════════════════════════════════════════════════════════
-- ADMIN CONSOLE PR5 — moderator surface (reports / comments / bans)
-- ═════════════════════════════════════════════════════════════════════

-- Extend audit_op for new moderator actions.
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'report_triaged';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'report_resolved';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'report_dismissed';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'comment_unhide';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- locked column on comments for mod use (enforcement-on-insert is a v1.1 follow-up).
ALTER TABLE public.observation_comments ADD COLUMN IF NOT EXISTS locked boolean NOT NULL DEFAULT false;

-- Moderation is the moderator's. A signed-in author may edit their own
-- observation or comment (obs_owner / comments_self_update), so these
-- triggers keep the moderation state out of a client's reach: an
-- observation's hidden / hidden_reason / hidden_at / hidden_by, and a
-- comment's locked flag and deleted_at once set (comment.hide sets it; the
-- author may still delete their own comment). A removed or locked comment
-- cannot be edited either, so it stays what the moderator acted on. The admin actions run as
-- service_role and are left alone; not SECURITY DEFINER on purpose, since
-- current_user is what tells the two apart.
CREATE OR REPLACE FUNCTION public.observations_moderation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF coalesce(NEW.hidden, false) OR NEW.hidden_reason IS NOT NULL
       OR NEW.hidden_at IS NOT NULL OR NEW.hidden_by IS NOT NULL THEN
      RAISE EXCEPTION 'observations: moderation state is set by moderators only'
        USING ERRCODE = '42501';
    END IF;
  ELSIF (NEW.hidden, NEW.hidden_reason, NEW.hidden_at, NEW.hidden_by)
        IS DISTINCT FROM (OLD.hidden, OLD.hidden_reason, OLD.hidden_at, OLD.hidden_by) THEN
    RAISE EXCEPTION 'observations: moderation state is set by moderators only'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS observations_moderation_guard ON public.observations;
CREATE TRIGGER observations_moderation_guard
  BEFORE INSERT OR UPDATE ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.observations_moderation_guard();

CREATE OR REPLACE FUNCTION public.observation_comments_moderation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF coalesce(NEW.locked, false) THEN
      RAISE EXCEPTION 'observation_comments: a comment is locked by moderators only'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.parent_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.observation_comments p
       WHERE p.id = NEW.parent_id AND p.observation_id = NEW.observation_id
    ) THEN
      RAISE EXCEPTION 'observation_comments: a reply belongs to its comment''s observation'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    -- A comment stays where it was written.
    IF (NEW.observation_id, NEW.parent_id) IS DISTINCT FROM (OLD.observation_id, OLD.parent_id) THEN
      RAISE EXCEPTION 'observation_comments: a comment cannot be moved'
        USING ERRCODE = '42501';
    END IF;
    -- A removed or locked comment is frozen as the moderator left it.
    IF (OLD.deleted_at IS NOT NULL OR OLD.locked)
       AND (NEW.body, NEW.edited_at, NEW.parent_id, NEW.observation_id)
           IS DISTINCT FROM (OLD.body, OLD.edited_at, OLD.parent_id, OLD.observation_id) THEN
      RAISE EXCEPTION 'observation_comments: a moderated comment cannot be edited'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.locked IS DISTINCT FROM OLD.locked THEN
      RAISE EXCEPTION 'observation_comments: a comment is locked by moderators only'
        USING ERRCODE = '42501';
    END IF;
    IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
      RAISE EXCEPTION 'observation_comments: a removed comment stays removed'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS observation_comments_moderation_guard ON public.observation_comments;
CREATE TRIGGER observation_comments_moderation_guard
  BEFORE INSERT OR UPDATE ON public.observation_comments
  FOR EACH ROW
  EXECUTE FUNCTION public.observation_comments_moderation_guard();

-- Soft-ban table — rows are never deleted on unban; revoked_at marks the lift.
CREATE TABLE IF NOT EXISTS public.user_bans (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  banned_by     uuid        REFERENCES public.users(id),
  reason        text        NOT NULL,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  revoked_by    uuid        REFERENCES public.users(id),
  revoke_reason text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_bans_user_active
  ON public.user_bans(user_id)
  WHERE revoked_at IS NULL;

ALTER TABLE public.user_bans ENABLE ROW LEVEL SECURITY;

-- Moderators and admins can read all bans. Banned users can read their own row.
DROP POLICY IF EXISTS user_bans_mod_read ON public.user_bans;
CREATE POLICY user_bans_mod_read ON public.user_bans
  FOR SELECT TO authenticated
  USING (
    public.has_role(auth.uid(), 'moderator')
    OR public.has_role(auth.uid(), 'admin')
    OR user_id = auth.uid()
  );

-- No client-side writes — service role only via Edge Function.
-- Three separate per-command policies replace the previous FOR ALL form for
-- clarity; Postgres processes them independently per statement type.
DROP POLICY IF EXISTS user_bans_no_client_write ON public.user_bans;
DROP POLICY IF EXISTS user_bans_no_client_insert ON public.user_bans;
DROP POLICY IF EXISTS user_bans_no_client_update ON public.user_bans;
DROP POLICY IF EXISTS user_bans_no_client_delete ON public.user_bans;
CREATE POLICY user_bans_no_client_insert ON public.user_bans FOR INSERT TO authenticated WITH CHECK (false);
CREATE POLICY user_bans_no_client_update ON public.user_bans FOR UPDATE TO authenticated USING (false);
CREATE POLICY user_bans_no_client_delete ON public.user_bans FOR DELETE TO authenticated USING (false);

GRANT SELECT ON public.user_bans TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_bans TO service_role;

-- is_user_banned(uid) — SECURITY DEFINER so RLS predicates can call it
-- without exposing user_bans rows directly.
CREATE OR REPLACE FUNCTION public.is_user_banned(uid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_bans
    WHERE user_id = uid
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())
  );
$$;
REVOKE ALL ON FUNCTION public.is_user_banned(uuid) FROM public;
GRANT EXECUTE ON FUNCTION public.is_user_banned(uuid) TO authenticated, service_role;

-- Moderator read access for reports (previously service_role only).
DROP POLICY IF EXISTS reports_mod_read ON public.reports;
CREATE POLICY reports_mod_read ON public.reports
  FOR SELECT TO authenticated
  USING (
    public.has_role(auth.uid(), 'moderator')
    OR public.has_role(auth.uid(), 'admin')
    OR reporter_id = auth.uid()
  );

-- Moderator read access for observation_comments (full view, including deleted).
DROP POLICY IF EXISTS comments_mod_read ON public.observation_comments;
CREATE POLICY comments_mod_read ON public.observation_comments
  FOR SELECT TO authenticated
  USING (
    public.has_role(auth.uid(), 'moderator')
    OR public.has_role(auth.uid(), 'admin')
    OR author_id = auth.uid()
    OR (deleted_at IS NULL AND EXISTS (SELECT 1 FROM public.observations o WHERE o.id = observation_id AND o.hidden = false))
  );
-- ============================================================
-- Module 27 — AI Sponsorships
-- See docs/specs/modules/27-ai-sponsorships.md and
-- docs/superpowers/specs/2026-04-28-ai-sponsorships-design.md
-- ============================================================

-- Vault prerequisite. Available on Supabase Cloud; vanilla Postgres (CI
-- validate gate, local dev) doesn't ship the vault extension binary.
-- We skip silently in those environments — the helper functions below
-- reference vault.* via dynamic SQL (EXECUTE), so they compile even when
-- the schema is missing. Decryption only fires in production via the
-- Edge Function which runs against Supabase Cloud.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vault') THEN
    CREATE EXTENSION IF NOT EXISTS vault;
  ELSE
    RAISE NOTICE 'vault extension not available — skipping (expected in CI / vanilla Postgres)';
  END IF;
END $$;

-- 1. Enums (idempotent via DO blocks)
DO $$ BEGIN CREATE TYPE public.ai_provider AS ENUM ('anthropic');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE public.ai_credential_kind AS ENUM ('api_key', 'oauth_token');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE public.ai_sponsorship_status AS ENUM ('active', 'paused', 'revoked');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. sponsor_credentials — credencial reusable. El secret real vive en
--    Supabase Vault; aquí solo guardamos metadata + vault_secret_id.
CREATE TABLE IF NOT EXISTS public.sponsor_credentials (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  provider        public.ai_provider NOT NULL,
  kind            public.ai_credential_kind NOT NULL,
  label           text NOT NULL CHECK (length(label) BETWEEN 1 AND 64),
  vault_secret_id uuid NOT NULL,
  validated_at    timestamptz,
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, label)
);
CREATE INDEX IF NOT EXISTS sponsor_credentials_user_active_idx
  ON public.sponsor_credentials (user_id) WHERE revoked_at IS NULL;

-- M27.1 (#116) — additive columns for multi-provider routing. The
-- `resolve_sponsorship` function below references these, so they must
-- exist before the function's CREATE OR REPLACE runs in the same
-- file. The full M27.1 block at the bottom of this file extends the
-- enums + adds the pool tables; the column additions need to ride
-- with the table they belong to.
ALTER TABLE public.sponsor_credentials
  ADD COLUMN IF NOT EXISTS preferred_model text NOT NULL DEFAULT 'claude-haiku-4-5'
    CHECK (length(preferred_model) BETWEEN 1 AND 64),
  ADD COLUMN IF NOT EXISTS endpoint        text
    CHECK (endpoint IS NULL OR length(endpoint) <= 512),
  -- M32 v1.1 (#159): track when a Vertex AI access token expires
  -- so the `vertex_token_expiry_monitor` cron can notify the
  -- sponsor 5 minutes before. NULL for non-Vertex credentials.
  ADD COLUMN IF NOT EXISTS token_expires_at timestamptz,
  -- #655: when true, the `identify` EF resolves this credential for the
  -- owner's own identifications BEFORE the BYO localStorage key — own
  -- credit, no sponsorship_usage tracking, no pool consumption.
  ADD COLUMN IF NOT EXISTS use_personally boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS sponsor_credentials_personal_idx
  ON public.sponsor_credentials (user_id)
  WHERE use_personally = true AND revoked_at IS NULL;

ALTER TABLE public.sponsor_credentials ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sponsor_credentials_owner_read ON public.sponsor_credentials;
CREATE POLICY sponsor_credentials_owner_read ON public.sponsor_credentials
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- #655: SECURITY DEFINER RPC that toggles `use_personally` after
-- enforcing owner = caller. We don't expose UPDATE via RLS to
-- authenticated; sponsor_credentials writes go through the
-- `sponsorships` Edge Function (service_role) or this RPC.
CREATE OR REPLACE FUNCTION public.set_credential_personal(
  p_credential_id uuid,
  p_use_personally boolean
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.sponsor_credentials
     SET use_personally = p_use_personally
   WHERE id = p_credential_id
     AND user_id = auth.uid()
     AND revoked_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential not found or not owned by caller'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.set_credential_personal(uuid, boolean) FROM public;
GRANT EXECUTE ON FUNCTION public.set_credential_personal(uuid, boolean) TO authenticated;

-- 3. sponsorships — relación sponsor→beneficiary→credential. Self-sponsoring
--    está permitido (no CHECK sponsor_id <> beneficiary_id) para que el sponsor
--    use la misma UI para su propio uso. Karma triggers protegen contra
--    recompensar self-flow.
CREATE TABLE IF NOT EXISTS public.sponsorships (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sponsor_id         uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  beneficiary_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  credential_id      uuid NOT NULL REFERENCES public.sponsor_credentials(id) ON DELETE RESTRICT,
  provider           public.ai_provider NOT NULL,
  monthly_call_cap   integer NOT NULL CHECK (monthly_call_cap BETWEEN 1 AND 10000),
  priority           smallint NOT NULL DEFAULT 100,
  status             public.ai_sponsorship_status NOT NULL DEFAULT 'active',
  paused_reason      text,
  paused_at          timestamptz,
  beneficiary_public boolean NOT NULL DEFAULT false,
  sponsor_public     boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sponsor_id, beneficiary_id, provider)
);
CREATE INDEX IF NOT EXISTS sponsorships_beneficiary_active_idx
  ON public.sponsorships (beneficiary_id, provider, priority) WHERE status = 'active';
ALTER TABLE public.sponsorships ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sponsorships_party_read ON public.sponsorships;
CREATE POLICY sponsorships_party_read ON public.sponsorships
  FOR SELECT TO authenticated
  USING (sponsor_id = auth.uid() OR beneficiary_id = auth.uid());
DROP POLICY IF EXISTS sponsorships_public_read ON public.sponsorships;
CREATE POLICY sponsorships_public_read ON public.sponsorships
  FOR SELECT TO anon, authenticated
  USING (status = 'active' AND sponsor_public AND beneficiary_public);

-- 4. ai_usage — append-only ledger. Source of truth para cap enforcement,
--    karma, analytics. No UPDATE/DELETE policies → effectively immutable.
CREATE TABLE IF NOT EXISTS public.ai_usage (
  id             bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  sponsorship_id uuid NOT NULL REFERENCES public.sponsorships(id) ON DELETE CASCADE,
  sponsor_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  beneficiary_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  provider       public.ai_provider NOT NULL,
  tokens_in      integer,
  tokens_out     integer,
  occurred_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_usage_sponsorship_month_idx
  ON public.ai_usage (sponsorship_id, occurred_at);
CREATE INDEX IF NOT EXISTS ai_usage_sponsor_month_idx
  ON public.ai_usage (sponsor_id, occurred_at);
ALTER TABLE public.ai_usage ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_usage_party_read ON public.ai_usage;
CREATE POLICY ai_usage_party_read ON public.ai_usage
  FOR SELECT TO authenticated
  USING (sponsor_id = auth.uid() OR beneficiary_id = auth.uid());

-- Defense-in-depth: explicitly deny INSERT/UPDATE/DELETE from authenticated
-- and anon clients via RESTRICTIVE policies. Without these, RLS already
-- denies (no permissive policy = denied), but explicit RESTRICTIVE policies
-- guarantee a future "auto-expose new tables" misconfig or an accidental
-- permissive write policy can't open a write path. Service role bypasses
-- RLS entirely, so the Edge Function continues to write normally.
DROP POLICY IF EXISTS ai_usage_no_client_insert ON public.ai_usage;
CREATE POLICY ai_usage_no_client_insert ON public.ai_usage
  AS RESTRICTIVE FOR INSERT TO authenticated, anon WITH CHECK (false);
DROP POLICY IF EXISTS ai_usage_no_client_update ON public.ai_usage;
CREATE POLICY ai_usage_no_client_update ON public.ai_usage
  AS RESTRICTIVE FOR UPDATE TO authenticated, anon USING (false);
DROP POLICY IF EXISTS ai_usage_no_client_delete ON public.ai_usage;
CREATE POLICY ai_usage_no_client_delete ON public.ai_usage
  AS RESTRICTIVE FOR DELETE TO authenticated, anon USING (false);

-- 5. ai_rate_limits — sliding-window por buckets de 1min para detectar
--    >30 calls / 10min. Cleanup diario.
CREATE TABLE IF NOT EXISTS public.ai_rate_limits (
  beneficiary_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  provider       public.ai_provider NOT NULL,
  bucket         timestamptz NOT NULL,
  count          integer NOT NULL DEFAULT 1,
  PRIMARY KEY (beneficiary_id, provider, bucket)
);
ALTER TABLE public.ai_rate_limits ENABLE ROW LEVEL SECURITY;
-- Service-role only.
DROP POLICY IF EXISTS ai_rate_limits_no_client_insert ON public.ai_rate_limits;
CREATE POLICY ai_rate_limits_no_client_insert ON public.ai_rate_limits
  AS RESTRICTIVE FOR INSERT TO authenticated, anon WITH CHECK (false);
DROP POLICY IF EXISTS ai_rate_limits_no_client_update ON public.ai_rate_limits;
CREATE POLICY ai_rate_limits_no_client_update ON public.ai_rate_limits
  AS RESTRICTIVE FOR UPDATE TO authenticated, anon USING (false);
DROP POLICY IF EXISTS ai_rate_limits_no_client_delete ON public.ai_rate_limits;
CREATE POLICY ai_rate_limits_no_client_delete ON public.ai_rate_limits
  AS RESTRICTIVE FOR DELETE TO authenticated, anon USING (false);

-- 6. ai_usage_monthly — denormalized rollup para queries de analytics rápidas.
CREATE TABLE IF NOT EXISTS public.ai_usage_monthly (
  sponsorship_id uuid NOT NULL REFERENCES public.sponsorships(id) ON DELETE CASCADE,
  year_month     date NOT NULL,
  calls          integer NOT NULL,
  tokens_in      bigint,
  tokens_out     bigint,
  PRIMARY KEY (sponsorship_id, year_month)
);
ALTER TABLE public.ai_usage_monthly ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_usage_monthly_party_read ON public.ai_usage_monthly;
CREATE POLICY ai_usage_monthly_party_read ON public.ai_usage_monthly
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.sponsorships s
    WHERE s.id = ai_usage_monthly.sponsorship_id
      AND (s.sponsor_id = auth.uid() OR s.beneficiary_id = auth.uid())
  ));
DROP POLICY IF EXISTS ai_usage_monthly_no_client_insert ON public.ai_usage_monthly;
CREATE POLICY ai_usage_monthly_no_client_insert ON public.ai_usage_monthly
  AS RESTRICTIVE FOR INSERT TO authenticated, anon WITH CHECK (false);
DROP POLICY IF EXISTS ai_usage_monthly_no_client_update ON public.ai_usage_monthly;
CREATE POLICY ai_usage_monthly_no_client_update ON public.ai_usage_monthly
  AS RESTRICTIVE FOR UPDATE TO authenticated, anon USING (false);
DROP POLICY IF EXISTS ai_usage_monthly_no_client_delete ON public.ai_usage_monthly;
CREATE POLICY ai_usage_monthly_no_client_delete ON public.ai_usage_monthly
  AS RESTRICTIVE FOR DELETE TO authenticated, anon USING (false);

-- 7. ai_errors_log — transient log para errores transitorios. Retención 30 días.
CREATE TABLE IF NOT EXISTS public.ai_errors_log (
  id              bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  sponsorship_id  uuid REFERENCES public.sponsorships(id) ON DELETE CASCADE,
  beneficiary_id  uuid REFERENCES public.users(id) ON DELETE SET NULL,
  provider        public.ai_provider NOT NULL,
  http_status     integer NOT NULL,
  error_code      text NOT NULL,
  occurred_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ai_errors_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_errors_log_party_read ON public.ai_errors_log;
CREATE POLICY ai_errors_log_party_read ON public.ai_errors_log
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.sponsorships s
    WHERE s.id = ai_errors_log.sponsorship_id
      AND (s.sponsor_id = auth.uid() OR s.beneficiary_id = auth.uid())
  ));

-- 8. notifications_sent — idempotencia para emails de threshold (80%/100%).
CREATE TABLE IF NOT EXISTS public.notifications_sent (
  sponsorship_id uuid NOT NULL REFERENCES public.sponsorships(id) ON DELETE CASCADE,
  threshold      smallint NOT NULL CHECK (threshold IN (80, 100)),
  year_month     date NOT NULL,
  sent_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sponsorship_id, threshold, year_month)
);
ALTER TABLE public.notifications_sent ENABLE ROW LEVEL SECURITY;
-- Service-role only.
DROP POLICY IF EXISTS notifications_sent_no_client_insert ON public.notifications_sent;
CREATE POLICY notifications_sent_no_client_insert ON public.notifications_sent
  AS RESTRICTIVE FOR INSERT TO authenticated, anon WITH CHECK (false);
DROP POLICY IF EXISTS notifications_sent_no_client_update ON public.notifications_sent;
CREATE POLICY notifications_sent_no_client_update ON public.notifications_sent
  AS RESTRICTIVE FOR UPDATE TO authenticated, anon USING (false);
DROP POLICY IF EXISTS notifications_sent_no_client_delete ON public.notifications_sent;
CREATE POLICY notifications_sent_no_client_delete ON public.notifications_sent
  AS RESTRICTIVE FOR DELETE TO authenticated, anon USING (false);

-- 9. resolve_sponsorship — devuelve la mejor credencial activa con cuota.
-- M27.1 (#116, PR #143) added two columns to the OUT-table
-- (preferred_model, endpoint). `CREATE OR REPLACE FUNCTION` can't
-- change a function's return type, so a database still on the pre-M27.1
-- signature needs that version dropped by hand once. No DROP here: it would
-- reset the function's permissions to the defaults on every apply.
CREATE OR REPLACE FUNCTION public.resolve_sponsorship(
  p_beneficiary uuid, p_provider public.ai_provider
) RETURNS TABLE (
  sponsorship_id uuid, sponsor_id uuid, credential_id uuid, vault_secret_id uuid,
  kind public.ai_credential_kind, used_this_month integer, monthly_call_cap integer,
  preferred_model text, endpoint text
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH active AS (
    SELECT s.id, s.sponsor_id, s.credential_id, s.monthly_call_cap, s.priority, s.created_at
    FROM   public.sponsorships s
    JOIN   public.sponsor_credentials c ON c.id = s.credential_id
    WHERE  s.beneficiary_id = p_beneficiary AND s.provider = p_provider
      AND  s.status = 'active' AND c.revoked_at IS NULL
    ORDER  BY s.priority ASC, s.created_at ASC
  ),
  with_usage AS (
    SELECT a.*, (SELECT count(*)::int FROM public.ai_usage u
                 WHERE u.sponsorship_id = a.id
                   AND u.occurred_at >= date_trunc('month', now())) AS used
    FROM active a
  )
  SELECT w.id, w.sponsor_id, w.credential_id, c.vault_secret_id, c.kind, w.used,
         w.monthly_call_cap, c.preferred_model, c.endpoint
  FROM   with_usage w JOIN public.sponsor_credentials c ON c.id = w.credential_id
  WHERE  w.used < w.monthly_call_cap
  ORDER  BY w.priority ASC, w.created_at ASC
  LIMIT  1;
$$;
REVOKE ALL ON FUNCTION public.resolve_sponsorship(uuid, public.ai_provider) FROM public;
GRANT EXECUTE ON FUNCTION public.resolve_sponsorship(uuid, public.ai_provider) TO service_role;

-- has_active_sponsorship: lightweight boolean wrapper used by the client-side
-- claude.ts isAvailable() check. Returns TRUE when at least one active,
-- non-exhausted sponsorship exists for the calling user and given provider.
CREATE OR REPLACE FUNCTION public.has_active_sponsorship(
  p_provider public.ai_provider
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.resolve_sponsorship(auth.uid(), p_provider) LIMIT 1
  );
$$;
REVOKE ALL ON FUNCTION public.has_active_sponsorship(public.ai_provider) FROM public;
GRANT EXECUTE ON FUNCTION public.has_active_sponsorship(public.ai_provider) TO authenticated;

-- 10. Extend karma_events.reason CHECK to include sponsorship reasons.
ALTER TABLE public.karma_events DROP CONSTRAINT IF EXISTS karma_events_reason_check;
ALTER TABLE public.karma_events ADD CONSTRAINT karma_events_reason_check
  CHECK (reason IN (
    'consensus_win','consensus_loss','first_in_rastrum',
    'observation_synced','comment_reaction','manual_adjust','observation_deleted',
    'ai_sponsorship_active','ai_sponsorship_revoked','ai_sponsor_call',
    'pool_donation','pool_call_sponsor_drip'
  ));

-- 11. add_karma_simple — generic karma helper.
CREATE OR REPLACE FUNCTION public.add_karma_simple(
  p_user_id uuid, p_delta numeric, p_reason text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.karma_events (user_id, delta, reason) VALUES (p_user_id, p_delta, p_reason);
  UPDATE public.users
     SET karma_total = karma_total + p_delta, karma_updated_at = now()
   WHERE id = p_user_id;
END $$;
REVOKE ALL ON FUNCTION public.add_karma_simple(uuid, numeric, text) FROM public;
GRANT EXECUTE ON FUNCTION public.add_karma_simple(uuid, numeric, text) TO service_role;

-- 12. award_sponsor_karma — +1 per call mientras under cap; sin karma para
--     self-sponsoring; sin karma si beneficiary <10 karma propio.
-- The three karma triggers on sponsorship tables (this one,
-- award_sponsorship_base_karma, award_pool_donation_karma) run SECURITY
-- DEFINER so that add_karma_simple() can stay service_role-only. Each
-- credits only NEW.sponsor_id: sponsorships and ai_usage have no client
-- write policy, and sponsor_pools' RLS pins sponsor_id = auth.uid().
CREATE OR REPLACE FUNCTION public.award_sponsor_karma() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE cap int; used int; beneficiary_karma numeric;
BEGIN
  IF NEW.sponsor_id = NEW.beneficiary_id THEN RETURN NEW; END IF;
  SELECT karma_total INTO beneficiary_karma FROM public.users WHERE id = NEW.beneficiary_id;
  IF COALESCE(beneficiary_karma, 0) < 10 THEN RETURN NEW; END IF;
  SELECT monthly_call_cap INTO cap FROM public.sponsorships WHERE id = NEW.sponsorship_id;
  SELECT count(*) INTO used FROM public.ai_usage
    WHERE sponsorship_id = NEW.sponsorship_id
      AND occurred_at >= date_trunc('month', NEW.occurred_at);
  IF used <= cap THEN
    PERFORM public.add_karma_simple(NEW.sponsor_id, 1, 'ai_sponsor_call');
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ai_usage_award_karma ON public.ai_usage;
CREATE TRIGGER ai_usage_award_karma AFTER INSERT ON public.ai_usage
  FOR EACH ROW EXECUTE FUNCTION public.award_sponsor_karma();

-- 13. award_sponsorship_base_karma — +20 al activar, -20 al revocar/pausar.
CREATE OR REPLACE FUNCTION public.award_sponsorship_base_karma() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
  IF NEW.sponsor_id = NEW.beneficiary_id THEN RETURN NEW; END IF;
  IF (TG_OP = 'INSERT' AND NEW.status = 'active') OR
     (TG_OP = 'UPDATE' AND OLD.status <> 'active' AND NEW.status = 'active') THEN
    PERFORM public.add_karma_simple(NEW.sponsor_id,  20, 'ai_sponsorship_active');
  ELSIF (TG_OP = 'UPDATE' AND OLD.status = 'active' AND NEW.status <> 'active') THEN
    PERFORM public.add_karma_simple(NEW.sponsor_id, -20, 'ai_sponsorship_revoked');
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sponsorships_award_base_karma ON public.sponsorships;
CREATE TRIGGER sponsorships_award_base_karma AFTER INSERT OR UPDATE OF status ON public.sponsorships
  FOR EACH ROW EXECUTE FUNCTION public.award_sponsorship_base_karma();

-- 14. Extender audit_op para operaciones del módulo 20.
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_credential_create';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_credential_revoke';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_credential_rotate';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_sponsorship_create';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_sponsorship_pause';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_sponsorship_unpause';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_sponsorship_revoke';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_sponsorship_quota_hit';
-- The sponsorships Edge Function audits pool edits and soft-deletes with
-- these ops; without them each of those audit rows was rejected.
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_pool_update';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'ai_pool_delete';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'vault_failure';

-- 15. Helper para increment atómico del bucket de rate limit.
CREATE OR REPLACE FUNCTION public.increment_rate_limit_bucket(
  p_beneficiary uuid, p_provider public.ai_provider, p_bucket timestamptz
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.ai_rate_limits (beneficiary_id, provider, bucket, count)
    VALUES (p_beneficiary, p_provider, p_bucket, 1)
  ON CONFLICT (beneficiary_id, provider, bucket)
    DO UPDATE SET count = ai_rate_limits.count + 1;
END $$;
REVOKE ALL ON FUNCTION public.increment_rate_limit_bucket(uuid, public.ai_provider, timestamptz) FROM public;
GRANT EXECUTE ON FUNCTION public.increment_rate_limit_bucket(uuid, public.ai_provider, timestamptz) TO service_role;

-- 16. Vault helpers. Function bodies use EXECUTE so the vault.* references
--     are resolved at runtime, not at function-creation time. This lets
--     the schema apply cleanly in CI / vanilla Postgres where the vault
--     extension is absent. At runtime in production these only fire from
--     the Edge Function (Supabase Cloud) where vault is always present.
CREATE OR REPLACE FUNCTION public.create_vault_secret(p_secret text, p_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  EXECUTE 'SELECT vault.create_secret($1, $2)' INTO v_id USING p_secret, p_name;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.create_vault_secret(text, text) FROM public;
GRANT EXECUTE ON FUNCTION public.create_vault_secret(text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.delete_vault_secret(p_secret_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  EXECUTE 'DELETE FROM vault.secrets WHERE id = $1' USING p_secret_id;
END $$;
REVOKE ALL ON FUNCTION public.delete_vault_secret(uuid) FROM public;
GRANT EXECUTE ON FUNCTION public.delete_vault_secret(uuid) TO service_role;

-- 16b. read_vault_secret — companion to create/delete. Edge Functions
--      can't `.schema('vault')` directly via PostgREST (the vault schema
--      isn't in the API exposed-schemas list, and surfacing it would
--      over-expose raw secret rows). This SECURITY DEFINER wrapper is
--      the only path the EF has to read a decrypted secret. Used by
--      /credentials/:id/test, the heartbeat cron, and the sponsor
--      cascade in the identify EF.
CREATE OR REPLACE FUNCTION public.read_vault_secret(p_secret_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_secret text;
BEGIN
  EXECUTE 'SELECT decrypted_secret FROM vault.decrypted_secrets WHERE id = $1'
    INTO v_secret USING p_secret_id;
  RETURN v_secret;
END $$;
REVOKE ALL ON FUNCTION public.read_vault_secret(uuid) FROM public;
GRANT EXECUTE ON FUNCTION public.read_vault_secret(uuid) TO service_role;

-- 17. upsert_vault_secret_by_name — used by CI to sync the cron token to
--     Vault on every db-apply. We can't use psql's `:'var'` substitution
--     inside dollar-quoted DO blocks (psql skips substitution there),
--     so the workflow calls this function with a regular bind variable.
--     EXECUTE keeps the body resolvable in CI Postgres without vault.
CREATE OR REPLACE FUNCTION public.upsert_vault_secret_by_name(p_name text, p_secret text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE existing_id uuid; v_id uuid;
BEGIN
  EXECUTE 'SELECT id FROM vault.secrets WHERE name = $1' INTO existing_id USING p_name;
  IF existing_id IS NOT NULL THEN
    EXECUTE 'SELECT vault.update_secret($1, $2, $3)' USING existing_id, p_secret, p_name;
    RETURN existing_id;
  ELSE
    EXECUTE 'SELECT vault.create_secret($1, $2)' INTO v_id USING p_secret, p_name;
    RETURN v_id;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.upsert_vault_secret_by_name(text, text) FROM public;
GRANT EXECUTE ON FUNCTION public.upsert_vault_secret_by_name(text, text) TO service_role;

-- =====================================================================
-- Module 28 — community discovery (2026-04-29)
--
-- Schema deltas + dual views for the /community/observers/ page. See
-- docs/specs/modules/28-community-discovery.md and
-- docs/superpowers/specs/2026-04-29-community-discovery-design.md.
--
-- Counter columns are read-only from app code; the recompute-user-stats
-- Edge Function (PR2) populates them nightly. country_code is the only
-- column users can write directly (via Profile → Edit, PR4).
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1) Counter columns + privacy + geographic context on users
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS species_count          int     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS obs_count_7d           int     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS obs_count_30d          int     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS centroid_geog          geography(POINT, 4326),
  ADD COLUMN IF NOT EXISTS country_code           text    CHECK (country_code ~ '^[A-Z]{2}$'),
  ADD COLUMN IF NOT EXISTS hide_from_leaderboards boolean NOT NULL DEFAULT false;

-- 1b) Track whether country_code was set by the user or inferred by the
-- nightly recompute_user_stats() job. PR4 carry-forward from PR #92 review:
-- the Profile → Edit "inferred from your region" badge only renders when
-- source = 'auto'. recompute_user_stats() does NOT touch this column —
-- the DEFAULT 'auto' applies to existing rows and to any auto-fill via
-- normalize_country_code(). Profile → Edit save flips it to 'user'.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS country_code_source text NOT NULL DEFAULT 'auto'
    CHECK (country_code_source IN ('auto','user'));

-- 1d) Per-user IANA timezone (PR14). NULL means treat as UTC. Currently
-- consumed by detect_admin_anomalies() to evaluate the off_hours rule in
-- the admin's local time rather than UTC. Wider use (push notifications,
-- streak rollovers) is a v1.1 follow-up — keep the column nullable so
-- consumers must defensively coalesce to 'UTC'.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS timezone text;

-- 1c) Column-level UPDATE grants for the three M28-writable columns. Lives
-- here (rather than in the consolidated REVOKE/GRANT block above) because
-- those columns are added by the ALTER TABLE statements above; granting
-- on them at file head would forward-reference a non-existent column on a
-- fresh apply. Column-level GRANTs are additive in Postgres, so this
-- composes cleanly with the earlier GRANT UPDATE (...) block.
GRANT UPDATE (country_code, country_code_source, hide_from_leaderboards)
  ON public.users TO authenticated;

-- PR14: users.timezone is user-writable so Profile → Edit can persist it.
GRANT UPDATE (timezone) ON public.users TO authenticated;

-- 2) Partial indexes — every list query operates on an already-filtered
-- set, so opted-out / private users add zero cost to anyone's query plan.
CREATE INDEX IF NOT EXISTS idx_users_lb_obs_count ON public.users (observation_count DESC)
  WHERE NOT hide_from_leaderboards AND profile_public;

CREATE INDEX IF NOT EXISTS idx_users_lb_species   ON public.users (species_count     DESC)
  WHERE NOT hide_from_leaderboards AND profile_public;

CREATE INDEX IF NOT EXISTS idx_users_lb_obs_7d    ON public.users (obs_count_7d      DESC)
  WHERE NOT hide_from_leaderboards AND profile_public;

CREATE INDEX IF NOT EXISTS idx_users_lb_obs_30d   ON public.users (obs_count_30d     DESC)
  WHERE NOT hide_from_leaderboards AND profile_public;

CREATE INDEX IF NOT EXISTS idx_users_lb_country   ON public.users (country_code)
  WHERE country_code IS NOT NULL AND NOT hide_from_leaderboards AND profile_public;

CREATE INDEX IF NOT EXISTS idx_users_lb_centroid  ON public.users USING GIST (centroid_geog)
  WHERE centroid_geog IS NOT NULL AND NOT hide_from_leaderboards AND profile_public;

CREATE INDEX IF NOT EXISTS idx_users_lb_expert_taxa ON public.users USING GIN (expert_taxa)
  WHERE NOT hide_from_leaderboards AND profile_public;

-- 3) ISO-3166 alpha-2 reference table — seeded once, never written from app code.
CREATE TABLE IF NOT EXISTS public.iso_countries (
  code    text PRIMARY KEY CHECK (code ~ '^[A-Z]{2}$'),
  name_en text NOT NULL,
  name_es text NOT NULL
);

ALTER TABLE public.iso_countries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS iso_countries_read ON public.iso_countries;
CREATE POLICY iso_countries_read ON public.iso_countries
  FOR SELECT TO PUBLIC USING (true);

GRANT SELECT ON public.iso_countries TO anon, authenticated;

CREATE INDEX IF NOT EXISTS idx_iso_countries_name_en_trgm
  ON public.iso_countries USING GIN (name_en gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_iso_countries_name_es_trgm
  ON public.iso_countries USING GIN (name_es gin_trgm_ops);

-- 4) Seed iso_countries. ON CONFLICT keeps this idempotent.
INSERT INTO public.iso_countries (code, name_en, name_es) VALUES
  ('AR', 'Argentina',           'Argentina'),
  ('BO', 'Bolivia',              'Bolivia'),
  ('BR', 'Brazil',               'Brasil'),
  ('CA', 'Canada',               'Canadá'),
  ('CL', 'Chile',                'Chile'),
  ('CO', 'Colombia',             'Colombia'),
  ('CR', 'Costa Rica',           'Costa Rica'),
  ('CU', 'Cuba',                 'Cuba'),
  ('DO', 'Dominican Republic',   'República Dominicana'),
  ('EC', 'Ecuador',              'Ecuador'),
  ('SV', 'El Salvador',          'El Salvador'),
  ('GT', 'Guatemala',            'Guatemala'),
  ('HN', 'Honduras',             'Honduras'),
  ('JM', 'Jamaica',              'Jamaica'),
  ('MX', 'Mexico',               'México'),
  ('NI', 'Nicaragua',            'Nicaragua'),
  ('PA', 'Panama',                'Panamá'),
  ('PY', 'Paraguay',              'Paraguay'),
  ('PE', 'Peru',                  'Perú'),
  ('PR', 'Puerto Rico',           'Puerto Rico'),
  ('TT', 'Trinidad and Tobago',   'Trinidad y Tobago'),
  ('US', 'United States',         'Estados Unidos'),
  ('UY', 'Uruguay',               'Uruguay'),
  ('VE', 'Venezuela',             'Venezuela'),
  ('ES', 'Spain',                 'España'),
  ('PT', 'Portugal',              'Portugal'),
  ('FR', 'France',                'Francia'),
  ('DE', 'Germany',               'Alemania'),
  ('IT', 'Italy',                 'Italia'),
  ('GB', 'United Kingdom',        'Reino Unido')
ON CONFLICT (code) DO UPDATE
  SET name_en = EXCLUDED.name_en,
      name_es = EXCLUDED.name_es;

-- 5) Country-code normalizer. Case-insensitive exact match against
-- name_en/name_es/code first; falls back to pg_trgm similarity > 0.6.
-- Returns NULL on miss. The Edge Function (PR2) calls this only when
-- country_code IS NULL, so user-set values are never overwritten.
CREATE OR REPLACE FUNCTION public.normalize_country_code(p_input text)
RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH input AS (SELECT lower(trim(coalesce(p_input, ''))) AS q)
  SELECT code FROM (
    SELECT code, 0 AS rank
      FROM public.iso_countries, input
     WHERE input.q <> ''
       AND (lower(name_en) = input.q OR lower(name_es) = input.q OR lower(code) = input.q)
    UNION ALL
    SELECT code, 1 AS rank
      FROM public.iso_countries, input
     WHERE input.q <> ''
       AND GREATEST(similarity(lower(name_en), input.q),
                    similarity(lower(name_es), input.q)) > 0.6
  ) t
  ORDER BY rank, code
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.normalize_country_code(text) TO anon, authenticated;

-- 6) Anon-safe view — discovery-safe columns only, NO centroid.
-- The eligibility predicate lives in exactly one place per view; both
-- views read profile_public live (no caching), so toggling private
-- drops a user from the list on the next request.
-- Column order note: karma_total is appended last because Postgres
-- CREATE OR REPLACE VIEW only allows adding columns at the end.
-- Inserting karma_total mid-list is treated as a column rename and
-- breaks db-apply on databases with the previous view definition.
CREATE OR REPLACE VIEW public.community_observers AS
SELECT
  id, username, public.member_name(id) AS display_name, avatar_url, country_code,
  expert_taxa, is_expert,
  observation_count, species_count, obs_count_7d, obs_count_30d,
  last_observation_at, joined_at,
  karma_total
FROM public.users
WHERE hide_from_leaderboards = false;
-- 2026-04-30: dropped `profile_public = true AND` — M28 visibility is now
-- governed solely by its dedicated opt-out (hide_from_leaderboards). The
-- belt-and-suspenders gate on profile_public was inherited from the M08
-- binary privacy model, which is being deprecated in favor of M25's
-- profile_privacy matrix. /community/observers/ is now default-discoverable;
-- users wanting to hide flip the toggle in Profile → Edit.

GRANT SELECT ON public.community_observers TO anon, authenticated;

-- 7) Authenticated-only view — adds centroid_geog for the Nearby
-- feature. Anon callers cannot read centroid via any path; the lack of
-- a GRANT to anon is the security gate (mirrored in UI by the sign-in
-- requirement).
-- Column order note: karma_total is appended LAST (after centroid_lat /
-- centroid_lng) because Postgres CREATE OR REPLACE VIEW only allows
-- adding columns at the end. Inserting karma_total mid-list is treated
-- as a rename of the column at that position and breaks db-apply on
-- databases that already have centroid_lat/lng but no karma_total
-- (the production state since 2026-05-04). Same rule as
-- community_observers above.
CREATE OR REPLACE VIEW public.community_observers_with_centroid AS
SELECT
  id, username, public.member_name(id) AS display_name, avatar_url, country_code,
  expert_taxa, is_expert,
  observation_count, species_count, obs_count_7d, obs_count_30d,
  centroid_geog, last_observation_at, joined_at,
  -- Scalar lat/lng for clients that can't decode the geography WKB
  -- (the /community/map/ heatmap reads these directly). PostGIS
  -- geography → geometry cast is a zero-copy reinterpret for points.
  ST_Y(centroid_geog::geometry) AS centroid_lat,
  ST_X(centroid_geog::geometry) AS centroid_lng,
  karma_total
FROM public.users
WHERE hide_from_leaderboards = false;
-- 2026-04-30: same change as community_observers above — M28-only opt-out.

GRANT SELECT ON public.community_observers_with_centroid TO authenticated;
-- Explicitly NO grant to anon. Lack of grant is the security gate.

-- =====================================================================
-- M28 default visibility (2026-04-30) — A + B + C combined
--
-- Goal: by default, users see all members on /community/observers/.
--   A) New users default to profile_public=true (was false from M08).
--   B) M28 views drop the profile_public requirement (above).
--   C) Backfill existing profile_public=false users to true so they
--      appear immediately. Users who explicitly want privacy can flip
--      profile_public=false (hides /u/ profile page) AND/OR
--      hide_from_leaderboards=true (hides M28 card specifically).
--
-- Idempotent: ALTER COLUMN DEFAULT is no-op on second run; the UPDATE
-- only touches rows that haven't already been backfilled.
-- =====================================================================
ALTER TABLE public.users ALTER COLUMN profile_public SET DEFAULT true;

UPDATE public.users
   SET profile_public = true
 WHERE profile_public = false;

-- =====================================================================
-- Module 26 v1.1 — observation_reaction_summary (2026-04-29)
--
-- Aggregate reaction counts per observation/kind, used by feed cards
-- (ExploreRecent + MyObservations) to render a small "❤ N" chip without
-- an N+1. Rows surface only when the underlying observation_reactions
-- row is readable by the caller — `security_invoker = true` forces the
-- view to evaluate RLS as the caller, not the view owner.
-- =====================================================================
CREATE OR REPLACE VIEW public.observation_reaction_summary
  WITH (security_invoker = true) AS
SELECT observation_id, kind, COUNT(*)::int AS count
  FROM public.observation_reactions
 GROUP BY observation_id, kind;

GRANT SELECT ON public.observation_reaction_summary TO anon, authenticated;

-- 9) Nearby helper — authenticated only. Reads the centroid view
-- (which is not granted to anon), so the SQL-layer privacy gate
-- fires regardless of the UI sign-in check. SECURITY INVOKER:
-- runs with the caller's privileges, so anon callers fail the
-- view-level grant check before the function body even runs.
CREATE OR REPLACE FUNCTION public.community_observers_nearby(
  p_radius_m numeric  DEFAULT 200000,
  p_limit    int      DEFAULT 20,
  p_offset   int      DEFAULT 0,
  p_country  text     DEFAULT NULL,
  p_taxa     text[]   DEFAULT NULL,
  p_experts  boolean  DEFAULT false
)
RETURNS SETOF public.community_observers_with_centroid
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  -- The viewer's own centroid comes through get_my_profile(): it is not a
  -- public column.
  WITH viewer AS (
    SELECT centroid_geog FROM public.get_my_profile()
  )
  SELECT v.*
    FROM public.community_observers_with_centroid v, viewer
   WHERE v.id <> auth.uid()
     AND viewer.centroid_geog IS NOT NULL
     AND ST_DWithin(v.centroid_geog, viewer.centroid_geog, p_radius_m)
     AND (p_country IS NULL OR v.country_code = p_country)
     AND (p_taxa    IS NULL OR v.expert_taxa @> p_taxa)
     AND (p_experts = false OR v.is_expert = true)
   ORDER BY v.centroid_geog <-> viewer.centroid_geog
   LIMIT p_limit OFFSET p_offset;
$$;

REVOKE ALL ON FUNCTION public.community_observers_nearby(numeric, int, int, text, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.community_observers_nearby(numeric, int, int, text, text[], boolean) TO authenticated;

-- 10) Nearby helper at an arbitrary point — authenticated only. Same
-- privacy gate as community_observers_nearby (reads the centroid view,
-- which is not granted to anon), but uses caller-supplied coords
-- instead of the viewer's stored centroid. Lets a brand-new user with
-- no observations still discover nearby observers via GPS. Coords
-- never persist server-side; the client passes them per-call.
CREATE OR REPLACE FUNCTION public.community_observers_nearby_at(
  p_lat      double precision,
  p_lng      double precision,
  p_radius_m numeric  DEFAULT 200000,
  p_limit    int      DEFAULT 20,
  p_offset   int      DEFAULT 0,
  p_country  text     DEFAULT NULL,
  p_taxa     text[]   DEFAULT NULL,
  p_experts  boolean  DEFAULT false
)
RETURNS SETOF public.community_observers_with_centroid
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT v.*
    FROM public.community_observers_with_centroid v
   WHERE v.centroid_geog IS NOT NULL
     AND ST_DWithin(
       v.centroid_geog,
       ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography,
       p_radius_m
     )
     AND (p_country IS NULL OR v.country_code = p_country)
     AND (p_taxa    IS NULL OR v.expert_taxa @> p_taxa)
     AND (p_experts = false OR v.is_expert = true)
   ORDER BY v.centroid_geog <-> ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography
   LIMIT p_limit OFFSET p_offset;
$$;

REVOKE ALL ON FUNCTION public.community_observers_nearby_at(double precision, double precision, numeric, int, int, text, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.community_observers_nearby_at(double precision, double precision, numeric, int, int, text, text[], boolean) TO authenticated;

-- ============================================================
-- Observation detail redesign — material edit tracking + soft-delete
-- (2026-04-29) — see docs/superpowers/specs/2026-04-29-obs-detail-redesign-design.md
-- ============================================================

ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS last_material_edit_at timestamptz;

ALTER TABLE public.media_files
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_media_files_active
  ON public.media_files (observation_id) WHERE deleted_at IS NULL;

COMMENT ON COLUMN public.observations.last_material_edit_at IS
  'Set by observations_material_edit_check_trg when the owner makes a material edit (location > 1 km, observed_at > 24 h, primary_taxon_id change, or photo soft-delete). NULL means no material edits since creation.';

COMMENT ON COLUMN public.media_files.deleted_at IS
  'Soft-delete sentinel. Non-NULL means the owner removed this photo via the obs detail Photos tab. R2 blob is NOT removed in v1; gc-orphan-media cron is a v1.1 follow-up.';

CREATE OR REPLACE FUNCTION public.observations_material_edit_check()
RETURNS trigger AS $$
DECLARE
  is_material boolean := false;
BEGIN
  -- Location moved more than 1 km
  IF NEW.location IS DISTINCT FROM OLD.location AND OLD.location IS NOT NULL THEN
    IF ST_Distance(NEW.location, OLD.location) > 1000 THEN
      is_material := true;
    END IF;
  END IF;

  -- observed_at moved more than 24 hours
  IF NEW.observed_at IS DISTINCT FROM OLD.observed_at AND OLD.observed_at IS NOT NULL THEN
    IF abs(extract(epoch FROM (NEW.observed_at - OLD.observed_at))) > 86400 THEN
      is_material := true;
    END IF;
  END IF;

  -- primary taxon changed (denormalized from identifications by sync_primary_id_trigger)
  IF NEW.primary_taxon_id IS DISTINCT FROM OLD.primary_taxon_id THEN
    is_material := true;
  END IF;

  IF is_material THEN
    NEW.last_material_edit_at := now();
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS observations_material_edit_check_trg ON public.observations;
CREATE TRIGGER observations_material_edit_check_trg
  BEFORE UPDATE ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.observations_material_edit_check();

-- delete_photo_atomic — single transaction wrapper used by the
-- delete-photo Edge Function (PR6 of obs-detail redesign). Wraps the
-- three writes the spec requires:
--   1. soft-delete media_files (deleted_at = now())
--   2. when p_demote: clear validated_by / validated_at and flip
--      is_research_grade = false on the primary identification
--   3. when p_demote: bump observations.last_material_edit_at
-- The Edge Function is responsible for the auth / ownership check; this
-- function trusts its caller (SECURITY DEFINER, EXECUTE granted only to
-- authenticated; service_role can call it via the EF as well).
--
-- Per PR #87 schema correction: identifications has no `verified` column —
-- the demote uses validated_by/validated_at/is_research_grade.
CREATE OR REPLACE FUNCTION public.delete_photo_atomic(
  p_obs_id   uuid,
  p_media_id uuid,
  p_demote   boolean
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.media_files
     SET deleted_at = now()
   WHERE id = p_media_id
     AND observation_id = p_obs_id
     AND deleted_at IS NULL;

  IF p_demote THEN
    UPDATE public.identifications
       SET validated_by      = NULL,
           validated_at      = NULL,
           is_research_grade = false
     WHERE observation_id = p_obs_id
       AND is_primary     = true;

    UPDATE public.observations
       SET last_material_edit_at = now()
     WHERE id = p_obs_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_photo_atomic(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_photo_atomic(uuid, uuid, boolean) TO service_role;

NOTIFY pgrst, 'reload schema';
-- ============================================================
-- Module 27 — Sponsorship requests (beneficiary-initiated discovery)
-- See docs/specs/modules/27-ai-sponsorships.md
-- ============================================================

CREATE TABLE IF NOT EXISTS public.sponsorship_requests (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  target_sponsor_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  message           text CHECK (message IS NULL OR length(message) <= 280),
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','rejected','withdrawn')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  responded_at      timestamptz,
  CHECK (requester_id <> target_sponsor_id),
  UNIQUE (requester_id, target_sponsor_id)
);

CREATE INDEX IF NOT EXISTS sponsorship_requests_target_pending_idx
  ON public.sponsorship_requests (target_sponsor_id, created_at DESC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS sponsorship_requests_requester_idx
  ON public.sponsorship_requests (requester_id, created_at DESC);

ALTER TABLE public.sponsorship_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sponsorship_requests_party_read ON public.sponsorship_requests;
CREATE POLICY sponsorship_requests_party_read ON public.sponsorship_requests
  FOR SELECT TO authenticated
  USING (requester_id = auth.uid() OR target_sponsor_id = auth.uid());

-- Defense-in-depth: explicit RESTRICTIVE deny for client writes (writes go via Edge Function).
DROP POLICY IF EXISTS sponsorship_requests_no_client_insert ON public.sponsorship_requests;
CREATE POLICY sponsorship_requests_no_client_insert ON public.sponsorship_requests
  AS RESTRICTIVE FOR INSERT TO authenticated, anon WITH CHECK (false);
DROP POLICY IF EXISTS sponsorship_requests_no_client_update ON public.sponsorship_requests;
CREATE POLICY sponsorship_requests_no_client_update ON public.sponsorship_requests
  AS RESTRICTIVE FOR UPDATE TO authenticated, anon USING (false);
DROP POLICY IF EXISTS sponsorship_requests_no_client_delete ON public.sponsorship_requests;
CREATE POLICY sponsorship_requests_no_client_delete ON public.sponsorship_requests
  AS RESTRICTIVE FOR DELETE TO authenticated, anon USING (false);

-- Extend audit_op enum
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'sponsorship_request_create';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'sponsorship_request_approve';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'sponsorship_request_reject';
ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'sponsorship_request_withdraw';
-- ── Sponsoring table grants — service_role needs explicit GRANT even with BYPASSRLS ──
-- The Edge Function (sponsorships/index.ts) uses the service_role key. In Supabase,
-- service_role bypasses RLS but still requires table-level GRANT from the schema owner.
-- Without these, all sponsoring Edge Function calls get "permission denied for table …".
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sponsor_credentials    TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sponsorships           TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sponsorship_requests   TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_usage               TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_errors_log          TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- PR8 — admin console hardening
-- ════════════════════════════════════════════════════════════════════════════

-- 1. app_feature_flags — DB-backed feature flags (kills TS/SQL duplication).
--    Runtime source of truth replaces compile-time src/lib/feature-flags.ts
--    which now serves only as seed data.

CREATE TABLE IF NOT EXISTS public.app_feature_flags (
  key         text PRIMARY KEY,
  name        text NOT NULL,
  description text,
  value       boolean NOT NULL DEFAULT false,
  category    text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES public.users(id)
);

ALTER TABLE public.app_feature_flags ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS feature_flags_public_read ON public.app_feature_flags;
CREATE POLICY feature_flags_public_read ON public.app_feature_flags
  FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS feature_flags_no_client_write ON public.app_feature_flags;
CREATE POLICY feature_flags_no_client_write ON public.app_feature_flags
  FOR INSERT TO authenticated WITH CHECK (false);

DROP POLICY IF EXISTS feature_flags_no_client_update ON public.app_feature_flags;
CREATE POLICY feature_flags_no_client_update ON public.app_feature_flags
  FOR UPDATE TO authenticated USING (false);

DROP POLICY IF EXISTS feature_flags_no_client_delete ON public.app_feature_flags;
CREATE POLICY feature_flags_no_client_delete ON public.app_feature_flags
  FOR DELETE TO authenticated USING (false);

GRANT SELECT ON public.app_feature_flags TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.app_feature_flags TO service_role;

-- Seed from src/lib/feature-flags.ts (preserves value on replay).
INSERT INTO public.app_feature_flags (key, name, description, value, category)
VALUES
  ('parallelCascade',        'Parallel cascade ID',                   'Run identifier plugins concurrently rather than sequentially. Reduces median latency at the cost of slightly higher API spend.',                                          true,  'identification'),
  ('megadetectorPreflight',  'MegaDetector preflight',                'Run MegaDetector before PlantNet / iNaturalist to skip photos with no detectable animal or plant. Reduces wasted API calls on blank or human-only photos.',              false, 'identification'),
  ('pushNotifications',      'Push notifications',                    'Web Push (VAPID) for follows, badge awards, and validation outcomes. Requires a service-worker registration and user permission grant.',                                   false, 'pwa'),
  ('localAiIdentification',  'Local AI identification (WebLLM)',      'On-device Phi-3.5-vision identification via WebLLM. Downloads a ~2 GB model on first use. Off by default — gated on explicit user opt-in.',                            false, 'identification'),
  ('darwinCoreExport',       'Darwin Core Archive export',            'Allow authenticated users to download their observations as a DwC-A ZIP via the export-dwca Edge Function.',                                                            true,  'admin'),
  ('socialGraph',            'Social graph (follows / reactions)',    'Module 26 social surfaces: follow/unfollow, notification bell, reactions strip on observation cards.',                                                                     true,  'social'),
  ('bioblitzEvents',         'Bioblitz events UI',                    'Public listing and participation UI for bioblitz events. Ships when the first organizer requests an event.',                                                              false, 'admin'),
  ('weeklyDigest',           'Weekly email digest',                   'Send the weekly digest email (Monday 14:00 local) to users who opted in and have been inactive for 7 days. Also needs UNSUBSCRIBE_SECRET. Off until the owner turns it on.', false, 'notifications'),
  ('enforce_two_person_irreversible', 'Enforce two-person rule on irreversible ops', 'When enabled, the admin dispatcher rejects direct calls to role.revoke / user.ban / observation.hide / badge.revoke unless the call is invoked from proposal.approve. Off by default; flip after operators trust the Proposals queue.', false, 'admin')
ON CONFLICT (key) DO UPDATE
  SET name        = EXCLUDED.name,
      description = EXCLUDED.description,
      category    = EXCLUDED.category;
  -- value is intentionally NOT updated on conflict — preserves runtime toggles.

-- 2. karma_config — DB-backed karma reason deltas (kills TS/SQL duplication).
--    Display source for the admin console. The award_karma() SQL function
--    remains the runtime write source; a future PR can migrate it to read
--    from this table. For now this is the display source.

CREATE TABLE IF NOT EXISTS public.karma_config (
  reason         text PRIMARY KEY,
  delta          numeric,
  description_en text,
  description_es text,
  label_en       text,
  label_es       text,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid REFERENCES public.users(id)
);

ALTER TABLE public.karma_config ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS karma_config_public_read ON public.karma_config;
CREATE POLICY karma_config_public_read ON public.karma_config FOR SELECT USING (true);

GRANT SELECT ON public.karma_config TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.karma_config TO service_role;

-- Seed from src/lib/karma-config.ts (preserves delta on replay).
INSERT INTO public.karma_config (reason, delta, label_en, label_es, description_en, description_es)
VALUES
  ('observation_synced', 1,    'Observation synced',    'Observación sincronizada',  'Awarded when a user syncs a new observation to the platform.',                     'Otorgado cuando el usuario sincroniza una observación nueva.'),
  ('consensus_win',      5,    'Consensus win',         'Consenso ganador',          'Base delta before rarity/streak/expertise/confidence multipliers.',                'Delta base antes de multiplicadores.'),
  ('consensus_loss',     -2,   'Consensus loss',        'Consenso perdido',          'Base penalty before rarity/confidence multipliers (capped at 2×).',               'Penalización base antes de multiplicadores (máx 2×).'),
  ('first_in_rastrum',   10,   'First in Rastrum',      'Primero en Rastrum',        'Awarded for the first observation of a taxon ever recorded on the platform.',     'Otorgado por la primera observación de un taxón registrada en la plataforma.'),
  ('comment_reaction',   0.5,  'Comment reaction',      'Reacción en comentario',    'Awarded when another user reacts positively to a comment.',                       'Otorgado cuando otro usuario reacciona positivamente a un comentario.'),
  ('manual_adjust',      NULL, 'Manual adjustment',     'Ajuste manual',             'Admin-issued karma adjustment. Delta varies per case.',                           'Ajuste de karma emitido por un administrador. El delta varía por caso.'),
  ('observation_deleted', NULL, 'Observation deleted', 'Observación eliminada',    'Takes back the karma an observation earned its observer when it is deleted.', 'Retira el karma que una observación le dio a su autor cuando se elimina.'),
  ('pool_donation',      20,   'Pool donation',         'Donación a pool',           'Awarded when a sponsor donates calls to a platform pool.',                        'Otorgado cuando un patrocinador dona llamadas a un pool.'),
  ('pool_call_sponsor_drip', 0.5, 'Pool call (sponsor drip)', 'Llamada de pool (goteo patrocinador)', 'Small karma drip to the sponsor each time a beneficiary uses a pool call.', 'Pequeño goteo de karma al patrocinador cada vez que un beneficiario usa una llamada del pool.')
ON CONFLICT (reason) DO UPDATE
  SET label_en       = EXCLUDED.label_en,
      label_es       = EXCLUDED.label_es,
      description_en = EXCLUDED.description_en,
      description_es = EXCLUDED.description_es;
  -- delta is intentionally NOT updated on conflict — preserves any future runtime edits.

-- profile_karma_breakdown: per-reason aggregation of recent karma_events
-- for use by the profile page's expandable breakdown widget.
-- Self-only: only the calling user can see their own breakdown, except
-- admins (has_role(auth.uid(), 'admin')) which can see any user's.
-- The denormalised label join makes this one round-trip from the client.
CREATE OR REPLACE FUNCTION public.profile_karma_breakdown(
  p_user_id uuid,
  p_window  interval DEFAULT '7 days'
)
RETURNS TABLE (
  reason    text,
  label_en  text,
  label_es  text,
  count     bigint,
  sum_delta numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_user_id IS DISTINCT FROM auth.uid()
     AND NOT public.has_role(auth.uid(), 'admin')
  THEN
    RAISE EXCEPTION 'profile_karma_breakdown: forbidden';
  END IF;

  RETURN QUERY
  SELECT
    ke.reason,
    COALESCE(kc.label_en, ke.reason)              AS label_en,
    COALESCE(kc.label_es, ke.reason)              AS label_es,
    COUNT(*)::bigint                              AS count,
    COALESCE(SUM(ke.delta), 0)::numeric           AS sum_delta
  FROM public.karma_events ke
  LEFT JOIN public.karma_config kc ON kc.reason = ke.reason
  WHERE ke.user_id = p_user_id
    AND ke.created_at >= now() - p_window
  GROUP BY ke.reason, kc.label_en, kc.label_es
  ORDER BY sum_delta DESC, count DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.profile_karma_breakdown(uuid, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.profile_karma_breakdown(uuid, interval) TO authenticated;

-- 3. karma_rarity_multipliers — DB-backed rarity multipliers.

CREATE TABLE IF NOT EXISTS public.karma_rarity_multipliers (
  bucket        text PRIMARY KEY,
  multiplier    numeric NOT NULL,
  label_en      text,
  label_es      text,
  display_order int NOT NULL DEFAULT 0
);

ALTER TABLE public.karma_rarity_multipliers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS karma_rarity_multipliers_public_read ON public.karma_rarity_multipliers;
CREATE POLICY karma_rarity_multipliers_public_read ON public.karma_rarity_multipliers FOR SELECT USING (true);

GRANT SELECT ON public.karma_rarity_multipliers TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.karma_rarity_multipliers TO service_role;

-- Seed from src/lib/karma-config.ts RARITY_MULTIPLIERS.
INSERT INTO public.karma_rarity_multipliers (bucket, multiplier, label_en, label_es, display_order)
VALUES
  ('1', 1.0, 'Very common (top 10%)',      'Muy común (top 10%)',          1),
  ('2', 1.5, 'Common (50–90th pctile)',    'Común (percentil 50–90)',      2),
  ('3', 2.5, 'Uncommon (10–50th pctile)',  'Poco común (percentil 10–50)', 3),
  ('4', 4.0, 'Rare (bottom 10%)',          'Raro (10% inferior)',          4),
  ('5', 5.0, 'Very rare (<5 obs)',         'Muy raro (<5 obs)',            5)
ON CONFLICT (bucket) DO UPDATE
  SET label_en = EXCLUDED.label_en,
      label_es = EXCLUDED.label_es;
  -- multiplier is intentionally NOT updated on conflict.

-- 4. Extend audit_op for taxon conservation actions if not already present.
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'taxon_conservation_set';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ═══════════════════════════════════════════════════════════════════════════
-- PR10 — Subject UX: ban_appeals + audit_ops + notification kind extensions
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. Extend notifications.kind CHECK to include ban lifecycle + appeal events.
--    Postgres CHECK constraints cannot be altered in place; the idempotent
--    approach is to drop and recreate with the extended list.
ALTER TABLE public.notifications
  DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN (
    'follow','follow_accepted','reaction','comment','mention',
    'identification','badge','digest',
    'ban_received','ban_lifted','appeal_rejected'
  ));

-- 2. Extend audit_op enum for appeal outcomes (IF NOT EXISTS = idempotent).
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'appeal_accepted';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'appeal_rejected';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3. ban_appeals table.
CREATE TABLE IF NOT EXISTS public.ban_appeals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ban_id          uuid NOT NULL REFERENCES public.user_bans(id) ON DELETE CASCADE,
  appellant_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  message         text NOT NULL CHECK (length(message) BETWEEN 20 AND 2000),
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','accepted','rejected','withdrawn')),
  reviewer_id     uuid REFERENCES public.users(id),
  reviewer_note   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  reviewed_at     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_ban_appeals_ban ON public.ban_appeals(ban_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ban_appeals_pending ON public.ban_appeals(status, created_at) WHERE status = 'pending';

ALTER TABLE public.ban_appeals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ban_appeals_self_read ON public.ban_appeals;
CREATE POLICY ban_appeals_self_read ON public.ban_appeals
  FOR SELECT TO authenticated
  USING (appellant_id = auth.uid());

DROP POLICY IF EXISTS ban_appeals_mod_read ON public.ban_appeals;
CREATE POLICY ban_appeals_mod_read ON public.ban_appeals
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'moderator') OR public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS ban_appeals_self_insert ON public.ban_appeals;
CREATE POLICY ban_appeals_self_insert ON public.ban_appeals
  FOR INSERT TO authenticated
  WITH CHECK (
    appellant_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.user_bans
      WHERE id = ban_id
        AND user_id = auth.uid()
        AND revoked_at IS NULL
    )
  );

DROP POLICY IF EXISTS ban_appeals_no_client_update ON public.ban_appeals;
CREATE POLICY ban_appeals_no_client_update ON public.ban_appeals
  FOR UPDATE TO authenticated USING (false);

DROP POLICY IF EXISTS ban_appeals_no_client_delete ON public.ban_appeals;
CREATE POLICY ban_appeals_no_client_delete ON public.ban_appeals
  FOR DELETE TO authenticated USING (false);

GRANT SELECT, INSERT ON public.ban_appeals TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.ban_appeals TO service_role;

-- ============================================================
-- PROJECTS (M29) — ANP / monitoring-protocol polygons
-- ============================================================
-- A project is a named polygon (typically an ANP, reserve, or sampling
-- grid) that observations are auto-tagged into when their location
-- falls inside the polygon. Used by professional monitoring workflows
-- (PROREST 2026, DRFSIPS) to filter / export per-protocol data.
--
-- Auto-tagging happens via a BEFORE INSERT/UPDATE trigger on
-- observations: if location is set and project_id is null, find the
-- first project whose polygon contains the point and assign it.
--
-- Privacy: project polygons are public by default but visibility=
-- 'private' restricts membership-only. Observation→project linkage
-- gates the same way (a public project's tagged observations remain
-- subject to the existing obs_public_read predicate; private projects
-- only expose their tagged observations to project_members rows).

CREATE TABLE IF NOT EXISTS public.projects (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  slug            text NOT NULL UNIQUE
                  CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,63}$'),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  name_es         text CHECK (length(name_es) BETWEEN 1 AND 200),
  description     text CHECK (length(description) <= 4000),
  description_es  text CHECK (length(description_es) <= 4000),
  polygon         geography(MultiPolygon, 4326) NOT NULL,
  visibility      text NOT NULL DEFAULT 'public'
                  CHECK (visibility IN ('public','private')),
  owner_user_id   uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  species_list    jsonb,                 -- optional whitelist (PROREST taxon IDs)
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_projects_polygon ON public.projects USING GIST(polygon);
CREATE INDEX IF NOT EXISTS idx_projects_owner   ON public.projects(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_projects_visible ON public.projects(visibility);

CREATE TABLE IF NOT EXISTS public.project_members (
  project_id  uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES public.users(id)    ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'member'
              CHECK (role IN ('owner','validator','member')),
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_project_members_user ON public.project_members(user_id);

-- Denormalised project_id on observations. Auto-assigned by trigger
-- when location is provided. Manual override allowed for cases where
-- the GPS is fuzzy / outside the polygon by mistake.
ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.projects(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_obs_project ON public.observations(project_id)
  WHERE project_id IS NOT NULL;

-- ── Auto-assign trigger ────────────────────────────────────────────
-- Picks the first project whose polygon contains NEW.location.
-- "First" is ordered by `created_at ASC` so the longest-lived project
-- wins on overlap (operators with overlapping polygons should resolve
-- by editing one or the other).
--
-- SECURITY DEFINER so the trigger:
--   (a) can auto-tag observations into private projects whose rows the
--       writer can't SELECT under their own RLS — without this, "polygon
--       is the routing key" silently breaks for non-member writers
--       landing on a private polygon.
--   (b) bypasses RLS evaluation on `projects` entirely. Even though the
--       projects ↔ project_members cycle is now broken at the policy
--       level (helper functions below), keeping the trigger as DEFINER
--       belts-and-braces against future cross-table policies on either
--       side accidentally re-introducing it.
-- Public precision rules (2026-12): a project link on an observation is a
-- public column, so it must not say more than the observation's public
-- point. A link is allowed when
--   - the project is private and the observer owns or belongs to it: at
--     any level (its polygon is not public, so the link places nothing for
--     outsiders); a private project never captures other people's rows;
--   - the project is public and the level is none (explicit links may sit
--     outside the polygon, e.g. fuzzy GPS), or a coarsening level whose
--     whole public cell the polygon covers. Never at full.
-- Auto-tagging picks the oldest allowed project whose polygon covers the
-- row's public cell (its point at none). An explicit link that is no
-- longer allowed (the level got stricter) is cleared and re-tagged.
CREATE OR REPLACE FUNCTION public.observation_project_allowed(
  p_project_id uuid, p_observer uuid, p_level text, p_location geography
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.projects p
     WHERE p.id = p_project_id
       AND CASE
             WHEN p.visibility <> 'public' THEN
               p.owner_user_id = p_observer
               OR EXISTS (SELECT 1 FROM public.project_members pm
                           WHERE pm.project_id = p.id AND pm.user_id = p_observer)
             WHEN coalesce(p_level, 'none') = 'none' THEN true
             WHEN p_level = 'full' THEN false
             ELSE p_location IS NOT NULL
                  AND ST_Covers(p.polygon::geometry, public.public_cell(p_level, p_location)::geometry)
           END
  );
$$;

CREATE OR REPLACE FUNCTION public.observation_project_for(
  p_observer uuid, p_level text, p_location geography
)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT p.id
    FROM public.projects p
   WHERE p_location IS NOT NULL
     -- Inside the polygon: the point for private projects, the public cell
     -- (the point at none) for public ones; then the link rules above.
     AND ST_Covers(p.polygon::geometry,
                   CASE WHEN p.visibility = 'public'
                        THEN public.public_cell(coalesce(p_level, 'none'), p_location)
                        ELSE p_location END::geometry)
     AND public.observation_project_allowed(p.id, p_observer, p_level, p_location)
   ORDER BY p.created_at ASC
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.assign_observation_to_project()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  -- Honour explicit assignments (or unassignments) from the client, while
  -- they are allowed at the row's level.
  IF NEW.project_id IS NOT NULL THEN
    IF public.observation_project_allowed(NEW.project_id, NEW.observer_id, NEW.obscure_level, NEW.location) THEN
      RETURN NEW;
    END IF;
    NEW.project_id := NULL;
  ELSIF TG_OP = 'UPDATE'
        AND NEW.location IS NOT DISTINCT FROM OLD.location
        AND NEW.obscure_level IS NOT DISTINCT FROM OLD.obscure_level THEN
    -- Nothing that decides the link changed: keep an explicit unassignment.
    RETURN NEW;
  END IF;
  IF NEW.location IS NULL THEN
    RETURN NEW;
  END IF;
  NEW.project_id := public.observation_project_for(NEW.observer_id, NEW.obscure_level, NEW.location);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS assign_observation_to_project_trigger ON public.observations;
CREATE TRIGGER assign_observation_to_project_trigger
  BEFORE INSERT OR UPDATE OF location, obscure_level, obscure_level_requested, primary_taxon_id, project_id
  ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.assign_observation_to_project();

-- ── Membership/owner predicate helpers ──────────────────────────────
-- These exist purely to break the projects ↔ project_members RLS cycle
-- (Postgres 42P17 — observed in prod 2026-04-30 on PATCH /observations
-- when the BEFORE UPDATE OF location trigger scanned `projects` and the
-- USING clause expanded into project_members → back into projects).
--
-- Both helpers are SECURITY DEFINER + STABLE + boolean-only:
--   - SECURITY DEFINER → the EXISTS subquery executes under the function
--     owner (postgres, BYPASSRLS), so policies on the inner table do
--     not re-evaluate. The cycle is broken at the SQL planner level.
--   - boolean return only → the function cannot leak rows; an attacker
--     calling is_project_member(p, target_uid) only learns yes/no for a
--     specific pair, which is information they can already infer from
--     the public RLS-surfaced join.
--   - search_path pinned → defends against shadowed schema attacks now
--     that the function runs with elevated privilege.
CREATE OR REPLACE FUNCTION public.is_project_owner(p_project_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT p_user_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.projects
        WHERE id = p_project_id
          AND owner_user_id = p_user_id
     );
$$;

CREATE OR REPLACE FUNCTION public.is_project_member(p_project_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT p_user_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.project_members
        WHERE project_id = p_project_id
          AND user_id    = p_user_id
     );
$$;

REVOKE ALL ON FUNCTION public.is_project_owner(uuid, uuid)  FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_project_member(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_project_owner(uuid, uuid)  TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_project_member(uuid, uuid) TO anon, authenticated, service_role;

-- ── RLS ──────────────────────────────────────────────────────────────
ALTER TABLE public.projects        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_members ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS projects_public_read ON public.projects;
CREATE POLICY projects_public_read ON public.projects
  FOR SELECT
  USING (
    visibility = 'public'
    OR owner_user_id = auth.uid()
    OR public.is_project_member(id, auth.uid())
  );

DROP POLICY IF EXISTS projects_owner_insert ON public.projects;
CREATE POLICY projects_owner_insert ON public.projects
  FOR INSERT TO authenticated
  WITH CHECK (owner_user_id = auth.uid());

DROP POLICY IF EXISTS projects_owner_update ON public.projects;
CREATE POLICY projects_owner_update ON public.projects
  FOR UPDATE TO authenticated
  USING (owner_user_id = auth.uid())
  WITH CHECK (owner_user_id = auth.uid());

DROP POLICY IF EXISTS projects_owner_delete ON public.projects;
CREATE POLICY projects_owner_delete ON public.projects
  FOR DELETE TO authenticated
  USING (owner_user_id = auth.uid());

-- The four project_members policies all routed through inline EXISTS
-- subqueries against `projects`, which expanded `projects_public_read`,
-- which referenced `project_members` again → 42P17 recursion. They now
-- call is_project_owner() instead, which bypasses RLS via SECURITY DEFINER.
DROP POLICY IF EXISTS project_members_read ON public.project_members;
CREATE POLICY project_members_read ON public.project_members
  FOR SELECT
  USING (
    user_id = auth.uid()
    OR public.is_project_owner(project_id, auth.uid())
  );

DROP POLICY IF EXISTS project_members_owner_write ON public.project_members;
CREATE POLICY project_members_owner_write ON public.project_members
  FOR INSERT TO authenticated
  WITH CHECK (public.is_project_owner(project_id, auth.uid()));

DROP POLICY IF EXISTS project_members_owner_delete ON public.project_members;
CREATE POLICY project_members_owner_delete ON public.project_members
  FOR DELETE TO authenticated
  USING (public.is_project_owner(project_id, auth.uid()));

GRANT SELECT                        ON public.projects        TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE        ON public.projects        TO authenticated;
GRANT SELECT                        ON public.project_members TO anon, authenticated;
GRANT INSERT, DELETE                ON public.project_members TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.projects        TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.project_members TO service_role;

-- ── Read view (RLS-respecting) with polygon as GeoJSON ──────────────
-- A SECURITY INVOKER view: queries inherit the caller's RLS, so anon
-- gets only public rows; owners + members see private + public; service
-- role sees all. supabase-js consumers use this instead of selecting
-- `polygon` directly (PostgREST returns geography as base64 WKB).
CREATE OR REPLACE VIEW public.projects_with_geojson
  WITH (security_invoker = true) AS
SELECT
  p.id,
  p.slug,
  p.name,
  p.name_es,
  p.description,
  p.description_es,
  p.visibility,
  p.owner_user_id,
  p.species_list,
  p.created_at,
  p.updated_at,
  CASE
    WHEN p.polygon IS NOT NULL THEN ST_AsGeoJSON(p.polygon)::jsonb
    ELSE NULL
  END                                      AS polygon_geojson,
  CASE
    WHEN p.polygon IS NOT NULL THEN ST_Area(p.polygon) / 1e6
    ELSE NULL
  END                                      AS area_km2
FROM public.projects p;

GRANT SELECT ON public.projects_with_geojson TO anon, authenticated, service_role;

-- ── Owner-scoped upsert RPC accepting GeoJSON text ──────────────────
-- supabase-js can't write geography columns directly (PostgREST has no
-- WKB encoder). The client passes GeoJSON; this RPC parses it and
-- enforces owner_user_id = auth.uid() before INSERT/UPDATE. RLS still
-- guards the underlying table — this just makes the write ergonomic.
CREATE OR REPLACE FUNCTION public.upsert_project(
  p_slug             text,
  p_name             text,
  p_name_es          text,
  p_description      text,
  p_description_es   text,
  p_visibility       text,
  p_polygon_geojson  jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_geom    geometry;
  v_geog    geography;
  v_uid     uuid := auth.uid();
  v_owner   uuid;
  v_id      uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'auth required' USING ERRCODE = '42501';
  END IF;
  IF p_visibility NOT IN ('public','private') THEN
    RAISE EXCEPTION 'visibility must be public|private' USING ERRCODE = '22023';
  END IF;
  v_geom := ST_SetSRID(ST_GeomFromGeoJSON(p_polygon_geojson::text), 4326);
  -- Promote a Polygon to MultiPolygon so the column type is uniform.
  IF GeometryType(v_geom) = 'POLYGON' THEN
    v_geom := ST_Multi(v_geom);
  END IF;
  IF GeometryType(v_geom) <> 'MULTIPOLYGON' THEN
    RAISE EXCEPTION 'GeoJSON must be Polygon or MultiPolygon' USING ERRCODE = '22023';
  END IF;
  v_geog := v_geom::geography;

  -- Reject if the slug exists and isn't owned by the caller.
  SELECT owner_user_id INTO v_owner
    FROM public.projects WHERE slug = p_slug;
  IF v_owner IS NOT NULL AND v_owner <> v_uid THEN
    RAISE EXCEPTION 'slug taken' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.projects (
    slug, name, name_es, description, description_es, visibility, owner_user_id, polygon
  ) VALUES (
    p_slug, p_name, p_name_es, p_description, p_description_es, p_visibility, v_uid, v_geog
  )
  ON CONFLICT (slug) DO UPDATE SET
    name           = EXCLUDED.name,
    name_es        = EXCLUDED.name_es,
    description    = EXCLUDED.description,
    description_es = EXCLUDED.description_es,
    visibility     = EXCLUDED.visibility,
    polygon        = EXCLUDED.polygon,
    updated_at     = now()
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_project(text,text,text,text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.upsert_project(text,text,text,text,text,text,jsonb)
  TO authenticated, service_role;
-- ADMIN RATE LIMIT BUCKETS (PR11 — durable across isolates)
-- ============================================================
-- Token-bucket state for the admin Edge Function dispatcher.
-- The in-memory Map in rate-limit.ts resets on every cold start; this
-- table persists across isolates so a determined attacker cannot evade
-- the limit by outlasting cold-start windows.
--
-- Access: service_role only. No client reads, no client writes.
-- The consume_rate_limit_token() function is SECURITY DEFINER so it
-- bypasses RLS but is only callable by service_role.

CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
  actor_id    uuid PRIMARY KEY,
  tokens      numeric NOT NULL DEFAULT 30,
  last_refill timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rate_limit_no_client_read ON public.rate_limit_buckets;
CREATE POLICY rate_limit_no_client_read ON public.rate_limit_buckets
  FOR SELECT TO authenticated, anon USING (false);

GRANT SELECT, INSERT, UPDATE ON public.rate_limit_buckets TO service_role;

-- Atomic UPSERT + token-consume in a single RPC call.
-- Returns (allowed boolean, retry_after_seconds int, tokens_remaining numeric).
-- Fail-open semantics live in the Edge Function: if this RPC errors, the
-- dispatcher lets the request through rather than locking everyone out.
CREATE OR REPLACE FUNCTION public.consume_rate_limit_token(
  p_actor_id uuid,
  p_cost numeric DEFAULT 1.0,
  p_capacity numeric DEFAULT 30.0,
  p_refill_per_second numeric DEFAULT 0.5
) RETURNS TABLE (allowed boolean, retry_after_seconds int, tokens_remaining numeric)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_tokens numeric;
BEGIN
  -- Atomic UPSERT — first call initialises the bucket at full capacity.
  INSERT INTO public.rate_limit_buckets (actor_id, tokens, last_refill, updated_at)
  VALUES (p_actor_id, p_capacity, v_now, v_now)
  ON CONFLICT (actor_id) DO UPDATE
  SET tokens = LEAST(p_capacity, public.rate_limit_buckets.tokens
                                  + EXTRACT(EPOCH FROM (v_now - public.rate_limit_buckets.last_refill))
                                  * p_refill_per_second),
      last_refill = v_now,
      updated_at = v_now
  RETURNING public.rate_limit_buckets.tokens INTO v_tokens;

  IF v_tokens >= p_cost THEN
    UPDATE public.rate_limit_buckets
    SET tokens = tokens - p_cost,
        updated_at = v_now
    WHERE actor_id = p_actor_id
    RETURNING tokens INTO v_tokens;
    RETURN QUERY SELECT true, 0, v_tokens;
  ELSE
    RETURN QUERY SELECT
      false,
      CEIL((p_cost - v_tokens) / p_refill_per_second)::int,
      v_tokens;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.consume_rate_limit_token(uuid, numeric, numeric, numeric) FROM public;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit_token(uuid, numeric, numeric, numeric) TO service_role;

-- ============================================================
-- ADMIN OBSERVABILITY (PR12 — Section C-2)
-- ============================================================
-- Three admin-only sinks fed by the dispatcher and a pair of cron jobs:
--   * admin_anomalies        — automated anomaly detections from admin_audit
--   * admin_health_digests   — weekly platform-health snapshots
--   * function_errors        — Edge Function structured error sink
--
-- Read access is gated by has_role(auth.uid(),'admin'); writes happen via
-- service_role only (cron / SECURITY DEFINER functions / Edge Functions).

-- 1. audit_op enum extensions for the new actions
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'anomaly_acknowledge';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'audit_export';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. admin_anomalies — captures detections from admin_audit scans
CREATE TABLE IF NOT EXISTS public.admin_anomalies (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL,
  actor_id         uuid REFERENCES auth.users(id),
  window_start     timestamptz NOT NULL,
  window_end       timestamptz NOT NULL,
  event_count      int NOT NULL,
  details          jsonb NOT NULL DEFAULT '{}'::jsonb,
  acknowledged_at  timestamptz,
  acknowledged_by  uuid REFERENCES auth.users(id),
  ack_notes        text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT admin_anomalies_unique_window UNIQUE (kind, actor_id, window_start)
);

CREATE INDEX IF NOT EXISTS idx_admin_anomalies_actor
  ON public.admin_anomalies (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_anomalies_unack
  ON public.admin_anomalies (acknowledged_at NULLS FIRST, created_at DESC);

ALTER TABLE public.admin_anomalies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admin_anomalies_admin_read ON public.admin_anomalies;
CREATE POLICY admin_anomalies_admin_read ON public.admin_anomalies
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS admin_anomalies_no_client_write ON public.admin_anomalies;
CREATE POLICY admin_anomalies_no_client_write ON public.admin_anomalies
  FOR ALL TO authenticated
  USING (false) WITH CHECK (false);

GRANT SELECT                          ON public.admin_anomalies TO authenticated;
GRANT SELECT, INSERT, UPDATE          ON public.admin_anomalies TO service_role;

-- 3. admin_health_digests — weekly snapshots
CREATE TABLE IF NOT EXISTS public.admin_health_digests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_start  timestamptz NOT NULL,
  period_end    timestamptz NOT NULL,
  metrics       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT admin_health_digests_unique_period UNIQUE (period_start, period_end)
);

CREATE INDEX IF NOT EXISTS idx_admin_health_digests_period
  ON public.admin_health_digests (period_end DESC);

ALTER TABLE public.admin_health_digests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admin_health_digests_admin_read ON public.admin_health_digests;
CREATE POLICY admin_health_digests_admin_read ON public.admin_health_digests
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS admin_health_digests_no_client_write ON public.admin_health_digests;
CREATE POLICY admin_health_digests_no_client_write ON public.admin_health_digests
  FOR ALL TO authenticated
  USING (false) WITH CHECK (false);

GRANT SELECT                          ON public.admin_health_digests TO authenticated;
GRANT SELECT, INSERT                  ON public.admin_health_digests TO service_role;

-- 4. function_errors — Edge Function structured error sink
CREATE TABLE IF NOT EXISTS public.function_errors (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  function_name  text NOT NULL,
  code           text NOT NULL,
  actor_id       uuid,
  context        jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message  text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_function_errors_fn
  ON public.function_errors (function_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_function_errors_code
  ON public.function_errors (code, created_at DESC);

ALTER TABLE public.function_errors ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS function_errors_admin_read ON public.function_errors;
CREATE POLICY function_errors_admin_read ON public.function_errors
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS function_errors_no_client_write ON public.function_errors;
CREATE POLICY function_errors_no_client_write ON public.function_errors
  FOR ALL TO authenticated
  USING (false) WITH CHECK (false);

GRANT SELECT                          ON public.function_errors TO authenticated;
GRANT SELECT, INSERT                  ON public.function_errors TO service_role;

-- 5. detect_admin_anomalies — runs hourly via pg_cron, surfaces three rules.
--
--   * High rate     — > 50 admin_audit rows from one actor in any rolling
--                     1-hour window in the last hour.
--   * Bulk delete   — > 10 actions whose op text contains 'hide', 'revoke',
--                     'ban', or 'delete' in the last hour from one actor.
--   * Off-hours     — >= 5 actions outside 06:00–22:00 in the actor's
--                     local time (PR14: respects users.timezone, falls
--                     back to UTC when NULL).
--
-- Each detection is INSERTed into admin_anomalies with ON CONFLICT DO NOTHING
-- on (kind, actor_id, window_start) so re-runs over an overlapping window
-- are idempotent. The window_start is truncated to the hour so a single
-- detection per actor+kind+hour is the natural deduplication key.
CREATE OR REPLACE FUNCTION public.detect_admin_anomalies()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now     timestamptz := now();
  v_start   timestamptz := date_trunc('hour', v_now) - interval '1 hour';
  v_end     timestamptz := date_trunc('hour', v_now);
BEGIN
  -- High rate: > 50 rows in [v_start, v_end) from one actor.
  INSERT INTO public.admin_anomalies (kind, actor_id, window_start, window_end, event_count, details)
  SELECT
    'high_rate',
    actor_id,
    v_start,
    v_end,
    count(*),
    jsonb_build_object('threshold', 50)
  FROM public.admin_audit
  WHERE created_at >= v_start AND created_at < v_end
  GROUP BY actor_id
  HAVING count(*) > 50
  ON CONFLICT (kind, actor_id, window_start) DO NOTHING;

  -- Bulk delete: > 10 destructive-ish ops from one actor in the window.
  INSERT INTO public.admin_anomalies (kind, actor_id, window_start, window_end, event_count, details)
  SELECT
    'bulk_delete',
    actor_id,
    v_start,
    v_end,
    count(*),
    jsonb_build_object(
      'threshold', 10,
      'ops_seen', array_agg(DISTINCT op::text)
    )
  FROM public.admin_audit
  WHERE created_at >= v_start AND created_at < v_end
    AND (
      op::text LIKE '%hide%'   OR
      op::text LIKE '%revoke%' OR
      op::text LIKE '%ban%'    OR
      op::text LIKE '%delete%'
    )
  GROUP BY actor_id
  HAVING count(*) > 10
  ON CONFLICT (kind, actor_id, window_start) DO NOTHING;

  -- Off-hours: >= 5 actions outside 06:00–22:00 in the actor's local
  -- timezone (PR14). users.timezone is consulted via LEFT JOIN so admins
  -- without a configured tz fall back to UTC. The detail row records the
  -- evaluated zone for forensics.
  INSERT INTO public.admin_anomalies (kind, actor_id, window_start, window_end, event_count, details)
  SELECT
    'off_hours',
    a.actor_id,
    v_start,
    v_end,
    count(*),
    jsonb_build_object(
      'threshold', 5,
      'allowed_hours_local', '06:00-22:00',
      'tz', COALESCE(u.timezone, 'UTC')
    )
  FROM public.admin_audit a
  LEFT JOIN public.users u ON u.id = a.actor_id
  WHERE a.created_at >= v_start AND a.created_at < v_end
    AND (
      EXTRACT(HOUR FROM a.created_at AT TIME ZONE COALESCE(u.timezone, 'UTC')) < 6
      OR EXTRACT(HOUR FROM a.created_at AT TIME ZONE COALESCE(u.timezone, 'UTC')) >= 22
    )
  GROUP BY a.actor_id, u.timezone
  HAVING count(*) >= 5
  ON CONFLICT (kind, actor_id, window_start) DO NOTHING;
END $$;

REVOKE ALL ON FUNCTION public.detect_admin_anomalies() FROM public;
GRANT EXECUTE ON FUNCTION public.detect_admin_anomalies() TO service_role;

-- 6. compute_admin_health_digest — runs weekly via pg_cron. Aggregates a set
-- of platform metrics for the previous 7 days and inserts one row into
-- admin_health_digests. ON CONFLICT DO NOTHING keeps re-runs idempotent.
CREATE OR REPLACE FUNCTION public.compute_admin_health_digest()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_period_end   timestamptz := now();
  v_period_start timestamptz := v_period_end - interval '7 days';
  v_metrics      jsonb;
BEGIN
  SELECT jsonb_build_object(
    'admin_actions',     COALESCE((
      SELECT count(*)::bigint FROM public.admin_audit
      WHERE created_at >= v_period_start AND created_at < v_period_end
    ), 0),
    'bans_issued',       COALESCE((
      SELECT count(*)::bigint FROM public.user_bans
      WHERE created_at >= v_period_start AND created_at < v_period_end
    ), 0),
    'bans_lifted',       COALESCE((
      SELECT count(*)::bigint FROM public.user_bans
      WHERE revoked_at IS NOT NULL
        AND revoked_at >= v_period_start AND revoked_at < v_period_end
    ), 0),
    'appeals_open',      COALESCE((
      SELECT count(*)::bigint FROM public.ban_appeals
      WHERE status = 'pending'
    ), 0),
    'reports_open',      COALESCE((
      SELECT count(*)::bigint FROM public.reports
      WHERE status IN ('open', 'triaged')
    ), 0),
    'anomalies_unack',   COALESCE((
      SELECT count(*)::bigint FROM public.admin_anomalies
      WHERE acknowledged_at IS NULL
    ), 0),
    'function_errors_7d', COALESCE((
      SELECT count(*)::bigint FROM public.function_errors
      WHERE created_at >= v_period_start AND created_at < v_period_end
    ), 0)
  ) INTO v_metrics;

  INSERT INTO public.admin_health_digests (period_start, period_end, metrics)
  VALUES (v_period_start, v_period_end, v_metrics)
  ON CONFLICT (period_start, period_end) DO NOTHING;
END $$;

REVOKE ALL ON FUNCTION public.compute_admin_health_digest() FROM public;
GRANT EXECUTE ON FUNCTION public.compute_admin_health_digest() TO service_role;

-- ═════════════════════════════════════════════════════════════════════
-- PR13 — Future-proofing primitives
-- See docs/runbooks/admin-time-bounded-roles.md
-- See docs/runbooks/admin-two-person-rule.md
-- See docs/runbooks/admin-webhooks.md
-- See docs/runbooks/admin-trust-scores.md
-- ═════════════════════════════════════════════════════════════════════

-- 1. Time-bounded role grants
-- ─────────────────────────────────────────────────────────────────────
-- user_roles.expires_at and auto_revoke_reason are added next to the table,
-- so has_role() checks expiry from its first definition. A daily cron
-- (auto-revoke-expired-roles-daily) runs auto_revoke_expired_roles() to
-- soft-revoke any role rows past expiry and write an admin_audit row.

CREATE OR REPLACE FUNCTION public.auto_revoke_expired_roles()
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_row record;
  v_count int := 0;
  v_actor uuid;
BEGIN
  -- The cron job has no actor_id; we record a fixed sentinel via a NULL
  -- actor in details->>'auto'. admin_audit.actor_id is NOT NULL, so we
  -- need a placeholder — we resolve to the granting admin so the audit
  -- trail still ties back to a real human. If granted_by is NULL (rare,
  -- legacy rows), we fall back to the user_id itself.
  FOR v_row IN
    SELECT user_id, role, granted_by, expires_at
      FROM public.user_roles
     WHERE revoked_at IS NULL
       AND expires_at IS NOT NULL
       AND expires_at <= v_now
  LOOP
    UPDATE public.user_roles
       SET revoked_at         = v_now,
           auto_revoke_reason = 'expired'
     WHERE user_id = v_row.user_id
       AND role    = v_row.role
       AND revoked_at IS NULL;

    v_actor := COALESCE(v_row.granted_by, v_row.user_id);
    INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, before, after, reason)
    VALUES (
      v_actor,
      'role_revoke',
      'user',
      v_row.user_id::text,
      jsonb_build_object('role', v_row.role, 'expires_at', v_row.expires_at),
      jsonb_build_object('revoked_at', v_now, 'auto_revoke_reason', 'expired'),
      'auto-revoke: role grant expired'
    );

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION public.auto_revoke_expired_roles() FROM public;
GRANT EXECUTE ON FUNCTION public.auto_revoke_expired_roles() TO service_role;

-- 2. Two-person rule on irreversible actions
-- ─────────────────────────────────────────────────────────────────────
-- New table admin_action_proposals stores pending irreversible actions.
-- Approver MUST differ from proposer (handler-side check). Proposals
-- expire after 24h; expire_stale_proposals() flips status to 'expired'.

DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'proposal_create';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'proposal_approve';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'proposal_reject';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.admin_action_proposals (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposer_id         uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  op                  public.audit_op NOT NULL,
  target_type         text NOT NULL,
  target_id           text NOT NULL,
  payload             jsonb NOT NULL,
  reason              text NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'executed')),
  approver_id         uuid REFERENCES auth.users(id),
  approved_at         timestamptz,
  rejected_at         timestamptz,
  executed_at         timestamptz,
  executed_audit_id   bigint REFERENCES public.admin_audit(id),
  expires_at          timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_action_proposals_status_created
  ON public.admin_action_proposals (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_action_proposals_proposer
  ON public.admin_action_proposals (proposer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_action_proposals_expires
  ON public.admin_action_proposals (expires_at)
  WHERE status = 'pending';

ALTER TABLE public.admin_action_proposals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admin_action_proposals_admin_read ON public.admin_action_proposals;
CREATE POLICY admin_action_proposals_admin_read ON public.admin_action_proposals
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS admin_action_proposals_no_client_write ON public.admin_action_proposals;
CREATE POLICY admin_action_proposals_no_client_write ON public.admin_action_proposals
  FOR ALL TO authenticated
  USING (false) WITH CHECK (false);

GRANT SELECT                          ON public.admin_action_proposals TO authenticated;
GRANT SELECT, INSERT, UPDATE          ON public.admin_action_proposals TO service_role;

CREATE OR REPLACE FUNCTION public.expire_stale_proposals()
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count int;
BEGIN
  WITH updated AS (
    UPDATE public.admin_action_proposals
       SET status = 'expired'
     WHERE status = 'pending'
       AND expires_at <= now()
    RETURNING id
  )
  SELECT count(*)::int INTO v_count FROM updated;
  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION public.expire_stale_proposals() FROM public;
GRANT EXECUTE ON FUNCTION public.expire_stale_proposals() TO service_role;

-- 3. Webhook subscriptions
-- ─────────────────────────────────────────────────────────────────────
-- admin_webhooks: per-subscription URL + event filter + HMAC secret.
-- admin_webhook_deliveries: append-only delivery log (debugging + retry
-- planning). dispatch_admin_webhooks(event, payload) is a SECURITY DEFINER
-- helper that pg_net's a POST to every enabled, matching subscription
-- and disables the subscription after 10 consecutive failures.

DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'webhook_create';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'webhook_update';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'webhook_delete';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'webhook_test';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.admin_webhooks (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url                  text NOT NULL CHECK (url ~ '^https://'),
  events               text[] NOT NULL,
  secret               text NOT NULL,
  enabled              boolean NOT NULL DEFAULT true,
  created_by           uuid NOT NULL REFERENCES auth.users(id),
  last_delivery_at     timestamptz,
  last_delivery_status int,
  consecutive_failures int NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_webhooks_enabled
  ON public.admin_webhooks (enabled)
  WHERE enabled = true;

ALTER TABLE public.admin_webhooks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admin_webhooks_admin_read ON public.admin_webhooks;
CREATE POLICY admin_webhooks_admin_read ON public.admin_webhooks
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS admin_webhooks_no_client_write ON public.admin_webhooks;
CREATE POLICY admin_webhooks_no_client_write ON public.admin_webhooks
  FOR ALL TO authenticated
  USING (false) WITH CHECK (false);

GRANT SELECT                          ON public.admin_webhooks TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE  ON public.admin_webhooks TO service_role;

CREATE TABLE IF NOT EXISTS public.admin_webhook_deliveries (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id   uuid NOT NULL REFERENCES public.admin_webhooks(id) ON DELETE CASCADE,
  event        text NOT NULL,
  payload      jsonb NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  status_code  int,
  error        text
);

-- PR14: replay protection columns. nonce is stamped into the signed body
-- as _meta.nonce so receivers can dedupe; request_id is the bigint
-- pg_net.http_post returns, persisted so reconcile_webhook_deliveries()
-- can later JOIN against net._http_response and write back the resolved
-- status_code (pg_net is fire-and-forget, so the synchronous INSERT into
-- this table cannot capture the response).
ALTER TABLE public.admin_webhook_deliveries
  ADD COLUMN IF NOT EXISTS nonce      text NOT NULL DEFAULT gen_random_uuid()::text,
  ADD COLUMN IF NOT EXISTS request_id bigint;

CREATE INDEX IF NOT EXISTS idx_admin_webhook_deliveries_webhook
  ON public.admin_webhook_deliveries (webhook_id, attempted_at DESC);

-- Partial index drives the reconcile cron's hot-path lookup.
CREATE INDEX IF NOT EXISTS idx_admin_webhook_deliveries_pending
  ON public.admin_webhook_deliveries (request_id)
  WHERE status_code IS NULL AND request_id IS NOT NULL;

ALTER TABLE public.admin_webhook_deliveries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admin_webhook_deliveries_admin_read ON public.admin_webhook_deliveries;
CREATE POLICY admin_webhook_deliveries_admin_read ON public.admin_webhook_deliveries
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS admin_webhook_deliveries_no_client_write ON public.admin_webhook_deliveries;
CREATE POLICY admin_webhook_deliveries_no_client_write ON public.admin_webhook_deliveries
  FOR ALL TO authenticated
  USING (false) WITH CHECK (false);

GRANT SELECT                          ON public.admin_webhook_deliveries TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE  ON public.admin_webhook_deliveries TO service_role;

-- HMAC-SHA256 signing helper. pgcrypto provides hmac() with the right
-- semantics; we hex-encode the digest because it's slightly more
-- ergonomic for verification on the receiver side than base64.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION public.dispatch_admin_webhooks(p_event text, p_payload jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row record;
  v_body          text;
  v_signed_payload jsonb;
  v_event_id       text;
  v_nonce          text;
  v_timestamp      text;
  v_sig  text;
  v_request_id bigint;
BEGIN
  -- PR14 replay protection: stamp _meta into the signed payload so the
  -- HMAC commits to a specific (event_id, nonce, timestamp) tuple.
  -- Receivers dedupe on event_id and reject when timestamp drifts more
  -- than ~5 minutes. event_id is generated per dispatch so two webhooks
  -- subscribed to the same trigger see the same event_id.
  v_event_id  := gen_random_uuid()::text;
  v_timestamp := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');

  FOR v_row IN
    SELECT id, url, secret
      FROM public.admin_webhooks
     WHERE enabled = true
       AND p_event = ANY (events)
  LOOP
    -- Per-delivery nonce so a body signed for webhook A cannot be
    -- replayed against webhook B and pass dedupe.
    v_nonce := gen_random_uuid()::text;
    v_signed_payload := p_payload || jsonb_build_object(
      '_meta', jsonb_build_object(
        'event_id',  v_event_id,
        'event',     p_event,
        'timestamp', v_timestamp,
        'nonce',     v_nonce,
        'version',   1
      )
    );
    v_body := v_signed_payload::text;
    v_sig := encode(
      hmac(v_body::bytea, v_row.secret::bytea, 'sha256'),
      'hex'
    );

    BEGIN
      v_request_id := net.http_post(
        url     := v_row.url,
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'X-Rastrum-Signature', 'sha256=' || v_sig,
          'X-Rastrum-Event',     p_event,
          'X-Rastrum-Event-Id',  v_event_id,
          'X-Rastrum-Timestamp', v_timestamp,
          'X-Rastrum-Nonce',     v_nonce
        ),
        body    := v_signed_payload
      );

      INSERT INTO public.admin_webhook_deliveries (webhook_id, event, payload, nonce, request_id)
      VALUES (v_row.id, p_event, v_signed_payload, v_nonce, v_request_id);

      UPDATE public.admin_webhooks
         SET last_delivery_at  = now(),
             consecutive_failures = 0
       WHERE id = v_row.id;
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO public.admin_webhook_deliveries (webhook_id, event, payload, nonce, error)
      VALUES (v_row.id, p_event, v_signed_payload, v_nonce, SQLERRM);

      UPDATE public.admin_webhooks
         SET last_delivery_at     = now(),
             consecutive_failures = consecutive_failures + 1,
             enabled              = (consecutive_failures + 1 < 10)
       WHERE id = v_row.id;
    END;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.dispatch_admin_webhooks(text, jsonb) FROM public;
GRANT EXECUTE ON FUNCTION public.dispatch_admin_webhooks(text, jsonb) TO service_role;

-- PR14: reconcile webhook deliveries by joining the pending rows against
-- pg_net's internal _http_response table. dispatch_admin_webhooks() is
-- fire-and-forget by design (pg_net.http_post returns immediately with a
-- bigint request id); the response lands later in net._http_response. A
-- cron at every 2 minutes calls this function to write status_code +
-- error back into admin_webhook_deliveries and bump the parent webhook's
-- consecutive_failures counter / last_delivery_status. Idempotent —
-- skips rows that already have a status_code.
CREATE OR REPLACE FUNCTION public.reconcile_webhook_deliveries()
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, net
AS $$
DECLARE
  v_updated int := 0;
BEGIN
  -- Resolve pending deliveries against net._http_response. Mark the
  -- webhook's last_delivery_status from the freshest result; bump
  -- consecutive_failures when status_code is in 4xx/5xx or NULL after
  -- timeout. The cron's 2-minute cadence + pg_net's default 5s timeout
  -- means a true unreachable receiver lands in the failure branch
  -- within ~3 minutes.
  WITH pending AS (
    SELECT d.id           AS delivery_id,
           d.webhook_id   AS webhook_id,
           d.request_id   AS request_id,
           r.status_code  AS resp_status,
           r.error_msg    AS resp_error,
           r.timed_out    AS resp_timed_out
      FROM public.admin_webhook_deliveries d
      JOIN net._http_response r ON r.id = d.request_id
     WHERE d.status_code IS NULL
       AND d.request_id IS NOT NULL
  ),
  upd AS (
    UPDATE public.admin_webhook_deliveries d
       SET status_code = p.resp_status,
           error       = COALESCE(p.resp_error,
                                  CASE WHEN p.resp_timed_out THEN 'timeout' END,
                                  d.error)
      FROM pending p
     WHERE d.id = p.delivery_id
    RETURNING d.id, d.webhook_id, d.status_code
  )
  SELECT count(*)::int INTO v_updated FROM upd;

  -- Bump consecutive_failures on the parent webhook for any 4xx/5xx /
  -- NULL status_code resolutions. 2xx/3xx resolutions reset the counter.
  -- Done in a second pass so the WITH ... RETURNING above stays simple.
  UPDATE public.admin_webhooks w
     SET last_delivery_status = sub.status_code,
         consecutive_failures = CASE
           WHEN sub.status_code BETWEEN 200 AND 399 THEN 0
           ELSE w.consecutive_failures + 1
         END,
         enabled = CASE
           WHEN sub.status_code BETWEEN 200 AND 399 THEN w.enabled
           ELSE (w.consecutive_failures + 1 < 10)
         END
    FROM (
      SELECT DISTINCT ON (d.webhook_id)
             d.webhook_id, d.status_code
        FROM public.admin_webhook_deliveries d
       WHERE d.status_code IS NOT NULL
         AND d.attempted_at >= now() - interval '10 minutes'
       ORDER BY d.webhook_id, d.attempted_at DESC
    ) sub
   WHERE w.id = sub.webhook_id;

  RETURN v_updated;
END $$;

REVOKE ALL ON FUNCTION public.reconcile_webhook_deliveries() FROM public;
GRANT EXECUTE ON FUNCTION public.reconcile_webhook_deliveries() TO service_role;

-- Triggers — fan out from anomaly creation + privileged audit ops to
-- subscribed webhooks. AFTER INSERT keeps the dispatch out of the
-- critical-path commit; failures inside dispatch_admin_webhooks() are
-- swallowed and logged to admin_webhook_deliveries.
CREATE OR REPLACE FUNCTION public.admin_anomalies_dispatch_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.dispatch_admin_webhooks('anomaly_created', to_jsonb(NEW));
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS admin_anomalies_dispatch ON public.admin_anomalies;
CREATE TRIGGER admin_anomalies_dispatch
AFTER INSERT ON public.admin_anomalies
FOR EACH ROW EXECUTE FUNCTION public.admin_anomalies_dispatch_trigger();

CREATE OR REPLACE FUNCTION public.admin_audit_dispatch_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_event text;
BEGIN
  v_event := CASE NEW.op::text
    WHEN 'user_ban'      THEN 'user_banned'
    WHEN 'user_unban'    THEN 'user_unbanned'
    WHEN 'role_grant'    THEN 'role_granted'
    WHEN 'role_revoke'   THEN 'role_revoked'
    ELSE NULL
  END;
  IF v_event IS NOT NULL THEN
    PERFORM public.dispatch_admin_webhooks(v_event, to_jsonb(NEW));
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS admin_audit_dispatch ON public.admin_audit;
CREATE TRIGGER admin_audit_dispatch
AFTER INSERT ON public.admin_audit
FOR EACH ROW EXECUTE FUNCTION public.admin_audit_dispatch_trigger();

-- 4. Moderator trust score (v1.1 — PR14)
-- ─────────────────────────────────────────────────────────────────────
-- !! Any change to this function MUST bump the version comment in
-- !! `docs/runbooks/admin-trust-scores.md` AND ship a runbook entry
-- !! explaining the rationale. Trust scores are surfaced to admins;
-- !! silent reformulations would be confusing and unfair.
--
-- Version: 1.1 (2026-04-29)
--
-- Formula (weighted sum, clamped to 0..100):
--   base               = 70
--   anomaly_factor     = -8 × unack_anomalies_last_30d  (older anomalies
--                        decay to zero weight)
--   overturn_penalty   = -25 × overturn_rate            (where overturn_rate
--                        is the fraction of report.dismiss actions
--                        reversed by a *different* moderator within 7 days)
--   action_volume      = +30 × min(1, sqrt(active_days_last_90d / 30))
--                        (rewards consistency without rewarding raw
--                        bursts; capped at +30)
--   recency_bonus      = +5 if the moderator acted in the last 7 days
--
-- Returns NULL when the user is neither moderator nor admin.

CREATE OR REPLACE FUNCTION public.compute_moderator_trust_score(p_user_id uuid)
RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_unack             int;
  v_dismiss_total     int;
  v_dismiss_overturned int;
  v_overturn_rate     numeric := 0.0;
  v_active_days       int;
  v_recent_action     boolean;
  v_score             numeric;
BEGIN
  IF NOT (public.has_role(p_user_id, 'moderator') OR public.has_role(p_user_id, 'admin')) THEN
    RETURN NULL;
  END IF;

  -- Anomaly factor: only the last 30 days at full weight; older
  -- unacknowledged anomalies don't penalise indefinitely.
  SELECT count(*)::int INTO v_unack
    FROM public.admin_anomalies
   WHERE actor_id = p_user_id
     AND acknowledged_at IS NULL
     AND created_at >= now() - interval '30 days';

  -- Overturn rate: report.dismiss actions taken by this moderator that
  -- were subsequently re-opened or resolved by a *different*
  -- moderator within 7 days. We approximate "overturned" as: the same
  -- target_id received a later report_resolve audit row from a
  -- different actor inside the 7-day window.
  SELECT count(*)::int INTO v_dismiss_total
    FROM public.admin_audit
   WHERE actor_id = p_user_id
     AND op::text = 'report_dismiss'
     AND created_at >= now() - interval '90 days';

  IF v_dismiss_total > 0 THEN
    SELECT count(DISTINCT a.id)::int INTO v_dismiss_overturned
      FROM public.admin_audit a
     WHERE a.actor_id = p_user_id
       AND a.op::text = 'report_dismiss'
       AND a.created_at >= now() - interval '90 days'
       AND EXISTS (
         SELECT 1 FROM public.admin_audit b
          WHERE b.target_id   = a.target_id
            AND b.target_type = a.target_type
            AND b.actor_id   <> p_user_id
            AND b.op::text   = 'report_resolve'
            AND b.created_at >  a.created_at
            AND b.created_at <= a.created_at + interval '7 days'
       );
    v_overturn_rate := v_dismiss_overturned::numeric / v_dismiss_total::numeric;
  END IF;

  -- Action volume: count of distinct days the moderator wrote at least
  -- one admin_audit row in the last 90. The sqrt-then-cap shape rewards
  -- consistency (5 days → ~ +12, 30 days → +30) without giving infinite
  -- credit for an admin who handled 1 ticket every day for years.
  SELECT count(DISTINCT date_trunc('day', created_at))::int INTO v_active_days
    FROM public.admin_audit
   WHERE actor_id = p_user_id
     AND created_at >= now() - interval '90 days';

  -- Recency: did they act at all in the last 7 days?
  SELECT EXISTS (
    SELECT 1 FROM public.admin_audit
     WHERE actor_id = p_user_id
       AND created_at >= now() - interval '7 days'
  ) INTO v_recent_action;

  v_score :=  70.0
            -  8.0 * v_unack
            - 25.0 * v_overturn_rate
            + 30.0 * least(1.0, sqrt(v_active_days::numeric / 30.0))
            + (CASE WHEN v_recent_action THEN 5.0 ELSE 0.0 END);

  RETURN greatest(0.0, least(100.0, v_score));
END $$;

REVOKE ALL ON FUNCTION public.compute_moderator_trust_score(uuid) FROM public;
GRANT EXECUTE ON FUNCTION public.compute_moderator_trust_score(uuid) TO authenticated, service_role;

CREATE OR REPLACE VIEW public.moderator_trust_scores AS
SELECT u.id AS user_id,
       u.username,
       u.display_name,
       public.compute_moderator_trust_score(u.id) AS trust_score
  FROM public.users u
 WHERE EXISTS (
   SELECT 1 FROM public.user_roles ur
    WHERE ur.user_id = u.id
      AND ur.role IN ('moderator', 'admin')
      AND (ur.revoked_at IS NULL OR ur.revoked_at > now())
      AND (ur.expires_at IS NULL OR ur.expires_at > now())
 );

GRANT SELECT ON public.moderator_trust_scores TO authenticated;

-- ============================================================
-- PR15 — Observability UI surface (Health + Errors + Webhook drill-down)
-- See docs/runbooks/admin-health-digest.md
-- See docs/runbooks/admin-function-errors.md
-- See docs/runbooks/admin-webhooks.md
-- ============================================================

-- 1. audit_op enum extensions for the new actions.
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'health_recompute';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'error_acknowledge';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'error_acknowledge_bulk';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'webhook_replay';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Admin dispatcher ops that had no enum value, so their audit insert could
-- never succeed. 'user.merge' keeps the dotted spelling both writers use
-- (the handler and merge_user_accounts()). merge_user_accounts() still
-- references missing tables and a missing admin_audit.payload column (owner
-- follow-up). Guarded by tests/unit/admin-audit-op-enum.test.ts.
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'expert_app_approve';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'expert_app_reject';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'user.merge';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.audit_op ADD VALUE IF NOT EXISTS 'pool_approve';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. function_errors — acknowledge audit fields.
-- The Errors tab (/console/errors/) lets admins triage and acknowledge
-- operationally-handled rows. Acknowledged rows stay in the table so the
-- audit trail and post-mortem queries are preserved.
ALTER TABLE public.function_errors
  ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz;
ALTER TABLE public.function_errors
  ADD COLUMN IF NOT EXISTS acknowledged_by uuid REFERENCES auth.users(id);
ALTER TABLE public.function_errors
  ADD COLUMN IF NOT EXISTS ack_notes text;

-- Drives the default Unacknowledged tab — partial index keeps writes cheap
-- (most acknowledged rows aren't read again outside forensics queries).
CREATE INDEX IF NOT EXISTS function_errors_unack_idx
  ON public.function_errors (created_at DESC)
  WHERE acknowledged_at IS NULL;
-- M27.1 — Multi-provider vision (#116, #118)
-- ============================================================
-- Adds provider variants beyond direct-Anthropic to the AI cascade:
-- AWS Bedrock (#116), OpenAI / Azure OpenAI / Gemini / Vertex AI
-- (#118). Plus per-sponsor model selection so beneficiaries on a
-- given credential see Haiku-cost or Sonnet-quality consistently.
--
-- Migration is additive-only:
--   • `ai_provider` enum gains 5 values via ALTER TYPE … ADD VALUE
--   • `ai_credential_kind` enum gains 4 values
--   • `sponsor_credentials` gets `preferred_model` (default
--     'claude-haiku-4-5') and `endpoint` (Azure URL / Vertex region)
--   • `sponsorships` and `sponsor_pools` get the same
--     `preferred_model` so a pool sponsor can cap to Haiku-only.

DO $$ BEGIN
  ALTER TYPE public.ai_provider ADD VALUE IF NOT EXISTS 'bedrock';
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.ai_provider ADD VALUE IF NOT EXISTS 'openai';
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.ai_provider ADD VALUE IF NOT EXISTS 'azure_openai';
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.ai_provider ADD VALUE IF NOT EXISTS 'gemini';
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.ai_provider ADD VALUE IF NOT EXISTS 'vertex_ai';
EXCEPTION WHEN others THEN NULL; END $$;

DO $$ BEGIN
  ALTER TYPE public.ai_credential_kind ADD VALUE IF NOT EXISTS 'bedrock';
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.ai_credential_kind ADD VALUE IF NOT EXISTS 'openai_api_key';
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.ai_credential_kind ADD VALUE IF NOT EXISTS 'azure_openai';
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.ai_credential_kind ADD VALUE IF NOT EXISTS 'gemini_api_key';
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TYPE public.ai_credential_kind ADD VALUE IF NOT EXISTS 'vertex_ai';
EXCEPTION WHEN others THEN NULL; END $$;

-- (sponsor_credentials.preferred_model + endpoint are added inline
--  with the original CREATE TABLE near line 3625 — they're referenced
--  by `resolve_sponsorship` below, which is itself defined before
--  this M27.1 block runs in the same file.)

-- ============================================================
-- M27.2 — Platform-wide AI call pool (#115)
-- ============================================================
-- Sponsor donates N calls to a shared pool that any user can draw
-- from. Per-user daily cap (`pool_consumption`) prevents Sybil
-- abuse. Resolution order in identify EF:
--   1. BYO key (client_keys) — always wins
--   2. User's personal sponsorship (existing M27 1-to-1)
--   3. Platform pool — round-robin among active pools
--   4. Skip Claude (PlantNet only)
--
-- Privacy: the consumer's user_id is recorded in pool_consumption
-- but never joined to auth.users.email in any RPC. Sponsors see
-- only aggregate stats.

CREATE TABLE IF NOT EXISTS public.sponsor_pools (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sponsor_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  credential_id   uuid NOT NULL REFERENCES public.sponsor_credentials(id) ON DELETE RESTRICT,
  total_cap       integer NOT NULL CHECK (total_cap BETWEEN 1 AND 1000000),
  used            integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  monthly_reset   boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active','paused','exhausted')),
  preferred_model text NOT NULL DEFAULT 'claude-haiku-4-5'
                  CHECK (length(preferred_model) BETWEEN 1 AND 64),
  daily_user_cap  integer NOT NULL DEFAULT 10
                  CHECK (daily_user_cap BETWEEN 1 AND 1000),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sponsor_pools_sponsor ON public.sponsor_pools(sponsor_id);
CREATE INDEX IF NOT EXISTS idx_sponsor_pools_active
  ON public.sponsor_pools(status) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.pool_consumption (
  user_id  uuid    NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  day      date    NOT NULL,
  count    integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_pool_consumption_day ON public.pool_consumption(day);

ALTER TABLE public.sponsor_pools     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pool_consumption  ENABLE ROW LEVEL SECURITY;

-- Clients only create pools and pause/resume them (src/lib/sponsorships.ts);
-- edits, soft-deletes and usage go through the sponsorships Edge Function
-- as service_role. So: an INSERT policy (own credential; the RESTRICTIVE
-- policy below adds "unrevoked"), an UPDATE policy on live pools only, no
-- client DELETE, and SELECT only through sponsor_pools_owner_read. The old
-- FOR ALL policy also acted as a SELECT policy that showed soft-deleted
-- pools and allowed client DELETE. Column-level UPDATE (status) and the
-- status-transition trigger are below; the grants are at the end of the
-- file, after the blanket table grant.
DROP POLICY IF EXISTS sponsor_pools_owner_write ON public.sponsor_pools;

DROP POLICY IF EXISTS sponsor_pools_owner_insert ON public.sponsor_pools;
CREATE POLICY sponsor_pools_owner_insert ON public.sponsor_pools
  FOR INSERT TO authenticated
  WITH CHECK (
    sponsor_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.sponsor_credentials c
       WHERE c.id = credential_id AND c.user_id = auth.uid()
    )
  );

-- sponsor_pools_owner_update is created further down, once deleted_at exists.

DROP POLICY IF EXISTS sponsor_pools_insert_active_credential ON public.sponsor_pools;
CREATE POLICY sponsor_pools_insert_active_credential ON public.sponsor_pools
  AS RESTRICTIVE
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.sponsor_credentials c
       WHERE c.id = credential_id AND c.user_id = auth.uid() AND c.revoked_at IS NULL
    )
  );

-- RLS cannot see OLD, so moving an existing pool onto a revoked credential
-- is blocked here; a revoked credential must not start serving a pool.
CREATE OR REPLACE FUNCTION public.sponsor_pools_block_revoked_credential()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp AS $$
BEGIN
  IF NEW.credential_id IS DISTINCT FROM OLD.credential_id AND EXISTS (
    SELECT 1 FROM public.sponsor_credentials c
     WHERE c.id = NEW.credential_id AND c.revoked_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'sponsor_pools: credential % is revoked', NEW.credential_id
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sponsor_pools_block_revoked_credential ON public.sponsor_pools;
CREATE TRIGGER sponsor_pools_block_revoked_credential
  BEFORE UPDATE OF credential_id ON public.sponsor_pools
  FOR EACH ROW EXECUTE FUNCTION public.sponsor_pools_block_revoked_credential();

-- A client may only pause or resume: active <-> paused. 'exhausted' is set by
-- consume_pool_slot() and cleared by the monthly reset; both run as the
-- owner or service_role, which this trigger lets through.
CREATE OR REPLACE FUNCTION public.sponsor_pools_client_status_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT (OLD.status IN ('active', 'paused') AND NEW.status IN ('active', 'paused')) THEN
    RAISE EXCEPTION 'sponsor_pools: a client may only switch a pool between active and paused'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sponsor_pools_client_status_guard ON public.sponsor_pools;
CREATE TRIGGER sponsor_pools_client_status_guard
  BEFORE UPDATE OF status ON public.sponsor_pools
  FOR EACH ROW EXECUTE FUNCTION public.sponsor_pools_client_status_guard();

-- pool_consumption is read-only for the user themselves; service role
-- (the identify EF) does the increments via RPC.
DROP POLICY IF EXISTS pool_consumption_self_read ON public.pool_consumption;
CREATE POLICY pool_consumption_self_read ON public.pool_consumption
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- No table-level UPDATE/DELETE for authenticated: owners may change only
-- status (column grant further down), and a table-level grant here would
-- re-open what the early narrowing closed for the rest of the apply.
GRANT SELECT                         ON public.sponsor_pools     TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sponsor_pools     TO service_role;
GRANT SELECT                         ON public.pool_consumption  TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pool_consumption  TO service_role;

-- ── Pool donation karma — +20 on INSERT to sponsor_pools ────────────
-- Awards pool_donation karma to the sponsor when they create a new pool.
-- pool_donation karma is paid once per sponsor (lifetime), however many
-- pools or credentials they create. The ledger survives pool deletion;
-- credential_id records the pool that earned it.
CREATE TABLE IF NOT EXISTS public.pool_donation_awards (
  sponsor_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  credential_id uuid NOT NULL,
  awarded_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sponsor_id)
);

-- Databases created while the key was (sponsor_id, credential_id): keep each
-- sponsor's earliest row and re-key on sponsor_id. No-op once applied.
DO $pool_awards_per_sponsor$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i
     WHERE i.indrelid = 'public.pool_donation_awards'::regclass
       AND i.indisprimary AND i.indnatts > 1
  ) THEN
    DELETE FROM public.pool_donation_awards a
     USING public.pool_donation_awards b
     WHERE a.sponsor_id = b.sponsor_id
       AND (a.awarded_at, a.credential_id) > (b.awarded_at, b.credential_id);
    ALTER TABLE public.pool_donation_awards DROP CONSTRAINT pool_donation_awards_pkey;
    ALTER TABLE public.pool_donation_awards ADD PRIMARY KEY (sponsor_id);
  END IF;
END
$pool_awards_per_sponsor$;
ALTER TABLE public.pool_donation_awards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pool_donation_awards FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pool_donation_awards TO service_role;

-- Sponsors who already have a pool were already paid: record them so a new
-- pool does not pay again. Insert-only, idempotent.
INSERT INTO public.pool_donation_awards (sponsor_id, credential_id, awarded_at)
SELECT DISTINCT ON (sponsor_id) sponsor_id, credential_id, created_at
  FROM public.sponsor_pools
 ORDER BY sponsor_id, created_at, credential_id
ON CONFLICT (sponsor_id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.award_pool_donation_karma() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_new integer;
BEGIN
  INSERT INTO public.pool_donation_awards (sponsor_id, credential_id)
  VALUES (NEW.sponsor_id, NEW.credential_id)
  ON CONFLICT (sponsor_id) DO NOTHING;
  GET DIAGNOSTICS v_new = ROW_COUNT;
  IF v_new > 0 THEN
    PERFORM public.add_karma_simple(NEW.sponsor_id, 20, 'pool_donation');
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sponsor_pools_award_donation_karma ON public.sponsor_pools;
CREATE TRIGGER sponsor_pools_award_donation_karma AFTER INSERT ON public.sponsor_pools
  FOR EACH ROW EXECUTE FUNCTION public.award_pool_donation_karma();

-- ============================================================
-- CAMERA STATIONS (M31, issue #112) — sampling-effort metadata for camera traps
-- ============================================================
-- A station is a fixed camera deployment. Active periods record
-- when the camera was capturing — needed for trap-night counts +
-- standardised wildlife monitoring indices (RAI, detection rate per
-- 100 trap-nights, species richness per station/project).
--
-- Depends on M29 (projects) — every station belongs to a project,
-- and the auto-tagging trigger on observations writes project_id
-- before this module's logic ever runs.
--
-- v1 ships the schema + minimal owner-RLS. UI / metric rollups are
-- v1.1 follow-ups.

CREATE TABLE IF NOT EXISTS public.camera_stations (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  project_id      uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  station_key     text NOT NULL CHECK (length(station_key) BETWEEN 1 AND 64),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  name_es         text CHECK (length(name_es) BETWEEN 1 AND 200),
  coords          geography(Point, 4326) NOT NULL,
  habitat         text,
  camera_model    text,
  notes           text CHECK (length(notes) <= 4000),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, station_key)
);

CREATE INDEX IF NOT EXISTS idx_camera_stations_project ON public.camera_stations(project_id);
CREATE INDEX IF NOT EXISTS idx_camera_stations_coords  ON public.camera_stations USING GIST(coords);

CREATE TABLE IF NOT EXISTS public.camera_station_periods (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  station_id  uuid NOT NULL REFERENCES public.camera_stations(id) ON DELETE CASCADE,
  start_date  date NOT NULL,
  end_date    date,
  notes       text CHECK (length(notes) <= 1000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_csp_station ON public.camera_station_periods(station_id, start_date);

-- Optional FK from observations → station; populated by the CLI
-- importer when --station-key is supplied. The auto-tagging by
-- coordinates happens via the project polygon (M29) — station
-- assignment stays explicit because two stations within one polygon
-- need different trap-night counts.
ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS camera_station_id uuid
    REFERENCES public.camera_stations(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_obs_camera_station ON public.observations(camera_station_id)
  WHERE camera_station_id IS NOT NULL;

-- ── RLS ──────────────────────────────────────────────────────────────
-- A camera_station inherits its project's visibility — public projects
-- expose stations to anon; private projects restrict to project members.

ALTER TABLE public.camera_stations         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.camera_station_periods  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS camera_stations_read ON public.camera_stations;
CREATE POLICY camera_stations_read ON public.camera_stations
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.projects p
       WHERE p.id = camera_stations.project_id
         AND (
           p.visibility = 'public'
           OR p.owner_user_id = auth.uid()
           OR EXISTS (
             SELECT 1 FROM public.project_members pm
              WHERE pm.project_id = p.id AND pm.user_id = auth.uid()
           )
         )
    )
  );

DROP POLICY IF EXISTS camera_stations_owner_write ON public.camera_stations;
CREATE POLICY camera_stations_owner_write ON public.camera_stations
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.projects p
       WHERE p.id = camera_stations.project_id
         AND p.owner_user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS camera_stations_owner_update ON public.camera_stations;
CREATE POLICY camera_stations_owner_update ON public.camera_stations
  FOR UPDATE TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.projects p WHERE p.id = camera_stations.project_id AND p.owner_user_id = auth.uid())
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.projects p WHERE p.id = camera_stations.project_id AND p.owner_user_id = auth.uid())
  );

DROP POLICY IF EXISTS camera_stations_owner_delete ON public.camera_stations;
CREATE POLICY camera_stations_owner_delete ON public.camera_stations
  FOR DELETE TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.projects p WHERE p.id = camera_stations.project_id AND p.owner_user_id = auth.uid())
  );

DROP POLICY IF EXISTS camera_station_periods_read ON public.camera_station_periods;
CREATE POLICY camera_station_periods_read ON public.camera_station_periods
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.camera_stations cs
       JOIN public.projects p ON p.id = cs.project_id
       WHERE cs.id = camera_station_periods.station_id
         AND (
           p.visibility = 'public'
           OR p.owner_user_id = auth.uid()
           OR EXISTS (
             SELECT 1 FROM public.project_members pm
              WHERE pm.project_id = p.id AND pm.user_id = auth.uid()
           )
         )
    )
  );

DROP POLICY IF EXISTS camera_station_periods_owner_write ON public.camera_station_periods;
CREATE POLICY camera_station_periods_owner_write ON public.camera_station_periods
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.camera_stations cs
       JOIN public.projects p ON p.id = cs.project_id
       WHERE cs.id = camera_station_periods.station_id
         AND p.owner_user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.camera_stations cs
       JOIN public.projects p ON p.id = cs.project_id
       WHERE cs.id = camera_station_periods.station_id
         AND p.owner_user_id = auth.uid()
    )
  );

GRANT SELECT                        ON public.camera_stations         TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE        ON public.camera_stations         TO authenticated;
GRANT SELECT                        ON public.camera_station_periods  TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE        ON public.camera_station_periods  TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.camera_stations         TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.camera_station_periods  TO service_role;

-- ── Trap-night helper ────────────────────────────────────────────────
-- Returns the number of nights a station was active across all its
-- periods, optionally bounded to a date range. NULL end_date means
-- "still active" — counted up to the supplied upper bound (or now()).
CREATE OR REPLACE FUNCTION public.station_trap_nights(
  p_station_id uuid,
  p_from       date DEFAULT NULL,
  p_to         date DEFAULT NULL
)
RETURNS integer
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(SUM(
    GREATEST(
      0,
      LEAST(COALESCE(end_date, COALESCE(p_to, current_date)), COALESCE(p_to, current_date))
        - GREATEST(start_date, COALESCE(p_from, start_date))
    )
  ), 0)::integer
  FROM public.camera_station_periods
  WHERE station_id = p_station_id;
$$;

-- PUBLIC gets EXECUTE by default; production has no PUBLIC grant (drift
-- report, 2026-12-21), so revoke it before granting the roles that need it.
REVOKE EXECUTE ON FUNCTION public.station_trap_nights(uuid, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.station_trap_nights(uuid, date, date) TO anon, authenticated, service_role;

-- ── MCP platform metrics ─────────────────────────────────────────────
-- Called by the MCP server's get_platform_status tool (scope: status).
-- Returns aggregate counts safe to share with any token holder.
CREATE OR REPLACE FUNCTION public.platform_status_metrics()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'total_observations',    (SELECT COUNT(*) FROM observations WHERE sync_status = 'synced'),
    'total_species',         (SELECT COUNT(DISTINCT primary_taxon_id) FROM observations WHERE sync_status = 'synced' AND primary_taxon_id IS NOT NULL),
    'active_observers_30d',  (SELECT COUNT(DISTINCT observer_id) FROM observations WHERE sync_status = 'synced' AND observed_at >= now() - interval '30 days'),
    'public_projects',       (SELECT COUNT(*) FROM projects WHERE visibility = 'public'),
    'observations_7d',       (SELECT COUNT(*) FROM observations WHERE observed_at >= now() - interval '7 days' AND sync_status = 'synced'),
    'as_of',                 now()
  )
$$;
REVOKE ALL ON FUNCTION public.platform_status_metrics() FROM public;
GRANT EXECUTE ON FUNCTION public.platform_status_metrics() TO service_role;

-- Called by the MCP server's get_admin_metrics tool (scope: admin).
-- The Edge Function also verifies the caller holds the admin role before
-- invoking this, so the service_role-only grant is a second guard.
CREATE OR REPLACE FUNCTION public.admin_platform_metrics()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'total_users',           (SELECT COUNT(*) FROM users),
    'new_users_7d',          (SELECT COUNT(*) FROM users WHERE joined_at >= now() - interval '7 days'),
    'new_users_30d',         (SELECT COUNT(*) FROM users WHERE joined_at >= now() - interval '30 days'),
    'total_observations',    (SELECT COUNT(*) FROM observations WHERE sync_status = 'synced'),
    'observations_7d',       (SELECT COUNT(*) FROM observations WHERE observed_at >= now() - interval '7 days' AND sync_status = 'synced'),
    'observations_30d',      (SELECT COUNT(*) FROM observations WHERE observed_at >= now() - interval '30 days' AND sync_status = 'synced'),
    'active_users_7d',       (SELECT COUNT(DISTINCT observer_id) FROM observations WHERE observed_at >= now() - interval '7 days'),
    'total_species',         (SELECT COUNT(DISTINCT primary_taxon_id) FROM observations WHERE primary_taxon_id IS NOT NULL),
    'public_projects',       (SELECT COUNT(*) FROM projects WHERE visibility = 'public'),
    'as_of',                 now()
  )
$$;
REVOKE ALL ON FUNCTION public.admin_platform_metrics() FROM public;
GRANT EXECUTE ON FUNCTION public.admin_platform_metrics() TO service_role;

-- ════════════════════════════════════════════════════════════════════════
-- PR16 — Hot-path indexes for admin entity browsers (Identifications,
-- Notifications, Media, Follows, Watchlists, Projects). Each backs a
-- (filter_field, created_at DESC) lookup pattern in the browser tabs.
-- All idempotent (CREATE INDEX IF NOT EXISTS) and additive only — no
-- write penalty beyond the index keys themselves.
-- ════════════════════════════════════════════════════════════════════════

-- Identifications — admin time-ordered list, validator filter, RG filter
CREATE INDEX IF NOT EXISTS idx_id_created_desc
  ON public.identifications (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_id_validator_created
  ON public.identifications (validated_by, created_at DESC)
  WHERE validated_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_id_rg_created
  ON public.identifications (is_research_grade, created_at DESC);

-- Notifications — kind-filtered admin browse (per-user is already covered)
CREATE INDEX IF NOT EXISTS idx_notifications_kind_created
  ON public.notifications (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_created_desc
  ON public.notifications (created_at DESC);

-- Media files — type-filter + active browse
CREATE INDEX IF NOT EXISTS idx_media_type_created
  ON public.media_files (media_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_active_created
  ON public.media_files (created_at DESC)
  WHERE deleted_at IS NULL;

-- Watchlists — taxon-filtered browse
CREATE INDEX IF NOT EXISTS idx_watchlists_taxon_created
  ON public.watchlists (taxon_id, created_at DESC)
  WHERE taxon_id IS NOT NULL;

-- Follows — time-ordered admin spam-audit
CREATE INDEX IF NOT EXISTS idx_follows_created_desc
  ON public.follows (created_at DESC);

-- Projects — time-ordered admin browse
CREATE INDEX IF NOT EXISTS idx_projects_created_desc
  ON public.projects (created_at DESC);

-- Observation comments — author timeline (existing comments view + future
-- author drill-downs from the user browser)
CREATE INDEX IF NOT EXISTS idx_comments_author_created
  ON public.observation_comments (author_id, created_at DESC);

-- ════════════════════════════════════════════════════════════════════════
-- PR16 — Admin SELECT policies on owner-scoped tables (notifications,
-- watchlists). These tables previously had only owner-scoped RLS; admin
-- already has equivalent service-role visibility for ops. These policies
-- expose the same audit visibility through the console using the
-- has_role() predicate that is the canonical privilege gate.
-- Privacy-neutral: admin can already read these via Supabase Studio /
-- service-role; this just plumbs them through anon/authenticated so the
-- console can render them. No write privilege is granted.
-- ════════════════════════════════════════════════════════════════════════

DROP POLICY IF EXISTS notif_admin_read ON public.notifications;
CREATE POLICY notif_admin_read ON public.notifications
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS watchlists_admin_read ON public.watchlists;
CREATE POLICY watchlists_admin_read ON public.watchlists
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- ════════════════════════════════════════════════════════════════════════
-- gc_orphan_media_log — audit log for the gc-orphan-media cron (#285)
-- ════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.gc_orphan_media_log (
  id            uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  run_at        timestamptz NOT NULL DEFAULT now(),
  prefix        text        NOT NULL,
  scanned       int         NOT NULL,
  deleted       int         NOT NULL DEFAULT 0,
  bytes_freed   bigint      NOT NULL DEFAULT 0,
  errors        int         NOT NULL DEFAULT 0,
  duration_ms   int         NOT NULL DEFAULT 0,
  notes         text
);

CREATE INDEX IF NOT EXISTS idx_gc_orphan_media_log_run_at
  ON public.gc_orphan_media_log(run_at DESC);

ALTER TABLE public.gc_orphan_media_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gc_orphan_media_log_admin_read ON public.gc_orphan_media_log;
CREATE POLICY gc_orphan_media_log_admin_read ON public.gc_orphan_media_log
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

GRANT SELECT, INSERT ON public.gc_orphan_media_log TO service_role;
-- ── merge_user_accounts RPC (#284) ──────────────────────────────────────────
-- Rewrites all FK references from discard_user to keep_user in a single
-- transaction. Called only from the user-merge admin handler.
-- SECURITY DEFINER so it can write to auth.users (soft-delete discard).

CREATE OR REPLACE FUNCTION public.merge_user_accounts(
  p_keep    uuid,
  p_discard uuid,
  p_actor   uuid,
  p_reason  text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_summary jsonb := '{}'::jsonb;
  v_count   int;
BEGIN
  IF p_keep = p_discard THEN
    RAISE EXCEPTION 'keep and discard must differ';
  END IF;

  -- Verify both users exist
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_keep) THEN
    RAISE EXCEPTION 'keep user not found: %', p_keep;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_discard) THEN
    RAISE EXCEPTION 'discard user not found: %', p_discard;
  END IF;

  -- Rewrite FK references table by table
  UPDATE public.observations    SET observer_id  = p_keep WHERE observer_id  = p_discard;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_summary := v_summary || jsonb_build_object('observations', v_count);

  UPDATE public.identifications SET validated_by = p_keep WHERE validated_by = p_discard;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_summary := v_summary || jsonb_build_object('identifications_validated', v_count);

  UPDATE public.comments        SET user_id      = p_keep WHERE user_id      = p_discard;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_summary := v_summary || jsonb_build_object('comments', v_count);

  UPDATE public.follows         SET follower_id  = p_keep WHERE follower_id  = p_discard;
  UPDATE public.follows         SET followee_id  = p_keep WHERE followee_id  = p_discard;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_summary := v_summary || jsonb_build_object('follows', v_count);

  UPDATE public.reactions       SET user_id      = p_keep WHERE user_id      = p_discard;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_summary := v_summary || jsonb_build_object('reactions', v_count);

  -- For badges: delete duplicates in the discard user first, then update
  DELETE FROM public.user_badges
  WHERE user_id = p_discard
    AND badge_key IN (SELECT badge_key FROM public.user_badges WHERE user_id = p_keep);
  UPDATE public.user_badges SET user_id = p_keep WHERE user_id = p_discard;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_summary := v_summary || jsonb_build_object('badges', v_count);

  UPDATE public.watchlist_entries SET user_id    = p_keep WHERE user_id      = p_discard;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_summary := v_summary || jsonb_build_object('watchlist', v_count);

  UPDATE public.projects        SET owner_id     = p_keep WHERE owner_id     = p_discard;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_summary := v_summary || jsonb_build_object('projects', v_count);

  -- Soft-delete the discarded account
  UPDATE public.users SET
    username     = 'deleted_merged_' || left(p_discard::text, 8),
    display_name = '[Merged account]',
    deleted_at   = now()
  WHERE id = p_discard;

  -- Audit log
  INSERT INTO public.admin_audit (actor_id, op, payload, reason)
  VALUES (p_actor, 'user.merge', jsonb_build_object(
    'keep_user_id',    p_keep,
    'discard_user_id', p_discard,
    'summary',         v_summary
  ), p_reason);

  RETURN v_summary;
END;
$$;

GRANT EXECUTE ON FUNCTION public.merge_user_accounts(uuid, uuid, uuid, text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- Migration: extend identifications.source CHECK to cover client-side
-- identifiers (BirdNET-Lite audio, EfficientNet-Lite0 images, MegaDetector
-- camera-trap, Phi-3.5-vision). Without this, the sync layer's direct
-- insert of a client identification (added 2026-05-01 to fix audio
-- observations landing as "Unknown species") fails the CHECK constraint.
--
-- 2026-12-20: + webllm_phi35_vision, onnx_gemma4_vision, speciesnet_distilled,
-- the ids those plugins actually write (src/lib/identifiers/*). Their inserts
-- failed this CHECK and sync.ts only logged a warning. Widened HERE, in
-- place: a narrower re-ADD earlier in a replay would fail once such rows
-- exist. Keep in step with the upsert_primary_identification() mirror list
-- and src/lib/confidence-ceiling.ts (identification-source-parity.test.ts).
-- ═══════════════════════════════════════════════════════════════════════════
ALTER TABLE public.identifications
  DROP CONSTRAINT IF EXISTS identifications_source_check;
ALTER TABLE public.identifications
  ADD CONSTRAINT identifications_source_check
  CHECK (source IN (
    -- Server-side cascade
    'plantnet','claude_haiku','claude_sonnet','onnx_offline','human',
    -- Client-side identifiers (M03 + M31)
    'birdnet_lite','onnx_efficientnet_lite0','camera_trap_megadetector','phi_vision',
    'webllm_phi35_vision','onnx_gemma4_vision','speciesnet_distilled',
    -- M32 multi-provider vision (each provider tags its result with its kind)
    'bedrock','openai','azure_openai','gemini','vertex_ai'
  ));

-- ============================================================
-- CONSERVATION STATUS COLUMNS (karma conservation bonus — #189)
-- ============================================================
-- taxa.iucn_category and taxa.nom059_status already exist in the
-- CREATE TABLE above. These idempotent ALTERs are here as a
-- documentation marker: the karma conservation bonus system
-- (src/lib/karma-conservation.ts) reads these columns to compute
-- multipliers for karma rewards. Observations of threatened species
-- earn bonus karma:
--   IUCN:    LC(1×) → NT(1.2×) → VU(1.5×) → EN(2×) → CR(3×) → EW(5×)
--   NOM-059: Pr(1.3×) → A(1.8×) → P(2.5×) → E(4×)
-- The higher of the two multipliers wins.
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS iucn_category text;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS nom059_status text;

-- ── M34: Species Explorer — taxa enhancements ──────────────────────────────
-- hero_media_id: community-voted best photo for the species
-- hero_observation_id: the observation that provides the hero photo
-- hero_updated_at: when the hero was last recomputed
-- slug: URL-safe species identifier (lower, spaces→dashes)
-- rarity_tier: 1=common, 2=uncommon, 3=rare, 4=very rare (used by daily challenge)
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS hero_media_id uuid REFERENCES public.media_files(id) ON DELETE SET NULL;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS hero_observation_id uuid REFERENCES public.observations(id) ON DELETE SET NULL;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS hero_updated_at timestamptz;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS slug text;
ALTER TABLE public.taxa ADD COLUMN IF NOT EXISTS rarity_tier int CHECK (rarity_tier BETWEEN 1 AND 4);

-- Back-fill slugs for existing taxa (idempotent)
UPDATE public.taxa
SET slug = lower(regexp_replace(scientific_name, '\s+', '-', 'g'))
WHERE slug IS NULL AND scientific_name IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS taxa_slug_idx ON public.taxa(slug)
  WHERE slug IS NOT NULL;

-- Materialized view for the taxonomy sunburst
CREATE MATERIALIZED VIEW IF NOT EXISTS public.species_taxonomy_counts AS
SELECT
  t.id                            AS taxon_id,
  t.kingdom,
  t.phylum,
  t.class,
  t."order",
  t.family,
  t.genus,
  t.scientific_name,
  t.common_name_es,
  t.common_name_en,
  t.slug,
  t.hero_media_id,
  COUNT(DISTINCT o.id)            AS observation_count,
  COUNT(DISTINCT o.observer_id)   AS observer_count
FROM public.taxa t
JOIN public.observations o ON o.primary_taxon_id = t.id
WHERE o.sync_status = 'synced'
GROUP BY
  t.id, t.kingdom, t.phylum, t.class, t."order",
  t.family, t.genus, t.scientific_name, t.common_name_es, t.common_name_en,
  t.slug, t.hero_media_id
WITH DATA;

CREATE UNIQUE INDEX IF NOT EXISTS species_taxonomy_counts_taxon_id_idx
  ON public.species_taxonomy_counts (taxon_id);

-- Allow best_shot photo reactions (community hero photo nominations).
-- Databases created before this kind existed get the wider check here.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.photo_reactions'::regclass
       AND conname = 'photo_reactions_kind_check'
       AND pg_get_constraintdef(oid) LIKE '%best_shot%'
  ) THEN
    ALTER TABLE public.photo_reactions DROP CONSTRAINT IF EXISTS photo_reactions_kind_check;
    ALTER TABLE public.photo_reactions ADD CONSTRAINT photo_reactions_kind_check
      CHECK (kind IN ('fave','helpful','best_shot'));
  END IF;
END $$;

-- ── Location update via RPC ──────────────────────────────────────────────────
-- PostgREST cannot cast jsonb → geography implicitly (requires owning both
-- types, which the DB role does not). Instead of a CAST, we expose an RPC
-- function that accepts lat/lng as floats and builds the geography internally.
-- The client calls rpc('update_observation_location', {p_obs_id, p_lat, p_lng}).
-- SECURITY DEFINER so the function runs as the function owner (bypasses RLS
-- for the geography construction only); the WHERE clause still enforces
-- observer_id = auth.uid() so users can only move their own observations.

CREATE OR REPLACE FUNCTION public.update_observation_location(
  p_obs_id uuid,
  p_lat    double precision,
  p_lng    double precision
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- RLS-equivalent guard: only the owner can move their observation.
  -- The function is SECURITY DEFINER so geography construction works,
  -- but we explicitly check auth.uid() = observer_id for safety.
  UPDATE public.observations
  SET
    location        = ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography,
    location_source = 'manual',
    updated_at      = now()
  WHERE id          = p_obs_id
    AND observer_id = (SELECT auth.uid());

  IF NOT FOUND THEN
    RAISE EXCEPTION 'rls_filtered'
      USING HINT = 'Observation not found or you are not the owner.';
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.update_observation_location(uuid, double precision, double precision)
  TO authenticated;



-- ════════════════════════════════════════════════════════════════════════
-- M-Loc-1: Places infrastructure
-- ════════════════════════════════════════════════════════════════════════
-- Adds:
--   - public.places table with GIST/GIN indexes and RLS
--   - observations.place_id FK column + index
--   - assign_observation_place trigger (BEFORE INSERT OR UPDATE OF location)
--   - H3 fallback: auto-creates a place_type='h3_cell' row when no named
--     place covers the location
-- Blocked by: none (foundational)
-- Blocks: M-Loc-2, M-Loc-3, M-Loc-4, M-Loc-5
-- ════════════════════════════════════════════════════════════════════════

-- ── places table ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.places (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  slug            text UNIQUE NOT NULL,
  name            text NOT NULL,
  name_local      text,
  place_type      text NOT NULL
                  CHECK (place_type IN ('protected_area','h3_cell','custom','community')),
  geometry        geography(Geometry,4326) NOT NULL,
  h3_cells        text[],
  h3_resolution   int,
  source          text NOT NULL
                  CHECK (source IN ('wdpa','user','auto_h3','nominatim')),
  source_id       text,
  country_code    text,
  state_province  text,
  description     text,
  created_by      uuid REFERENCES public.users(id),
  obs_count       int NOT NULL DEFAULT 0,
  species_count   int NOT NULL DEFAULT 0,
  observer_count  int NOT NULL DEFAULT 0,
  first_obs_at    timestamptz,
  last_obs_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_places_geometry  ON public.places USING GIST(geometry);
CREATE INDEX IF NOT EXISTS idx_places_h3_cells  ON public.places USING GIN(h3_cells);
CREATE INDEX IF NOT EXISTS idx_places_type      ON public.places(place_type);
CREATE INDEX IF NOT EXISTS idx_places_obs_count ON public.places(obs_count DESC);

ALTER TABLE public.places ENABLE ROW LEVEL SECURITY;

-- Everyone can read places (public catalogue)
DROP POLICY IF EXISTS places_public_read  ON public.places;
CREATE POLICY places_public_read  ON public.places FOR SELECT USING (true);

-- Only the row owner can update custom/community places
DROP POLICY IF EXISTS places_owner_update ON public.places;
CREATE POLICY places_owner_update ON public.places FOR UPDATE TO authenticated
  USING (created_by = (SELECT auth.uid()))
  WITH CHECK (created_by = (SELECT auth.uid()));

-- Authenticated users may insert custom or community places
DROP POLICY IF EXISTS places_user_insert  ON public.places;
CREATE POLICY places_user_insert  ON public.places FOR INSERT TO authenticated
  WITH CHECK (place_type IN ('custom','community') AND created_by = (SELECT auth.uid()));

-- ── observations.place_id FK ──────────────────────────────────────────────────
ALTER TABLE public.observations ADD COLUMN IF NOT EXISTS place_id uuid REFERENCES public.places(id);
CREATE INDEX IF NOT EXISTS idx_obs_place ON public.observations(place_id) WHERE place_id IS NOT NULL;

-- ── assign_observation_place trigger ─────────────────────────────────────────
-- BEFORE INSERT OR UPDATE of the position or the level, so the trigger can
-- rewrite NEW.place_id before the row lands (no extra UPDATE round-trip).
-- SECURITY DEFINER: it may create a row in places, which clients cannot
-- insert into for place_type h3_cell.
-- ─────────────────────────────────────────────────────────────────────────────
-- Public precision rules (2026-12). observations.place_id and the places
-- catalogue are public, so neither may say more than the public point:
--   - an exact-public row (level none) gets the smallest named place that
--     contains its point, else a fine grid cell;
--   - a coarsened row gets the smallest named place that covers its whole
--     public cell (public_cell), else no place: never a fine cell;
--   - a full row gets no place.
-- Fine cells are grid cells (a real H3 cell when h3-pg is installed, else
-- a 0.01° square around the rounded coordinates): their geometry never
-- centres on an observation's point. The place is recomputed whenever the
-- position or the level changes, and an automatic cell nobody points to
-- any more is deleted (prune_orphan_auto_places), so a place does not
-- outlive an obscuring change.

-- The cell (slug + geometry) a point falls in.
CREATE OR REPLACE FUNCTION public.auto_place_cell(p_location geography, OUT slug text, OUT geom geography)
LANGUAGE plpgsql STABLE
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_lat  double precision := ST_Y(p_location::geometry);
  v_lng  double precision := ST_X(p_location::geometry);
  v_rlat numeric := round(v_lat::numeric, 2);
  v_rlng numeric := round(v_lng::numeric, 2);
  v_cell text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'h3') THEN
    BEGIN
      EXECUTE 'SELECT h3_lat_lng_to_cell(ST_SetSRID(ST_MakePoint($1, $2), 4326)::point, 7)::text' INTO v_cell USING v_lng, v_lat;
      EXECUTE 'SELECT h3_cell_to_boundary_geography($1::h3index)' INTO geom USING v_cell;
      slug := 'h3_' || v_cell;
      RETURN;
    EXCEPTION WHEN OTHERS THEN
      v_cell := NULL; geom := NULL;  -- signature differs: use the grid below
    END;
  END IF;
  slug := replace(replace(
            'h3_' || replace(to_char(v_rlat, 'FM999990.00'), '.', 'p')
            || '_' || replace(to_char(v_rlng, 'FM999990.00'), '.', 'p'),
            'h3_-', 'h3_m'), '_-', '_m');
  geom := ST_MakeEnvelope((v_rlng - 0.005)::float8, (v_rlat - 0.005)::float8,
                          (v_rlng + 0.005)::float8, (v_rlat + 0.005)::float8, 4326)::geography;
END;
$$;

-- The geometry an existing automatic cell should have, from its slug
-- (NULL when the slug cannot be read). Used to regenerate old cells.
CREATE OR REPLACE FUNCTION public.auto_place_geom_from_slug(p_slug text)
RETURNS geography
LANGUAGE plpgsql STABLE
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  m text[] := regexp_match(p_slug, '^h3_(m?)([0-9]+)p([0-9]{2})_(m?)([0-9]+)p([0-9]{2})$');
  v_lat numeric;
  v_lng numeric;
  v_geom geography;
BEGIN
  IF m IS NOT NULL THEN
    v_lat := ((m[2] || '.' || m[3])::numeric) * CASE WHEN m[1] = 'm' THEN -1 ELSE 1 END;
    v_lng := ((m[5] || '.' || m[6])::numeric) * CASE WHEN m[4] = 'm' THEN -1 ELSE 1 END;
    RETURN ST_MakeEnvelope((v_lng - 0.005)::float8, (v_lat - 0.005)::float8,
                           (v_lng + 0.005)::float8, (v_lat + 0.005)::float8, 4326)::geography;
  END IF;
  IF p_slug ~ '^h3_[0-9a-f]{15}$' AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'h3') THEN
    BEGIN
      EXECUTE 'SELECT h3_cell_to_boundary_geography($1::h3index)' INTO v_geom USING substr(p_slug, 4);
      RETURN v_geom;
    EXCEPTION WHEN OTHERS THEN
      RETURN NULL;
    END;
  END IF;
  RETURN NULL;
END;
$$;

-- The place an observation at this level belongs to (creating its fine
-- cell when needed), or NULL.
CREATE OR REPLACE FUNCTION public.observation_place_for(p_location geography, p_level text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_cell     geography := public.public_cell(coalesce(p_level, 'none'), p_location);
  v_place_id uuid;
  c          record;
  i          int;
BEGIN
  IF v_cell IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT id INTO v_place_id
    FROM public.places
   WHERE place_type <> 'h3_cell'
     AND ST_Covers(geometry::geometry, v_cell::geometry)
   ORDER BY ST_Area(geometry::geometry) ASC
   LIMIT 1;
  IF v_place_id IS NOT NULL OR coalesce(p_level, 'none') <> 'none' THEN
    RETURN v_place_id;
  END IF;

  SELECT * INTO c FROM public.auto_place_cell(p_location);
  -- A reused cell is locked (KEY SHARE) so a concurrent prune cannot delete
  -- it under this row; if a prune deleted it first, insert it again.
  FOR i IN 1..3 LOOP
    INSERT INTO public.places (slug, name, place_type, geometry, source, country_code)
    VALUES (c.slug, 'Zona H3 ' || c.slug, 'h3_cell', c.geom, 'auto_h3', NULL)
    ON CONFLICT (slug) DO NOTHING
    RETURNING id INTO v_place_id;
    EXIT WHEN v_place_id IS NOT NULL;
    SELECT id INTO v_place_id FROM public.places WHERE slug = c.slug FOR KEY SHARE;
    EXIT WHEN v_place_id IS NOT NULL;
  END LOOP;
  RETURN v_place_id;
END;
$$;

-- Automatic cells that no observation points to any more (or only the
-- given one did) are deleted.
CREATE OR REPLACE FUNCTION public.prune_orphan_auto_places(p_place_id uuid DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_n integer := 0;
  r   record;
BEGIN
  FOR r IN SELECT pl.id FROM public.places pl
            WHERE pl.source = 'auto_h3'
              AND (p_place_id IS NULL OR pl.id = p_place_id)
              AND NOT EXISTS (SELECT 1 FROM public.observations o WHERE o.place_id = pl.id) LOOP
    -- A cell another transaction has just linked (and locked) is in use:
    -- the foreign key says so, and the cell stays.
    BEGIN
      DELETE FROM public.places WHERE id = r.id;
      v_n := v_n + 1;
    EXCEPTION WHEN foreign_key_violation THEN
      NULL;
    END;
  END LOOP;
  RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION public.assign_observation_place()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.location IS NOT DISTINCT FROM OLD.location
     AND NEW.obscure_level IS NOT DISTINCT FROM OLD.obscure_level THEN
    RETURN NEW;
  END IF;
  IF NEW.location IS NULL AND TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;
  -- The INSERT pass of an upsert (sync re-sends every row) runs on the
  -- proposed row, with the default level and no taxon. When the row
  -- exists, the conflict turns it into an UPDATE, whose pass places it at
  -- its real level: create nothing here.
  IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM public.observations o WHERE o.id = NEW.id) THEN
    RETURN NEW;
  END IF;
  NEW.place_id := public.observation_place_for(NEW.location, NEW.obscure_level);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS assign_observation_place_trigger ON public.observations;
CREATE TRIGGER assign_observation_place_trigger
  BEFORE INSERT OR UPDATE OF location, obscure_level, obscure_level_requested, primary_taxon_id
  ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.assign_observation_place();

-- After a change of place (or a delete), the cell the row left is deleted
-- if nothing else points to it.
CREATE OR REPLACE FUNCTION public.observation_place_left()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.place_id IS NOT NULL THEN
      PERFORM public.prune_orphan_auto_places(OLD.place_id);
    END IF;
  ELSIF OLD.place_id IS NOT NULL AND OLD.place_id IS DISTINCT FROM NEW.place_id THEN
    PERFORM public.prune_orphan_auto_places(OLD.place_id);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS observation_place_left_trigger ON public.observations;
CREATE TRIGGER observation_place_left_trigger
  AFTER UPDATE OF place_id, location, obscure_level, obscure_level_requested, primary_taxon_id OR DELETE
  ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.observation_place_left();

-- ── M-Loc-3: Place detail RPCs ────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.place_top_species(
  p_place_id uuid,
  p_limit    int DEFAULT 20
)
RETURNS TABLE (
  taxon_id       uuid,
  scientific_name text,
  common_name_es  text,
  slug            text,
  obs_count       bigint
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT t.id, t.scientific_name, t.common_name_es, t.slug, COUNT(*) AS obs_count
  FROM public.observations o
  JOIN public.taxa t ON t.id = o.primary_taxon_id
  -- Public rows only. place_id is already assigned at public precision
  -- (observation_place_for), so every row linked here is public at the
  -- place's size.
  WHERE o.place_id = p_place_id AND o.sync_status = 'synced'
    AND NOT o.hidden AND o.obscure_level <> 'full'
  GROUP BY t.id, t.scientific_name, t.common_name_es, t.slug
  ORDER BY obs_count DESC
  LIMIT p_limit;
$$;

CREATE OR REPLACE FUNCTION public.place_top_observers(
  p_place_id uuid,
  p_limit    int DEFAULT 10
)
RETURNS TABLE (
  user_id      uuid,
  display_name text,
  avatar_url   text,
  obs_count    bigint
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  -- The name only where the caller may see it; the username otherwise.
  SELECT u.id, COALESCE(public.member_name(u.id), u.username), u.avatar_url, COUNT(*) AS obs_count
  FROM public.observations o
  JOIN public.users u ON u.id = o.observer_id
  -- Public rows only. place_id is already assigned at public precision
  -- (observation_place_for), so every row linked here is public at the
  -- place's size.
  WHERE o.place_id = p_place_id AND o.sync_status = 'synced'
    AND NOT o.hidden AND o.obscure_level <> 'full'
  GROUP BY u.id, u.username, u.avatar_url
  ORDER BY obs_count DESC
  LIMIT p_limit;
$$;

CREATE OR REPLACE FUNCTION public.place_geojson_by_slug(p_slug text)
RETURNS json
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT row_to_json(t) FROM (
    SELECT
      id, slug, name, name_local, place_type, source,
      country_code, state_province, description,
      obs_count, species_count, observer_count,
      first_obs_at, last_obs_at,
      ST_AsGeoJSON(geometry)::json AS geometry_geojson,
      ST_AsGeoJSON(ST_Centroid(geometry::geometry))::json AS centroid_geojson
    FROM public.places
    WHERE slug = p_slug
    LIMIT 1
  ) t;
$$;

GRANT EXECUTE ON FUNCTION public.place_top_species(uuid, int) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION public.place_top_observers(uuid, int) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION public.place_geojson_by_slug(text) TO authenticated, anon;

-- ── places_map_geojson RPC ─────────────────────────────────────────────────────
-- Returns a GeoJSON FeatureCollection of all places with obs_count > 0.
-- Used by the "Show areas" toggle on the explore map.
CREATE OR REPLACE FUNCTION public.places_map_geojson(p_limit int DEFAULT 200)
RETURNS json LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT json_build_object(
    'type', 'FeatureCollection',
    'features', COALESCE(json_agg(f.feature), '[]'::json)
  )
  FROM (
    SELECT json_build_object(
      'type',       'Feature',
      'geometry',   ST_AsGeoJSON(geometry)::json,
      'properties', json_build_object(
        'id',            id,
        'slug',          slug,
        'name',          name,
        'place_type',    place_type,
        'obs_count',     obs_count,
        'species_count', species_count
      )
    ) AS feature
    FROM public.places
    WHERE obs_count > 0
    ORDER BY obs_count DESC
    LIMIT p_limit
  ) f;
$$;

GRANT EXECUTE ON FUNCTION public.places_map_geojson(int) TO authenticated, anon;

-- ── M-Loc-4/5: places_near RPC ────────────────────────────────────────────────
-- Returns places sorted by distance from a given lat/lng point.
-- Used by the "Near me" button on the places index page.

CREATE OR REPLACE FUNCTION public.places_near(
  p_lat    double precision,
  p_lng    double precision,
  p_limit  int DEFAULT 20,
  p_offset int DEFAULT 0
)
RETURNS TABLE (
  id           uuid,
  slug         text,
  name         text,
  place_type   text,
  obs_count    int,
  species_count int,
  distance_m   double precision
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT
    id, slug, name, place_type, obs_count, species_count,
    ST_Distance(
      geometry,
      ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography
    ) AS distance_m
  FROM public.places
  WHERE obs_count > 0
  ORDER BY distance_m ASC
  LIMIT p_limit OFFSET p_offset;
$$;

GRANT EXECUTE ON FUNCTION public.places_near(double precision, double precision, int, int)
  TO authenticated, anon;

-- ── M34 Phase 1: Species profile page RPCs ──────────────────────────────────

-- get_species_stats: aggregated stats for a single taxon
CREATE OR REPLACE FUNCTION public.get_species_stats(p_taxon_id uuid)
RETURNS json LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT json_build_object(
    'obs_count', COUNT(DISTINCT o.id),
    'observer_count', COUNT(DISTINCT o.observer_id),
    'last_observed_at', MAX(o.observed_at),
    'consensus_pct', ROUND(
      100.0 * COUNT(DISTINCT o.id) FILTER (
        WHERE EXISTS (
          SELECT 1 FROM identifications i
          WHERE i.observation_id = o.id AND i.is_primary AND i.scientific_name = t.scientific_name
        )
      ) / NULLIF(COUNT(DISTINCT o.id), 0), 1
    ),
    'state_counts', (
      SELECT json_agg(json_build_object('state', state_province, 'count', n))
      FROM (
        SELECT state_province, COUNT(*) as n
        FROM observations
        WHERE primary_taxon_id = p_taxon_id AND sync_status = 'synced' AND state_province IS NOT NULL
        GROUP BY state_province ORDER BY n DESC LIMIT 5
      ) s
    )
  )
  FROM observations o
  JOIN taxa t ON t.id = p_taxon_id
  WHERE o.primary_taxon_id = p_taxon_id AND o.sync_status = 'synced';
$$;

-- recompute_species_hero: pick the best photo for a taxon (most best_shot reactions, then newest)
CREATE OR REPLACE FUNCTION public.recompute_species_hero(p_taxon_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_media_id uuid;
  v_obs_id uuid;
BEGIN
  SELECT mf.id, o.id INTO v_media_id, v_obs_id
  FROM media_files mf
  JOIN observations o ON o.id = mf.observation_id
  LEFT JOIN photo_reactions r ON r.media_file_id = mf.id AND r.kind = 'best_shot'
  WHERE o.primary_taxon_id = p_taxon_id
    AND o.sync_status = 'synced'
    AND mf.deleted_at IS NULL
    AND mf.media_type = 'photo'
  GROUP BY mf.id, o.id
  ORDER BY COUNT(r.id) DESC, o.observed_at DESC
  LIMIT 1;
  UPDATE taxa SET hero_media_id = v_media_id, hero_observation_id = v_obs_id, hero_updated_at = now()
  WHERE id = p_taxon_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.recompute_species_hero(uuid) TO authenticated;
-- ═══════════════════════════════════════════════════════════════════════════
-- Pool analytics: top taxa + daily usage (#226)
-- ═══════════════════════════════════════════════════════════════════════════

-- Top taxa identified via a specific pool (last 30 days)
-- NOTE: pool_consumption tracks daily call counts per user but does not
-- link to specific observations. Until ai_usage gains a pool_id +
-- observation_id column, this function returns an empty set. The
-- PoolDashboardView handles this gracefully with a "coming soon" message.
CREATE OR REPLACE FUNCTION public.pool_top_taxa(p_pool_id uuid)
RETURNS TABLE(scientific_name text, call_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT NULL::text, NULL::bigint WHERE false;
$$;

GRANT EXECUTE ON FUNCTION public.pool_top_taxa(uuid) TO authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- Wire dead karma reasons: observation_synced + first_in_rastrum.
-- ═══════════════════════════════════════════════════════════════════════════

-- The award names its observation, so deleting the observation can take
-- it back (observations_take_back_karma below).
CREATE OR REPLACE FUNCTION public.award_observation_synced_karma()
RETURNS trigger AS $$
BEGIN
  INSERT INTO public.karma_events (user_id, observation_id, delta, reason)
  VALUES (NEW.observer_id, NEW.id, 1, 'observation_synced');
  UPDATE public.users
     SET karma_total = karma_total + 1, karma_updated_at = now()
   WHERE id = NEW.observer_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp;

DROP TRIGGER IF EXISTS award_observation_synced_karma_trigger ON public.observations;
CREATE TRIGGER award_observation_synced_karma_trigger
  AFTER INSERT ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.award_observation_synced_karma();

-- Deleting an observation takes back the karma it earned its observer:
-- the observation_synced and first_in_rastrum events that name it. One
-- observation_deleted event records the reversal. BEFORE DELETE because
-- karma_events.observation_id is ON DELETE SET NULL. Votes other users cast
-- on it keep their karma (the observer never votes on their own
-- observation: prevent_self_validation). Older observation_synced events carry no
-- observation_id and cannot be matched, so they stay. When the observer's
-- account itself is being deleted, there is nothing to adjust.
CREATE OR REPLACE FUNCTION public.observations_take_back_karma()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_earned numeric;
BEGIN
  SELECT coalesce(sum(delta), 0) INTO v_earned
    FROM public.karma_events
   WHERE observation_id = OLD.id
     AND user_id = OLD.observer_id
     AND reason IN ('observation_synced', 'first_in_rastrum');
  -- A reversed first_in_rastrum no longer holds the taxon: the next
  -- research-grade observation of it may earn the bonus.
  UPDATE public.karma_events
     SET taxon_id = NULL
   WHERE observation_id = OLD.id
     AND user_id = OLD.observer_id
     AND reason = 'first_in_rastrum';
  IF v_earned <> 0 AND EXISTS (SELECT 1 FROM public.users WHERE id = OLD.observer_id) THEN
    INSERT INTO public.karma_events (user_id, delta, reason)
    VALUES (OLD.observer_id, -v_earned, 'observation_deleted');
    UPDATE public.users
       SET karma_total = karma_total - v_earned, karma_updated_at = now()
     WHERE id = OLD.observer_id;
  END IF;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS observations_take_back_karma ON public.observations;
CREATE TRIGGER observations_take_back_karma
  BEFORE DELETE ON public.observations
  FOR EACH ROW
  EXECUTE FUNCTION public.observations_take_back_karma();

CREATE OR REPLACE FUNCTION public.recompute_consensus(p_observation_id uuid)
RETURNS void AS $$
DECLARE
  winning_taxon  uuid;
  winning_score  numeric;
  validator_count integer;
  prev_research_grade boolean;
  was_promoted   boolean := false;
  v_voter        record;
  v_winner_rank  integer;
  v_voter_rank   integer;
  v_obs_path     uuid[];
  v_outcome      text;
  v_observer_id  uuid;
  v_other_rg_exists boolean;
  v_already_awarded boolean;
  v_promoted_rows   integer := 0;
BEGIN
  WITH weighted AS (
    SELECT i.taxon_id,
           SUM(
             CASE
               -- Verified expertise anywhere in the taxon's lineage (self ||
               -- ancestors). Auto-accrued (unverified) scores still accumulate
               -- in user_expertise but do not weigh 3x. Joined rather than
               -- `= ANY (SELECT array…)`, which compares uuid with uuid[].
               WHEN EXISTS (
                 SELECT 1 FROM public.user_expertise ue
                 JOIN public.taxa t ON t.id = i.taxon_id
                 WHERE ue.user_id = i.validated_by
                   AND ue.verified_at IS NOT NULL
                   AND ue.taxon_id = ANY(array_prepend(t.id, t.ancestor_path))
               )
               THEN 3.0
               ELSE 1.0
             END
           ) AS score,
           count(DISTINCT i.validated_by) AS validators
    FROM   public.identifications i
    WHERE  i.observation_id = p_observation_id
      AND  i.taxon_id IS NOT NULL
      AND  i.validated_by IS NOT NULL
    GROUP BY i.taxon_id
  )
  SELECT taxon_id, score, validators
    INTO winning_taxon, winning_score, validator_count
    FROM weighted
   ORDER BY score DESC
   LIMIT 1;

  IF winning_taxon IS NULL THEN RETURN; END IF;

  IF (
    SELECT count(*) FROM (
      SELECT i.taxon_id,
             SUM(CASE
                   WHEN EXISTS (
                     SELECT 1 FROM public.user_expertise ue
                     JOIN public.taxa t ON t.id = i.taxon_id
                     WHERE ue.user_id = i.validated_by
                       AND ue.verified_at IS NOT NULL
                       AND ue.taxon_id = ANY(array_prepend(t.id, t.ancestor_path))
                   )
                   THEN 3.0
                   ELSE 1.0
                 END) AS s
      FROM public.identifications i
      WHERE i.observation_id = p_observation_id
        AND i.taxon_id IS NOT NULL
        AND i.validated_by IS NOT NULL
      GROUP BY i.taxon_id
    ) sub
    WHERE sub.s = winning_score
  ) > 1 THEN
    RETURN;
  END IF;

  -- Serialize concurrent recomputes of one observation, so two calls cannot
  -- both read "not yet research grade" and both pay the voters.
  PERFORM 1 FROM public.identifications
   WHERE observation_id = p_observation_id AND is_primary
     FOR UPDATE;

  SELECT COALESCE(bool_or(is_research_grade), false)
    INTO prev_research_grade
    FROM public.identifications
   WHERE observation_id = p_observation_id AND is_primary;

  IF winning_score >= 2.0 AND validator_count >= 2 THEN
    UPDATE public.identifications
       SET is_research_grade = true
     WHERE observation_id = p_observation_id
       AND taxon_id = winning_taxon
       AND is_primary;
    -- Promoted only if a primary row actually took the flag: when the
    -- community winner differs from the primary taxon nothing changes, and
    -- karma must not be paid again on every call.
    GET DIAGNOSTICS v_promoted_rows = ROW_COUNT;
    was_promoted := v_promoted_rows > 0 AND NOT prev_research_grade;
  END IF;

  IF NOT was_promoted THEN RETURN; END IF;

  SELECT array_prepend(t.id, t.ancestor_path)
    INTO v_obs_path
    FROM public.taxa t
   WHERE t.id = winning_taxon;

  SELECT MIN(array_position(v_obs_path, ue.taxon_id))
    INTO v_winner_rank
    FROM public.identifications i
    JOIN public.user_expertise ue ON ue.user_id = i.validated_by
   WHERE i.observation_id = p_observation_id
     AND i.taxon_id = winning_taxon
     AND ue.taxon_id = ANY(v_obs_path);

  FOR v_voter IN
    SELECT DISTINCT i.validated_by AS user_id, i.taxon_id, i.confidence
    FROM   public.identifications i
    WHERE  i.observation_id = p_observation_id
      AND  i.validated_by IS NOT NULL
  LOOP
    IF v_voter.taxon_id = winning_taxon THEN
      v_outcome := 'win';
    ELSE
      SELECT MIN(array_position(v_obs_path, ue.taxon_id))
        INTO v_voter_rank
        FROM public.user_expertise ue
       WHERE ue.user_id = v_voter.user_id
         AND ue.taxon_id = ANY(v_obs_path);

      IF v_winner_rank IS NOT NULL
         AND (v_voter_rank IS NULL OR v_winner_rank < v_voter_rank) THEN
        v_outcome := 'loss';
      ELSE
        CONTINUE;
      END IF;
    END IF;

    PERFORM public.award_karma(
      v_voter.user_id,
      p_observation_id,
      winning_taxon,
      v_outcome,
      COALESCE(v_voter.confidence, 0.7)
    );
  END LOOP;

  SELECT observer_id INTO v_observer_id
    FROM public.observations
   WHERE id = p_observation_id;

  IF v_observer_id IS NULL THEN RETURN; END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.identifications i
   WHERE i.taxon_id = winning_taxon
     AND i.is_research_grade = true
     AND i.observation_id <> p_observation_id
  ) INTO v_other_rg_exists;

  IF v_other_rg_exists THEN RETURN; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.karma_events
    WHERE reason = 'first_in_rastrum'
      AND taxon_id = winning_taxon
  ) INTO v_already_awarded;

  IF v_already_awarded THEN RETURN; END IF;

  INSERT INTO public.karma_events
    (user_id, observation_id, taxon_id, delta, reason)
  VALUES
    (v_observer_id, p_observation_id, winning_taxon, 10, 'first_in_rastrum');

  UPDATE public.users
     SET karma_total      = karma_total + 10,
         karma_updated_at = now()
   WHERE id = v_observer_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION public.recompute_consensus(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.recompute_consensus(uuid) TO authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- Research grade needs established validators
-- ═══════════════════════════════════════════════════════════════════════════
-- recompute_consensus (unchanged) promotes a primary identification when at
-- least two validators agree with it. Anyone signed in may suggest an ID, so
-- two accounts made minutes ago could promote any observation. The bar
-- below adds a condition at the moment of promotion: at least
-- min_validators of the agreeing validators must have an account at least
-- min_account_age old, or hold the expert, moderator or admin role.
--
-- When the bar is not met the trigger skips the row (RETURN NULL), so the
-- UPDATE inside recompute_consensus touches nothing, its row count is 0 and
-- it neither promotes nor pays karma. The promotion happens later, by the
-- same recompute_consensus, when either
--   * another validator agrees: SuggestIdModal calls recompute_consensus
--     after every suggestion; or
--   * an agreeing validator's account comes of age: the daily
--     'research-grade-recheck-daily' job (cron-schedules.sql) runs
--     recheck_pending_research_grade(), which re-runs recompute_consensus
--     for every primary that is not research grade and now has enough
--     agreeing validators past the bar.
-- Rows already research grade are left alone.

-- The one place to tune the bar.
CREATE OR REPLACE FUNCTION public.research_grade_validator_bar()
RETURNS TABLE (min_validators integer, min_account_age interval)
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT 2, interval '7 days';
$$;

CREATE OR REPLACE FUNCTION public.research_grade_validator_bar_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_min_validators integer;
  v_min_age        interval;
  v_qualified      integer;
BEGIN
  IF NOT coalesce(NEW.is_research_grade, false)
     OR coalesce(OLD.is_research_grade, false) THEN
    RETURN NEW;
  END IF;

  SELECT b.min_validators, b.min_account_age
    INTO v_min_validators, v_min_age
    FROM public.research_grade_validator_bar() b;

  SELECT count(DISTINCT i.validated_by) INTO v_qualified
    FROM public.identifications i
    JOIN public.users u ON u.id = i.validated_by
   WHERE i.observation_id = NEW.observation_id
     AND i.taxon_id = NEW.taxon_id
     AND i.validated_by IS NOT NULL
     AND (u.created_at <= now() - v_min_age
          OR public.has_role(u.id, 'expert')
          OR public.has_role(u.id, 'moderator')
          OR public.has_role(u.id, 'admin'));

  IF v_qualified < v_min_validators THEN
    -- Keep the flag. If nothing else changes (recompute_consensus sets only
    -- this column), skip the row so the caller sees no promotion and pays
    -- nothing; any other change in the same UPDATE still goes through.
    NEW.is_research_grade := OLD.is_research_grade;
    IF NEW IS NOT DISTINCT FROM OLD THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Named to fire after identifications_validation_guard, so a client that
-- tries to set research grade is refused rather than silently skipped.
DROP TRIGGER IF EXISTS identifications_validation_rg_bar ON public.identifications;
CREATE TRIGGER identifications_validation_rg_bar
  BEFORE UPDATE OF is_research_grade ON public.identifications
  FOR EACH ROW
  EXECUTE FUNCTION public.research_grade_validator_bar_guard();

-- Daily catch-up for promotions the bar held back. Cron-only: EXECUTE is
-- revoked from clients in the remediation block at the end of the file,
-- after the blanket grant.
CREATE OR REPLACE FUNCTION public.recheck_pending_research_grade()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_min_validators integer;
  v_min_age        interval;
  v_obs            uuid;
  v_n              integer := 0;
BEGIN
  SELECT b.min_validators, b.min_account_age
    INTO v_min_validators, v_min_age
    FROM public.research_grade_validator_bar() b;
  -- Exactly the primaries that would pass the bar today: no time window, so
  -- a missed run only delays a promotion.
  FOR v_obs IN
    SELECT p.observation_id
      FROM public.identifications p
      JOIN public.identifications v
        ON v.observation_id = p.observation_id
       AND v.taxon_id = p.taxon_id
       AND v.validated_by IS NOT NULL
      JOIN public.users u ON u.id = v.validated_by
     WHERE p.is_primary
       AND NOT coalesce(p.is_research_grade, false)
       AND coalesce(p.confidence, 0) >= 0.4
       AND (u.created_at <= now() - v_min_age
            OR public.has_role(u.id, 'expert')
            OR public.has_role(u.id, 'moderator')
            OR public.has_role(u.id, 'admin'))
     GROUP BY p.observation_id
    HAVING count(DISTINCT v.validated_by) >= v_min_validators
  LOOP
    -- One observation that cannot be promoted (a tie, another winner) must
    -- not undo the others.
    BEGIN
      PERFORM public.recompute_consensus(v_obs);
      v_n := v_n + 1;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END LOOP;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION public.recheck_pending_research_grade() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recheck_pending_research_grade() TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- karma_leaderboard_30d — 30-day rolling karma leaderboard
-- ═══════════════════════════════════════════════════════════════════════════
-- Materialized view that aggregates positive karma deltas over the last 30
-- days per user. The eligibility predicate mirrors community_observers
-- (`hide_from_leaderboards = false`); MVs don't have RLS, so the privacy
-- gate is baked into the WHERE clause.
--
-- Refreshed every 6h via pg_cron (see cron-schedules.sql). Initial refresh
-- (non-concurrent, fine on an empty MV) runs at apply time so the view is
-- queryable immediately. Subsequent refreshes use CONCURRENTLY thanks to
-- the unique index on user_id.
CREATE MATERIALIZED VIEW IF NOT EXISTS public.karma_leaderboard_30d AS
SELECT
  u.id                                                                AS user_id,
  u.username,
  u.display_name,
  u.avatar_url,
  u.country_code,
  u.species_count,
  COALESCE(SUM(ke.delta) FILTER (WHERE ke.delta > 0), 0)::numeric     AS karma_30d,
  COUNT(*) FILTER (WHERE ke.reason = 'consensus_win' AND ke.delta > 0)::int AS wins_30d,
  COUNT(ke.id)::int                                                   AS events_30d
FROM public.users u
LEFT JOIN public.karma_events ke
  ON ke.user_id = u.id
 AND ke.created_at >= now() - interval '30 days'
WHERE u.hide_from_leaderboards = false
GROUP BY u.id;

CREATE UNIQUE INDEX IF NOT EXISTS karma_leaderboard_30d_user_id_uidx
  ON public.karma_leaderboard_30d (user_id);

CREATE INDEX IF NOT EXISTS karma_leaderboard_30d_karma_idx
  ON public.karma_leaderboard_30d (karma_30d DESC NULLS LAST);

GRANT SELECT ON public.karma_leaderboard_30d TO anon, authenticated;

-- Initial population. Safe to run on each apply: REFRESH on an MV that's
-- already been refreshed is just a no-op write. Non-concurrent so it works
-- on the very first apply when the MV is empty (CONCURRENTLY requires
-- the MV to be populated at least once).
DO $$ BEGIN
  REFRESH MATERIALIZED VIEW public.karma_leaderboard_30d;
EXCEPTION WHEN OTHERS THEN
  -- A pre-existing concurrent refresh from cron may collide; ignore.
  NULL;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- #703 — karma_leaderboard_window: server-side aggregation for today/week.
--
-- The 30-day leaderboard uses the materialized view above; shorter windows
-- (today / week) need an exact, on-demand aggregation. Doing the GROUP BY
-- client-side after pulling raw karma_events rows breaks correctness once
-- a power user accrues more rows than the LIMIT cap (the prior 5000-row
-- pull aggregated client-side could mis-rank the top 20). This RPC pushes
-- the aggregation, ORDER BY, and LIMIT down to Postgres.
--
-- SECURITY DEFINER is required so the function bypasses karma_events_self_read
-- RLS for the aggregation. The privacy gate is the JOIN against
-- community_observers, which already enforces hide_from_leaderboards = false.
-- LANGUAGE sql binds search_path at definition time, so no SET search_path
-- is needed (per CLAUDE.md schema invariant 3).
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.karma_leaderboard_window(
  p_since        timestamptz,
  p_limit        integer    DEFAULT 20,
  p_restrict_ids uuid[]     DEFAULT NULL,
  p_country_code text       DEFAULT NULL
)
RETURNS TABLE (user_id uuid, total numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT ke.user_id, SUM(ke.delta)::numeric AS total
    FROM public.karma_events ke
    JOIN public.community_observers co ON co.id = ke.user_id
   WHERE ke.delta > 0
     AND ke.created_at >= p_since
     AND (p_restrict_ids IS NULL OR ke.user_id = ANY(p_restrict_ids))
     AND (p_country_code IS NULL OR co.country_code = p_country_code)
   GROUP BY ke.user_id
   ORDER BY total DESC
   LIMIT GREATEST(p_limit, 1);
$$;

REVOKE EXECUTE ON FUNCTION public.karma_leaderboard_window(timestamptz, integer, uuid[], text) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.karma_leaderboard_window(timestamptz, integer, uuid[], text) TO anon, authenticated;

-- ─────────────────────────────────────────────────────────────────────────────
-- #589 — UNIQUE primary identification per observation + upsert RPC.
--
-- Multiple code paths (sync.ts step 4.5, triggerIdentify, identify EF,
-- retry-unidentified, MCP observe_create) each independently insert
-- is_primary=true rows. Under transient errors (4.5 returns clientIdErr but
-- the row was actually written), two primary rows can land for the same
-- observation. There was no SQL guard.
--
-- Cleanup must precede the index creation; otherwise db-apply fails on
-- existing duplicates.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$ BEGIN
  WITH ranked AS (
    SELECT id, observation_id,
           ROW_NUMBER() OVER (PARTITION BY observation_id
                              ORDER BY created_at DESC, id DESC) AS rn
    FROM public.identifications
    WHERE is_primary IS TRUE
  )
  UPDATE public.identifications i
  SET is_primary = false
  FROM ranked r
  WHERE i.id = r.id AND r.rn > 1;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS identifications_one_primary_per_obs
  ON public.identifications (observation_id)
  WHERE is_primary IS TRUE;

-- upsert_primary_identification: SECURITY DEFINER RPC that demotes any
-- lower-confidence existing primary, or inserts as non-primary if a
-- higher-confidence primary already exists. Callers stop fighting the
-- UNIQUE constraint by routing every primary write through here.
CREATE OR REPLACE FUNCTION public.upsert_primary_identification(
  p_observation_id uuid,
  p_scientific_name text,
  p_taxon_id uuid,
  p_confidence numeric,
  p_source text,
  p_raw_response jsonb
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_uid uuid := auth.uid();
  v_confidence numeric := LEAST(GREATEST(p_confidence, 0), 1);
BEGIN
  -- 2026-06 audit F2: this function is SECURITY DEFINER and granted to
  -- `authenticated`, so without an internal ownership check any logged-in
  -- user could hijack the primary ID on anyone's observation. A NULL
  -- auth.uid() means the caller is NOT an end-user JWT — only
  -- `service_role` (the identify Edge Function) can reach that state,
  -- because EXECUTE is revoked from PUBLIC/anon. Service context is
  -- trusted; every end-user must own the observation.
  IF v_uid IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.observations
      WHERE id = p_observation_id AND observer_id = v_uid
    ) THEN
      RAISE EXCEPTION 'not_observation_owner'
        USING ERRCODE = '42501',
              HINT = 'Only the observer can set identifications on this observation.';
    END IF;
  END IF;

  -- Mirror of the identifications_source_check CHECK constraint. Validated
  -- here too so a bad source fails loudly BEFORE the demote UPDATE runs,
  -- with a clean error instead of a constraint violation.
  IF p_source IS NULL OR p_source NOT IN (
    'plantnet','claude_haiku','claude_sonnet','onnx_offline','human',
    'birdnet_lite','onnx_efficientnet_lite0','camera_trap_megadetector','phi_vision',
    'webllm_phi35_vision','onnx_gemma4_vision','speciesnet_distilled',
    'bedrock','openai','azure_openai','gemini','vertex_ai'
  ) THEN
    RAISE EXCEPTION 'invalid_identification_source: %', coalesce(p_source, 'NULL')
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.identifications
  SET is_primary = false
  WHERE observation_id = p_observation_id
    AND is_primary IS TRUE
    AND confidence < v_confidence;

  IF EXISTS (
    SELECT 1 FROM public.identifications
    WHERE observation_id = p_observation_id AND is_primary IS TRUE
  ) THEN
    INSERT INTO public.identifications (
      observation_id, scientific_name, taxon_id,
      confidence, source, raw_response, is_primary
    )
    VALUES (
      p_observation_id, p_scientific_name, p_taxon_id,
      v_confidence, p_source, p_raw_response, false
    )
    RETURNING id INTO v_id;
  ELSE
    INSERT INTO public.identifications (
      observation_id, scientific_name, taxon_id,
      confidence, source, raw_response, is_primary
    )
    VALUES (
      p_observation_id, p_scientific_name, p_taxon_id,
      v_confidence, p_source, p_raw_response, true
    )
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION public.upsert_primary_identification(uuid, text, uuid, numeric, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.upsert_primary_identification(uuid, text, uuid, numeric, text, jsonb) TO authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- #581 — anon_rate_limit: persistent per-IP rate counter for unauthenticated
-- callers. Replaces the in-memory globalThis Map in identify EF that reset
-- on every V8 cold start. Cleanup cron lives in cron-schedules.sql.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.anon_rate_limit (
  ip        text NOT NULL,
  endpoint  text NOT NULL,
  ts        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS anon_rate_limit_lookup
  ON public.anon_rate_limit (endpoint, ip, ts DESC);

ALTER TABLE public.anon_rate_limit ENABLE ROW LEVEL SECURITY;
-- Service-role only — no anon/authenticated grants. The EF talks to this
-- table via service role; never exposed to clients.
DROP POLICY IF EXISTS anon_rate_limit_service_only ON public.anon_rate_limit;
CREATE POLICY anon_rate_limit_service_only ON public.anon_rate_limit
  FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- ─────────────────────────────────────────────────────────────────────────────
-- #590 — retry-unidentified scope refactor.
--
--   * users.last_active_at: bumped on every authenticated request (or via the
--     touch_user_activity RPC). The retry-unidentified cron skips obs whose
--     observer was active < 7 days ago — their browser will retry client-side.
--   * observations.identification_status: 'pending' (default) | 'abandoned'.
--     Cron flips to 'abandoned' after 30 days without an ID so the obs can
--     be flagged for human review in /console/identifications/.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS last_active_at timestamptz;

CREATE INDEX IF NOT EXISTS users_last_active_at_idx
  ON public.users (last_active_at DESC NULLS LAST);

ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS identification_status text
  CHECK (identification_status IN ('pending', 'abandoned'))
  DEFAULT 'pending';

-- When retry-unidentified last picked the observation. The cron takes the
-- never-tried and longest-ago rows first and leaves a row alone for a day
-- after trying it, so rows it skips (owner active, no photo) or cannot
-- identify do not fill every batch, and a failing row is not re-sent to
-- identify every run. Written by the service role only.
ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS identify_retried_at timestamptz;
CREATE INDEX IF NOT EXISTS observations_identify_retry_idx
  ON public.observations (identify_retried_at NULLS FIRST)
  WHERE primary_taxon_id IS NULL AND sync_status = 'synced';

CREATE OR REPLACE FUNCTION public.touch_user_activity()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN;
  END IF;
  -- Debounce: only update if last_active_at is older than 5 minutes.
  -- Avoids hammering the row on a chatty session.
  UPDATE public.users
     SET last_active_at = now()
   WHERE id = auth.uid()
     AND (last_active_at IS NULL OR last_active_at < now() - interval '5 minutes');
END $$;

REVOKE ALL ON FUNCTION public.touch_user_activity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.touch_user_activity() TO authenticated;

-- 2026-05-04: trigger db-apply to deploy upsert_primary_identification (#618)

-- ── 2026-05-07: Per-pool daily usage aggregate for the donor dashboard ─────
-- pool_consumption is keyed by (user_id, day) — used for daily-cap enforcement
-- and for the consumer-facing "you used N/M today" indicator. It deliberately
-- has no pool_id because consume_pool_slot can hop between pools as one fills.
--
-- Donors need the orthogonal slice: "how is my own pool being used over time?"
-- This table captures it without leaking consumer identity (no user_id).
CREATE TABLE IF NOT EXISTS public.pool_usage_daily (
  pool_id uuid    NOT NULL REFERENCES public.sponsor_pools(id) ON DELETE CASCADE,
  day     date    NOT NULL,
  count   integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (pool_id, day)
);

CREATE INDEX IF NOT EXISTS idx_pool_usage_daily_pool ON public.pool_usage_daily(pool_id, day DESC);

ALTER TABLE public.pool_usage_daily ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pool_usage_daily_owner_read ON public.pool_usage_daily;
CREATE POLICY pool_usage_daily_owner_read ON public.pool_usage_daily
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.sponsor_pools sp
       WHERE sp.id = pool_usage_daily.pool_id
         AND sp.sponsor_id = auth.uid()
    )
  );

GRANT SELECT                         ON public.pool_usage_daily TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pool_usage_daily TO service_role;

-- mv_platform_stats: 4 platform-health counters surfaced on the Especies
-- hero. Refreshed hourly via pg_cron. Single-row MV; UNIQUE index on
-- computed_at lets us REFRESH CONCURRENTLY.
CREATE MATERIALIZED VIEW IF NOT EXISTS public.mv_platform_stats AS
SELECT
  (SELECT COUNT(DISTINCT i.taxon_id)
     FROM public.identifications i
     JOIN public.observations o ON o.id = i.observation_id
    WHERE i.is_primary = true
      AND o.sync_status = 'synced')                                    AS total_species,
  (SELECT COUNT(DISTINCT o.observer_id)
     FROM public.observations o
    WHERE o.sync_status = 'synced')                                    AS total_observers,
  (SELECT COUNT(*)
     FROM public.observations o
    WHERE o.sync_status = 'synced')                                    AS total_obs,
  (SELECT COUNT(DISTINCT i.taxon_id)
     FROM public.identifications i
     JOIN public.observations o ON o.id = i.observation_id
    WHERE i.is_primary = true
      AND o.sync_status = 'synced'
      AND date_trunc('week', o.observed_at) = date_trunc('week', now())
      AND NOT EXISTS (
        SELECT 1
          FROM public.identifications i2
          JOIN public.observations o2 ON o2.id = i2.observation_id
         WHERE i2.taxon_id = i.taxon_id
           AND i2.is_primary = true
           AND o2.sync_status = 'synced'
           AND o2.observed_at < date_trunc('week', now())
      ))                                                               AS new_species_this_week,
  now()                                                                AS computed_at;

CREATE UNIQUE INDEX IF NOT EXISTS mv_platform_stats_unique
  ON public.mv_platform_stats (computed_at);

GRANT SELECT ON public.mv_platform_stats TO anon, authenticated;

-- M34 cron: refresh mv_platform_stats hourly. Idempotent — unschedule first.
SELECT cron.unschedule('refresh-platform-stats')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refresh-platform-stats');
SELECT cron.schedule('refresh-platform-stats', '0 * * * *',
  $$REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv_platform_stats$$);

-- ─────────────────────────────────────────────────────────────────────────
-- mv_taxon_obs_counts — per-species observation counts.
-- Lets /explore/species/ render the index without scanning the full
-- observations table client-side. Refreshed hourly via pg_cron.
-- Single-row-per-taxon MV; UNIQUE index on taxon_id lets us
-- REFRESH CONCURRENTLY.
-- ─────────────────────────────────────────────────────────────────────────
CREATE MATERIALIZED VIEW IF NOT EXISTS public.mv_taxon_obs_counts AS
SELECT
  o.primary_taxon_id                      AS taxon_id,
  COUNT(*)::bigint                        AS obs_count,
  MAX(o.observed_at)                      AS last_observed_at
FROM public.observations o
WHERE o.sync_status = 'synced'
  AND o.primary_taxon_id IS NOT NULL
GROUP BY o.primary_taxon_id;

CREATE UNIQUE INDEX IF NOT EXISTS mv_taxon_obs_counts_unique
  ON public.mv_taxon_obs_counts (taxon_id);

GRANT SELECT ON public.mv_taxon_obs_counts TO anon, authenticated;

-- Refresh hourly (offset 5 minutes from mv_platform_stats so the two
-- aren't competing for write locks on the same minute). Idempotent —
-- unschedule first.
SELECT cron.unschedule('refresh-taxon-obs-counts')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refresh-taxon-obs-counts');
SELECT cron.schedule('refresh-taxon-obs-counts', '5 * * * *',
  $$REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv_taxon_obs_counts$$);


-- suggest_pokedex_target(viewer_id): pick one species the viewer hasn't
-- observed yet, preferring their most-active kingdom, common rarity, with
-- at least one photo in the catalog. Stable per user per day. Used by
-- PokedexHero tile 3 ("Para cazar").
CREATE OR REPLACE FUNCTION public.suggest_pokedex_target(viewer_id uuid)
RETURNS TABLE (
  taxon_id        uuid,
  scientific_name text,
  common_name_es  text,
  common_name_en  text,
  slug            text,
  kingdom         text,
  thumbnail_url   text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  -- Resolve effective viewer: only the authenticated caller's own dex.
  -- The viewer_id parameter must match auth.uid(); otherwise return 0 rows.
  WITH effective AS (
    SELECT auth.uid() AS uid
     WHERE auth.uid() IS NOT NULL
       AND auth.uid() = viewer_id
  ),
  owned AS (
    SELECT taxon_id FROM public.profile_pokedex
     WHERE user_id = (SELECT uid FROM effective)
  ),
  user_top_kingdom AS (
    SELECT kingdom, COUNT(*) AS c
      FROM public.profile_pokedex
     WHERE user_id = (SELECT uid FROM effective) AND kingdom IS NOT NULL
     GROUP BY kingdom
     ORDER BY c DESC
     LIMIT 1
  )
  SELECT
    t.id,
    t.scientific_name,
    t.common_name_es,
    t.common_name_en,
    t.slug,
    t.kingdom,
    (SELECT tt.thumbnail_url FROM public.taxa_thumbnails tt WHERE tt.taxon_id = t.id) AS thumbnail_url
  FROM public.taxa t
  LEFT JOIN public.taxon_rarity tr ON tr.taxon_id = t.id
  WHERE EXISTS (SELECT 1 FROM effective)
    AND t.id NOT IN (SELECT taxon_id FROM owned)
    AND t.kingdom = COALESCE((SELECT kingdom FROM user_top_kingdom), 'Animalia')
    AND COALESCE(tr.bucket, 1) <= 2
    AND EXISTS (
      SELECT 1 FROM public.taxa_thumbnails tt
       WHERE tt.taxon_id = t.id AND tt.thumbnail_url IS NOT NULL
    )
  ORDER BY md5(t.id::text || (SELECT uid FROM effective)::text || to_char(now(), 'YYYY-MM-DD'))
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.suggest_pokedex_target(uuid) TO authenticated;

-- ── 2026-05-07: pool_daily_usage ─────────────────────────────────────
-- Daily calls on one pool over the last 30 days, for the pool's sponsor only.
CREATE OR REPLACE FUNCTION public.pool_daily_usage(p_pool_id uuid)
RETURNS TABLE(usage_date date, calls bigint)
LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT pud.day AS usage_date, pud.count::bigint AS calls
    FROM public.pool_usage_daily pud
    JOIN public.sponsor_pools sp ON sp.id = pud.pool_id
   WHERE pud.pool_id = p_pool_id
     AND sp.sponsor_id = auth.uid()
     AND pud.day >= (current_date - interval '30 days')::date
   ORDER BY pud.day;
$$;

REVOKE ALL ON FUNCTION public.pool_daily_usage(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pool_daily_usage(uuid) TO authenticated;

-- ============================================================
-- M32 / #468: Pool management — soft-delete + per-pool per-user usage
-- ============================================================
-- Soft-delete column on sponsor_pools. Hard-delete would orphan pool_usage_daily
-- and pool_user_usage rows (FK ON DELETE CASCADE), losing the ledger that
-- beneficiaries and donors both rely on. Soft-delete preserves history while
-- excluding the pool from `consume_pool_slot()` and donor-side reads.
ALTER TABLE public.sponsor_pools
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_sponsor_pools_not_deleted
  ON public.sponsor_pools (sponsor_id) WHERE deleted_at IS NULL;

-- Extend the existing read policy to filter soft-deleted rows.
DROP POLICY IF EXISTS sponsor_pools_owner_read ON public.sponsor_pools;
CREATE POLICY sponsor_pools_owner_read ON public.sponsor_pools
  FOR SELECT TO authenticated
  USING (sponsor_id = auth.uid() AND deleted_at IS NULL);

-- Client UPDATE (status only; see the column grant at the end of the file)
-- on the sponsor's own live pools. A soft-deleted pool cannot be touched.
DROP POLICY IF EXISTS sponsor_pools_owner_update ON public.sponsor_pools;
CREATE POLICY sponsor_pools_owner_update ON public.sponsor_pools
  FOR UPDATE TO authenticated
  USING (sponsor_id = auth.uid() AND deleted_at IS NULL)
  WITH CHECK (sponsor_id = auth.uid() AND deleted_at IS NULL);

-- New pools wait for an admin. A pool serves other users' photos and
-- coordinates to its sponsor's credential, and consume_pool_slot() picks
-- the oldest active pool first, so a client creates a pool as 'pending'
-- with the server's timestamps and usage; the admin pool.approve action
-- moves it to 'active'. Clients can name only the columns in the INSERT
-- column grant (end of file), and this trigger resets the rest for any
-- caller with a JWT. The status guard above already keeps a client from
-- moving a pool out of 'pending'.
ALTER TABLE public.sponsor_pools DROP CONSTRAINT IF EXISTS sponsor_pools_status_check;
ALTER TABLE public.sponsor_pools ADD CONSTRAINT sponsor_pools_status_check
  CHECK (status IN ('pending', 'active', 'paused', 'exhausted'));

CREATE OR REPLACE FUNCTION public.sponsor_pools_client_insert_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp AS $$
BEGIN
  IF auth.uid() IS NOT NULL OR current_user IN ('authenticated', 'anon') THEN
    NEW.status     := 'pending';
    NEW.used       := 0;
    NEW.created_at := now();
    NEW.updated_at := now();
    NEW.deleted_at := NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sponsor_pools_client_insert_guard ON public.sponsor_pools;
CREATE TRIGGER sponsor_pools_client_insert_guard
  BEFORE INSERT ON public.sponsor_pools
  FOR EACH ROW EXECUTE FUNCTION public.sponsor_pools_client_insert_guard();

-- Where a sponsor credential may send photos, per credential kind. Bedrock
-- and Vertex take a region spliced into the official hostname, so only a
-- bare region name passes; OpenAI and Azure take a full https URL on the
-- provider's own domain; the other kinds ignore the field. Mirrors
-- ENDPOINT_PATTERNS in supabase/functions/_shared/vision-provider.ts
-- (kept in step by tests/unit/vision-endpoint-allowlist.test.ts). Checked
-- by a trigger when a credential is created or its endpoint or kind
-- changes, not as a CHECK: a CHECK would also refuse revoking or testing an
-- older credential whose endpoint no longer passes. buildProvider() refuses
-- such a credential at use.
CREATE OR REPLACE FUNCTION public.ai_endpoint_allowed(p_kind text, p_endpoint text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT p_endpoint IS NULL OR p_endpoint = '' OR coalesce(CASE p_kind
    WHEN 'bedrock'        THEN p_endpoint ~ '^[a-z]{2}(-gov)?-[a-z]+-[0-9]{1,2}$'
    WHEN 'vertex_ai'      THEN p_endpoint ~ '^[a-z]+-[a-z]+[0-9]{1,2}$'
    WHEN 'openai_api_key' THEN p_endpoint ~ '^https://api\.openai\.com/v1/[A-Za-z0-9/_.-]*$'
    WHEN 'azure_openai'   THEN p_endpoint ~ '^https://[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure\.com|cognitiveservices\.azure\.com)/[A-Za-z0-9/_.~%=&?-]*$'
    ELSE false
  END, false);
$$;

ALTER TABLE public.sponsor_credentials DROP CONSTRAINT IF EXISTS sponsor_credentials_endpoint_allowed;
CREATE OR REPLACE FUNCTION public.sponsor_credentials_endpoint_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp AS $$
BEGIN
  IF NOT public.ai_endpoint_allowed(NEW.kind::text, NEW.endpoint) THEN
    RAISE EXCEPTION 'sponsor_credentials: endpoint not allowed for credential kind %', NEW.kind
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sponsor_credentials_endpoint_guard ON public.sponsor_credentials;
CREATE TRIGGER sponsor_credentials_endpoint_guard
  BEFORE INSERT OR UPDATE OF endpoint, kind ON public.sponsor_credentials
  FOR EACH ROW EXECUTE FUNCTION public.sponsor_credentials_endpoint_guard();

-- Per-pool per-user usage ledger. pool_consumption is keyed by (user_id, day)
-- and has no pool_id (the daily-cap check spans pools); pool_usage_daily is
-- keyed by (pool_id, day) and has no user_id (privacy-aggregate). Neither
-- supports the "who has consumed from THIS pool" query the donor management
-- UI needs. New table fills the gap with a 30-day rolling retention.
CREATE TABLE IF NOT EXISTS public.pool_user_usage (
  pool_id  uuid    NOT NULL REFERENCES public.sponsor_pools(id) ON DELETE CASCADE,
  user_id  uuid    NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  day      date    NOT NULL,
  count    integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (pool_id, user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_pool_user_usage_pool_day
  ON public.pool_user_usage (pool_id, day DESC);

ALTER TABLE public.pool_user_usage ENABLE ROW LEVEL SECURITY;

-- Donor (pool sponsor) reads. Service role bypasses RLS for the EF write path.
DROP POLICY IF EXISTS pool_user_usage_owner_read ON public.pool_user_usage;
CREATE POLICY pool_user_usage_owner_read ON public.pool_user_usage
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.sponsor_pools sp
       WHERE sp.id = pool_user_usage.pool_id
         AND sp.sponsor_id = auth.uid()
    )
  );

GRANT SELECT                         ON public.pool_user_usage TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pool_user_usage TO service_role;

-- Updated consume_pool_slot: also bumps pool_user_usage and ignores
-- soft-deleted pools. Same return type — no DROP needed.
CREATE OR REPLACE FUNCTION public.consume_pool_slot(p_user_id uuid)
RETURNS TABLE (pool_id uuid, credential_id uuid, preferred_model text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
-- The RETURNS TABLE column pool_id clashes with pool_usage_daily.pool_id /
-- pool_user_usage.pool_id in the ON CONFLICT targets below; without this,
-- every call that found a live pool failed with "column reference pool_id
-- is ambiguous", so no platform-pool slot was ever handed out.
#variable_conflict use_column
DECLARE
  v_today    date := current_date;
  v_used_today integer;
  v_pool_id  uuid;
  v_cred_id  uuid;
  v_model    text;
  v_cap      integer;
BEGIN
  SELECT sp.id, sp.credential_id, sp.preferred_model, sp.daily_user_cap
    INTO v_pool_id, v_cred_id, v_model, v_cap
    FROM public.sponsor_pools sp
   WHERE sp.status = 'active'
     AND sp.used < sp.total_cap
     AND sp.deleted_at IS NULL
     -- Never hand out a pool whose credential has been revoked.
     AND NOT EXISTS (
       SELECT 1 FROM public.sponsor_credentials c
        WHERE c.id = sp.credential_id AND c.revoked_at IS NOT NULL
     )
   ORDER BY sp.created_at ASC
   FOR UPDATE SKIP LOCKED
   LIMIT 1;
  IF v_pool_id IS NULL THEN
    RETURN;
  END IF;

  SELECT COALESCE(count, 0) INTO v_used_today
    FROM public.pool_consumption
   WHERE user_id = p_user_id AND day = v_today;
  IF v_used_today >= v_cap THEN
    RETURN;
  END IF;

  UPDATE public.sponsor_pools SET used = used + 1, updated_at = now()
   WHERE id = v_pool_id;

  INSERT INTO public.pool_consumption (user_id, day, count)
       VALUES (p_user_id, v_today, 1)
  ON CONFLICT (user_id, day) DO UPDATE SET count = pool_consumption.count + 1;

  INSERT INTO public.pool_usage_daily (pool_id, day, count)
       VALUES (v_pool_id, v_today, 1)
  ON CONFLICT (pool_id, day) DO UPDATE SET count = pool_usage_daily.count + 1;

  INSERT INTO public.pool_user_usage (pool_id, user_id, day, count)
       VALUES (v_pool_id, p_user_id, v_today, 1)
  ON CONFLICT (pool_id, user_id, day) DO UPDATE SET count = pool_user_usage.count + 1;

  UPDATE public.sponsor_pools SET status = 'exhausted'
   WHERE id = v_pool_id AND used >= total_cap AND status = 'active';

  RETURN QUERY SELECT v_pool_id, v_cred_id, v_model;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_pool_slot(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_pool_slot(uuid) TO service_role;

-- pool_beneficiaries(p_pool_id, p_since): aggregated per-user consumption
-- from this pool over the past N days. Used by the donor-side beneficiary
-- list in /sponsorships/pools/:id/beneficiaries. SECURITY DEFINER + the
-- explicit sponsor_id = auth.uid() check is the privacy gate; the function
-- doesn't expose any consumer info to non-owners.
CREATE OR REPLACE FUNCTION public.pool_beneficiaries(
  p_pool_id uuid,
  p_since   date DEFAULT (current_date - interval '30 days')::date
) RETURNS TABLE (
  user_id      uuid,
  username     text,
  display_name text,
  total_calls  bigint,
  last_seen    date
) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  WITH owner_check AS (
    SELECT 1
      FROM public.sponsor_pools sp
     WHERE sp.id = p_pool_id
       AND sp.sponsor_id = auth.uid()
  )
  SELECT
    puu.user_id,
    u.username,
    u.display_name,
    SUM(puu.count)::bigint AS total_calls,
    MAX(puu.day)           AS last_seen
  FROM public.pool_user_usage puu
  JOIN public.users u ON u.id = puu.user_id
  WHERE EXISTS (SELECT 1 FROM owner_check)
    AND puu.pool_id = p_pool_id
    AND puu.day >= p_since
  GROUP BY puu.user_id, u.username, u.display_name
  ORDER BY total_calls DESC, last_seen DESC;
$$;

REVOKE ALL ON FUNCTION public.pool_beneficiaries(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pool_beneficiaries(uuid, date) TO authenticated;

-- ── 2026-05-07: Claude availability check for the client capability banner ──
-- The ObserveView2 banner used to gate `runners.claude` on `hasAnthropicKey()`
-- only — i.e. a BYO key in the browser. That hid the fact that an active
-- beneficiary sponsorship or any active platform pool with capacity also
-- unlocks Claude Vision (server-side resolution in the identify EF).
--
-- `sponsor_pools` RLS is owner-only, so the client can't introspect "is
-- there any pool I could draw from?" directly. This SECURITY DEFINER
-- function reports the two server-side eligibility flags + the caller's
-- pool consumption today, in one round-trip. Service-role-equivalent
-- privilege via the function — but it never returns row-level data, only
-- aggregate booleans + counts scoped to the caller. Soft-deleted pools
-- do not count.
CREATE OR REPLACE FUNCTION public.claude_eligibility()
RETURNS TABLE (
  has_sponsor    boolean,
  has_pool       boolean,
  pool_used_today integer,
  pool_cap_today  integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN QUERY SELECT false, false, 0, 0;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    EXISTS (
      SELECT 1
        FROM public.sponsorships s
        JOIN public.sponsor_credentials c ON c.id = s.credential_id
       WHERE s.beneficiary_id = v_uid
         AND s.status = 'active'
         AND c.revoked_at IS NULL
    ) AS has_sponsor,
    EXISTS (
      SELECT 1
        FROM public.sponsor_pools sp
        JOIN public.sponsor_credentials c ON c.id = sp.credential_id
       WHERE sp.status = 'active'
         AND sp.used   < sp.total_cap
         AND sp.deleted_at IS NULL
         AND c.revoked_at IS NULL
    ) AS has_pool,
    COALESCE(
      (SELECT count FROM public.pool_consumption
        WHERE user_id = v_uid AND day = current_date),
      0
    ) AS pool_used_today,
    COALESCE(
      (SELECT MIN(daily_user_cap) FROM public.sponsor_pools
        WHERE status = 'active' AND used < total_cap AND deleted_at IS NULL),
      0
    ) AS pool_cap_today;
END;
$$;

REVOKE ALL ON FUNCTION public.claude_eligibility() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claude_eligibility() TO authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- karma_milestones — celebratory thresholds (issue #557)
-- ═══════════════════════════════════════════════════════════════════════════
-- Admin-tunable thresholds that fire a celebratory toast when crossed.
-- Read by src/lib/karma-toast.ts on every realtime karma INSERT to decide
-- whether the new total just crossed any threshold.
CREATE TABLE IF NOT EXISTS public.karma_milestones (
  threshold  numeric PRIMARY KEY,
  label_en   text NOT NULL,
  label_es   text NOT NULL,
  icon       text NOT NULL DEFAULT '🏆',
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.karma_milestones ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS karma_milestones_public_read ON public.karma_milestones;
CREATE POLICY karma_milestones_public_read ON public.karma_milestones
  FOR SELECT TO anon, authenticated USING (true);

GRANT SELECT ON public.karma_milestones TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.karma_milestones TO service_role;

INSERT INTO public.karma_milestones (threshold, label_en, label_es, icon) VALUES
  (100,  'First 100 karma',                     'Primer 100 de karma',                          '✨'),
  (500,  '500 karma observer',                  'Observador con 500 de karma',                  '🌱'),
  (1000, '1,000 karma — research-grade ally',   '1.000 de karma — aliado de grado de investigación', '🌳'),
  (5000, '5,000 karma — power observer',        '5.000 de karma — observador experto',          '🌟')
ON CONFLICT (threshold) DO UPDATE SET
  label_en = EXCLUDED.label_en,
  label_es = EXCLUDED.label_es,
  icon     = EXCLUDED.icon;
-- M28 — Active observers today (issue #743)
--
-- Returns the number of distinct observers in the given country who
-- have at least one synced observation since the start of the current
-- UTC day. Drives the "Hoy N personas observan en <region>" micro-banner
-- on /observe. Anon callers can read it (the count is non-PII), but the
-- function is SECURITY INVOKER so RLS on `observations` (public-read)
-- and `users` (hide_from_leaderboards = false) still applies. The
-- caller passes an ISO-3166 alpha-2 country code; NULL collapses to
-- a global count.
-- =====================================================================
CREATE OR REPLACE FUNCTION public.community_active_observers_today(
  p_country text DEFAULT NULL
)
RETURNS integer
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT COUNT(DISTINCT o.observer_id)::int
    FROM public.observations o
    JOIN public.users u ON u.id = o.observer_id
   WHERE o.sync_status = 'synced'
     AND o.observed_at >= date_trunc('day', now() AT TIME ZONE 'UTC')
     AND u.hide_from_leaderboards = false
     AND (p_country IS NULL OR u.country_code = p_country);
$$;

REVOKE ALL ON FUNCTION public.community_active_observers_today(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.community_active_observers_today(text) TO anon, authenticated;
-- M08 — Falta-dex / taxonomic gaps (issue #726, supersedes #561 phase-1)
--
-- Returns the union of (a) species the user has ALREADY observed —
-- mirroring `profile_pokedex` columns — and (b) species *missing* from
-- their dex but observed in their region by other Rastrum users at
-- research grade. Missing rows are ordered by rarity bucket DESC then
-- regional obs_count ASC (rarest + scarcest first), so the gamification
-- rewards effort proportional to challenge.
--
-- Baseline source (Option A — own observation data as proxy):
--   The "expected pool" for a country is the set of taxa with at least
--   one synced, research-grade, public observation made by an observer
--   whose `country_code` matches. This avoids a GBIF ETL for v1 and is
--   honest about its limits — the i18n copy says so. Option B (curated
--   GBIF baseline per state/ecoregion) remains the v1.1 follow-up.
--
-- Region resolution: defaults to `users.country_code` of the target
-- user. If still NULL, the function returns only present rows (no
-- region pool to draw missing slots from).
--
-- The viewer is gated by `can_see_facet(target, 'pokedex', viewer)` —
-- same predicate as `profile_pokedex`. Public/private profile rules
-- propagate naturally because the missing-pool excludes hidden
-- observers' contributions only if they hide their *observations*; the
-- pool is derived from public observation rows already.
-- =====================================================================
CREATE OR REPLACE FUNCTION public.profile_pokedex_with_missing(
  p_user_id         uuid,
  p_region_country  text DEFAULT NULL,
  p_missing_limit   int  DEFAULT 60
)
RETURNS TABLE (
  user_id           uuid,
  taxon_id          uuid,
  scientific_name   text,
  kingdom           text,
  rarity_bucket     smallint,
  first_observed_at timestamptz,
  obs_count         int,
  common_name_es    text,
  common_name_en    text,
  slug              text,
  endemic_mx        boolean,
  nom059_status     text,
  thumbnail_url     text,
  is_missing        boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_country text;
  v_can_see boolean;
BEGIN
  -- Facet gate — anonymous callers and viewers blocked by privacy
  -- settings get the same answer as profile_pokedex would: zero rows.
  SELECT public.can_see_facet(p_user_id, 'pokedex', auth.uid())
    INTO v_can_see;
  IF v_can_see IS NOT TRUE THEN
    RETURN;
  END IF;

  -- Resolve region: explicit param wins, else derive from the target
  -- user's stored country_code. Two-letter ISO check mirrors the
  -- column constraint on users.country_code.
  v_country := COALESCE(
    NULLIF(upper(p_region_country), ''),
    (SELECT u.country_code FROM public.users u WHERE u.id = p_user_id)
  );

  -- Cap missing-limit defensively — the UI grid is bounded.
  IF p_missing_limit IS NULL OR p_missing_limit <= 0 THEN
    p_missing_limit := 60;
  ELSIF p_missing_limit > 200 THEN
    p_missing_limit := 200;
  END IF;

  RETURN QUERY
  -- Present rows — pulled directly from the existing view so this
  -- function stays in lock-step with the dex shape.
  SELECT
    pp.user_id,
    pp.taxon_id,
    pp.scientific_name,
    pp.kingdom,
    pp.rarity_bucket,
    pp.first_observed_at,
    pp.obs_count,
    pp.common_name_es,
    pp.common_name_en,
    pp.slug,
    pp.endemic_mx,
    pp.nom059_status,
    pp.thumbnail_url,
    false AS is_missing
  FROM public.profile_pokedex pp
  WHERE pp.user_id = p_user_id

  UNION ALL

  -- Missing rows — region-pool species the user has not observed.
  -- Region pool: synced research-grade public observations with
  -- a taxon, observed by users whose country_code matches v_country.
  -- Excludes private observations and rows already in the dex.
  -- Wrapped in a subquery so ORDER BY + LIMIT scope to the missing
  -- branch only, not the UNION result.
  SELECT * FROM (
    SELECT
      p_user_id                AS user_id,
      t.id                     AS taxon_id,
      t.scientific_name,
      t.kingdom,
      tr.bucket                AS rarity_bucket,
      NULL::timestamptz        AS first_observed_at,
      region_pool.regional_obs_count::int AS obs_count,
      t.common_name_es,
      t.common_name_en,
      t.slug,
      t.is_endemic_mexico      AS endemic_mx,
      t.nom059_status,
      (SELECT tt.thumbnail_url
         FROM public.taxa_thumbnails tt
        WHERE tt.taxon_id = t.id) AS thumbnail_url,
      true                     AS is_missing
    FROM (
      SELECT i.taxon_id, COUNT(*)::bigint AS regional_obs_count
        FROM public.observations o
        JOIN public.identifications i
          ON i.observation_id = o.id AND i.is_primary = true
        JOIN public.users u
          ON u.id = o.observer_id
       WHERE v_country IS NOT NULL
         AND u.country_code = v_country
         AND o.sync_status = 'synced'
         AND o.obscure_level <> 'private'
         AND i.is_research_grade = true
         AND i.taxon_id IS NOT NULL
       GROUP BY i.taxon_id
    ) AS region_pool
    JOIN public.taxa t ON t.id = region_pool.taxon_id
    LEFT JOIN public.taxon_rarity tr ON tr.taxon_id = t.id
    WHERE v_country IS NOT NULL
      AND t.taxon_rank = 'species'
      AND NOT EXISTS (
        SELECT 1 FROM public.profile_pokedex pp
         WHERE pp.user_id = p_user_id
           AND pp.taxon_id = t.id
      )
    ORDER BY tr.bucket DESC NULLS LAST,
             region_pool.regional_obs_count ASC
    LIMIT p_missing_limit
  ) AS missing;
END;
$$;

REVOKE ALL ON FUNCTION public.profile_pokedex_with_missing(uuid, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.profile_pokedex_with_missing(uuid, text, int)
  TO anon, authenticated;

-- Companion helper — region pool size (denominator for "X of Y species
-- in your region"). Cached behaviour is fine: STABLE in a single txn.
-- Anonymous-friendly: the count itself is non-PII.
CREATE OR REPLACE FUNCTION public.region_species_pool_size(
  p_region_country text
)
RETURNS integer
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT COUNT(DISTINCT i.taxon_id)::int
    FROM public.observations o
    JOIN public.identifications i
      ON i.observation_id = o.id AND i.is_primary = true
    JOIN public.users u
      ON u.id = o.observer_id
   WHERE p_region_country IS NOT NULL
     AND u.country_code = upper(p_region_country)
     AND o.sync_status = 'synced'
     AND o.obscure_level <> 'private'
     AND i.is_research_grade = true
     AND i.taxon_id IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION public.region_species_pool_size(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.region_species_pool_size(text)
  TO anon, authenticated;

-- =====================================================================
-- M01 contextual species suggestions (issue #723)
--
-- "What is likely here right now?" — given a lat/lng + month, returns
-- the top-N taxa observed within ~50 km whose primary identifications
-- fall in the same month-window (±1 month, wrapping). Mirrors the
-- falta-dex Option A approach: Rastrum's own observations as proxy
-- for a baseline. v1.1 follow-up can swap in a curated GBIF baseline.
--
-- Privacy: SECURITY INVOKER — RLS on `observations` + `identifications`
-- gates rows. Anonymous callers see public observations only; authed
-- callers additionally see their own private rows (which is fine for a
-- "probable here" suggestion list).
--
-- The `has_observed_by_viewer` column is auth.uid()-aware: NULL for
-- anonymous callers, true/false for authenticated callers based on
-- whether they themselves have a primary ID for that taxon.
-- =====================================================================
-- The function itself is defined after probable_taxa_cache, which it reads first.
-- ============================================================
-- M08 — "tú vs. observador MX promedio" percentile cards (#744)
-- ============================================================
-- Normative comparison (Fogg ch. 8) replacing toxic raw rank framing.
-- Four diversity-rich metrics per user, percentile-only, computed against
-- the cohort of users with >= 5 observations in the last 90 days.
--
-- Privacy / framing invariants:
--  * NEVER raw rank — only PERCENT_RANK percentile.
--  * No "people above you" copy — UI shows percentile bar + cohort N.
--  * If cohort_n < 50, the UI surfaces "datos insuficientes" instead of
--    a noisy norm. The MV still ships a row per user when computed so
--    the client can read both fields atomically.
--  * `cohort_country` is reserved for v1.1 sub-cohorts; v1 fixes it to
--    'MX' to mirror the platform's primary country focus and keep the
--    initial cohort tractable.
--
-- Metrics:
--   1. diversity_pctl  — Shannon H' over a user's observed taxa (primary IDs)
--   2. habitats_pctl   — DISTINCT count of observations.habitat
--   3. validations_pctl — count of identifications.validated_by = user
--   4. spread_pctl     — km^2 of ST_ConvexHull over user's observation points
--
-- The materialized view is refreshed nightly in the same RPC the
-- `recompute-user-stats` cron already calls (recompute_user_stats wraps
-- both the user-stats UPDATE and the MV REFRESH in one transactional
-- shot — see further down).

CREATE MATERIALIZED VIEW IF NOT EXISTS public.user_metrics_percentile AS
WITH cohort AS (
  SELECT u.id AS user_id, COALESCE(u.country_code, 'MX') AS cohort_country
    FROM public.users u
   WHERE EXISTS (
     SELECT 1 FROM public.observations o
      WHERE o.observer_id = u.id
        AND o.sync_status = 'synced'
        AND o.observed_at >= now() - interval '90 days'
      GROUP BY o.observer_id
      HAVING COUNT(*) >= 5
   )
),
diversity AS (
  SELECT c.user_id,
         -- Shannon H' = -SUM(p_i * ln(p_i)) over taxa shares.
         COALESCE(-SUM((cnt::numeric / total::numeric) * LN(cnt::numeric / total::numeric)), 0)::numeric AS h_prime
    FROM cohort c
    JOIN LATERAL (
      SELECT i.taxon_id, COUNT(*)::numeric AS cnt,
             SUM(COUNT(*)) OVER ()::numeric AS total
        FROM public.observations o
        JOIN public.identifications i
          ON i.observation_id = o.id AND i.is_primary = true
       WHERE o.observer_id  = c.user_id
         AND o.sync_status  = 'synced'
         AND i.taxon_id IS NOT NULL
       GROUP BY i.taxon_id
    ) tx ON true
   GROUP BY c.user_id
),
habitats AS (
  SELECT c.user_id,
         COUNT(DISTINCT o.habitat)::int AS habitat_count
    FROM cohort c
    LEFT JOIN public.observations o
      ON o.observer_id = c.user_id
     AND o.sync_status = 'synced'
     AND o.habitat IS NOT NULL
     AND o.habitat <> ''
   GROUP BY c.user_id
),
validations AS (
  SELECT c.user_id,
         COUNT(*)::int AS validation_count
    FROM cohort c
    LEFT JOIN public.identifications i
      ON i.validated_by = c.user_id
   GROUP BY c.user_id
),
spread AS (
  SELECT c.user_id,
         COALESCE(
           ST_Area(
             ST_ConvexHull(ST_Collect(o.location::geometry))::geography
           ) / 1e6,
           0
         )::numeric AS spread_km2
    FROM cohort c
    LEFT JOIN public.observations o
      ON o.observer_id = c.user_id
     AND o.sync_status = 'synced'
     AND o.location IS NOT NULL
   GROUP BY c.user_id
),
joined AS (
  SELECT c.user_id,
         c.cohort_country,
         COALESCE(d.h_prime, 0)         AS diversity_metric,
         COALESCE(h.habitat_count, 0)   AS habitats_metric,
         COALESCE(v.validation_count, 0) AS validations_metric,
         COALESCE(s.spread_km2, 0)      AS spread_metric
    FROM cohort c
    LEFT JOIN diversity   d ON d.user_id = c.user_id
    LEFT JOIN habitats    h ON h.user_id = c.user_id
    LEFT JOIN validations v ON v.user_id = c.user_id
    LEFT JOIN spread      s ON s.user_id = c.user_id
),
ranked AS (
  SELECT j.user_id,
         j.cohort_country,
         j.diversity_metric,
         j.habitats_metric,
         j.validations_metric,
         j.spread_metric,
         (PERCENT_RANK() OVER (ORDER BY j.diversity_metric)   * 100)::numeric AS diversity_pctl,
         (PERCENT_RANK() OVER (ORDER BY j.habitats_metric)    * 100)::numeric AS habitats_pctl,
         (PERCENT_RANK() OVER (ORDER BY j.validations_metric) * 100)::numeric AS validations_pctl,
         (PERCENT_RANK() OVER (ORDER BY j.spread_metric)      * 100)::numeric AS spread_pctl,
         COUNT(*) OVER ()::int AS cohort_n
    FROM joined j
)
SELECT user_id,
       cohort_country,
       diversity_metric,
       habitats_metric,
       validations_metric,
       spread_metric,
       diversity_pctl,
       habitats_pctl,
       validations_pctl,
       spread_pctl,
       cohort_n,
       now()::timestamptz AS computed_at
  FROM ranked;

CREATE UNIQUE INDEX IF NOT EXISTS user_metrics_percentile_pkey
  ON public.user_metrics_percentile (user_id);

REVOKE ALL    ON public.user_metrics_percentile FROM PUBLIC;
REVOKE ALL    ON public.user_metrics_percentile FROM anon;
REVOKE ALL    ON public.user_metrics_percentile FROM authenticated;
GRANT  SELECT ON public.user_metrics_percentile TO service_role;

-- SECURITY INVOKER RPC — returns ONLY auth.uid()'s row, projected as
-- jsonb. Each user reads their own percentiles + cohort_n; the raw
-- per-user metric values are kept off the public surface to reduce
-- triangulation risk. cohort_n < 50 → UI shows "datos insuficientes"
-- (the threshold is enforced in the client, not the RPC, so the
-- function stays a pure projection and is easy to inspect).
CREATE OR REPLACE FUNCTION public.get_my_percentiles()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
PARALLEL SAFE
SET search_path = public AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN NULL::jsonb
    ELSE (
      SELECT jsonb_build_object(
        'user_id',           p.user_id,
        'cohort_country',    p.cohort_country,
        'cohort_n',          p.cohort_n,
        'computed_at',       p.computed_at,
        'diversity_pctl',    ROUND(p.diversity_pctl)::int,
        'habitats_pctl',     ROUND(p.habitats_pctl)::int,
        'validations_pctl',  ROUND(p.validations_pctl)::int,
        'spread_pctl',       ROUND(p.spread_pctl)::int,
        'diversity_value',   ROUND(p.diversity_metric::numeric,    2),
        'habitats_value',    p.habitats_metric,
        'validations_value', p.validations_metric,
        'spread_value',      ROUND(p.spread_metric::numeric,        1)
      )
      FROM public.user_metrics_percentile p
      WHERE p.user_id = auth.uid()
    )
  END;
$$;

REVOKE ALL    ON FUNCTION public.get_my_percentiles() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.get_my_percentiles() TO authenticated;

-- ─────────────────────────────────────────────────────────────────────────────
-- #805 — State-level sub-cohorts for percentile cards
-- Adds a state-scoped MV (user_metrics_percentile_state) that partitions by
-- region_primary, and a scoped get_my_percentiles(p_scope) RPC override.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE MATERIALIZED VIEW IF NOT EXISTS public.user_metrics_percentile_state AS
WITH cohort AS (
  SELECT u.id AS user_id,
         COALESCE(u.country_code, 'MX') AS cohort_country,
         u.region_primary                AS cohort_state
    FROM public.users u
   WHERE u.region_primary IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.observations o
        WHERE o.observer_id = u.id
          AND o.sync_status = 'synced'
          AND o.observed_at >= now() - interval '90 days'
        GROUP BY o.observer_id
       HAVING COUNT(*) >= 5
     )
),
diversity AS (
  SELECT c.user_id,
         COALESCE(-SUM((cnt::numeric / total::numeric) * LN(cnt::numeric / total::numeric)), 0)::numeric AS h_prime
    FROM cohort c
    JOIN LATERAL (
      SELECT i.taxon_id, COUNT(*)::numeric AS cnt,
             SUM(COUNT(*)) OVER ()::numeric AS total
        FROM public.observations o
        JOIN public.identifications i
          ON i.observation_id = o.id AND i.is_primary = true
       WHERE o.observer_id  = c.user_id
         AND o.sync_status  = 'synced'
         AND i.taxon_id IS NOT NULL
       GROUP BY i.taxon_id
    ) tx ON true
   GROUP BY c.user_id
),
habitats AS (
  SELECT c.user_id,
         COUNT(DISTINCT o.habitat)::int AS habitat_count
    FROM cohort c
    LEFT JOIN public.observations o
      ON o.observer_id = c.user_id
     AND o.sync_status = 'synced'
     AND o.habitat IS NOT NULL
     AND o.habitat <> ''
   GROUP BY c.user_id
),
validations AS (
  SELECT c.user_id,
         COUNT(*)::int AS validation_count
    FROM cohort c
    LEFT JOIN public.identifications i
      ON i.validated_by = c.user_id
   GROUP BY c.user_id
),
spread AS (
  SELECT c.user_id,
         COALESCE(
           ST_Area(
             ST_ConvexHull(ST_Collect(o.location::geometry))::geography
           ) / 1e6,
           0
         )::numeric AS spread_km2
    FROM cohort c
    LEFT JOIN public.observations o
      ON o.observer_id = c.user_id
     AND o.sync_status = 'synced'
     AND o.location IS NOT NULL
   GROUP BY c.user_id
),
joined AS (
  SELECT c.user_id,
         c.cohort_country,
         c.cohort_state,
         COALESCE(d.h_prime, 0)          AS diversity_metric,
         COALESCE(h.habitat_count, 0)    AS habitats_metric,
         COALESCE(v.validation_count, 0)  AS validations_metric,
         COALESCE(s.spread_km2, 0)        AS spread_metric
    FROM cohort c
    LEFT JOIN diversity   d ON d.user_id = c.user_id
    LEFT JOIN habitats    h ON h.user_id = c.user_id
    LEFT JOIN validations v ON v.user_id = c.user_id
    LEFT JOIN spread      s ON s.user_id = c.user_id
),
ranked AS (
  SELECT j.user_id,
         j.cohort_country,
         j.cohort_state,
         j.diversity_metric,
         j.habitats_metric,
         j.validations_metric,
         j.spread_metric,
         (PERCENT_RANK() OVER (PARTITION BY j.cohort_country, j.cohort_state ORDER BY j.diversity_metric)   * 100)::numeric AS diversity_pctl,
         (PERCENT_RANK() OVER (PARTITION BY j.cohort_country, j.cohort_state ORDER BY j.habitats_metric)    * 100)::numeric AS habitats_pctl,
         (PERCENT_RANK() OVER (PARTITION BY j.cohort_country, j.cohort_state ORDER BY j.validations_metric) * 100)::numeric AS validations_pctl,
         (PERCENT_RANK() OVER (PARTITION BY j.cohort_country, j.cohort_state ORDER BY j.spread_metric)      * 100)::numeric AS spread_pctl,
         COUNT(*) OVER (PARTITION BY j.cohort_country, j.cohort_state)::int AS cohort_n
    FROM joined j
)
SELECT user_id,
       cohort_country,
       cohort_state,
       diversity_metric,
       habitats_metric,
       validations_metric,
       spread_metric,
       diversity_pctl,
       habitats_pctl,
       validations_pctl,
       spread_pctl,
       cohort_n,
       now()::timestamptz AS computed_at
  FROM ranked;

CREATE UNIQUE INDEX IF NOT EXISTS user_metrics_percentile_state_pkey
  ON public.user_metrics_percentile_state (user_id);

REVOKE ALL    ON public.user_metrics_percentile_state FROM PUBLIC;
REVOKE ALL    ON public.user_metrics_percentile_state FROM anon;
REVOKE ALL    ON public.user_metrics_percentile_state FROM authenticated;
GRANT  SELECT ON public.user_metrics_percentile_state TO service_role;

-- Scoped RPC: get_my_percentiles(p_scope) — overloaded variant that accepts
-- 'country' (default — reads the existing MV) or 'state' (reads the new
-- state MV). The original zero-arg form is preserved for backwards compat.
CREATE OR REPLACE FUNCTION public.get_my_percentiles(p_scope text DEFAULT 'country')
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
PARALLEL SAFE
SET search_path = public AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN NULL::jsonb
    WHEN p_scope = 'state' THEN (
      SELECT jsonb_build_object(
        'user_id',           s.user_id,
        'scope',             'state',
        'cohort_country',    s.cohort_country,
        'cohort_state',      s.cohort_state,
        'cohort_n',          s.cohort_n,
        'computed_at',       s.computed_at,
        'diversity_pctl',    ROUND(s.diversity_pctl)::int,
        'habitats_pctl',     ROUND(s.habitats_pctl)::int,
        'validations_pctl',  ROUND(s.validations_pctl)::int,
        'spread_pctl',       ROUND(s.spread_pctl)::int,
        'diversity_value',   ROUND(s.diversity_metric::numeric,    2),
        'habitats_value',    s.habitats_metric,
        'validations_value', s.validations_metric,
        'spread_value',      ROUND(s.spread_metric::numeric,        1)
      )
      FROM public.user_metrics_percentile_state s
      WHERE s.user_id = auth.uid()
    )
    ELSE (
      SELECT jsonb_build_object(
        'user_id',           p.user_id,
        'scope',             'country',
        'cohort_country',    p.cohort_country,
        'cohort_state',      null,
        'cohort_n',          p.cohort_n,
        'computed_at',       p.computed_at,
        'diversity_pctl',    ROUND(p.diversity_pctl)::int,
        'habitats_pctl',     ROUND(p.habitats_pctl)::int,
        'validations_pctl',  ROUND(p.validations_pctl)::int,
        'spread_pctl',       ROUND(p.spread_pctl)::int,
        'diversity_value',   ROUND(p.diversity_metric::numeric,    2),
        'habitats_value',    p.habitats_metric,
        'validations_value', p.validations_metric,
        'spread_value',      ROUND(p.spread_metric::numeric,        1)
      )
      FROM public.user_metrics_percentile p
      WHERE p.user_id = auth.uid()
    )
  END;
$$;

REVOKE ALL    ON FUNCTION public.get_my_percentiles(text) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.get_my_percentiles(text) TO authenticated;
-- calls. SECURITY DEFINER + service_role-only matches recompute_user_stats.
-- Kept separate so it can be invoked manually for testing without
-- re-running the full user-stats UPDATE.
CREATE OR REPLACE FUNCTION public.recompute_user_metrics_percentile()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_count integer;
BEGIN
  REFRESH MATERIALIZED VIEW CONCURRENTLY public.user_metrics_percentile;
  -- Also refresh the state-level sub-cohort MV (#805).
  BEGIN
    REFRESH MATERIALIZED VIEW CONCURRENTLY public.user_metrics_percentile_state;
  EXCEPTION WHEN OTHERS THEN
    REFRESH MATERIALIZED VIEW public.user_metrics_percentile_state;
  END;
  SELECT COUNT(*) INTO v_count FROM public.user_metrics_percentile;
  RETURN v_count;
EXCEPTION
  WHEN OTHERS THEN
    -- First-ever refresh can't be CONCURRENTLY (needs a populated MV);
    -- fall back to a non-concurrent refresh and continue.
    REFRESH MATERIALIZED VIEW public.user_metrics_percentile;
    BEGIN
      REFRESH MATERIALIZED VIEW CONCURRENTLY public.user_metrics_percentile_state;
    EXCEPTION WHEN OTHERS THEN
      REFRESH MATERIALIZED VIEW public.user_metrics_percentile_state;
    END;
    SELECT COUNT(*) INTO v_count FROM public.user_metrics_percentile;
    RETURN v_count;
END;
$$;

REVOKE ALL    ON FUNCTION public.recompute_user_metrics_percentile() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.recompute_user_metrics_percentile() TO service_role;

-- Wire the percentile MV refresh into the existing recompute_user_stats()
-- cron entry-point. CREATE OR REPLACE preserves the function signature
-- so the Edge Function does not need to change — the body now also
-- refreshes the MV after the user-stats UPDATE has settled. Failures
-- in the MV refresh do not abort the user-stats update (best-effort).
CREATE OR REPLACE FUNCTION public.recompute_user_stats()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_count integer;
BEGIN
  WITH stats AS (
    SELECT
      o.observer_id AS uid,
      COUNT(*)::int                                                            AS obs_total,
      COUNT(DISTINCT i.taxon_id)::int                                          AS species_total,
      COUNT(*) FILTER (WHERE o.observed_at >= now() - interval '7 days')::int  AS obs_7d,
      COUNT(*) FILTER (WHERE o.observed_at >= now() - interval '30 days')::int AS obs_30d,
      -- Public points of public rows only (users.centroid_geog is readable
      -- by signed-in users).
      ST_Centroid(ST_Collect(o.location_public::geometry) FILTER (
        WHERE NOT o.hidden AND o.location_public IS NOT NULL))::geography      AS centroid
    FROM public.observations o
    LEFT JOIN public.identifications i
      ON i.observation_id = o.id AND i.is_primary = true
    WHERE o.sync_status = 'synced'
      AND o.location IS NOT NULL
    GROUP BY o.observer_id
  )
  UPDATE public.users u
  SET
    observation_count = COALESCE(s.obs_total, 0),
    species_count     = COALESCE(s.species_total, 0),
    obs_count_7d      = COALESCE(s.obs_7d, 0),
    obs_count_30d     = COALESCE(s.obs_30d, 0),
    centroid_geog     = s.centroid,
    country_code      = COALESCE(u.country_code, public.normalize_country_code(u.region_primary))
  FROM stats s
  WHERE u.id = s.uid;

  GET DIAGNOSTICS v_count = ROW_COUNT;

  -- Best-effort MV refresh; never fail the cron over it.
  BEGIN
    PERFORM public.recompute_user_metrics_percentile();
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'recompute_user_metrics_percentile failed: %', SQLERRM;
  END;

  -- Recompute taxa rarity tiers (uses observation counts already refreshed above)
  PERFORM public.recompute_taxa_rarity();

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.recompute_user_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.recompute_user_stats() TO service_role;
-- ─────────────────────────────────────────────────────────────────────
-- Kairos contextual prompts (#724)
-- One row per (user, kind). v1 ships only `golden_hour`. The
-- `kairos-fire` Edge Function reads opted-in subscribers every 15 min
-- and sends a payload-less Web Push when sunset is 15-30 min away.
-- `last_sent_at` enforces the "max one push/user/day" hard cap.
-- ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.kairos_subscriptions (
  user_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('golden_hour')),
  opt_in       boolean NOT NULL DEFAULT false,
  last_sent_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_kairos_subs_kind_optin
  ON public.kairos_subscriptions(kind, opt_in) WHERE opt_in = true;

ALTER TABLE public.kairos_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "kairos_subs_select_own" ON public.kairos_subscriptions;
CREATE POLICY "kairos_subs_select_own" ON public.kairos_subscriptions
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "kairos_subs_insert_own" ON public.kairos_subscriptions;
CREATE POLICY "kairos_subs_insert_own" ON public.kairos_subscriptions
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "kairos_subs_update_own" ON public.kairos_subscriptions;
CREATE POLICY "kairos_subs_update_own" ON public.kairos_subscriptions
  FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "kairos_subs_delete_own" ON public.kairos_subscriptions;
CREATE POLICY "kairos_subs_delete_own" ON public.kairos_subscriptions
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.kairos_subscriptions TO authenticated;
-- ---------------------------------------------------------------------------
-- M-Surprises — Sorpresas de campo (transparent, opt-in variable rewards)
-- Closes #727. Catalog is FIXED in the client (src/lib/surprises.ts):
-- 'dato_curioso' (10 % random), 'rarito' (deterministic on rare bucket),
-- 'comunidad_activa_hoy' (deterministic, max 1×/day). Defaults OFF.
-- ---------------------------------------------------------------------------

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS surprises_opt_in boolean NOT NULL DEFAULT false;

GRANT UPDATE (surprises_opt_in) ON public.users TO authenticated;

CREATE TABLE IF NOT EXISTS public.surprise_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  observation_id  uuid REFERENCES public.observations(id) ON DELETE SET NULL,
  kind            text NOT NULL CHECK (kind IN ('dato_curioso','rarito','comunidad_activa_hoy')),
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  shown_at        timestamptz NOT NULL DEFAULT now(),
  dismissed_at    timestamptz
);

CREATE INDEX IF NOT EXISTS surprise_events_user_day_idx
  ON public.surprise_events (user_id, shown_at DESC);

ALTER TABLE public.surprise_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS surprise_events_self_read ON public.surprise_events;
CREATE POLICY surprise_events_self_read ON public.surprise_events
  FOR SELECT USING (user_id = auth.uid());

-- Authenticated users can insert their own rows; the daily cap is
-- enforced by `record_surprise_event()` below (SECURITY DEFINER) so a
-- racing tab can't beat it. The direct-insert policy is a safety net
-- for tests + admin tooling — combined with the cap function nothing
-- bypasses the rule.
DROP POLICY IF EXISTS surprise_events_self_insert ON public.surprise_events;
CREATE POLICY surprise_events_self_insert ON public.surprise_events
  FOR INSERT WITH CHECK (user_id = auth.uid());

GRANT SELECT, INSERT ON public.surprise_events TO authenticated;

-- ---- Helpers --------------------------------------------------------------

-- Today's count for the calling user. Used by the client to short-circuit
-- the picker before it hits any other RPC. Cheap (covered by the index).
CREATE OR REPLACE FUNCTION public.surprise_count_today()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COUNT(*)::int
    FROM public.surprise_events
   WHERE user_id = auth.uid()
     AND shown_at >= date_trunc('day', now() AT TIME ZONE 'UTC');
$$;

REVOKE ALL ON FUNCTION public.surprise_count_today() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.surprise_count_today() TO authenticated;

-- Atomic record-with-cap-check. Returns the inserted row id when the
-- user is under cap, or NULL when capped or opted-out. Inline-checking
-- is the only way to avoid TOCTOU between two tabs racing the same
-- observation.
CREATE OR REPLACE FUNCTION public.record_surprise_event(
  p_observation_id uuid,
  p_kind           text,
  p_payload        jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid          uuid := auth.uid();
  v_count        int;
  v_id           uuid;
  v_opt_in       boolean;
BEGIN
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;

  -- Honour the per-user opt-in. Insert is silently skipped when off so
  -- we never log a surprise the user wouldn't have seen.
  SELECT surprises_opt_in INTO v_opt_in
    FROM public.users
   WHERE id = v_uid;
  IF NOT COALESCE(v_opt_in, false) THEN
    RETURN NULL;
  END IF;

  IF p_kind NOT IN ('dato_curioso','rarito','comunidad_activa_hoy') THEN
    RAISE EXCEPTION 'Unknown surprise kind: %', p_kind;
  END IF;

  -- 1×/day cap
  SELECT COUNT(*) INTO v_count
    FROM public.surprise_events
   WHERE user_id = v_uid
     AND shown_at >= date_trunc('day', now() AT TIME ZONE 'UTC');
  IF v_count >= 1 THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.surprise_events (user_id, observation_id, kind, payload)
  VALUES (v_uid, p_observation_id, p_kind, COALESCE(p_payload, '{}'::jsonb))
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_surprise_event(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_surprise_event(uuid, text, jsonb) TO authenticated;
-- ── M06 — "Mi impacto ecológico" retrospective (issue #728) ────────────────
--
-- Returns a single JSONB envelope with five honest, computable-today
-- metrics. Designed for ~200 obs per active user — no MV needed.
--
--   transect_km      heuristic: ST_Area(ST_ConvexHull(union of synced obs))
--                    cast to geography → square metres → km² → sqrt() to
--                    get a linear-equivalent km, then *0.5 because a
--                    bounding hull radically over-estimates the swept
--                    transect width.  Honest tooltip in the UI.
--   research_grade   count of the user's RG observations.  Used as the
--                    proxy for "obs that ended up in a DwC export" until
--                    we have a per-export audit log (export-dwca currently
--                    streams a ZIP without persisting which IDs it
--                    enclosed). RG is the conservative subset because
--                    the GBIF IPT only publishes RG.
--   expert_confirmed count of distinct observations where any
--                    identifications row has validated_by set AND that
--                    validator currently holds the 'expert' role.
--   in_research      count of observations whose project_id resolves to
--                    a public M29 project. The projects table has no
--                    `kind` column today; "research dataset" is read as
--                    "tagged into a (typically researcher-owned) project".
--                    When a `kind` column lands later this can be tightened
--                    without changing the API surface.
--   sensitive_seen   distinct species count where the user observed a
--                    taxon flagged on NOM-059 (P/A/Pr/E) or IUCN
--                    (CR/EN/VU/NT). Coarsens nicely as a Fogg-lever
--                    "you've helped track N at-risk species".
--
-- SECURITY DEFINER + restrict-to-self is the simplest sound predicate:
-- callers can only request their own impact (auth.uid() = p_user_id),
-- so the function is safe to grant to authenticated. service_role is
-- exempt for cron/EF reuse.
CREATE OR REPLACE FUNCTION public.compute_user_impact(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_transect_km numeric;
  v_rg_count int;
  v_expert_count int;
  v_research_count int;
  v_sensitive_species int;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required' USING ERRCODE = '22023';
  END IF;
  -- service_role calls have auth.uid() = NULL and bypass the predicate.
  -- authenticated callers must be the subject of the impact report.
  IF v_caller IS NOT NULL AND v_caller IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'compute_user_impact: caller must be the subject'
      USING ERRCODE = '42501';
  END IF;

  -- Transect-equivalent km via convex hull radius proxy.
  -- ST_Area on geography returns square metres. sqrt(area) gives an
  -- equivalent linear span; halve to dampen the over-estimate.
  -- Returns 0 (not NULL) for users with <3 located obs (hull undefined).
  SELECT
    COALESCE(
      ROUND(
        (sqrt(GREATEST(ST_Area(ST_ConvexHull(ST_Collect(o.location::geometry))::geography), 0)) / 1000.0)::numeric * 0.5,
        2
      ),
      0
    )
  INTO v_transect_km
  FROM public.observations o
  WHERE o.observer_id = p_user_id
    AND o.sync_status = 'synced'
    AND o.location IS NOT NULL;

  -- Research-grade observations (DwC-export proxy)
  SELECT COUNT(DISTINCT o.id)::int
  INTO v_rg_count
  FROM public.observations o
  JOIN public.identifications i
    ON i.observation_id = o.id
   AND i.is_primary = true
   AND i.is_research_grade = true
  WHERE o.observer_id = p_user_id
    AND o.sync_status = 'synced';

  -- Expert-confirmed observations
  SELECT COUNT(DISTINCT o.id)::int
  INTO v_expert_count
  FROM public.observations o
  JOIN public.identifications i
    ON i.observation_id = o.id
   AND i.validated_by IS NOT NULL
  WHERE o.observer_id = p_user_id
    AND o.sync_status = 'synced'
    AND public.has_role(i.validated_by, 'expert'::public.user_role);

  -- Observations included in a project (research-dataset proxy)
  SELECT COUNT(*)::int
  INTO v_research_count
  FROM public.observations o
  WHERE o.observer_id = p_user_id
    AND o.sync_status = 'synced'
    AND o.project_id IS NOT NULL;

  -- Distinct NOM-059 / IUCN at-risk species observed
  SELECT COUNT(DISTINCT t.id)::int
  INTO v_sensitive_species
  FROM public.observations o
  JOIN public.identifications i
    ON i.observation_id = o.id AND i.is_primary = true
  JOIN public.taxa t
    ON t.id = i.taxon_id
  WHERE o.observer_id = p_user_id
    AND o.sync_status = 'synced'
    AND (
      t.nom059_status IN ('E','P','A','Pr')
      OR t.iucn_category IN ('CR','EN','VU','NT')
    );

  RETURN jsonb_build_object(
    'transect_km',      COALESCE(v_transect_km, 0),
    'research_grade',   COALESCE(v_rg_count, 0),
    'expert_confirmed', COALESCE(v_expert_count, 0),
    'in_research',      COALESCE(v_research_count, 0),
    'sensitive_seen',   COALESCE(v_sensitive_species, 0),
    'computed_at',      now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.compute_user_impact(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_user_impact(uuid)
  TO authenticated, service_role;

-- list_user_impact_obs(user_id, filter, limit, offset)
-- =====================================================================
-- Returns observation IDs that match each impact-card filter, mirroring
-- the predicates inside compute_user_impact() one-for-one. Used by the
-- /profile/observations?filter=<key> deep-link from the impact page so
-- the cards land on the rows their metric was computed from.
--
-- We only return ids (not full rows) because the client already has a
-- detailed SELECT-with-joins for the list; a follow-up
-- `.in('id', returned_ids)` keeps shape parity with the regular path.
--
-- Filters:
--   mapped            location IS NOT NULL
--   research_grade    primary identifications.is_research_grade = true
--   expert_confirmed  any identification.validated_by has 'expert' role
--   in_project        project_id IS NOT NULL
--   sensitive         taxon nom059_status IN ('E','P','A','Pr')
--                     OR    iucn_category IN ('CR','EN','VU','NT')
--
-- Self-only: authenticated callers must be the subject. service_role
-- (auth.uid() = NULL) bypasses for cron/admin reuse.
CREATE OR REPLACE FUNCTION public.list_user_impact_obs(
  p_user_id uuid,
  p_filter  text,
  p_limit   int DEFAULT 20,
  p_offset  int DEFAULT 0
)
RETURNS TABLE (id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_limit  int  := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 200);
  v_offset int  := GREATEST(COALESCE(p_offset, 0), 0);
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required' USING ERRCODE = '22023';
  END IF;
  IF v_caller IS NOT NULL AND v_caller IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'list_user_impact_obs: caller must be the subject'
      USING ERRCODE = '42501';
  END IF;
  IF p_filter NOT IN ('mapped','research_grade','expert_confirmed','in_project','sensitive') THEN
    RAISE EXCEPTION 'list_user_impact_obs: unknown filter %', p_filter
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT o.id
  FROM public.observations o
  WHERE o.observer_id = p_user_id
    AND o.sync_status = 'synced'
    AND CASE p_filter
      WHEN 'mapped' THEN
        o.location IS NOT NULL
      WHEN 'research_grade' THEN
        EXISTS (
          SELECT 1 FROM public.identifications i
          WHERE i.observation_id = o.id
            AND i.is_primary = true
            AND i.is_research_grade = true
        )
      WHEN 'expert_confirmed' THEN
        EXISTS (
          SELECT 1 FROM public.identifications i
          WHERE i.observation_id = o.id
            AND i.validated_by IS NOT NULL
            AND public.has_role(i.validated_by, 'expert'::public.user_role)
        )
      WHEN 'in_project' THEN
        o.project_id IS NOT NULL
      WHEN 'sensitive' THEN
        EXISTS (
          SELECT 1 FROM public.identifications i
          JOIN public.taxa t ON t.id = i.taxon_id
          WHERE i.observation_id = o.id
            AND i.is_primary = true
            AND (
              t.nom059_status IN ('E','P','A','Pr')
              OR t.iucn_category IN ('CR','EN','VU','NT')
            )
        )
    END
  ORDER BY o.observed_at DESC
  LIMIT v_limit OFFSET v_offset;
END;
$$;

REVOKE ALL ON FUNCTION public.list_user_impact_obs(uuid, text, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_user_impact_obs(uuid, text, int, int)
  TO authenticated, service_role;

-- M07 / #745 — Peer norms for license + privacy choice
-- =====================================================================
-- Two materialised views aggregate community-wide choices:
--   - license_norm:  per (country, license) observation count
--   - privacy_norm:  per (country, facet, visibility) observer count
-- A SECURITY INVOKER lookup (peer_norm_pct) returns the percentage for a
-- given (scope, country, key). The UI renders a small bar next to each
-- option using "X% de observadores en MX eligen esto" copy. Refreshed
-- weekly (Mondays 06:00 UTC) — these counts move slowly and a fresh
-- read every page-load would burn quota for cold-cache benefits.
--
-- Honesty rules:
--   * Anonymous observers and private profiles still count for license_norm
--     (the license sits on the observation, not the user surface).
--   * privacy_norm counts only observers whose `profile_privacy` is set
--     (i.e. anyone with a row in users) — opting out of leaderboards does
--     NOT remove you from the denominator (see below — observer counts).
--   * The bar should be hidden when n < 50 (UI gate, not a SQL gate; the
--     view still ships the count so the client decides).

CREATE MATERIALIZED VIEW IF NOT EXISTS public.license_norm AS
SELECT
  COALESCE(u.country_code, 'XX') AS country_code,
  COALESCE(o.license, u.observer_license) AS license,
  COUNT(*)::bigint AS n
FROM public.observations o
JOIN public.users u ON u.id = o.observer_id
WHERE o.sync_status = 'synced'
GROUP BY 1, 2;

CREATE UNIQUE INDEX IF NOT EXISTS license_norm_unique
  ON public.license_norm (country_code, license);

GRANT SELECT ON public.license_norm TO anon, authenticated;

-- privacy_norm: pivot the profile_privacy jsonb into (facet, visibility)
-- pairs. Each user contributes one row per facet. Facets we don't recognise
-- still flow through (forward-compat for new facets shipped before a
-- migration).
CREATE MATERIALIZED VIEW IF NOT EXISTS public.privacy_norm AS
SELECT
  COALESCE(u.country_code, 'XX')   AS country_code,
  pf.key                            AS facet,
  pf.value #>> '{}'                 AS visibility,
  COUNT(*)::bigint                  AS n
FROM public.users u,
     LATERAL jsonb_each(u.profile_privacy) AS pf(key, value)
WHERE u.profile_privacy IS NOT NULL
GROUP BY 1, 2, 3;

CREATE UNIQUE INDEX IF NOT EXISTS privacy_norm_unique
  ON public.privacy_norm (country_code, facet, visibility);

GRANT SELECT ON public.privacy_norm TO anon, authenticated;

-- peer_norm_pct(scope, country, key): single-row helper the UI hits per
-- option. Returns a row with both pct (0-100) and n so the client can
-- decide whether to render the bar (n >= 50) or fall back to copy.
--
-- scope must be 'license' or 'privacy:<facet>' (e.g. 'privacy:profile').
-- country is an ISO-3166 alpha-2 (e.g. 'MX'); pass NULL to mean "global"
-- (sum all rows). key is the option being asked about (license string or
-- visibility level).
CREATE OR REPLACE FUNCTION public.peer_norm_pct(
  p_scope   text,
  p_country text,
  p_key     text
)
RETURNS TABLE (pct numeric, n bigint, total bigint)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_country text := upper(NULLIF(trim(p_country), ''));
  v_facet   text;
  v_n       bigint := 0;
  v_total   bigint := 0;
BEGIN
  -- Columns are qualified: the OUT parameter `n` would otherwise make every
  -- bare `n` ambiguous (42702) and the function fail on each call.
  IF p_scope = 'license' THEN
    SELECT COALESCE(SUM(ln.n) FILTER (WHERE ln.license = p_key), 0),
           COALESCE(SUM(ln.n), 0)
      INTO v_n, v_total
      FROM public.license_norm ln
     WHERE v_country IS NULL OR ln.country_code = v_country;
  ELSIF p_scope LIKE 'privacy:%' THEN
    v_facet := substr(p_scope, 9);
    SELECT COALESCE(SUM(pn.n) FILTER (WHERE pn.visibility = p_key), 0),
           COALESCE(SUM(pn.n), 0)
      INTO v_n, v_total
      FROM public.privacy_norm pn
     WHERE pn.facet = v_facet
       AND (v_country IS NULL OR pn.country_code = v_country);
  ELSE
    RETURN QUERY SELECT 0::numeric, 0::bigint, 0::bigint;
    RETURN;
  END IF;

  IF v_total = 0 THEN
    RETURN QUERY SELECT 0::numeric, 0::bigint, 0::bigint;
  ELSE
    RETURN QUERY SELECT
      ROUND((v_n::numeric / v_total::numeric) * 100, 1),
      v_n,
      v_total;
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.peer_norm_pct(text, text, text)
  TO anon, authenticated;

-- Weekly refresh (Mondays 06:00 UTC). Idempotent — unschedule first.
SELECT cron.unschedule('refresh-norms-weekly')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refresh-norms-weekly');
SELECT cron.schedule('refresh-norms-weekly', '0 6 * * 1',
  $$REFRESH MATERIALIZED VIEW public.license_norm;
    REFRESH MATERIALIZED VIEW public.privacy_norm;$$);


-- =====================================================================
-- M01-traits — curated field marks per taxon (issue #736)
--
-- Powers the "¿Por qué?" panel under cascade results: 3-5 short, expert-
-- curated marks that let an observer self-verify the AI ID against the
-- photo. Per-language because Spanish + English readers see different
-- mnemonic phrases (e.g. "orejas desnudas" vs "naked ears").
--
-- Read: public (anon + authenticated). It's a field-guide layer.
-- Write: service_role only — privileged edits flow through M24 admin EF
--        once the editor UI lands. v1 seeds via taxon-traits-seed.sql.
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.taxon_traits (
  taxon_id        uuid NOT NULL REFERENCES public.taxa(id) ON DELETE CASCADE,
  lang            text NOT NULL CHECK (lang IN ('en', 'es')),
  trait_marks     text[] NOT NULL,
  source_url      text,
  updated_by      uuid REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (taxon_id, lang)
);

ALTER TABLE public.taxon_traits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS taxon_traits_read ON public.taxon_traits;
CREATE POLICY taxon_traits_read ON public.taxon_traits
  FOR SELECT USING (true);

GRANT SELECT ON public.taxon_traits TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.taxon_traits TO service_role;

CREATE INDEX IF NOT EXISTS idx_taxon_traits_lang
  ON public.taxon_traits(lang, taxon_id);

COMMENT ON TABLE public.taxon_traits IS
  'Curated field marks per taxon, surfaced in the "Why this species?" panel under AI cascade results (issue #736). One row per (taxon_id, lang). Read-public, expert-write only.';
-- M22-range — taxon range index (issue #742)
-- =====================================================================
-- Polite "outlier alert" at submit time: when the user's location is far
-- from the known range for the cascaded taxon, surface a soft modal
-- (NEVER blocks submission). Three outcomes:
--   • Real range extension → user confirms, obs.is_range_extension=true
--     and the obs lands on the M22 community-validation queue with
--     priority.
--   • Mis-ID / escapee → user reconsiders before submit.
--   • Reasonable distance (< threshold) → no modal at all.
--
-- v1 source = Rastrum's own research-grade observations (the same Option
-- A choice as falta-dex). v1.1 will replace `source = 'rastrum_proxy'`
-- rows with a curated GBIF ETL.
CREATE TABLE IF NOT EXISTS public.taxon_range_index (
  taxon_id     uuid PRIMARY KEY REFERENCES public.taxa(id) ON DELETE CASCADE,
  geom         geography(MultiPolygon, 4326) NOT NULL,
  source       text NOT NULL,            -- 'gbif' | 'rastrum_proxy' | 'curated'
  built_at     timestamptz NOT NULL DEFAULT now(),
  n_records    integer NOT NULL DEFAULT 0
);
ALTER TABLE public.taxon_range_index ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_taxon_range_index_geom
  ON public.taxon_range_index USING GIST (geom);

DROP POLICY IF EXISTS taxon_range_read ON public.taxon_range_index;
CREATE POLICY taxon_range_read ON public.taxon_range_index
  FOR SELECT USING (true);

GRANT SELECT ON public.taxon_range_index TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.taxon_range_index TO service_role;

-- Buffered membership check used at submit time. Returns the distance
-- (km) from the obs location to the nearest edge of the known range,
-- or NULL if the taxon has no range data yet (caller must treat NULL
-- as "no signal — don't show modal", not "in range").
CREATE OR REPLACE FUNCTION public.taxon_range_distance_km(
  p_taxon_id uuid,
  p_lat numeric,
  p_lng numeric
) RETURNS numeric
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT (ST_Distance(
            geom,
            ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography
          ) / 1000)::numeric(10,2)
    FROM public.taxon_range_index
   WHERE taxon_id = p_taxon_id;
$$;

REVOKE ALL ON FUNCTION public.taxon_range_distance_km(uuid, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.taxon_range_distance_km(uuid, numeric, numeric)
  TO anon, authenticated;

-- Range-extension flag on observations. When true, the obs is treated
-- as a candidate range extension by M22's validation queue and gets a
-- "Posible extensión de rango" pill on the detail page.
ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS is_range_extension boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_observations_range_extension
  ON public.observations(is_range_extension)
  WHERE is_range_extension = true;

-- ─────────────────────────────────────────────────────────────────────
-- public.refresh_taxon_ranges() — SECURITY DEFINER cron-only worker
-- Recomputes the per-taxon range index from Rastrum research-grade
-- observations in the last 5 years. Threshold: ≥10 obs per taxon.
-- Geometry: ST_ConvexHull over the union of locations, cast to
-- MultiPolygon for typed-column compatibility (a single hull always
-- becomes a 1-element multipolygon). Idempotent on (taxon_id).
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.refresh_taxon_ranges()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inserted integer := 0;
  v_started  timestamptz := now();
BEGIN
  WITH eligible AS (
    SELECT
      o.primary_taxon_id                                            AS taxon_id,
      -- Public rows only, each as its public cell (the point for exact
      -- rows, the grid square for coarsened ones): the index is public, so
      -- the hull says no more than the public points.
      ST_ConvexHull(ST_Collect(public.public_cell(o.obscure_level, o.location)::geometry)) AS hull,
      COUNT(*)::int                                                 AS n_records
      FROM public.observations o
      JOIN public.identifications i
        ON i.observation_id = o.id
       AND i.is_primary
       AND i.is_research_grade
     WHERE o.primary_taxon_id IS NOT NULL
       AND o.sync_status = 'synced'
       AND NOT o.hidden
       AND o.location_public IS NOT NULL
       AND o.observed_at >= now() - interval '5 years'
     GROUP BY o.primary_taxon_id
    HAVING COUNT(*) >= 10
  )
  INSERT INTO public.taxon_range_index AS tri
    (taxon_id, geom, source, built_at, n_records)
  SELECT taxon_id, ST_Multi(hull)::geography(MultiPolygon, 4326), 'rastrum_proxy', now(), n_records
    FROM eligible
   -- A hull of one point or a line (every row at the same spot) is no range.
   WHERE GeometryType(hull) = 'POLYGON'
       ON CONFLICT (taxon_id) DO UPDATE
      SET geom      = EXCLUDED.geom,
          source    = EXCLUDED.source,
          built_at  = EXCLUDED.built_at,
          n_records = EXCLUDED.n_records;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  -- A full rebuild of this source: a taxon that no longer qualifies (or
  -- whose rows stopped being public) loses its old hull.
  DELETE FROM public.taxon_range_index
   WHERE source = 'rastrum_proxy' AND built_at < v_started;

  RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_taxon_ranges() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.refresh_taxon_ranges() TO service_role;

-- ── Chat entity cards (M01 chat improvements, 2026-05-09) ──
-- Read-only functions returning EntityCard-shaped JSONB. Every function
-- is SECURITY INVOKER; the existing RLS policies enforce visibility.

DROP FUNCTION IF EXISTS public.chat_obs_card(uuid);
CREATE FUNCTION public.chat_obs_card(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_own_lat double precision;
  v_own_lng double precision;
  v_card    jsonb;
BEGIN
  -- Owner-precise coords come from a SECURITY DEFINER helper that only
  -- signed-in roles may execute. A signed-out caller is never the owner, so
  -- it gets the public card. plpgsql plans the call only on this branch; in
  -- a plain SQL function the executor checks EXECUTE even when the join is
  -- never reached, and anon's card failed with "permission denied".
  IF has_function_privilege('public.get_own_observation_locations(uuid[])', 'EXECUTE') THEN
    SELECT own.lat, own.lng INTO v_own_lat, v_own_lng
    FROM public.get_own_observation_locations(ARRAY[p_id]) own;
  END IF;

  WITH o AS (
    SELECT
      o.id, o.observer_id, o.observed_at,
      o.primary_taxon_id, o.obscure_level,
      -- 2026-06 audit F1: SECURITY INVOKER + column-level grants — the
      -- precise `location` column is no longer readable here. Owner-precise
      -- coords come from the SECURITY DEFINER helper above.
      o.location_public,
      o.state_province, o.notes,
      COALESCE(i.is_research_grade, false) AS is_research_grade,
      t.scientific_name, t.common_name_es, t.common_name_en,
      t.kingdom, t.family
    FROM public.observations o
    LEFT JOIN public.taxa t ON t.id = o.primary_taxon_id
    LEFT JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary = true
    WHERE o.id = p_id
  )
  SELECT CASE WHEN o.id IS NULL THEN NULL ELSE jsonb_build_object(
    'kind',          'observation',
    'id',            o.id::text,
    'label',         coalesce(o.scientific_name, '—')
                     || ' · ' || to_char(o.observed_at, 'Mon DD')
                     || coalesce(' · ' || o.state_province, ''),
    'summary_text',
      'Observation of ' || coalesce(o.scientific_name, 'unknown taxon')
      || coalesce(' (' || o.common_name_en || ')', '')
      || ' on ' || to_char(o.observed_at, 'YYYY-MM-DD')
      || coalesce(' in ' || o.state_province, '')
      || CASE WHEN o.is_research_grade THEN '. Research grade.' ELSE '. Needs review.' END
      || coalesce(' Observer notes: ' || left(o.notes, 240), ''),
    'fields',        jsonb_build_object(
      'scientific_name', o.scientific_name,
      'common_name_en',  o.common_name_en,
      'common_name_es',  o.common_name_es,
      'kingdom',         o.kingdom,
      'family',          o.family,
      'observed_at',     o.observed_at,
      'state_province',  o.state_province,
      'is_research_grade', o.is_research_grade,
      'obscure_level',   o.obscure_level,
      'lat', COALESCE(v_own_lat, ST_Y(o.location_public::geometry)),
      'lng', COALESCE(v_own_lng, ST_X(o.location_public::geometry)),
      'coords_obscured', (auth.uid() IS DISTINCT FROM o.observer_id AND o.obscure_level <> 'none')
    ),
    'suggested_questions', jsonb_build_array(
      'Why is this ' || CASE WHEN o.is_research_grade THEN 'research grade' ELSE 'needs review' END || '?',
      'What other observations of this species are nearby?',
      'Tell me about ' || coalesce(o.scientific_name, 'this species') || '.'
    ),
    'related',       jsonb_build_object(
      'primary_taxon_id', o.primary_taxon_id::text,
      'observer_id',      o.observer_id::text
    )
  ) END
  INTO v_card
  FROM o;
  RETURN v_card;
END;
$$;

DROP FUNCTION IF EXISTS public.chat_species_card(text);
CREATE FUNCTION public.chat_species_card(p_query text)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  WITH t AS (
    SELECT id, scientific_name, canonical_name, common_name_es, common_name_en,
           kingdom, family, nom059_status, cites_appendix, iucn_category, is_endemic_mexico,
           description_es, description_en, obscure_level
    FROM public.taxa
    WHERE id::text = p_query
       OR canonical_name ILIKE p_query
       OR scientific_name ILIKE p_query
    ORDER BY canonical_name
    LIMIT 1
  )
  SELECT CASE WHEN t.id IS NULL THEN NULL ELSE jsonb_build_object(
    'kind',          'species',
    'id',            t.id::text,
    'label',         t.scientific_name,
    'summary_text',
      coalesce(t.scientific_name, '')
      || coalesce(' (' || t.common_name_en || ')', '')
      || ' — ' || coalesce(t.kingdom, '?') || ' / ' || coalesce(t.family, '?')
      || coalesce('. NOM-059: ' || t.nom059_status, '')
      || coalesce('. CITES: ' || t.cites_appendix, '')
      || coalesce('. IUCN: ' || t.iucn_category, '')
      || coalesce('. ' || left(t.description_en, 240), ''),
    'fields',        jsonb_build_object(
      'scientific_name',     t.scientific_name,
      'common_name_en',      t.common_name_en,
      'common_name_es',      t.common_name_es,
      'kingdom',             t.kingdom,
      'family',              t.family,
      'nom059_status',       t.nom059_status,
      'cites_appendix',      t.cites_appendix,
      'iucn_category',       t.iucn_category,
      'is_endemic_mexico',   t.is_endemic_mexico,
      'obscure_level',       t.obscure_level
    ),
    'suggested_questions', jsonb_build_array(
      'Where in Mexico is ' || t.scientific_name || ' typically observed?',
      'What does NOM-059 ' || coalesce(t.nom059_status, 'status') || ' mean?',
      'Show me recent observations of this species.'
    ),
    'related',       jsonb_build_object(
      'primary_taxon_id', t.id::text
    )
  ) END
  FROM t;
$$;

DROP FUNCTION IF EXISTS public.chat_project_card(text);
CREATE FUNCTION public.chat_project_card(p_query text)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  WITH p AS (
    SELECT id, slug, name, name_es, description, description_es,
           visibility, owner_user_id, area_km2
    FROM public.projects_with_geojson
    WHERE id::text = p_query OR slug = p_query
    LIMIT 1
  ),
  c AS (
    SELECT count(*)::int AS obs_count
    FROM public.observations o, p
    WHERE o.project_id = p.id
  )
  SELECT CASE WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object(
    'kind',          'project',
    'id',            p.id::text,
    'label',         coalesce(p.name, p.slug),
    'summary_text',
      'Project "' || coalesce(p.name, p.slug) || '"'
      || coalesce(' — ' || left(p.description, 240), '')
      || '. Visibility: ' || p.visibility
      || coalesce('. Approx ' || round(p.area_km2)::text || ' km².', '')
      || ' ' || c.obs_count || ' observations.',
    'fields',        jsonb_build_object(
      'slug',         p.slug,
      'name',         p.name,
      'name_es',      p.name_es,
      'description',    p.description,
      'description_es', p.description_es,
      'visibility',   p.visibility,
      'area_km2',     p.area_km2,
      'obs_count',    c.obs_count
    ),
    'suggested_questions', jsonb_build_array(
      'Which species are most common in this project?',
      'How many observations were added in the last 30 days?',
      'List the camera stations in this project.'
    ),
    'related',       jsonb_build_object(
      'project_id', p.id::text
    )
  ) END
  FROM p, c;
$$;

DROP FUNCTION IF EXISTS public.chat_camera_station_card(uuid);
CREATE FUNCTION public.chat_camera_station_card(p_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  WITH s AS (
    SELECT cs.id, cs.project_id, cs.station_key, cs.name, cs.habitat,
           cs.camera_model, cs.notes, cs.coords,
           p.name AS project_name, p.slug AS project_slug
    FROM public.camera_stations cs
    LEFT JOIN public.projects p ON p.id = cs.project_id
    WHERE cs.id = p_id
  ),
  pn AS (
    SELECT coalesce(public.station_trap_nights(s.id), 0) AS trap_nights
    FROM s
  )
  SELECT CASE WHEN s.id IS NULL THEN NULL ELSE jsonb_build_object(
    'kind',          'camera_station',
    'id',            s.id::text,
    'label',         coalesce(s.name, s.station_key),
    'summary_text',
      'Camera station ' || s.station_key
      || coalesce(' (' || s.name || ')', '')
      || coalesce(' in project "' || s.project_name || '"', '')
      || coalesce(', habitat: ' || s.habitat, '')
      || coalesce(', camera: ' || s.camera_model, '')
      || '. Trap-nights to date: ' || pn.trap_nights || '.',
    'fields',        jsonb_build_object(
      'station_key',  s.station_key,
      'name',         s.name,
      'habitat',      s.habitat,
      'camera_model', s.camera_model,
      'project_slug', s.project_slug,
      'trap_nights',  pn.trap_nights,
      'lat',          ST_Y(s.coords::geometry),
      'lng',          ST_X(s.coords::geometry)
    ),
    'suggested_questions', jsonb_build_array(
      'Which species have been detected at this station?',
      'What is the detection rate per 100 trap-nights?',
      'How long has this station been deployed?'
    ),
    'related',       jsonb_build_object(
      'project_id', s.project_id::text
    )
  ) END
  FROM s, pn;
$$;

DROP FUNCTION IF EXISTS public.chat_observer_card(uuid);
CREATE FUNCTION public.chat_observer_card(p_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  WITH u AS (
    SELECT id, username, display_name, avatar_url, country_code,
           is_expert, expert_taxa,
           observation_count, species_count, obs_count_30d,
           last_observation_at, joined_at, karma_total
    FROM public.community_observers
    WHERE id = p_id
  )
  SELECT CASE WHEN u.id IS NULL THEN NULL ELSE jsonb_build_object(
    'kind',          'observer',
    'id',            u.id::text,
    'label',         coalesce(u.display_name, u.username),
    'thumbnail',     u.avatar_url,
    'summary_text',
      coalesce(u.display_name, u.username)
      || coalesce(' (@' || u.username || ')', '')
      || coalesce(' from ' || u.country_code, '')
      || '. ' || u.observation_count || ' observations, '
      || u.species_count || ' species, '
      || u.karma_total || ' karma.'
      || CASE WHEN u.is_expert THEN ' Expert.' ELSE '' END,
    'fields',        jsonb_build_object(
      'username',          u.username,
      'display_name',      u.display_name,
      'country_code',      u.country_code,
      'is_expert',         u.is_expert,
      'observation_count', u.observation_count,
      'species_count',     u.species_count,
      'obs_count_30d',     u.obs_count_30d,
      'karma_total',       u.karma_total
    ),
    'suggested_questions', jsonb_build_array(
      'What species does ' || coalesce(u.display_name, u.username) || ' observe most?',
      'When were they most active?',
      'What region do they observe in?'
    ),
    'related',       jsonb_build_object(
      'observer_id', u.id::text
    )
  ) END
  FROM u;
$$;

DROP FUNCTION IF EXISTS public.chat_self_profile_card(uuid);
CREATE FUNCTION public.chat_self_profile_card(p_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  -- preferred_lang and observer_license are not public columns: they come
  -- from get_my_profile(), which only ever returns the caller's own row.
  WITH u AS (
    SELECT pub.id, pub.username, pub.display_name, pub.bio, pub.avatar_url, me.preferred_lang,
           pub.is_expert, pub.expert_taxa, me.observer_license,
           pub.observation_count, pub.country_code, pub.region_primary,
           pub.karma_total, pub.joined_at, pub.last_observation_at
    FROM public.users pub
    JOIN public.get_my_profile() me ON me.id = pub.id
    WHERE pub.id = p_id
  )
  SELECT CASE WHEN u.id IS NULL THEN NULL ELSE jsonb_build_object(
    'kind',          'self_profile',
    'id',            u.id::text,
    'label',         coalesce(u.display_name, u.username, 'You'),
    'thumbnail',     u.avatar_url,
    'summary_text',
      'Your profile: ' || coalesce(u.display_name, u.username)
      || coalesce(', based in ' || u.country_code, '')
      || '. ' || u.observation_count || ' observations, '
      || u.karma_total || ' karma.'
      || coalesce(' Bio: ' || left(u.bio, 200), '')
      || ' Preferred language: ' || coalesce(u.preferred_lang, 'en') || '.',
    'fields',        jsonb_build_object(
      'username',           u.username,
      'display_name',       u.display_name,
      'preferred_lang',     u.preferred_lang,
      'country_code',       u.country_code,
      'region_primary',     u.region_primary,
      'is_expert',          u.is_expert,
      'expert_taxa',        u.expert_taxa,
      'observer_license',   u.observer_license,
      'observation_count',  u.observation_count,
      'karma_total',        u.karma_total
    ),
    'suggested_questions', jsonb_build_array(
      'How is my karma calculated?',
      'What badges am I close to earning?',
      'Show my last 10 observations.'
    ),
    'related',       jsonb_build_object(
      'observer_id', u.id::text
    )
  ) END
  FROM u;
$$;

-- Location card: built only from the public places catalogue (name, type,
-- region, aggregate counts). No geometry and no user columns, so nothing
-- here can place a sensitive observation. Takes the slug (what the picker,
-- chat_find_location and ?attach=location:<slug> pass) or the uuid as text;
-- a non-uuid string simply matches no id, so there is no cast to fail.
DROP FUNCTION IF EXISTS public.chat_location_card(text);
CREATE FUNCTION public.chat_location_card(p_id text)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  WITH l AS (
    SELECT id, slug, name, name_local, place_type, country_code, state_province,
           description, obs_count, species_count, observer_count,
           first_obs_at, last_obs_at
    FROM public.places
    WHERE slug = p_id OR id::text = p_id
    ORDER BY (slug = p_id) DESC
    LIMIT 1
  )
  SELECT jsonb_build_object(
    'kind',          'location',
    'id',            l.slug,
    'label',         l.name,
    'summary_text',
      'Place "' || l.name || '"'
      || ' (' || replace(l.place_type, '_', ' ') || ')'
      || coalesce(', ' || nullif(concat_ws(', ', l.state_province, l.country_code), ''), '')
      || coalesce(' — ' || left(l.description, 240), '')
      || '. ' || l.obs_count || ' observations of '
      || l.species_count || ' species by '
      || l.observer_count || ' observers.',
    'fields',        jsonb_build_object(
      'slug',           l.slug,
      'name',           l.name,
      'name_local',     l.name_local,
      'place_type',     l.place_type,
      'country_code',   l.country_code,
      'state_province', l.state_province,
      'obs_count',      l.obs_count,
      'species_count',  l.species_count,
      'observer_count', l.observer_count,
      'first_obs_at',   l.first_obs_at,
      'last_obs_at',    l.last_obs_at
    ),
    -- Answerable from the card itself: no chat tool filters observations
    -- by place yet.
    'suggested_questions', jsonb_build_array(
      'How many species have been recorded here, and by how many observers?',
      'When were the first and the latest observations here?',
      'What kind of place is this, and where is it?'
    ),
    'related',       jsonb_build_object(
      'location_id', l.id::text
    )
  )
  FROM l;
$$;

-- Dispatcher: routes by kind. Returns NULL for unknown kinds so callers
-- can treat that as 'entity not found'.
DROP FUNCTION IF EXISTS public.chat_entity_card(text, text);
CREATE FUNCTION public.chat_entity_card(p_kind text, p_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_uuid uuid;
BEGIN
  IF p_kind IN ('observation','camera_station','observer','self_profile') THEN
    BEGIN
      v_uuid := p_id::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RETURN NULL;
    END;
  END IF;

  RETURN CASE p_kind
    WHEN 'observation'    THEN public.chat_obs_card(v_uuid)
    WHEN 'species'        THEN public.chat_species_card(p_id)
    WHEN 'project'        THEN public.chat_project_card(p_id)
    WHEN 'camera_station' THEN public.chat_camera_station_card(v_uuid)
    WHEN 'observer'       THEN public.chat_observer_card(v_uuid)
    WHEN 'self_profile'   THEN public.chat_self_profile_card(v_uuid)
    WHEN 'location'       THEN public.chat_location_card(p_id)
    ELSE NULL
  END;
END;
$$;

-- Signed-in only. `FROM PUBLIC` alone leaves the explicit anon grant that a
-- Supabase default ACL can add to new functions; production has none, so
-- anon is revoked explicitly to keep a fresh build the same. Asserted in
-- tests/sql/chat.sql.
REVOKE EXECUTE ON FUNCTION public.chat_obs_card(uuid)            FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_species_card(text)        FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_project_card(text)        FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_camera_station_card(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_observer_card(uuid)       FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_self_profile_card(uuid)   FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_location_card(text)       FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_entity_card(text, text)   FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.chat_obs_card(uuid)             TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_species_card(text)         TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_project_card(text)         TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_camera_station_card(uuid)  TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_observer_card(uuid)        TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_self_profile_card(uuid)    TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_location_card(text)        TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_entity_card(text, text)    TO authenticated;

-- ── Chat tools — read-only search/list functions (M01 chat improvements) ──
-- Each function wraps one filtered query against existing tables/views.
-- SECURITY INVOKER + RLS enforces visibility; no row exposure beyond what
-- the caller already had via direct SELECT.

DROP FUNCTION IF EXISTS public.chat_find_observations(jsonb, int);
CREATE FUNCTION public.chat_find_observations(p_filters jsonb, p_limit int DEFAULT 10)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_owner_self    boolean := coalesce((p_filters ->> 'owner') = 'me', false);
  v_taxon_id      uuid    := nullif(p_filters ->> 'primary_taxon_id', '')::uuid;
  v_project_id    uuid    := nullif(p_filters ->> 'project_id', '')::uuid;
  v_near_obs      uuid    := nullif(p_filters ->> 'near_observation_id', '')::uuid;
  v_radius_km     numeric := coalesce((p_filters ->> 'radius_km')::numeric, 50);
  v_research_only boolean := coalesce((p_filters ->> 'research_grade')::boolean, false);
BEGIN
  RETURN coalesce((
    SELECT jsonb_agg(row_card)
    FROM (
      SELECT jsonb_build_object(
        'id',                o.id::text,
        'scientific_name',   t.scientific_name,
        'common_name_en',    t.common_name_en,
        'observed_at',       o.observed_at,
        'state_province',    o.state_province,
        'is_research_grade', COALESCE(i.is_research_grade, false)
      ) AS row_card
      FROM public.observations o
      LEFT JOIN public.taxa t ON t.id = o.primary_taxon_id
      LEFT JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary = true
      LEFT JOIN public.observations near ON near.id = v_near_obs
      WHERE (NOT v_owner_self    OR o.observer_id = auth.uid())
        AND (v_taxon_id    IS NULL OR o.primary_taxon_id = v_taxon_id)
        AND (v_project_id  IS NULL OR o.project_id      = v_project_id)
        -- 2026-06 audit F1: location_public — SECURITY INVOKER, see chat_obs_card.
        AND (v_near_obs    IS NULL OR ST_DWithin(o.location_public, near.location_public, v_radius_km * 1000))
        AND (NOT v_research_only OR COALESCE(i.is_research_grade, false) = true)
      ORDER BY o.observed_at DESC
      LIMIT greatest(1, least(p_limit, 50))
    ) sub
  ), '[]'::jsonb);
END;
$$;

DROP FUNCTION IF EXISTS public.chat_find_species(text, int);
CREATE FUNCTION public.chat_find_species(p_query text, p_limit int DEFAULT 10)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(row_card), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id',                t.id::text,
      'scientific_name',   t.scientific_name,
      'common_name_en',    t.common_name_en,
      'common_name_es',    t.common_name_es,
      'kingdom',           t.kingdom,
      'family',            t.family
    ) AS row_card
    FROM public.taxa t
    WHERE t.canonical_name    ILIKE ('%' || p_query || '%')
       OR t.scientific_name   ILIKE ('%' || p_query || '%')
       OR t.common_name_en    ILIKE ('%' || p_query || '%')
       OR t.common_name_es    ILIKE ('%' || p_query || '%')
    ORDER BY (t.scientific_name = p_query) DESC, t.canonical_name
    LIMIT greatest(1, least(p_limit, 50))
  ) sub;
$$;

DROP FUNCTION IF EXISTS public.chat_find_projects(text, int);
CREATE FUNCTION public.chat_find_projects(p_query text, p_limit int DEFAULT 10)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(row_card), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id',     p.id::text,
      'slug',   p.slug,
      'name',   p.name,
      'name_es', p.name_es
    ) AS row_card
    FROM public.projects_with_geojson p
    WHERE p.name    ILIKE ('%' || p_query || '%')
       OR p.name_es ILIKE ('%' || p_query || '%')
       OR p.slug    ILIKE ('%' || p_query || '%')
    ORDER BY p.name
    LIMIT greatest(1, least(p_limit, 50))
  ) sub;
$$;

DROP FUNCTION IF EXISTS public.chat_find_camera_stations(uuid, int);
CREATE FUNCTION public.chat_find_camera_stations(p_project_id uuid, p_limit int DEFAULT 20)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(row_card), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id',          cs.id::text,
      'station_key', cs.station_key,
      'name',        cs.name,
      'habitat',     cs.habitat
    ) AS row_card
    FROM public.camera_stations cs
    WHERE cs.project_id = p_project_id
    ORDER BY cs.station_key
    LIMIT greatest(1, least(p_limit, 50))
  ) sub;
$$;

DROP FUNCTION IF EXISTS public.chat_find_observers(text, int);
CREATE FUNCTION public.chat_find_observers(p_query text, p_limit int DEFAULT 10)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(row_card), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id',           u.id::text,
      'username',     u.username,
      'display_name', u.display_name,
      'is_expert',    u.is_expert
    ) AS row_card
    FROM public.community_observers u
    WHERE u.username     ILIKE ('%' || p_query || '%')
       OR u.display_name ILIKE ('%' || p_query || '%')
    ORDER BY u.observation_count DESC
    LIMIT greatest(1, least(p_limit, 50))
  ) sub;
$$;

-- Signed-in only, like the cards above. chat_find_location below is the
-- deliberate anon exception; a location *card* still goes through
-- chat_entity_card and is signed-in only.
REVOKE EXECUTE ON FUNCTION public.chat_find_observations(jsonb, int)        FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_find_species(text, int)              FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_find_projects(text, int)             FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_find_camera_stations(uuid, int)      FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.chat_find_observers(text, int)            FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.chat_find_observations(jsonb, int)         TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_find_species(text, int)               TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_find_projects(text, int)              TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_find_camera_stations(uuid, int)       TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_find_observers(text, int)             TO authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- Locations first-class (#914) — chat_find_location RPC
-- ═══════════════════════════════════════════════════════════════════════════
-- The places table is defined upstream at line ~7289 (WDPA-flavoured design:
-- obs_count / species_count / observer_count, with country_code +
-- state_province + first/last_obs_at). A second CREATE TABLE block lived
-- here for #914's chat-locations work, but IF NOT EXISTS made it a silent
-- no-op against the older table — and every production consumer
-- (PlacesNearby, ExplorePlacesView, PlaceDetailView, places/compare) was
-- already using the WDPA column names. Reconciled in #1025: the chat
-- variant is deleted, the RPC returns obs_count directly (no alias).

DROP FUNCTION IF EXISTS public.chat_find_location(text, int);
CREATE FUNCTION public.chat_find_location(p_query text, p_limit int DEFAULT 5)
RETURNS TABLE (id uuid, slug text, name text, place_type text, obs_count int)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT id, slug, name, place_type, obs_count
  FROM public.places
  WHERE name ILIKE '%' || p_query || '%'
     OR slug ILIKE '%' || p_query || '%'
  ORDER BY obs_count DESC
  LIMIT p_limit;
$$;
REVOKE EXECUTE ON FUNCTION public.chat_find_location(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.chat_find_location(text, int) TO authenticated, anon;

-- ═══════════════════════════════════════════════════════════════════════════
-- Security Advisor remediation — 2026-05-08
-- ═══════════════════════════════════════════════════════════════════════════
-- Closes the critical + warning findings from the Supabase Database Advisor:
--
--   1. SECURITY DEFINER views (17) — flipped to security_invoker so RLS on
--      underlying tables is honoured at the caller's perspective. The views'
--      existing privacy gates (`can_see_facet()`, `hide_from_leaderboards`)
--      keep doing their job; flipping just adds RLS as a second line of
--      defence and stops the underlying-table-bypass class.
--   2. PUBLIC role EXECUTE on user-defined SECURITY DEFINER functions —
--      revoked surgically (definer-only, not all functions, so PostGIS /
--      pgcrypto / etc. stay PUBLIC-callable). `authenticated` keeps the
--      grant it got when the function was created. Net effect: every
--      definer function now requires an explicit role grant — anon can't
--      escalate via the "PUBLIC default ACL" path.
--   3. Function search_path — every public-schema function gets
--      `search_path = public, extensions, pg_temp` so opclasses /
--      operators from extensions resolve cleanly and a malicious schema
--      ahead of public can't shadow built-ins.
--   4. pg_trgm extension moved out of `public` into `extensions` schema.
--      pg_net keeps its own `net` schema (extension home is cosmetic).
--      PostGIS stays in public — moving post-install is high-risk for
--      negligible payoff.
--
-- Storage `media` bucket listing restriction is deliberately deferred to a
-- follow-up because R2 is the primary path; verifying Supabase Storage's
-- public-read flow under tightened RLS warrants its own dedicated PR.
-- Track at https://github.com/ArtemioPadilla/rastrum/issues (TBD).
--
-- Auth → Leaked Password Protection is a Dashboard toggle (no SQL).

-- ─────────────────────────────────────────────────────────────────────────
-- 1. Flip 17 views to security_invoker = true
-- ─────────────────────────────────────────────────────────────────────────
-- ALTER VIEW … SET (security_invoker = true) is PG15+. Idempotent — replays
-- of make db-apply are no-ops once the option is set.
ALTER VIEW public.community_observers                SET (security_invoker = true);
ALTER VIEW public.community_observers_with_centroid  SET (security_invoker = true);
ALTER VIEW public.featured_species_current           SET (security_invoker = true);
ALTER VIEW public.moderator_trust_scores             SET (security_invoker = true);
ALTER VIEW public.profile_activity_feed              SET (security_invoker = true);
ALTER VIEW public.profile_badges_visible             SET (security_invoker = true);
ALTER VIEW public.profile_calendar_buckets           SET (security_invoker = true);
ALTER VIEW public.profile_karma                      SET (security_invoker = true);
ALTER VIEW public.profile_observation_pins           SET (security_invoker = true);
ALTER VIEW public.profile_pokedex                    SET (security_invoker = true);
ALTER VIEW public.profile_stats_counts               SET (security_invoker = true);
ALTER VIEW public.profile_taxonomic_donut            SET (security_invoker = true);
ALTER VIEW public.profile_top_species                SET (security_invoker = true);
ALTER VIEW public.profile_validation_reputation      SET (security_invoker = true);
ALTER VIEW public.taxa_thumbnails                    SET (security_invoker = true);
ALTER VIEW public.user_expertise_regional            SET (security_invoker = true);
ALTER VIEW public.validation_queue                   SET (security_invoker = true);

-- ─────────────────────────────────────────────────────────────────────────
-- 2. Revoke EXECUTE from PUBLIC on user-defined SECURITY DEFINER functions
-- ─────────────────────────────────────────────────────────────────────────
-- Postgres' default ACL grants EXECUTE on new functions to PUBLIC, which is
-- why ~50 trigger / internal helpers showed up as "Public Can Execute
-- SECURITY DEFINER Function" in the advisor. `authenticated`, a distinct
-- role from PUBLIC, keeps the grant it got when the function was created.
--
-- Surgical: we only revoke from SECURITY DEFINER functions, not all
-- functions. PostGIS, pgcrypto, and other extension-provided functions
-- live in `public` and are PUBLIC-callable by design — sweeping them up
-- in a blanket REVOKE would break anon's ability to read views that call
-- `ST_AsGeoJSON`, `gen_random_uuid`, etc. through PostgREST.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.proname,
           pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef = true
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format(
      'REVOKE EXECUTE ON FUNCTION public.%I(%s) FROM PUBLIC',
      r.proname, r.args
    );
  END LOOP;
END
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- 3. Move pg_trgm to the extensions schema
-- ─────────────────────────────────────────────────────────────────────────
-- pg_net intentionally untouched: its functions live in a self-managed
-- `net` schema regardless of where the extension is installed, so the
-- advisor "Extension in Public" warning for pg_net is cosmetic and moving
-- it adds no security value while risking noise in net._http_response
-- joins. PostGIS likewise stays in public (post-install moves are
-- industry-known anti-patterns; the geometry/geography column-type
-- references would all need rewriting).
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm' AND n.nspname = 'public'
  ) THEN
    EXECUTE 'ALTER EXTENSION pg_trgm SET SCHEMA extensions';
  END IF;
END
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- 4. Pin search_path on every public function that doesn't already have one
-- ─────────────────────────────────────────────────────────────────────────
-- Includes `extensions` so pg_trgm's `similarity()`, `%` operator, and the
-- gin_trgm_ops opclass keep resolving from inside function bodies after
-- the schema move above. Idempotent — only ALTERs functions whose
-- proconfig doesn't already include a search_path entry.
-- Extension-owned functions (PostGIS, pg_trgm, etc.) are owned by the
-- extension's role on hosted Supabase, NOT by the role running the apply.
-- ALTER FUNCTION on a function you don't own raises "must be owner of
-- function …" — exactly the failure that broke the post-merge db-apply
-- run for PR #828. Skip them via pg_depend (deptype 'e' = extension).
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT n.nspname,
           p.proname,
           pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind IN ('f', 'p')  -- regular functions + procedures (not aggregates)
      AND NOT EXISTS (
        SELECT 1
        FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS c
        WHERE c LIKE 'search_path=%'
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format(
      'ALTER FUNCTION public.%I(%s) SET search_path = public, extensions, pg_temp',
      r.proname, r.args
    );
  END LOOP;
END
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- Phase 2 (#834): restrict cron-only SECURITY DEFINER functions
-- ─────────────────────────────────────────────────────────────────────────
-- prune_old_notifications is a cron-only entry point (see cron-schedules.sql
-- 'prune_old_notifications' job). It is never called via supabase.rpc() from
-- the front-end. Restrict to service_role; revoke the authenticated grant
-- that default privileges give every new function.
--
-- Trigger functions (RETURNS trigger) are intentionally excluded: Postgres
-- prevents direct rpc() calls to trigger-returning functions regardless of
-- ACLs, so their default grant is cosmetically imperfect but safe.
-- Per-function grants on them would be defensive noise.
REVOKE EXECUTE ON FUNCTION public.prune_old_notifications() FROM authenticated;
GRANT  EXECUTE ON FUNCTION public.prune_old_notifications() TO service_role;

-- merge_user_accounts() rewrites any two users' data and trusts its p_actor
-- argument, so only the admin dispatcher (service_role) may call it.
REVOKE EXECUTE ON FUNCTION public.merge_user_accounts(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.merge_user_accounts(uuid, uuid, uuid, text) TO service_role;

-- recheck_pending_research_grade() is the daily research-grade catch-up
-- (cron-only).
REVOKE EXECUTE ON FUNCTION public.recheck_pending_research_grade() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recheck_pending_research_grade() TO service_role;

-- ─────────────────────────────────────────────────────────────────────────
-- 6. PostGIS spatial_ref_sys — enable RLS with a permissive read policy
-- ─────────────────────────────────────────────────────────────────────────
-- Advisor flags `public.spatial_ref_sys` as a public-exposed table without
-- RLS. The data is non-sensitive SRID/projection metadata (same on every
-- PostGIS install), but our "every public table has RLS" invariant should
-- be uniform across the schema rather than carve-outs.
--
-- The table is PostGIS-owned; the apply role may or may not be able to
-- ALTER it. The DO blocks swallow insufficient_privilege so the apply
-- doesn't fail — in that case the advisor entry persists and the
-- operator falls back to dashboard-level acceptance.
DO $$
BEGIN
  ALTER TABLE public.spatial_ref_sys ENABLE ROW LEVEL SECURITY;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'spatial_ref_sys is owned by a higher role; skipping RLS toggle. Mark advisor entry accepted in dashboard.';
END
$$;

DROP POLICY IF EXISTS spatial_ref_sys_world_read ON public.spatial_ref_sys;
DO $$
BEGIN
  CREATE POLICY spatial_ref_sys_world_read ON public.spatial_ref_sys
    FOR SELECT USING (true);
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'apply role cannot CREATE POLICY on spatial_ref_sys; advisor entry will persist.';
END
$$;

-- ─────────────────────────────────────────────────────────────────────
-- #812 — count_distinct_observed_species() RPC
-- Returns distinct primary_taxon_id count from public observations.
-- STABLE (no side effects), SECURITY INVOKER, LANGUAGE sql.
-- GRANT to anon and authenticated.
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.count_distinct_observed_species()
  RETURNS integer
  LANGUAGE sql
  STABLE
  SECURITY INVOKER
AS $$
  SELECT COUNT(DISTINCT primary_taxon_id)::integer
  FROM public.observations
  WHERE primary_taxon_id IS NOT NULL
    AND sync_status = 'synced'
    AND obscure_level <> 'private';
$$;

GRANT EXECUTE ON FUNCTION public.count_distinct_observed_species() TO anon, authenticated;

-- #710 — observation suggestions (location + season + not-yet-observed)
-- Returns up to 10 species the viewer could find nearby that they
-- haven't observed yet, ranked by nearby platform activity.
-- =====================================================
-- #798 — after_rain kairos trigger
-- Extends kairos_subscriptions.kind CHECK to include 'after_rain'.
-- Adds weather_snapshots table (geohash5 grid, populated by
-- enrich-environment) and recent_rainfall_12h view.
-- ─────────────────────────────────────────────────────────────────────

-- Extend the kind CHECK constraint (drop + recreate idempotently).
ALTER TABLE public.kairos_subscriptions
  DROP CONSTRAINT IF EXISTS kairos_subscriptions_kind_check;
-- 'day3_nudge' is kairos-fire's record of the one-time day-3 nudge (written
-- with opt_in = false before the push is sent; it is not a subscription).
-- Kept in this one constraint: a later, wider re-add would fail on a second
-- apply once day3_nudge rows exist.
ALTER TABLE public.kairos_subscriptions
  ADD CONSTRAINT kairos_subscriptions_kind_check
  CHECK (kind IN ('golden_hour', 'after_rain', 'migration_window', 'lunar_event', 'day3_nudge'));

-- weather_snapshots: one row per (geohash5, hour-bucket).
-- Populated by enrich-environment; consumed by kairos-fire (after_rain).
CREATE TABLE IF NOT EXISTS public.weather_snapshots (
  id               bigserial PRIMARY KEY,
  geohash5         text        NOT NULL,
  precipitation_mm numeric     NOT NULL DEFAULT 0,
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_weather_snapshots_geohash5_recorded_at
  ON public.weather_snapshots(geohash5, recorded_at DESC);

ALTER TABLE public.weather_snapshots ENABLE ROW LEVEL SECURITY;

-- Only service_role can write snapshots; no direct user access.
GRANT SELECT ON public.weather_snapshots TO service_role;
GRANT INSERT ON public.weather_snapshots TO service_role;

-- recent_rainfall_12h: total precipitation in the last 12 h per geohash5.
-- SECURITY INVOKER so RLS on weather_snapshots applies to the caller.
DROP VIEW IF EXISTS public.recent_rainfall_12h;
CREATE VIEW public.recent_rainfall_12h
  WITH (security_invoker = true) AS
SELECT
  geohash5,
  SUM(precipitation_mm) AS total_mm,
  MAX(recorded_at)      AS latest_at
FROM public.weather_snapshots
WHERE recorded_at >= (now() - INTERVAL '12 hours')
GROUP BY geohash5;

GRANT SELECT ON public.recent_rainfall_12h TO service_role;


-- migration_windows: catalog of seasonal windows when notable taxa migrate.
CREATE TABLE IF NOT EXISTS public.migration_windows (
  id           bigserial   PRIMARY KEY,
  taxon_group  text        NOT NULL,
  start_doy    integer     NOT NULL CHECK (start_doy BETWEEN 1 AND 366),
  end_doy      integer     NOT NULL CHECK (end_doy BETWEEN 1 AND 366),
  region_code  text        NOT NULL,
  body_en      text        NOT NULL,
  body_es      text        NOT NULL,
  source_url   text,
  enabled      boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_migration_windows_region_enabled
  ON public.migration_windows(region_code) WHERE enabled = true;

ALTER TABLE public.migration_windows ENABLE ROW LEVEL SECURITY;

-- Public read for enabled rows (anon/authenticated); writes via service_role only.
DROP POLICY IF EXISTS "migration_windows_public_read" ON public.migration_windows;
CREATE POLICY "migration_windows_public_read" ON public.migration_windows
  FOR SELECT USING (enabled = true);

GRANT SELECT ON public.migration_windows TO anon, authenticated, service_role;

-- Seed 4–8 MX migration windows.
INSERT INTO public.migration_windows
  (taxon_group, start_doy, end_doy, region_code, body_en, body_es, source_url)
VALUES
  -- Monarch butterfly southbound through Michoacán (Sep–Nov: DOY 244–319)
  ('Lepidoptera', 244, 319, 'MX-MIC',
   'Monarch migration underway in Michoacán — watch for mass roosts.',
   'Migración de monarca en Michoacán — busca dormideros masivos.',
   'https://www.learner.org/series/journey-north/monarch-butterfly/'),
  -- Monarch overwintering peak in Oaxaca valleys (Oct–Jan: DOY 274–31)
  ('Lepidoptera', 274, 31, 'MX-OAX',
   'Monarchs overwintering in Oaxaca highland forests.',
   'Monarcas invernando en bosques serranos de Oaxaca.',
   NULL),
  -- Swainson''s Hawk southbound through Veracruz (Sep–Nov: DOY 244–319)
  ('Aves', 244, 319, 'MX-VER',
   'Swainson''s Hawk migration through Veracruz — count raptors from Chichicaxtle ridge.',
   'Migración de gavilán de Swainson por Veracruz — conteo desde Chichicaxtle.',
   'https://hawkcount.org/'),
  -- Olive Ridley sea turtle nesting on Oaxaca coast (Jun–Dec: DOY 152–335)
  ('Reptilia', 152, 335, 'MX-OAX',
   'Olive Ridley nesting season on Oaxaca beaches — low-light observation only.',
   'Temporada de anidación de golfina en playas de Oaxaca — observación con luz tenue.',
   NULL)
ON CONFLICT DO NOTHING;
-- =======================================

-- ====================================================================
-- #852 — daily_challenge_for_user RPC
-- Returns ONE taxon per UTC day per user: region-filtered, rarity<=3,
-- deterministic via md5 seeding so device-refreshes get same result.
-- ====================================================================
CREATE OR REPLACE FUNCTION public.daily_challenge_for_user(p_user_id uuid)
RETURNS TABLE (
  taxon_id        uuid,
  scientific_name text,
  common_name_en  text,
  common_name_es  text,
  kingdom         text,
  rarity_tier     int,
  thumbnail_url   text,
  why             text
)
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_country_code text;
  v_doy          int := EXTRACT(DOY FROM CURRENT_DATE)::int;
BEGIN
  -- SECURITY DEFINER over a caller-supplied id: a signed-in user may only
  -- ask for their own challenge (the result reveals which taxa that user
  -- has observed). service_role has no auth.uid() and is allowed.
  IF auth.uid() IS NOT NULL AND p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'daily_challenge_for_user: only for the calling user'
      USING ERRCODE = '42501';
  END IF;

  SELECT country_code INTO v_country_code
  FROM public.users WHERE id = p_user_id;

  -- Region first: taxa with a public (not fully obscured) synced
  -- observation in a place of the user's country. observations have no
  -- country column; the country comes from the observation's place. If
  -- nothing qualifies there (or the user has no country), any region.
  FOR attempt IN 1..2 LOOP
    RETURN QUERY
    SELECT
      t.id,
      t.scientific_name,
      t.common_name_en,
      t.common_name_es,
      t.kingdom,
      t.rarity_tier,
      (SELECT mf.url FROM public.media_files mf
         JOIN public.observations mo ON mo.id = mf.observation_id
         JOIN public.identifications mi ON mi.observation_id = mo.id AND mi.taxon_id = t.id AND mi.is_primary
         WHERE mf.is_primary AND mo.sync_status = 'synced'
           -- #1221 + taxa_thumbnails parity: no fully obscured, graphic or
           -- dead-organism photo as another user's challenge image.
           AND mo.obscure_level <> 'full'
           AND mo.content_sensitive = false
           AND mo.vital_status IS DISTINCT FROM 'dead'
         LIMIT 1) AS thumbnail_url,
      CASE t.kingdom
        WHEN 'Animalia' THEN COALESCE(t.common_name_es, t.scientific_name) || ' — animal de la región'
        WHEN 'Plantae'  THEN COALESCE(t.common_name_es, t.scientific_name) || ' — planta local'
        ELSE COALESCE(t.common_name_es, t.scientific_name) || ' — especie regional'
      END AS why
    FROM public.taxa t
    WHERE (t.rarity_tier IS NULL OR t.rarity_tier <= 3)  -- NULL = unclassified, treat as common
      AND (
        v_country_code IS NULL
        OR EXISTS (
          SELECT 1 FROM public.observations o
          JOIN public.identifications i ON i.observation_id = o.id AND i.taxon_id = t.id AND i.is_primary
          JOIN public.places pl ON pl.id = o.place_id
          WHERE o.sync_status = 'synced'
            AND o.obscure_level <> 'full'
            AND upper(pl.country_code) = v_country_code
        )
      )
      AND t.id NOT IN (
        SELECT DISTINCT i2.taxon_id
        FROM public.observations o2
        JOIN public.identifications i2 ON i2.observation_id = o2.id AND i2.is_primary
        WHERE o2.observer_id = p_user_id AND i2.taxon_id IS NOT NULL
      )
    ORDER BY md5(p_user_id::text || v_doy::text || t.id::text)
    LIMIT 1;
    EXIT WHEN FOUND OR v_country_code IS NULL;
    v_country_code := NULL;
  END LOOP;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.daily_challenge_for_user(uuid) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.daily_challenge_for_user(uuid) TO authenticated;

-- ============================================================
-- #710 — suggest_nearby_species RPC
-- Returns up to 10 species the viewer could find nearby that
-- they haven't observed yet, ranked by nearby platform activity.
--
-- Month wrapping fix (#881): uses = ANY(ARRAY[prev,cur,next]) with
-- modular arithmetic instead of BETWEEN p_month±1 which broke at
-- January (BETWEEN 0 AND 2) and December (BETWEEN 11 AND 13).
--
-- Supporting index for the correlated photo_url subquery:
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_media_files_obs_primary
  ON public.media_files(observation_id, is_primary)
  WHERE is_primary = true;

CREATE OR REPLACE FUNCTION public.suggest_nearby_species(
  p_user_id   uuid,
  p_lat       double precision,
  p_lng       double precision,
  p_month     integer,
  p_radius_km integer DEFAULT 50,
  p_limit     integer DEFAULT 10
)
RETURNS TABLE (
  taxon_id        uuid,
  scientific_name text,
  common_name_es  text,
  common_name_en  text,
  kingdom         text,
  class           text,
  nearby_count    bigint,
  photo_url       text
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  -- p_user_id is kept for the signature; the list is the caller's own,
  -- never another user's (which would tell what they have observed).
  WITH user_observed AS (
    SELECT DISTINCT i.taxon_id
    FROM public.observations o
    JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary
    WHERE o.observer_id = (SELECT auth.uid())
      AND i.taxon_id IS NOT NULL
  ),
  nearby AS (
    SELECT
      i.taxon_id,
      count(*) AS nearby_count
    FROM public.observations o
    JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary
    -- Public rows at their public point (location_public) only.
    WHERE o.sync_status = 'synced'
      AND NOT o.hidden
      AND o.location_public IS NOT NULL
      AND o.establishment_means = 'wild'  -- #942: exclude cultivated/captive/domestic species
      -- Valid values (CHECK constraint): 'wild'|'cultivated'|'captive'|'uncertain'
      -- Darwin Core establishmentMeans. All pre-2026 rows backfilled to 'wild' (schema:3078).
      AND ST_DWithin(
            o.location_public,
            ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography,
            p_radius_km * 1000
          )
      AND EXTRACT(MONTH FROM o.observed_at) = ANY(
            ARRAY[
              ((p_month - 2 + 12) % 12) + 1,
              p_month,
              (p_month % 12) + 1
            ]
          )
      AND i.taxon_id IS NOT NULL
      AND i.taxon_id NOT IN (SELECT taxon_id FROM user_observed)
    GROUP BY i.taxon_id
    ORDER BY nearby_count DESC
    LIMIT p_limit * 3
  )
  SELECT
    t.id          AS taxon_id,
    t.scientific_name,
    t.common_name_es,
    t.common_name_en,
    t.kingdom,
    t.class,
    n.nearby_count,
    NULL::text AS photo_url  -- #942: no stranger thumbnails (privacy + framing)
  FROM nearby n
  JOIN public.taxa t ON t.id = n.taxon_id
  ORDER BY n.nearby_count DESC
  LIMIT p_limit;
$$;

REVOKE EXECUTE ON FUNCTION public.suggest_nearby_species(uuid, double precision, double precision, integer, integer, integer) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.suggest_nearby_species(uuid, double precision, double precision, integer, integer, integer) TO authenticated;

-- ====================================================
-- #934 — taxa.rarity_tier backfill + nightly recompute
-- Tier 1 = common    (≥50 synced observations on platform)
-- Tier 2 = uncommon  (10–49 observations)
-- Tier 3 = rare      (1–9 observations)
-- Tier 4 = very rare (0 platform observations — known taxon, never recorded here)
-- ============================================================

-- One-time idempotent backfill (safe to re-run — only touches NULL rows).
DO $$
BEGIN
  UPDATE public.taxa t
  SET rarity_tier = sub.tier
  FROM (
    SELECT
      i.taxon_id,
      CASE
        WHEN COUNT(*) >= 50 THEN 1
        WHEN COUNT(*) >= 10 THEN 2
        WHEN COUNT(*) >= 1  THEN 3
        ELSE 4
      END AS tier
    FROM public.identifications i
    JOIN public.observations o ON o.id = i.observation_id
    WHERE i.is_primary AND o.sync_status = 'synced'
    GROUP BY i.taxon_id
  ) sub
  WHERE t.id = sub.taxon_id
    AND t.rarity_tier IS NULL;

  -- Taxa in the taxa table but with zero platform observations get tier 4.
  UPDATE public.taxa
  SET rarity_tier = 4
  WHERE rarity_tier IS NULL;
END $$;

-- Nightly recompute function — called by the scheduler after recompute_user_stats().
CREATE OR REPLACE FUNCTION public.recompute_taxa_rarity()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  UPDATE public.taxa t
  SET rarity_tier = sub.tier
  FROM (
    SELECT
      i.taxon_id,
      CASE
        WHEN COUNT(*) >= 50 THEN 1
        WHEN COUNT(*) >= 10 THEN 2
        WHEN COUNT(*) >= 1  THEN 3
        ELSE 4
      END AS tier
    FROM public.identifications i
    JOIN public.observations o ON o.id = i.observation_id
    WHERE i.is_primary AND o.sync_status = 'synced'
    GROUP BY i.taxon_id
  ) sub
  WHERE t.id = sub.taxon_id
    AND (t.rarity_tier IS NULL OR t.rarity_tier <> sub.tier);

  -- Newly added taxa with no observations yet
  UPDATE public.taxa
  SET rarity_tier = 4
  WHERE rarity_tier IS NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.recompute_taxa_rarity() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.recompute_taxa_rarity() TO service_role;
-- =====================================================================
-- M33: home page redesign — pulse + counts + falta-dex summary
-- See docs/superpowers/specs/2026-05-09-home-page-redesign-design.md.
-- =====================================================================

-- Marketing live-pulse counts (last 30 days). Cached at the EF layer.
CREATE OR REPLACE FUNCTION public.home_pulse_stats()
RETURNS TABLE(obs_30d int, species_30d int, active_observers_30d int)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT
    (SELECT count(*)::int FROM observations
       WHERE sync_status='synced' AND observed_at >= now() - interval '30 days'),
    (SELECT count(DISTINCT primary_taxon_id)::int FROM observations
       WHERE sync_status='synced' AND observed_at >= now() - interval '30 days'
         AND primary_taxon_id IS NOT NULL),
    (SELECT count(DISTINCT observer_id)::int FROM observations
       WHERE sync_status='synced' AND observed_at >= now() - interval '30 days');
$$;
GRANT EXECUTE ON FUNCTION public.home_pulse_stats() TO anon, authenticated;

-- Partial index — accelerates pending_validation_count's WHERE clause.
CREATE INDEX IF NOT EXISTS idx_id_pending
  ON public.identifications (observation_id)
  WHERE is_research_grade = false AND validated_by IS NULL;

-- Returns the number of pending community IDs scoped to the caller's
-- expert kingdoms (users.expert_taxa). Capped at 99 (UI shows "99+").
-- Returns 0 for non-experts. Falls back to all taxa when expert_taxa is
-- NULL or empty so newly-onboarded experts still see the queue.
CREATE OR REPLACE FUNCTION public.pending_validation_count()
RETURNS int
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  uid uuid := auth.uid();
  n   int;
BEGIN
  IF uid IS NULL THEN RETURN 0; END IF;
  IF NOT has_role(uid, 'expert') THEN RETURN 0; END IF;

  SELECT LEAST(count(*), 99)::int INTO n
  FROM identifications i
  JOIN observations    o ON o.id = i.observation_id
  JOIN taxa            t ON t.id = i.taxon_id
  JOIN users           u ON u.id = uid
  WHERE i.is_research_grade = false
    AND i.validated_by IS NULL
    AND o.observer_id <> uid
    AND (u.expert_taxa IS NULL
         OR cardinality(u.expert_taxa) = 0
         OR t.kingdom = ANY(u.expert_taxa));

  RETURN COALESCE(n, 0);
END;
$$;
GRANT EXECUTE ON FUNCTION public.pending_validation_count() TO authenticated;

-- Composite indexes — accelerate falta_dex_summary's two regional/owner
-- subqueries. Idempotent.
CREATE INDEX IF NOT EXISTS idx_obs_state_taxon
  ON public.observations (state_province, primary_taxon_id)
  WHERE primary_taxon_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_obs_observer_taxon
  ON public.observations (observer_id, primary_taxon_id)
  WHERE primary_taxon_id IS NOT NULL;

-- Returns a summary of falta-dex gaps for the caller — count of taxa
-- observed in user's region_primary but NOT yet observed by the caller,
-- capped at 999. Returns (0, NULL) for users without region_primary set.
-- Both subqueries btrim(state_province) to match the leaderboard
-- convention; the user's-own subquery filters sync_status='synced' so
-- pending drafts don't silently exclude taxa from the gap count.
CREATE OR REPLACE FUNCTION public.falta_dex_summary()
RETURNS TABLE(gap_count int, region text)
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  uid uuid := auth.uid();
  user_region text;
BEGIN
  IF uid IS NULL THEN
    RETURN QUERY SELECT 0::int, NULL::text; RETURN;
  END IF;

  SELECT btrim(region_primary) INTO user_region FROM users WHERE id = uid;
  IF user_region IS NULL OR length(user_region) = 0 THEN
    RETURN QUERY SELECT 0::int, NULL::text; RETURN;
  END IF;

  RETURN QUERY
  SELECT
    LEAST(count(DISTINCT t.id), 999)::int AS gap_count,
    user_region                          AS region
  FROM taxa t
  WHERE t.id IN (
    SELECT DISTINCT primary_taxon_id FROM observations
    WHERE btrim(state_province) = user_region AND primary_taxon_id IS NOT NULL
  )
  AND t.id NOT IN (
    SELECT DISTINCT primary_taxon_id FROM observations
    WHERE observer_id = uid
      AND primary_taxon_id IS NOT NULL
      AND sync_status = 'synced'
  );
END;
$$;
GRANT EXECUTE ON FUNCTION public.falta_dex_summary() TO authenticated;

-- ====================================================
-- #942 PR1 — Observation form redesign: schema deltas
-- Observation defaults memory + honest first-in-sector claim
-- ====================================================

-- Defaults memory: persists last habitat/weather/license per user (jsonb)
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS last_observation_defaults jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.users.last_observation_defaults IS
  'Remembers last-used observation defaults (habitat, weather, license) per user.
   Pre-filled on next form open. Privacy: read only by the owning user (RLS).';

-- is_first_in_sector — honest claim helper for the success state celebration
-- Returns true only when:
--   1. The sector (1 km radius) has >= 50 historical observations (honest-norms n>=50 invariant, v1.1.5)
--   2. The supplied observation is the first one in that sector on its own calendar day
-- Returns false in all other cases (including sectors with < 50 historical obs).
CREATE OR REPLACE FUNCTION public.is_first_in_sector(p_obs_id uuid)
RETURNS boolean
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  -- Single-scan optimisation (ArtemIO review #942 PR1):
  -- One CTE scans the sector once and computes both:
  --   (a) the total neighbour count  → n>=50 honest-norms check
  --   (b) whether any neighbour shares the same calendar day
  -- The original implementation ran two separate ST_DWithin scans.
  -- Only for the caller's own observation (the celebration after saving
  -- it), counted against other observations' public points.
  WITH this_obs AS (
    SELECT location, observed_at
    FROM public.observations
    WHERE id = p_obs_id
      AND observer_id = (SELECT auth.uid())
      AND location IS NOT NULL
  ),
  sector_stats AS (
    SELECT
      count(*)                                                         AS total_neighbours,
      count(*) FILTER (
        WHERE date_trunc('day', o.observed_at AT TIME ZONE 'UTC')
            = date_trunc('day', t.observed_at AT TIME ZONE 'UTC')
      )                                                                AS same_day_neighbours
    FROM public.observations o, this_obs t
    WHERE o.sync_status = 'synced'
      AND NOT o.hidden
      AND o.location_public IS NOT NULL
      AND ST_DWithin(o.location_public, t.location::geography, 1000)
      AND o.id != p_obs_id
  )
  SELECT
    CASE
      -- Honest-norms invariant v1.1.5: only claim "first" when the sector
      -- has enough historical data (n>=50). Below that threshold we simply
      -- return false — we cannot make a meaningful claim.
      WHEN total_neighbours < 50 THEN false
      -- Sector has enough history: first today iff no same-day neighbours.
      ELSE same_day_neighbours = 0
    END
  FROM sector_stats;
$$;

REVOKE EXECUTE ON FUNCTION public.is_first_in_sector(uuid) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.is_first_in_sector(uuid) TO authenticated;

-- ====================================================
-- #941 — life_stage + vital_status fields on observations
-- ====================================================

ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS life_stage text
    CHECK (life_stage IN ('adult','juvenile','subadult','nestling','egg','larva','pupa','unknown'));

ALTER TABLE public.observations
  ADD COLUMN IF NOT EXISTS vital_status text
    CHECK (vital_status IN ('alive','dead','injured','unknown'));

COMMENT ON COLUMN public.observations.life_stage IS
  'Life stage of the observed individual. Optional. Darwin Core: lifeStage.';
COMMENT ON COLUMN public.observations.vital_status IS
  'Vital status of the observed individual. Optional. Darwin Core: occurrenceStatus extension.';



-- ====================================================
-- #873 — notify observation owner + parent comment author on new comment
-- ====================================================

CREATE OR REPLACE FUNCTION public.notify_on_comment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_obs_owner uuid;
  v_parent_author uuid;
BEGIN
  -- Get observation owner
  SELECT observer_id INTO v_obs_owner FROM public.observations WHERE id = NEW.observation_id;

  -- Notify obs owner (unless they are the commenter)
  IF v_obs_owner IS NOT NULL AND v_obs_owner != NEW.author_id THEN
    -- Rate-limit: skip if we already sent a 'comment' notification for this
    -- observation to the owner in the last 30 minutes (#970)
    IF NOT EXISTS (
      SELECT 1 FROM public.notifications
      WHERE user_id = v_obs_owner
        AND kind = 'comment'
        AND (payload->>'observation_id')::uuid = NEW.observation_id
        AND created_at > now() - interval '30 minutes'
    ) THEN
      INSERT INTO public.notifications (user_id, kind, payload)
      VALUES (v_obs_owner, 'comment', jsonb_build_object(
        'comment_id', NEW.id,
        'observation_id', NEW.observation_id,
        'commenter_id', NEW.author_id
      ));
    END IF;
  END IF;

  -- Notify parent comment author on reply
  IF NEW.parent_id IS NOT NULL THEN
    SELECT author_id INTO v_parent_author FROM public.observation_comments WHERE id = NEW.parent_id;
    IF v_parent_author IS NOT NULL AND v_parent_author != NEW.author_id AND v_parent_author != v_obs_owner THEN
      -- Rate-limit: skip if we already sent a 'comment' notification for this
      -- observation to the parent author in the last 30 minutes (#970)
      IF NOT EXISTS (
        SELECT 1 FROM public.notifications
        WHERE user_id = v_parent_author
          AND kind = 'comment'
          AND (payload->>'observation_id')::uuid = NEW.observation_id
          AND created_at > now() - interval '30 minutes'
      ) THEN
        INSERT INTO public.notifications (user_id, kind, payload)
        VALUES (v_parent_author, 'comment', jsonb_build_object(
          'comment_id', NEW.id,
          'observation_id', NEW.observation_id,
          'commenter_id', NEW.author_id,
          'is_reply', true
        ));
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tg_notify_on_comment ON public.observation_comments;
CREATE TRIGGER tg_notify_on_comment
  AFTER INSERT ON public.observation_comments
  FOR EACH ROW EXECUTE FUNCTION public.notify_on_comment();

REVOKE EXECUTE ON FUNCTION public.notify_on_comment() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.notify_on_comment() TO authenticated;
-- #875 — User-curated species lists
-- ====================================================

CREATE TABLE IF NOT EXISTS public.species_lists (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name_en text,
  name_es text,
  slug text NOT NULL,
  description_en text,
  description_es text,
  visibility text NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private')),
  cover_taxon_id uuid REFERENCES public.taxa(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, slug)
);

CREATE TABLE IF NOT EXISTS public.species_list_items (
  list_id uuid NOT NULL REFERENCES public.species_lists(id) ON DELETE CASCADE,
  taxon_id uuid NOT NULL REFERENCES public.taxa(id),
  added_at timestamptz NOT NULL DEFAULT now(),
  note text CHECK (length(note) <= 500),
  observation_id uuid REFERENCES public.observations(id) ON DELETE SET NULL,
  PRIMARY KEY (list_id, taxon_id)
);

CREATE INDEX IF NOT EXISTS species_lists_user_idx ON public.species_lists(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS species_lists_public_idx ON public.species_lists(visibility, created_at DESC) WHERE visibility = 'public';

ALTER TABLE public.species_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.species_list_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS species_lists_public_read ON public.species_lists;
CREATE POLICY species_lists_public_read ON public.species_lists FOR SELECT
  USING (visibility = 'public' OR (SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS species_lists_owner_write ON public.species_lists;
CREATE POLICY species_lists_owner_write ON public.species_lists FOR ALL
  TO authenticated USING ((SELECT auth.uid()) = user_id) WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS species_list_items_read ON public.species_list_items;
CREATE POLICY species_list_items_read ON public.species_list_items FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM public.species_lists sl
    WHERE sl.id = list_id
      AND (sl.visibility = 'public' OR (SELECT auth.uid()) = sl.user_id)
  ));

DROP POLICY IF EXISTS species_list_items_owner_write ON public.species_list_items;
CREATE POLICY species_list_items_owner_write ON public.species_list_items FOR ALL
  TO authenticated
  USING (EXISTS (SELECT 1 FROM public.species_lists sl WHERE sl.id = list_id AND (SELECT auth.uid()) = sl.user_id))
  WITH CHECK (EXISTS (SELECT 1 FROM public.species_lists sl WHERE sl.id = list_id AND (SELECT auth.uid()) = sl.user_id));

-- Slug auto-generation trigger
CREATE OR REPLACE FUNCTION public.generate_list_slug()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_base text;
  v_slug text;
  v_count int := 0;
BEGIN
  IF NEW.slug IS NOT NULL AND NEW.slug != '' THEN RETURN NEW; END IF;
  -- Lower case first, then accents to plain letters, so "Águilas de México"
  -- becomes "aguilas-de-mexico". A name with nothing usable becomes "list".
  -- Only new lists get a slug here; existing slugs are never rewritten.
  v_base := lower(coalesce(nullif(btrim(NEW.name_es), ''), nullif(btrim(NEW.name_en), ''), ''));
  v_base := translate(v_base, 'áàâäãåéèêëíìîïóòôöõøúùûüñçýÿ', 'aaaaaaeeeeiiiioooooouuuuncyy');
  v_base := trim(both '-' from regexp_replace(v_base, '[^a-z0-9]+', '-', 'g'));
  IF v_base = '' THEN v_base := 'list'; END IF;
  v_slug := v_base;
  LOOP
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.species_lists WHERE user_id = NEW.user_id AND slug = v_slug);
    v_count := v_count + 1;
    v_slug := v_base || '-' || v_count;
  END LOOP;
  NEW.slug := v_slug;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tg_generate_list_slug ON public.species_lists;
CREATE TRIGGER tg_generate_list_slug BEFORE INSERT ON public.species_lists
  FOR EACH ROW EXECUTE FUNCTION public.generate_list_slug();

REVOKE EXECUTE ON FUNCTION public.generate_list_slug() FROM PUBLIC;

-- #868 — Weekly email digest for inactive users
-- Adds email_notifications_enabled + last_digest_sent_at
-- and a pg_cron schedule that fires hourly.
-- ====================================================
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS email_notifications_enabled boolean NOT NULL DEFAULT true;
COMMENT ON COLUMN public.users.email_notifications_enabled IS
  'When true, the user receives the weekly digest email. Toggled via
   /email-unsubscribe or the profile notifications settings page.';
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS last_digest_sent_at timestamptz;

COMMENT ON COLUMN public.users.last_digest_sent_at IS
  'Timestamp of the most recent weekly digest email sent to this user.';

-- pg_cron: fire every hour; the Edge Function computes the per-timezone
-- recipient set so each user receives the email at ~14:00 local time.
-- Canonical cron→EF call shape: hardcoded function URL + X-Cron-Secret
-- read from the Vault at query time (matches cron-schedules.sql). The
-- old current_setting('app.supabase_url')/('app.cron_secret') GUCs were
-- never set, so this job failed every hour with
-- "unrecognized configuration parameter". The EF gates on the
-- X-Cron-Secret header (requireCronSecret), not Authorization Bearer.
SELECT cron.schedule(
  'weekly-digest',
  '0 * * * *',
  $$SELECT net.http_post(
    url     := 'https://reppvlqejgoqvitturxp.supabase.co/functions/v1/weekly-digest',
    headers := ('{"Content-Type":"application/json","X-Cron-Secret":"'
                 || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret')
                 || '"}')::jsonb,
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000
  )$$
);

-- weekly-digest recipient set. Email lives in auth.users and is
-- deliberately NOT denormalised into public.users, so the Edge Function
-- cannot select it from public.users (that selected a non-existent
-- users.email and 500'd every run). This SECURITY DEFINER RPC joins the
-- two tables and applies the eligibility filter in one place. preferred_lang
-- is aliased to preferred_language to match the EF's existing row shape.
-- Returns email addresses: created, and locked down, inside one
-- transaction so it never holds the default EXECUTE grants (PUBLIC, and
-- anon/authenticated via default privileges) between statements of a
-- non-transactional apply. The return shape gained last_digest_sent_at,
-- which CREATE OR REPLACE cannot change: drop only a stored version that
-- lacks it (once), so ordinary applies keep the function and its ACL.
BEGIN;
DO $drop_old_digest_recipients$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc
     WHERE oid = to_regprocedure('public.digest_recipients()')
       AND NOT ('last_digest_sent_at' = ANY (COALESCE(proargnames, ARRAY[]::text[])))
  ) THEN
    DROP FUNCTION public.digest_recipients();
  END IF;
END
$drop_old_digest_recipients$;
CREATE OR REPLACE FUNCTION public.digest_recipients()
RETURNS TABLE (
  id                  uuid,
  display_name        text,
  email               text,
  preferred_language  text,
  country_code        text,
  timezone            text,
  last_digest_sent_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT u.id,
         u.display_name,
         au.email::text,
         u.preferred_lang AS preferred_language,
         u.country_code,
         u.timezone,
         u.last_digest_sent_at
  FROM public.users u
  JOIN auth.users au ON au.id = u.id
  WHERE u.email_notifications_enabled = true
    -- The "weekly digest" email toggle in notification settings (on unless
    -- the user turned it off, as NotificationPrefsView shows it).
    AND COALESCE(u.notification_prefs #>> '{email,weekly_digest}', 'true') <> 'false'
    AND u.last_observation_at < now() - interval '7 days'
    AND au.email IS NOT NULL
$$;

REVOKE ALL    ON FUNCTION public.digest_recipients() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.digest_recipients() TO service_role;
COMMIT;

-- Unsubscribe link (email-unsubscribe, after the HMAC check): turn off only
-- the "Weekly digest" email toggle that Profile → Notifications shows, in
-- one statement, so a concurrent settings write cannot lose it half-way and
-- no other preference changes. Returns false when the user does not exist.
-- Created and locked down in one transaction (see digest_recipients).
BEGIN;
CREATE OR REPLACE FUNCTION public.digest_unsubscribe(p_uid uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH done AS (
    UPDATE public.users
       SET notification_prefs = jsonb_set(
             CASE WHEN jsonb_typeof(notification_prefs -> 'email') = 'object'
                  THEN notification_prefs
                  ELSE jsonb_set(COALESCE(notification_prefs, '{}'::jsonb), '{email}', '{}'::jsonb, true)
             END,
             '{email,weekly_digest}', 'false'::jsonb, true)
     WHERE id = p_uid
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM done)
$$;

REVOKE ALL    ON FUNCTION public.digest_unsubscribe(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.digest_unsubscribe(uuid) TO service_role;
COMMIT;

-- Recent observations by the people p_uid follows, for p_uid's weekly
-- digest: only rows obs_public_read shows anyone, only followees whose
-- privacy settings let p_uid see their observations and activity
-- (observations + activity_feed facets) and with no block between them, and
-- their display name only where
-- their real_name facet allows it (else the username). The Edge Function
-- runs as service_role, which bypasses RLS, so these checks live here.
-- Created and locked down in one transaction (see digest_recipients).
BEGIN;
CREATE OR REPLACE FUNCTION public.digest_followee_observations(p_uid uuid, p_limit integer DEFAULT 3)
RETURNS TABLE (id uuid, observed_at timestamptz, scientific_name text, observer_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT o.id,
         o.observed_at,
         t.scientific_name,
         CASE WHEN public.can_see_facet(u.id, 'real_name', p_uid)
              THEN COALESCE(u.display_name, u.username)
              ELSE u.username
         END
    FROM public.follows f
    JOIN public.users u        ON u.id = f.followee_id
    JOIN public.observations o ON o.observer_id = f.followee_id
    JOIN public.taxa t         ON t.id = o.primary_taxon_id
   WHERE f.follower_id = p_uid
     AND f.status = 'accepted'
     AND public.can_see_facet(f.followee_id, 'observations', p_uid)
     AND public.can_see_facet(f.followee_id, 'activity_feed', p_uid)
     -- A block either way hides them (blocking keeps the follow row).
     AND NOT EXISTS (
       SELECT 1 FROM public.blocks b
        WHERE (b.blocker_id = f.followee_id AND b.blocked_id = p_uid)
           OR (b.blocker_id = p_uid AND b.blocked_id = f.followee_id)
     )
     AND o.sync_status = 'synced'
     AND o.hidden = false
     AND (o.obscure_level = 'none' OR o.location_obscured IS NOT NULL)
   ORDER BY o.observed_at DESC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 3), 0), 10)
$$;

REVOKE ALL    ON FUNCTION public.digest_followee_observations(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.digest_followee_observations(uuid, integer) TO service_role;
COMMIT;

-- ============================================================
-- #866 — Streak freeze / skip-day mechanic
-- ============================================================

-- 1. New columns on user_streaks: available freezes (hard cap 2) + lifetime used count.
ALTER TABLE public.user_streaks
  ADD COLUMN IF NOT EXISTS streak_freezes_available smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS streak_freezes_used      integer  NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS streak_freeze_last_used_at timestamptz;

COMMENT ON COLUMN public.user_streaks.streak_freezes_available IS
  'Freeze credits available to auto-consume on a missed day. Hard cap: 2.';
COMMENT ON COLUMN public.user_streaks.streak_freezes_used IS
  'Lifetime count of auto-consumed freezes (transparency / Fogg honesty).';
COMMENT ON COLUMN public.user_streaks.streak_freeze_last_used_at IS
  'Timestamp of the most recent freeze consumption — used for the freeze ledger in ProfileView.';

-- 2. Extend karma_events.reason CHECK to include streak_freeze_consumed.
ALTER TABLE public.karma_events DROP CONSTRAINT IF EXISTS karma_events_reason_check;
ALTER TABLE public.karma_events ADD CONSTRAINT karma_events_reason_check
  CHECK (reason IN (
    'consensus_win','consensus_loss','first_in_rastrum',
    'observation_synced','comment_reaction','manual_adjust','observation_deleted',
    'ai_sponsorship_active','ai_sponsorship_revoked','ai_sponsor_call',
    'pool_donation','pool_call_sponsor_drip',
    'streak_freeze_consumed'
  ));

-- 3. Updated recompute_streak: freeze grant on 7-day multiples + freeze consumption on miss.
CREATE OR REPLACE FUNCTION public.recompute_streak(p_user_id uuid)
RETURNS void AS $$
DECLARE
  qualifying_days date[];
  cur         integer := 0;
  longest     integer := 0;
  prev        date;
  d           date;
  last_q      date;
  uses_grace  boolean := false;
  -- freeze fields
  v_freezes_available smallint;
  v_freezes_used      integer;
  v_prev_current      integer;
  v_freeze_consumed   boolean := false;
BEGIN
  SELECT array_agg(DISTINCT (observed_at AT TIME ZONE 'UTC')::date ORDER BY (observed_at AT TIME ZONE 'UTC')::date DESC)
  INTO qualifying_days
  FROM public.observations o
  JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary
  WHERE o.observer_id = p_user_id
    AND o.sync_status = 'synced'
    AND COALESCE(i.confidence, 0) >= 0.4;

  IF qualifying_days IS NULL THEN
    -- Edge case: no qualifying observations right now (never logged, all
    -- deleted, or this is the first call after a freeze window). Before
    -- resetting, try to consume a freeze — mirrors the "missed day" branch
    -- below so the freeze feature works regardless of whether qualifying_days
    -- is empty or stale. Without this, recompute_streak silently resets
    -- streaks for users who legitimately hold a freeze. Caught by the #866
    -- regression test in tests/sql/rls.sql:1063 (freeze day 1).
    SELECT COALESCE(s.streak_freezes_available, 0), COALESCE(s.current_days, 0)
      INTO v_freezes_available, v_prev_current
      FROM public.user_streaks s
      WHERE s.user_id = p_user_id;

    IF v_freezes_available > 0 AND v_prev_current > 0 THEN
      UPDATE public.user_streaks
         SET streak_freezes_available   = v_freezes_available - 1,
             streak_freezes_used        = streak_freezes_used + 1,
             streak_freeze_last_used_at = now(),
             updated_at                 = now()
       WHERE user_id = p_user_id;
      INSERT INTO public.karma_events (user_id, delta, reason)
      VALUES (p_user_id, 0, 'streak_freeze_consumed');
      RETURN;
    END IF;

    INSERT INTO public.user_streaks (user_id, current_days, longest_days, updated_at)
    VALUES (p_user_id, 0, 0, now())
    ON CONFLICT (user_id) DO UPDATE SET current_days = 0, updated_at = now();
    RETURN;
  END IF;

  last_q := qualifying_days[1];
  prev := last_q;
  cur := 1;
  longest := 1;
  -- iterate desc-sorted days, allowing one grace miss in any 30-day window
  FOR i IN 2..array_length(qualifying_days, 1) LOOP
    d := qualifying_days[i];
    IF prev - d = 1 THEN
      cur := cur + 1;
    ELSIF prev - d = 2 AND NOT uses_grace AND (CURRENT_DATE - prev) <= 30 THEN
      cur := cur + 1;
      uses_grace := true;
    ELSE
      EXIT;
    END IF;
    IF cur > longest THEN longest := cur; END IF;
    prev := d;
  END LOOP;

  -- Read current streak row for freeze logic
  SELECT
    COALESCE(s.current_days, 0),
    COALESCE(s.streak_freezes_available, 0),
    COALESCE(s.streak_freezes_used, 0)
  INTO v_prev_current, v_freezes_available, v_freezes_used
  FROM public.user_streaks s
  WHERE s.user_id = p_user_id;

  -- If today's not in the list and yesterday was the most recent, streak is at risk.
  IF (CURRENT_DATE - last_q) > 1 THEN
    -- Missed day detected: try to consume a freeze before resetting.
    IF v_freezes_available > 0 AND v_prev_current > 0 THEN
      -- Consume one freeze: preserve cur from what we computed above (streak alive).
      -- cur is already 0 from the above traversal exit, but if the miss is TODAY
      -- we want to keep the previous streak alive; override cur with v_prev_current.
      cur := v_prev_current;
      v_freeze_consumed := true;
      -- Write audit row to karma_events (delta = 0, no karma change).
      INSERT INTO public.karma_events (user_id, delta, reason)
      VALUES (p_user_id, 0, 'streak_freeze_consumed');
    ELSE
      cur := 0;
    END IF;
  END IF;

  -- Freeze grant: if cur just crossed a 7-day boundary (cur % 7 == 0, cur > 0),
  -- award +1 freeze clamped at 2.
  IF cur > 0 AND cur % 7 = 0 THEN
    v_freezes_available := LEAST(
      (CASE WHEN v_freeze_consumed THEN v_freezes_available - 1 ELSE v_freezes_available END) + 1,
      2
    );
  ELSIF v_freeze_consumed THEN
    v_freezes_available := v_freezes_available - 1;
  END IF;

  INSERT INTO public.user_streaks (
    user_id, current_days, longest_days, last_qualifying_day,
    grace_used_at, streak_freezes_available, streak_freezes_used,
    streak_freeze_last_used_at, updated_at
  )
  VALUES (
    p_user_id, cur, GREATEST(longest, cur), last_q,
    CASE WHEN uses_grace THEN now() END,
    v_freezes_available,
    v_freezes_used + (CASE WHEN v_freeze_consumed THEN 1 ELSE 0 END),
    CASE WHEN v_freeze_consumed THEN now() END,
    now()
  )
  ON CONFLICT (user_id) DO UPDATE
    SET current_days               = EXCLUDED.current_days,
        longest_days               = GREATEST(public.user_streaks.longest_days, EXCLUDED.current_days, EXCLUDED.longest_days),
        last_qualifying_day        = EXCLUDED.last_qualifying_day,
        grace_used_at              = EXCLUDED.grace_used_at,
        streak_freezes_available   = EXCLUDED.streak_freezes_available,
        streak_freezes_used        = public.user_streaks.streak_freezes_used + (CASE WHEN v_freeze_consumed THEN 1 ELSE 0 END),
        streak_freeze_last_used_at = CASE WHEN v_freeze_consumed THEN now() ELSE public.user_streaks.streak_freeze_last_used_at END,
        updated_at                 = now();
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp;

REVOKE EXECUTE ON FUNCTION public.recompute_streak(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.recompute_streak(uuid) TO service_role;

-- ============================================================
-- M03-ext — probable_taxa_cache layer (issue #803)
-- ============================================================
-- Pre-computed geohash5 × month suggestion cache.
-- Populated nightly by recompute-taxa-cache EF (03:00 UTC).
-- probable_taxa_at() checks cache first; falls through to live
-- query on cache miss (new cells, just-deployed).
-- ============================================================

-- geohash5 precision ≈ 4.9 km × 4.9 km cell — coarse enough to
-- aggregate many observations per cell, fine enough to reflect
-- local species composition.  A user's ±50 km search radius spans
-- ~100 geohash5 cells, so LIMIT 10 from the cache is fast.

CREATE TABLE IF NOT EXISTS public.probable_taxa_cache (
  geohash5    text        NOT NULL,
  month       int         NOT NULL CHECK (month BETWEEN 1 AND 12),
  taxon_id    uuid        NOT NULL REFERENCES public.taxa(id) ON DELETE CASCADE,
  score       numeric     NOT NULL DEFAULT 0,   -- n_obs used for ordering
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (geohash5, month, taxon_id)
);

CREATE INDEX IF NOT EXISTS probable_taxa_cache_geohash5_month_score_idx
  ON public.probable_taxa_cache (geohash5, month, score DESC);

-- RLS: public read (anon may read suggestions), no direct write from clients.
ALTER TABLE public.probable_taxa_cache ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "probable_taxa_cache: anon can read" ON public.probable_taxa_cache;
CREATE POLICY "probable_taxa_cache: anon can read"
  ON public.probable_taxa_cache FOR SELECT
  USING (true);

-- Revoke direct writes from unprivileged roles.
REVOKE INSERT, UPDATE, DELETE ON public.probable_taxa_cache FROM anon, authenticated;
GRANT  SELECT                  ON public.probable_taxa_cache TO anon, authenticated;
GRANT  ALL                     ON public.probable_taxa_cache TO service_role;

-- ── recompute_probable_taxa_cache() ──────────────────────────────────────
-- Called by the nightly EF.  For every (geohash5, month) cell that has
-- qualifying observations, upserts the top-50 taxa by observation count.
-- Returns the total number of rows upserted.

CREATE OR REPLACE FUNCTION public.recompute_probable_taxa_cache()
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_rows int := 0;
BEGIN
  -- Delete stale entries older than 48 h so cells with zero recent obs
  -- are pruned over time.
  -- A full rebuild: every row not refreshed below is deleted at the end,
  -- so a cell that stopped being public does not linger.

  -- Recompute: for each (geohash5, month) with qualifying observations,
  -- take the top-50 taxa by count and upsert.
  -- Public rows at their public point (location_public) only: the cache
  -- is public, so it holds nothing finer than the rows' public points.
  WITH cells AS (
    SELECT
      ST_GeoHash(o.location_public::geometry, 5)     AS geohash5,
      EXTRACT(MONTH FROM o.observed_at AT TIME ZONE 'UTC')::int AS month,
      i.taxon_id,
      COUNT(*)::numeric                              AS score
    FROM public.observations o
    JOIN public.identifications i
      ON i.observation_id = o.id AND i.is_primary = true
    WHERE o.sync_status = 'synced'
      AND NOT o.hidden
      AND o.location_public IS NOT NULL
      AND i.taxon_id   IS NOT NULL
      AND (i.is_research_grade = true OR o.primary_taxon_id IS NOT NULL)
    GROUP BY 1, 2, 3
  ),
  ranked AS (
    SELECT
      geohash5,
      month,
      taxon_id,
      score,
      ROW_NUMBER() OVER (PARTITION BY geohash5, month ORDER BY score DESC) AS rn
    FROM cells
  ),
  top50 AS (
    SELECT geohash5, month, taxon_id, score
    FROM ranked
    WHERE rn <= 50
  )
  INSERT INTO public.probable_taxa_cache (geohash5, month, taxon_id, score, updated_at)
  SELECT geohash5, month, taxon_id, score, now()
  FROM   top50
  ON CONFLICT (geohash5, month, taxon_id) DO UPDATE
    SET score      = EXCLUDED.score,
        updated_at = EXCLUDED.updated_at;

  GET DIAGNOSTICS v_rows = ROW_COUNT;

  DELETE FROM public.probable_taxa_cache WHERE updated_at < now();
  RETURN v_rows;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.recompute_probable_taxa_cache() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.recompute_probable_taxa_cache() TO service_role;

-- ── Update probable_taxa_at() to check cache first ───────────────────────
-- Cache path: look up the caller's geohash5 + ±1 month window in
-- probable_taxa_cache.  On cache miss (empty result set) fall through to
-- the original live ST_DWithin query so new regions always work.

CREATE OR REPLACE FUNCTION public.probable_taxa_at(
  p_lat   numeric,
  p_lng   numeric,
  p_month int,
  p_limit int DEFAULT 10
)
RETURNS TABLE (
  taxon_id               uuid,
  scientific_name        text,
  common_name_es         text,
  common_name_en         text,
  slug                   text,
  thumbnail_url          text,
  n_obs                  int,
  last_seen_distance_km  numeric,
  has_observed_by_viewer boolean
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_point    geography;
  v_viewer   uuid;
  v_months   int[];
  v_geohash5 text;
  v_cached   int := 0;
BEGIN
  -- Input validation (unchanged from original)
  IF p_lat IS NULL OR p_lng IS NULL OR p_month IS NULL THEN RETURN; END IF;
  IF p_lat < -90 OR p_lat > 90 OR p_lng < -180 OR p_lng > 180 THEN RETURN; END IF;
  IF p_month < 1 OR p_month > 12 THEN RETURN; END IF;

  IF p_limit IS NULL OR p_limit <= 0 THEN
    p_limit := 10;
  ELSIF p_limit > 50 THEN
    p_limit := 50;
  END IF;

  v_point    := ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography;
  v_viewer   := auth.uid();
  v_geohash5 := ST_GeoHash(ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326), 5);

  -- Month window ±1 (wrap at year boundaries)
  v_months := ARRAY[
    ((p_month - 2 + 12) % 12) + 1,
    p_month,
    (p_month % 12) + 1
  ]::int[];

  -- ── Cache path ────────────────────────────────────────────────────────
  -- Check how many cached rows exist for this cell + month window.
  -- Neighbouring geohash5 cells are not queried here — the cache covers
  -- a ~5 km cell which is a good proxy for "what's near me" at the
  -- suggestion level.  Precise distance is not needed for chips.
  SELECT COUNT(*) INTO v_cached
  FROM public.probable_taxa_cache c
  WHERE c.geohash5 = v_geohash5
    AND c.month = ANY(v_months);

  IF v_cached > 0 THEN
    -- Cache hit: return from cache, join taxa + thumbnails for display fields.
    RETURN QUERY
    WITH agg AS (
      SELECT
        c.taxon_id,
        SUM(c.score)::int         AS n_obs,
        -- Distance from geohash cell centre to query point
        ROUND(
          (ST_Distance(
            ST_SetSRID(ST_PointFromGeoHash(v_geohash5), 4326)::geography,
            v_point
          ) / 1000.0)::numeric, 1
        )                         AS last_seen_distance_km
      FROM public.probable_taxa_cache c
      WHERE c.geohash5 = v_geohash5
        AND c.month = ANY(v_months)
      GROUP BY c.taxon_id
      ORDER BY n_obs DESC
      LIMIT p_limit
    )
    SELECT
      t.id                         AS taxon_id,
      t.scientific_name,
      t.common_name_es,
      t.common_name_en,
      t.slug,
      th.thumbnail_url,
      a.n_obs,
      a.last_seen_distance_km,
      CASE WHEN v_viewer IS NULL THEN NULL
           ELSE EXISTS (
             SELECT 1
             FROM public.observations obs2
             JOIN public.identifications i2
               ON i2.observation_id = obs2.id AND i2.is_primary = true
             WHERE obs2.observer_id = v_viewer
               AND i2.taxon_id = t.id
           )
      END                          AS has_observed_by_viewer
    FROM agg a
    JOIN public.taxa t   ON t.id = a.taxon_id
    LEFT JOIN public.taxa_thumbnails th ON th.taxon_id = t.id
    WHERE t.taxon_rank = 'species'
    ORDER BY a.n_obs DESC, a.last_seen_distance_km ASC;

    RETURN;
  END IF;

  -- ── Live fallback (cache miss) ────────────────────────────────────────
  -- Identical to the original query; runs when cache is empty for this cell.
  RETURN QUERY
  WITH nearby AS (
    SELECT
      i.taxon_id,
      -- 2026-06 audit F1: location_public, not location — this function is
      -- SECURITY INVOKER and anon/authenticated no longer hold SELECT on
      -- the precise column. Coarsened coords are fine for a 50 km aggregate.
      ST_Distance(o.location_public, v_point) AS distance_m,
      o.observer_id
    FROM public.observations o
    JOIN public.identifications i
      ON i.observation_id = o.id AND i.is_primary = true
    WHERE o.location_public IS NOT NULL
      AND i.taxon_id IS NOT NULL
      AND ST_DWithin(o.location_public, v_point, 50000)
      AND EXTRACT(MONTH FROM o.observed_at AT TIME ZONE 'UTC')::int = ANY(v_months)
      AND (i.is_research_grade = true OR o.primary_taxon_id IS NOT NULL)
  ),
  ranked AS (
    SELECT
      n.taxon_id,
      COUNT(*)::int                  AS n_obs,
      MIN(n.distance_m) / 1000.0     AS last_seen_distance_km,
      bool_or(n.observer_id = v_viewer) AS observed_by_viewer
    FROM nearby n
    GROUP BY n.taxon_id
    ORDER BY COUNT(*) DESC, MIN(n.distance_m) ASC
    LIMIT p_limit
  )
  SELECT
    t.id                        AS taxon_id,
    t.scientific_name,
    t.common_name_es,
    t.common_name_en,
    t.slug,
    th.thumbnail_url,
    r.n_obs,
    ROUND(r.last_seen_distance_km::numeric, 1) AS last_seen_distance_km,
    CASE WHEN v_viewer IS NULL THEN NULL ELSE COALESCE(r.observed_by_viewer, false) END
                                AS has_observed_by_viewer
  FROM ranked r
  JOIN public.taxa t   ON t.id = r.taxon_id
  LEFT JOIN public.taxa_thumbnails th ON th.taxon_id = t.id
  WHERE t.taxon_rank = 'species'
  ORDER BY r.n_obs DESC, r.last_seen_distance_km ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.probable_taxa_at(numeric, numeric, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.probable_taxa_at(numeric, numeric, int, int)
  TO anon, authenticated;

-- ============================================================
-- Performance indexes (issue #713)
-- ============================================================
-- Composite covering index for probable_taxa_at() hot path.
-- The function joins identifications filtered by is_primary=true
-- and taxon_id IS NOT NULL; a partial composite speeds both the
-- live query and the nightly cache-recompute.
CREATE INDEX IF NOT EXISTS idx_id_primary_taxon
  ON public.identifications (observation_id, taxon_id)
  WHERE is_primary = true AND taxon_id IS NOT NULL;

-- observations.observed_at DESC partial for synced rows — used by
-- feed queries, profile tabs, and the recompute-user-stats CTE.
CREATE INDEX IF NOT EXISTS idx_obs_synced_at
  ON public.observations (observer_id, observed_at DESC)
  WHERE sync_status = 'synced';

-- (Removed: idx_activity_target_unread referenced a non-existent
-- activity_events.target_user_id column — the column was planned but
-- never added. db-apply has been silently failing on this line, and
-- the bell-badge query is already covered by idx_activity_unread on
-- actor_id. Re-add this index in the same PR that introduces the
-- target_user_id column with a real consumer.)

-- ============================================================
-- #550: Conservation status ETL — conservation_synced_at column
-- ============================================================
-- Add tracking column so the monthly delta job skips recently-synced rows.
ALTER TABLE public.taxa
  ADD COLUMN IF NOT EXISTS conservation_synced_at timestamptz;
-- When refresh-conservation-status last asked GBIF about the taxon,
-- whatever the answer. Rows are taken never-asked / longest-ago first, so
-- a taxon whose request keeps failing goes to the back of the queue
-- instead of holding the front of every batch.
ALTER TABLE public.taxa
  ADD COLUMN IF NOT EXISTS conservation_attempted_at timestamptz;

-- Monthly cron: triggers the refresh-conservation-status Edge Function.
-- Runs on the 1st of each month at 03:00 UTC.
-- Requires pg_cron + pg_net extensions (already enabled in Rastrum).
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('refresh-conservation-status')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refresh-conservation-status');
    PERFORM cron.schedule(
      'refresh-conservation-status',
      '0 3 1 * *',
      -- Canonical shape: hardcoded URL + X-Cron-Secret from the Vault.
      -- The old current_setting('app.*') GUCs were never set, so this
      -- monthly job errored with "unrecognized configuration parameter".
      $cron$SELECT net.http_post(
          url    := 'https://reppvlqejgoqvitturxp.supabase.co/functions/v1/refresh-conservation-status',
          headers := ('{"Content-Type":"application/json","X-Cron-Secret":"'
                       || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret')
                       || '"}')::jsonb,
          body   := '{}'::jsonb,
          timeout_milliseconds := 120000
      )$cron$
    );
  END IF;
END $do$;

-- ============================================================
-- #551: Wire conservation multipliers into award_karma()
-- ============================================================
-- Extends karma_events with a conservation_source column so the admin
-- Karma view can surface which classification drove the bonus.
ALTER TABLE public.karma_events
  ADD COLUMN IF NOT EXISTS conservation_source text;

-- Extend reason CHECK to include conservation_win (for future targeted queries).
ALTER TABLE public.karma_events DROP CONSTRAINT IF EXISTS karma_events_reason_check;
ALTER TABLE public.karma_events ADD CONSTRAINT karma_events_reason_check
  CHECK (reason IN (
    'consensus_win','consensus_loss','first_in_rastrum',
    'observation_synced','comment_reaction','manual_adjust','observation_deleted',
    'ai_sponsorship_active','ai_sponsorship_revoked','ai_sponsor_call',
    'pool_donation','pool_call_sponsor_drip',
    'streak_freeze_consumed'
  ));

-- Replace award_karma() with conservation-multiplier-aware version.
CREATE OR REPLACE FUNCTION public.award_karma(
  p_user_id        uuid,
  p_observation_id uuid,
  p_taxon_id       uuid,
  p_outcome        text,
  p_confidence     numeric DEFAULT 0.7
)
RETURNS numeric AS $$
DECLARE
  v_rarity              public.taxon_rarity;
  v_obs_path            uuid[];
  v_matched_taxon       uuid;
  v_matched_rank        integer;
  v_streak_mult         numeric := 1.0;
  v_expertise_mult      numeric := 1.0;
  v_conf_factor         numeric;
  v_grace               boolean;
  v_user                public.users;
  v_delta               numeric;
  v_penalty_rarity      numeric;
  v_conservation_mult   numeric := 1.0;
  v_conservation_source text    := null;
  v_iucn                text;
  v_nom059              text;
BEGIN
  -- Confidence → factor.
  v_conf_factor := CASE
    WHEN p_confidence >= 0.85 THEN 1.0
    WHEN p_confidence >= 0.65 THEN 0.7
    ELSE                            0.4
  END;

  -- Rarity. Falls back to 1.0× if not yet materialized.
  SELECT * INTO v_rarity FROM public.taxon_rarity WHERE taxon_id = p_taxon_id;
  IF NOT FOUND THEN
    v_rarity.multiplier := 1.0;
    v_rarity.bucket     := 1;
  END IF;

  -- Observation taxon's lineage = self || ancestors.
  SELECT array_prepend(t.id, t.ancestor_path)
    INTO v_obs_path
    FROM public.taxa t
   WHERE t.id = p_taxon_id;

  -- User's most-specific expertise that is in the observation lineage.
  SELECT ue.taxon_id, array_position(v_obs_path, ue.taxon_id)
    INTO v_matched_taxon, v_matched_rank
    FROM public.user_expertise ue
   WHERE ue.user_id = p_user_id
     AND ue.taxon_id = ANY(v_obs_path)
   ORDER BY array_position(v_obs_path, ue.taxon_id) ASC
   LIMIT 1;

  -- Verified expert in the matched ancestor → multiplier bump.
  IF v_matched_taxon IS NOT NULL THEN
    SELECT 1.5
      INTO v_expertise_mult
      FROM public.user_expertise
     WHERE user_id = p_user_id
       AND taxon_id = v_matched_taxon
       AND verified_at IS NOT NULL;
    IF v_expertise_mult IS NULL THEN v_expertise_mult := 1.0; END IF;
  END IF;

  -- Streak multiplier (reads existing user_streaks; the column is
  -- current_days, `current_streak` never existed and failed every call).
  SELECT CASE
           WHEN current_days >= 30 THEN 1.5
           WHEN current_days >=  7 THEN 1.2
           ELSE                            1.0
         END
    INTO v_streak_mult
    FROM public.user_streaks
   WHERE user_id = p_user_id;
  IF v_streak_mult IS NULL THEN v_streak_mult := 1.0; END IF;

  -- Grace check.
  SELECT * INTO v_user FROM public.users WHERE id = p_user_id;
  v_grace := (v_user.grace_until IS NOT NULL
              AND v_user.grace_until > now()
              AND COALESCE(v_user.vote_count, 0) < 20);

  -- Conservation multiplier (#551): higher of IUCN vs NOM-059 wins.
  SELECT iucn_category, nom059_status
    INTO v_iucn, v_nom059
    FROM public.taxa
   WHERE id = p_taxon_id;

  DECLARE
    v_iucn_mult  numeric := 1.0;
    v_nom_mult   numeric := 1.0;
  BEGIN
    v_iucn_mult := CASE v_iucn
      WHEN 'EW' THEN 5.0
      WHEN 'CR' THEN 3.0
      WHEN 'EN' THEN 2.0
      WHEN 'VU' THEN 1.5
      WHEN 'NT' THEN 1.2
      WHEN 'DD' THEN 1.5
      ELSE 1.0
    END;
    v_nom_mult := CASE v_nom059
      WHEN 'E'  THEN 4.0
      WHEN 'P'  THEN 2.5
      WHEN 'A'  THEN 1.8
      WHEN 'Pr' THEN 1.3
      ELSE 1.0
    END;
    IF v_nom_mult > v_iucn_mult THEN
      v_conservation_mult   := v_nom_mult;
      v_conservation_source := 'NOM-059 ' || v_nom059;
    ELSIF v_iucn_mult > 1.0 THEN
      v_conservation_mult   := v_iucn_mult;
      v_conservation_source := 'IUCN ' || v_iucn;
    END IF;
  END;

  -- Delta computation.
  IF p_outcome = 'win' THEN
    v_delta := round(
      5 * v_rarity.multiplier * v_streak_mult * v_expertise_mult
        * v_conf_factor * v_conservation_mult
    );
  ELSIF p_outcome = 'loss' THEN
    IF v_grace THEN
      v_delta := 0;
    ELSE
      -- Conservation multiplier does NOT apply to loss penalty (design choice:
      -- penalising wrong IDs for rare species harder would disincentivise voting
      -- on them — noted in PR description per #551 acceptance criteria).
      v_penalty_rarity := LEAST(v_rarity.multiplier, 2.0);
      v_delta := round(-2 * v_penalty_rarity * v_conf_factor);
    END IF;
  ELSE
    RAISE EXCEPTION 'award_karma: invalid p_outcome %', p_outcome;
  END IF;

  -- Insert ledger row.
  INSERT INTO public.karma_events
    (user_id, observation_id, taxon_id, delta, reason,
     rarity_bucket, expertise_rank, conservation_source)
  VALUES
    (p_user_id, p_observation_id, p_taxon_id, v_delta,
     CASE WHEN p_outcome = 'win' THEN 'consensus_win' ELSE 'consensus_loss' END,
     v_rarity.bucket, v_matched_rank, v_conservation_source);

  -- Update user totals + vote counter.
  UPDATE public.users
     SET karma_total      = karma_total + v_delta,
         karma_updated_at = now(),
         vote_count       = COALESCE(vote_count, 0) + 1
   WHERE id = p_user_id;

  -- Wins also accrue per-taxon expertise on the matched ancestor (or
  -- on the kingdom of the observation if no expertise existed yet).
  IF p_outcome = 'win' AND v_delta > 0 THEN
    IF v_matched_taxon IS NOT NULL THEN
      UPDATE public.user_expertise
         SET score = score + v_delta,
             updated_at = now()
       WHERE user_id = p_user_id AND taxon_id = v_matched_taxon;
    ELSE
      INSERT INTO public.user_expertise (user_id, taxon_id, score)
      SELECT p_user_id,
             COALESCE(v_obs_path[array_length(v_obs_path, 1)], p_taxon_id),
             v_delta
      ON CONFLICT (user_id, taxon_id) DO UPDATE
         SET score = public.user_expertise.score + EXCLUDED.score,
             updated_at = now();
    END IF;
  END IF;

  RETURN v_delta;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
   SET search_path = public, extensions, pg_temp;

GRANT EXECUTE ON FUNCTION public.award_karma(uuid, uuid, uuid, text, numeric) TO service_role;

-- ============================================================
-- #558: Karma-threshold privilege gates
-- ============================================================

-- karma_thresholds table: tunable gate values without a deploy.
CREATE TABLE IF NOT EXISTS public.karma_thresholds (
  privilege       text    PRIMARY KEY,
  min_karma       numeric NOT NULL CHECK (min_karma >= 0),
  description_en  text    NOT NULL DEFAULT '',
  description_es  text    NOT NULL DEFAULT ''
);

ALTER TABLE public.karma_thresholds ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS karma_thresholds_public_read ON public.karma_thresholds;
CREATE POLICY karma_thresholds_public_read ON public.karma_thresholds
  FOR SELECT USING (true);

GRANT SELECT ON public.karma_thresholds TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.karma_thresholds TO service_role;

-- Seed default thresholds (#558 acceptance criteria values).
INSERT INTO public.karma_thresholds (privilege, min_karma, description_en, description_es)
VALUES
  ('validation_suggest', 0,    'Suggest species IDs on others'' observations',
                                'Sugerir identificaciones de especie en observaciones ajenas'),
  ('expert_application', 1000, 'Apply for expert status in a taxon group',
                                'Solicitar estatus de experto en un grupo taxonómico')
ON CONFLICT (privilege) DO NOTHING;

-- 100 karma to suggest an ID was more than anyone had, so nobody could.
-- Only the old seed value moves; any other value an operator sets stays.
UPDATE public.karma_thresholds SET min_karma = 0
 WHERE privilege = 'validation_suggest' AND min_karma = 100;
-- Reporting is a safety feature and is never gated on karma (see
-- reports_owner_write below), so it has no threshold.
DELETE FROM public.karma_thresholds WHERE privilege = 'observation_flag';

-- Helper function: check if a user has a privilege by karma.
CREATE OR REPLACE FUNCTION public.has_karma_privilege(
  p_uid       uuid,
  p_privilege text
)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT COALESCE((
    SELECT u.karma_total >= kt.min_karma
      FROM public.users u
      JOIN public.karma_thresholds kt ON kt.privilege = p_privilege
     WHERE u.id = p_uid
  ), false);
$$;

REVOKE EXECUTE ON FUNCTION public.has_karma_privilege(uuid, text) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.has_karma_privilege(uuid, text) TO authenticated;

-- RLS: gate validation_suggest on identifications INSERT (#558).
-- Validator INSERT path. Signed-in users with the validation_suggest
-- privilege can suggest a non-primary identification on observations that
--   (a) they don't own,
--   (b) are publicly readable (synced + not fully redacted) — without
--       this clause, a UUID-guessing attacker could vote on any
--       observation, including drafts, outside the queue.
DROP POLICY IF EXISTS "id_validator_insert" ON public.identifications;
CREATE POLICY "id_validator_insert" ON public.identifications
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = validated_by
    AND validated_by IS NOT NULL
    AND is_primary = false
    AND public.has_karma_privilege(auth.uid(), 'validation_suggest')
    AND EXISTS (
      SELECT 1 FROM public.observations o
      WHERE o.id = observation_id
        AND o.observer_id <> validated_by
        AND o.sync_status = 'synced'
        AND o.obscure_level IN ('none','0.1deg','0.2deg','5km')
    )
  );

-- Reports: any signed-in user, as themselves. The `report` Edge Function
-- rate-limits. No karma gate: it once required 500, so nobody could report.
DROP POLICY IF EXISTS reports_owner_write ON public.reports;
CREATE POLICY reports_owner_write ON public.reports FOR INSERT
  WITH CHECK (reporter_id = auth.uid());

-- RLS: gate expert_application on expert_applications INSERT (#558).
DROP POLICY IF EXISTS "expert_apps_insert_own" ON public.expert_applications;
CREATE POLICY "expert_apps_insert_own" ON public.expert_applications
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND public.has_karma_privilege(auth.uid(), 'expert_application')
  );


-- #932: one-time backfill of rarity_tier from observation counts
-- Run: node scripts/backfill-rarity-tier.mjs
-- After backfill, nightly recompute via recompute-taxa-cache EF
COMMENT ON COLUMN public.taxa.rarity_tier IS '1=common(101+obs), 2=uncommon(21-100), 3=rare(6-20), 4=very_rare(1-5), NULL=no_obs';

-- ============================================================
-- v1.5: Biodiversity Trails (#191)
-- ============================================================

CREATE TABLE IF NOT EXISTS public.trails (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  name text NOT NULL,
  name_es text,
  creator_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  -- waypoints: [{lat, lng, name, obs_count}]
  waypoints jsonb NOT NULL DEFAULT '[]',
  total_species int NOT NULL DEFAULT 0,
  total_observations int NOT NULL DEFAULT 0,
  distance_km numeric,
  visibility text NOT NULL DEFAULT 'public'
    CHECK (visibility IN ('public', 'private')),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.trails ENABLE ROW LEVEL SECURITY;

-- Public trails are readable by anyone; owner can always read their own
DROP POLICY IF EXISTS trails_public_read ON public.trails;
CREATE POLICY trails_public_read ON public.trails
  FOR SELECT
  USING (visibility = 'public' OR (SELECT auth.uid()) = creator_id);

-- Owners can insert/update/delete their own trails
DROP POLICY IF EXISTS trails_owner_write ON public.trails;
CREATE POLICY trails_owner_write ON public.trails
  FOR ALL
  TO authenticated
  USING ((SELECT auth.uid()) = creator_id)
  WITH CHECK ((SELECT auth.uid()) = creator_id);

-- ============================================================
-- v1.5: PITs — Puntos de Información Territorial (#193)
-- ============================================================

CREATE TABLE IF NOT EXISTS public.pits (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  name_es text,
  lat numeric NOT NULL,
  lng numeric NOT NULL,
  qr_payload text NOT NULL,
  trail_id uuid REFERENCES public.trails(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.pits ENABLE ROW LEVEL SECURITY;

-- PITs are publicly readable (they link to public QR codes)
DROP POLICY IF EXISTS pits_public_read ON public.pits;
CREATE POLICY pits_public_read ON public.pits
  FOR SELECT
  USING (true);

-- PITs have no creator column, so only admins manage them.
DROP POLICY IF EXISTS pits_authenticated_write ON public.pits;
DROP POLICY IF EXISTS pits_admin_write ON public.pits;
CREATE POLICY pits_admin_write ON public.pits
  FOR ALL
  TO authenticated
  USING (public.has_role((SELECT auth.uid()), 'admin'))
  WITH CHECK (public.has_role((SELECT auth.uid()), 'admin'));
-- #869: Birthday Naturalist badge — user-supplied birthday (month+day), private by default.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS birthday date NULL;

-- Allow self-write for birthday field.
GRANT UPDATE (birthday) ON public.users TO authenticated;

-- #869: Birthday Naturalist — fires on the user's birthday when they have ≥1 obs today.
CREATE OR REPLACE FUNCTION public.badge_eligible_birthday_observation(p_user_id uuid DEFAULT NULL)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  RETURN QUERY
    SELECT DISTINCT u.id
      FROM public.users u
     WHERE u.birthday IS NOT NULL
       AND EXTRACT(MONTH FROM (now() AT TIME ZONE COALESCE(u.timezone, 'UTC'))::date) = EXTRACT(MONTH FROM u.birthday)
       AND EXTRACT(DAY   FROM (now() AT TIME ZONE COALESCE(u.timezone, 'UTC'))::date) = EXTRACT(DAY   FROM u.birthday)
       AND EXISTS (
         SELECT 1 FROM public.observations o
          WHERE o.observer_id = u.id
            AND o.sync_status = 'synced'
            AND (o.observed_at AT TIME ZONE COALESCE(u.timezone, 'UTC'))::date
                = (now() AT TIME ZONE COALESCE(u.timezone, 'UTC'))::date
       )
       AND (p_user_id IS NULL OR u.id = p_user_id);
END
$$;

REVOKE EXECUTE ON FUNCTION public.badge_eligible_birthday_observation(uuid) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.badge_eligible_birthday_observation(uuid) TO service_role;

-- #735: INSTITUTIONAL ENDORSEMENT BADGES
-- Known institutions (seed data for the 20 most likely in Mexico)
CREATE TABLE IF NOT EXISTS public.institutions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  short_name  text NOT NULL UNIQUE,           -- 'CONANP', 'CONABIO', etc.
  long_name   text NOT NULL,
  logo_url    text,
  country     text NOT NULL DEFAULT 'MX',
  kind        text NOT NULL DEFAULT 'gov'
                CHECK (kind IN ('gov','academic','ngo','research')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Admin-verified institutional affiliations for experts
CREATE TABLE IF NOT EXISTS public.institutional_affiliations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  institution_id    uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  role              text,                     -- 'Investigador', 'Técnico', etc.
  valid_from        date,
  valid_to          date,                     -- NULL means currently active
  verified_by_admin uuid REFERENCES public.users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, institution_id)
);
CREATE INDEX IF NOT EXISTS idx_inst_affiliations_user
  ON public.institutional_affiliations(user_id);
ALTER TABLE public.institutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.institutional_affiliations ENABLE ROW LEVEL SECURITY;

-- Institutions are publicly readable
DROP POLICY IF EXISTS "institutions_public_read" ON public.institutions;
CREATE POLICY "institutions_public_read" ON public.institutions
  FOR SELECT USING (true);

-- Affiliations readable by everyone (institutional credibility is public)
DROP POLICY IF EXISTS "affiliations_public_read" ON public.institutional_affiliations;
CREATE POLICY "affiliations_public_read" ON public.institutional_affiliations
  FOR SELECT USING (true);

GRANT SELECT ON public.institutions TO authenticated, anon;
GRANT SELECT ON public.institutional_affiliations TO authenticated, anon;
-- Only service_role can insert/update (admin-verified flow)
GRANT INSERT, UPDATE, DELETE ON public.institutions TO service_role;
GRANT INSERT, UPDATE, DELETE ON public.institutional_affiliations TO service_role;

-- Seed: 20 most common Mexican institutions in biodiversity research
INSERT INTO public.institutions (short_name, long_name, kind) VALUES
  ('CONANP',  'Comisión Nacional de Áreas Naturales Protegidas',  'gov'),
  ('CONABIO', 'Comisión Nacional para el Conocimiento y Uso de la Biodiversidad', 'gov'),
  ('UNAM',    'Universidad Nacional Autónoma de México',          'academic'),
  ('INECOL',  'Instituto de Ecología, A.C.',                      'research'),
  ('INE',     'Instituto Nacional de Ecología',                   'gov'),
  ('IPN',     'Instituto Politécnico Nacional',                   'academic'),
  ('IIB',     'Instituto de Investigaciones Biomédicas, UNAM',    'research'),
  ('IBUNAM',  'Instituto de Biología, UNAM',                      'research'),
  ('UAM',     'Universidad Autónoma Metropolitana',               'academic'),
  ('ECOSUR',  'El Colegio de la Frontera Sur',                    'research'),
  ('CICY',    'Centro de Investigación Científica de Yucatán',    'research'),
  ('CIBNOR',  'Centro de Investigaciones Biológicas del Noroeste','research'),
  ('ENCB-IPN','Escuela Nacional de Ciencias Biológicas, IPN',     'academic'),
  ('WWF-MX',  'WWF México',                                       'ngo'),
  ('PRONATURA','Pronatura México',                                 'ngo'),
  ('GEMA',    'Grupo de Ecología y Conservación de Islas',        'ngo'),
  ('CEDES',   'Centro Ecológico de Sonora',                       'gov'),
  ('UAC',     'Universidad Autónoma de Campeche',                 'academic'),
  ('UJAT',    'Universidad Juárez Autónoma de Tabasco',           'academic'),
  ('UASLP',   'Universidad Autónoma de San Luis Potosí',          'academic')
ON CONFLICT (short_name) DO NOTHING;

-- Helper view: active affiliations with institution details for a user.
-- security_invoker=true so the view honors the calling user's RLS on
-- the underlying tables instead of bypassing them with the view owner's
-- perms (Postgres 15+ default). Required by the schema-security lint
-- enforced in db-validate.yml (see CLAUDE.md "Schema security invariants").
CREATE OR REPLACE VIEW public.user_active_affiliations
  WITH (security_invoker = true) AS
  SELECT
    ia.user_id,
    i.short_name   AS institution_short,
    i.long_name    AS institution_long,
    i.logo_url,
    i.kind,
    ia.role,
    ia.verified_by_admin IS NOT NULL AS is_verified
  FROM public.institutional_affiliations ia
  JOIN public.institutions i ON i.id = ia.institution_id
  WHERE ia.valid_to IS NULL OR ia.valid_to > CURRENT_DATE;

GRANT SELECT ON public.user_active_affiliations TO authenticated, anon;
-- #734: WEEKLY EXPERT-ID LOTTERY (Principle of Reciprocity)
-- Ledger of weekly lottery winners
CREATE TABLE IF NOT EXISTS public.weekly_validator_rewards (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  week_iso      text NOT NULL,                    -- e.g. '2026-W20'
  user_id       uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  observation_id uuid REFERENCES public.observations(id) ON DELETE SET NULL,
  awarded_at    timestamptz NOT NULL DEFAULT now(),
  claimed_at    timestamptz,
  UNIQUE (week_iso, user_id)
);

CREATE INDEX IF NOT EXISTS idx_weekly_validator_rewards_user
  ON public.weekly_validator_rewards(user_id, awarded_at DESC);
ALTER TABLE public.weekly_validator_rewards ENABLE ROW LEVEL SECURITY;
-- Users can read their own rewards
DROP POLICY IF EXISTS "validator_rewards_self_read" ON public.weekly_validator_rewards;
CREATE POLICY "validator_rewards_self_read" ON public.weekly_validator_rewards
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

GRANT SELECT ON public.weekly_validator_rewards TO authenticated;

-- Extend karma_events.reason CHECK to include lottery win
-- (applied via ALTER TABLE; the original CREATE TABLE definition can't be
--  retroactively changed without a migration, so we add a constraint here)
-- Extends the constraint redefined above (line ~12145) to include
-- expert_id_lottery_win. PRESERVE every reason already accumulated by
-- prior ALTERs — the previous version of this block dropped
-- streak_freeze_consumed, pool_donation, ai_sponsorship_*, ai_sponsor_call,
-- and pool_call_sponsor_drip on every db-apply, silently breaking those
-- features whenever a real INSERT was attempted. (The broken validate
-- gate masked this in CI; production INSERTs from those features have
-- been failing on the CHECK constraint since #725/#734/#735 shipped.)
ALTER TABLE public.karma_events
  DROP CONSTRAINT IF EXISTS karma_events_reason_check;
ALTER TABLE public.karma_events
  ADD CONSTRAINT karma_events_reason_check CHECK (reason IN (
    'consensus_win','consensus_loss','first_in_rastrum',
    'observation_synced','comment_reaction','manual_adjust','observation_deleted',
    'ai_sponsorship_active','ai_sponsorship_revoked','ai_sponsor_call',
    'pool_donation','pool_call_sponsor_drip',
    'streak_freeze_consumed',
    'expert_id_lottery_win'
  ));

-- notifications.kind must accept what the lottery and the Vertex monitor
-- write. The ban/appeal widening earlier in this file re-created the CHECK
-- without 'vertex_token_expiring' (added by M32 #159), so the
-- vertex_token_expiry_monitor cron's INSERT has been rejected since, and
-- 'expert_id_lottery_win' was never added. Additive superset of every
-- earlier list; existing rows already satisfy it. Kept last so it wins on
-- every apply. Guarded by tests/unit/notification-kinds-check.test.ts.
ALTER TABLE public.notifications
  DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
    'follow','follow_accepted','reaction','comment','mention',
    'identification','badge','digest',
    'vertex_token_expiring',
    'ban_received','ban_lifted','appeal_rejected',
    'expert_id_lottery_win'
  ));

-- One lottery winner per ISO week, enforced by the database: the EF's own
-- check-then-insert cannot stop two overlapping runs (UNIQUE is
-- (week_iso, user_id)). Created only when no week already has two rows, so
-- an old duplicate can never make the schema apply fail; the EF falls back
-- to a server-time tie-break without it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.weekly_validator_rewards GROUP BY week_iso HAVING count(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS weekly_validator_rewards_one_per_week
      ON public.weekly_validator_rewards (week_iso);
  END IF;
END $$;

-- pg_cron: weekly-expert-lottery is not scheduled yet (it waits for the
-- expert-ID claim flow and an inbox template); see cron-only-scheduled.test.ts.

-- ============================================================
-- #748: OBSERVADOR DEL MES (Principle of Recognition)
-- ============================================================

-- Featured observer per calendar month (admin-selectable or auto-picked)
CREATE TABLE IF NOT EXISTS public.featured_observers (
  month_date     date NOT NULL PRIMARY KEY,   -- first day of month, e.g. 2026-05-01
  user_id        uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  headline_es    text,                         -- blurb in Spanish
  headline_en    text,                         -- blurb in English
  custom_photo_url text,                       -- override avatar for the feature
  picked_by_admin uuid REFERENCES public.users(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.featured_observers ENABLE ROW LEVEL SECURITY;

-- Publicly readable
DROP POLICY IF EXISTS "featured_observers_public_read" ON public.featured_observers;
CREATE POLICY "featured_observers_public_read" ON public.featured_observers
  FOR SELECT USING (true);

GRANT SELECT ON public.featured_observers TO authenticated, anon;
-- Only service_role (admin console) can insert/update
GRANT INSERT, UPDATE, DELETE ON public.featured_observers TO service_role;

-- ============================================================
-- #802: GBIF OPTION B REGIONAL BASELINE (Credibility + Reduction)
-- ============================================================

-- Per-region, per-kingdom/taxon baseline from GBIF
CREATE TABLE IF NOT EXISTS public.regional_taxa_baseline (
  id                  bigserial PRIMARY KEY,
  region_code         text NOT NULL,             -- ISO country code, e.g. 'MX'
  kingdom             text NOT NULL,             -- 'Plantae', 'Animalia', 'Fungi'
  gbif_kingdom_key    integer,
  taxon_id            uuid REFERENCES public.taxa(id) ON DELETE SET NULL,
  gbif_species_key    integer,
  occurrence_count    bigint NOT NULL DEFAULT 0,
  source              text NOT NULL DEFAULT 'gbif_occurrence_api',
  source_dataset_doi  text,
  last_synced_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (region_code, kingdom)
);

CREATE INDEX IF NOT EXISTS idx_regional_baseline_region
  ON public.regional_taxa_baseline(region_code);
CREATE INDEX IF NOT EXISTS idx_regional_baseline_taxon
  ON public.regional_taxa_baseline(taxon_id)
  WHERE taxon_id IS NOT NULL;

ALTER TABLE public.regional_taxa_baseline ENABLE ROW LEVEL SECURITY;

-- Publicly readable (GBIF data is CC BY 4.0)
DROP POLICY IF EXISTS "regional_baseline_public_read" ON public.regional_taxa_baseline;
CREATE POLICY "regional_baseline_public_read" ON public.regional_taxa_baseline
  FOR SELECT USING (true);

GRANT SELECT ON public.regional_taxa_baseline TO authenticated, anon;
GRANT INSERT, UPDATE, DELETE ON public.regional_taxa_baseline TO service_role;

-- Update falta-dex Pokédex disclaimer copy on PokedexView.astro to note GBIF.
-- The p_baseline_source parameter is added to profile_pokedex_with_missing()
-- as a no-op alias in this migration — full GBIF JOIN comes in v1.2 once the
-- per-species download job populates taxon_id rows.
COMMENT ON TABLE public.regional_taxa_baseline IS
  '#802 GBIF Option B baseline for falta-dex. Nightly ETL via sync-gbif-regional-baseline EF. '
  'v1.1: kingdom-level occurrence counts. v1.2: per-species rows via GBIF download API.';

-- Scheduled nightly in cron-schedules.sql ('sync-gbif-regional-baseline-nightly').

-- ============================================================
-- #725: RASTRUM WRAPPED (Principle of Self-Monitoring)
-- ============================================================

-- Cache table for annual Wrapped stats
CREATE TABLE IF NOT EXISTS public.wrapped_cache (
  user_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  year         smallint NOT NULL CHECK (year BETWEEN 2020 AND 2099),
  payload      jsonb NOT NULL,
  generated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, year)
);

ALTER TABLE public.wrapped_cache ENABLE ROW LEVEL SECURITY;

-- Users can read their own Wrapped
DROP POLICY IF EXISTS "wrapped_cache_self_read" ON public.wrapped_cache;
CREATE POLICY "wrapped_cache_self_read" ON public.wrapped_cache
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

GRANT SELECT ON public.wrapped_cache TO authenticated;
-- generate-wrapped EF uses service_role to upsert
GRANT INSERT, UPDATE, DELETE ON public.wrapped_cache TO service_role;

-- ============================================================
-- #806: DWC_EXPORT_LOG (Per-export audit log for DwC archives)
-- ============================================================

CREATE TABLE IF NOT EXISTS public.dwc_export_log (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  exported_at timestamptz NOT NULL DEFAULT now(),
  observation_count int NOT NULL DEFAULT 0,
  file_size_bytes bigint,
  format text NOT NULL DEFAULT 'dwca' CHECK (format IN ('dwca','csv','json')),
  triggered_by text NOT NULL DEFAULT 'user' CHECK (triggered_by IN ('user','api','gbif_sync','cron'))
);

CREATE INDEX IF NOT EXISTS dwc_export_log_user_idx ON public.dwc_export_log(user_id, exported_at DESC);

ALTER TABLE public.dwc_export_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dwc_export_log_owner_read ON public.dwc_export_log;
CREATE POLICY dwc_export_log_owner_read ON public.dwc_export_log FOR SELECT
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS dwc_export_log_service_insert ON public.dwc_export_log;
CREATE POLICY dwc_export_log_service_insert ON public.dwc_export_log FOR INSERT
  TO authenticated WITH CHECK ((SELECT auth.uid()) = user_id);

GRANT SELECT, INSERT ON public.dwc_export_log TO authenticated;
GRANT INSERT, UPDATE, SELECT ON public.dwc_export_log TO service_role;

COMMENT ON TABLE public.dwc_export_log IS
  '#806 Per-export audit log for DwC archives. Each row represents one export job. '
  'user_id is the observer whose records were included. For full-corpus exports '
  '(service_role), one row is inserted per unique observer_id in the archive.';

-- ============================================================
-- #811: COMMUNITY_THEMES (Community-submitted seasonal themes)
-- ============================================================

CREATE TABLE IF NOT EXISTS public.community_themes (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  creator_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  name_es text NOT NULL,
  name_en text NOT NULL,
  slug text UNIQUE NOT NULL,
  accent_color text NOT NULL CHECK (accent_color ~ '^#[0-9a-fA-F]{6}$'),
  bg_gradient_from text NOT NULL CHECK (bg_gradient_from ~ '^#[0-9a-fA-F]{6}$'),
  bg_gradient_to text NOT NULL CHECK (bg_gradient_to ~ '^#[0-9a-fA-F]{6}$'),
  region text,
  active_months int[] CHECK (array_length(active_months,1) BETWEEN 1 AND 12),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  votes int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS community_themes_status_idx ON public.community_themes(status);
CREATE INDEX IF NOT EXISTS community_themes_creator_idx ON public.community_themes(creator_id);

ALTER TABLE public.community_themes ENABLE ROW LEVEL SECURITY;

-- Public read: approved themes only
DROP POLICY IF EXISTS community_themes_public_read ON public.community_themes;
CREATE POLICY community_themes_public_read ON public.community_themes FOR SELECT USING (status = 'approved');

-- Author can read their own (any status)
DROP POLICY IF EXISTS community_themes_self_read ON public.community_themes;
CREATE POLICY community_themes_self_read ON public.community_themes FOR SELECT
  USING ((SELECT auth.uid()) = creator_id);

-- Authenticated users can submit (INSERT) their own themes
DROP POLICY IF EXISTS community_themes_owner_write ON public.community_themes;
CREATE POLICY community_themes_owner_write ON public.community_themes FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = creator_id);

GRANT SELECT ON public.community_themes TO anon;
GRANT SELECT, INSERT ON public.community_themes TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.community_themes TO service_role;

COMMENT ON TABLE public.community_themes IS
  '#811 Community-submitted seasonal themes. status=approved themes surface '
  'in SeasonalThemePicker. Moderation via admin console.';

-- ============================================================
-- #713: PERFORMANCE — Materialized Views
-- ============================================================

-- Pre-computed per-user observation aggregates.
-- Avoids expensive live COUNT(*) / COUNT(DISTINCT primary_taxon_id) on profile pages.
CREATE MATERIALIZED VIEW IF NOT EXISTS public.mv_user_observation_counts AS
  SELECT
    observer_id,
    COUNT(*) AS total,
    COUNT(DISTINCT primary_taxon_id) AS species_count,
    MAX(observed_at) AS last_observed_at
  FROM public.observations
  WHERE sync_status = 'synced'
  GROUP BY observer_id;

CREATE UNIQUE INDEX IF NOT EXISTS mv_user_obs_counts_idx
  ON public.mv_user_observation_counts(observer_id);

-- Pre-computed recent-species activity (last 30 days).
-- Avoids a full-table scan on the explore / trending-species page.
CREATE MATERIALIZED VIEW IF NOT EXISTS public.mv_recent_species AS
  SELECT
    primary_taxon_id AS taxon_id,
    COUNT(*) AS recent_count,
    MAX(observed_at) AS last_seen
  FROM public.observations
  WHERE sync_status = 'synced'
    AND observed_at > now() - interval '30 days'
    AND primary_taxon_id IS NOT NULL
  GROUP BY primary_taxon_id
  ORDER BY recent_count DESC;

CREATE UNIQUE INDEX IF NOT EXISTS mv_recent_species_idx
  ON public.mv_recent_species(taxon_id);

-- No client access. Materialized views have no RLS: these aggregate every
-- synced observation regardless of profile privacy, leaderboard opt-out or
-- obscure_level, and nothing in the app reads them. Expose them only through
-- a view or RPC that applies those gates. (Granted to anon/authenticated
-- until refresh_materialized_view_safely started keeping them current.)
REVOKE SELECT ON public.mv_user_observation_counts FROM PUBLIC, anon, authenticated;
REVOKE SELECT ON public.mv_recent_species FROM PUBLIC, anon, authenticated;

COMMENT ON MATERIALIZED VIEW public.mv_user_observation_counts IS
  '#713 Perf: refreshed by recompute-user-stats EF. Replaces live COUNT() on profile pages.';
COMMENT ON MATERIALIZED VIEW public.mv_recent_species IS
  '#713 Perf: refreshed by recompute-user-stats EF. Drives trending species on explore page.';


COMMENT ON TABLE public.featured_observers IS
  '#748 Observer of the month spotlight. One row per month (month_date = first day). '
  'Read by HomeObservadorDelMes.astro component.';


-- ============================================================
-- #712: nearby_observations() — PostGIS RPC for HomeNearby
-- ============================================================
-- Returns up to p_limit public observations within p_radius_km of
-- (p_lat, p_lng), at their public point (location_public). Joins
-- identifications (primary) + taxa for names and
-- media_files for photo_url. distance_m is the PostGIS ST_Distance
-- result in metres.

CREATE OR REPLACE FUNCTION public.nearby_observations(
  p_lat       numeric,
  p_lng       numeric,
  p_radius_km numeric DEFAULT 10,
  p_limit     integer DEFAULT 6
)
RETURNS TABLE (
  id              uuid,
  scientific_name text,
  common_name_en  text,
  common_name_es  text,
  photo_url       text,
  observed_at     timestamptz,
  lat             numeric,
  lng             numeric,
  distance_m      numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH ref AS (
    SELECT ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography AS pt
  ),
  -- Public rows at their public point (location_public) only.
  nearby AS (
    SELECT
      o.id,
      o.observed_at,
      o.location_public AS geom,
      ST_Distance(o.location_public, ref.pt) AS dist_m
    FROM public.observations o, ref
    WHERE
      o.sync_status = 'synced'
      AND NOT o.hidden
      AND o.location_public IS NOT NULL
      AND ST_DWithin(
            o.location_public,
            ref.pt,
            p_radius_km * 1000   -- metres
          )
    ORDER BY dist_m ASC
    LIMIT p_limit
  )
  SELECT
    n.id,
    i.scientific_name,
    t.common_name_en,
    t.common_name_es,
    mf.url           AS photo_url,
    n.observed_at,
    ST_Y(n.geom::geometry)::numeric  AS lat,
    ST_X(n.geom::geometry)::numeric  AS lng,
    n.dist_m::numeric                AS distance_m
  FROM nearby n
  -- Primary identification (is_primary = true, or most recent)
  LEFT JOIN LATERAL (
    SELECT scientific_name, taxon_id
    FROM   public.identifications
    WHERE  observation_id = n.id
    ORDER  BY is_primary DESC, created_at DESC
    LIMIT  1
  ) i ON true
  LEFT JOIN public.taxa t ON t.id = i.taxon_id
  -- Primary photo
  LEFT JOIN LATERAL (
    SELECT url
    FROM   public.media_files
    WHERE  observation_id = n.id
    ORDER  BY is_primary DESC, created_at ASC
    LIMIT  1
  ) mf ON true;
$$;

REVOKE ALL  ON FUNCTION public.nearby_observations(numeric, numeric, numeric, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.nearby_observations(numeric, numeric, numeric, integer)
  TO anon, authenticated;

COMMENT ON FUNCTION public.nearby_observations IS
  '#712 Returns nearby synced observations within radius. Used by HomeNearby.astro. '
  'Public rows at their public point (location_public) only. Joins taxa + media_files.';

-- ============================================================
-- taxa.scientific_name UNIQUE — the identify EF upserts taxa with
-- ON CONFLICT (scientific_name) but only a non-unique index existed,
-- so every upsert failed: "no unique or exclusion constraint matching
-- the ON CONFLICT specification" → identified taxa were never persisted.
-- The whole codebase already treats scientific_name as the natural key
-- (every trigger does WHERE scientific_name = X LIMIT 1). This aligns
-- the schema with that intent.
--
-- Idempotent: the dedup is a no-op once there are no duplicates, and the
-- unique index uses IF NOT EXISTS. The FK repoint is driven dynamically
-- from pg_constraint so no referencing table can be missed (incl. taxa's
-- own parent_id / current_accepted_id self-references).
-- ============================================================
DO $taxa_dedup$
DECLARE
  dup        RECORD;
  fk         RECORD;
  ref_schema text;
  ref_table  text;
  ref_col    text;
BEGIN
  -- Repoint every FK that references public.taxa(id) from each duplicate
  -- row to the keeper (oldest by created_at, tiebreak smallest id), then
  -- delete the duplicates.
  FOR dup IN
    SELECT t.id AS dup_id, k.keeper_id
    FROM (
      SELECT id, scientific_name,
             first_value(id) OVER (
               PARTITION BY scientific_name
               ORDER BY created_at ASC, id ASC
             ) AS keeper_id
      FROM public.taxa
    ) k
    JOIN public.taxa t ON t.id = k.id
    WHERE k.id <> k.keeper_id
    GROUP BY t.id, k.keeper_id
  LOOP
    FOR fk IN
      SELECT con.conrelid::regclass::text AS rel,
             att.attname                  AS col,
             ns.nspname                   AS nsp,
             cl.relname                   AS tbl
      FROM pg_constraint con
      JOIN pg_class    cl ON cl.oid = con.conrelid
      JOIN pg_namespace ns ON ns.oid = cl.relnamespace
      JOIN pg_attribute att
        ON att.attrelid = con.conrelid
       AND att.attnum   = con.conkey[1]
      WHERE con.contype = 'f'
        AND con.confrelid = 'public.taxa'::regclass
        AND array_length(con.conkey, 1) = 1
    LOOP
      EXECUTE format(
        'UPDATE %I.%I SET %I = $1 WHERE %I = $2',
        fk.nsp, fk.tbl, fk.col, fk.col
      ) USING dup.keeper_id, dup.dup_id;
    END LOOP;

    DELETE FROM public.taxa WHERE id = dup.dup_id;
  END LOOP;
END
$taxa_dedup$;

CREATE UNIQUE INDEX IF NOT EXISTS taxa_scientific_name_key
  ON public.taxa (scientific_name);

-- ════════════════════════════════════════════════════════════════════════
-- AI ACCURACY (autonomy plan 2.7)
-- ════════════════════════════════════════════════════════════════════════
-- How often a machine identifier's top taxon matches the taxon the
-- community settled on. Read-only over identifications/taxa/user_expertise:
-- it does not touch recompute_consensus or the RG floor.
--   final        per observation, the community winner computed the same way
--                recompute_consensus does (votes = rows with validated_by;
--                expert-in-lineage weight 3, else 1; unique top score;
--                score >= 2 and >= 2 validators). Computed here rather than
--                read from is_research_grade, because that flag only lands on
--                the primary row when its taxon already equals the winner, so
--                observations where the machine was wrong would drop out.
--   machine top  per (observation, source) the highest-confidence non-human
--                identification created before the first community vote, so
--                a re-run that could see the community answer is not scored.
--   kingdom      kingdom of the final taxon.
--   n            observations where that source made a call and a final exists
--   n_exact      machine taxon = final taxon
--   n_ancestor   machine taxon is a strict ancestor of the final taxon
--                (right lineage, coarser rank)
-- Access: service_role only. The table has RLS enabled and NO policy, and
-- both objects are REVOKEd from anon/authenticated, so no new policy ships.
CREATE OR REPLACE VIEW public.ai_accuracy
WITH (security_invoker = true) AS
WITH votes AS (
  SELECT i.observation_id, i.taxon_id, i.created_at,
         i.validated_by,
         CASE WHEN EXISTS (
                SELECT 1 FROM public.user_expertise ue
                  JOIN public.taxa t ON t.id = i.taxon_id
                 WHERE ue.user_id = i.validated_by
                   AND ue.taxon_id = ANY (array_prepend(t.id, t.ancestor_path)))
              THEN 3.0 ELSE 1.0 END AS weight
    FROM public.identifications i
   WHERE i.taxon_id IS NOT NULL
     AND i.validated_by IS NOT NULL
),
scored AS (
  SELECT observation_id, taxon_id,
         sum(weight)                  AS score,
         count(DISTINCT validated_by) AS validators
    FROM votes
   GROUP BY observation_id, taxon_id
),
ranked AS (
  SELECT s.*,
         rank()   OVER (PARTITION BY observation_id ORDER BY score DESC) AS rk,
         count(*) OVER (PARTITION BY observation_id, score)              AS same_score
    FROM scored s
),
final AS (
  SELECT r.observation_id, r.taxon_id,
         (SELECT min(v.created_at) FROM votes v
           WHERE v.observation_id = r.observation_id) AS first_vote_at
    FROM ranked r
   WHERE r.rk = 1 AND r.same_score = 1
     AND r.score >= 2.0 AND r.validators >= 2
),
machine AS (
  SELECT DISTINCT ON (i.observation_id, i.source)
         i.observation_id, i.source, i.taxon_id
    FROM public.identifications i
    JOIN final f ON f.observation_id = i.observation_id
   WHERE i.source <> 'human'
     AND i.taxon_id IS NOT NULL
     AND i.validated_by IS NULL
     AND i.created_at < f.first_vote_at
   ORDER BY i.observation_id, i.source, i.confidence DESC NULLS LAST, i.created_at ASC
)
SELECT m.source,
       COALESCE(t.kingdom, 'unknown')                              AS kingdom,
       count(*)::integer                                           AS n,
       count(*) FILTER (WHERE m.taxon_id = f.taxon_id)::integer    AS n_exact,
       count(*) FILTER (
         WHERE m.taxon_id <> f.taxon_id
           AND m.taxon_id = ANY (COALESCE(t.ancestor_path, '{}'::uuid[]))
       )::integer                                                  AS n_ancestor,
       round(count(*) FILTER (WHERE m.taxon_id = f.taxon_id)::numeric
             / count(*), 4)                                        AS exact_rate
  FROM machine m
  JOIN final f        ON f.observation_id = m.observation_id
  LEFT JOIN public.taxa t ON t.id = f.taxon_id
 GROUP BY m.source, COALESCE(t.kingdom, 'unknown');

REVOKE ALL ON public.ai_accuracy FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.ai_accuracy TO service_role;

COMMENT ON VIEW public.ai_accuracy IS
  'Plan 2.7: per identification source and kingdom, how often the machine top '
  'taxon (made before any community vote) matches the community consensus '
  'taxon (recompute_consensus weighting and RG thresholds). Cumulative. '
  'service_role only; weekly snapshots in ai_accuracy_weekly.';

-- One row set per ISO week (iso_week = the Monday, UTC). Each row is the
-- cumulative ai_accuracy view as of the snapshot, so week-over-week
-- deltas show drift.
CREATE TABLE IF NOT EXISTS public.ai_accuracy_weekly (
  iso_week    date        NOT NULL CHECK (extract(isodow FROM iso_week) = 1),
  source      text        NOT NULL,
  kingdom     text        NOT NULL,
  n           integer     NOT NULL,
  n_exact     integer     NOT NULL,
  n_ancestor  integer     NOT NULL,
  exact_rate  numeric(5,4),
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (iso_week, source, kingdom)
);

ALTER TABLE public.ai_accuracy_weekly ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_accuracy_weekly FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_accuracy_weekly TO service_role;

-- Public per-source totals for /metrics/ (autonomy plan 2.8). Only sources
-- with n >= 50 (MIN_N_THRESHOLD in src/lib/peer-norms.ts) are ever written,
-- so small samples stay in the service_role-only table above. Aggregates
-- only: no observation, user or location data. Written by
-- snapshot_ai_accuracy(); readable by anyone.
CREATE TABLE IF NOT EXISTS public.ai_accuracy_public (
  iso_week    date        NOT NULL CHECK (extract(isodow FROM iso_week) = 1),
  source      text        NOT NULL,
  n           integer     NOT NULL CHECK (n >= 50),
  n_exact     integer     NOT NULL,
  exact_rate  numeric(5,4),
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (iso_week, source)
);

ALTER TABLE public.ai_accuracy_public ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_accuracy_public FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.ai_accuracy_public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_accuracy_public TO service_role;
DROP POLICY IF EXISTS ai_accuracy_public_read ON public.ai_accuracy_public;
CREATE POLICY ai_accuracy_public_read ON public.ai_accuracy_public
  FOR SELECT TO anon, authenticated USING (true);

-- Replaces the given week's rows with the current view, so a re-run in the
-- same week (manual or a retried cron) converges on one row set. Returns
-- the number of rows written.
CREATE OR REPLACE FUNCTION public.snapshot_ai_accuracy(
  p_week date DEFAULT date_trunc('week', now() AT TIME ZONE 'UTC')::date
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_week date := date_trunc('week', p_week)::date;
  v_rows integer;
BEGIN
  DELETE FROM public.ai_accuracy_weekly WHERE iso_week = v_week;
  INSERT INTO public.ai_accuracy_weekly
    (iso_week, source, kingdom, n, n_exact, n_ancestor, exact_rate)
  SELECT v_week, a.source, a.kingdom, a.n, a.n_exact, a.n_ancestor, a.exact_rate
    FROM public.ai_accuracy a;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  -- Public per-source totals, n >= 50 only (see ai_accuracy_public).
  DELETE FROM public.ai_accuracy_public WHERE iso_week = v_week;
  INSERT INTO public.ai_accuracy_public (iso_week, source, n, n_exact, exact_rate)
  SELECT v_week, w.source, sum(w.n)::integer, sum(w.n_exact)::integer,
         round(sum(w.n_exact)::numeric / sum(w.n), 4)
    FROM public.ai_accuracy_weekly w
   WHERE w.iso_week = v_week
   GROUP BY w.source
  HAVING sum(w.n) >= 50;

  RETURN v_rows;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.snapshot_ai_accuracy(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_ai_accuracy(date) TO service_role;

-- ════════════════════════════════════════════════════════════════════════
-- SERVICE_ROLE-ONLY DEFINER FUNCTIONS
-- ════════════════════════════════════════════════════════════════════════
-- Functions whose definition grants EXECUTE only to service_role (or that
-- are only called from Edge Functions with the service-role client, from
-- pg_cron, or from other SECURITY DEFINER functions). Default privileges
-- grant every new function to `authenticated`, so it is taken back here,
-- after every definition. An apply does not re-grant it
-- (tests/sql/apply-window-watch.sql). Verified per function: every Edge Function caller
-- uses a service-role client; no SECURITY INVOKER function, view, policy or
-- trigger running as anon/authenticated calls it; src/ has no .rpc() to it.
-- The three sponsorship karma trigger functions are listed too: they are
-- SECURITY DEFINER and fire as triggers, never through rpc().
-- Enforced by check 4 in infra/lint-schema-security.sql.
DO $restore_service_role_only$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    -- Location privacy (2026-12): place/project assignment helpers, called
    -- from the observation triggers and the backfill only.
    'public.observation_place_for(geography,text)',
    'public.observation_project_for(uuid,text,geography)',
    'public.observation_project_allowed(uuid,uuid,text,geography)',
    'public.prune_orphan_auto_places(uuid)',
    'public.digest_unsubscribe(uuid)',
    'public.digest_followee_observations(uuid,integer)',
    'public.add_karma_simple(uuid,numeric,text)',
    'public.award_pool_donation_karma()',
    'public.award_sponsor_karma()',
    'public.award_sponsorship_base_karma()',
    'public.admin_platform_metrics()',
    'public.auto_revoke_expired_roles()',
    'public.award_karma(uuid,uuid,uuid,text,numeric)',
    'public.badge_eligible_birthday_observation(uuid)',
    'public.badge_eligible_kingdom_diversity(integer)',
    'public.badge_eligible_kingdom_first(text)',
    'public.badge_eligible_midnight_observation(uuid)',
    'public.badge_eligible_rg_count(text,text,integer)',
    'public.badge_eligible_species_count(integer)',
    'public.badge_eligible_state_diversity(integer)',
    'public.badge_eligible_streak(integer)',
    'public.compute_admin_health_digest()',
    'public.consume_pool_slot(uuid)',
    'public.consume_rate_limit_token(uuid,numeric,numeric,numeric)',
    'public.create_vault_secret(text,text)',
    'public.delete_vault_secret(uuid)',
    'public.detect_admin_anomalies()',
    'public.digest_recipients()',
    'public.dispatch_admin_webhooks(text,jsonb)',
    'public.expire_stale_proposals()',
    'public.increment_rate_limit_bucket(uuid,public.ai_provider,timestamp with time zone)',
    'public.list_admin_cron_runs(integer)',
    'public.platform_status_metrics()',
    'public.read_vault_secret(uuid)',
    'public.recompute_probable_taxa_cache()',
    'public.recompute_taxa_rarity()',
    'public.recompute_user_metrics_percentile()',
    'public.recompute_user_stats()',
    'public.reconcile_webhook_deliveries()',
    'public.refresh_taxon_ranges()',
    'public.refresh_taxon_rarity()',
    'public.resolve_sponsorship(uuid,public.ai_provider)',
    'public.upsert_vault_secret_by_name(text,text)',
    'public.delete_photo_atomic(uuid,uuid,boolean)',
    -- No caller anywhere (src, Edge Functions, CLI, Worker); as a definer it
    -- counted every observation regardless of RLS. Retired from the
    -- anon/authenticated allowlist when get_my_profile() was added.
    'public.get_species_stats(uuid)'
  ] LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_fn);
  END LOOP;
END
$restore_service_role_only$;

-- prune_old_notifications() is cron-only; its earlier revoke covers
-- authenticated but not anon's explicit default-privilege grant.
REVOKE EXECUTE ON FUNCTION public.prune_old_notifications() FROM PUBLIC, anon;

-- get_own_observation_locations() is for signed-in owners (2026-06 audit F1,
-- asserted in tests/sql/rls.sql); its definition revokes only PUBLIC, which
-- leaves anon's default-privilege grant in place.
REVOKE EXECUTE ON FUNCTION public.get_own_observation_locations(uuid[]) FROM anon;

-- SECURITY DEFINER functions for signed-in users: each reads auth.uid() or is
-- only called by signed-in pages, the console or service_role, and no
-- signed-out page calls it. Supabase's default privileges give anon an
-- explicit EXECUTE that the definitions' `REVOKE ... FROM PUBLIC` leaves in
-- place, so anon is revoked here, after every definition. authenticated
-- keeps its grant. profile_pokedex_with_missing() is deliberately absent:
-- public pokedex pages (/u/dex) call it signed out, gated by can_see_facet().
-- Also kept for anon on purpose: has_karma_privilege() (evaluated inside RLS
-- policies on role public) and chat_find_location() (granted to anon by its
-- definition). Asserted in tests/sql/rls.sql.
DO $revoke_anon_signed_in_only$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.claude_eligibility()',
    'public.compute_user_impact(uuid)',
    'public.get_my_percentiles()',
    'public.get_my_percentiles(text)',
    'public.has_active_sponsorship(public.ai_provider)',
    'public.list_admin_cron_runs_guarded(integer)',
    'public.list_user_impact_obs(uuid,text,integer,integer)',
    'public.pool_beneficiaries(uuid,date)',
    'public.pool_daily_usage(uuid)',
    'public.profile_karma_breakdown(uuid,interval)',
    'public.record_surprise_event(uuid,text,jsonb)',
    'public.set_credential_personal(uuid,boolean)',
    'public.suggest_pokedex_target(uuid)',
    'public.surprise_count_today()',
    'public.touch_user_activity()',
    'public.update_observation_location(uuid,double precision,double precision)',
    'public.upsert_primary_identification(uuid,text,uuid,numeric,text,jsonb)',
    'public.upsert_project(text,text,text,text,text,text,jsonb)',
    'public.recompute_streak(uuid)',
    'public.recompute_consensus(uuid)',
    'public.compute_moderator_trust_score(uuid)',
    'public.pool_top_taxa(uuid)',
    'public.daily_challenge_for_user(uuid)'
  ] LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', v_fn);
  END LOOP;
END
$revoke_anon_signed_in_only$;

-- ════════════════════════════════════════════════════════════════════════
-- SPONSORSHIPS COLUMN-LEVEL SELECT
-- ════════════════════════════════════════════════════════════════════════
-- sponsorships_public_read shows active public sponsorships to anon and
-- authenticated; the row's credential_id (a sponsor_credentials id) is not
-- for them. Clients only read id / sponsor_id here; the sponsorships Edge
-- Function reads full rows with service_role, which keeps its table grant.
-- Like the observations block below, this must come after the blanket
-- `GRANT SELECT ON ALL TABLES` near the top, which re-grants on every apply.
-- MAINTENANCE: a new sponsorships column must be added to this list.
REVOKE SELECT ON public.sponsorships FROM anon, authenticated;
GRANT SELECT (
  id, sponsor_id, beneficiary_id, provider, monthly_call_cap, priority,
  status, paused_reason, paused_at, beneficiary_public, sponsor_public,
  created_at, updated_at
) ON public.sponsorships TO anon, authenticated;

-- sponsor_pools: clients may create a pool naming only these columns (status,
-- usage and timestamps are the server's; see sponsor_pools_client_insert_guard)
-- and may only change status (pause/resume); every other write goes through
-- the sponsorships Edge Function as service_role. After the blanket table
-- grant near the top, which re-grants on each apply.
REVOKE INSERT, UPDATE, DELETE ON public.sponsor_pools FROM anon, authenticated;
GRANT INSERT (
  sponsor_id, credential_id, total_cap, preferred_model, daily_user_cap, monthly_reset
) ON public.sponsor_pools TO authenticated;
GRANT UPDATE (status) ON public.sponsor_pools TO authenticated;

-- media_files: every column but the photo's own GPS position (gps_lat,
-- gps_lng), which observations already publish coarsened and only to the
-- right readers. Same column-list pattern as observations below, after the
-- blanket table grant that re-grants on each apply. Any new media_files
-- column must be added here too; client code selects explicit columns.
REVOKE SELECT ON public.media_files FROM anon, authenticated;
GRANT SELECT (
  id,
  observation_id,
  media_type,
  url,
  thumbnail_url,
  original_filename,
  mime_type,
  file_size_bytes,
  duration_s,
  sample_rate_hz,
  resolution_px,
  exif_data,
  gps_alt,
  captured_at,
  device_make,
  device_model,
  gps_direction_deg,
  metadata_redacted,
  sort_order,
  is_primary,
  source_photo_id,
  created_at,
  deleted_at
) ON public.media_files TO anon, authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- OBSERVATIONS COLUMN-LEVEL SELECT (2026-06 audit F1)
-- ════════════════════════════════════════════════════════════════════════
-- RLS gates rows, not columns. obs_public_read admits sensitive rows (the
-- ones with location_obscured set), and the blanket table-level SELECT
-- grant near the top of this file exposed the precise `location` column on
-- exactly those rows. Column-level REVOKE does NOT subtract from a
-- table-level GRANT, so the mechanism is: revoke table-level SELECT, then
-- re-grant an explicit column list that excludes `location`.
--
-- Readers use `location_public` (generated column, defined right after the
-- observations CREATE TABLE). Owners read their own precise coords via the
-- SECURITY DEFINER `get_own_observation_locations()` RPC. INSERT/UPDATE/
-- DELETE grants are untouched — owners still write `location` directly
-- (and via update_observation_location()).
--
-- This block MUST stay at the END of the file: it enumerates columns that
-- are added by ALTER TABLE statements scattered above, and the blanket
-- `GRANT SELECT ON ALL TABLES` near the top re-grants table-level SELECT
-- on every replay, which this block then narrows again.
--
-- ⚠ MAINTENANCE: any future `ALTER TABLE public.observations ADD COLUMN`
-- must ALSO add the column here (unless it is derived from the precise
-- location, like country_code, which is listed below as omitted), or anon/authenticated reads of it will
-- fail with "permission denied" in production (PostgREST `select=*`
-- expands to ALL columns and fails outright if any is ungranted — client
-- code must use explicit column lists on this table).
REVOKE SELECT ON public.observations FROM anon, authenticated;
GRANT SELECT (
  id,
  observer_id,
  observed_at,
  location_obscured,
  location_public,
  accuracy_m,
  altitude_m,
  location_source,
  state_province,
  municipality,
  primary_taxon_id,
  obscure_level,
  habitat,
  weather,
  notes,
  individual_count,
  evidence_type,
  content_sensitive,
  license,
  moon_phase,
  moon_illumination,
  photoperiod_hours,
  temp_celsius,
  precipitation_24h_mm,
  precipitation_7d_mm,
  days_since_rain,
  post_rain_flag,
  weather_tag,
  ndvi_value,
  phenological_season,
  fire_proximity_km,
  captured_at,
  device_make,
  device_model,
  gps_direction_deg,
  media_quality_score,
  sync_status,
  app_version,
  device_os,
  created_at,
  updated_at,
  review_requested,
  establishment_means,
  hidden,
  hidden_reason,
  hidden_at,
  hidden_by,
  last_material_edit_at,
  project_id,
  place_id,
  identification_status,
  is_range_extension,
  life_stage,
  vital_status
  -- country_code is deliberately omitted: it is derived from the precise
  -- location (fill_observation_country_code), which clients may not read.
  -- locality and camera_station_id are omitted too: column grants cannot
  -- depend on the row, and on an obscured row both say more than its
  -- public point. No client reads either; owners write them.
  -- obscure_level_requested is omitted too: what an observer asked for is
  -- theirs, and obscure_level already says what applies.
) ON public.observations TO anon, authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- NOTIFICATION PREFERENCE LOOKUP (push consent, 2026-12-21)
-- ════════════════════════════════════════════════════════════════════════
-- streak-push and kairos-fire have called notification_prefs_get() since
-- #870, but no commit ever created it. Every call errored, the callers
-- treated "not false" as consent, and people who had turned a push off in
-- Profile → Notifications still got it. The Edge Functions now also fail
-- closed (supabase/functions/_shared/push-consent.ts).
--
-- Opt-out model, as the UI documents: a missing key (or a missing users
-- row) means on. Only the Edge Functions call it (service_role): it takes
-- any user id. SQL, so the search_path pin is belt and braces.
CREATE OR REPLACE FUNCTION public.notification_prefs_get(p_uid uuid, p_channel text, p_trigger text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT COALESCE(
    (SELECT (u.notification_prefs -> p_channel ->> p_trigger)::boolean
       FROM public.users u WHERE u.id = p_uid),
    true
  );
$$;

REVOKE EXECUTE ON FUNCTION public.notification_prefs_get(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notification_prefs_get(uuid, text, text) TO service_role;

-- ============================================================
-- Edge Function RPCs that were called but never defined
-- ============================================================
-- Found by tests/unit/edge-function-rpcs-exist.test.ts. Both are service_role
-- only.

-- ── observations.country_code (#867, adopted 2026-12-21) ─────────────────
-- #867 (May 2026) was applied to production by hand: this column, a trigger
-- filling it, and an earlier badge predicate. The owner chose to adopt it,
-- so the schema now defines all of it, with one rule for "the country of a
-- point" shared by the trigger, the backfill and the badge predicate.
-- The column is derived from the precise location, so it stays out of the
-- anon/authenticated column grant on observations (end of this file).
ALTER TABLE public.observations ADD COLUMN IF NOT EXISTS country_code text;

-- The country of a point: the two-letter code of the smallest
-- system-imported place covering it (created_by IS NULL: users may insert
-- and edit their own places with any type, source and code, but cannot clear
-- created_by), or NULL. Not observations.place_id: that is the smallest
-- place of any creator, often a user-drawn or country-less one. The code
-- must look like ISO 3166-1 alpha-2; iso_countries is not used because its
-- seed (the country pickers) lacks codes the WDPA importer writes (BZ).
-- Planar area only orders candidates, as in assign_observation_place().
-- INVOKER: places is readable by every role (places_public_read).
CREATE OR REPLACE FUNCTION public.country_code_at(p_location geography)
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT upper(btrim(pl.country_code))
    FROM public.places pl
   WHERE p_location IS NOT NULL
     AND pl.created_by IS NULL
     AND pl.place_type <> 'h3_cell'
     AND upper(btrim(pl.country_code)) ~ '^[A-Z]{2}$'
     AND ST_Covers(pl.geometry, p_location)
   ORDER BY ST_Area(pl.geometry::geometry) ASC, pl.id
   LIMIT 1;
$$;

-- Only writers need it (the trigger runs as the inserting role; anon cannot
-- insert observations): no anonymous RPC calls doing geography work.
REVOKE EXECUTE ON FUNCTION public.country_code_at(geography) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.country_code_at(geography) TO authenticated, service_role;

-- If the schema's trigger and function are not both in place yet (first
-- apply over production's #867 objects, or later drift), stored codes may
-- come from another rule: drop the schema's CHECK so the backfill below,
-- which runs whenever that CHECK is absent, reconverges every row before it
-- is recreated. Recorded in the catalog, not session state, so it holds
-- however the file is run.
DO $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_trigger tg JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
        WHERE tg.tgrelid = 'public.observations'::regclass
          AND tg.tgname = 'fill_observation_country_code_trigger' AND NOT tg.tgisinternal
          AND pg_get_triggerdef(tg.oid) LIKE '%BEFORE INSERT OR UPDATE OF location, country_code%'
          AND p.prosrc LIKE '%country_code_at(NEW.location)%')
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_trigger tg
        WHERE tg.tgrelid = 'public.observations'::regclass AND NOT tg.tgisinternal
          AND tg.tgname <> 'fill_observation_country_code_trigger'
          AND tg.tgfoid = to_regprocedure('public.fill_observation_country_code()')) THEN
    ALTER TABLE public.observations DROP CONSTRAINT IF EXISTS observations_country_code_check;
  END IF;
END
$$;

-- Keeps country_code derived: computed on every INSERT, and on every UPDATE
-- that touches location or country_code itself (so a client cannot store
-- its own value through the table-level INSERT/UPDATE grants). NULL when no
-- coded system place covers the point.
-- INVOKER: every role that writes observations can read places.
CREATE OR REPLACE FUNCTION public.fill_observation_country_code()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT'
     OR NEW.location IS DISTINCT FROM OLD.location
     OR NEW.country_code IS DISTINCT FROM OLD.country_code THEN
    NEW.country_code := public.country_code_at(NEW.location);
  END IF;
  RETURN NEW;
END
$$;

-- PUBLIC gets EXECUTE by default; production has no PUBLIC grant (drift
-- report, 2026-12-21). It only runs as a trigger, which needs no EXECUTE.
REVOKE EXECUTE ON FUNCTION public.fill_observation_country_code() FROM PUBLIC;

-- Converge the trigger: production's hand-made trigger is
-- tg_fill_obs_country_code (drift report, 2026-12-21; #867 had proposed
-- fill_observation_country_code_trigger), so every
-- other user trigger on observations that runs this function is dropped,
-- then the canonical one is (re)created. A trigger running another function
-- that also assigns NEW.country_code may do more than that, so it is not
-- dropped blindly: the apply warns, and db-sentinel.sql fails until someone
-- reviews it (adopt its other work, then drop it).
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT tg.tgname
      FROM pg_catalog.pg_trigger tg
     WHERE tg.tgrelid = 'public.observations'::regclass
       AND NOT tg.tgisinternal
       AND tg.tgname <> 'fill_observation_country_code_trigger'
       AND tg.tgfoid = 'public.fill_observation_country_code()'::regprocedure
  LOOP
    EXECUTE format('DROP TRIGGER %I ON public.observations', t.tgname);
  END LOOP;

  FOR t IN
    SELECT tg.tgname, tg.tgfoid::regprocedure AS fn
      FROM pg_catalog.pg_trigger tg
      JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
     WHERE tg.tgrelid = 'public.observations'::regclass
       AND NOT tg.tgisinternal
       AND tg.tgfoid <> 'public.fill_observation_country_code()'::regprocedure
       AND p.prosrc ~* '(?n)(NEW\.country_code\s*:=|INTO\s+NEW\.country_code\M|(^|;|\mBEGIN|\mTHEN|\mELSE|\mLOOP)\s*NEW\.country_code\s*=)'
  LOOP
    RAISE WARNING 'observations trigger % (%) also sets country_code; review and drop it (db-sentinel fails until then)',
      t.tgname, t.fn;
  END LOOP;
END
$$;

-- CREATE OR REPLACE (PG14+), not DROP + CREATE: no moment without the trigger
-- in which a write could store a client's code unchecked.
CREATE OR REPLACE TRIGGER fill_observation_country_code_trigger
  BEFORE INSERT OR UPDATE OF location, country_code ON public.observations
  FOR EACH ROW EXECUTE FUNCTION public.fill_observation_country_code();

-- #867 also left a CHECK constraint and an index on country_code in
-- production (observations_country_code_check, idx_obs_country_code), with
-- definitions not known here. They are converged by what they cover, not by
-- name: every CHECK constraint and index on observations that involves
-- country_code alone (or, for the index, bears its name) and is not exactly
-- the schema's is dropped here, before
-- the backfill (so a stricter or different check cannot reject the rule's
-- values); whatever is missing is created after it.
DO $$
DECLARE
  att smallint;
  r record;
BEGIN
  SELECT a.attnum INTO att FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.observations'::regclass AND a.attname = 'country_code' AND NOT a.attisdropped;

  FOR r IN
    SELECT c.conname FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'public.observations'::regclass
       AND c.contype = 'c'
       AND c.conkey = ARRAY[att]
       AND NOT (c.conname = 'observations_country_code_check'
                AND pg_get_constraintdef(c.oid) = 'CHECK ((country_code ~ ''^[A-Z]{2}$''::text))')
  LOOP
    EXECUTE format('ALTER TABLE public.observations DROP CONSTRAINT %I', r.conname);
  END LOOP;

  FOR r IN
    SELECT ic.relname FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
     WHERE i.indrelid = 'public.observations'::regclass
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conindid = i.indexrelid)
       AND (ic.relname = 'idx_obs_country_code'
            OR ARRAY(SELECT DISTINCT d.refobjsubid FROM pg_catalog.pg_depend d
                      WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = i.indexrelid
                        AND d.refobjid = 'public.observations'::regclass AND d.refobjsubid > 0) = ARRAY[att::int])
       AND NOT (ic.relname = 'idx_obs_country_code'
                AND pg_get_indexdef(i.indexrelid) = 'CREATE INDEX idx_obs_country_code ON public.observations USING btree (country_code)')
  LOOP
    EXECUTE format('DROP INDEX public.%I', r.relname);
  END LOOP;
END
$$;

-- Converge stored values to the rule whenever the schema's CHECK is absent:
-- a fresh install, the first apply over production's #867 objects, or a
-- drifted constraint just dropped above. That is exactly when stored values
-- may not satisfy it; once the CHECK exists, the trigger keeps every write
-- on the rule, so a routine apply does no per-row work. Decided from the
-- catalog, not session state, so it holds however the file is run. Covers
-- rows with no code yet, codes from production's earlier trigger, and stale
-- ones; a row is written only when its stored value differs from the rule
-- (computed once per row). To reconverge after importing places, drop the
-- constraint and apply (docs/runbooks/schema-drift.md). Skipped, with the CHECK below, while another trigger still sets
-- country_code (it would run on every row written; see the warning above).
-- Side effects checked against every UPDATE trigger on observations defined
-- in this file, and production has no other (drift report, 2026-12-21): only
-- observations_material_edit_check_trg fires (BEFORE UPDATE, any column),
-- and it acts only when location, observed_at or primary_taxon_id change;
-- fill_observation_country_code_trigger recomputes the same value; the
-- others fire on INSERT, UPDATE OF sync_status or UPDATE OF location.
-- observations is not in the supabase_realtime publication.
DO $$
BEGIN
  IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger tg JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
       WHERE tg.tgrelid = 'public.observations'::regclass AND NOT tg.tgisinternal
         AND tg.tgname <> 'fill_observation_country_code_trigger'
         AND p.prosrc ~* '(?n)(NEW\.country_code\s*:=|INTO\s+NEW\.country_code\M|(^|;|\mBEGIN|\mTHEN|\mELSE|\mLOOP)\s*NEW\.country_code\s*=)') THEN
    RAISE WARNING 'country_code backfill and CHECK skipped: another observations trigger sets country_code';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                     WHERE conrelid = 'public.observations'::regclass
                       AND conname = 'observations_country_code_check') THEN
    UPDATE public.observations o
       SET country_code = c.code
      FROM (
        SELECT x.id, public.country_code_at(x.location) AS code
          FROM public.observations x
         WHERE x.location IS NOT NULL OR x.country_code IS NOT NULL
      ) c
     WHERE o.id = c.id
       AND o.country_code IS DISTINCT FROM c.code;
  END IF;
END
$$;

-- The rule only ever yields NULL or two upper-case letters, so this
-- validates against every row the backfill has converged.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.observations'::regclass
                    AND conname = 'observations_country_code_check')
     AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger tg JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
       WHERE tg.tgrelid = 'public.observations'::regclass AND NOT tg.tgisinternal
         AND tg.tgname <> 'fill_observation_country_code_trigger'
         AND p.prosrc ~* '(?n)(NEW\.country_code\s*:=|INTO\s+NEW\.country_code\M|(^|;|\mBEGIN|\mTHEN|\mELSE|\mLOOP)\s*NEW\.country_code\s*=)') THEN
    ALTER TABLE public.observations
      ADD CONSTRAINT observations_country_code_check CHECK (country_code ~ '^[A-Z]{2}$');
  END IF;
END
$$;
CREATE INDEX IF NOT EXISTS idx_obs_country_code ON public.observations USING btree (country_code);

-- award-badges "country_diversity" (Globetrotter, #867): observers with synced
-- observations in at least p_min distinct countries (none when p_min is NULL),
-- each observation's country being country_code_at(location), evaluated
-- live. Limitation: observations outside
-- every coded system place (today mostly Mexican protected areas) count for
-- no country; full coverage needs a country-boundary dataset.
-- INVOKER: the only caller is service_role, which bypasses RLS.
-- Production drift: #867 (May 2026) was applied by hand and never committed.
-- Production has its own badge_eligible_country_diversity(integer) whose
-- parameter has a DEFAULT, and CREATE OR REPLACE cannot remove a parameter
-- default ("cannot remove parameter defaults from existing function"), which
-- stopped db-apply at this statement. So it is dropped first, but only when
-- it cannot be replaced in place (a parameter default, or another return
-- type); otherwise CREATE OR REPLACE keeps its OID and ACL, with no window
-- where it is missing or has default grants. Dropping is safe: the only
-- caller (award-badges) always passes p_min, the out-of-band version never
-- awarded anything (no Globetrotter rows exist), and a plain DROP (no
-- CASCADE) fails loudly if anything depends on it.
-- The same migration's column and trigger are adopted above (see
-- docs/runbooks/schema-drift.md).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = to_regprocedure('public.badge_eligible_country_diversity(integer)')
       AND (p.pronargdefaults > 0 OR NOT p.proretset OR p.prorettype <> 'uuid'::regtype)
  ) THEN
    DROP FUNCTION public.badge_eligible_country_diversity(integer);
  END IF;
END
$$;
CREATE OR REPLACE FUNCTION public.badge_eligible_country_diversity(p_min integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
  -- country_code_at(location) for every observation, as one set-based join
  -- rather than a call per row (it cannot be inlined), evaluated live so a
  -- place imported or corrected later counts at once and a badge is never
  -- awarded from a stale stored code. Must stay the same rule as
  -- country_code_at(); tests/sql/edge-function-rpcs.sql asserts they agree.
  -- One country per observation, so a sighting where neighbouring
  -- countries' places overlap counts once.
  SELECT oc.observer_id
    FROM (
      SELECT DISTINCT ON (o.id) o.observer_id, upper(btrim(pl.country_code)) AS code
        FROM public.observations o
        JOIN public.places pl
          ON pl.created_by IS NULL
         AND pl.place_type <> 'h3_cell'
         AND upper(btrim(pl.country_code)) ~ '^[A-Z]{2}$'
         AND ST_Covers(pl.geometry, o.location)
       WHERE o.sync_status = 'synced'
         AND o.location IS NOT NULL
       ORDER BY o.id, ST_Area(pl.geometry::geometry) ASC, pl.id
    ) oc
   WHERE p_min IS NOT NULL
   GROUP BY oc.observer_id
  HAVING count(DISTINCT oc.code) >= GREATEST(p_min, 1);
$$;

REVOKE EXECUTE ON FUNCTION public.badge_eligible_country_diversity(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.badge_eligible_country_diversity(integer) TO service_role;

-- recompute-user-stats (#713) refreshes its materialized views through this.
-- REFRESH needs the view's owner, which service_role is not, hence DEFINER.
-- Only the views named below can be refreshed: the argument is compared
-- against a fixed list and each branch runs a static statement, so no
-- caller-supplied identifier ever reaches SQL. CONCURRENTLY (readers are not
-- blocked; both views have the unique index it needs) once the view is
-- populated, a plain REFRESH before that.
CREATE OR REPLACE FUNCTION public.refresh_materialized_view_safely(view_name text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_populated boolean;
BEGIN
  IF view_name IS NULL OR view_name NOT IN ('mv_user_observation_counts', 'mv_recent_species') THEN
    RAISE EXCEPTION 'refresh_materialized_view_safely: "%" is not a refreshable view', view_name
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT m.ispopulated INTO v_populated
    FROM pg_catalog.pg_matviews m
   WHERE m.schemaname = 'public' AND m.matviewname = view_name;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'refresh_materialized_view_safely: public.% does not exist', view_name
      USING ERRCODE = 'undefined_table';
  END IF;

  IF view_name = 'mv_user_observation_counts' THEN
    IF v_populated THEN
      REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv_user_observation_counts;
    ELSE
      REFRESH MATERIALIZED VIEW public.mv_user_observation_counts;
    END IF;
  ELSE
    IF v_populated THEN
      REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv_recent_species;
    ELSE
      REFRESH MATERIALIZED VIEW public.mv_recent_species;
    END IF;
  END IF;
END
$$;

REVOKE EXECUTE ON FUNCTION public.refresh_materialized_view_safely(text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.refresh_materialized_view_safely(text) TO service_role;

-- ════════════════════════════════════════════════════════════════════════
-- ANON TABLE PRIVILEGES (end of file)
-- ════════════════════════════════════════════════════════════════════════
-- The same revokes as near the top, now that every table exists. On a
-- Supabase project every table is created with ALL granted to anon (default
-- privileges), so a fresh install kept these on the ~100 tables created
-- after the early revoke until a second apply. anon writes nothing directly;
-- RLS stays the gate for reads. db-validate asserts the result after one
-- apply.
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE INSERT, UPDATE, DELETE          ON ALL TABLES IN SCHEMA public FROM anon;

-- ════════════════════════════════════════════════════════════════════════
-- AUTHENTICATED / ANON GRANT HARDENING (end of file)
-- ════════════════════════════════════════════════════════════════════════
-- Supabase's default privileges give authenticated ALL on every table and
-- anon ALL on every sequence. TRUNCATE ignores RLS, and REFERENCES/TRIGGER
-- are DDL-only; no function or client path uses them. anon inserts nothing,
-- so it needs no sequence USAGE (nextval) or UPDATE (setval); it keeps
-- SELECT. authenticated's sequence privileges are untouched.
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES    IN SCHEMA public FROM authenticated;
REVOKE USAGE, UPDATE                 ON ALL SEQUENCES IN SCHEMA public FROM anon;

-- ════════════════════════════════════════════════════════════════════════
-- ARCHIVED LEFTOVERS (#766 and other out-of-band objects)
-- ════════════════════════════════════════════════════════════════════════
-- Production kept objects this file no longer (or never) defines: the
-- tables cascade_config and taxon_pair_disambiguations and the functions
-- nearby_similar_species (an orphan of #766, SECURITY DEFINER) and
-- jsonb_to_geography. Nothing references them. The owner approved removing
-- them (2026-12-21) with recovery kept, so they are moved to a private
-- `archive` schema rather than dropped, with every client privilege revoked.
-- Droppable after 2027-03-31. Restore one with ALTER ... SET SCHEMA public
-- (docs/runbooks/schema-drift.md).
--
-- The move aborts, changing nothing, if anything outside the leftovers
-- still references them (a view, a public function body, a cron command, a
-- trigger, column default, policy, constraint, foreign key, or a use of a
-- leftover table's row type). It is skipped with a warning, changing
-- nothing, if the applying role does not own every leftover or if any of
-- their names is already taken in archive. Only public's function bodies are
-- scanned (Supabase-managed schemas never name these), and on pg_cron with
-- row-level security only the applying role's jobs are visible (warned).
-- db-sentinel.sql fails while any of them is in public.
CREATE SCHEMA IF NOT EXISTS archive;
REVOKE ALL ON SCHEMA archive FROM PUBLIC, anon, authenticated;
COMMENT ON SCHEMA archive IS
  'Objects removed from the schema but kept for recovery. Not exposed by PostgREST; no client privileges.';

-- A leftover still in public (not yet archived, the archive name taken, or
-- recreated by hand) gets no client privileges, which the blanket grants
-- above would otherwise re-open. Runs before the archive step so an abort
-- there cannot leave one callable.
DO $$
DECLARE
  o record;
BEGIN
  FOR o IN SELECT c.oid::regclass AS rel, pg_has_role(current_user, c.relowner, 'USAGE') AS owned
             FROM pg_catalog.pg_class c
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
              AND c.relname IN ('cascade_config', 'taxon_pair_disambiguations') LOOP
    IF o.owned THEN
      EXECUTE format('REVOKE ALL ON %s FROM PUBLIC, anon, authenticated', o.rel);
    ELSE
      RAISE WARNING '% not locked down: % does not own it', o.rel, current_user;
    END IF;
  END LOOP;
  FOR o IN SELECT p.oid::regprocedure AS fn, pg_has_role(current_user, p.proowner, 'USAGE') AS owned
             FROM pg_catalog.pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('nearby_similar_species', 'jsonb_to_geography') LOOP
    IF o.owned THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', o.fn);
    ELSE
      RAISE WARNING '% not locked down: % does not own it', o.fn, current_user;
    END IF;
  END LOOP;
END
$$;

DO $$
DECLARE
  leftover_tables constant text[] := ARRAY['cascade_config', 'taxon_pair_disambiguations'];
  leftover_funcs  constant text[] := ARRAY['nearby_similar_species', 'jsonb_to_geography'];
  tbls oid[];
  fns  oid[];
  typs oid[];
  seqs oid[];
  refs text[];
  jobs text[];
  t text;
  sig text;
BEGIN
  SELECT coalesce(array_agg(c.oid), '{}') INTO tbls
    FROM pg_catalog.pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
     AND c.relname = ANY (leftover_tables);
  SELECT coalesce(array_agg(p.oid), '{}') INTO fns
    FROM pg_catalog.pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY (leftover_funcs);

  IF cardinality(tbls) + cardinality(fns) = 0 THEN
    RETURN;
  END IF;

  -- Catalog dependencies on the leftovers from anything that is not part
  -- of a leftover table itself (its own indexes, constraints, defaults,
  -- triggers, policies and rules move with it).
  -- Row types too: a column or function argument of a leftover table's type
  -- depends on the type, not the table.
  SELECT coalesce(array_agg(t.oid), '{}') INTO typs
    FROM pg_catalog.pg_type t
   WHERE t.oid IN (SELECT c.reltype FROM pg_catalog.pg_class c WHERE c.oid = ANY (tbls))
      OR t.typelem IN (SELECT c.reltype FROM pg_catalog.pg_class c WHERE c.oid = ANY (tbls));

  -- Sequences a leftover table owns move with it, so whatever else uses
  -- them (another table's DEFAULT nextval) is a reference too.
  SELECT coalesce(array_agg(d.objid), '{}') INTO seqs
    FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_class s ON s.oid = d.objid
   WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.refobjid = ANY (tbls)
     AND d.deptype = 'a' AND s.relkind = 'S';

  SELECT coalesce(array_agg(DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid)), '{}') INTO refs
    FROM pg_catalog.pg_depend d
   WHERE ((d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = ANY (tbls || seqs))
       OR (d.refclassid = 'pg_catalog.pg_proc'::regclass  AND d.refobjid = ANY (fns))
       OR (d.refclassid = 'pg_catalog.pg_type'::regclass  AND d.refobjid = ANY (typs)))
     AND d.deptype IN ('n', 'a')
     AND NOT (d.classid = 'pg_catalog.pg_class'::regclass
              AND (d.objid = ANY (tbls)
                   OR EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indexrelid = d.objid AND i.indrelid = ANY (tbls))
                   OR d.objid = ANY (seqs)))
     AND NOT (d.classid = 'pg_catalog.pg_constraint'::regclass
              AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.oid = d.objid AND c.conrelid = ANY (tbls)))
     AND NOT (d.classid = 'pg_catalog.pg_attrdef'::regclass
              AND EXISTS (SELECT 1 FROM pg_catalog.pg_attrdef a WHERE a.oid = d.objid AND a.adrelid = ANY (tbls)))
     AND NOT (d.classid = 'pg_catalog.pg_trigger'::regclass
              AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.oid = d.objid AND g.tgrelid = ANY (tbls)))
     AND NOT (d.classid = 'pg_catalog.pg_policy'::regclass
              AND EXISTS (SELECT 1 FROM pg_catalog.pg_policy pl WHERE pl.oid = d.objid AND pl.polrelid = ANY (tbls)))
     AND NOT (d.classid = 'pg_catalog.pg_rewrite'::regclass
              AND EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.oid = d.objid AND r.ev_class = ANY (tbls)))
     AND NOT (d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = ANY (typs))
     -- One leftover depending on another (a SQL-standard function body
     -- reading a leftover table) is not an outside reference.
     AND NOT (d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = ANY (fns))
     -- Publication membership and extended statistics move with the table.
     AND d.classid NOT IN ('pg_catalog.pg_publication_rel'::regclass, 'pg_catalog.pg_statistic_ext'::regclass);

  -- Function bodies and pg_cron commands are not tracked as dependencies:
  -- scan public's functions (the schema's own code; Supabase-managed
  -- schemas never name these) and cron commands by name.
  refs := refs || ARRAY(
    SELECT 'function ' || p.oid::regprocedure::text
      FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.oid <> ALL (fns)
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend e
                        WHERE e.classid = 'pg_catalog.pg_proc'::regclass AND e.objid = p.oid AND e.deptype = 'e')
       AND p.prosrc ~* '\m(cascade_config|taxon_pair_disambiguations|nearby_similar_species|jsonb_to_geography)\M');
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = to_regclass('cron.job'))
       AND NOT (SELECT r.rolsuper OR r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
      RAISE WARNING 'cron.job has row-level security: only % jobs were checked for references to the leftovers', current_user;
    END IF;
    EXECUTE $q$SELECT coalesce(array_agg('cron job ' || coalesce(jobname, jobid::text)), '{}') FROM cron.job
               WHERE command ~* '\m(cascade_config|taxon_pair_disambiguations|nearby_similar_species|jsonb_to_geography)\M'$q$
      INTO STRICT jobs;
    refs := refs || jobs;
  END IF;

  IF cardinality(refs) > 0 THEN
    RAISE EXCEPTION 'archiving the #766 leftovers aborted, nothing changed: still referenced by %', refs;
  END IF;

  -- SET SCHEMA needs the owner. Out-of-band objects may belong to another
  -- role (e.g. one the dashboard used); then move nothing, warn, and leave it
  -- to the sentinel rather than stop the apply halfway.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = ANY (tbls)
              AND NOT pg_has_role(current_user, c.relowner, 'USAGE'))
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = ANY (fns)
              AND NOT pg_has_role(current_user, p.proowner, 'USAGE')) THEN
    RAISE WARNING 'archiving the #766 leftovers skipped, nothing changed: % does not own all of them', current_user;
    RETURN;
  END IF;

  -- All or nothing: if any archive name is taken, move none of them.
  refs := ARRAY(
    SELECT 'table ' || c.relname FROM pg_catalog.pg_class c
     WHERE c.oid = ANY (tbls) AND to_regclass('archive.' || quote_ident(c.relname)) IS NOT NULL
    UNION ALL
    SELECT 'function ' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')' FROM pg_catalog.pg_proc p
     WHERE p.oid = ANY (fns)
       AND to_regprocedure('archive.' || quote_ident(p.proname) || '(' || oidvectortypes(p.proargtypes) || ')') IS NOT NULL);
  IF cardinality(refs) > 0 THEN
    RAISE WARNING 'archiving the #766 leftovers skipped, nothing changed: archive already has %', refs;
    RETURN;
  END IF;

  FOREACH t IN ARRAY leftover_tables LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I SET SCHEMA archive', t);
    END IF;
  END LOOP;

  FOR sig IN
    SELECT quote_ident(p.proname) || '(' || oidvectortypes(p.proargtypes) || ')'
      FROM pg_catalog.pg_proc p WHERE p.oid = ANY (fns)
  LOOP
    EXECUTE format('ALTER FUNCTION public.%s SET SCHEMA archive', sig);
  END LOOP;
END
$$;

-- No client privileges on anything archived, on every apply, and archived
-- tables are dropped from any publication (realtime included), so nothing in
-- archive is exposed or streamed.
DO $$
DECLARE
  o record;
BEGIN
  FOR o IN SELECT c.oid::regclass AS rel FROM pg_catalog.pg_class c
            WHERE c.relnamespace = 'archive'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'S') LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC, anon, authenticated', o.rel);
  END LOOP;
  FOR o IN SELECT p.oid::regprocedure AS fn FROM pg_catalog.pg_proc p
            WHERE p.pronamespace = 'archive'::regnamespace LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', o.fn);
  END LOOP;
  FOR o IN SELECT pub.pubname, pr.prrelid::regclass AS rel
             FROM pg_catalog.pg_publication_rel pr
             JOIN pg_catalog.pg_publication pub ON pub.oid = pr.oid
             JOIN pg_catalog.pg_class c ON c.oid = pr.prrelid
            WHERE c.relnamespace = 'archive'::regnamespace LOOP
    EXECUTE format('ALTER PUBLICATION %I DROP TABLE %s', o.pubname, o.rel);
  END LOOP;
END
$$;

-- Duplicate places indexes left in production: dropped only when provably
-- a duplicate of the schema's own index (same definition; for slug, a plain
-- btree with the unique key's opclass and collation), otherwise kept with a
-- warning. db-sentinel.sql applies the same test.
DO $$
DECLARE
  att smallint;
BEGIN
  IF to_regclass('public.places_geo_idx') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_index g
                WHERE g.indexrelid = to_regclass('public.idx_places_geometry') AND g.indisvalid)
       AND replace(pg_get_indexdef('public.places_geo_idx'::regclass), 'places_geo_idx', 'idx_places_geometry')
         = pg_get_indexdef('public.idx_places_geometry'::regclass) THEN
      DROP INDEX public.places_geo_idx;
    ELSE
      RAISE WARNING 'public.places_geo_idx kept: not identical to idx_places_geometry';
    END IF;
  END IF;

  IF to_regclass('public.places_slug_idx') IS NOT NULL THEN
    SELECT a.attnum INTO att FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.places'::regclass AND a.attname = 'slug';
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
                JOIN pg_catalog.pg_am am ON am.oid = ic.relam
               WHERE i.indexrelid = 'public.places_slug_idx'::regclass
                 AND i.indrelid = 'public.places'::regclass
                 AND NOT i.indisunique AND am.amname = 'btree'
                 AND i.indnatts = 1 AND i.indkey[0] = att
                 AND i.indexprs IS NULL AND i.indpred IS NULL)
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_index u, pg_catalog.pg_index i
                    WHERE i.indexrelid = 'public.places_slug_idx'::regclass
                      AND u.indrelid = 'public.places'::regclass AND u.indisunique AND u.indisvalid
                      AND u.indnatts = 1 AND u.indkey[0] = att
                      AND u.indexprs IS NULL AND u.indpred IS NULL
                      AND u.indclass = i.indclass AND u.indcollation = i.indcollation) THEN
      DROP INDEX public.places_slug_idx;
    ELSE
      RAISE WARNING 'public.places_slug_idx kept: not a plain duplicate of a unique index on places(slug)';
    END IF;
  END IF;
END
$$;

-- ════════════════════════════════════════════════════════════════════════
-- ANON: USERS COLUMN-LEVEL SELECT + AUTHENTICATED-ONLY VIEWS (2026-12-21)
-- ════════════════════════════════════════════════════════════════════════
-- The blanket `GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon` near
-- the top re-grants table-level SELECT on every apply, and views count as
-- tables there. So, as with observations above, this block must come
-- after it (keep it at the end) and narrows anon again on every apply.
--
-- 1. Views the schema grants only to authenticated: the blanket grant gave
--    them to anon too. community_observers_with_centroid's lack of an anon
--    grant is the M28 security gate (CLAUDE.md, community rule 1).
REVOKE SELECT ON public.community_observers_with_centroid FROM anon;
REVOKE SELECT ON public.moderator_trust_scores FROM anon;

-- 2. public.users: RLS (users_public_read) admits every row, so columns are
--    the only gate. anon may read exactly the columns that signed-out
--    surfaces use: public profile, explore/discover feeds, share/obs,
--    comments, followers/following, community pages and views, the og-card
--    Worker, and the users subqueries inside public-read RLS policies
--    (user_badges, user_streaks, follows: profile_public,
--    gamification_opt_in) and SECURITY INVOKER helpers (can_see_facet reads
--    profile_privacy). Every other column is private to anon: birthday,
--    centroid_geog, timezone, notification_prefs, opt-in preferences,
--    activity timestamps, credential bookkeeping, and so on.
--
-- ⚠ MAINTENANCE: a new users column is private to anon unless added here.
-- Add it here and to the early block's v_public only if a signed-out
-- surface needs it; client code must use
-- explicit column lists on users (select('*') would fail for anon).
-- Guarded by tests/sql/rls.sql (anon-users-*) and
-- tests/unit/users-select-explicit.test.ts.
--
-- The table-level revoke and the per-column revokes happen right after the
-- blanket grants ("USERS: NARROW SELECT RIGHT AFTER THE BLANKET GRANTS"),
-- so a column dropped from this list loses its grant on the next apply.
-- This grant covers columns added after that point.
GRANT SELECT (
  id,
  username,
  display_name,
  bio,
  avatar_url,
  region_primary,
  country_code,
  joined_at,
  is_expert,
  expert_taxa,
  credentialed_researcher,
  karma_total,
  karma_updated_at,
  observation_count,
  species_count,
  obs_count_7d,
  obs_count_30d,
  last_observation_at,
  follower_count,
  following_count,
  profile_public,
  profile_privacy,
  gamification_opt_in,
  hide_from_leaderboards
) ON public.users TO anon;

-- get_my_profile(): the caller's own non-public users columns (defined near
-- the users table). Signed-in only: revoke PUBLIC and anon's default-privilege
-- grant here, after the definition; authenticated keeps EXECUTE.
REVOKE EXECUTE ON FUNCTION public.get_my_profile() FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.get_my_profile() TO authenticated, service_role;

-- Settings the client writes to the user's own row that had no column-level
-- UPDATE grant, so every save failed with "permission denied" (the callers
-- swallow the error): Profile → Notifications (notification_prefs), the
-- onboarding tour (onboarding_completed_at) and the observation form's
-- remembered defaults (last_observation_defaults). RLS users_self_update
-- still limits the row to the caller's own. Asserted in tests/sql/rls.sql
-- (auth-users-3) and scripts/db-sentinel.sql.
GRANT UPDATE (notification_prefs, onboarding_completed_at, last_observation_defaults)
  ON public.users TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- AUTHENTICATED: USERS COLUMN-LEVEL SELECT (2026-12-21)
-- ════════════════════════════════════════════════════════════════════════
-- A signed-in user reads other users' public columns through the table and
-- their own private ones only through get_my_profile() (src/lib/my-profile.ts
-- getMyProfile()). So authenticated gets the anon list plus what signed-in
-- surfaces need about other users:
--   centroid_geog     community_observers_with_centroid (M28 Nearby, signed-in
--                     only by design) and community_observers_nearby()
--   observer_license  the moderation console filters and shows observers'
--                     default licence (licences of published observations are
--                     public anyway)
-- Nothing that runs as the caller reads any other users column: no INVOKER
-- trigger reads users; RLS policy subqueries read id, profile_public,
-- gamification_opt_in, credentialed_researcher; INVOKER views and functions
-- read public columns (chat_self_profile_card and community_observers_nearby
-- read the caller's private ones through get_my_profile()). Writes keep
-- working: UPDATE needs SELECT only on the columns it filters on (id).
-- Asserted in tests/sql/rls.sql (auth-users-*) and scripts/db-sentinel.sql.
--
-- ⚠ MAINTENANCE: a new users column is private to authenticated unless added
-- here and to the early block's lists (and to anon's, if signed-out surfaces
-- need it). Keep MY_PUBLIC_COLUMNS in src/lib/my-profile.ts in step.
--
-- The revoke is guarded and happens right after the blanket grants ("USERS:
-- NARROW SELECT RIGHT AFTER THE BLANKET GRANTS"), so authenticated never
-- holds full read access during an apply. This grant covers columns added
-- after that point; it is idempotent and revokes nothing.
GRANT SELECT (
  id,
  username,
  display_name,
  bio,
  avatar_url,
  region_primary,
  country_code,
  joined_at,
  is_expert,
  expert_taxa,
  credentialed_researcher,
  karma_total,
  karma_updated_at,
  observation_count,
  species_count,
  obs_count_7d,
  obs_count_30d,
  last_observation_at,
  follower_count,
  following_count,
  profile_public,
  profile_privacy,
  gamification_opt_in,
  hide_from_leaderboards,
  centroid_geog,
  observer_license
) ON public.users TO authenticated;

-- ════════════════════════════════════════════════════════════════════════
-- SENSITIVE SPECIES (2026-12) — taxon levels from conservation status
-- ════════════════════════════════════════════════════════════════════════
-- A taxon's obscure_level is derived here from the status it carries and
-- its family, and every observation of the taxon follows it through
-- observation_location_privacy(). The mapping lives in one function,
-- taxon_obscure_level_for(); the NOM-059 categories come from the official
-- list in nom059_species. Levels only go up automatically: a trigger or a
-- job never lowers a taxon's level, so a level set by hand that is
-- stricter than the derived one stays. Runbook:
-- docs/runbooks/sensitive-species.md.

REVOKE ALL ON public.nom059_species FROM anon, authenticated;
GRANT SELECT ON public.nom059_species TO anon, authenticated;

-- Before a taxon is written: nom059_status takes the listed category when
-- it is stricter, and obscure_level the derived level when it is
-- stricter. Neither is ever lowered here.
CREATE OR REPLACE FUNCTION public.taxa_conservation_privacy()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  NEW.nom059_status := public.strictest_nom059(
    NEW.nom059_status,
    public.nom059_category_for(ARRAY[NEW.scientific_name, NEW.canonical_name], NEW.gbif_taxon_key));
  NEW.obscure_level := public.strictest_obscure_level(
    NEW.obscure_level,
    public.taxon_obscure_level_for(NEW.nom059_status, NEW.cites_appendix, NEW.iucn_category, NEW.family));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS taxa_conservation_privacy_trigger ON public.taxa;
CREATE TRIGGER taxa_conservation_privacy_trigger
  BEFORE INSERT OR UPDATE OF scientific_name, canonical_name, gbif_taxon_key, nom059_status,
                             cites_appendix, iucn_category, family, obscure_level
  ON public.taxa
  FOR EACH ROW
  EXECUTE FUNCTION public.taxa_conservation_privacy();

-- After a taxon's level changes, its observations recompute theirs (the
-- no-op SET fires observation_location_privacy and, after it, the place
-- and project triggers).
CREATE OR REPLACE FUNCTION public.taxa_obscure_level_cascade()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  UPDATE public.observations o
     SET obscure_level_requested = o.obscure_level_requested
   WHERE o.primary_taxon_id = NEW.id
     AND o.obscure_level IS DISTINCT FROM
         public.strictest_obscure_level(o.obscure_level_requested, NEW.obscure_level);
  RETURN NULL;
END;
$$;

-- The column list matches the BEFORE trigger's: the level can change on
-- any of them, and an UPDATE OF obscure_level trigger would only see
-- statements that name obscure_level.
DROP TRIGGER IF EXISTS taxa_obscure_level_cascade_trigger ON public.taxa;
CREATE TRIGGER taxa_obscure_level_cascade_trigger
  AFTER UPDATE OF scientific_name, canonical_name, gbif_taxon_key, nom059_status,
                  cites_appendix, iucn_category, family, obscure_level
  ON public.taxa
  FOR EACH ROW
  WHEN (NEW.obscure_level IS DISTINCT FROM OLD.obscure_level)
  EXECUTE FUNCTION public.taxa_obscure_level_cascade();

-- The list itself, generated from the committed CSV.
-- BEGIN GENERATED: nom059_species (scripts/generate-nom059-sql.ts; do not edit by hand)
WITH v(listed_name, category, gbif_key, names) AS (VALUES
  ('Agaricus augustus','A',5243429,ARRAY['Agaricus augustus','Agaricus augustus perrarus','Agaricus peronatus','Agaricus perrarus','Fungus augustus','Fungus peronatus','Pratella augusta','Pselliota augusta','Pselliota peronata','Pselliota perrara']::text[]),
  ('Amanita muscaria','A',8168319,ARRAY['Amanita muscaria']::text[]),
  ('Conocybe siligineoides','P',3323360,ARRAY['Conocybe siligineoides']::text[]),
  ('Boletus edulis','A',5954958,ARRAY['Boletus edulis','Boletus bulbosus','Boletus crassus','Boletus solidus','Dictyopus edulis','Leccinum edule','Tubiporus edulis']::text[]),
  ('Leccinum aurantiacum','A',2524513,ARRAY['Leccinum aurantiacum']::text[]),
  ('Cantharellus cibarius var. cibarius','Pr',7077843,ARRAY['Cantharellus cibarius var. cibarius']::text[]),
  ('Entoloma giganteum','A',3345858,ARRAY['Entoloma giganteum']::text[]),
  ('Chroogomphus rutilus','A',2524996,ARRAY['Chroogomphus rutilus','Agaricus rutilus','Cortinarius rutilus','Gomphidius rutilus']::text[]),
  ('Hygrophorus russula','A',2538807,ARRAY['Hygrophorus russula','Agaricus russula','Gymnopus russulus','Limacium russula','Tricholoma russula']::text[]),
  ('Morchella angusticeps','A',2594624,ARRAY['Morchella angusticeps']::text[]),
  ('Morchella conica','A',NULL,ARRAY['Morchella conica']::text[]),
  ('Morchella costata','A',2594630,ARRAY['Morchella costata']::text[]),
  ('Morchella elata','A',2594626,ARRAY['Morchella elata']::text[]),
  ('Morchella esculenta var. umbrina','A',NULL,ARRAY['Morchella esculenta var. umbrina','Morchella umbrina']::text[]),
  ('Morchella rufobrunnea','A',3495648,ARRAY['Morchella rufobrunnea']::text[]),
  ('Psathyrella spadicea','A',7686337,ARRAY['Psathyrella spadicea','Psilocybe spadicea','Homophron spadiceum']::text[]),
  ('Hypholoma naematoliforme','P',5459433,ARRAY['Hypholoma naematoliforme','Naematoloma naematoliforme','Psilocybe naematoliformis']::text[]),
  ('Psilocybe angustipleurocysti diata','Pr',NULL,ARRAY['Psilocybe angustipleurocystidiata']::text[]),
  ('Psilocybe aztecorum','A',5242509,ARRAY['Psilocybe aztecorum']::text[]),
  ('Psilocybe barrerae','A',5459605,ARRAY['Psilocybe barrerae']::text[]),
  ('Psilocybe caerulescens','A',5242497,ARRAY['Psilocybe caerulescens']::text[]),
  ('Psilocybe caerulipes','Pr',5242471,ARRAY['Psilocybe caerulipes','Agaricus caerulipes']::text[]),
  ('Psilocybe cordispora','Pr',5459457,ARRAY['Psilocybe cordispora']::text[]),
  ('Psilocybe fagicola','A',7243160,ARRAY['Psilocybe fagicola']::text[]),
  ('Psilocybe galindoi','A',NULL,ARRAY['Psilocybe galindoi']::text[]),
  ('Psilocybe heimii','P',5459643,ARRAY['Psilocybe heimii']::text[]),
  ('Psilocybe herrerae','Pr',5459230,ARRAY['Psilocybe herrerae']::text[]),
  ('Psilocybe hoogshagenii','A',7243282,ARRAY['Psilocybe hoogshagenii']::text[]),
  ('Psilocybe mammillata','A',5459214,ARRAY['Psilocybe mammillata','Astylospora mammillata','Psathyra mammillata']::text[]),
  ('Psilocybe mexicana','A',5242538,ARRAY['Psilocybe mexicana']::text[]),
  ('Psilocybe muliercula','A',5459506,ARRAY['Psilocybe muliercula']::text[]),
  ('Psilocybe pleurocystidiosa','P',5459571,ARRAY['Psilocybe pleurocystidiosa']::text[]),
  ('Psilocybe sanctorum','A',5459334,ARRAY['Psilocybe sanctorum']::text[]),
  ('Psilocybe schultesii','Pr',5459310,ARRAY['Psilocybe schultesii']::text[]),
  ('Psilocybe singeri','P',5459244,ARRAY['Psilocybe singeri']::text[]),
  ('Psilocybe subyungensis','A',NULL,ARRAY['Psilocybe subyungensis']::text[]),
  ('Psilocybe uxpanapensis','P',5459295,ARRAY['Psilocybe uxpanapensis']::text[]),
  ('Psilocybe verae-crucis','P',5459485,ARRAY['Psilocybe verae-crucis']::text[]),
  ('Psilocybe wassoniorum','A',5459285,ARRAY['Psilocybe wassoniorum']::text[]),
  ('Psilocybe weldenii','P',5459316,ARRAY['Psilocybe weldenii']::text[]),
  ('Psilocybe xalapensis','Pr',5459539,ARRAY['Psilocybe xalapensis']::text[]),
  ('Psilocybe yungensis','A',7243309,ARRAY['Psilocybe yungensis']::text[]),
  ('Psilocybe zapotecorum','A',5242545,ARRAY['Psilocybe zapotecorum']::text[]),
  ('Tricholoma magnivelare','Pr',5241741,ARRAY['Tricholoma magnivelare','Agaricus magnivelaris','Armillaria magnivelaris']::text[]),
  ('Tricholosporum subporphyrophyllu m','P',3327202,ARRAY['Tricholosporum subporphyrophyllum']::text[]),
  ('Tricholosporum tropicale','P',3327199,ARRAY['Tricholosporum tropicale']::text[]),
  ('Schizomitrium mexicanum','Pr',NULL,ARRAY['Schizomitrium mexicanum','Callicostella mexicana']::text[]),
  ('Astomiopsis exserta','A',2675837,ARRAY['Astomiopsis exserta','Pleuridium exsertum']::text[]),
  ('Jaffueliobryum arsenei','Pr',2674470,ARRAY['Jaffueliobryum arsenei','Grimmia churchilliana','Coscinodon arsenei']::text[]),
  ('Bryoceuthospora mexicana','Pr',2671580,ARRAY['Bryoceuthospora mexicana','Ephemerum mexicanum','Ceuthospora mexicana']::text[]),
  ('Hypnodontopsis mexicana','Pr',2672799,ARRAY['Hypnodontopsis mexicana','Oreas mexicana']::text[]),
  ('Acritodon nephophilus','A',2680397,ARRAY['Acritodon nephophilus']::text[]),
  ('Asplenium auritum','A',2650593,ARRAY['Asplenium auritum','Asplenium levyi']::text[]),
  ('Asplenium dentatum','A',2650586,ARRAY['Asplenium dentatum']::text[]),
  ('Asplenium serratum','A',2650661,ARRAY['Asplenium serratum','Asplenium integrum','Asplenium crenulatum','Asplenium schomburgkianum','Asplenium serratum var. caudatum','Asplenium nidus','Asplenium subsessile']::text[]),
  ('Alsophila firma','P',5530349,ARRAY['Alsophila firma','Cyathea articulata','Cyathea firma','Cyathea mexicana','Cyathea trejoi','Hemitelia firma','Nephelea mexicana']::text[]),
  ('Alsophila salvinii','Pr',10610314,ARRAY['Alsophila salvinii','Alsophila munchii','Cyathea salvinii','Gymnosphaera salvinii']::text[]),
  ('Cyathea aristata','Pr',3598427,ARRAY['Cyathea aristata','Cnemidaria apiculata','Hemitelia apiculata']::text[]),
  ('Cyathea bicrenata','Pr',3600519,ARRAY['Cyathea bicrenata','Alsophila bicrenata','Alsophila scabriuscula','Cyathea scabriuscula','Trichipteris bicrenata','Trichipteris scabriuscula']::text[]),
  ('Cyathea costaricensis','P',3598969,ARRAY['Cyathea costaricensis','Hemitelia costaricensis','Trichipteris costaricensis']::text[]),
  ('Cyathea divergens var. tuerckheimii','Pr',NULL,ARRAY['Cyathea divergens var. tuerckheimii','Cyathea jurgensenii','Cyathea tuerckheimii']::text[]),
  ('Cyathea fulva','Pr',7543065,ARRAY['Cyathea fulva','Alsophila fulva','Cyathea delicatula']::text[]),
  ('Cyathea godmanii','Pr',3599902,ARRAY['Cyathea godmanii','Alsophila godmanii','Alsophila mexicana','Cyathea valdecrenata','Trichipteris mexicana']::text[]),
  ('Cyathea liebmannii','Pr',3600755,ARRAY['Cyathea liebmannii','Cyathea lucida','Hemistegia decurrens','Hemitelia decurrens','Hemitelia guatemalensis','Hemitelia mexicana','Cnemidaria decurrens']::text[]),
  ('Cyathea schiedeana','Pr',3599569,ARRAY['Cyathea schiedeana','Alsophila schiedeana','Trichipteris schiedeana']::text[]),
  ('Sphaeropteris horrida','Pr',5529701,ARRAY['Sphaeropteris horrida','Cibotium horridum','Cyathea bourgaei','Cyathea glauca','Cyathea muenchii','Cyathea princeps']::text[]),
  ('Nephrolepis cordifolia','P',2650930,ARRAY['Nephrolepis cordifolia','Aspidium cordifolium','Polypodium cordifolium']::text[]),
  ('Cibotium regale','P',7371487,ARRAY['Cibotium regale','Cibotium guatemalense','Cibotium wendlandii','Dicksonia regalis']::text[]),
  ('Cibotium schiedei','P',4195364,ARRAY['Cibotium schiedei','Dicksonia schiedei']::text[]),
  ('Culcita coniifolia','Pr',8025723,ARRAY['Culcita coniifolia','Dicksonia coniifolia']::text[]),
  ('Dicksonia sellowiana','Pr',7309859,ARRAY['Dicksonia sellowiana','Dicksonia ghiesbreghtii','Dicksonia gigantea']::text[]),
  ('Huperzia dichotoma','A',2688506,ARRAY['Huperzia dichotoma','Huperzia lindeneri','Lycopodium dichotomum','Urostachys dichotomus','Phlegmariurus dichotomus']::text[]),
  ('Marattia laxa','Pr',3920037,ARRAY['Marattia laxa','Gymnotheca laxa']::text[]),
  ('Marattia weinmanniifolia','Pr',3919971,ARRAY['Marattia weinmanniifolia','Gymnotheca weinmannifolia','Marattia laucheana']::text[]),
  ('Campyloneurum phyllitidis','A',2650516,ARRAY['Campyloneurum phyllitidis','Polypodium phyllitidis']::text[]),
  ('Polypodium triseriale','A',4023792,ARRAY['Polypodium triseriale','Goniophlebium haenkei','Serpocaulon triseriale']::text[]),
  ('Psilotum complanatum','A',2688175,ARRAY['Psilotum complanatum','Bernhardia complanata','Psilotum complanatum var. latissimum','Psilotum flaccidum','Psilotum triquetrum var. complanatum']::text[]),
  ('Schizaea elegans','A',2650558,ARRAY['Schizaea elegans','Acrostrichum elegans','Lophidium elegans','Schizaea flabellum']::text[]),
  ('Selaginella porphyrospora','P',8128560,ARRAY['Selaginella porphyrospora','Selaginella binervis','Selaginella bulbifera']::text[]),
  ('Calocedrus decurrens','A',2683936,ARRAY['Calocedrus decurrens','Libocedrus decurrens','Abies cupressoides','Thuja decurrens','Thuja craigana']::text[]),
  ('Cupressus arizonica var. montana','Pr',2683976,ARRAY['Cupressus arizonica var. montana','Cupressus montana']::text[]),
  ('Cupressus guadalupensis var. forbesii','P',2684006,ARRAY['Cupressus guadalupensis var. forbesii','Cupressus forbesii','Cupressus guadalupensis subsp. forbesi']::text[]),
  ('Cupressus lusitanica','Pr',2684046,ARRAY['Cupressus lusitanica','Callitropsis lusitanica','Cupressus benthamii var. lindleyi','Cupressus coulteri','Cupressus excelsa','Cupressus glauca','Cupressus glauca var. tristis','Cupressus karwinskiana','Cupressus lindleyi','Cupressus lindleyi var. hondurensis','Cupressus lindleyi subsp. hondurensis','Cupressus lusitanica var. chlorocarpa','Cupressus lusitanica var. communis','Cupressus lusitanica var. epruinosa','Cupressus lusitanica subsp. genuina','Cupressus lusitanica var. glauca','Cupressus lusitanica var. hondurensis','Cupressus lusitanica var. lindleyi','Cupressus lusitanica var. lusitanica','Cupressus lusitanica subsp. mexicana','Cupressus lusitanica var. skinneri','Cupressus lusitanica var. tristis','Cupressus lusitanica f. vulgaris','Cupressus mexicana','Cupressus pendula','Cupressus sinensis','Cupressus thurifera','Cupressus uhdeana','Neocupressus lusitanica','Neocupressus lusitanica var. lindleyi']::text[]),
  ('Juniperus californica','Pr',2684627,ARRAY['Juniperus californica','Juniperus californica f. lutheyana','Juniperus cedrosiana','Juniperus cerrosianus','Juniperus pyriformis','Sabina californica']::text[]),
  ('Juniperus monticola','Pr',2684641,ARRAY['Juniperus monticola','Cupressus sabinoides','Juniperus monticola f. compacta','Juniperus monticola f. orizabensis','Juniperus monticola var. monticola','Juniperus sabinoides','Juniperus sabinoides f. monticola','Juniperus sabinoides f. orizabensis']::text[]),
  ('Abies concolor','Pr',2685580,ARRAY['Abies concolor','Abies concolor f. atroviolacea','Abies concolor subsp. lowiana','Abies concolor var. bajacalifornica','Abies concolor var. lowiana','Abies concolor var. martinezii','Abies lowiana','Abies lowiana var. viridula','Picea concolor','Picea lowiana','Pinus concolor']::text[]),
  ('Abies guatemalensis','P',2685507,ARRAY['Abies guatemalensis','Abies guatemalensis var. tacanensis','Abies tacanensis']::text[]),
  ('Abies guatemalensis var. jaliscana','Pr',2685508,ARRAY['Abies guatemalensis var. jaliscana','Abies flinckii','Abies religiosa var. emarginata']::text[]),
  ('Abies hickelii','P',2685611,ARRAY['Abies hickelii','Abies religiosa subsp. hickelii','Abies hickelii var. hickelii']::text[]),
  ('Abies religiosa, poblaciones Sierra de Manantlán, Cerro Grande, (Jalisco) y Nevado de Colima (Colima y Jalisco)','P',NULL,ARRAY[]::text[]),
  ('Abies vejarii','A',2685648,ARRAY['Abies vejarii','Abies vejarii var. vejarii','Abies vejarii subsp. vejarii']::text[]),
  ('Picea chihuahuana','P',5284952,ARRAY['Picea chihuahuana','Picea martinezii','Picea chihuahuana subsp. martinezii','Picea chihuahuana var. martinezii']::text[]),
  ('Picea engelmannii subsp. mexicana','P',5284918,ARRAY['Picea engelmannii subsp. mexicana','Picea engelmannii var. mexicana','Picea engelmannii var. mohinorsensis','Picea mexicana']::text[]),
  ('Picea martinezii','P',5284812,ARRAY['Picea martinezii','Picea chihuahuana var. martinezii']::text[]),
  ('Pinus attenuata','P',5285497,ARRAY['Pinus attenuata','Pinus californica','Pinus tuberculata','Pinus tuberculata var. acuta']::text[]),
  ('Pinus caribaea var. hondurensis','P',5285741,ARRAY['Pinus caribaea var. hondurensis','Pinus hondurensis']::text[]),
  ('Pinus cembroides var. bicolor','Pr',NULL,ARRAY['Pinus cembroides var. bicolor','Pinus johannis']::text[]),
  ('Pinus cembroides subsp. lagunae','Pr',5285184,ARRAY['Pinus cembroides subsp. lagunae','Pinus cembroides var. lagunae','Pinus lagunae']::text[]),
  ('Pinus contorta var. murrayana','Pr',5285751,ARRAY['Pinus contorta var. murrayana','Pinus contorta subsp. murrayana','Pinus murrayana']::text[]),
  ('Pinus coulteri','P',5285113,ARRAY['Pinus coulteri','Pinus ponderosa subsp. coulteri']::text[]),
  ('Pinus culminicola','P',5285117,ARRAY['Pinus culminicola']::text[]),
  ('Pinus flexilis var. reflexa','Pr',5285552,ARRAY['Pinus flexilis var. reflexa','Pinus ayacahuite var. reflexa','Pinus ayacahuite var. strobiformis','Pinus flexilis subsp. reflexa','Pinus reflexa','Pinus strobiformis var. potosiensis','Pinus stylesii']::text[]),
  ('Pinus jaliscana','P',5285176,ARRAY['Pinus jaliscana','Pinus macvaughii','Pinus oocarpa var. macvaughii','Pinus patula var. jaliscana']::text[]),
  ('Pinus jeffreyi','Pr',8892957,ARRAY['Pinus jeffreyi','Pinus deflexa','Pinus jeffreyi var. baja- californica','Pinus jeffreyi var. deflexa','Pinus jeffreyi var. peninsularis','Pinus malletii','Pinus peninsularis','Pinus ponderosa subsp. jeffreyi','Pinus ponderosa var. jeffreyi','Pinus ponderosa var. malletii']::text[]),
  ('Pinus martinezii','Pr',NULL,ARRAY['Pinus martinezii','Pinus douglasiana var. martinezii','Pinus durangensis f. quinquefoliata']::text[]),
  ('Pinus maximartinezii','P',5285632,ARRAY['Pinus maximartinezii']::text[]),
  ('Pinus monophylla','Pr',5285501,ARRAY['Pinus monophylla','Pinus californiarum','Pinus californiarum subsp. fallax','Pinus cembroides subsp. monophylla','Pinus cembroides var. monophylla','Pinus edulis var. fallax','Pinus edulis var. monophylla','Pinus fremontiana','Pinus monophylla var. californiarum']::text[]),
  ('Pinus muricata','P',5285595,ARRAY['Pinus muricata','Pinus edgariana','Pinus muricata f. remorata','Pinus muricata subsp. anthonyi','Pinus muricata subsp. remorata','Pinus muricata var. anthonyi','Pinus muricata var. borealis','Pinus muricata var. remorata','Pinus muricata var. stantonii','Pinus remorata']::text[]),
  ('Pinus nelsonii','P',5285118,ARRAY['Pinus nelsonii']::text[]),
  ('Pinus pinceana','P',5285549,ARRAY['Pinus pinceana','Pinus latisquama']::text[]),
  ('Pinus quadrifolia','Pr',5285122,ARRAY['Pinus quadrifolia','Pinus cembroides subsp. parryana','Pinus cembroides var. juarezensis','Pinus cembroides var. parryana','Pinus cembroides var. quadrifolia','Pinus juarezensis','Pinus llaveana','Pinus parryana']::text[]),
  ('Pinus remota','Pr',5285086,ARRAY['Pinus remota','Pinus catarinae','Pinus cembroides var. remota']::text[]),
  ('Pinus rzedowskii','P',5285776,ARRAY['Pinus rzedowskii']::text[]),
  ('Pinus strobus var. chiapensis','Pr',9487802,ARRAY['Pinus strobus var. chiapensis','Pinus chiapensis','Pinus strobus subsp. chiapensis']::text[]),
  ('Pseudotsuga menziesii var. glauca','Pr',2685825,ARRAY['Pseudotsuga menziesii var. glauca','Abies lindleyana','Abieta douglassi var. glauca','Pseudotsuga caesia','Pseudotsuga douglasii','Pseudotsuga douglasii var. caesia','Pseudotsuga douglasii var. glauca','Pseudotsuga flahaultii','Pseudotsuga glauca','Pseudotsuga glauca var. caesia','Pseudotsuga glauscencens','Pseudotsuga globulosa','Pseudotsuga guinieri','Pseudotsuga guinieri var. mediostrobus','Pseudotsuga guinieri var. parvistrobus','Pseudotsuga lindleyana','Pseudotsuga macrolepis','Pseudotsuga menziesii f. alexidis','Pseudotsuga menziesii var. caesia','Pseudotsuga menziesii subsp. glauca','Pseudotsuga menziesii subsp. glaucescens','Pseudotsuga menziesii subsp. lindleyana','Pseudotsuga menziesii var. oaxacana','Pseudotsuga menziesii subsp. oaxacana','Pseudotsuga merrillii','Pseudotsuga menziesii flahaulti','Pseudotsuga mucronata var. suberosa','Pseudotsuga rehderi','Pseudotsuga taxifolia f. argentea','Pseudotsuga taxifolia var. brevifolia','Pseudotsuga taxifolia subsp. caesia','Pseudotsuga taxifolia var. glauca','Pseudotsuga taxifolia subsp. glaucescens','Tsuga douglasii','Tsuga douglasii var. glauca']::text[]),
  ('Podocarpus matudae','Pr',5285997,ARRAY['Podocarpus matudae','Podocarpus matudae var. jaliscanus','Podocarpus matudae var. macrocarpus','Podocarpus matudae var. reichei','Podocarpus reichei']::text[]),
  ('Taxus globosa','Pr',5284554,ARRAY['Taxus globosa','Taxus baccata subsp. globosa']::text[]),
  ('Ceratozamia alvarezii','P',2683648,ARRAY['Ceratozamia alvarezii']::text[]),
  ('Ceratozamia becerrae','A',NULL,ARRAY['Ceratozamia becerrae']::text[]),
  ('Ceratozamia chimalapensis','P',4000160,ARRAY['Ceratozamia chimalapensis']::text[]),
  ('Ceratozamia decumbens','P',4000158,ARRAY['Ceratozamia decumbens']::text[]),
  ('Ceratozamia euryphyllidia','P',2683635,ARRAY['Ceratozamia euryphyllidia']::text[]),
  ('Ceratozamia hildae','A',2683634,ARRAY['Ceratozamia hildae']::text[]),
  ('Ceratozamia huastecorum','A',2683643,ARRAY['Ceratozamia huastecorum']::text[]),
  ('Ceratozamia kuesteriana','P',2683629,ARRAY['Ceratozamia kuesteriana']::text[]),
  ('Ceratozamia latifolia','P',2683637,ARRAY['Ceratozamia latifolia','Ceratozamia mexicana var. latifolia']::text[]),
  ('Ceratozamia matudae','P',2683645,ARRAY['Ceratozamia matudae']::text[]),
  ('Ceratozamia mexicana','A',2683652,ARRAY['Ceratozamia mexicana','Ceratozamia brevifolia','Ceratozamia brevifrons','Ceratozamia intermedia','Ceratozamia longifolia','Ceratozamia mexicana f. fuscoviridis','Ceratozamia mexicana var. mexicana']::text[]),
  ('Ceratozamia microstrobila','A',2683651,ARRAY['Ceratozamia microstrobila']::text[]),
  ('Ceratozamia miqueliana','P',2683631,ARRAY['Ceratozamia miqueliana','Ceratozamia ghiesbreghtii','Ceratozamia mexicana var. miqueliana']::text[]),
  ('Ceratozamia mirandae','P',2683628,ARRAY['Ceratozamia mirandae']::text[]),
  ('Ceratozamia mixeorum','P',2683650,ARRAY['Ceratozamia mixeorum']::text[]),
  ('Ceratozamia morettii','P',2683671,ARRAY['Ceratozamia morettii']::text[]),
  ('Ceratozamia norstogii','P',2683642,ARRAY['Ceratozamia norstogii']::text[]),
  ('Ceratozamia robusta','A',2683625,ARRAY['Ceratozamia robusta','Ceratozamia mexicana var. robusta']::text[]),
  ('Ceratozamia sabatoi','A',2683670,ARRAY['Ceratozamia sabatoi']::text[]),
  ('Ceratozamia vovidesii','P',4000216,ARRAY['Ceratozamia vovidesii']::text[]),
  ('Ceratozamia whitelockiana','P',2683641,ARRAY['Ceratozamia whitelockiana']::text[]),
  ('Ceratozamia zaragozae','P',2683644,ARRAY['Ceratozamia zaragozae']::text[]),
  ('Ceratozamia zoquorum','P',2683649,ARRAY['Ceratozamia zoquorum']::text[]),
  ('Dioon angustifolium','P',4000194,ARRAY['Dioon angustifolium','Dioon aculeatum','Dioon edule f. angustifolium']::text[]),
  ('Dioon argenteum','P',2683502,ARRAY['Dioon argenteum']::text[]),
  ('Dioon califanoi','P',2683518,ARRAY['Dioon califanoi','Dioon edule var. califanoi']::text[]),
  ('Dioon caputoi','P',2683499,ARRAY['Dioon caputoi','Dioon edule var. caputoi']::text[]),
  ('Dioon edule','P',2683503,ARRAY['Dioon edule','Dioon edule var. lanuginosum','Dioon imbricatum','Dioon strobilaceum','Dioon aculeatum','Platyzamia rigida']::text[]),
  ('Dioon holmgrenii','P',2683501,ARRAY['Dioon holmgrenii']::text[]),
  ('Dioon merolae','P',2683500,ARRAY['Dioon merolae','Dioon edule var. merolae']::text[]),
  ('Dioon purpusii','P',2683517,ARRAY['Dioon purpusii','Dioon edule var. purpussi']::text[]),
  ('Dioon rzedowskii','P',2683519,ARRAY['Dioon rzedowskii']::text[]),
  ('Dioon sonorense','P',2683496,ARRAY['Dioon sonorense','Dioon edule var. gentry','Dioon edule var. sonorense','Dioon tomasellii var. sonorense']::text[]),
  ('Dioon spinulosum','P',2683495,ARRAY['Dioon spinulosum']::text[]),
  ('Dioon tomasellii','P',2683520,ARRAY['Dioon tomasellii','Dioon tomasellii var. tomasellii']::text[]),
  ('Zamia cremnophila','P',5284081,ARRAY['Zamia cremnophila']::text[]),
  ('Zamia fischeri','P',5284076,ARRAY['Zamia fischeri','Zamia forsteri','Zamia tenuifolia']::text[]),
  ('Zamia furfuracea','P',5284125,ARRAY['Zamia furfuracea','Zamia furfuracea var. trewii']::text[]),
  ('Zamia herrerae','Pr',5284037,ARRAY['Zamia herrerae']::text[]),
  ('Zamia inermis','P',5284044,ARRAY['Zamia inermis']::text[]),
  ('Zamia katzeriana','P',5284169,ARRAY['Zamia katzeriana','Zamia splendens']::text[]),
  ('Zamia lacandona','P',5284045,ARRAY['Zamia lacandona']::text[]),
  ('Zamia loddigesii','A',5284091,ARRAY['Zamia loddigesii','Palmifolium loddigesii','Palmifolium mexicanum','Zamia cycadifolia','Zamia eriolepis','Zamia galeottii','Zamia latifolia','Zamia lawsoniana','Zamia leiboldii','Zamia leiboldii var. latifolia','Zamia loddigesii var. angustifolia','Zamia loddigesii var. cycadifolia','Zamia loddigesii var. latifolia','Zamia loddigesii var. longifolia','Zamia loddigesii var. obtusifolia','Zamia sylvatica']::text[]),
  ('Zamia paucijuga','Pr',5284155,ARRAY['Zamia paucijuga']::text[]),
  ('Zamia polymorpha','Pr',NULL,ARRAY['Zamia polymorpha']::text[]),
  ('Zamia purpurea','P',5284135,ARRAY['Zamia purpurea']::text[]),
  ('Zamia soconuscensis','P',5284079,ARRAY['Zamia soconuscensis']::text[]),
  ('Zamia spartea','P',5284186,ARRAY['Zamia spartea','Zamia loddigesii var. spartea']::text[]),
  ('Zamia variegata','Pr',5284084,ARRAY['Zamia variegata','Zamia picta']::text[]),
  ('Zamia vazquezii','P',5284024,ARRAY['Zamia vazquezii']::text[]),
  ('Avicennia germinans','A',2925400,ARRAY['Avicennia germinans','Avicennia nitida']::text[]),
  ('Bravaisia integerrima','A',7264178,ARRAY['Bravaisia integerrima','Amasonia integerrima','Onychacanthus speciosus']::text[]),
  ('Holographis argyrea','Pr',3780717,ARRAY['Holographis argyrea','Lundellia argyrea']::text[]),
  ('Louteridium donnell-smithii','P',3774117,ARRAY['Louteridium donnell-smithii']::text[]),
  ('Louteridium mexicanum','Pr',3774082,ARRAY['Louteridium mexicanum','Louteridium purpusii','Neolindenia mexicana']::text[]),
  ('Louteridium parayi','P',3769285,ARRAY['Louteridium parayi']::text[]),
  ('Saurauia serrata','Pr',3644688,ARRAY['Saurauia serrata','Saurauia fluviatilis','Saurauia reticulata']::text[]),
  ('Echinodorus cordifolius','A',11062899,ARRAY['Echinodorus cordifolius','Alisma cordifolium','Echinodorus cordifolius subsp. cordifolius','Echinodorus cordifolius subsp. fluitans','Echinodorus fluitans','Echinodorus ovalis','Echinodorus radicans','Echinodorus schlueteri','Sagittaria cordifolia','Sagittaria radicans','Aquarius cordifolius']::text[]),
  ('Echinodorus grandiflorus','A',10888965,ARRAY['Echinodorus grandiflorus','Alisma grandiflorum','Echinodorus argentinensis','Echinodorus floridanus','Echinodorus grandiflorus subsp. aureus','Echinodorus grandiflorus var. bracteatus','Echinodorus grandiflorus var. ovatus','Echinodorus pellucidus','Aquarius grandiflorus']::text[]),
  ('Echinodorus nymphaeifolius','A',2865196,ARRAY['Echinodorus nymphaeifolius','Alisma nymphaeifolium','Helianthium nymphaeifolium','Albidella nymphaeifolia']::text[]),
  ('Echinodorus tenellus','A',2864529,ARRAY['Echinodorus tenellus','Alisma tenellum','Alisma tenellum f. latifolia','Echinodorus latifolius','Echinodorus parvulus','Echinodorus subulatus','Echinodorus tenellus var. latifolius','Echinodorus tenellus var. parvulus','Echinodorus tenellus var. tenellus','Helianthium parvulum','Helanthium tenellum']::text[]),
  ('Echinodorus virgatus','E',NULL,ARRAY['Echinodorus virgatus','Alisma virgata']::text[]),
  ('Helianthium bolivianum','A',NULL,ARRAY['Helianthium bolivianum','Echinodorus bolivianus']::text[]),
  ('Hydrocleys parviflora','Pr',2864571,ARRAY['Hydrocleys parviflora','Hydrocleys oblongifolia','Hydrocleys standleyi']::text[]),
  ('Sagittaria intermedia','P',5329000,ARRAY['Sagittaria intermedia','Sagittaria acutifolia']::text[]),
  ('Sagittaria macrophylla','A',5328952,ARRAY['Sagittaria macrophylla','Sagittaria mexicana']::text[]),
  ('Habranthus conzattii','A',2859991,ARRAY['Habranthus conzattii','Habranthus oaxacanus','Zephyranthes conzattii']::text[]),
  ('Hymenocallis concinna','P',2860198,ARRAY['Hymenocallis concinna','Hymenocallis pringlei']::text[]),
  ('Hymenocallis durangoensis','P',2860160,ARRAY['Hymenocallis durangoensis']::text[]),
  ('Hymenocallis guerreroensis','A',2860246,ARRAY['Hymenocallis guerreroensis']::text[]),
  ('Hymenocallis leavenworthii','A',2860256,ARRAY['Hymenocallis leavenworthii','Pancratium leavenworthii']::text[]),
  ('Astronium graveolens','A',7321588,ARRAY['Astronium graveolens','Astronium zongolica']::text[]),
  ('Spondias radlkoferi','A',3660942,ARRAY['Spondias radlkoferi','Spondias nigrescens']::text[]),
  ('Guatteria anomala','A',3155851,ARRAY['Guatteria anomala']::text[]),
  ('Donnellsmithia silvicola','Pr',3636350,ARRAY['Donnellsmithia silvicola']::text[]),
  ('Eryngium aristulatum subsp. parishii','P',3633419,ARRAY['Eryngium aristulatum subsp. parishii','Eryngium aristulatum var. parishii','Eryngium jepsonii var. parishii','Eryngium parishii']::text[]),
  ('Eryngium proteiflorum','Pr',3642755,ARRAY['Eryngium proteiflorum']::text[]),
  ('Tauschia allioides','P',5539277,ARRAY['Tauschia allioides']::text[]),
  ('Tauschia bicolor','Pr',5539266,ARRAY['Tauschia bicolor']::text[]),
  ('Tauschia tarahumara','Pr',5539124,ARRAY['Tauschia tarahumara']::text[]),
  ('Asclepias mcvaughii','Pr',3575986,ARRAY['Asclepias mcvaughii']::text[]),
  ('Vallesia spectabilis','Pr',5535627,ARRAY['Vallesia spectabilis']::text[]),
  ('Anthurium podophyllum','A',2872599,ARRAY['Anthurium podophyllum','Anthurium ghiesbreghtii','Anthurium membranuliferum','Anthurium polytomum','Anthurium pseudopodophyllum','Pothos laciniatus','Pothos podophyllum']::text[]),
  ('Dieffenbachia seguine','A',2869345,ARRAY['Dieffenbachia seguine','Arum seguinum','Caladium seguinum','Dieffenbachia cognata','Dieffenbachia consobrina','Dieffenbachia conspurcata','Dieffenbachia gigantea','Dieffenbachia gollmeriana','Dieffenbachia seguine var. nobilis','Dieffenbachia ventenatiana']::text[]),
  ('Lemna trisulca','Pr',2867579,ARRAY['Lemna trisulca','Hydrophace trisulca','Lemna trisulca var. linearis','Lenticula trisulca','Staurogeton trisulcus']::text[]),
  ('Lemna turionifera','Pr',2867631,ARRAY['Lemna turionifera']::text[]),
  ('Monstera adansonii','A',2868136,ARRAY['Monstera adansonii','Dracontium pertusum']::text[]),
  ('Monstera punctulata','A',2868198,ARRAY['Monstera punctulata','Anadendrum punctulatum']::text[]),
  ('Monstera tuberculata','A',2868210,ARRAY['Monstera tuberculata','Monstera tuberculata var. tuberculata']::text[]),
  ('Spathiphyllum friedrichsthalii','A',2869742,ARRAY['Spathiphyllum friedrichsthalii','Spathiphyllum friedrichsthalii angustifolium','Spathiphyllum friedrichsthalii brevifolium','Spathiphyllum friedrichsthalii latifolium','Spathiphyllum fendleri','Massowia friedrichsthalii']::text[]),
  ('Attalea guacuyule','Pr',2732820,ARRAY['Attalea guacuyule','Cocos guacuyule','Orbignya guacuyule']::text[]),
  ('Bactris major','Pr',2733004,ARRAY['Bactris major','Augustinea balanoidea','Bactris balanoidea','Bactris ovata','Pyrenoglyphis balanoidea']::text[]),
  ('Brahea aculeata','A',2736790,ARRAY['Brahea aculeata','Erythea aculeata','Glaucothea aculeata']::text[]),
  ('Brahea berlandieri','Pr',NULL,ARRAY['Brahea berlandieri','Brahea bella','Brahea dulcis var. montereyensis','Brahea edulis var. montereyensis']::text[]),
  ('Brahea edulis','Pr',2736827,ARRAY['Brahea edulis','Erythea edulis']::text[]),
  ('Brahea moorei','Pr',2736826,ARRAY['Brahea moorei']::text[]),
  ('Brahea nitida','Pr',8200317,ARRAY['Brahea nitida','Brahea prominens']::text[]),
  ('Calyptrogyne ghiesbreghtiana subsp. ghiesbreghtiana','A',7227423,ARRAY['Calyptrogyne ghiesbreghtiana subsp. ghiesbreghtiana','Calyptrogyne ghiesbreghtii','Calyptrogyne brachystachys','Geonoma costatifrons']::text[]),
  ('Chamaedorea alternans','A',2734706,ARRAY['Chamaedorea alternans','Nunnezharia alternans']::text[]),
  ('Chamaedorea arenbergiana','A',2734714,ARRAY['Chamaedorea arenbergiana','Nunnezharia arembergiana','Nunnezharia latifrons','Spathoscaphe arembergiana','Spathoscaphe arenbergiana']::text[]),
  ('Chamaedorea atrovirens','A',2734399,ARRAY['Chamaedorea atrovirens','Nunnezharia atrovirens','Vadia atrovirens']::text[]),
  ('Chamaedorea carchensis','A',2734636,ARRAY['Chamaedorea carchensis']::text[]),
  ('Chamaedorea cataractarum','A',2734724,ARRAY['Chamaedorea cataractarum','Nunnezharia cataractarum','Stachyophorbe cataractarum']::text[]),
  ('Chamaedorea elatior','A',2734637,ARRAY['Chamaedorea elatior','Anothea scandens','Chamaedorea desmoncoides','Chamaedorea elatior var. bambusoides','Chamaedorea elatior var. desmoncoides','Chamaedorea resinifera','Chamaedorea scandens','Chamaedorea scandens var. bambusoides','Chamaedorea scandens var. desmoncoides']::text[]),
  ('Chamaedorea ernesti-augusti','A',2734676,ARRAY['Chamaedorea ernesti-augusti','Chamaedorea glazioviana','Eleutheropetalum ernesti-augusti','Morenia ernesti- augusti','Nunnezharia ernesti-augusti']::text[]),
  ('Chamaedorea foveata','A',2734569,ARRAY['Chamaedorea foveata']::text[]),
  ('Chamaedorea fractiflexa','A',2734586,ARRAY['Chamaedorea fractiflexa']::text[]),
  ('Chamaedorea geonomiformis','P',2734378,ARRAY['Chamaedorea geonomiformis','Chamaedorea tenella','Nunnezharia geonomiformis','Nunnezharia tenella']::text[]),
  ('Chamaedorea glaucifolia','P',2734507,ARRAY['Chamaedorea glaucifolia','Discoma glaucifolia','Nunnezharia glaucifolia']::text[]),
  ('Chamaedorea graminifolia','A',2734532,ARRAY['Chamaedorea graminifolia','Nunnezharia graminifolia']::text[]),
  ('Chamaedorea hooperiana','A',2734527,ARRAY['Chamaedorea hooperiana']::text[]),
  ('Chamaedorea klotzschiana','Pr',2734735,ARRAY['Chamaedorea klotzschiana','Nunnezharia klotzschiana']::text[]),
  ('Chamaedorea liebmannii','A',2734538,ARRAY['Chamaedorea liebmannii','Collinia elatior','Chamaedorea aequalis','Chamaedorea ferruginea','Chamaedorea lepidota','Chamaedorea liebmannii var. lepidota','Chamaedorea velutina','Lophothele ramea','Nunnezharia lepidota','Nunnezharia liebmannii','Nunnezharia velutina']::text[]),
  ('Chamaedorea metallica','P',2734536,ARRAY['Chamaedorea metallica']::text[]),
  ('Chamaedorea microspadix','A',2734713,ARRAY['Chamaedorea microspadix']::text[]),
  ('Chamaedorea nubium','A',2734409,ARRAY['Chamaedorea nubium']::text[]),
  ('Chamaedorea oblongata','A',2734422,ARRAY['Chamaedorea oblongata','Chamaedorea corallina','Chamaedorea corallocarpa','Chamaedorea fusca','Chamaedorea lunata','Chamaedorea paradoxa','Mauranthe lunata','Morenia corallina','Nunnezharia lunata','Nunnezharia oblongata','Nunnezharia paradoxa']::text[]),
  ('Chamaedorea oreophila','A',2734496,ARRAY['Chamaedorea oreophila','Nunnezharia oreophila','Stachyophorbe montana','Stachyophorbe oreophila']::text[]),
  ('Chamaedorea parvisecta','A',2734632,ARRAY['Chamaedorea parvisecta','Chamaedorea digitata','Chamaedorea pulchra']::text[]),
  ('Chamaedorea pinnatifrons','A',2734435,ARRAY['Chamaedorea pinnatifrons','Chamaedorea boliviensis','Chamaedorea depauperata','Chamaedorea geonomoides','Chamaedorea herrerae','Chamaedorea lanceolata']::text[]),
  ('Chamaedorea pochutlensis','A',2734491,ARRAY['Chamaedorea pochutlensis','Nunnezharia karwinskyana','Nunnezharia pochutlensis']::text[]),
  ('Chamaedorea queroana','A',2734511,ARRAY['Chamaedorea queroana']::text[]),
  ('Chamaedorea quezalteca','A',NULL,ARRAY['Chamaedorea quezalteca','Legnea laciniata']::text[]),
  ('Chamaedorea rhizomatosa','A',2734566,ARRAY['Chamaedorea rhizomatosa']::text[]),
  ('Chamaedorea rigida','A',8817096,ARRAY['Chamaedorea rigida','Nunnezharia rigida']::text[]),
  ('Chamaedorea rojasiana','A',2734565,ARRAY['Chamaedorea rojasiana']::text[]),
  ('Chamaedorea sartorii','A',2734512,ARRAY['Chamaedorea sartorii','Chamaedorea aurantiaca','Chamaedorea oblongata var. conferta','Eleutheropetalum sartorii','Eleutheropetalum sartorii var. conferta','Morenia oblongata','Nunnezharia aurantiaca','Nunnezharia sartorii']::text[]),
  ('Chamaedorea schiedeana','A',2734621,ARRAY['Chamaedorea schiedeana','Chamaedorea speciosa','Kunthia xalapensis','Nunnezharia schiedeana']::text[]),
  ('Chamaedorea simplex','A',2734581,ARRAY['Chamaedorea simplex']::text[]),
  ('Chamaedorea stolonifera','A',2734743,ARRAY['Chamaedorea stolonifera']::text[]),
  ('Chamaedorea stricta','A',2734723,ARRAY['Chamaedorea stricta']::text[]),
  ('Chamaedorea tuerckheimii','P',2734503,ARRAY['Chamaedorea tuerckheimii','Kinetostigma tuerckheimii','Malortiea tuerckheimii']::text[]),
  ('Chamaedorea vulgata','A',2734531,ARRAY['Chamaedorea vulgata']::text[]),
  ('Chamaedorea whitelockiana','A',2734402,ARRAY['Chamaedorea whitelockiana']::text[]),
  ('Chamaedorea woodsoniana','A',2734738,ARRAY['Chamaedorea woodsoniana','Chamaedorea vistae']::text[]),
  ('Coccothrinax readii','A',2735226,ARRAY['Coccothrinax readii']::text[]),
  ('Cryosophila argentea','A',NULL,ARRAY['Cryosophila argentea','Acanthorrhiza collinsii','Cryosophila bifurcata']::text[]),
  ('Cryosophila nana','A',2731936,ARRAY['Cryosophila nana','Acanthorrhiza aculeata','Acanthorrhiza mocinnoi','Copernicia nana','Corypha nana','Chamaerops mocinnoi','Trithrinax aculeata']::text[]),
  ('Gaussia gomez-pompae','A',5293088,ARRAY['Gaussia gomez-pompae','Opsiandra gomez- pompae']::text[]),
  ('Gaussia maya','A',5293087,ARRAY['Gaussia maya','Opsiandra maya']::text[]),
  ('Geonoma pinnatifrons subsp. membranacea','A',7968456,ARRAY['Geonoma pinnatifrons subsp. membranacea','Geonoma membranacea']::text[]),
  ('Pseudophoenix sargentii','A',2737019,ARRAY['Pseudophoenix sargentii','Cyclospathe northropiorum','Chamaephoenix sargentii','Sargentia aricocca']::text[]),
  ('Reinhardtia elegans','A',5294706,ARRAY['Reinhardtia elegans','Reinhardtia spinigera']::text[]),
  ('Reinhardtia gracilis','Pr',5294709,ARRAY['Reinhardtia gracilis','Malortiea gracilis','Reinhardtia gracilior']::text[]),
  ('Roystonea dunlapiana','Pr',2733734,ARRAY['Roystonea dunlapiana']::text[]),
  ('Roystonea regia','Pr',2733755,ARRAY['Roystonea regia','Oreodoxa regia']::text[]),
  ('Sabal gretherae','Pr',2732481,ARRAY['Sabal gretherae']::text[]),
  ('Sabal pumos','Pr',2732561,ARRAY['Sabal pumos','Copernicia pumos','Corypha pumos','Sabal dugesii']::text[]),
  ('Sabal uresana','Pr',2732567,ARRAY['Sabal uresana','Inodes uresana']::text[]),
  ('Synechanthus fibrosus','P',2736139,ARRAY['Synechanthus fibrosus','Collinia fibrosa','Chamaedorea fibrosa','Rathea fibrosa','Synechanthus mexicanus']::text[]),
  ('Thrinax radiata','A',6109608,ARRAY['Thrinax radiata','Coccothrinax radiata']::text[]),
  ('Agave abisaii','A',8827235,ARRAY['Agave abisaii']::text[]),
  ('Agave andreae','A',8746203,ARRAY['Agave andreae']::text[]),
  ('Agave bracteosa','P',2766710,ARRAY['Agave bracteosa']::text[]),
  ('Agave chiapensis','Pr',2766658,ARRAY['Agave chiapensis','Agave teopiscana']::text[]),
  ('Agave congesta','Pr',2766984,ARRAY['Agave congesta']::text[]),
  ('Agave dasylirioides','A',NULL,ARRAY['Agave dasylirioides','Agave dealbata','Agave intrepida']::text[]),
  ('Agave guiengola','P',2767160,ARRAY['Agave guiengola']::text[]),
  ('Agave gypsophila','A',2766657,ARRAY['Agave gypsophila']::text[]),
  ('Agave impressa','A',2766464,ARRAY['Agave impressa']::text[]),
  ('Agave kewensis','P',2766605,ARRAY['Agave kewensis','Agave grijalvensis']::text[]),
  ('Agave kristenii','A',8917134,ARRAY['Agave kristenii']::text[]),
  ('Agave nizandensis','P',2767164,ARRAY['Agave nizandensis']::text[]),
  ('Agave ornithobroma','Pr',2766925,ARRAY['Agave ornithobroma']::text[]),
  ('Agave pablocarrilloi','A',8979757,ARRAY['Agave pablocarrilloi']::text[]),
  ('Agave parrasana','Pr',2767006,ARRAY['Agave parrasana','Agave wislizenii']::text[]),
  ('Agave parviflora','A',2766485,ARRAY['Agave parviflora','Agave hartmanii','Agave parviflora subsp. parviflora']::text[]),
  ('Agave peacockii','Pr',2766894,ARRAY['Agave peacockii','Agave macroacantha var. latifolia','Agave roezliana var. peacockii']::text[]),
  ('Agave polianthiflora','A',2766466,ARRAY['Agave polianthiflora']::text[]),
  ('Agave titanota','A',2767118,ARRAY['Agave titanota']::text[]),
  ('Agave vera-cruz','P',2766994,ARRAY['Agave vera-cruz','Agave cyanophylla','Agave haworthiana','Agave lepida','Agave lurida','Agave magni','Agave manguai','Agave mexicana','Agave polyphylla','Agave vera-crucis','Agave vernae']::text[]),
  ('Agave victoriae-reginae','P',2766696,ARRAY['Agave victoriae-reginae','Agave consideranti','Agave ferdinandi- regis','Agave nickelsii','Agave victoriae- reginae f. dentata','Agave victoriae- reginae f. latifolia','Agave victoriae- reginae f. longifolia','Agave victoriae- reginae f. longispina','Agave victoriae- reginae f. nickelsii','Agave victoriae- reginae f. ornata','Agave victoriae- reginae f. stolonifera','Agave victoriae- reginae subsp. victoriae-reginae']::text[]),
  ('Agave vizcainoensis','A',2766887,ARRAY['Agave vizcainoensis']::text[]),
  ('Beaucarnea goldmanii','A',2768019,ARRAY['Beaucarnea goldmanii']::text[]),
  ('Beaucarnea gracilis','A',2768022,ARRAY['Beaucarnea gracilis','Beaucarnea oedipus','Dasylirion gracile','Nolina gracilis']::text[]),
  ('Beaucarnea hiriartiae','A',2768028,ARRAY['Beaucarnea hiriartiae']::text[]),
  ('Beaucarnea hookeri','A',2776514,ARRAY['Beaucarnea hookeri','Calibanus caespitosus','Calibanus hookeri','Dasylirion caespitosum','Dasylirion hartwegianum','Dasylirion hookeri']::text[]),
  ('Beaucarnea pliabilis','A',2768042,ARRAY['Beaucarnea pliabilis','Beaucarnea ameliae','Beaucarnea petenensis','Dasylirion pliabile','Dracaena petenensis','Nolina pliabilis']::text[]),
  ('Beaucarnea recurvata','A',2768035,ARRAY['Beaucarnea recurvata','Beaucarnea inermis','Beaucarnea tuberculata','Dasylirion inerme','Dasylirion recurvatum','Nolina recurvata']::text[]),
  ('Beaucarnea sanctomariana','A',2768018,ARRAY['Beaucarnea sanctomariana']::text[]),
  ('Beaucarnea stricta','P',2768029,ARRAY['Beaucarnea stricta','Beaucarnea glauca','Beaucarnea purpusii','Beaucarnea recurvata var. stricta','Dasylirion strictum','Nolina stricta']::text[]),
  ('Beschorneria albiflora','Pr',2769063,ARRAY['Beschorneria albiflora','Beschorneria chiapensis']::text[]),
  ('Beschorneria calcicola','A',2769052,ARRAY['Beschorneria calcicola']::text[]),
  ('Beschorneria tubiflora','A',2769045,ARRAY['Beschorneria tubiflora','Fourcroya tubiflora','Furcraea tubiflora']::text[]),
  ('Beschorneria wrightii','Pr',2769050,ARRAY['Beschorneria wrightii','Beschorneria pubescens']::text[]),
  ('Dasylirion acrotrichum','A',2772610,ARRAY['Dasylirion acrotrichum','Barbacenia gracilis','Dasylirion gracile','Dasylirion robustum','Roulinia acrotricha','Roulinia gracilis','Yucca acrotricha']::text[]),
  ('Dasylirion longissimum','A',2772623,ARRAY['Dasylirion longissimum','Dasylirion longissimum treleasei']::text[]),
  ('Dasylirion palaciosii .','Pr',2772609,ARRAY['Dasylirion palaciosii']::text[]),
  ('Dasylirion quadrangulatum','A',2772627,ARRAY['Dasylirion quadrangulatum','Dasylirion juncifolium']::text[]),
  ('Furcraea macdougalii','E',NULL,ARRAY['Furcraea macdougalii']::text[]),
  ('Furcraea parmentieri','A',2769854,ARRAY['Furcraea parmentieri','Agave argyrophylla','Agave toneliana','Beschorneria floribunda','Beschorneria multiflora','Fourcroya roezlii','Furcraea bedinghausii','Furcraea longa','Furcraea longaeva subsp. bedinghausii','Furcraea roezlii','Roezlia bulbifera','Roezlia regia','Yucca argyrophylla','Yucca parmentieri','Yucca toneliana']::text[]),
  ('Maianthemum racemosum','A',2769457,ARRAY['Maianthemum racemosum','Convallaria ciliata','Convallaria racemosa','Maianthemum racemosum subsp. racemosum','Polygonastrum racemosum','Sigillaria ciliata','Sigillaria multiflora','Smilacina racemosa','Smilacina racemosa var. cylindrata','Smilacina flexicaulis','Smilacina latifolia']::text[]),
  ('Maianthemum stellatum','A',2769493,ARRAY['Maianthemum stellatum','Asteranthemum stellatum','Asteranthemum vulgare','Asteranthemum vulgare var. uniflorum','Convallaria stellata','Smilacina liliacea','Smilacina stellata','Smilacina stellata f. paniculata','Smilacina stellata var. crassa','Smilacina stellata var. sessilifolia','Tovaria sessilifolia','Tovaria stellata','Unifolium liliaceum','Unifolium sessilifolium','Unifolium stellatum','Vagnera angustifolia','Vagnera sessilifolia','Vagnera stellata','Vagnera stellata var. mollis']::text[]),
  ('Manfreda brunnea','A',2771809,ARRAY['Manfreda brunnea','Agave brunnea','Polianthes brunnea']::text[]),
  ('Manfreda guerrerensis','P',3723446,ARRAY['Manfreda guerrerensis','Agave guerrerensis']::text[]),
  ('Manfreda longiflora','A',2771790,ARRAY['Manfreda longiflora','Agave longiflora','Polianthes runyonii','Runyonia longiflora']::text[]),
  ('Manfreda nanchititlensis','A',3723329,ARRAY['Manfreda nanchititlensis','Agave nanchititlensis']::text[]),
  ('Manfreda planifolia','Pr',2771796,ARRAY['Manfreda planifolia','Agave planifolia','Polianthes planifolia']::text[]),
  ('Manfreda potosina','Pr',2771800,ARRAY['Manfreda potosina','Agave potosina','Delpinoa gracillima','Polianthes potosina']::text[]),
  ('Nolina cismontana','Pr',2777000,ARRAY['Nolina cismontana']::text[]),
  ('Nolina interrata','Pr',2777027,ARRAY['Nolina interrata']::text[]),
  ('Petronymphe decora','P',2770767,ARRAY['Petronymphe decora']::text[]),
  ('Polianthes densiflora','Pr',NULL,ARRAY['Polianthes densiflora','Bravoa densiflora','Pseudobravoa densiflora']::text[]),
  ('Polianthes howardii','Pr',2775458,ARRAY['Polianthes howardii','Agave howardii']::text[]),
  ('Polianthes longiflora','Pr',NULL,ARRAY['Polianthes longiflora','Polianthes michoacana']::text[]),
  ('Polianthes palustris','Pr',2775445,ARRAY['Polianthes palustris','Agave palustris']::text[]),
  ('Polianthes platyphylla','Pr',2775450,ARRAY['Polianthes platyphylla','Bravoa platyphylla','Agave platyphylla']::text[]),
  ('Yucca endlichiana','Pr',2775526,ARRAY['Yucca endlichiana','Sarcoyucca endlichiana']::text[]),
  ('Yucca grandiflora','Pr',2775700,ARRAY['Yucca grandiflora']::text[]),
  ('Yucca lacandonica','A',2775702,ARRAY['Yucca lacandonica']::text[]),
  ('Yucca queretaroensis','P',2775606,ARRAY['Yucca queretaroensis']::text[]),
  ('Adenothamnus validus','P',3098996,ARRAY['Adenothamnus validus','Madia valida']::text[]),
  ('Arnicastrum guerrerense','Pr',3139277,ARRAY['Arnicastrum guerrerense']::text[]),
  ('Carphochaete macrocephala','Pr',3143119,ARRAY['Carphochaete macrocephala','Oxylobus macrocephalus','Revealia macrocephala','Revealia stevioides']::text[]),
  ('Centromadia perennis','A',3145381,ARRAY['Centromadia perennis']::text[]),
  ('Dahlia scapigera','Pr',5387170,ARRAY['Dahlia scapigera','Dahlia scapigera f. typica','Dahlia scapigera var. typica','Dahlia scapigera var. scapigera','Dahlia scapigera f. scapigera','Georgina scapigera']::text[]),
  ('Dahlia tenuicaulis','Pr',5387162,ARRAY['Dahlia tenuicaulis']::text[]),
  ('Hazardia orcuttii','P',5389280,ARRAY['Hazardia orcuttii','Haplopappus orcuttii']::text[]),
  ('Perymenium wilburorum','P',3132176,ARRAY['Perymenium wilburorum']::text[]),
  ('Psacalium nanum','Pr',3097659,ARRAY['Psacalium nanum']::text[]),
  ('Stevia cruzii','Pr',3125611,ARRAY['Stevia cruzii']::text[]),
  ('Villasenoria orcuttii','P',3149506,ARRAY['Villasenoria orcuttii','Senecio orcuttii','Telanthophora orcuttii']::text[]),
  ('Zinnia citrea','Pr',3111751,ARRAY['Zinnia citrea']::text[]),
  ('Zinnia violacea','A',NULL,ARRAY['Zinnia violacea','Zinnia australis']::text[]),
  ('Carpinus caroliniana','A',2875842,ARRAY['Carpinus caroliniana','Carpinus americana tropicalis','Carpinus americanus','Carpinus caroliniana caroliniana','Carpinus ostryoides']::text[]),
  ('Ostrya virginiana','Pr',5332289,ARRAY['Ostrya virginiana','Carpinus virginiana','Ostrya mexicana','Ulmus lesuerii']::text[]),
  ('Handroanthus impetiginosus','A',NULL,ARRAY['Handroanthus impetiginosus','Tabebuia impetiginosa','Tabebuia palmeri']::text[]),
  ('Tabebuia chrysantha','A',NULL,ARRAY['Tabebuia chrysantha','Bignonia chrysantha','Tabebuia rufescens','Tecoma chrysantha','Tecoma evenia','Tecoma palmeri']::text[]),
  ('Amoreuxia palmatifida','Pr',9683840,ARRAY['Amoreuxia palmatifida','Amoreuxia colombiana','Amoreuxia schiedeana','Cochlospermum palmatifidum']::text[]),
  ('Amoreuxia wrightii','P',9813989,ARRAY['Amoreuxia wrightii','Cochlospermum potentilloides','Amoreuxia potentilloides','Cochlospermum wrightii']::text[]),
  ('Draba nivicola','A',3049587,ARRAY['Draba nivicola','Draba orbiculata','Draba nivicola var. orbiculata']::text[]),
  ('Catopsis berteroniana','Pr',4018489,ARRAY['Catopsis berteroniana','Catopsis mosenii','Pogospermum berteronianum','Renealmia pendula','Tillandsia berteroniana','Tillandsia pendula']::text[]),
  ('Tillandsia carlos-hankii','A',2695433,ARRAY['Tillandsia carlos-hankii']::text[]),
  ('Tillandsia chiapensis','A',2695997,ARRAY['Tillandsia chiapensis']::text[]),
  ('Tillandsia concolor','A',2695950,ARRAY['Tillandsia concolor','Tillandsia palmasolana']::text[]),
  ('Tillandsia elongata','A',2695706,ARRAY['Tillandsia elongata','Tillandsia elongata var. elongata','Tillandsia elongata ssp. subimbricata']::text[]),
  ('Tillandsia festucoides','Pr',2695045,ARRAY['Tillandsia festucoides','Tillandsia caricifolia']::text[]),
  ('Tillandsia flexuosa','Pr',2695344,ARRAY['Tillandsia flexuosa','Platystachys patens','Tillandsia aloifolia','Tillandsia patens','Vriesea aloifolia']::text[]),
  ('Tillandsia imperialis','A',2695858,ARRAY['Tillandsia imperialis','Tillandsia strobilantha']::text[]),
  ('Tillandsia lampropoda','A',2695767,ARRAY['Tillandsia lampropoda','Tillandsia lampropoda var. major','Tillandsia lampropoda var. lampropoda']::text[]),
  ('Tillandsia mauryana','A',2694877,ARRAY['Tillandsia mauryana','Tillandsia mauryana secundifolia','Viridantha mauryana']::text[]),
  ('Tillandsia ortgiesiana','A',2695845,ARRAY['Tillandsia ortgiesiana']::text[]),
  ('Tillandsia polita','A',2695712,ARRAY['Tillandsia polita','Tillandsia polita var. elongata','Tillandsia vicentina var. glabra']::text[]),
  ('Tillandsia ponderosa','A',2695373,ARRAY['Tillandsia ponderosa']::text[]),
  ('Tillandsia pueblensis','A',2695836,ARRAY['Tillandsia pueblensis','Tillandsia pueblensis var. pueblensis']::text[]),
  ('Tillandsia roland-gosselinii','A',2695553,ARRAY['Tillandsia roland-gosselinii']::text[]),
  ('Tillandsia seleriana','A',2694507,ARRAY['Tillandsia seleriana','Tillandsia ehlersiana']::text[]),
  ('Tillandsia socialis','A',2695306,ARRAY['Tillandsia socialis']::text[]),
  ('Tillandsia tricolor','A',2694957,ARRAY['Tillandsia tricolor','Platystachys complanata','Tillandsia acroleuca','Tillandsia botterii','Tillandsia melanocrater','Vriesea botteri','Vriesea xiphostachys']::text[]),
  ('Vriesea malzinei var. disticha','A',NULL,ARRAY['Vriesea malzinei var. disticha']::text[]),
  ('Werauhia pycnantha','A',2700232,ARRAY['Werauhia pycnantha','Vriesea ovandensis','Werauhia ovandensis']::text[]),
  ('Werauhia werckleana','A',2699927,ARRAY['Werauhia werckleana','Vriesea breedloveana','Vriesea cornus-cervi','Werauhia breedloveana','Werauhia cornus- cervi']::text[]),
  ('Beiselia mexicana','P',3993802,ARRAY['Beiselia mexicana']::text[]),
  ('Bursera arborea','A',3993181,ARRAY['Bursera arborea','Terebinthus arborea']::text[]),
  ('Bursera bonetii','Pr',3992940,ARRAY['Bursera bonetii']::text[]),
  ('Bursera coyucensis','Pr',3992652,ARRAY['Bursera coyucensis']::text[]),
  ('Brasenia schreberi','A',2882446,ARRAY['Brasenia schreberi','Brasenia nymphoides','Brasenia purpurea','Brasenia pelta','Brasenia hydropeltis','Brasenia peltata','Cabomba peltata','Menyanthes peltata']::text[]),
  ('Acanthocereus cuixmalensis','Pr',10744674,ARRAY['Acanthocereus cuixmalensis','Peniocereus cuixmalensis']::text[]),
  ('Acanthocereus fosterianus','Pr',10837718,ARRAY['Acanthocereus fosterianus','Peniocereus fosterianus','Peniocereus fosterianus var. multitepalum','Peniocereus fosterianus var. nizandensis']::text[]),
  ('Acanthocereus maculatus','Pr',3956277,ARRAY['Acanthocereus maculatus','Cereus maculatus','Peniocereus maculatus']::text[]),
  ('Acanthocereus tepalcatepecanus','Pr',10699627,ARRAY['Acanthocereus tepalcatepecanus','Peniocereus tepalcatepecanus']::text[]),
  ('Acharagma aguirreanum','Pr',NULL,ARRAY['Acharagma aguirreanum','Escobaria aguirreana','Gymnocactus aguirreanus','Thelocactus aguirreanus']::text[]),
  ('Acharagma roseanum','Pr',7283576,ARRAY['Acharagma roseanum']::text[]),
  ('Aporocactus flagelliformis','P',7283331,ARRAY['Aporocactus flagelliformis','Aporocactus flagelliformis var. leptophis','Aporocactus flagelliformis var. pfeifferi','Aporocactus flagriformis','Aporocactus leptophis','Cactus flagelliformis','Cereus flagelliformis','Cereus flagelliformis var. leptophis','Cereus flagriformis','Cereus leptophis','Disocactus flagelliformis','Disocactus flagriformis']::text[]),
  ('Ariocarpus agavoides','Pr',7283173,ARRAY['Ariocarpus agavoides','Ariocarpus agavoides subsp. pulcher','Ariocarpus agavoides subsp. sanluisensis','Ariocarpus kotschoubeyanus subsp. agavoides','Neogomesia agavoides']::text[]),
  ('Ariocarpus fissuratus subsp. bravoanus','P',NULL,ARRAY['Ariocarpus fissuratus subsp. bravoanus','Ariocarpus bravoanus','Ariocarpus kotschoubeyanus subsp. bravoanus']::text[]),
  ('Ariocarpus fissuratus subsp. hintonii','P',NULL,ARRAY['Ariocarpus fissuratus subsp. hintonii','Ariocarpus bravoanus subsp. hintonii','Ariocarpus fissuratus var. hintonii']::text[]),
  ('Ariocarpus kotschoubeyanus','Pr',7283031,ARRAY['Ariocarpus kotschoubeyanus','Anhalonium kotschoubeyanum','Ariocarpus kotschoubeyanus subsp. albiflorus','Ariocarpus kotschoubeyanus subsp. elephantidens','Ariocarpus kotschoubeyanus subsp. macdowellii','Ariocarpus kotschoubeyanus subsp. neotulensis','Ariocarpus kotschoubeyanus subsp. skarupkeanus','Ariocarpus kotschoubeyanus subsp. sladkovskyi','Ariocarpus kotschoubeyanus subsp. tulensis','Ariocarpus kotschoubeyanus var. albiflorus','Ariocarpus kotschoubeyanus var. elephantidens','Ariocarpus kotschoubeyanus var. macdowellii','Ariocarpus macdowellii','Roseocactus kotschoubeyanus','Roseocactus kotschoubeyanus subsp. macdowellii','Roseocactus kotschoubeyanus var. albiflorus','Roseocactus kotschoubeyanus var. macdowellii']::text[]),
  ('Ariocarpus retusus','Pr',3084099,ARRAY['Ariocarpus retusus']::text[]),
  ('Ariocarpus scaphirostris','P',4927403,ARRAY['Ariocarpus scaphirostris','Ariocarpus scaphirostris var. swobodae']::text[]),
  ('Ariocarpus trigonus','A',7282951,ARRAY['Ariocarpus trigonus','Anhalonium trigonum','Ariocarpus elongatus subsp. horacekii','Ariocarpus retusus subsp. trigonus','Ariocarpus trigonus var. horacekii','Ariocarpus trigonus var. minor']::text[]),
  ('Astrophytum asterias','P',5384219,ARRAY['Astrophytum asterias','Astrophytum asterias var. magnipunctatum','Astrophytum asterias var. multipunctatum','Astrophytum asterias var. nudicarpa','Astrophytum asterias var. nudum','Astrophytum asterias var. pubescente','Astrophytum asterias var. roseiflorum','Astrophytum asterias var. seminuda','Echinocactus asterias']::text[]),
  ('Astrophytum capricorne','A',7282583,ARRAY['Astrophytum capricorne','Astrophytum capricorne f. aureum','Astrophytum capricorne f. crassispinum','Astrophytum capricorne f. minus','Astrophytum capricorne f. niveum','Astrophytum capricorne subsp. sanjuanense','Astrophytum capricorne subsp. senile','Astrophytum capricorne var. crassispinum','Astrophytum capricorne var. mayor','Astrophytum capricorne var. minus','Astrophytum capricorne var. orientale','Astrophytum capricorne var. senile','Astrophytum crassispinum','Astrophytum niveum','Astrophytum senile','Echinocactus capricornis','Echinocactus capricornis var. aureus','Echinocactus capricornis var. crassispinus','Echinocactus capricornis var. minor','Echinocactus capricornis var. niveus','Echinocactus capricornis var. senilis','Maierocactus capricornis']::text[]),
  ('Astrophytum myriostigma','A',7282451,ARRAY['Astrophytum myriostigma','Astrophytum columnare','Astrophytum mirum','Astrophytum myriostigma f. nudum','Astrophytum myriostigma f. quadricostatum','Astrophytum myriostigma f. tulense','Astrophytum myriostigma subsp. potosinum','Astrophytum myriostigma subsp. tamaulipense','Astrophytum myriostigma subsp. tulense','Astrophytum myriostigma var. caespitosum','Astrophytum myriostigma var. cereiforme','Astrophytum myriostigma var. columnaris','Astrophytum myriostigma var. nudum','Astrophytum myriostigma var. quadricostatum','Astrophytum myriostigma var. strongylogonum','Astrophytum myriostigma var. tamaulipense','Astrophytum prismaticum','Astrophytum tulense','Cereus calicoche','Echinocactus myriostigma','Echinocactus myriostigma subsp. potosina','Echinocactus myriostigma subsp. quadricostatum','Echinocactus myriostigma var. columnaris','Echinocactus myriostigma var. nuda']::text[]),
  ('Astrophytum ornatum','A',7282413,ARRAY['Astrophytum ornatum','Astrophytum ornatum f. glabrescens','Astrophytum ornatum f. mirbelii','Astrophytum ornatum var. glabrescens','Astrophytum ornatum var. mirbelii','Astrophytum ornatum var. niveum','Astrophytum ornatum var. strongylogonum','Astrophytum ornatum var. virens','Echinocactus mirbelii','Echinocactus ornatus','Echinocactus ornatus var. glabrescens']::text[]),
  ('Aztekium hintonii','Pr',10754356,ARRAY['Aztekium hintonii','Aztekonia hintonii']::text[]),
  ('Aztekium ritteri','A',10839092,ARRAY['Aztekium ritteri','Aztekium valdezii']::text[]),
  ('Backebergia militaris','Pr',8055601,ARRAY['Backebergia militaris','Backebergia chrysomalla','Cephalocereus chrysomallus','Cephalocereus militaris','Cereus chrysomallus','Cereus militaris','Mitrocereus militaris','Pachycereus militaris','Pilocereus chrysomallus']::text[]),
  ('Carnegiea gigantea','A',5384200,ARRAY['Carnegiea gigantea','Carnegiea gigantea f. aberrans','Carnegiea gigantea f. cristata','Cereus giganteus','Pilocereus engelmannii','Pilocereus giganteus']::text[]),
  ('Cephalocereus nizandensis','Pr',NULL,ARRAY['Cephalocereus nizandensis','Neodawsonia nizandensis']::text[]),
  ('Cephalocereus senilis','A',7283905,ARRAY['Cephalocereus senilis','Cactus senilis','Cephalocereus senilis f. cristatus','Cephalocereus senilis f. fasciatus','Cephalophorus senilis','Cereus senilis','Pilocereus senilis','Pilocereus senilis var. cristatus']::text[]),
  ('Cochemiea halei','Pr',3960019,ARRAY['Cochemiea halei','Mammillaria halei']::text[]),
  ('Cochemiea pondii subsp. maritima','Pr',NULL,ARRAY['Cochemiea pondii subsp. maritima','Cochemiea maritima','Mammillaria maritima','Mammillaria pondii subsp. maritima']::text[]),
  ('Cochemiea pondii subsp. pondii','Pr',NULL,ARRAY['Cochemiea pondii subsp. pondii','Mammillaria pondii']::text[]),
  ('Cochemiea pondii subsp. setispina','Pr',NULL,ARRAY['Cochemiea pondii subsp. setispina','Cactus setispinus','Cochemiea setispina','Mammillaria pondii subsp. setispina','Mammillaria setispina']::text[]),
  ('Coryphantha delicata','Pr',3956690,ARRAY['Coryphantha delicata','Coryphantha jaumavei','Coryphantha panarottoi']::text[]),
  ('Coryphantha durangensis','Pr',7283740,ARRAY['Coryphantha durangensis']::text[]),
  ('Coryphantha echinoidea','Pr',3956612,ARRAY['Coryphantha echinoidea','Coryphantha schwarziana','Mammillaria echinoidea']::text[]),
  ('Coryphantha elephantidens subsp. elephantidens','A',7283723,ARRAY['Coryphantha elephantidens subsp. elephantidens','Coryphantha elephantidens var. barciae','Coryphantha elephantidens var. roseiflora','Coryphantha garessii','Coryphantha recurvispina','Coryphantha sulcolanata','Mammillaria elephantidens','Mammillaria recurvispina','Mammillaria sulcolanata']::text[]),
  ('Coryphantha elephantidens subsp. greenwoodii','Pr',3956548,ARRAY['Coryphantha elephantidens subsp. greenwoodii','Coryphantha greenwoodii']::text[]),
  ('Coryphantha georgii','Pr',3956478,ARRAY['Coryphantha georgii','Coryphantha grata','Coryphantha villarensis']::text[]),
  ('Coryphantha glanduligera','A',3956462,ARRAY['Coryphantha glanduligera','Coryphantha bergeriana','Mammillaria glanduligera']::text[]),
  ('Coryphantha Gracilis','P',3956433,ARRAY['Coryphantha gracilis','Escobrittonia gracilis']::text[]),
  ('Coryphantha maiz-tablasensis','A',3956033,ARRAY['Coryphantha maiz-tablasensis']::text[]),
  ('Coryphantha nickelsiae','A',3084423,ARRAY['Coryphantha nickelsiae','Coryphantha calochlora','Coryphantha sulcata var. nickelsiae','Mammillaria nickelsiae']::text[]),
  ('Coryphantha poselgeriana','A',7283491,ARRAY['Coryphantha poselgeriana','Coryphantha kieferiana','Coryphantha poselgeriana var. saltillensis','Coryphantha poselgeriana var. valida','Coryphantha salm-dyckiana var. brunnea','Coryphantha valida','Echinocactus poselgerianus','Mammillaria salm- dyckiana','Mammillaria salm-dyckiana var. brunnea','Mammillaria saltillensis','Mammillaria valida']::text[]),
  ('Coryphantha pseudoechinus','Pr',7283469,ARRAY['Coryphantha pseudoechinus']::text[]),
  ('Coryphantha pulleineana','Pr',3955452,ARRAY['Coryphantha pulleineana','Neolloydia pulleineana']::text[]),
  ('Coryphantha ramillosa','A',3084427,ARRAY['Coryphantha ramillosa']::text[]),
  ('Coryphantha retusa','Pr',7283374,ARRAY['Coryphantha retusa','Coryphantha melleospina','Coryphantha retusa var. melleospina','Coryphantha retusa var. pallidispina','Mammillaria mammillariaeformis','Mammillaria retusa','Melocactus mammillariaeformis']::text[]),
  ('Coryphantha vogtherriana','A',3954517,ARRAY['Coryphantha vogtherriana']::text[]),
  ('Coryphantha werdermannii','P',7283165,ARRAY['Coryphantha werdermannii','Coryphantha werdermannii subsp. unguispina']::text[]),
  ('Coryphantha wohlschlageri','Pr',3954458,ARRAY['Coryphantha wohlschlageri']::text[]),
  ('Cumarinia odorata','Pr',3954294,ARRAY['Cumarinia odorata','Coryphantha odorata','Neolloydia odorata']::text[]),
  ('Cylindropuntia anteojoensis','Pr',3953496,ARRAY['Cylindropuntia anteojoensis','Grusonia anteojoensis','Opuntia anteojoensis']::text[]),
  ('Cylindropuntia californica subsp. rosarica','A',3953286,ARRAY['Cylindropuntia californica subsp. rosarica','Cylindropuntia californica var. rosarica','Cylindropuntia rosarica','Grusonia hamiltonii','Opuntia hamiltonii','Opuntia rosarica']::text[]),
  ('Cylindropuntia santamaria','Pr',3952151,ARRAY['Cylindropuntia santamaria','Grusonia santamaria','Opuntia santamaria']::text[]),
  ('Digitostigma caput-medusae','P',5623659,ARRAY['Digitostigma caput-medusae','Astrophytum caput- medusae','Astrophytum caput-medusae']::text[]),
  ('Disocactus macdougallii','Pr',3949668,ARRAY['Disocactus macdougallii','Heliocereus macdougallii','Lobeira macdougallii','Nopalxochia macdougallii']::text[]),
  ('Disocactus phyllanthoides','A',3949582,ARRAY['Disocactus phyllanthoides','Cactus phyllanthoides','Epiphyllum phyllanthoides','Heliocereus phyllanthoides','Nopalxochia phyllanthoides','Phyllocactus phyllanthoides']::text[]),
  ('Echinocactus grusonii','P',10911827,ARRAY['Echinocactus grusonii','Kroenleinia grusonii']::text[]),
  ('Echinocactus parryi','A',3941714,ARRAY['Echinocactus parryi','Emorycactus parryi']::text[]),
  ('Echinocactus platyacanthus','P',7279711,ARRAY['Echinocactus platyacanthus','Echinocactus grandis','Echinocactus helophorus','Echinocactus ingens','Echinocactus ingens var. grandis','Echinocactus ingens var. palmeri','Echinocactus ingens var. saltillensis','Echinocactus ingens var. subinermis','Echinocactus ingens var. visnaga','Echinocactus karwinskii','Echinocactus palmeri','Echinocactus platyacanthus f. grandis','Echinocactus platyacanthus f. visnaga','Echinocactus saltillensis','Echinocactus visnaga']::text[]),
  ('Echinocereus adustus','A',7284176,ARRAY['Echinocereus adustus']::text[]),
  ('Echinocereus bristolii','Pr',7284082,ARRAY['Echinocereus bristolii','Echinocereus pectinatus var. bristolii']::text[]),
  ('Echinocereus freudenbergeri','A',NULL,ARRAY['Echinocereus freudenbergeri','Cephalocereus delaetii','Echinocereus delaetii','Echinocereus longisetus var. delaetii','Echinocereus longisetus subsp. freudenbergeri','Echinocereus delaetii var. freudenbergeri']::text[]),
  ('Echinocereus knippelianus','A',7283749,ARRAY['Echinocereus knippelianus']::text[]),
  ('Echinocereus laui','A',3956642,ARRAY['Echinocereus laui']::text[]),
  ('Echinocereus leucanthus','Pr',3956546,ARRAY['Echinocereus leucanthus','Wilcoxia albiflora']::text[]),
  ('Echinocereus lindsayi','P',NULL,ARRAY['Echinocereus lindsayi','Echinocereus ferreirianus subsp. lindsayi','Echinocereus ferreirianus var. lindsayi']::text[]),
  ('Echinocereus longisetus subsp. longisetus','Pr',7283703,ARRAY['Echinocereus longisetus subsp. longisetus','Cereus longisetus']::text[]),
  ('Echinocereus nivosus','Pr',3956114,ARRAY['Echinocereus nivosus','Echinocereus albatus']::text[]),
  ('Echinocereus palmeri','P',7283614,ARRAY['Echinocereus palmeri']::text[]),
  ('Echinocereus poselgeri','Pr',3084136,ARRAY['Echinocereus poselgeri','Cereus poselgeri','Cereus tuberosus','Echinocereus kroenleinii','Echinocereus poselgeri subsp. gerhardii','Echinocereus poselgeri subsp. kroenleinii','Echinocereus tamaulipensis','Echinocereus tamaulipensis subsp. deherdtii','Echinocereus tamaulipensis subsp. waldeisii','Echinocereus tuberosus','Echinocereus waldeisii','Wilcoxia kroenleinii','Wilcoxia poselgeri','Wilcoxia tamaulipensis','Wilcoxia tuberosa']::text[]),
  ('Echinocereus pulchellus subsp. pulchellus','Pr',NULL,ARRAY['Echinocereus pulchellus subsp. pulchellus','Cereus amoenus','Cereus pulchellus','Echinocactus pulchellus','Echinocereus amoenus','Echinocereus pulchellus subsp. sladkovskyi','Echinocereus pulchellus var. amoenus','Echinocereus pulchellus var. costatus','Echinopsis amoena']::text[]),
  ('Echinocereus pulchellus subsp. weinbergii','Pr',NULL,ARRAY['Echinocereus pulchellus subsp. weinbergii','Echinocereus pulchellus subsp. venustus','Echinocereus pulchellus var. weinbergii','Echinocereus weinbergii']::text[]),
  ('Echinocereus reichenbachii subsp. fitchii','A',3954980,ARRAY['Echinocereus reichenbachii subsp. fitchii','Echinocereus fitchii','Echinocereus fitchii subsp. bergmannii','Echinocereus melanocentrus','Echinocereus reichenbachii var. albertii','Echinocereus reichenbachii var. fitchii']::text[]),
  ('Echinocereus schmollii','P',3954480,ARRAY['Echinocereus schmollii','Cereus schmollii','Wilcoxia schmollii']::text[]),
  ('Echinocereus sciurus','Pr',7283147,ARRAY['Echinocereus sciurus']::text[]),
  ('Echinocereus stoloniferus','Pr',7283069,ARRAY['Echinocereus stoloniferus']::text[]),
  ('Echinocereus subinermis','Pr',7283021,ARRAY['Echinocereus subinermis']::text[]),
  ('Echinomastus erectocentrus subsp. acunensis','P',NULL,ARRAY['Echinomastus erectocentrus subsp. acunensis','Echinomastus acunensis','Echinomastus erectocentrus var. acunensis','Neolloydia erectocentra var. acunensis']::text[]),
  ('Echinomastus intertextus','A',3084591,ARRAY['Echinomastus intertextus','Sclerocactus intertextus']::text[]),
  ('Echinomastus mariposensis','A',3084538,ARRAY['Echinomastus mariposensis','Echinocactus mariposensis','Echinomastus hispidus','Echinomastus mariposensis subsp. fischeri','Neolloydia mariposensis','Pediocactus mariposensis','Sclerocactus mariposensis']::text[]),
  ('Echinomastus unguispinus subsp. durangensis','A',NULL,ARRAY['Echinomastus unguispinus subsp. durangensis','Echinocactus durangensis','Echinomastus durangensis','Echinomastus unguispinus var. durangensis','Neolloydia durangensis','Pediocactus unguispinus var. durangensis','Sclerocactus unguispinus var. durangensis','Thelocactus durangensis']::text[]),
  ('Echinomastus unguispinus subsp. laui','A',NULL,ARRAY['Echinomastus unguispinus subsp. laui','Echinomastus laui','Echinomastus unguispinus var. laui']::text[]),
  ('Echinomastus unguispinus subsp. unguispinus','Pr',NULL,ARRAY['Echinomastus unguispinus subsp. unguispinus','Echinocactus unguispinus','Echinomastus mapimiensis','Neolloydia unguispina','Pediocactus unguispinus','Sclerocactus unguispinus','Thelocactus unguispinus']::text[]),
  ('Echinomastus warnockii','Pr',3084551,ARRAY['Echinomastus warnockii','Echinomastus gautii','Neolloydia gautii','Neolloydia warnockii','Pediocactus gautii','Pediocactus warnockii','Sclerocactus warnockii','Turbinicarpus gautii']::text[]),
  ('Epithelantha bokei','A',3944922,ARRAY['Epithelantha bokei','Epithelantha ilariae','Epithelantha micromeris subsp. bokei','Epithelantha micromeris var. bokei']::text[]),
  ('Epithelantha micromeris','Pr',8013485,ARRAY['Epithelantha micromeris','Epithelantha cryptica','Epithelantha petri','Epithelantha spinosior','Mammillaria micromeris']::text[]),
  ('Escobaria dasyacantha subsp. chaffeyi','Pr',11820776,ARRAY['Escobaria dasyacantha subsp. chaffeyi','Escobaria chaffeyi','Escobaria chaffeyi f. viridiflora','Escobaria dasyacantha var. chaffeyi','Fobea viridiflora','Pelecyphora dasyacantha chaffeyi']::text[]),
  ('Escobaria laredoi','Pr',11457498,ARRAY['Escobaria laredoi','Coryphantha laredoi','Escobaria rigida','Pelecyphora laredoi']::text[]),
  ('Escobaria missouriensis subsp. asperispina','A',11596127,ARRAY['Escobaria missouriensis subsp. asperispina','Coryphantha asperispina','Escobaria asperispina','Escobaria missouriensis var. asperispina','Neobesseya asperispina','Pelecyphora missouriensis asperispina']::text[]),
  ('Ferocactus chrysacanthus','A',7284587,ARRAY['Ferocactus chrysacanthus']::text[]),
  ('Ferocactus cylindraceus','Pr',3084150,ARRAY['Ferocactus cylindraceus']::text[]),
  ('Ferocactus emoryi subsp. rectispinus','A',6383454,ARRAY['Ferocactus emoryi subsp. rectispinus','Echinocactus emoryi var. rectispinus','Ferocactus emoryi var. rectispinus','Ferocactus rectispinus']::text[]),
  ('Ferocactus haematacanthus','P',7889313,ARRAY['Ferocactus haematacanthus','Bisnaga haematacantha','Bisnaga pueblensis','Echinocactus electracanthus var. haematacanthus','Echinocactus haematacanthus','Ferocactus stainesii var. haematacanthus']::text[]),
  ('Ferocactus histrix','Pr',3949565,ARRAY['Ferocactus histrix','Bisnaga electracantha','Bisnaga histrix','Echinocactus electracanthus','Echinocactus histrix','Echinocactus melocactiformis','Ferocactus melocactiformis']::text[]),
  ('Ferocactus johnstonianus','Pr',3959510,ARRAY['Ferocactus johnstonianus','Ferocactus acanthodes var. johnstonianus']::text[]),
  ('Ferocactus pilosus','Pr',3959149,ARRAY['Ferocactus pilosus','Echinocactus piliferus','Echinocactus pilosus','Echinocactus pilosus f. flavispinus','Echinocactus pilosus var. pringlei','Echinocactus pilosus var. stainesii','Echinocactus pringlei','Echinocactus stainesii','Ferocactus piliferus','Ferocactus piliferus f. flavispinus','Ferocactus piliferus var. stainesii','Ferocactus pringlei','Ferocactus stainesii','Ferocactus stainesii var. pilosus','Ferocactus stainesii var. pringlei']::text[]),
  ('Ferocactus reppenhagenii','Pr',3946664,ARRAY['Ferocactus reppenhagenii','Ferocactus alamosanus subsp. reppenhagenii','Parrycactus alamosanus subsp. reppenhagenii','Parrycactus reppenhagenii']::text[]),
  ('Ferocactus townsendianus var. townsendianus','A',NULL,ARRAY['Ferocactus townsendianus var. townsendianus']::text[]),
  ('Ferocactus viridescens','A',3084151,ARRAY['Ferocactus viridescens','Echinocactus orcuttii','Echinocactus viridescens','Ferocactus orcuttii','Ferocactus viridescens var. littoralis','Ferocactus viridescens var. orcuttii']::text[]),
  ('Geohintonia mexicana','Pr',3956935,ARRAY['Geohintonia mexicana','Echinocactus mexicanus']::text[]),
  ('Glandulicactus crassihamathus','A',NULL,ARRAY['Glandulicactus crassihamathus','Ancistrocactus crassihamathus','Ancistrocactus mathssonii','Echinocactus crassihamathus','Echinocactus mathssonii','Ferocactus crassihamatus','Ferocactus mathssonii','Glandulicactus mathssonii','Hamatocactus crassihamatus','Hamatocactus uncinatus subsp. crassihamathus','Pediocactus uncinatus var. crassihamathus','Sclerocactus uncinatus subsp. crassihamathus','Sclerocactus uncinatus var. crassihamathus','Thelocactus crassihamathus']::text[]),
  ('Glandulicactus uncinatus subsp. uncinatus','A',NULL,ARRAY['Glandulicactus uncinatus subsp. uncinatus','Ancistrocactus uncinatus','Echinocactus uncinatus','Echinomastus uncinatus','Ferocactus uncinatus','Hamatocactus uncinatus','Pediocactus uncinatus','Sclerocactus uncinatus','Sclerocactus uncinatus subsp. uncinatus','Thelocactus uncinatus']::text[]),
  ('Leuchtenbergia principis','A',8383830,ARRAY['Leuchtenbergia principis']::text[]),
  ('Lophocereus schottii','Pr',3084408,ARRAY['Lophocereus schottii','Cereus mieckleyanus','Cereus palmeri','Cereus sargentianus','Cereus schottii','Cereus schottii var. australis','Lophocereus australis','Lophocereus mieckleyanus','Lophocereus sargentianus','Lophocereus schottii f. mieckleyanus','Lophocereus schottii f. monstruosus','Lophocereus schottii f. spiralis','Lophocereus schottii var. sargentianus','Lophocereus schottii var. tenuis','Pachycereus schottii','Pachycereus schottii f. mieckleyanus','Pachycereus schottii f. monstruosus','Pachycereus schottii f. sargentianus','Pachycereus schottii f. spiralis','Pachycereus schottii var. australis','Pachycereus schottii var. tenuis','Pilocereus sargentianus','Pilocereus schottii','Pilocereus schottii var. sargentianus']::text[]),
  ('Lophophora diffusa','P',7282936,ARRAY['Lophophora diffusa','Lophophora diffusa subsp. kubesae','Lophophora diffusa subsp. swobodaiana','Lophophora diffusa var. koehresii','Lophophora echinata var. diffusa','Lophophora koehresii','Lophophora williamsii subsp. diffusa','Lophophora williamsii var. diffusa','Lophophora williamsii var. koehresii','Peyotl diffusus','Peyotl koehresii']::text[]),
  ('Lophophora williamsii','Pr',5384220,ARRAY['Lophophora williamsii','Anhalonium lewinii','Anhalonium williamsii','Echinocactus lewinii','Echinocactus williamsii','Echinocactus williamsii var. lutea','Lophophora alberto- vojtechii','Lophophora echinata','Lophophora echinata var. lutea','Lophophora jourdaniana','Lophophora lewinii','Lophophora lutea','Lophophora lutea var. texana','Lophophora pentagona','Lophophora pluricostata','Lophophora williamsii f. jourdaniana','Lophophora williamsii subsp. grymii','Lophophora williamsii var. decipiens','Lophophora williamsii var. echinata','Lophophora williamsii var. lewinii','Lophophora williamsii var. lutea','Lophophora williamsii var. pentagona','Lophophora williamsii var. pluricostata','Peyotl zacatensis']::text[]),
  ('Mammillaria albicans','Pr',11351243,ARRAY['Mammillaria albicans','Cochemiea albicans']::text[]),
  ('Mammillaria albicoma','Pr',5623051,ARRAY['Mammillaria albicoma','Escobariopsis albicoma']::text[]),
  ('Mammillaria albilanata subsp. reppenhagenii','Pr',5623016,ARRAY['Mammillaria albilanata subsp. reppenhagenii','Mammillaria reppenhagenii']::text[]),
  ('Mammillaria anniana','Pr',5622882,ARRAY['Mammillaria anniana']::text[]),
  ('Mammillaria aureilanata','Pr',7281706,ARRAY['Mammillaria aureilanata','Escobariopsis aureilanata','Mammillaria aureilanata f. alba','Mammillaria aureilanata var. alba','Mammillaria cephalophora']::text[]),
  ('Mammillaria aurihamata','Pr',NULL,ARRAY['Mammillaria aurihamata','Mammillaria aureoviridis','Mammillaria schelhasii var. aurihamata']::text[]),
  ('Mammillaria backebergiana','Pr',7281635,ARRAY['Mammillaria backebergiana']::text[]),
  ('Mammillaria baumii','Pr',7281553,ARRAY['Mammillaria baumii','Dolichothele baumii','Mammillaria radiaissima']::text[]),
  ('Mammillaria bertholdii','P',10742402,ARRAY['Mammillaria bertholdii']::text[]),
  ('Mammillaria blossfeldiana','Pr',NULL,ARRAY['Mammillaria blossfeldiana','Mammillaria blossfeldiana var. shurliana','Mammillaria goodridgii f. shurliana','Mammillaria goodridgii var. blossfeldiana','Mammillaria shurliana','Neomammillaria blossfeldiana']::text[]),
  ('Mammillaria bocasana','Pr',7281463,ARRAY['Mammillaria bocasana','Cactus bocasanus','Cactus eschauzieri','Chilita bocasana','Chilita eschauzieri','Chilita kunzeana','Krainzia bocasana','Krainzia bocasana subsp. eschauzieri','Mammillaria bocasana subsp. eschauzieri','Mammillaria erectohamata','Mammillaria eschauzieri','Mammillaria haehneliana','Mammillaria hirsuta','Mammillaria hirsuta var. grandis','Mammillaria knebeliana','Mammillaria kunzeana','Mammillaria longicoma','Neomammillaria bocasana','Neomammillaria eschauzieri','Neomammillaria hirsuta','Neomammillaria kunzeana','Neomammillaria longicoma']::text[]),
  ('Mammillaria bombycina','Pr',7281441,ARRAY['Mammillaria bombycina','Chilita bombycina','Escobariopsis bombycina','Neomammillaria bombycina']::text[]),
  ('Mammillaria boolii','Pr',11322901,ARRAY['Mammillaria boolii','Bartschella boolii','Cochemiea boolii']::text[]),
  ('Mammillaria brandegeei subsp. glareosa','Pr',NULL,ARRAY['Mammillaria brandegeei subsp. glareosa','Mammillaria dawsonii','Mammillaria glareosa','Neomammillaria dawsonii']::text[]),
  ('Mammillaria candida','A',7281290,ARRAY['Mammillaria candida']::text[]),
  ('Mammillaria capensis','Pr',3945179,ARRAY['Mammillaria capensis','Cochemiea capensis','Mammillaria dioica var. capensis','Neomammillaria capensis']::text[]),
  ('Mammillaria carmenae','P',5622186,ARRAY['Mammillaria carmenae','Escobariopsis carmenae']::text[]),
  ('Mammillaria carretii','Pr',5622161,ARRAY['Mammillaria carretii','Chilita carretii','Dolichothele carretii','Mammillaria saffordii','Neomammillaria carretii','Neomammillaria saffordii']::text[]),
  ('Mammillaria cerralboa','Pr',11250524,ARRAY['Mammillaria cerralboa','Bartschella cerralboa','Mammillaria armillata subsp. cerralboa','Mammillaria dioica var. cerralboa','Neomammillaria cerralboa','Cochemiea cerralboa']::text[]),
  ('Mammillaria coahuilensis','A',7281040,ARRAY['Mammillaria coahuilensis']::text[]),
  ('Mammillaria columbiana subsp. yucatanensis','Pr',5621813,ARRAY['Mammillaria columbiana subsp. yucatanensis','Mammillaria fobeana','Mammillaria ruestii','Mammillaria yucatanensis','Neomammillaria ruestii','Neomammillaria yucatanensis']::text[]),
  ('Mammillaria crinita subsp. crinita','Pr',7280858,ARRAY['Mammillaria crinita subsp. crinita','Cactus crinitus','Krainzia crinita','Mammillaria ancistroides','Mammillaria criniformis','Mammillaria crinita var. pauciseta','Mammillaria glochidiata var. crinita','Mammillaria mollihamata','Mammillaria pubispina','Mammillaria schelhasii']::text[]),
  ('Mammillaria crinita subsp. leucantha','P',5621548,ARRAY['Mammillaria crinita subsp. leucantha','Krainzia crinita subsp. leucantha','Mammillaria brevicrinita','Mammillaria leucantha','Mammillaria moeller- valdeziana','Mammillaria puberula','Mammillaria tezontle']::text[]),
  ('Mammillaria crinita subsp. painteri','Pr',NULL,ARRAY['Mammillaria crinita subsp. painteri','Mammillaria painteri','Mammillaria pygmaea','Neomammillaria painteri','Neomammillaria pygmaea']::text[]),
  ('Mammillaria crucigera','Pr',7280835,ARRAY['Mammillaria crucigera']::text[]),
  ('Mammillaria decipiens subsp. decipiens','Pr',7280794,ARRAY['Mammillaria decipiens subsp. decipiens','Cactus decipiens','Chilita decipiens','Dolichothele decipiens','Krainzia decipiens','Neomammillaria decipiens','Pseudomammillaria decipiens']::text[]),
  ('Mammillaria deherdtiana subsp. deherdtiana','Pr',7280781,ARRAY['Mammillaria deherdtiana subsp. deherdtiana','Bartschella deherdtiana']::text[]),
  ('Mammillaria deherdtiana subsp. dodsonii','A',5621380,ARRAY['Mammillaria deherdtiana subsp. dodsonii','Bartschella deherdtiana subsp. dodsonii','Mammillaria deherdtiana var. dodsonii','Mammillaria dodsonii']::text[]),
  ('Mammillaria dioica subsp. angelensis','Pr',NULL,ARRAY['Mammillaria dioica subsp. angelensis','Cochemiea dioica subsp. angelensis','Mammillaria angelensis','Mammillaria dioica f. angelensis']::text[]),
  ('Mammillaria dixanthocentron','Pr',7465040,ARRAY['Mammillaria dixanthocentron','Mammillaria dixanthocentron var. rubrispina']::text[]),
  ('Mammillaria duoformis','Pr',7280623,ARRAY['Mammillaria duoformis','Mammillaria claviformis','Mammillaria duoformis var. rectiformis','Mammillaria duoformis var. xuchiapensis','Mammillaria erythrocalix','Mammillaria rossiana']::text[]),
  ('Mammillaria duwei','Pr',5620961,ARRAY['Mammillaria duwei','Mammillaria nana subsp. duwei','Mammillaria trichacantha subsp. duwei']::text[]),
  ('Mammillaria erythrosperma','A',7280465,ARRAY['Mammillaria erythrosperma','Chilita erythrosperma','Chilita multiformis','Krainzia erysthrosperma','Mammillaria multiformis','Neomammillaria multiformis']::text[]),
  ('Mammillaria evermanniana','Pr',5620518,ARRAY['Mammillaria evermanniana','Neomammillaria evermanniana']::text[]),
  ('Mammillaria fittkaui','Pr',7280408,ARRAY['Mammillaria fittkaui']::text[]),
  ('Mammillaria gaumeri','P',NULL,ARRAY['Mammillaria gaumeri','Mammillaria heyderi subsp. gaumeri','Neomammillaria gaumeri']::text[]),
  ('Mammillaria goodridgii','Pr',7280106,ARRAY['Mammillaria goodridgii','Cactus goodridgii','Chilita goodridgii','Mammillaria goodridgii var. rectispina','Mammillaria rectispina','Neomammillaria goodridgii']::text[]),
  ('Mammillaria grusonii','Pr',8429321,ARRAY['Mammillaria grusonii','Mammillaria durangicola','Mammillaria papasquiarensis','Mammillaria tesopacensis var. papasquiarensis','Mammillaria zeyeriana','Neomammillaria zeyeriana']::text[]),
  ('Mammillaria guelzowiana','A',11261862,ARRAY['Mammillaria guelzowiana','Bartschella guelzowiana','Krainzia guelzowiana','Mammillaria guelzowiana var. robustior','Mammillaria guelzowiana var. splendens','Phellosperma guelzowiana','Cochemiea guelzowiana']::text[]),
  ('Mammillaria guerreronis','Pr',7280058,ARRAY['Mammillaria guerreronis','Mammillaria guerreronis var. recta','Mammillaria guerreronis var. subhamata','Mammillaria guerreronis var. zopilotensis','Mammillaria zopilotensis','Neomammillaria guerreronis']::text[]),
  ('Mammillaria haageana subsp. haageana','P',7280036,ARRAY['Mammillaria haageana subsp. haageana','Cactus haageanus','Mammillaria acanthophlegma','Mammillaria collina','Mammillaria dealbata','Mammillaria donatii','Mammillaria dyckiana','Mammillaria elegans','Mammillaria elegans var. dealbata','Mammillaria elegans var. haageana','Mammillaria elegans var. longicaudata','Mammillaria elegans var. lupina','Mammillaria elegans var. teyuca','Mammillaria haageana subsp. elegans','Mammillaria haageana subsp. san- angelensis','Mammillaria haageana var. collina','Mammillaria kunthii','Mammillaria san- angelensis','Neomammillaria collina','Neomammillaria dealbata','Neomammillaria donatii','Neomammillaria haageana']::text[]),
  ('Mammillaria hahniana','A',7280027,ARRAY['Mammillaria hahniana']::text[]),
  ('Mammillaria heidiae','Pr',NULL,ARRAY['Mammillaria heidiae','Bartschella heidiae','Mammillaria zephyranthoides subsp. heidiae','Mammillaria zephyranthoides var. heidiae']::text[]),
  ('Mammillaria hernandezii','Pr',5619743,ARRAY['Mammillaria hernandezii','Bartschella hernandezii']::text[]),
  ('Mammillaria herrerae','P',7279962,ARRAY['Mammillaria herrerae','Escobariopsis herrerae']::text[]),
  ('Mammillaria huitzilopochtli','P',7279865,ARRAY['Mammillaria huitzilopochtli']::text[]),
  ('Mammillaria humboldtii','A',5619617,ARRAY['Mammillaria humboldtii','Cactus humboldtii','Escobariopsis humboldtii']::text[]),
  ('Mammillaria insularis','Pr',7825597,ARRAY['Mammillaria insularis','Bartschella insularis']::text[]),
  ('Mammillaria johnstonii','Pr',7279770,ARRAY['Mammillaria johnstonii','Mammillaria johnstonii var. guaymensis','Mammillaria johnstonii var. sancarlensis','Neomammillaria johnstonii']::text[]),
  ('Mammillaria karwinskiana subsp. beiselii','Pr',5619468,ARRAY['Mammillaria karwinskiana subsp. beiselii','Mammillaria beiselii','Mammillaria nagliana','Mammillaria tropica']::text[]),
  ('Mammillaria klissingiana','A',5619433,ARRAY['Mammillaria klissingiana','Mammillaria brauneana']::text[]),
  ('Mammillaria knippeliana','Pr',5619424,ARRAY['Mammillaria knippeliana']::text[]),
  ('Mammillaria kraehenbuehlii','Pr',5619419,ARRAY['Mammillaria kraehenbuehlii','Escobariopsis kraehenbuehlii','Pseudomammillaria kraehenbuehlii']::text[]),
  ('Mammillaria laui subsp. dasyacantha','P',5626374,ARRAY['Mammillaria laui subsp. dasyacantha','Escobariopsis laui subsp. dasyacantha','Mammillaria laui f. dasyacantha','Mammillaria subducta var. dasyacantha']::text[]),
  ('Mammillaria laui subsp. laui','P',7284739,ARRAY['Mammillaria laui subsp. laui','Escobariopsis laui']::text[]),
  ('Mammillaria lenta','A',5626353,ARRAY['Mammillaria lenta','Chilita lenta','Escobariopsis lenta','Mammillaria roseocentra','Neomammillaria lenta']::text[]),
  ('Mammillaria lindsayi','Pr',NULL,ARRAY['Mammillaria lindsayi','Mammillaria cobrensis','Mammillaria lindsayi f. narlinii','Mammillaria lindsayi var. cobrensis','Mammillaria lindsayi var. robustior','Mammillaria lindsayi var. rubriflora','Mammillaria sinforosensis','Mammillaria sinforosensis f. rubriflora','Mammillaria sinforosensis subsp. cobrensis','Mammillaria sinforosensis subsp. marionae']::text[]),
  ('Mammillaria longiflora','A',7284634,ARRAY['Mammillaria longiflora']::text[]),
  ('Mammillaria longimamma','A',7284614,ARRAY['Mammillaria longimamma','Cactus longimammus','Cactus uberiformis','Dolichothele longimamma','Dolichothele longimamma subsp. uberiformis','Dolichothele uberiformis','Mammillaria longimamma var. uberiformis','Mammillaria uberiformis','Neomammillaria longimamma','Neomammillaria uberiformis']::text[]),
  ('Mammillaria magnifica','Pr',7284553,ARRAY['Mammillaria magnifica','Mammillaria magnifica var. minor']::text[]),
  ('Mammillaria marksiana','Pr',5626094,ARRAY['Mammillaria marksiana']::text[]),
  ('Mammillaria mathildae','P',5626076,ARRAY['Mammillaria mathildae','Escobariopsis fittkaui subsp. mathildae','Mammillaria fittkaui subsp. mathildae']::text[]),
  ('Mammillaria matudae','Pr',7284127,ARRAY['Mammillaria matudae','Mammillaria matudae var. serpentiformis']::text[]),
  ('Mammillaria melaleuca','A',5626027,ARRAY['Mammillaria melaleuca','Cactus melaleucus','Dolichothele melaleuca','Mammillaria paulii']::text[]),
  ('Mammillaria melanocentra subsp. rubrograndis','Pr',5626016,ARRAY['Mammillaria melanocentra subsp. rubrograndis','Mammillaria rubrograndis']::text[]),
  ('Mammillaria mercadensis','Pr',7284424,ARRAY['Mammillaria mercadensis','Chilita mercadensis','Escobariopsis mercadensis','Mammillaria ocamponis','Neomammillaria mercadensis']::text[]),
  ('Mammillaria meyranii','Pr',7284411,ARRAY['Mammillaria meyranii','Mammillaria meyranii var. michoacana']::text[]),
  ('Mammillaria microhelia','Pr',7284376,ARRAY['Mammillaria microhelia','Krainzia microhelia','Leptocladodia microhelia','Leptocladodia microhelia f. microheliopsis','Leptocladodia microheliopsis','Mammillaria droegeana','Mammillaria microhelia var. microheliopsis','Mammillaria microheliopsis']::text[]),
  ('Mammillaria miegiana','Pr',NULL,ARRAY['Mammillaria miegiana']::text[]),
  ('Mammillaria moelleriana','Pr',5625840,ARRAY['Mammillaria moelleriana','Escobariopsis moelleriana','Mammillaria cowperae','Neomammillaria moelleriana']::text[]),
  ('Mammillaria multidigitata','Pr',11337133,ARRAY['Mammillaria multidigitata','Bartschella multidigitata','Mammillaria dioica var. multidigitata','Cochemiea multidigitata']::text[]),
  ('Mammillaria nana','Pr',7284212,ARRAY['Mammillaria nana','Mammillaria felipensis','Mammillaria monancistracantha','Mammillaria trichacantha']::text[]),
  ('Mammillaria napina','P',7284206,ARRAY['Mammillaria napina','Bartschella napina','Mammillaria napina var. centrispina','Neomammillaria napina']::text[]),
  ('Mammillaria neopalmeri','Pr',NULL,ARRAY['Mammillaria neopalmeri','Bartschella palmeri','Cactus palmeri','Chilita palmeri','Mammillaria dioica var. insularis','Mammillaria dioica var. neopalmeri','Mammillaria palmeri','Neomammillaria palmeri']::text[]),
  ('Mammillaria orcuttii','Pr',5625539,ARRAY['Mammillaria orcuttii','Mammillaria phantasma']::text[]),
  ('Mammillaria oteroi','A',5625526,ARRAY['Mammillaria oteroi','Escobariopsis oteroi']::text[]),
  ('Mammillaria parkinsonii','Pr',7283943,ARRAY['Mammillaria parkinsonii','Cactus parkinsonii','Mammillaria auriareolis','Mammillaria avila- camachoi','Mammillaria dietrichiae','Mammillaria morganiana','Mammillaria parkinsonii var. dietrichae','Mammillaria rosensis','Mammillaria tiegeliana','Neomammillaria parkinsonii']::text[]),
  ('Mammillaria pectinifera','A',7283917,ARRAY['Mammillaria pectinifera','Neomammillaria pectinata','Pelecyphora aselliformis var. pectinifera','Pelecyphora pectinata','Solisia pectinata']::text[]),
  ('Mammillaria peninsularis','Pr',5625427,ARRAY['Mammillaria peninsularis','Neomammillaria peninsularis']::text[]),
  ('Mammillaria pennispinosa','Pr',10852101,ARRAY['Mammillaria pennispinosa']::text[]),
  ('Mammillaria perezdelarosae','Pr',7283901,ARRAY['Mammillaria perezdelarosae']::text[]),
  ('Mammillaria pilispina','Pr',5625336,ARRAY['Mammillaria pilispina','Escobariopsis pilispina','Escobariopsis rayonensis','Mammillaria odehnalii','Mammillaria rayonensis','Mammillaria sanluisensis','Mammillaria subtilis','Neolloydia pilispina']::text[]),
  ('Mammillaria plumosa','A',5625311,ARRAY['Mammillaria plumosa','Chilita plumosa','Escobariopsis plumosa','Neomammillaria plumosa']::text[]),
  ('Mammillaria rettigiana','Pr',NULL,ARRAY['Mammillaria rettigiana','Escobariopsis rettigiana','Mammillaria flavihamata','Mammillaria gilensis','Mammillaria posseltiana']::text[]),
  ('Mammillaria rhodantha subsp. aureiceps','A',NULL,ARRAY['Mammillaria rhodantha subsp. aureiceps','Cactus aureiceps','Mammillaria aureiceps','Mammillaria rhodantha subsp. odieriana','Mammillaria rhodantha subsp. santarosensis','Mammillaria rhodantha var. aureiceps','Neomammillaria aureiceps']::text[]),
  ('Mammillaria rhodantha subsp. pringlei','Pr',NULL,ARRAY['Mammillaria rhodantha subsp. pringlei','Cactus pringlei','Mammillaria parensis','Mammillaria pringlei','Neomammillaria pringlei']::text[]),
  ('Mammillaria roseoalba','Pr',5624902,ARRAY['Mammillaria roseoalba']::text[]),
  ('Mammillaria saboae','A',NULL,ARRAY['Mammillaria saboae']::text[]),
  ('Mammillaria sanchez- mejoradae','P',5624312,ARRAY['Mammillaria sanchez-mejoradae','Escobariopsis sanchez-mejoradae']::text[]),
  ('Mammillaria schiedeana subsp. schiedeana','A',7282977,ARRAY['Mammillaria schiedeana subsp. schiedeana','Cactus schiedeanus','Chilita schiedeana','Escobariopsis schiedeana','Neomammillaria schiedeana']::text[]),
  ('Mammillaria schiedeana subsp. dumetorum','Pr',5624198,ARRAY['Mammillaria schiedeana subsp. dumetorum','Mammillaria dumetorum','Mammillaria schiedeana var. dumetorum']::text[]),
  ('Mammillaria schwarzii','Pr',5624145,ARRAY['Mammillaria schwarzii','Krainzia schwarzii','Mammillaria shurlyi']::text[]),
  ('Mammillaria senilis','A',7282828,ARRAY['Mammillaria senilis','Cochemiea senilis','Mamillopsis diguetii','Mamillopsis senilis','Mammillaria diguetii','Mammillaria senilis var. diguetii']::text[]),
  ('Mammillaria solisioides','A',5623849,ARRAY['Mammillaria solisioides','Mammillaria pectinifera f. solisioides','Mammillaria pectinifera subsp. solisioides','Solisia solisioides']::text[]),
  ('Mammillaria spinosissima subsp. pilcayensis','Pr',5623693,ARRAY['Mammillaria spinosissima subsp. pilcayensis','Mammillaria pilcayensis']::text[]),
  ('Mammillaria standleyi','Pr',8019154,ARRAY['Mammillaria standleyi','Mammillaria auricantha','Mammillaria auritricha','Mammillaria bellacantha','Mammillaria canelensis','Mammillaria floresii','Mammillaria hertrichiana','Mammillaria hertrichiana var. robustior','Mammillaria laneusumma','Mammillaria maycobensis','Mammillaria mayensis','Mammillaria montensis','Mammillaria montensis var. monocentra','Mammillaria montensis var. quadricentra','Mammillaria standleyi var. robustispina','Mammillaria temorisensis','Mammillaria tinuvieliae','Mammillaria xanthina','Neomammillaria standleyi','Neomammillaria xanthina']::text[]),
  ('Mammillaria stella-de-tacubaya','Pr',NULL,ARRAY['Mammillaria stella-de-tacubaya','Escobariopsis lasiacantha subsp. magallanii','Mammillaria lasiacantha f. magallanii','Mammillaria lasiacantha f. stella- de-tacubaya','Mammillaria lasiacantha subsp. magallanii','Mammillaria lasiacantha var. hamatispina','Mammillaria magallanii','Mammillaria magallanii var. hamatispina','Mammillaria neobertrandiana','Mammillaria tacubayensis','Neomammillaria tacubayensis']::text[]),
  ('Mammillaria surculosa','Pr',5623491,ARRAY['Mammillaria surculosa','Dolichothele surculosa']::text[]),
  ('Mammillaria tayloriorum','Pr',5623469,ARRAY['Mammillaria tayloriorum']::text[]),
  ('Mammillaria tepexicensis','Pr',5623435,ARRAY['Mammillaria tepexicensis','Krainzia tepexicensis','Mammillaria longiflora subsp. tepexicensis']::text[]),
  ('Mammillaria theresae','P',3959877,ARRAY['Mammillaria theresae','Cochemiea theresae','Mammillaria saboae var. theresae']::text[]),
  ('Mammillaria thornberi subsp. yaquensis','Pr',11304991,ARRAY['Mammillaria thornberi subsp. yaquensis','Bartschella aquensis','Mammillaria thornberi var. aquensis','Mammillaria aquensis','Cochemiea thornberi yaquensis']::text[]),
  ('Mammillaria tonalensis','A',5623343,ARRAY['Mammillaria tonalensis','Escobariopsis tonalensis']::text[]),
  ('Mammillaria varieaculeata','Pr',5623218,ARRAY['Mammillaria varieaculeata']::text[]),
  ('Mammillaria weingartiana','A',5623024,ARRAY['Mammillaria weingartiana','Escobariopsis weingartiana','Mammillaria unihamata']::text[]),
  ('Mammillaria wiesingeri','A',7281946,ARRAY['Mammillaria wiesingeri','Cactus erectacanthus','Mammillaria erectacantha','Mammillaria mundtii']::text[]),
  ('Mammillaria xaltianguensis','Pr',7281865,ARRAY['Mammillaria xaltianguensis']::text[]),
  ('Mammillaria zeilmanniana','Pr',5622833,ARRAY['Mammillaria zeilmanniana','Mammillaria crinita f. zeilmanniana']::text[]),
  ('Mammillaria zephyranthoides','A',7281807,ARRAY['Mammillaria zephyranthoides','Bartschella zephyranthoides','Cactus zephyranthoides','Chilita zephyranthoides','Dolichothele zephyranthoides','Neomammillaria zephyranthoides']::text[]),
  ('Melocactus curvispinus subsp. curvispinus','P',7280902,ARRAY['Melocactus curvispinus subsp. curvispinus','Cactus maxonii','Cactus oaxacensis','Cactus ruestii','Cactus salvador','Melocactus delessertianus','Melocactus guatemalensis','Melocactus maxonii','Melocactus oaxacensis','Melocactus ruestii','Melocactus ruestii subsp. cintalapensis']::text[]),
  ('Melocactus curvispinus subsp. dawsonii','A',5621650,ARRAY['Melocactus curvispinus subsp. dawsonii','Melocactus dawsonii']::text[]),
  ('Morangaya pensilis','Pr',3955605,ARRAY['Morangaya pensilis','Cereus pensilis','Echinocereus pensilis']::text[]),
  ('Obregonia denegrii','A',3947317,ARRAY['Obregonia denegrii','Ariocarpus denegrii','Strombocactus denegrii']::text[]),
  ('Opuntia arenaria','Pr',NULL,ARRAY['Opuntia arenaria','Opuntia polyacantha var. arenaria']::text[]),
  ('Opuntia bravoana','Pr',5621103,ARRAY['Opuntia bravoana']::text[]),
  ('Opuntia excelsa','Pr',5619897,ARRAY['Opuntia excelsa']::text[]),
  ('Ortegocactus macdougallii','A',11240919,ARRAY['Ortegocactus macdougallii','Neobesseya macdougallii','Cochemiea macdougallii']::text[]),
  ('Pelecyphora aselliformis','Pr',7280604,ARRAY['Pelecyphora aselliformis','Ariocarpus aselliformis']::text[]),
  ('Pelecyphora strobiliformis','A',7628043,ARRAY['Pelecyphora strobiliformis','Ariocarpus strobiliformis','Encephalocarpus strobiliformis']::text[]),
  ('Peniocereus greggii','Pr',3084050,ARRAY['Peniocereus greggii']::text[]),
  ('Peniocereus lazaro-cardenasii','Pr',3945154,ARRAY['Peniocereus lazaro-cardenasii','Neoevansia lazaro- cardenasii','Wilcoxia lazaro-cardenasii']::text[]),
  ('Peniocereus marianus','Pr',3945109,ARRAY['Peniocereus marianus','Wilcoxia mariana']::text[]),
  ('Peniocereus zopilotensis','Pr',3945009,ARRAY['Peniocereus zopilotensis','Neoevansia zopilotensis','Wilcoxia zopilotensis']::text[]),
  ('Pilosocereus cometes','Pr',NULL,ARRAY['Pilosocereus cometes','Cephalocereus cometes','Cereus cometes','Pilocereus cometes','Pilocereus jubatus']::text[]),
  ('Pseudomitrocereu s fulviceps','Pr',3958145,ARRAY['Pseudomitrocereus fulviceps','Carnegiea fulviceps','Cephalocereus fulviceps','Cereus fulviceps','Mitrocereus chrysomallus','Mitrocereus fulviceps','Pachycereus columna-trajani','Pachycereus chrysomallus','Pachycereus fulviceps','Pilocereus fulviceps']::text[]),
  ('Pterocereus gaumeri subsp. gaumeri','P',NULL,ARRAY['Pterocereus gaumeri subsp. gaumeri','Pachycereus gaumeri','Anisocereus gaumeri','Cereus yucatanensis']::text[]),
  ('Rapicactus beguinii subsp. beguinii','Pr',NULL,ARRAY['Rapicactus beguinii subsp. beguinii','Echinocactus beguinii','Gymnocactus beguinii','Neolloydia beguinii','Neolloydia glassii','Neolloydia smithii var. beguinii','Thelocactus beguinii','Turbinicarpus beguinii','Turbinicarpus beguinii subsp. haenkeanus','Turbinicarpus beguinii subsp. senilis']::text[]),
  ('Rapicactus mandragora','A',3956350,ARRAY['Rapicactus mandragora','Echinocactus mandragora','Gymnocactus mandragora','Lodia mandragora','Neolloydia mandragora','Pediocactus mandragora','Thelocactus mandragora','Turbinicarpus mandragora']::text[]),
  ('Rapicactus subterraneus','A',7282807,ARRAY['Rapicactus subterraneus','Echinocactus subterraneus','Gymnocactus subterraneus','Neolloydia subterranea','Pediocactus subterraneus','Thelocactus subterraneus','Turbinicarpus mandragora subsp. subterraneus','Turbinicarpus subterraneus']::text[]),
  ('Selenicereus anthonyanus','A',3944930,ARRAY['Selenicereus anthonyanus','Cryptocereus anthonyanus']::text[]),
  ('Selenicereus atropilosus','Pr',3944946,ARRAY['Selenicereus atropilosus']::text[]),
  ('Selenicereus chrysocardium','A',NULL,ARRAY['Selenicereus chrysocardium','Epiphyllum chrysocardium']::text[]),
  ('Stenocactus coptonogonus','Pr',3941365,ARRAY['Stenocactus coptonogonus','Echinocactus coptonogonus','Echinofossulocactus coptonogonus','Ferocactus coptonogonus']::text[]),
  ('Stenocactus sulphureus','Pr',3960776,ARRAY['Stenocactus sulphureus','Echinocactus sulphureus','Echinofossulocactus caespitosus','Echinofossulocactus sulphureus']::text[]),
  ('Stenocereus chacalapensis','Pr',7480065,ARRAY['Stenocereus chacalapensis','Glandulicereus chacalapensis','Rathbunia chacalapensis','Ritterocereus chacalapensis']::text[]),
  ('Stenocereus eruca','A',3960636,ARRAY['Stenocereus eruca','Cereus eruca','Lemaireocereus eruca','Machaerocereus eruca','Rathbunia eruca']::text[]),
  ('Stenocereus martinezii','Pr',7519446,ARRAY['Stenocereus martinezii','Glandulicereus martinezii','Lemaireocereus martinezii','Rathbunia martinezii']::text[]),
  ('Strombocactus disciformis','A',7284632,ARRAY['Strombocactus disciformis']::text[]),
  ('Thelocactus bicolor subsp. bolaensis','A',3955763,ARRAY['Thelocactus bicolor subsp. bolaensis','Echinocactus bicolor var. bolaensis','Echinocactus bolaensis','Ferocactus bicolor var. bolaensis','Thelocactus bicolor var. bolaensis']::text[]),
  ('Thelocactus bicolor subsp. schwarzii','Pr',6382278,ARRAY['Thelocactus bicolor subsp. schwarzii','Ferocactus bicolor var. schwarzii','Thelocactus bicolor var. schwarzii','Thelocactus schwarzii']::text[]),
  ('Thelocactus conothelos subsp. aurantiacus','Pr',3955459,ARRAY['Thelocactus conothelos subsp. aurantiacus','Thelocactus conothelos subsp. flavus','Thelocactus conothelos var. aurantiacus','Thelocactus flavus','Thelocactus panarottoanus','Torreycactus conothelos subsp. aurantiacus','Torreycactus conothelos var. aurantiacus']::text[]),
  ('Thelocactus hastifer','A',3955225,ARRAY['Thelocactus hastifer','Echinocactus hastifer','Ferocactus hastifer']::text[]),
  ('Thelocactus heterochromus','A',NULL,ARRAY['Thelocactus heterochromus','Echinocactus heterochromus','Ferocactus heterochromus','Thelocactus bicolor subsp. heterochromus','Thelocactus pottsii']::text[]),
  ('Thelocactus leucacanthus subsp. leucacanthus','Pr',NULL,ARRAY['Thelocactus leucacanthus subsp. leucacanthus','Echinocactus ehrenbergii','Echinocactus leucacanthus','Echinocactus porrectus','Ferocactus leucacanthus','Thelocactus ehrenbergii','Thelocactus leucacanthus var. ehrenbergii','Thelocactus leucacanthus var. porrectus','Thelocactus porrectus']::text[]),
  ('Thelocactus macdowellii','A',8336336,ARRAY['Thelocactus macdowellii','Echinocactus macdowellii','Echinomastus macdowellii','Neolloydia macdowellii','Thelocactus conothelos var. macdowellii','Thelocactus conothelos var. sniceri']::text[]),
  ('Thelocactus rinconensis subsp. nidulans','A',NULL,ARRAY['Thelocactus rinconensis subsp. nidulans','Echinocactus nidulans','Thelocactus lophothele subsp. nidulans','Thelocactus lophothele subsp. palomaensis','Thelocactus lophothele var. nidulans','Thelocactus nidulans','Thelocactus rinconensis subsp. palomaensis','Thelocactus rinconensis var. nidulans']::text[]),
  ('Thelocactus tulensis','A',7283005,ARRAY['Thelocactus tulensis','Echinocactus tulensis','Thelocactus krainzianus','Thelocactus tulensis subsp. huizachensis','Thelocactus tulensis subsp. kupcakii','Thelocactus tulensis subsp. vaskoanus','Thelocactus vaskoanus']::text[]),
  ('Turbinicarpus gielsdorfianus','P',3950550,ARRAY['Turbinicarpus gielsdorfianus','Echinocactus gielsdorfianus','Gymnocactus gielsdorfianus','Neolloydia gielsdorfiana','Pediocactus gielsdorfianus','Thelocactus gielsdorfianus','Turbinicarpus viereckii subsp. gielsdorfianus']::text[]),
  ('Turbinicarpus hoferi','A',3950491,ARRAY['Turbinicarpus hoferi','Neolloydia hoferi','Pediocactus hoferi']::text[]),
  ('Turbinicarpus horripilus','P',10818231,ARRAY['Turbinicarpus horripilus','Brovocactus horripilus','Echinocactus horripilus','Gymnocactus goldii','Gymnocactus horripilus','Mammillaria horripila','Neolloydia horripila','Pediocactus horripilus','Thelocactus goldii','Thelocactus horripilus','Kadenicarpus horripilus']::text[]),
  ('Turbinicarpus jauernigii','P',NULL,ARRAY['Turbinicarpus jauernigii','Pediocactus lophophoroides var. jauernigii','Turbinicarpus lophophoroides subsp. jauernigii','Turbinicarpus schmiedickeanus subsp. jauernigii']::text[]),
  ('Turbinicarpus laui','Pr',3950300,ARRAY['Turbinicarpus laui','Neolloydia laui','Pediocactus laui','Strombocactus laui']::text[]),
  ('Turbinicarpus lophophoroides','Pr',7281951,ARRAY['Turbinicarpus lophophoroides','Neolloydia lophophoroides','Pediocactus lophophoroides','Strombocactus lophophoroides','Thelocactus lophophoroides','Toumeya lophophoroides']::text[]),
  ('Turbinicarpus pseudomacrochel e','P',NULL,ARRAY['Turbinicarpus pseudomacrochele']::text[]),
  ('Turbinicarpus pseudopectinatus','Pr',7281845,ARRAY['Turbinicarpus pseudopectinatus','Neolloydia pseudopectinata','Neolloydia pseudopectinata var. rubriflora','Normanbokea pseudopectinata','Pediocactus pseudopectinatus','Pelecyphora pseudopectinata','Pelecyphora pulcherrima','Thelocactus pseudopectinatus','Turbinicarpus pseudopectinatus subsp. jarmilae','Turbinicarpus pseudopectinatus var. jarmilae']::text[]),
  ('Turbinicarpus saueri subsp. knuthianus','Pr',3949867,ARRAY['Turbinicarpus saueri subsp. knuthianus','Echinocactus knuthianus','Gymnocactus knuthianus','Neolloydia knuthiana','Pediocactus knuthianus','Thelocactus knuthianus','Turbinicarpus knuthianus']::text[]),
  ('Turbinicarpus saueri subsp. ysabelae','A',NULL,ARRAY['Turbinicarpus saueri subsp. ysabelae','Gymnocactus ysabelae','Gymnocactus ysabelae var. brevispinus','Neolloydia knuthiana ysabelae','Pediocactus ysabelae','Thelocactus ysabelae','Thelocactus ysabelae var. brevispinus','Turbinicarpus ysabelae','Turbinicarpus ysabelae var. brevispinus']::text[]),
  ('Turbinicarpus schmiedickeanus','A',7281752,ARRAY['Turbinicarpus schmiedickeanus','Echinocactus schmiedickeanus']::text[]),
  ('Turbinicarpus schmiedickeanus subsp. andersonii','P',3949805,ARRAY['Turbinicarpus schmiedickeanus subsp. andersonii','Turbinicarpus andersonii','Turbinicarpus macrochele subsp. andersonii','Turbinicarpus schmiedickeanus subsp. panarottoi','Turbinicarpus schmiedickeanus var. panarottoi']::text[]),
  ('Turbinicarpus schmiedickeanus subsp. gracilis','P',3949740,ARRAY['Turbinicarpus schmiedickeanus subsp. gracilis','Neolloydia schmiedickeana var. gracilis','Pediocactus schmiedickeanus var. gracilis','Turbinicarpus gracilis','Turbinicarpus schmiedickeanus var. gracilis']::text[]),
  ('Turbinicarpus schmiedickeanus subsp. klinkerianus','Pr',7373242,ARRAY['Turbinicarpus schmiedickeanus subsp. klinkerianus','Neolloydia schmiedickeana var. klinkeriana','Pediocactus schmiedickeanus var. klinkerianus','Strombocactus klinkerianus','Strombocactus schmiedickeanus var. klinkerianus','Toumeya klinkeriana','Toumeya schmiedickeana var. klinkeriana','Turbinicarpus klinkerianus','Turbinicarpus klinkerianus subsp. hiemalis','Turbinicarpus klinkerianus subsp. planiziei','Turbinicarpus macrochele subsp. klinkerianus','Turbinicarpus schmiedickeanus var. klinkerianus']::text[]),
  ('Turbinicarpus schmiedickeanus subsp. rioverdensis','P',8219767,ARRAY['Turbinicarpus schmiedickeanus subsp. rioverdensis','Pediocactus rioverdensis','Turbinicarpus paolii','Turbinicarpus rioverdensis','Turbinicarpus rioverdensis subsp. paolii']::text[]),
  ('Turbinicarpus swobodae','A',3949540,ARRAY['Turbinicarpus swobodae','Neolloydia swobodae','Pediocactus swobodae']::text[]),
  ('Turbinicarpus valdezianus','Pr',7281708,ARRAY['Turbinicarpus valdezianus','Echinocactus valdezianus','Gymnocactus valdezianus','Gymnocactus valdezianus var. albiflorus','Neolloydia valdeziana','Neolloydia valdeziana var. albiflora','Normanbokea valdeziana','Pediocactus valdezianus','Pelecyphora plumosa','Pelecyphora valdeziana','Pelecyphora valdeziana var. albiflora','Thelocactus valdezianus','Turbinicarpus valdezianus var. albiflorus','Turbinicarpus valdezianus var. pazoutii']::text[]),
  ('Turbinicarpus viereckii','A',7281677,ARRAY['Turbinicarpus viereckii']::text[]),
  ('Turbinicarpus viereckii subsp. major','Pr',6380226,ARRAY['Turbinicarpus viereckii subsp. major','Gymnocactus viereckii subsp. major','Gymnocactus viereckii var. major','Neolloydia viereckii var. major','Pediocactus viereckii var. major','Thelocactus viereckii var. major','Turbinicarpus major','Turbinicarpus viereckii var. major']::text[]),
  ('Calophyllum brasiliense','A',5421069,ARRAY['Calophyllum brasiliense','Calophyllum brasiliense var. rekoi','Calophyllum chiapense','Calophyllum rekoi']::text[]),
  ('Valeriana pratensis','Pr',8038701,ARRAY['Valeriana pratensis','Astrephia pratensis','Valeriana galeottina','Phyllactis pratensis']::text[]),
  ('Arenaria bryoides','Pr',5587080,ARRAY['Arenaria bryoides','Arenaria bryoides var. guatemalensis']::text[]),
  ('Zinowiewia concinna','P',3790880,ARRAY['Zinowiewia concinna']::text[]),
  ('Ceratophyllum echinatum','Pr',5333331,ARRAY['Ceratophyllum echinatum','Ceratophyllum demersum var. echinatum','Ceratophyllum submersum var. echinatum']::text[]),
  ('Chenopodium flabellifolium','P',3760541,ARRAY['Chenopodium flabellifolium']::text[]),
  ('Licania arborea','A',10248926,ARRAY['Licania arborea','Licania bullatifolia','Licania retusa','Licania seleriana','Microdesmia arborea']::text[]),
  ('Laguncularia racemosa','A',3189382,ARRAY['Laguncularia racemosa','Conocarpus racemosa']::text[]),
  ('Cornus florida var. urbiniana','Pr',NULL,ARRAY['Cornus florida var. urbiniana','Cornus florida subsp. urbiniana','Cornus urbiniana']::text[]),
  ('Dudleya anomala','Pr',4199565,ARRAY['Dudleya anomala','Stylophyllum insulare','Stylophyllum coronatum','Stylophyllum anomala']::text[]),
  ('Dudleya anthonyi','A',4199549,ARRAY['Dudleya anthonyi','Echeveria anthonyi','Cotyledon anthonyi']::text[]),
  ('Dudleya campanulata','A',4199278,ARRAY['Dudleya campanulata']::text[]),
  ('Dudleya formosa','A',4198789,ARRAY['Dudleya formosa']::text[]),
  ('Dudleya pachyphytum','A',4198251,ARRAY['Dudleya pachyphytum']::text[]),
  ('Echeveria amphoralis','Pr',4197385,ARRAY['Echeveria amphoralis']::text[]),
  ('Echeveria elegans','P',8315197,ARRAY['Echeveria elegans','Echeveria potosina','Echeveria perelegans','Echeveria albicans','Echeveria elegans kesselringiana']::text[]),
  ('Echeveria laui','P',4200940,ARRAY['Echeveria laui']::text[]),
  ('Echeveria longissima var. aztatlensis','A',4200653,ARRAY['Echeveria longissima var. aztatlensis']::text[]),
  ('Echeveria longissima subsp. longissima','A',9597123,ARRAY['Echeveria longissima subsp. longissima']::text[]),
  ('Echeveria moranii','Pr',4200285,ARRAY['Echeveria moranii']::text[]),
  ('Echeveria purpusorum','P',NULL,ARRAY['Echeveria purpusorum','Urbinia purpusii']::text[]),
  ('Echeveria setosa var. ciliata','P',4198359,ARRAY['Echeveria setosa var. ciliata','Echeveria ciliata']::text[]),
  ('Echeveria setosa var. deminuta','P',4198342,ARRAY['Echeveria setosa var. deminuta']::text[]),
  ('Echeveria setosa var. minor','P',4198325,ARRAY['Echeveria setosa var. minor']::text[]),
  ('Echeveria setosa var. oteroi','P',4198310,ARRAY['Echeveria setosa var. oteroi']::text[]),
  ('Echeveria setosa var. setosa','P',7334106,ARRAY['Echeveria setosa var. setosa']::text[]),
  ('Graptopetalum grande','Pr',4202914,ARRAY['Graptopetalum grande']::text[]),
  ('Graptopetalum macdougallii','P',4202897,ARRAY['Graptopetalum macdougallii']::text[]),
  ('Rosularia platyphylla','Pr',4198538,ARRAY['Rosularia platyphylla','Sedum platyphyllum']::text[]),
  ('Sedum frutescens','P',5688896,ARRAY['Sedum frutescens']::text[]),
  ('Sedum suaveolens','P',5687976,ARRAY['Sedum suaveolens']::text[]),
  ('Sedum torulosum','Pr',5690869,ARRAY['Sedum torulosum']::text[]),
  ('Halodule wrightii poblaciones del Sistema Arrecifal Veracruzano, Laguna la Mancha, Arrecife Isla Lobos, Arrecife Tuxpan y Laguna de Tamiahua (Veracruz) y Canal del Infiernillo (Sonora)','A',NULL,ARRAY[]::text[]),
  ('Syringodium filiforme','A',7982798,ARRAY['Syringodium filiforme','Cymodocea filiforme','Cymodocea filiformis','Cymodocea manatorum','Phucagrostis manatorum']::text[]),
  ('Diospyros conzattii','P',4071026,ARRAY['Diospyros conzattii','Diospyros costaricensis','Diospyros gomeziorum','Diospyros pergamentacea','Diospyros riojae','Diospyros tuxtlensis']::text[]),
  ('Diospyros xolocotzii','P',NULL,ARRAY['Diospyros xolocotzii','Diospyros johnstoniana']::text[]),
  ('Sloanea terniflora','Pr',5651141,ARRAY['Sloanea terniflora','Dasycarpus quadrivalvis','Lasiocarpus triflorus','Lecostemon terniflorum','Sloanea quadrivalvis','Sloanea reticulata','Sloanea xylocarpa']::text[]),
  ('Arbutus occidentalis','Pr',NULL,ARRAY['Arbutus occidentalis','Arbutus occidentalis var. villosa']::text[]),
  ('Arctostaphylos incognita','A',4168086,ARRAY['Arctostaphylos incognita']::text[]),
  ('Comarostaphylis discolor','Pr',7136339,ARRAY['Comarostaphylis discolor','Arbutus discolor','Arctostaphylos arguta','Arctostaphylos discolor','Arctostaphylos nitida','Arctostaphylos rupestris','Comarostaphylis arguta','Comarostaphylis discolor subsp. rupestris','Comarostaphylis discolor var. manantlanensis','Comarostaphylis lucida']::text[]),
  ('Monotropa hypopitys','Pr',NULL,ARRAY['Monotropa hypopitys','Hypopitys latisquama','Hypopitys multiflora','Monotropa hypopitys var. latisquama']::text[]),
  ('Bernardia mollis','A',5378423,ARRAY['Bernardia mollis','Bernardia lanceifolia','Bernardia mollis var. lanceifolia']::text[]),
  ('Cnidoscolus autlanensis','Pr',3073595,ARRAY['Cnidoscolus autlanensis']::text[]),
  ('Croton guatemalensis','Pr',3058164,ARRAY['Croton guatemalensis','Croton eluterioides','Croton pyriticus','Croton wilburii']::text[]),
  ('Euphorbia coalcomanensis','A',3065020,ARRAY['Euphorbia coalcomanensis','Pedilanthus coalcomanensis']::text[]),
  ('Euphorbia conzattii','P',3064933,ARRAY['Euphorbia conzattii','Pedilanthus pulchellus']::text[]),
  ('Euphorbia cyri','E',3064801,ARRAY['Euphorbia cyri','Pedilanthus tomentellus','Tithymalus tomentellus']::text[]),
  ('Euphorbia dressleri','E',3064712,ARRAY['Euphorbia dressleri','Pedilanthus gracilis']::text[]),
  ('Euphorbia finkii','A',3064142,ARRAY['Euphorbia finkii','Pedilanthus finkii','Tithymaloides finkii']::text[]),
  ('Euphorbia tehuacana','A',3070327,ARRAY['Euphorbia tehuacana','Pedilanthus tehuacanus','Tithymalus tehuacanus']::text[]),
  ('Jatropha giffordiana','P',3072899,ARRAY['Jatropha giffordiana']::text[]),
  ('Sapium macrocarpum','A',5379905,ARRAY['Sapium macrocarpum','Excoecaria macrocarpa','Sapium bourgaei','Sapium bourgeaui','Sapium dolichostachys','Sapium mexicanum','Sapium pedicellatum','Sapium thelocarpum']::text[]),
  ('Tetrorchidium rotundatum','A',3062940,ARRAY['Tetrorchidium rotundatum']::text[]),
  ('Acosmium panamense','A',5633780,ARRAY['Acosmium panamense','Sweetia panamensis','Leptolobium panamense']::text[]),
  ('Bauhinia fryxellii','Pr',2953910,ARRAY['Bauhinia fryxellii']::text[]),
  ('Calliandra trinervia var. arborea','A',2982034,ARRAY['Calliandra trinervia var. arborea','Calliandra arborea']::text[]),
  ('Dalbergia calderonii','P',2968517,ARRAY['Dalbergia calderonii','Dalbergia funera']::text[]),
  ('Dalbergia calycina','A',2968462,ARRAY['Dalbergia calycina','Amerimnon calycinum','Dalbergia intibucana','Dalbergia calderonii var. molinae']::text[]),
  ('Dalbergia congestiflora','P',2968786,ARRAY['Dalbergia congestiflora','Amerimnon congestiflorum']::text[]),
  ('Dalbergia cubilquitzensis','P',NULL,ARRAY['Dalbergia cubilquitzensis','Dalbergia variabilis var. cubilquitzensis']::text[]),
  ('Dalbergia glomerata','Pr',2968575,ARRAY['Dalbergia glomerata','Amerimnon glomeratum']::text[]),
  ('Dalbergia granadillo','P',2968450,ARRAY['Dalbergia granadillo','Amerimnon granadillo']::text[]),
  ('Dalbergia longepedunculata','P',3963894,ARRAY['Dalbergia longepedunculata']::text[]),
  ('Dalbergia luteola','P',3963874,ARRAY['Dalbergia luteola']::text[]),
  ('Dalbergia melanocardium','P',2968683,ARRAY['Dalbergia melanocardium','Amerimnon melanocardium']::text[]),
  ('Dalbergia modesta','A',3963732,ARRAY['Dalbergia modesta']::text[]),
  ('Dalbergia palo-escrito','A',2968680,ARRAY['Dalbergia palo-escrito']::text[]),
  ('Dalbergia rhachiflexa','P',3963282,ARRAY['Dalbergia rhachiflexa']::text[]),
  ('Dalbergia ruddiae','P',7516249,ARRAY['Dalbergia ruddiae']::text[]),
  ('Dalbergia stevensonii','P',2968917,ARRAY['Dalbergia stevensonii']::text[]),
  ('Dalbergia tucurensis','P',2968487,ARRAY['Dalbergia tucurensis']::text[]),
  ('Enterolobium schomburgkii','A',2961163,ARRAY['Enterolobium schomburgkii','Pithecellobium schomburgkii','Mimosa wilsonii','Feuilleea schomburgkii']::text[]),
  ('Erythrina coralloides','A',NULL,ARRAY['Erythrina coralloides']::text[]),
  ('Hesperalbizia occidentalis','A',2975864,ARRAY['Hesperalbizia occidentalis','Albizia obliqua','Albizia occidentalis','Albizia plurijuga','Leucaena plurijuga']::text[]),
  ('Olneya tesota','Pr',2974564,ARRAY['Olneya tesota']::text[]),
  ('Ormosia isthmensis','P',5355484,ARRAY['Ormosia isthmensis']::text[]),
  ('Ormosia macrocalyx','P',5355476,ARRAY['Ormosia macrocalyx','Ormosia apulensis','Ormosia chlorocalyx','Ormosia toledoana']::text[]),
  ('Peltogyne mexicana','A',2952699,ARRAY['Peltogyne mexicana']::text[]),
  ('Platymiscium lasiocarpum','P',2944739,ARRAY['Platymiscium lasiocarpum']::text[]),
  ('Thermopsis montana','A',8069977,ARRAY['Thermopsis montana','Thermopsis angustata','Thermopsis fabacea montana','Thermopsis montana montana','Thermopsis rhombifolia montana','Thermopsis stricta']::text[]),
  ('Trifolium wormskioldii','A',5359148,ARRAY['Trifolium wormskioldii','Lupinaster wormskioldii','Trifolium calocephalum','Trifolium fendleri','Trifolium fimbriatum','Trifolium heterodon','Trifolium wormskioldii var. ortegae']::text[]),
  ('Vatairea lundellii','P',7650790,ARRAY['Vatairea lundellii','Tipuana lundellii']::text[]),
  ('Fagus grandifolia subsp. mexicana','P',2882298,ARRAY['Fagus grandifolia subsp. mexicana','Fagus grandifolia var. mexicana','Fagus mexicana']::text[]),
  ('Quercus macdougallii','A',2879274,ARRAY['Quercus macdougallii']::text[]),
  ('Fouquieria fasciculata','A',3874358,ARRAY['Fouquieria fasciculata','Bronnia spinosa']::text[]),
  ('Fouquieria leonilae','Pr',3874360,ARRAY['Fouquieria leonilae']::text[]),
  ('Fouquieria ochoterenae','P',3874344,ARRAY['Fouquieria ochoterenae']::text[]),
  ('Fouquieria purpusii','P',3874353,ARRAY['Fouquieria purpusii']::text[]),
  ('Fouquieria shrevei','Pr',3874346,ARRAY['Fouquieria shrevei']::text[]),
  ('Frankenia johnstonii','P',2874687,ARRAY['Frankenia johnstonii','Frankenia leverichii']::text[]),
  ('Frankenia margaritae','A',3873702,ARRAY['Frankenia margaritae']::text[]),
  ('Gentiana caliculata','Pr',3842111,ARRAY['Gentiana caliculata','Gentiana salpinx']::text[]),
  ('Gentiana spathacea','Pr',7270052,ARRAY['Gentiana spathacea','Gentiana coerulea','Gentiana ovalis','Gentiana plicata','Gentiana spathacea benthamii','Gentiana spathacea integra','Gentiana sessaei','Coilantha mocinni','Dasystephana spathacea','Pneumonanthe spathacea']::text[]),
  ('Matudaea trinervia','A',7329080,ARRAY['Matudaea trinervia','Matudaea hirsuta']::text[]),
  ('Hydrangea nebulicola','P',3645340,ARRAY['Hydrangea nebulicola']::text[]),
  ('Halophila decipiens','Pr',5329611,ARRAY['Halophila decipiens','Halophila decipiens var. pubescens']::text[]),
  ('Halophila engelmannii','A',5329618,ARRAY['Halophila engelmannii']::text[]),
  ('Thalassia testudinum','Pr',5329591,ARRAY['Thalassia testudinum','Thalassia vitrariorum']::text[]),
  ('Sessilanthera heliantha','Pr',9541212,ARRAY['Sessilanthera heliantha','Nemastylis latifolia subsp. heliantha','Sessilanthera latifolia subsp. heliantha','Tigridia heliantha']::text[]),
  ('Tigridia bicolor','Pr',5297420,ARRAY['Tigridia bicolor']::text[]),
  ('Tigridia conzattii','A',5527331,ARRAY['Tigridia conzattii','Ainea conzattii','Sphenostigma conzattii']::text[]),
  ('Tigridia flammea','Pr',5297415,ARRAY['Tigridia flammea','Rigidella flammea']::text[]),
  ('Tigridia hintonii','Pr',5297426,ARRAY['Tigridia hintonii']::text[]),
  ('Tigridia huajuapanensis','Pr',5297478,ARRAY['Tigridia huajuapanensis']::text[]),
  ('Tigridia inusitata','Pr',5297405,ARRAY['Tigridia inusitata','Rigidella inusitata']::text[]),
  ('Tigridia oaxacana','A',5527598,ARRAY['Tigridia oaxacana','Fosteria oaxacana']::text[]),
  ('Tigridia orthantha','Pr',5297465,ARRAY['Tigridia orthantha','Rigidella orthantha']::text[]),
  ('Alfaroa mexicana','Pr',4205546,ARRAY['Alfaroa mexicana']::text[]),
  ('Juglans major','A',3054359,ARRAY['Juglans major','Juglans microcarpa var. major','Juglans rupestris var. major','Juglans major var. major']::text[]),
  ('Juglans pyriformis','A',4205314,ARRAY['Juglans pyriformis']::text[]),
  ('Oreomunnea mexicana','A',7310542,ARRAY['Oreomunnea mexicana','Oreomunnea mexicana subsp. mexicana','Engelhardia nicaraguensis']::text[]),
  ('Triglochin marítima','A',2865368,ARRAY['Triglochin maritima','Triglochin concinna','Triglochin concinna var. debile','Triglochin debile']::text[]),
  ('Triglochin mexicana','A',2865305,ARRAY['Triglochin mexicana']::text[]),
  ('Acanthomintha ilicifolia','P',2927083,ARRAY['Acanthomintha ilicifolia','Calamintha ilicifolia']::text[]),
  ('Salvia manantlanensis','Pr',3896789,ARRAY['Salvia manantlanensis']::text[]),
  ('Litsea glaucescens','P',NULL,ARRAY['Litsea glaucescens','Litsea acuminatissima','Litsea cervantesii','Litsea matudae','Litsea novoleontis','Litsea schaffneri']::text[]),
  ('Calochortus foliosus','Pr',2750695,ARRAY['Calochortus foliosus']::text[]),
  ('Calochortus nigrescens','Pr',2750874,ARRAY['Calochortus nigrescens']::text[]),
  ('Lilium parryi','A',2753473,ARRAY['Lilium parryi','Lilium parryi var. kessleri']::text[]),
  ('Magnolia iltisiana','A',9079006,ARRAY['Magnolia iltisiana']::text[]),
  ('Magnolia macrophylla var. dealbata','P',NULL,ARRAY['Magnolia macrophylla var. dealbata','Magnolia dealbata']::text[]),
  ('Magnolia mexicana','A',3152979,ARRAY['Magnolia mexicana','Talauma macrocarpa','Talauma mexicana']::text[]),
  ('Magnolia schiedeana','A',3153378,ARRAY['Magnolia schiedeana']::text[]),
  ('Chiranthodendron pentadactylon','A',3670460,ARRAY['Chiranthodendron pentadactylon','Cheirostemon platanoides','Chiranthodendron platanoides']::text[]),
  ('Dendrosida batesii','A',3936231,ARRAY['Dendrosida batesii']::text[]),
  ('Dendrosida breedlovei','A',3936218,ARRAY['Dendrosida breedlovei']::text[]),
  ('Fremontodendron mexicanum','P',3152158,ARRAY['Fremontodendron mexicanum','Fremontia californica var. mexicana','Fremontia mexicana','Fremontodendron californicum subsp. mexicanum']::text[]),
  ('Gossypium aridum','Pr',7278815,ARRAY['Gossypium aridum','Eryoxilum aridum','Gossypium aridum var. palmeri','Gossypium rosei']::text[]),
  ('Gossypium armourianum','P',3934579,ARRAY['Gossypium armourianum','Gossypium harknessii subsp. armourianum']::text[]),
  ('Gossypium davidsonii','Pr',NULL,ARRAY['Gossypium davidsonii','Gossypium klotzschianum var. davidsonii']::text[]),
  ('Gossypium gossypioides','Pr',7569631,ARRAY['Gossypium gossypioides','Selera gossypioides']::text[]),
  ('Gossypium harknessii','P',7278740,ARRAY['Gossypium harknessii','Ingenhouzia harknessii']::text[]),
  ('Gossypium hirsutum (exclusivamente poblaciones silvestres)','Pr',NULL,ARRAY[]::text[]),
  ('Gossypium laxum','A',3933473,ARRAY['Gossypium laxum']::text[]),
  ('Gossypium lobatum','A',3933448,ARRAY['Gossypium lobatum']::text[]),
  ('Gossypium schwendimanii','P',3940861,ARRAY['Gossypium schwendimanii']::text[]),
  ('Gossypium thurberi','A',3152653,ARRAY['Gossypium thurberi','Thespesia lampas','Thurberia thespesioides']::text[]),
  ('Gossypium turneri','P',3940619,ARRAY['Gossypium turneri']::text[]),
  ('Gossypium trilobum','P',3940633,ARRAY['Gossypium trilobum']::text[]),
  ('Hampea montebellensis','A',3940359,ARRAY['Hampea montebellensis']::text[]),
  ('Hibiscus spiralis','A',3933248,ARRAY['Hibiscus spiralis']::text[]),
  ('Mortoniodendron guatemalense','P',4259308,ARRAY['Mortoniodendron guatemalense','Mortoniodendron costaricense']::text[]),
  ('Periptera ctenotricha','Pr',5617853,ARRAY['Periptera ctenotricha']::text[]),
  ('Periptera macrostelis','Pr',5617843,ARRAY['Periptera macrostelis']::text[]),
  ('Phymosia rosea','Pr',3935530,ARRAY['Phymosia rosea','Malva capensis','Malva rosea','Malvastrum roseum','Meliphlea vitifolia','Sphaeralcea rosea','Sphaeralcea schenckii','Sphaeralcea vitifolia']::text[]),
  ('Phymosia rzedowskii','Pr',3935521,ARRAY['Phymosia rzedowskii']::text[]),
  ('Tilia americana var. mexicana','P',NULL,ARRAY['Tilia americana var. mexicana','Tilia mexicana']::text[]),
  ('Mayaca fluviatilis','Pr',2707865,ARRAY['Mayaca fluviatilis','Mayaca aubletii','Mayaca aubletii var. wrightii','Mayaca caroliniana','Mayaca vandellii','Mayaca wrightii','Syena fluviatilis','Syena mayaca']::text[]),
  ('Anticlea virescens','Pr',5295805,ARRAY['Anticlea virescens','Anticlea mexicana','Anticlea porrifolia','Helonias virescens','Veratrum virescens','Zigadenus mexicanus','Zigadenus porrifolius','Zigadenus virescens','Zigadenus virescens var. porrifolius']::text[]),
  ('Schoenocaulon jaliscense','Pr',2741988,ARRAY['Schoenocaulon jaliscense','Schoenocaulon jaliscense var. jaliscense']::text[]),
  ('Schoenocaulon pringlei','Pr',2741983,ARRAY['Schoenocaulon pringlei']::text[]),
  ('Cedrela odorata','Pr',3190511,ARRAY['Cedrela odorata','Cedrela dugesii','Cedrela mexicana','Cedrela occidentalis','Cedrela rotunda','Cedrela ucatana']::text[]),
  ('Nelumbo lutea','A',7503234,ARRAY['Nelumbo lutea','Cyamus flavicomus','Cyamus luteus','Cyamus nelumbo']::text[]),
  ('Nuphar lutea','A',7551339,ARRAY['Nuphar lutea','Nelumbo nucifera subsp. lutea','Nelumbo nucifera var. lutea','Nymphaea lutea']::text[]),
  ('Nymphaea gracilis','A',3697676,ARRAY['Nymphaea gracilis']::text[]),
  ('Nymphaea mexicana','A',2882420,ARRAY['Nymphaea mexicana','Castalia mexicana','Nymphaea flava']::text[]),
  ('Nymphaea novogranatensis','P',3697580,ARRAY['Nymphaea novogranatensis']::text[]),
  ('Nymphaea odorata subsp. odorata','A',6434966,ARRAY['Nymphaea odorata subsp. odorata','Castalia minor','Nymphaea odorata minor','Nymphaea odorata rosea','Nymphaea odorata stenopetala','Nymphaea odorata godfreyi']::text[]),
  ('Hesperelaea palmeri','P',3683164,ARRAY['Hesperelaea palmeri']::text[]),
  ('Acianthera eximia','A',2839861,ARRAY['Acianthera eximia','Pleurothallis eximia']::text[]),
  ('Acianthera hintonii','Pr',9281990,ARRAY['Acianthera hintonii','Kraenzlinella hintonii','Pleurothallis hintonii']::text[]),
  ('Acianthera unguicallosa','Pr',2839946,ARRAY['Acianthera unguicallosa','Pleurothallis unguicallosa']::text[]),
  ('Acianthera violacea','Pr',2839754,ARRAY['Acianthera violacea','Humboldtia violacea','Pleurothallis amoena','Pleurothallis cochlearis','Pleurothallis rhynchoglossa','Pleurothallis violacea']::text[]),
  ('Acineta barkeri','A',5310317,ARRAY['Acineta barkeri','Peristeria barkeri']::text[]),
  ('Amoana kienastii','P',7585939,ARRAY['Amoana kienastii','Encyclia kienastii','Epidendrum kienastii']::text[]),
  ('Anathallis oblanceolata','A',2782986,ARRAY['Anathallis oblanceolata','Pleurothallis oblanceolata']::text[]),
  ('Aspidogyne stictophylla','Pr',2781759,ARRAY['Aspidogyne stictophylla','Erythrodes stictophylla','Physurus stictophyllus']::text[]),
  ('Barbosella prorepens','A',2785200,ARRAY['Barbosella prorepens','Pleurothallis prorepens','Restrepia cucullata','Restrepia prorepens']::text[]),
  ('Barkeria dorotheae','A',5314023,ARRAY['Barkeria dorotheae']::text[]),
  ('Barkeria melanocaulon','A',5314020,ARRAY['Barkeria melanocaulon','Barkeria halbingeri','Epidendrum melanocaulon']::text[]),
  ('Barkeria scandens','Pr',5313985,ARRAY['Barkeria scandens','Barkeria cyclotella','Barkeria lindleyana subsp. cyclotella','Epidendrum cyclotellum','Epidendrum lindleyanum var. cyclotellum','Pachyphyllum scandens']::text[]),
  ('Barkeria shoemakeri','Pr',5314011,ARRAY['Barkeria shoemakeri']::text[]),
  ('Barkeria skinneri','Pr',5313994,ARRAY['Barkeria skinneri','Barkeria skinneri var. major','Dothilophis purpurea','Epidendrum fuchsii','Epidendrum skinneri','Epidendrum skinneri var. superbum']::text[]),
  ('Barkeria strophinx','A',5314006,ARRAY['Barkeria strophinx','Barkeria naevosa subsp. strophinx','Epidendrum strophinx']::text[]),
  ('Barkeria whartoniana','Pr',5313998,ARRAY['Barkeria whartoniana','Epidendrum whartonianum']::text[]),
  ('Bletia urbana','A',2794646,ARRAY['Bletia urbana']::text[]),
  ('Caularthron bilamellatum','Pr',2828116,ARRAY['Caularthron bilamellatum','Diacrium bicornutum var. indivisum','Diacrium bigibberosum','Diacrium bilamellatum','Diacrium bivalvatulum','Diacrium indivisum','Diacrium venezuelanum','Epidendrum bigibberosum','Epidendrum bilamellatum','Epidendrum indivisum']::text[]),
  ('Chysis bractescens','A',2813055,ARRAY['Chysis bractescens','Chysis aurea var. bractescens','Thorvaldsenia speciosa']::text[]),
  ('Chysis limminghei','A',2813053,ARRAY['Chysis limminghei','Chysis aurea f. limminghei']::text[]),
  ('Clowesia glaucoglossa','Pr',2790384,ARRAY['Clowesia glaucoglossa','Catasetum glaucoglossum']::text[]),
  ('Clowesia rosea','A',2790394,ARRAY['Clowesia rosea','Catasetum roseum']::text[]),
  ('Cochleanthes flabelliformis','Pr',2791305,ARRAY['Cochleanthes flabelliformis','Cochleanthes fragrans','Cymbidium flabellifolium','Cymbidium flabelliforme','Epidendrum flabelliforme','Eulophia cochlearis','Eulophia cochleata','Huntleya imbricata','Warscewiczella cochlearis','Warscewiczella cochleata','Warscewiczella flabelliformis']::text[]),
  ('Coelia densiflora','Pr',2791889,ARRAY['Coelia densiflora','Bothriochilus densiflorus']::text[]),
  ('Comparettia tuerckheimii','A',5951923,ARRAY['Comparettia tuerckheimii','Scelochilus tuerckheimii']::text[]),
  ('Corallorhiza macrantha','Pr',2797340,ARRAY['Corallorhiza macrantha']::text[]),
  ('Cryptarrhena lunata','Pr',2804464,ARRAY['Cryptarrhena lunata','Clynhymenia pallidiflora','Cryptarrhena pallidiflora','Orchidofunckia pallidiflora']::text[]),
  ('Cuitlauzina candida','A',2784605,ARRAY['Cuitlauzina candida','Oncidium candidum','Palumbina candida']::text[]),
  ('Cuitlauzina pendula','A',2784583,ARRAY['Cuitlauzina pendula','Lichterveldia lindleyi','Lichterveldia lindleyi var. rosella','Odontoglossum citrosmum','Odontoglossum citrosmum var. rosellum','Odontoglossum pendulum','Oncidium citrosmum','Oncidium galeottianum']::text[]),
  ('Cuitlauzina pygmaea','Pr',5950933,ARRAY['Cuitlauzina pygmaea','Dignathe pygmaeus','Leochilus dignathe']::text[]),
  ('Cycnoches ventricosum','A',2783342,ARRAY['Cycnoches ventricosum']::text[]),
  ('Cypripedium dickinsonianum','Pr',2820367,ARRAY['Cypripedium dickinsonianum']::text[]),
  ('Cypripedium irapeanum','A',2820510,ARRAY['Cypripedium irapeanum','Cypripedium lexarzae','Cypripedium luzmarianum','Cypripedium splendidum','Cypripedium turgidum']::text[]),
  ('Cyrtochiloides ochmatochila','A',2834359,ARRAY['Cyrtochiloides ochmatochila','Oncidium cardiochilum','Oncidium ochmatochilum']::text[]),
  ('Dracula pusilla','Pr',2818644,ARRAY['Dracula pusilla','Masdevallia johannis','Masdevallia pusilla']::text[]),
  ('Dryadella guatemalensis','Pr',2825746,ARRAY['Dryadella guatemalensis','Masdevallia guatemalensis','Masdevallia simula var. guatemalensis']::text[]),
  ('Elleanthus hymenophorus','A',2839331,ARRAY['Elleanthus hymenophorus','Evelyna hymenophora']::text[]),
  ('Encyclia adenocaula','A',2827392,ARRAY['Encyclia adenocaula','Encyclia guadalupeae','Encyclia nemoralis','Epidendrum adenocaulon','Epidendrum nemorale']::text[]),
  ('Encyclia atrorubens','Pr',2827188,ARRAY['Encyclia atrorubens','Encyclia diota subsp. atrorubens','Epidendrum atrorubens']::text[]),
  ('Encyclia lorata','Pr',2827153,ARRAY['Encyclia lorata']::text[]),
  ('Encyclia pollardiana','Pr',2827360,ARRAY['Encyclia pollardiana','Epidendrum pollardianum']::text[]),
  ('Encyclia tuerckheimii','Pr',2827354,ARRAY['Encyclia tuerckheimii','Epidendrum tuerckheimii']::text[]),
  ('Epidendrum alabastrialatum','Pr',5320215,ARRAY['Epidendrum alabastrialatum']::text[]),
  ('Epidendrum alticola','A',5321120,ARRAY['Epidendrum alticola']::text[]),
  ('Epidendrum cerinum','Pr',5319845,ARRAY['Epidendrum cerinum','Epidendrum comayaguense']::text[]),
  ('Epidendrum chloe','Pr',5321171,ARRAY['Epidendrum chloe','Epidendrum culmiforme']::text[]),
  ('Epidendrum cnemidophorum','A',5320486,ARRAY['Epidendrum cnemidophorum','Encyclia affinis','Epidendrum pfavii','Epidendrum affine','Epidendrum macrobotryum']::text[]),
  ('Epidendrum coronatum','Pr',5320970,ARRAY['Epidendrum coronatum','Epidendrum amazonicum','Epidendrum moyobambae']::text[]),
  ('Epidendrum cystosum','Pr',5319842,ARRAY['Epidendrum cystosum']::text[]),
  ('Epidendrum dorsocarinatum','Pr',5320352,ARRAY['Epidendrum dorsocarinatum']::text[]),
  ('Epidendrum dressleri','Pr',5320322,ARRAY['Epidendrum dressleri']::text[]),
  ('Epidendrum incomptoides','Pr',5320561,ARRAY['Epidendrum incomptoides']::text[]),
  ('Epidendrum isthmi','Pr',5319960,ARRAY['Epidendrum isthmi']::text[]),
  ('Epidendrum pansamalae','A',5321075,ARRAY['Epidendrum pansamalae','Epidendrum dunnii','Oerstedella pansamalae']::text[]),
  ('Epidendrum skutchii','Pr',5320673,ARRAY['Epidendrum skutchii']::text[]),
  ('Epidendrum smaragdinum','Pr',5320656,ARRAY['Epidendrum smaragdinum','Epidendrum kuhlmannii']::text[]),
  ('Epidendrum sobralioides','A',5320630,ARRAY['Epidendrum sobralioides']::text[]),
  ('Erycina crista-galli','Pr',5325445,ARRAY['Erycina crista-galli','Odontoglossum crista-galli','Oncidium crista-galli','Oncidium decipiens','Oncidium iridifolium']::text[]),
  ('Erycina pumilio','Pr',5325429,ARRAY['Erycina pumilio','Oncidium gnomus','Oncidium hondurense','Oncidium pumilio','Oncidium titania','Psygmorchis gnomus','Psygmorchis pumilio','Tolumnia pumilio']::text[]),
  ('Eurystyles borealis','Pr',NULL,ARRAY['Eurystyles borealis','Synanthes borealis']::text[]),
  ('Fernandezia mexicana','Pr',8238208,ARRAY['Fernandezia mexicana','Pachyphyllum mexicanum','Orchidotypus mexicanus']::text[]),
  ('Galeandra batemanii','A',2820995,ARRAY['Galeandra batemanii']::text[]),
  ('Galeoglossum thysanochilum','Pr',3656831,ARRAY['Galeoglossum thysanochilum','Cranichis thysanochila','Pseudocranichis thysanochila']::text[]),
  ('Galeottia grandiflora','P',5308621,ARRAY['Galeottia grandiflora','Batemannia grandiflora','Mendoncella grandiflora','Zygopetalum grandiflorum']::text[]),
  ('Galeottiella sarcoglossa','Pr',2783262,ARRAY['Galeottiella sarcoglossa','Brachystele sarcoglossa','Spiranthes sarcoglossa']::text[]),
  ('Gongora tridentata','Pr',2839135,ARRAY['Gongora tridentata']::text[]),
  ('Govenia tequilana','Pr',2841041,ARRAY['Govenia tequilana']::text[]),
  ('Guarianthe skinneri','A',2816082,ARRAY['Guarianthe skinneri','Cattleya deckeri','Cattleya laelioides','Cattleya pachecoi','Cattleya skinneri','Cattleya skinneri f. alba','Cattleya skinneri var. alba','Epidendrum huegelianum','Guarianthe deckeri','Guarianthe guatemalensis var. pachecoi','Guarianthe skinneri f. alba']::text[]),
  ('Habenaria novemfida','Pr',2828320,ARRAY['Habenaria novemfida','Habenaria diffusa','Habenaria umbratilis']::text[]),
  ('Hagsatera brachycolumna','Pr',2819164,ARRAY['Hagsatera brachycolumna','Encyclia brachycolumna','Epidendrum brachycolumna']::text[]),
  ('Ionopsis satyrioides','Pr',5321868,ARRAY['Ionopsis satyrioides','Epidendrum satyrioides']::text[]),
  ('Jacquiniella gigantea','Pr',2808846,ARRAY['Jacquiniella gigantea']::text[]),
  ('Kefersteinia tinschertiana','Pr',5319407,ARRAY['Kefersteinia tinschertiana','Chondrorhyncha lactea','Kefersteinia lactea','Zygopetalum lacteum']::text[]),
  ('Lacaena bicolor','A',5308684,ARRAY['Lacaena bicolor','Acineta longiscapa','Acineta wrightii','Lacaena bicolor var. alba','Lacaena bicolor var. glabrata','Lueddemannia sanderiana','Peristeria longiscapa']::text[]),
  ('Laelia aurea','A',5314515,ARRAY['Laelia aurea','Laelia rubescens var. aurea','Encabarcenia aurea','Schomburgkia aurea']::text[]),
  ('Laelia autumnalis','Pr',5314551,ARRAY['Laelia autumnalis','Bletia autumnalis','Cattleya autumnalis']::text[]),
  ('Laelia crawshayana','P',5314566,ARRAY['Laelia crawshayana','Laelia leucoptera','Laelia bancalarii']::text[]),
  ('Laelia dawsonii','P',NULL,ARRAY['Laelia dawsonii','Laelia anceps subsp. dawsonii','Laelia anceps subsp. hollidayana','Laelia anceps subsp. sanderiana','Laelia anceps subsp. schroederiana','Laelia anceps var. hollydayana','Laelia anceps var. sanderiana','Laelia anceps var. schroederiana','Laelia hollidayana','Laelia sanderiana']::text[]),
  ('Laelia furfuracea','Pr',5314517,ARRAY['Laelia furfuracea','Bletia furfuracea','Cattleya furfuracea']::text[]),
  ('Laelia gouldiana','E',5314508,ARRAY['Laelia gouldiana']::text[]),
  ('Laelia halbingeriana','Pr',9560408,ARRAY['Laelia halbingeriana','Schomburgkia halbingeriana']::text[]),
  ('Laelia speciosa','Pr',5314544,ARRAY['Laelia speciosa','Bletia grandiflora','Bletia speciosa','Cattleya grahamii','Cattleya majalis','Laelia grandiflora','Laelia majalis']::text[]),
  ('Laelia superbiens','A',5314510,ARRAY['Laelia superbiens','Bletia superbiens','Cattleya superbiens','Laelia superbiens var. quesneliana','Schomburgkia superbiens']::text[]),
  ('Lankestariana abbreviata','Pr',NULL,ARRAY['Lankestariana abbreviata','Anathallis abbreviata','Pleurothallis abbreviata']::text[]),
  ('Leochilus leiboldii','Pr',2852442,ARRAY['Leochilus leiboldii','Papperitzia leiboldii']::text[]),
  ('Lepanthes ancylopetala','Pr',2851109,ARRAY['Lepanthes ancylopetala']::text[]),
  ('Lepanthes guatemalensis','Pr',2851584,ARRAY['Lepanthes guatemalensis']::text[]),
  ('Lepanthes parvula','Pr',2851771,ARRAY['Lepanthes parvula']::text[]),
  ('Lepanthopsis floripecten','Pr',2852301,ARRAY['Lepanthopsis floripecten','Humboldtia floripecten','Lepanthes secunda','Pleurothallis floripecten','Pleurothallis unilateralis']::text[]),
  ('Ligeophila clavigera','Pr',8168877,ARRAY['Ligeophila clavigera','Erythrodes clavigera','Physurus claviger','Aspidogyne clavigera']::text[]),
  ('Lycaste lassioglossa','P',NULL,ARRAY['Lycaste lassioglossa','Lycaste lassioglossa flava','Lycaste lassioglossa melanacra','Lycaste lassioglossa minor','Lycaste macropogon']::text[]),
  ('Lycaste skinneri','P',NULL,ARRAY['Lycaste skinneri','Lycaste alba','Lycaste skinneri f. virginalis','Lycaste skinneri var. alba','Lycaste virginalis','Maxillaria skinneri','Maxillaria virginalis']::text[]),
  ('Lyroglossa pubicaulis','Pr',2800723,ARRAY['Lyroglossa pubicaulis','Schiedeella pubicaulis','Spiranthes pubicaulis']::text[]),
  ('Macradenia brassavolae','Pr',2804443,ARRAY['Macradenia brassavolae','Macradenia modesta','Rhynchadenia cubensis','Serrastylis modesta','Trichopilia multiflora']::text[]),
  ('Malaxis greenwoodiana','Pr',2807948,ARRAY['Malaxis greenwoodiana']::text[]),
  ('Malaxis hagsateri','Pr',2808003,ARRAY['Malaxis hagsateri']::text[]),
  ('Malaxis pandurata','Pr',2807969,ARRAY['Malaxis pandurata','Malaxis tuerckheimii','Microstylis pandurata','Microstylis tuerckheimii']::text[]),
  ('Maxillaria alba','Pr',5317940,ARRAY['Maxillaria alba','Broughtonia alba','Camaridium album','Dendrobium album','Maxillariella alba','Maxillaria hedyosma']::text[]),
  ('Maxillaria nasuta','Pr',5318532,ARRAY['Maxillaria nasuta','Maxillaria brevipedunculata','Maxillaria glumacea','Maxillaria oxysepala','Nitidobulbon nasutum','Nitidobulbon oxysepalum']::text[]),
  ('Maxillaria oestlundiana','A',5318143,ARRAY['Maxillaria oestlundiana','Camaridium oestlundianum']::text[]),
  ('Maxillaria tonsoniae','Pr',5318608,ARRAY['Maxillaria tonsoniae','Laricorchis tonsoniae','Ornithidium tonsoniae']::text[]),
  ('Mexipedium xerophyticum','P',2812523,ARRAY['Mexipedium xerophyticum','Paphiopedilum xerophyticum','Phragmipedium xerophyticum']::text[]),
  ('Mormodes maculata var. unicolor','A',2789661,ARRAY['Mormodes maculata var. unicolor','Mormodes pardina var. unicolor']::text[]),
  ('Mormodes porphyrophlebia','A',2789634,ARRAY['Mormodes porphyrophlebia','Mormodes atropurpurea']::text[]),
  ('Mormodes sanguineoclaustra','P',2789655,ARRAY['Mormodes sanguineoclaustra']::text[]),
  ('Mormodes sotoana','P',2789565,ARRAY['Mormodes sotoana']::text[]),
  ('Mormodes uncia','P',2789622,ARRAY['Mormodes uncia','Mormodes greenii','Mormodes incisa']::text[]),
  ('Muscarella fimbriata','Pr',2835471,ARRAY['Muscarella fimbriata','Masdevallia fimbriata','Pleurothallis setosa','Specklinia fimbriata','Specklinia setosa']::text[]),
  ('Nemaconia dressleriana','Pr',2785121,ARRAY['Nemaconia dressleriana','Ponera dressleriana']::text[]),
  ('Nemaconia pellita','Pr',2785130,ARRAY['Nemaconia pellita','Ponera pellita']::text[]),
  ('Oestlundia distantiflora','Pr',5321271,ARRAY['Oestlundia distantiflora','Encyclia distantiflora','Epidendrum distantiflorum']::text[]),
  ('Oncidium endocharis','A',5322342,ARRAY['Oncidium endocharis','Oncidium brachyandrum var. johannis','Oncidium johannis']::text[]),
  ('Oncidium ensatum','Pr',5322243,ARRAY['Oncidium ensatum','Oncidium confusum']::text[]),
  ('Oncidium exauriculatum','Pr',NULL,ARRAY['Oncidium exauriculatum','Oncidium cheirophorum var. exauriculatum']::text[]),
  ('Oncidium guatemalenoides','A',NULL,ARRAY['Oncidium guatemalenoides','Sigmatostalix costaricensis','Sigmatostalix picta','Sigmatostalix guatemalensis']::text[]),
  ('Oncidium incurvum','A',5322091,ARRAY['Oncidium incurvum','Oncidium alboviolaceum']::text[]),
  ('Oncidium iricolor','A',5322388,ARRAY['Oncidium iricolor','Oncidium pollardii','Heteranthocidium pollardii','Vitekorchis iricolor']::text[]),
  ('Oncidium leucochilum','A',5322066,ARRAY['Oncidium leucochilum','Cyrtochilum leucochilum','Oncidium digitatum','Oncidium leucochilum var. dawsonianum','Oncidium leucochilum var. speciosum','Oncidium polychromum']::text[]),
  ('Oncidium mexicanum','Pr',6315124,ARRAY['Oncidium mexicanum','Oncidium arietinum','Sigmatostalix mexicana']::text[]),
  ('Oncidium poikilostalix','P',5826319,ARRAY['Oncidium poikilostalix','Sigmatostalix poikilostalix']::text[]),
  ('Oncidium stelligerum','Pr',5322118,ARRAY['Oncidium stelligerum','Oncidium stelligerum var. ernestii']::text[]),
  ('Oncidium suttonii','Pr',5542976,ARRAY['Oncidium suttonii','Oncidium macropterum','Oncidium uncia','Ornithidium tonsoniae','Laricorchis tonsoniae']::text[]),
  ('Oncidium tigrinum','A',5322330,ARRAY['Oncidium tigrinum','Odontoglossum celsianum','Odontoglossum tigrinum','Oncidium barkeri','Oncidium ionosmum','Oncidium tigrinum var. albens','Oncidium tigrinum var. elatum','Oncidium tigrinum var. giganteum','Oncidium xunguitigrinum']::text[]),
  ('Oncidium unguiculatum','A',5321937,ARRAY['Oncidium unguiculatum','Odontoglossum ghiesbreghtianum','Oncidium tigrinum var. unguiculatum']::text[]),
  ('Oncidium wentworthianum','Pr',5321933,ARRAY['Oncidium wentworthianum','Oncidium hagsaterianunt']::text[]),
  ('Pelexia congesta','Pr',2817998,ARRAY['Pelexia congesta','Pelexia olivacea subsp. congesta']::text[]),
  ('Phragmipedium exstaminodium','P',NULL,ARRAY['Phragmipedium exstaminodium','Paphiopedilum exstaminodium']::text[]),
  ('Phragmipedium humboldtii','P',2814425,ARRAY['Phragmipedium humboldtii','Cypripedium humboldtii','Phragmipedium popowii','Phragmipedium exstaminodium subsp. warszewiczii','Cypripedium caudatum var. roseum']::text[]),
  ('Physogyne gonzalezii','Pr',2790402,ARRAY['Physogyne gonzalezii','Pseudogoodyera gonzalezii','Spiranthes gonzalezii']::text[]),
  ('Platystele caudatisepala','A',2790724,ARRAY['Platystele caudatisepala','Pleurothallis caudatisepala']::text[]),
  ('Platystele jungermannioides','A',2790646,ARRAY['Platystele jungermannioides','Pleurothallis jungermannioides']::text[]),
  ('Platystele repens','Pr',2790765,ARRAY['Platystele repens','Pleurothallis repens','Pleurothallis hians','Specklinia repens']::text[]),
  ('Platythelys venustula','Pr',9290764,ARRAY['Platythelys venustula','Erythrodes querceticola var. venustula','Erythrodes venustula','Physurus venustulus','Aspidogyne venustula']::text[]),
  ('Plectrophora alata','P',5322629,ARRAY['Plectrophora alata','Trichocentrum alatum']::text[]),
  ('Pleurothallis nelsonii','Pr',2787503,ARRAY['Pleurothallis nelsonii','Pleurothallis microchila']::text[]),
  ('Pleurothallis saccatilabia','Pr',2786303,ARRAY['Pleurothallis saccatilabia','Acronia saccatilabia']::text[]),
  ('Pleurothallopsis ujarrensis','Pr',NULL,ARRAY['Pleurothallopsis ujarrensis','Restrepiopsis ujarensis']::text[]),
  ('Ponthieva campestris','Pr',2784565,ARRAY['Ponthieva campestris','Androchilus campestris','Liparis androchilus','Ponthieva parviflora','Ponthieva racemose var. brittoniae','Ponthieva brittoniae']::text[]),
  ('Prosthechea abbreviata','Pr',2794127,ARRAY['Prosthechea abbreviata','Encyclia abbreviata','Epidendrum abbreviatum','Epidendrum prorepens']::text[]),
  ('Prosthechea citrina','Pr',2794410,ARRAY['Prosthechea citrina','Cattleya citrina','Cattleya karwinskii','Encyclia citrina','Epidendrum citrinum','Euchile citrina','Sobralia citrina']::text[]),
  ('Prosthechea karwinskii','A',7364759,ARRAY['Prosthechea karwinskii','Cattleya karwinskii','Euchile karwinskii']::text[]),
  ('Prosthechea mariae','A',2793976,ARRAY['Prosthechea mariae','Encyclia mariae','Epidendrum mariae','Euchile mariae']::text[]),
  ('Prosthechea neurosa','Pr',2794418,ARRAY['Prosthechea neurosa','Encyclia neurosa','Epidendrum neurosum']::text[]),
  ('Prosthechea vagans','Pr',2794258,ARRAY['Prosthechea vagans','Encyclia vagans','Epidendrum vagans']::text[]),
  ('Prosthechea vitellina','Pr',2794494,ARRAY['Prosthechea vitellina','Encyclia vitellina','Epidendrum vitellinum','Epidendrum vitellinum var. autumnale','Epidendrum vitellinum var. giganteum','Epidendrum vitellinum var. majus','Pseudencyclia vitellina']::text[]),
  ('Pseudogoodyera wrightii','Pr',2790404,ARRAY['Pseudogoodyera wrightii','Goodyera erythrosticta','Goodyera wrightii','Pseudogoodyera pseudogoodyeroides','Spiranthes pseudogoodyeroides']::text[]),
  ('Restrepia trichoglossa','A',2817298,ARRAY['Restrepia trichoglossa','Pleurothallis amesiana','Pleurothallis filamentosa','Pleurothallis subserrata','Restrepia angustilabia','Restrepia angustilabia subsp. subserrata','Restrepia antennifera subsp. leontoglossa','Restrepia brachypus subsp. serrilabia','Restrepia filamentosa','Restrepia lankesteri','Restrepia leontoglossa','Restrepia serrilabia','Restrepia subserrata']::text[]),
  ('Rhynchostele beloglossa','A',9432232,ARRAY['Rhynchostele beloglossa','Amparoa beloglossa','Odontoglossum beloglossum','Rossioglossum beloglossum']::text[]),
  ('Rhynchostele cervantesii','A',2814229,ARRAY['Rhynchostele cervantesii','Cymbiglossum cervantesii','Lemboglossum cervantesii','Odontoglossum cervantesii','Odontoglossum cervantesii var. decorum','Odontoglossum cervantesii var. lilacinum','Odontoglossum cervantesii var. membranaceum','Odontoglossum membranaceum','Oncidium cervantesii']::text[]),
  ('Rhynchostele cordata','A',2814194,ARRAY['Rhynchostele cordata','Cymbiglossum cordatum','Lemboglossum cordatum','Odontoglossum cordatum','Odontoglossum cordatum var. sulphureum','Odontoglossum hookeri','Odontoglossum lueddemannii']::text[]),
  ('Rhynchostele ehrenbergii','A',2814167,ARRAY['Rhynchostele ehrenbergii','Cymbiglossum ehrenbergii','Lemboglossum ehrenbergii','Odontoglossum dawsonianum','Odontoglossum ehrenbergii','Odontoglossum rossii var. ehrenbergii','Oncidium ehrenbergii']::text[]),
  ('Rhynchostele galeottiana','Pr',2814204,ARRAY['Rhynchostele galeottiana','Cymbiglossum galeottianum','Lemboglossum galeottianum','Odontoglossum galeottianum']::text[]),
  ('Rhynchostele londesboroughian a','A',2811053,ARRAY['Rhynchostele londesboroughiana','Odontoglossum londesboroughianum','Odontoglossum londesboroughianum var. punctatissimum']::text[]),
  ('Rhynchostele madrensis','A',2814249,ARRAY['Rhynchostele madrensis','Cymbiglossum madrense','Lemboglossum madrense','Odontoglossum madrense']::text[]),
  ('Rhynchostele majalis','P',2814177,ARRAY['Rhynchostele majalis','Cymbiglossum majale','Lemboglossum majale','Odontoglossum majale','Odontoglossum platycheilum']::text[]),
  ('Rhynchostele pygmaea','Pr',2814207,ARRAY['Rhynchostele pygmaea','Leochilus pygmaeus','Odontoglossum pygmaeum','Oncidium pygmaeum']::text[]),
  ('Rhynchostele rossii','A',2814252,ARRAY['Rhynchostele rossii','Cymbiglossum rossii','Lemboglossum rossii','Odontoglossum coerulescens','Odontoglossum rossii','Odontoglossum rossii var. acuminatum','Odontoglossum rossii var. amesianum','Odontoglossum rossii var. warnerianum','Odontoglossum rubescens','Odontoglossum warnerianu']::text[]),
  ('Rhynchostele uroskinneri','P',2814211,ARRAY['Rhynchostele uroskinneri','Cymbiglossum uroskinneri','Lemboglossum uroskinneri','Odontoglossum uroskinneri']::text[]),
  ('Rodriguezia dressleriana','Pr',5313655,ARRAY['Rodriguezia dressleriana']::text[]),
  ('Rossioglossum grande','P',2812323,ARRAY['Rossioglossum grande','Odontoglossum grande','Odontoglossum grande var. splendens']::text[]),
  ('Rossioglossum insleayi','A',2812313,ARRAY['Rossioglossum insleayi','Odontoglossum insleayi','Odontoglossum insleayi var. leopardinum','Odontoglossum insleayi var. pantherinum','Oncidium insleayi']::text[]),
  ('Rossioglossum splendens','A',2812304,ARRAY['Rossioglossum splendens','Odontoglossum insleayi var. splendens','Odontoglossum splendens']::text[]),
  ('Rossioglossum williamsianum','P',2812309,ARRAY['Rossioglossum williamsianum','Odontoglossum grande var. williamsianum','Odontoglossum williamsianum']::text[]),
  ('Sarcoglottis cerina','Pr',2797088,ARRAY['Sarcoglottis cerina','Pelexia cerina','Spiranthes cerina','Zhukowskia cerina']::text[]),
  ('Schiedeella nagelii','Pr',2849661,ARRAY['Schiedeella nagelii','Spiranthes nagelii']::text[]),
  ('Sobralia lindleyana','Pr',2797423,ARRAY['Sobralia lindleyana']::text[]),
  ('Sobralia mucronata','Pr',2797512,ARRAY['Sobralia mucronata','Sobralia edwardsii']::text[]),
  ('Specklinia digitale','A',2835749,ARRAY['Specklinia digitale','Pleurothallis digitale']::text[]),
  ('Specklinia glandulosa','Pr',2835484,ARRAY['Specklinia glandulosa','Pleurothallis glandulosa','Pleurothallis vittariifolia']::text[]),
  ('Specklinia lateritia','Pr',NULL,ARRAY['Specklinia lateritia','Pleurothallis lateritia']::text[]),
  ('Specklinia spectabilis','Pr',7425978,ARRAY['Specklinia spectabilis','Pleurothallis spectabilis']::text[]),
  ('Spiranthes torta','Pr',2805503,ARRAY['Spiranthes torta','Gyrostachys apiculata','Ibidium quinquelobatum','Ibidium tortile','Neottia quadridentata','Neottia spiralis','Neottia tortilis','Ophrys torta','Satyrium apiculata','Satyrium laxiflora','Satyrium quadridentata','Satyrium quinquelobata','Satyrium swartzii','Spiranthes tortilis','Triorchos spiralis']::text[]),
  ('Stanhopea ecornuta','A',2801658,ARRAY['Stanhopea ecornuta','Stanhopea calceolus']::text[]),
  ('Stanhopea oculata','A',2801541,ARRAY['Stanhopea oculata','Ceratochilus oculatus','Stanhopea bucephalus','Stanhopea guttata','Stanhopea oculata var. barkeriana','Stanhopea oculata var. crocea','Stanhopea oculata var. geniculata','Stanhopea ornatissima']::text[]),
  ('Stanhopea tigrina','A',2801625,ARRAY['Stanhopea tigrina','Epidendrum fragrantissimum','Stanhopea expansa','Stanhopea tigrina var. speciosa','Stanhopea tigrina var. atrata']::text[]),
  ('Stelis chihobensis','Pr',5309377,ARRAY['Stelis chihobensis']::text[]),
  ('Stelis cobanensis','Pr',5309491,ARRAY['Stelis cobanensis','Pleurothallis liebmanniana']::text[]),
  ('Stelis deregularis','Pr',5309786,ARRAY['Stelis deregularis','Pleurothallis deregularis']::text[]),
  ('Stelis nigriflora','Pr',5309048,ARRAY['Stelis nigriflora','Pleurothallis nigriflora']::text[]),
  ('Telipogon amoanus','A',9146983,ARRAY['Telipogon amoanus']::text[]),
  ('Telipogon helleri','P',2790841,ARRAY['Telipogon helleri','Dipterostele helleri','Stellilabium helleri']::text[]),
  ('Teuscheria pickiana','Pr',2817694,ARRAY['Teuscheria pickiana','Bifrenaria pickiana','Xylobium pickianum']::text[]),
  ('Trichocentrum flavovirens','Pr',2846410,ARRAY['Trichocentrum flavovirens','Lophiaris flavovirens','Oncidium flavovirens']::text[]),
  ('Trichocentrum hoegei','Pr',2846417,ARRAY['Trichocentrum hoegei']::text[]),
  ('Trichocentrum stramineum','A',2846386,ARRAY['Trichocentrum stramineum','Lophiaris straminea','Oncidium arietinum','Oncidium colombae','Oncidium columbiae','Oncidium saltator','Oncidium stramineum']::text[]),
  ('Trichopilia galeottiana','P',2790572,ARRAY['Trichopilia galeottiana','Trichopilia picta']::text[]),
  ('Trichopilia subulata','Pr',2790559,ARRAY['Trichopilia subulata','Cymbidium subulatum','Epidendrum subulatum','Leucohyle subulata','Leucohyle warscewiczii','Trichopilia hymenantha','Trichopilia jamaicensis']::text[]),
  ('Trichosalpinx cedralensis','Pr',2791777,ARRAY['Trichosalpinx cedralensis','Pleurothallis cedralensis']::text[]),
  ('Vanilla planifolia','Pr',2803398,ARRAY['Vanilla planifolia','Myrobroma fragrans','Notylia planifolia','Notylia sylvestris','Vanilla fragrans']::text[]),
  ('Warrea costaricensis','A',2842601,ARRAY['Warrea costaricensis']::text[]),
  ('Castilleja mcvaughii','Pr',3736681,ARRAY['Castilleja mcvaughii']::text[]),
  ('Castilleja tolucensis','A',3734635,ARRAY['Castilleja tolucensis']::text[]),
  ('Cordylanthus maritimus','A',NULL,ARRAY['Cordylanthus maritimus']::text[]),
  ('Pedicularis glabra','Pr',3723864,ARRAY['Pedicularis glabra']::text[]),
  ('Phyllanthus fluitans','Pr',5381811,ARRAY['Phyllanthus fluitans','Diasperus fluitans']::text[]),
  ('Plantago tolucensis','A',4156327,ARRAY['Plantago tolucensis']::text[]),
  ('Agrostis novogaliciana','Pr',4119213,ARRAY['Agrostis novogaliciana']::text[]),
  ('Calamagrostis eriantha','A',12264877,ARRAY['Calamagrostis eriantha','Arundo eriantha','Calamagrostis schiedeana','Deyeuxia eriantha','Deyeuxia schiedeana','Peyritschia eriantha']::text[]),
  ('Digitaria paniculata','Pr',5675407,ARRAY['Digitaria paniculata']::text[]),
  ('Guadua longifolia','P',4154836,ARRAY['Guadua longifolia','Arthrostylidium longifolium','Arthrostylidium spinosum','Arundinaria longifolia','Bambusa longifolia','Bambusa swalleniana','Guadua spinosa']::text[]),
  ('Muhlenbergia jaliscana','Pr',4108393,ARRAY['Muhlenbergia jaliscana']::text[]),
  ('Olmeca recta','P',4112441,ARRAY['Olmeca recta']::text[]),
  ('Olmeca reflexa','P',4145666,ARRAY['Olmeca reflexa']::text[]),
  ('Orcuttia californica','P',2702926,ARRAY['Orcuttia californica','Orcuttia californica var. californica']::text[]),
  ('Otatea glauca','P',4108438,ARRAY['Otatea glauca']::text[]),
  ('Triniochloa laxa','P',4118663,ARRAY['Triniochloa laxa']::text[]),
  ('Triniochloa micrantha','P',4118652,ARRAY['Triniochloa micrantha','Avena micrantha']::text[]),
  ('Tripsacum maizar','A',4115333,ARRAY['Tripsacum maizar']::text[]),
  ('Tripsacum zopilotense','Pr',4115199,ARRAY['Tripsacum zopilotense']::text[]),
  ('Zea diploperennis','A',5290048,ARRAY['Zea diploperennis','Zea mexicana subsp. luxurians']::text[]),
  ('Zea perennis','P',5290054,ARRAY['Zea perennis','Euchlaena perennis']::text[]),
  ('Marathrum modestum','Pr',NULL,ARRAY['Marathrum modestum','Marathrum minutiflorum']::text[]),
  ('Marathrum rubrum','Pr',NULL,ARRAY['Marathrum rubrum']::text[]),
  ('Oserya coulteriana','Pr',8211941,ARRAY['Oserya coulteriana','Noveloa coulteriana']::text[]),
  ('Oserya longifolia','P',7697791,ARRAY['Oserya longifolia','Noveloa longifolia']::text[]),
  ('Podostemum ricciiforme','Pr',NULL,ARRAY['Podostemum ricciiforme']::text[]),
  ('Vanroyenella plumosa','Pr',7811578,ARRAY['Vanroyenella plumosa','Marathrum plumosum']::text[]),
  ('Navarretia fossalis','P',2927688,ARRAY['Navarretia fossalis']::text[]),
  ('Rumex orthoneurus','A',2888949,ARRAY['Rumex orthoneurus','Rumex densiflorus subsp. orthoneurus']::text[]),
  ('Eichhornia azurea','P',7494501,ARRAY['Eichhornia azurea','Eichhornia aquatica','Piaropus azureus','Pontederia aquatica','Pontederia azurea']::text[]),
  ('Eichhornia heterosperma','P',10977861,ARRAY['Eichhornia heterosperma','Eichhornia venezuelensis','Pontederia heterosperma']::text[]),
  ('Eichhornia paniculata','P',2765966,ARRAY['Eichhornia paniculata','Eichhornia martiana','Eichhornia martiusiana','Pontederia martiusiana','Pontederia paniculata']::text[]),
  ('Eurystemon mexicanum','P',NULL,ARRAY['Eurystemon mexicanum','Heteranthera mexicana']::text[]),
  ('Heteranthera oblongifolia','P',2766139,ARRAY['Heteranthera oblongifolia','Heteranthera hydrocleifolia','Heteranthera limosa var. oblongifolia']::text[]),
  ('Heteranthera seubertiana','P',2766142,ARRAY['Heteranthera seubertiana','Eichhornia graminea','Hydrothrix barrosoana','Schollera seubertiana']::text[]),
  ('Heteranthera spicata','E',2766163,ARRAY['Heteranthera spicata','Schollera spicata']::text[]),
  ('Pontederia rotundifolia','Pr',2766055,ARRAY['Pontederia rotundifolia','Pontederia brasiliensis','Pontederia cordifolia','Pontederia eriantha','Reussia grazielae','Reussia rotundifolia','Unisema orbiculata']::text[]),
  ('Potamogeton amplifolius','P',5301159,ARRAY['Potamogeton amplifolius','Potamogeton amplifolius f. amphibius','Potamogeton amplifolius f. homophyllus','Potamogeton amplifolius var. ovalifolius']::text[]),
  ('Potamogeton natans','Pr',5301147,ARRAY['Potamogeton natans','Spirillus natans']::text[]),
  ('Potamogeton praelongus','P',5301213,ARRAY['Potamogeton praelongus','Spirillus praelongus']::text[]),
  ('Rhizophora mangle','A',3086528,ARRAY['Rhizophora mangle','Rhizophora americana','Rhizophora mangle var. samoensis','Rhizophora samoensis']::text[]),
  ('Balmea stormae','Pr',2912895,ARRAY['Balmea stormae']::text[]),
  ('Bouvardia capitata','Pr',2910277,ARRAY['Bouvardia capitata']::text[]),
  ('Bouvardia dictyoneura','Pr',2910211,ARRAY['Bouvardia dictyoneura','Bouvardia matudae','Bouvardia matudai','Bouvardia pachecoana','Bouvardia venosissima']::text[]),
  ('Bouvardia erecta','A',2910217,ARRAY['Bouvardia erecta','Bouvardia flos- joannis','Bouvardia flos-joannis var. latifolia','Hedyotis spinescens']::text[]),
  ('Bouvardia langlassei','Pr',2910267,ARRAY['Bouvardia langlassei']::text[]),
  ('Bouvardia loeseneriana','Pr',2910309,ARRAY['Bouvardia loeseneriana','Bouvardia hintonii']::text[]),
  ('Bouvardia rosei','Pr',2910251,ARRAY['Bouvardia rosei']::text[]),
  ('Bouvardia xylosteoides','Pr',2910311,ARRAY['Bouvardia xylosteoides','Bouvardia villosa']::text[]),
  ('Crusea coronata','Pr',5334574,ARRAY['Crusea coronata']::text[]),
  ('Crusea hispida var. grandiflora','Pr',5334562,ARRAY['Crusea hispida var. grandiflora','Crusea grandiflora','Crusea hispida subsp. grandiflora']::text[]),
  ('Crusea lucida','Pr',5334578,ARRAY['Crusea lucida','Crusea gentryi']::text[]),
  ('Galium carmenicola','Pr',2913826,ARRAY['Galium carmenicola']::text[]),
  ('Galium carterae','Pr',2913682,ARRAY['Galium carterae']::text[]),
  ('Galium moranii','Pr',2914597,ARRAY['Galium moranii','Galium moranii subsp. moranii']::text[]),
  ('Galium pilosum','A',2913935,ARRAY['Galium pilosum','Galium walteri','Galium puncticulosum','Galium punctatum','Galium pilosum var. puncticulosum','Galium purpureum']::text[]),
  ('Hamelia rovirosae','Pr',2902091,ARRAY['Hamelia rovirosae','Hamelia purpurascens']::text[]),
  ('Hoffmannia psychotriifolia','Pr',5335463,ARRAY['Hoffmannia psychotriifolia','Higginsia psychotriaefolia','Hoffmannia chiapensis','Hoffmannia panamensis']::text[]),
  ('Omiltemia longipes','Pr',2917732,ARRAY['Omiltemia longipes']::text[]),
  ('Pinarophyllon flavum','Pr',2909792,ARRAY['Pinarophyllon flavum']::text[]),
  ('Pseudomiltemia filipes','Pr',NULL,ARRAY['Pseudomiltemia filipes','Omiltemia filisepala']::text[]),
  ('Populus guzmanantlensis','Pr',3804340,ARRAY['Populus guzmanantlensis']::text[]),
  ('Populus simaroa','Pr',3805436,ARRAY['Populus simaroa']::text[]),
  ('Acer negundo var. mexicanum','Pr',3768490,ARRAY['Acer negundo var. mexicanum','Acer serratum']::text[]),
  ('Acer saccharum subsp. skutchii','P',NULL,ARRAY['Acer saccharum subsp. skutchii','Acer skutchii']::text[]),
  ('Sideroxylon capiri','A',2887255,ARRAY['Sideroxylon capiri','Achras capiri','Lucuma capiri','Mastichodendron capiri']::text[]),
  ('Sideroxylon cartilagineum','P',2886949,ARRAY['Sideroxylon cartilagineum','Bumelia cartilaginea']::text[]),
  ('Picrasma mexicana','P',3708920,ARRAY['Picrasma mexicana']::text[]),
  ('Symplocos austromexicana','Pr',3643096,ARRAY['Symplocos austromexicana']::text[]),
  ('Symplocos coccinea','Pr',3643072,ARRAY['Symplocos coccinea','Alstonia ciliata','Hypopogon brevipes','Symplocos benthamii','Symplocos brevipes']::text[]),
  ('Symplocos excelsa','Pr',3644094,ARRAY['Symplocos excelsa']::text[]),
  ('Symplocos sousae','Pr',3643552,ARRAY['Symplocos sousae']::text[]),
  ('Lacandonia schismatica','Pr',2861430,ARRAY['Lacandonia schismatica']::text[]),
  ('Sparganium americanum','P',2702311,ARRAY['Sparganium americanum','Sparganium americanum var. typicum']::text[]),
  ('Sparganium eurycarpum','P',2702394,ARRAY['Sparganium eurycarpum','Sparganium californicum','Sparganium erectum subsp. stoloniferum','Sparganium eurycarpum subsp. eurycarpum']::text[]),
  ('Phyllospadix scouleri','A',2863958,ARRAY['Phyllospadix scouleri']::text[]),
  ('Phyllospadix torreyi','Pr',2863954,ARRAY['Phyllospadix torreyi']::text[]),
  ('Zostera marina','Pr',2863967,ARRAY['Zostera marina','Zostera marina var. angustifolia','Zostera marina var. atam','Zostera marina subsp. hornemanniana','Zostera marina var. izembekensis','Zostera marina f. latifolia','Zostera marina var. latifolia','Zostera marina var. marina','Zostera marina var. phillipsii','Zostera marina var. stenophylla','Zostera marina f. sulcatifolia']::text[]),
  ('Guaiacum coulteri','A',7122516,ARRAY['Guaiacum coulteri','Guaiacum parvifolium','Guaiacum planchonii']::text[]),
  ('Guaiacum sanctum','A',3189908,ARRAY['Guaiacum sanctum','Guaiacum guatemalense','Guaiacum multijugum','Guaiacum parvifolium','Guaiacum sloanei','Guaiacum verticale']::text[]),
  ('Acropora cervicornis','Pr',5184681,ARRAY['Acropora cervicornis','Madrepora cervicornis']::text[]),
  ('Acropora palmata','Pr',5184657,ARRAY['Acropora palmata','Madrepora palmata']::text[]),
  ('Antipathes caribbeana','A',2258240,ARRAY['Antipathes caribbeana']::text[]),
  ('Antipathes galapagensis','A',2258231,ARRAY['Antipathes galapagensis']::text[]),
  ('Orbicella annularis','A',7617481,ARRAY['Orbicella annularis','Astrea annularis','Heliastrea annularis','Madrepora annularis','Montastrea annularis','Montastraea annularis']::text[]),
  ('Orbicella faveolata','A',8279523,ARRAY['Orbicella faveolata','Montastraea faveolata']::text[]),
  ('Plumapathes pennacea','A',2258471,ARRAY['Plumapathes pennacea','Antipathes pennacea']::text[]),
  ('Pocillopora inflata','A',2259466,ARRAY['Pocillopora inflata']::text[]),
  ('Porites sverdrupi','P',5184774,ARRAY['Porites sverdrupi']::text[]),
  ('Plexaura homomalla','Pr',2261367,ARRAY['Plexaura homomalla','Gorgonia homomalla']::text[]),
  ('Plexaurella dichotoma','Pr',2260927,ARRAY['Plexaurella dichotoma','Gorgonia dichotoma']::text[]),
  ('Potamalpheops stygicola','P',6456312,ARRAY['Potamalpheops stygicola','Alpheopsis stygicola']::text[]),
  ('Typhlatya campecheae','P',4309721,ARRAY['Typhlatya campecheae']::text[]),
  ('Typhlatya mitchelli','A',4309724,ARRAY['Typhlatya mitchelli']::text[]),
  ('Typhlatya pearsei','A',4309720,ARRAY['Typhlatya pearsei']::text[]),
  ('Procambarus (Girardiella) regiomontanus','P',2227226,ARRAY['Procambarus regiomontanus']::text[]),
  ('Creaseriella anops','A',2213008,ARRAY['Creaseriella anops','Cirolana anops']::text[]),
  ('Ankylocythere barbouri','A',NULL,ARRAY['Ankylocythere barbouri']::text[]),
  ('Spelaeomysis quinterensis','A',2221396,ARRAY['Spelaeomysis quinterensis','Typhlolepidomysis quinterensis']::text[]),
  ('Antromysis cenotensis','A',2221368,ARRAY['Antromysis cenotensis','Antromysis (Antromysis) cenotensis']::text[]),
  ('Creaseria morleyi','A',5863194,ARRAY['Creaseria morleyi','Palaemon morleyi']::text[]),
  ('Macrobrachium acherontium','P',2224784,ARRAY['Macrobrachium acherontium']::text[]),
  ('Macrobrachium villalobosi','A',2224821,ARRAY['Macrobrachium villalobosi']::text[]),
  ('Neopalaemon nahuatlus','P',5863202,ARRAY['Neopalaemon nahuatlus']::text[]),
  ('Troglomexicanus perezfarfanteae','P',6457299,ARRAY['Troglomexicanus perezfarfanteae','Troglomexicanus perezfarfantae','Troglocubanus perezfarfanteae','Troglocubanus perezfarfantae']::text[]),
  ('Pseudothelphusa dugesi','P',5971403,ARRAY['Pseudothelphusa dugesi']::text[]),
  ('Typhlopseudothel phusa mocinoi','P',5791331,ARRAY['Typhlopseudothelphusa mocinoi']::text[]),
  ('Xibalbanus tulumensis','P',8405827,ARRAY['Xibalbanus tulumensis','Speleonectes tulumensis']::text[]),
  ('Brachypelma albiceps','A',2153424,ARRAY['Brachypelma albiceps','Brachypelma ruhnaui']::text[]),
  ('Brachypelma auratum','A',2153441,ARRAY['Brachypelma auratum']::text[]),
  ('Brachypelma boehmei','A',2153425,ARRAY['Brachypelma boehmei']::text[]),
  ('Brachypelma emilia','A',2153435,ARRAY['Brachypelma emilia']::text[]),
  ('Brachypelma hamorii','A',2153428,ARRAY['Brachypelma hamorii']::text[]),
  ('Brachypelma smithi','A',2153432,ARRAY['Brachypelma smithi']::text[]),
  ('Psalmopoeus victori','A',7684042,ARRAY['Psalmopoeus victori']::text[]),
  ('Limulus polyphemus','P',1010610,ARRAY['Limulus polyphemus']::text[]),
  ('Danaus plexippus','Pr',5133088,ARRAY['Danaus plexippus']::text[]),
  ('Pterourus esperanza','A',1937695,ARRAY['Pterourus esperanza','Papilio esperanza']::text[]),
  ('Rothschildia cincta subsp. cincta Poblaciones de los estados de B.C.S., Son., Sin. y Nay.','A',NULL,ARRAY[]::text[]),
  ('Chrysina alphabarrerai','P',6723331,ARRAY['Chrysina alphabarrerai','Plusiotis alphabarrerai']::text[]),
  ('Megasoma lecontei','A',4995250,ARRAY['Megasoma lecontei']::text[]),
  ('Onthophagus vespertilio','E',1090074,ARRAY['Onthophagus vespertilio']::text[]),
  ('Paragnorimus velutinus','P',1078354,ARRAY['Paragnorimus velutinus','Paragnorimus flohri']::text[]),
  ('Plesiosternus punctatus','A',5991414,ARRAY['Plesiosternus punctatus']::text[]),
  ('Brennania belkini','P',5713740,ARRAY['Brennania belkini']::text[]),
  ('Crucibulum (Crucibulum) scutellatum','Pr',5192760,ARRAY['Crucibulum scutellatum','Patella scutellata']::text[]),
  ('Polymesoda caroliniana','Pr',2286731,ARRAY['Polymesoda caroliniana','Cyclas caroliniana']::text[]),
  ('Coahuilix hubbsi','P',5784308,ARRAY['Coahuilix hubbsi']::text[]),
  ('Cochliopina milleri','P',5784272,ARRAY['Cochliopina milleri']::text[]),
  ('Juturnia coahuilae','P',7921448,ARRAY['Juturnia coahuilae','Durangonella coahuilae']::text[]),
  ('Mexipyrgus carranzae','P',7877758,ARRAY['Mexipyrgus carranzae','Mexipyrgus churinceanus','Mexipyrgus escobedae','Mexipyrgus lugoi','Mexipyrgus multilineatus','Mexipyrgus mojarralis']::text[]),
  ('Mexithauma quadripaludium','P',7486529,ARRAY['Mexithauma quadripaludium']::text[]),
  ('Paludiscala caramba','P',5784417,ARRAY['Paludiscala caramba']::text[]),
  ('Pyrgulopsis minkleyi','P',NULL,ARRAY['Pyrgulopsis minkleyi','Nymphophilus minkleyi']::text[]),
  ('Isognomon alatus','Pr',2285359,ARRAY['Isognomon alatus','Ostrea alatus']::text[]),
  ('Plicopurpura pansa','Pr',NULL,ARRAY['Plicopurpura pansa','Purpura pansa']::text[]),
  ('Scutellastra mexicana','Pr',5858011,ARRAY['Scutellastra mexicana','Ancistromesus mexicanus','Patella mexicana']::text[]),
  ('Pinctada mazatlanica','Pr',4592301,ARRAY['Pinctada mazatlanica','Meleagrina mazatlanica']::text[]),
  ('Spondylus limbatus','Pr',5729641,ARRAY['Spondylus limbatus','Spondylus calcifer','Spondylus smithi','Spondylus punicus']::text[]),
  ('Cyrtonaias tampicoensis subsp. tecomatensis','P',NULL,ARRAY['Cyrtonaias tampicoensis subsp. tecomatensis']::text[]),
  ('Megalonaias nickliniana','P',8005536,ARRAY['Megalonaias nickliniana','Unio nicklinianus']::text[]),
  ('Tivela (Pachydesma) stultorum','Pr',2287789,ARRAY['Tivela stultorum','Donax stultorum','Cytherea (Trigonella) crassatelloides','Cytherea dubia','Cytherea intermedia','Cytherea solidissima','Cytherea virginea','Tivela scarificata']::text[]),
  ('Holothuria (Halodeima) inornata','P',5842673,ARRAY['Holothuria inornata']::text[]),
  ('Isostichopus fuscus','A',5842682,ARRAY['Isostichopus fuscus','Stichopus fuscus']::text[]),
  ('Acipenser oxyrinchus','E',4287132,ARRAY['Acipenser oxyrinchus']::text[]),
  ('Potamarius nelsoni','Pr',2345045,ARRAY['Potamarius nelsoni','Arius nelson','Conorhynchos nelsoni']::text[]),
  ('Chirostoma bartoni','P',2412466,ARRAY['Chirostoma bartoni','Menidia bartoni']::text[]),
  ('Chirostoma charari','P',2412475,ARRAY['Chirostoma charari','Eslopsarum bartoni','Eslopsarum bartoni charari','Menidia charari']::text[]),
  ('Chirostoma labarcae','A',2412437,ARRAY['Chirostoma labarcae','Menidia labarcae']::text[]),
  ('Chirostoma promelas','A',2412479,ARRAY['Chirostoma promelas','Menidia promelas']::text[]),
  ('Chirostoma riojai','P',2412448,ARRAY['Chirostoma riojai','Menidia riojai']::text[]),
  ('Leuresthes sardina','P',2412213,ARRAY['Leuresthes sardina','Aatherina sardina','Menidia sardina','Menidia clara','Hubbsiella sardina']::text[]),
  ('Menidia colei','A',2412302,ARRAY['Menidia colei']::text[]),
  ('Poblana alchichica','A',2412276,ARRAY['Poblana alchichica','Menidia alchichica']::text[]),
  ('Poblana ferdebueni','A',2412274,ARRAY['Poblana ferdebueni','Menidia ferdebueni']::text[]),
  ('Poblana letholepis','A',2412275,ARRAY['Poblana letholepis','Menidia letholepis']::text[]),
  ('Poblana squamata','A',2412277,ARRAY['Poblana squamata','Poblana alchichica squamata']::text[]),
  ('Typhliasina pearsei','P',2346208,ARRAY['Typhliasina pearsei','Ogilbia pearsei','Typhlias pearsei']::text[]),
  ('Carpiodes carpio','A',2358948,ARRAY['Carpiodes carpio','Carpiodes damalis','Carpiodes elongatus','Carpiodes grayi','Carpiodes microstomus','Catostomus carpio']::text[]),
  ('Catostomus bernardini','Pr',2359039,ARRAY['Catostomus bernardini','Catostomus conchos','Catostomus sonorensis']::text[]),
  ('Catostomus cahita','A',2359041,ARRAY['Catostomus cahita']::text[]),
  ('Catostomus insignis','P',2359042,ARRAY['Catostomus insignis','Catostomus gila']::text[]),
  ('Catostomus leopoldi','Pr',2359056,ARRAY['Catostomus leopoldi']::text[]),
  ('Catostomus nebuliferus','A',2359046,ARRAY['Catostomus nebuliferus']::text[]),
  ('Catostomus plebeius','A',2359044,ARRAY['Catostomus plebeius','Catostomus generosus','Catostomus guzmaniensis']::text[]),
  ('Catostomus wigginsi','A',2359033,ARRAY['Catostomus wigginsi']::text[]),
  ('Cycleptus elongatus','Pr',2359101,ARRAY['Cycleptus elongatus','Catostomus elongatus']::text[]),
  ('Ictiobus bubalus','A',2359075,ARRAY['Ictiobus bubalus','Carpiodes taurus','Carpiodes tumidus','Carpiodes urus','Catostomus bubalus','Ichthyobus cyanellus','Ichthyobus ischyrus']::text[]),
  ('Ictiobus niger','A',2359079,ARRAY['Ictiobus niger','Amblodon niger','Bubalichthys bonasus']::text[]),
  ('Moxostoma congestum','A',2358988,ARRAY['Moxostoma congestum','Catostomus congestus','Moxostoma campbelli','Scartomyzon congestus']::text[]),
  ('Xyrauchen texanus','P',2359095,ARRAY['Xyrauchen texanus','Catostomus texanus','Moxostoma texanum']::text[]),
  ('Cetorhinus maximus','A',2420726,ARRAY['Cetorhinus maximus','Cetorhinus blainvillei','Cetorhinus normani','Halsydrus pontoppidiani','Polyprosopus macer','Selachus pennantii','Squalus cetaceus','Squalus elephas','Squalus gunnerianus','Squalus homianus','Squalus isodus','Squalus maximus','Squalus pelegrinus','Squalus rashleighanus','Squalus rostratus','Tetroras maccoyi']::text[]),
  ('Chiapaheros grammodes','Pr',9535261,ARRAY['Chiapaheros grammodes','Cichlasoma grammodes']::text[]),
  ('Chuco intermedium','Pr',5852846,ARRAY['Chuco intermedium','Acara rectangularis','Cichlasoma intermedium','Heros angulifer','Heros intermedius','Theraps intermedius','Vieja intermedia']::text[]),
  ('Herichthys bartoni','P',7526353,ARRAY['Herichthys bartoni','Acara bartoni','Cichlasoma bartoni','Nosferatu bartoni']::text[]),
  ('Herichthys labridens','A',7957310,ARRAY['Herichthys labridens','Cichlasoma labridens','Heros labridens','Nosferatu labridens']::text[]),
  ('Herichthys minckleyi','P',2373142,ARRAY['Herichthys minckleyi','Cichlasoma minckleyi']::text[]),
  ('Herichthys steindachneri','P',8299451,ARRAY['Herichthys steindachneri','Cichlasoma steindachneri','Nosferatu steindachneri']::text[]),
  ('Thorichthys socolofi','A',2370902,ARRAY['Thorichthys socolofi','Cichlasoma socolofi']::text[]),
  ('Vieja hartwegi','A',2372031,ARRAY['Vieja hartwegi','Cichlasoma hartwegi','Paraneetroplus hartwegi']::text[]),
  ('Agosia chrysogaster','A',2359113,ARRAY['Agosia chrysogaster','Hyborhynchus siderius','Rhinichthys chrysogaster']::text[]),
  ('Algansea aphanea','P',2367253,ARRAY['Algansea aphanea']::text[]),
  ('Algansea avia','A',2367257,ARRAY['Algansea avia','Algansea monticola avia']::text[]),
  ('Algansea barbata','P',2367250,ARRAY['Algansea barbata']::text[]),
  ('Algansea popoche','P',2367251,ARRAY['Algansea popoche','Xystrosus popoche']::text[]),
  ('Codoma ornata','A',2359285,ARRAY['Codoma ornata','Cyprinella ornata','Notropis ornatus']::text[]),
  ('Cyprinella alvarezdelvillari','P',5207635,ARRAY['Cyprinella alvarezdelvillari']::text[]),
  ('Cyprinella bocagrande','P',5207688,ARRAY['Cyprinella bocagrande','Notropis bocagrande']::text[]),
  ('Cyprinella formosa','A',5207648,ARRAY['Cyprinella formosa','Moniana formosa','Notropis mearnsi','Notropis santamariae']::text[]),
  ('Cyprinella garmani','A',5207643,ARRAY['Cyprinella garmani','Cyprinella rubripinna','Notropis garmani','Notropis lutrensis']::text[]),
  ('Cyprinella lutrensis','A',5207666,ARRAY['Cyprinella lutrensis','Cyprinella beckwithi','Cyprinella billingsiana','Cyprinella forbesi','Cyprinella gunnisoni','Cyprinella suavis','Cyprinella umbrosa','Hypsolepis iris','Leuciscus bubalinus','Leuciscus lutrensis','Moniana complanata','Moniana couchi','Moniana gibbosa','Moniana frigida','Moniana jugalis','Moniana laetabilis','Moniana leonina','Moniana pulchella','Nototropis forlonensis']::text[]),
  ('Cyprinella panarcys','P',5207646,ARRAY['Cyprinella panarcys','Notropis panarcys']::text[]),
  ('Cyprinella proserpina','A',5207663,ARRAY['Cyprinella proserpina','Moniana aurata','Moniana proserpina','Notropis proserpinus']::text[]),
  ('Cyprinella rutila','A',5207685,ARRAY['Cyprinella rutila','Cliola montiregis','Moniana gracilis','Moniana rutila','Notropis rutilus']::text[]),
  ('Cyprinella xanthicara','P',5207659,ARRAY['Cyprinella xanthicara','Notropis xanthicara']::text[]),
  ('Dionda diaboli','P',2365630,ARRAY['Dionda diaboli']::text[]),
  ('Dionda episcopa','P',2365635,ARRAY['Dionda episcopa','Dionda papalis','Hybognathus nigrotaeniata']::text[]),
  ('Dionda melanops','P',2365631,ARRAY['Dionda melanops','Dionda couchi','Hybognathus civilis','Hybognathus punctifer']::text[]),
  ('Gila conspersa','A',2360084,ARRAY['Gila conspersa']::text[]),
  ('Gila ditaenia','A',2360083,ARRAY['Gila ditaenia']::text[]),
  ('Gila elegans','E',2360109,ARRAY['Gila elegans','Gila emoryi']::text[]),
  ('Gila intermedia','P',2360136,ARRAY['Gila intermedia','Gila gibbosa','Squalius lemmoni','Tigoma intermedia']::text[]),
  ('Gila modesta','P',2360126,ARRAY['Gila modesta','Cheonda modesta']::text[]),
  ('Gila nigrescens','A',2360076,ARRAY['Gila nigrescens','Gila pulchella','Tigoma nigrescens']::text[]),
  ('Gila purpurea','P',2360079,ARRAY['Gila purpurea','Tigoma purpurea']::text[]),
  ('Gila robusta','A',2360128,ARRAY['Gila robusta','Gila affinis','Gila gracilis','Gila grahamii','Gila jordani','Gila nacrea','Leuciscus zunnensis','Ptychocheilus vorax']::text[]),
  ('Hybognathus amarus','E',2364398,ARRAY['Hybognathus amarus','Algoma amara','Algoma fluviatilis']::text[]),
  ('Macrhybopsis aestivalis','A',2362048,ARRAY['Macrhybopsis aestivalis','Extrarius aestivalis','Gobio aestivalis','Hybopsis aestivalis']::text[]),
  ('Notropis aguirrepequenoi','Pr',2362299,ARRAY['Notropis aguirrepequenoi']::text[]),
  ('Notropis amabilis','A',2362227,ARRAY['Notropis amabilis','Alburnus amabilis','Alburnus socius','Cyprinella luxiloides','Cyprinella macrostoma','Notropis swaini']::text[]),
  ('Notropis amecae','E',2362336,ARRAY['Notropis amecae','Hybopsis amecae']::text[]),
  ('Notropis aulidion','Pr',2362341,ARRAY['Notropis aulidion','Hybopsis aulidion']::text[]),
  ('Notropis boucardi','A',2362256,ARRAY['Notropis boucardi','Graodus nigrotaeniatus','Hybopsis boucardi','Leuciscus boucardi']::text[]),
  ('Notropis braytoni','A',2362194,ARRAY['Notropis braytoni','Moniana nitida','Notropis robustus']::text[]),
  ('Notropis chihuahua','A',2362238,ARRAY['Notropis chihuahua']::text[]),
  ('Notropis cumingii','A',2362295,ARRAY['Notropis cumingii','Ceratichthys cumingii','Hybopsis cumingii']::text[]),
  ('Notropis jemezanus','A',2362309,ARRAY['Notropis jemezanus','Alburnellus jemezanus','Notropis santarosaliae']::text[]),
  ('Notropis moralesi','Pr',2362294,ARRAY['Notropis moralesi','Hybopsis moralesi']::text[]),
  ('Notropis orca','E',2362182,ARRAY['Notropis orca']::text[]),
  ('Notropis saladonis','P',2362147,ARRAY['Notropis saladonis']::text[]),
  ('Notropis simus','E',2362282,ARRAY['Notropis simus','Alburnellus simus','Notropis simus peconensis']::text[]),
  ('Ptychocheilus lucius','E',5205692,ARRAY['Ptychocheilus lucius']::text[]),
  ('Rhinichthys cobitis','E',2359827,ARRAY['Rhinichthys cobitis','Tiaroga cobitis']::text[]),
  ('Rhinichthys osculus','E',2359791,ARRAY['Rhinichthys osculus','Agosia adobe','Agosia klamathensis','Agosia novemradiata','Agosia robusta','Agosia yarrowi','Apocope carringtonii','Apocope couesii','Apocope vulnerata','Argyreus notabilis','Argyreus nubilus','Argyreus osculus','Ceratichthys ventricosus','Rhinichthys henshavii','Rhinichthys lariversi','Rhinichthys nevadensis','Tigoma rhinichthyoides']::text[]),
  ('Stypodon signifer','P',2360144,ARRAY['Stypodon signifer']::text[]),
  ('Tampichthys dichroma','A',NULL,ARRAY['Tampichthys dichroma','Dionda dichroma','Dionda dichromus','Tampichthys dichromus']::text[]),
  ('Tampichthys mandibularis','P',2359856,ARRAY['Tampichthys mandibularis','Dionda mandibularis']::text[]),
  ('Cualac tessellatus','P',2348154,ARRAY['Cualac tessellatus']::text[]),
  ('Cyprinodon alvarezi','E',2347879,ARRAY['Cyprinodon alvarezi']::text[]),
  ('Cyprinodon atrorus','A',2347907,ARRAY['Cyprinodon atrorus']::text[]),
  ('Cyprinodon beltrani','A',2347881,ARRAY['Cyprinodon beltrani']::text[]),
  ('Cyprinodon bifasciatus','A',2347928,ARRAY['Cyprinodon bifasciatus']::text[]),
  ('Cyprinodon bobmilleri','A',2347920,ARRAY['Cyprinodon bobmilleri']::text[]),
  ('Cyprinodon ceciliae','P',2347904,ARRAY['Cyprinodon ceciliae']::text[]),
  ('Cyprinodon esconditus','P',2347901,ARRAY['Cyprinodon esconditus']::text[]),
  ('Cyprinodon eximius','A',2347914,ARRAY['Cyprinodon eximius']::text[]),
  ('Cyprinodon fontinalis','P',2347882,ARRAY['Cyprinodon fontinalis']::text[]),
  ('Cyprinodon inmemoriam','E',2347880,ARRAY['Cyprinodon inmemoriam']::text[]),
  ('Cyprinodon julimes','P',5962355,ARRAY['Cyprinodon julimes']::text[]),
  ('Cyprinodon labiosus','P',2347929,ARRAY['Cyprinodon labiosus']::text[]),
  ('Cyprinodon longidorsalis','P',2347890,ARRAY['Cyprinodon longidorsalis']::text[]),
  ('Cyprinodon macrolepis','P',2347889,ARRAY['Cyprinodon macrolepis']::text[]),
  ('Cyprinodon macularius','P',2347892,ARRAY['Cyprinodon macularius']::text[]),
  ('Cyprinodon maya','P',2347931,ARRAY['Cyprinodon maya']::text[]),
  ('Cyprinodon meeki','P',2347915,ARRAY['Cyprinodon meeki']::text[]),
  ('Cyprinodon nazas','A',2347919,ARRAY['Cyprinodon nazas']::text[]),
  ('Cyprinodon pachycephalus','P',2347916,ARRAY['Cyprinodon pachycephalus']::text[]),
  ('Cyprinodon simus','P',2347900,ARRAY['Cyprinodon simus']::text[]),
  ('Cyprinodon suavium','P',2347923,ARRAY['Cyprinodon suavium']::text[]),
  ('Cyprinodon verecundus','P',2347873,ARRAY['Cyprinodon verecundus']::text[]),
  ('Cyprinodon veronicae','P',2347891,ARRAY['Cyprinodon veronicae']::text[]),
  ('Megupsilon aporus','E',2348157,ARRAY['Megupsilon aporus']::text[]),
  ('Prognathodes falcifer','Pr',2385594,ARRAY['Prognathodes falcifer','Chaetodon falcifer']::text[]),
  ('Astyanax altior','A',5204392,ARRAY['Astyanax altior','Astyanax fasciatus altior']::text[]),
  ('Astyanax jordani','A',5204359,ARRAY['Astyanax jordani','Anoptichthys antrobius','Anoptichthys hubbsi','Anoptichthys jordani']::text[]),
  ('Fundulus grandissimus','A',5203647,ARRAY['Fundulus grandissimus']::text[]),
  ('Fundulus lima','P',5203682,ARRAY['Fundulus lima','Fundulus meeki']::text[]),
  ('Fundulus persimilis','Pr',5203650,ARRAY['Fundulus persimilis']::text[]),
  ('Lucania interioris','P',2349572,ARRAY['Lucania interioris']::text[]),
  ('Gasterosteus aculeatus','P',4286327,ARRAY['Gasterosteus aculeatus','Gasterosteus aculeatus microcephalus','Gasterosteus algeriensis','Gasterosteus argentatissimus','Gasterosteus argyropomus','Gasterosteus atkinsii','Gasterosteus bailloni','Gasterosteus biarmatus','Gasterosteus bispinosus','Gasterosteus brachycentrus','Gasterosteus cataphractus','Gasterosteus cuvieri','Gasterosteus dekayi','Gasterosteus dimidiatus','Gasteroste us elegans','Gasterosteus gymnurus','Gasterosteus hologymnus','Gasterosteus inopinatus','Gasterosteus insculptus','Gasterosteus intermedius','Gasterosteus leiurus','Gasterosteus loricatus','Gasterosteus microcephalus','Gasterosteus nemausensis','Gasterosteus neoborasensis','Gasterosteus neustrianus','Gasterosteus niger','Gasterosteus noveboracensis','Gasterosteus obolarius','Gasterosteus plebeius','Gasterosteus ponticus','Gasterosteus pugetti','Gasterosteus quadrispinosa','Gasterosteus santaeannae','Gasterosteus semiarmatus','Gasterosteus semiloricatus','Gasterosteus serratus','Gasterosteus spinulosus','Gasterosteus suppositus','Gasterosteus teraculeatus','Gasterosteus tetracanthus','Gasterosteus texanus','Gasterosteus trachurus','Gasterosteus williamsoni']::text[]),
  ('Gobiesox fluviatilis','A',2411324,ARRAY['Gobiesox fluviatilis']::text[]),
  ('Gobiesox juniperoserrai','P',2411301,ARRAY['Gobiesox juniperoserrai']::text[]),
  ('Gobiesox mexicanus','Pr',2411316,ARRAY['Gobiesox mexicanus']::text[]),
  ('Allodontichthys hubbsi','P',2347738,ARRAY['Allodontichthys hubbsi']::text[]),
  ('Allodontichthys polylepis','P',2347739,ARRAY['Allodontichthys polylepis']::text[]),
  ('Allodontichthys tamazulae','P',2347734,ARRAY['Allodontichthys tamazulae']::text[]),
  ('Allotoca catarinae','P',2347654,ARRAY['Allotoca catarinae','Neoophorus catarinae']::text[]),
  ('Allotoca diazi','P',2347657,ARRAY['Allotoca diazi','Zoogoneticus diazi','Zoogoneticus miniatus']::text[]),
  ('Allotoca dugesii','P',2347650,ARRAY['Allotoca dugesii','Allotoca vivipara','Fundulus dugesii']::text[]),
  ('Allotoca goslinei','P',2347664,ARRAY['Allotoca goslinei']::text[]),
  ('Allotoca regalis','P',5852232,ARRAY['Allotoca regalis','Neoophorus regalis']::text[]),
  ('Ameca splendens','P',2347699,ARRAY['Ameca splendens']::text[]),
  ('Ataeniobius toweri','P',2347741,ARRAY['Ataeniobius toweri','Goodea toweri']::text[]),
  ('Characodon audax','P',2347672,ARRAY['Characodon audax']::text[]),
  ('Characodon lateralis','P',2347671,ARRAY['Characodon lateralis']::text[]),
  ('Girardinichthys turneri','P',2347646,ARRAY['Girardinichthys turneri','Hubbsina turneri']::text[]),
  ('Girardinichthys viviparus','P',2347725,ARRAY['Girardinichthys viviparus','Cyprinus viviparus','Characodon geddesi','Girardinichthys innominatus','Limnurgus variegatus']::text[]),
  ('Ilyodon furcidens','A',2347638,ARRAY['Ilyodon furcidens','Balsadichthys xantusi','Characodon furcidens','Ilyodon paraguayense','Ilyodon xantusi']::text[]),
  ('Skiffia bilineata','P',2347691,ARRAY['Skiffia bilineata','Characodon bilineatus']::text[]),
  ('Skiffia francesae','E',2347690,ARRAY['Skiffia francesae']::text[]),
  ('Skiffia lermae','A',2347684,ARRAY['Skiffia lermae','Skiffia variegata']::text[]),
  ('Skiffia multipunctata','A',2347686,ARRAY['Skiffia multipunctata','Xenendum multipunctatum']::text[]),
  ('Xenoophorus captivus','P',2347701,ARRAY['Xenoophorus captivus','Goodea captiva','Xenoophorus erro','Xenoophorus exsul']::text[]),
  ('Xenotoca eiseni','Pr',2347678,ARRAY['Xenotoca eiseni','Characodon eiseni']::text[]),
  ('Xenotoca melanosoma','P',2347681,ARRAY['Xenotoca melanosoma']::text[]),
  ('Zoogoneticus quitzeoensis','A',2347744,ARRAY['Zoogoneticus quitzeoensis','Platypoecilus quitzeoensis']::text[]),
  ('Zoogoneticus tequila','P',2347746,ARRAY['Zoogoneticus tequila']::text[]),
  ('Rhamdia guatemalensis','Pr',2343786,ARRAY['Rhamdia guatemalensis','Pimelodus guatemalensis']::text[]),
  ('Rhamdia macuspanensis','A',2343724,ARRAY['Rhamdia macuspanensis']::text[]),
  ('Rhamdia reddelli','A',2343807,ARRAY['Rhamdia reddelli']::text[]),
  ('Rhamdia zongolicensis','A',2343677,ARRAY['Rhamdia zongolicensis']::text[]),
  ('Ictalurus australis','A',5202524,ARRAY['Ictalurus australis','Ameiurus australis']::text[]),
  ('Ictalurus dugesii','A',5202527,ARRAY['Ictalurus dugesii','Ameiurus dugesii']::text[]),
  ('Ictalurus lupus','Pr',5202530,ARRAY['Ictalurus lupus','Pimelodus lupus']::text[]),
  ('Ictalurus mexicanus','A',5202529,ARRAY['Ictalurus mexicanus','Ameiurus mexicanus']::text[]),
  ('Ictalurus pricei','A',5202521,ARRAY['Ictalurus pricei','Ameiurus meeki','Villarius pricei']::text[]),
  ('Prietella lundbergi','P',2341044,ARRAY['Prietella lundbergi']::text[]),
  ('Prietella phreatophila','P',2341045,ARRAY['Prietella phreatophila']::text[]),
  ('Lacantunia enigmatica','P',2344781,ARRAY['Lacantunia enigmatica']::text[]),
  ('Carcharodon carcharias','A',2420694,ARRAY['Carcharodon carcharias','Carcharias atwoodi','Carcharias lamia','Carcharias verus','Carcharodon albimors','Carcharodon capensis','Carcharodon rondeletii','Carcharodon smithi','Squalus carcharias','Squalus vulgaris']::text[]),
  ('Lepisosteus oculatus','A',2346692,ARRAY['Lepisosteus oculatus','Cylindrosteus agassizii','Cylindrosteus bartonii','Cylindostreus productus','Lepisosteus productus','Lepisosteus latirostris']::text[]),
  ('Mobula birostris','Pr',9548142,ARRAY['Mobula birostris','Brachioptilon hamiltoni','Cephaloptera lacepedei','Cephaloptera stelligera','Cephalopterus giorna','Cephalopterus manta','Cephalopterus vampyrus','Ceratoptera ehrenbergii','Ceratoptera johnii','Ceratoptera orissa','Diabolicthys elliotti','Manta americana','Manta raya','Raja birostris','Raja diabolus marinus','Raja manatia','Raja fimbriata']::text[]),
  ('Mobula hypostoma','Pr',2419210,ARRAY['Mobula hypostoma','Cephalopterus hypostomus','Cephaloptera olfersii','Cephaloptera massinoidea','Cephaloptera rochebrunei','Ceratobatis robertsii']::text[]),
  ('Mobula mobular','Pr',2419188,ARRAY['Mobula mobular','Squalus edentulus','Raia mobular','Raia aurita','Raja vespertilio','Aodon cornu','Raia fabroniana','Raja cephaloptera','Raja giorna','Raja diabolus','Apterurus fabroni','Cephalopterus massena','Mobula auriculata','Anodon cornutus','Cephaloptera rissoi','Cephalopterus rissoi','Cephaloptera dumerillii','Cephaloptera japanica','Mobula japanica','Cephaloptera rochebrunei','Cephalopterus edentula','Mobula rancureli']::text[]),
  ('Mobula munkiana','Pr',2419205,ARRAY['Mobula munkiana']::text[]),
  ('Mobula tarapacana','Pr',2419179,ARRAY['Mobula tarapacana','Cephaloptera tarapacana','Mobula coilloti','Mobula formosana']::text[]),
  ('Mobula thurstoni','Pr',2419218,ARRAY['Mobula thurstoni','Dicerobatis thurstoni','Mobula lucasana']::text[]),
  ('Opistognathus rosenblatti','Pr',2391825,ARRAY['Opistognathus rosenblatti']::text[]),
  ('Etheostoma australe','P',2382318,ARRAY['Etheostoma australe','Catonotus fasciatus','Diplesion fasciatus','Etheostoma scovellii']::text[]),
  ('Etheostoma grahami','A',2382296,ARRAY['Etheostoma grahami','Boleichthys elegans','Oligocephalus grahami']::text[]),
  ('Etheostoma lugoi','P',2382208,ARRAY['Etheostoma lugoi']::text[]),
  ('Etheostoma pottsii','A',2382373,ARRAY['Etheostoma pottsii','Aplesion pottsii','Etheostoma micropterus']::text[]),
  ('Percina macrolepida','A',2382043,ARRAY['Percina macrolepida']::text[]),
  ('Entosphenus tridentatus','A',2421422,ARRAY['Entosphenus tridentatus','Lampetra tridentata','Petromyzon tridentatus']::text[]),
  ('Tetrapleurodon geminis','P',2421392,ARRAY['Tetrapleurodon geminis','Lampetra geminis']::text[]),
  ('Tetrapleurodon spadiceus','P',2421335,ARRAY['Tetrapleurodon spadiceus','Entosphenus spadicea','Entosphenus spadiceus','Lampetra spadicea']::text[]),
  ('Gambusia alvarezi','P',2350633,ARRAY['Gambusia alvarezi']::text[]),
  ('Gambusia eurystoma','Pr',2350609,ARRAY['Gambusia eurystoma']::text[]),
  ('Gambusia hurtadoi','Pr',2350565,ARRAY['Gambusia hurtadoi']::text[]),
  ('Gambusia longispinis','A',2350610,ARRAY['Gambusia longispinis']::text[]),
  ('Gambusia marshi','A',2350639,ARRAY['Gambusia marshi']::text[]),
  ('Gambusia speciosa','P',2350629,ARRAY['Gambusia speciosa']::text[]),
  ('Poecilia butleri','Pr',5203785,ARRAY['Poecilia butleri','Platypoecilus nelsoni']::text[]),
  ('Poecilia latipunctata','P',5203780,ARRAY['Poecilia latipunctata']::text[]),
  ('Poecilia sulphuraria','P',5203792,ARRAY['Poecilia sulphuraria','Mollienesia sulphuraria']::text[]),
  ('Poecilia velifera','A',5203757,ARRAY['Poecilia velifera','Mollienesia velifera']::text[]),
  ('Poeciliopsis latidens','A',2350489,ARRAY['Poeciliopsis latidens','Glaridodon latidens']::text[]),
  ('Poeciliopsis occidentalis','A',2350470,ARRAY['Poeciliopsis occidentalis','Heterandria occidentalis']::text[]),
  ('Priapella bonita','E',2350145,ARRAY['Priapella bonita','Gambusia bonita']::text[]),
  ('Priapella compressa','A',2350147,ARRAY['Priapella compressa']::text[]),
  ('Priapella intermedia','Pr',2350143,ARRAY['Priapella intermedia']::text[]),
  ('Priapella olmecae','A',2350141,ARRAY['Priapella olmecae']::text[]),
  ('Xiphophorus clemenciae','A',2350185,ARRAY['Xiphophorus clemenciae']::text[]),
  ('Xiphophorus couchianus','P',2350197,ARRAY['Xiphophorus couchianus','Limia couchiana']::text[]),
  ('Xiphophorus gordoni','P',2350159,ARRAY['Xiphophorus gordoni','Xiphophorus couchianus gordoni']::text[]),
  ('Xiphophorus meyeri','P',2350205,ARRAY['Xiphophorus meyeri','Xiphophorus marmoratus']::text[]),
  ('Xiphophorus milleri','P',2350154,ARRAY['Xiphophorus milleri']::text[]),
  ('Holacanthus clarionensis','Pr',5211463,ARRAY['Holacanthus clarionensis']::text[]),
  ('Holacanthus passer','Pr',5211449,ARRAY['Holacanthus passer','Holacanthus strigatus']::text[]),
  ('Pomacanthus zonipectus','Pr',2396396,ARRAY['Pomacanthus zonipectus','Pomacanthodes zonipectus']::text[]),
  ('Chromis limbaughi','Pr',5212155,ARRAY['Chromis limbaughi']::text[]),
  ('Pristis pectinata','P',5216292,ARRAY['Pristis pectinata','Pristis acutirostris','Pristis granulosa','Pristis megalodon','Pristobatus occa','Pristis pectinatus','Pristis serra','Pristis woermanni']::text[]),
  ('Pristis pristis','P',5216276,ARRAY['Pristis pristis','Pristis microdon','Pristis perotteti','Pristis zephyreus','Squalus pristis']::text[]),
  ('Tlaloc hildebrandi','P',2347764,ARRAY['Tlaloc hildebrandi','Profundulus hildebrandi']::text[]),
  ('Rhincodon typus','A',2417522,ARRAY['Rhincodon typus','Rhinodon pentalineatus','Micristodus punctatus','Rhinodon typicus','Rhiniodon typus']::text[]),
  ('Millerichthys robustus','P',2349517,ARRAY['Millerichthys robustus','Rivulus robustus']::text[]),
  ('Oncorhynchus chrysogaster','A',5204009,ARRAY['Oncorhynchus chrysogaster','Salmo chrysogaster']::text[]),
  ('Oncorhynchus mykiss (población de San Pedro Mártir, BC)','Pr',NULL,ARRAY[]::text[]),
  ('Scarus coelestinus','Pr',2393609,ARRAY['Scarus coelestinus','Pseudoscarus plumbeus','Pseudoscarus simplex','Scarus rostratus']::text[]),
  ('Scarus coeruleus','Pr',9811485,ARRAY['Scarus coeruleus','Colliodon gibbosus','Coryphaena coerulea','Scarus coerulus','Scarus loro','Scarus nuchalis','Scarus obtusus','Scarus trilobatus','Sparus holocyaneos']::text[]),
  ('Scarus guacamaia','Pr',2393779,ARRAY['Scarus guacamaia','Scarus pleianus','Scarius turchesius']::text[]),
  ('Scarus iseri','Pr',2393654,ARRAY['Scarus iseri','Calliodon lineatus','Callyodon iseri','Callyodon margarita','Perca callydon','Scarus alternans','Scarus aracanga','Scarus croicensis','Scarus diadema','Scarus flavomarginatus','Scarus insulaesanctacrucis','Scarus iserti','Scarus punctulatus']::text[]),
  ('Scarus taeniopterus','Pr',2393734,ARRAY['Scarus taeniopterus','Pseudoscarus lineolatus','Scarus bollmani','Scarus emblematicus','Scarus virginalis']::text[]),
  ('Scarus vetula','Pr',2393681,ARRAY['Scarus vetula','Pseudoscarus gnathodus','Scarus acutus','Scarus cuzamilae','Scarus nigrescens','Scarus roseinverter','Scarus superbus']::text[]),
  ('Sparisoma aurofrenatum','Pr',2393918,ARRAY['Sparisoma aurofrenatum','Scarus aurofrenatus','Scarus distinctus','Scarus erythrinoides','Scarus miniofrenatus','Scarus oxybrachius','Sparisoma distinctum']::text[]),
  ('Sparisoma chrysopterum','Pr',2393900,ARRAY['Sparisoma chrysopterum','Scarus brachialis','Scarus chloris','Scarus chrysopterus','Scarus flavescens','Scarus lateralis','Scarus maschalespilos','Scarus qualidus','Scarus virens','Sparisoma abildgaardi','Sparisoma brachiale','Sparisoma chrysopterus','Sparisoma elongatum','Sparisoma flavescens','Sparisoma lorito']::text[]),
  ('Sparisoma rubripinne','Pr',2393924,ARRAY['Sparisoma rubripinne','Scarus brachyvarius','Scarus circumnotatus','Scarus emarginatus','Scarus rubripinnis','Scarus truncatus','Sparisoma pachycephalum','Sparisoma rhomaleum','Sparisoma rubripinnis']::text[]),
  ('Sparisoma viride','Pr',2393894,ARRAY['Sparisoma viride','Scarus catesby','Scarus coccineus','Scarus melanotis','Scarus viridis','Sparisoma albigaardi','Sparus aureoruber','Sparus catesby']::text[]),
  ('Totoaba macdonaldi','P',2400452,ARRAY['Totoaba macdonaldi','Cynoscion macdonaldi']::text[]),
  ('Ophisternon infernale','P',2352021,ARRAY['Ophisternon infernale','Pluto infernalis']::text[]),
  ('Hippocampus erectus','Pr',5201075,ARRAY['Hippocampus erectus','Hippocampus fascicularis','Hippocampus hudsonius','Hippocampus marginalis','Hippocampus punctulatus']::text[]),
  ('Hippocampus ingens','Pr',5201050,ARRAY['Hippocampus ingens','Hippocampus ecuadorensis','Hippocampus gracilis','Hippocampus hildebrandi']::text[]),
  ('Hippocampus reidi','Pr',5201123,ARRAY['Hippocampus reidi','Hippocampus obtusus','Hippocampus poeyi']::text[]),
  ('Hippocampus zosterae','Pr',5201131,ARRAY['Hippocampus zosterae','Hippocampus regulus','Hippocampus rosamondae']::text[]),
  ('Ambystoma altamirani','A',2431955,ARRAY['Ambystoma altamirani','Ambystoma zempoalaensis','Rhyacosiredon zempoalaensis','Rhyacosiredon altamirani']::text[]),
  ('Ambystoma amblycephalum','Pr',2432002,ARRAY['Ambystoma amblycephalum']::text[]),
  ('Ambystoma andersoni','Pr',2431972,ARRAY['Ambystoma andersoni']::text[]),
  ('Ambystoma bombypellum','Pr',2432003,ARRAY['Ambystoma bombypellum']::text[]),
  ('Ambystoma dumerilii','Pr',2431976,ARRAY['Ambystoma dumerilii','Siredon dumerilii']::text[]),
  ('Ambystoma flavipiperatum','Pr',2431946,ARRAY['Ambystoma flavipiperatum']::text[]),
  ('Ambystoma granulosum','Pr',2432004,ARRAY['Ambystoma granulosum']::text[]),
  ('Ambystoma leorae','A',2431996,ARRAY['Ambystoma leorae','Rhyacosiredon leorae']::text[]),
  ('Ambystoma lermaense','Pr',2431977,ARRAY['Ambystoma lermaense','Siredon lermaensis']::text[]),
  ('Ambystoma mexicanum','P',2431950,ARRAY['Ambystoma mexicanum','Gyrinus mexicanus','Siredon pisciformis']::text[]),
  ('Ambystoma ordinarium','Pr',2432005,ARRAY['Ambystoma ordinarium']::text[]),
  ('Ambystoma rivulare','A',2431947,ARRAY['Ambystoma rivulare','Ambystoma rivularis','Rhyacosiredon rivularis']::text[]),
  ('Ambystoma rosaceum','Pr',2431992,ARRAY['Ambystoma rosaceum']::text[]),
  ('Ambystoma taylori','Pr',2431954,ARRAY['Ambystoma taylori']::text[]),
  ('Ambystoma velasci','Pr',2432008,ARRAY['Ambystoma velasci','Amblystoma velasci']::text[]),
  ('Anaxyrus californicus','A',2422897,ARRAY['Anaxyrus californicus','Bufo californicus','Bufo cognatus californicus']::text[]),
  ('Anaxyrus debilis','Pr',2422934,ARRAY['Anaxyrus debilis','Bufo debilis']::text[]),
  ('Anaxyrus retiformis','Pr',2422862,ARRAY['Anaxyrus retiformis','Bufo debilis retiformis','Bufo retiformis']::text[]),
  ('Incilius cavifrons','Pr',2422381,ARRAY['Incilius cavifrons','Bufo cavifrons']::text[]),
  ('Incilius coccifer','Pr',2422446,ARRAY['Incilius coccifer','Bufo coccifer']::text[]),
  ('Incilius cristatus','Pr',2422365,ARRAY['Incilius cristatus','Bufo cristatus']::text[]),
  ('Incilius gemmifer','Pr',2422387,ARRAY['Incilius gemmifer','Bufo gemmifer']::text[]),
  ('Craugastor batrachylus','Pr',2430687,ARRAY['Craugastor batrachylus','Eleutherodactylus batrachylus']::text[]),
  ('Craugastor berkenbuschii','A',2430652,ARRAY['Craugastor berkenbuschii','Eleutherodactylus berkenbuschii','Hylodes berkenbuschii']::text[]),
  ('Craugastor decoratus','Pr',2430815,ARRAY['Craugastor decoratus','Eleutherodactylus decoratus']::text[]),
  ('Craugastor glaucus','Pr',2430848,ARRAY['Craugastor glaucus','Eleutherodactylus glaucus']::text[]),
  ('Craugastor greggi','Pr',2430792,ARRAY['Craugastor greggi','Eleutherodactylus greggi']::text[]),
  ('Craugastor guerreroensis','Pr',2430751,ARRAY['Craugastor guerreroensis','Eleutherodactylus guerreroensis']::text[]),
  ('Craugastor laticeps','Pr',2430588,ARRAY['Craugastor laticeps','Eleutherodactylus laticeps','Hylodes laticeps']::text[]),
  ('Craugastor lineatus','Pr',2430841,ARRAY['Craugastor lineatus','Eleutherodactylus lineatus','Hylodes lineatus']::text[]),
  ('Craugastor matudai','Pr',2430728,ARRAY['Craugastor matudai','Eleutherodactylus matudai']::text[]),
  ('Craugastor megalotympanum','P',2430691,ARRAY['Craugastor megalotympanum','Eleutherodactylus megalotympanum']::text[]),
  ('Craugastor montanus','Pr',2430786,ARRAY['Craugastor montanus','Craugastor sartori','Eleutherodactylus sartori','Microbatrachylus montanus']::text[]),
  ('Craugastor omiltemanus','Pr',2430600,ARRAY['Craugastor omiltemanus','Eleutherodactylus omiltemanus','Syrrhaphus omiltemanus']::text[]),
  ('Craugastor Polymniae','Pr',2430650,ARRAY['Craugastor polymniae','Eleutherodactylus polymniae']::text[]),
  ('Craugastor saltator','Pr',2430753,ARRAY['Craugastor saltator','Eleutherodactylus saltator']::text[]),
  ('Craugastor silvicola','Pr',2430697,ARRAY['Craugastor silvicola','Eleutherodactylus silvicola']::text[]),
  ('Craugastor spatulatus','Pr',2430643,ARRAY['Craugastor spatulatus','Eleutherodactylus spatulatus']::text[]),
  ('Craugastor stuarti','Pr',2430846,ARRAY['Craugastor stuarti','Eleutherodactylus stuarti']::text[]),
  ('Craugastor tarahumaraensis','Pr',2430790,ARRAY['Craugastor tarahumaraensis','Eleutherodactylus tarahumaraensis']::text[]),
  ('Craugastor taylori','Pr',2430730,ARRAY['Craugastor taylori','Eleutherodactylus taylori']::text[]),
  ('Craugastor uno','Pr',2430639,ARRAY['Craugastor uno','Eleutherodactylus uno']::text[]),
  ('Craugastor yucatanensis','Pr',2430825,ARRAY['Craugastor yucatanensis','Eleutherodactylus yucatanensis']::text[]),
  ('Dermophis mexicanus','Pr',2430910,ARRAY['Dermophis mexicanus','Dermophis mexicanus mexicanus','Siphonops mexicanus']::text[]),
  ('Dermophis oaxacae','Pr',2430908,ARRAY['Dermophis oaxacae','Gymnopis multiplicata oaxacae']::text[]),
  ('Eleutherodactylus albolabris','Pr',2424168,ARRAY['Eleutherodactylus albolabris','Eleutherodactylus dixoni','Syrrhophus dixoni','Tomodactylus albolabris']::text[]),
  ('Eleutherodactylus angustidigitorum','Pr',2424244,ARRAY['Eleutherodactylus angustidigitorum','Syrrhophus angustidigitorum','Tomodactylus angustidigitorum']::text[]),
  ('Eleutherodactylus dennisi','Pr',2424225,ARRAY['Eleutherodactylus dennisi','Syrrhophus dennisi']::text[]),
  ('Eleutherodactylus grandis','Pr',2424260,ARRAY['Eleutherodactylus grandis','Syrrhophus grandis','Tomodactylus grandis']::text[]),
  ('Eleutherodactylus interorbitalis','Pr',2424269,ARRAY['Eleutherodactylus interorbitalis','Syrrhophus interorbitalis']::text[]),
  ('Eleutherodactylus maurus','Pr',2424188,ARRAY['Eleutherodactylus maurus','Syrrhophus maurus']::text[]),
  ('Eleutherodactylus modestus','Pr',2424241,ARRAY['Eleutherodactylus modestus','Syrrhophus modestus']::text[]),
  ('Eleutherodactylus nivicolimae','Pr',NULL,ARRAY['Eleutherodactylus nivicolimae','Syrrhophus nivicolimae']::text[]),
  ('Eleutherodactylus pallidus','Pr',2424207,ARRAY['Eleutherodactylus pallidus','Syrrhophus modestus pallidus','Syrrhophus pallidus']::text[]),
  ('Eleutherodactylus rufescens','Pr',2424217,ARRAY['Eleutherodactylus rufescens','Syrrhophus rufescens','Tomodactylus rufescens']::text[]),
  ('Eleutherodactylus syristes','Pr',2424136,ARRAY['Eleutherodactylus syristes','Syrrhophus syristes','Tomodactylus syristes']::text[]),
  ('Eleutherodactylus teretistes','Pr',2424166,ARRAY['Eleutherodactylus teretistes','Syrrhophus teretistes']::text[]),
  ('Eleutherodactylus verrucipes','Pr',2424149,ARRAY['Eleutherodactylus verrucipes','Syrrhophus verrucipes']::text[]),
  ('Eleutherodactylus verruculatus','Pr',2424099,ARRAY['Eleutherodactylus verruculatus','Phyllobates verruculatus']::text[]),
  ('Bromeliohyla dendroscarta','Pr',2428201,ARRAY['Bromeliohyla dendroscarta','Hyla dendroscarta']::text[]),
  ('Charadrahyla altipotens','Pr',2428671,ARRAY['Charadrahyla altipotens','Hyla altipotens']::text[]),
  ('Charadrahyla chaneque','Pr',2428677,ARRAY['Charadrahyla chaneque','Hyla chaneque']::text[]),
  ('Charadrahyla taeniopus','A',2428669,ARRAY['Charadrahyla taeniopus','Hyla taeniopus']::text[]),
  ('Charadrahyla trux','A',2428673,ARRAY['Charadrahyla trux','Hyla trux']::text[]),
  ('Dendropsophus sartori','A',2428466,ARRAY['Dendropsophus sartori','Hyla microcephala sartori','Hyla sartori']::text[]),
  ('Duellmanohyla chamulae','Pr',2427655,ARRAY['Duellmanohyla chamulae','Ptychohyla chamulae']::text[]),
  ('Duellmanohyla ignicolor','Pr',2427648,ARRAY['Duellmanohyla ignicolor','Ptychohyla ignicolor']::text[]),
  ('Duellmanohyla schmidtorum','Pr',2427652,ARRAY['Duellmanohyla schmidtorum','Ptychohyla schmidtorum','Ptychohyla schmidtorum schmidtorum']::text[]),
  ('Dryophytes plicatus','A',10764900,ARRAY['Dryophytes plicatus','Hyla plicata']::text[]),
  ('Ecnomiohyla echinata','Pr',2428666,ARRAY['Ecnomiohyla echinata','Hyla echinata']::text[]),
  ('Ecnomiohyla valancifer','Pr',2428658,ARRAY['Ecnomiohyla valancifer','Hyla valancifer']::text[]),
  ('Exerodonta juanitae','A',10685875,ARRAY['Exerodonta juanitae','Hyla juanitae','Charadrahyla juanitae']::text[]),
  ('Exerodonta melanomma','Pr',2427958,ARRAY['Exerodonta melanomma','Hyla melanomma']::text[]),
  ('Exerodonta pinorum','Pr',10695531,ARRAY['Exerodonta pinorum','Hyla pinorum','Charadrahyla pinorum']::text[]),
  ('Exerodonta smaragdina','Pr',2427956,ARRAY['Exerodonta smaragdina','Hyla smaragdina']::text[]),
  ('Hyliola hypochondriaca','P',2428162,ARRAY['Hyliola hypochondriaca','Hyla curta','Pseudacris hypochondriaca curta','Pseudacris hypochondriaca']::text[]),
  ('Megastomatohyla mixe','Pr',2428611,ARRAY['Megastomatohyla mixe','Hyla mixe']::text[]),
  ('Megastomatohyla mixomaculata','A',2428615,ARRAY['Megastomatohyla mixomaculata','Hyla mixomaculata']::text[]),
  ('Megastomatohyla nubicola','A',2428609,ARRAY['Megastomatohyla nubicola','Hyla nubicola']::text[]),
  ('Plectrohyla acanthodes','Pr',2428218,ARRAY['Plectrohyla acanthodes']::text[]),
  ('Plectrohyla avia','Pr',2428219,ARRAY['Plectrohyla avia']::text[]),
  ('Sarcohyla arborescandens','Pr',10830653,ARRAY['Sarcohyla arborescandens','Hyla arborescandens','Plectrohyla arborescandens']::text[]),
  ('Sarcohyla bistincta','Pr',10887822,ARRAY['Sarcohyla bistincta','Hyla bistincta','Plectrohyla bistincta']::text[]),
  ('Sarcohyla cembra','A',10799065,ARRAY['Sarcohyla cembra','Hyla cembra','Plectrohyla cembra']::text[]),
  ('Sarcohyla charadricola','A',10678852,ARRAY['Sarcohyla charadricola','Hyla charadricola','Plectrohyla charadricola']::text[]),
  ('Sarcohyla chryses','Pr',10838463,ARRAY['Sarcohyla chryses','Hyla chryses','Plectrohyla chryses']::text[]),
  ('Sarcohyla crassa','Pr',10670952,ARRAY['Sarcohyla crassa','Cauphias crassus','Plectrohyla crassa']::text[]),
  ('Sarcohyla cyanomma','A',10893865,ARRAY['Sarcohyla cyanomma','Hyla cyanomma','Plectrohyla cyanomma']::text[]),
  ('Sarcohyla hazelae','Pr',10763601,ARRAY['Sarcohyla hazelae','Hyla hazelae','Plectrohyla hazelae']::text[]),
  ('Sarcohyla mykter','A',10675138,ARRAY['Sarcohyla mykter','Hyla mykter','Plectrohyla mykter']::text[]),
  ('Sarcohyla pachyderma','Pr',10747717,ARRAY['Sarcohyla pachyderma','Hyla pachyderma','Plectrohyla pachyderma']::text[]),
  ('Sarcohyla robertsorum','A',10795338,ARRAY['Sarcohyla robertsorum','Hyla robertsorum','Plectrohyla robertsorum']::text[]),
  ('Sarcohyla sabrina','A',10820759,ARRAY['Sarcohyla sabrina','Hyla sabrina','Plectrohyla sabrina']::text[]),
  ('Sarcohyla thorectes','Pr',10696509,ARRAY['Sarcohyla thorectes','Hyla thorectes','Plectrohyla thorectes']::text[]),
  ('Plectrohyla hartwegi','Pr',2428225,ARRAY['Plectrohyla hartwegi']::text[]),
  ('Plectrohyla lacertosa','Pr',2428248,ARRAY['Plectrohyla lacertosa']::text[]),
  ('Plectrohyla pycnochila','A',2428269,ARRAY['Plectrohyla pycnochila']::text[]),
  ('Ptychohyla erythromma','Pr',10786909,ARRAY['Ptychohyla erythromma','Hyla erythromma','Quilticohyla erythromma']::text[]),
  ('Ptychohyla euthysanota','A',2428640,ARRAY['Ptychohyla euthysanota','Hyla euthysanota','Ptychohyla euthysanota euthysanota']::text[]),
  ('Ptychohyla leonhardschultzei q','Pr',2428636,ARRAY['Ptychohyla leonhardschultzei','Hyla leonhard- schultzei']::text[]),
  ('Smilisca dentata','A',2428684,ARRAY['Smilisca dentata','Pternohyla dentata']::text[]),
  ('Tlalocohyla godmani','A',2428275,ARRAY['Tlalocohyla godmani','Hyla godmani']::text[]),
  ('Triprion petasatus','Pr',2427667,ARRAY['Triprion petasatus','Pharyngodon petasatus']::text[]),
  ('Gastrophryne elegans','Pr',2421778,ARRAY['Gastrophryne elegans','Engystoma elegans']::text[]),
  ('Gastrophryne olivacea','Pr',2421773,ARRAY['Gastrophryne olivacea','Engystoma olivaceum']::text[]),
  ('Hypopachus ustus','Pr',9902260,ARRAY['Hypopachus ustus','Engystoma ustum','Gastrophryne usta','Gastrophryne usta gadovii','Gastrophryne usta retifera']::text[]),
  ('Aneides lugubris','Pr',2431711,ARRAY['Aneides lugubris','Salamandra lugubris']::text[]),
  ('Aquiloeurycea cephalica','A',10695994,ARRAY['Aquiloeurycea cephalica','Bolitoglossa cephalica','Pseudoeurycea cephalica','Pseudoeurycea cephalica cephalica','Pseudoeurycea cephalica manni','Spelerpes cephalicus','Spelerpes sulcatum']::text[]),
  ('Aquiloeurycea galeanae','A',10886456,ARRAY['Aquiloeurycea galeanae','Bolitoglossa galaenae','Pseudoeurycea galeanae']::text[]),
  ('Aquiloeurycea praecellens','A',10845948,ARRAY['Aquiloeurycea praecellens','Parvimolge praecellens','Pseudoeurycea praecellens']::text[]),
  ('Aquiloeurycea scandens','Pr',10845124,ARRAY['Aquiloeurycea scandens','Pseudoeurycea scandens']::text[]),
  ('Bolitoglossa engelhardti','Pr',2431348,ARRAY['Bolitoglossa engelhardti','Oedipus engelhardti']::text[]),
  ('Bolitoglossa flavimembris','Pr',2431246,ARRAY['Bolitoglossa flavimembris','Oedipus flavimembris']::text[]),
  ('Bolitoglossa franklini','Pr',2431267,ARRAY['Bolitoglossa franklini','Bolitoglossa franklini franklini','Bolitoglossa franklini nigroflavescens','Oedipus franklini']::text[]),
  ('Bolitoglossa hermosa','Pr',2431284,ARRAY['Bolitoglossa hermosa']::text[]),
  ('Bolitoglossa macrinii','Pr',2431252,ARRAY['Bolitoglossa macrinii','Oedipus macrinii']::text[]),
  ('Bolitoglossa mexicana','Pr',2431344,ARRAY['Bolitoglossa mexicana']::text[]),
  ('Bolitoglossa occidentalis','Pr',2431308,ARRAY['Bolitoglossa occidentalis']::text[]),
  ('Bolitoglossa platydactyla','Pr',2431345,ARRAY['Bolitoglossa platydactyla','Salamandra platydactylus']::text[]),
  ('Bolitoglossa riletti','Pr',2431327,ARRAY['Bolitoglossa riletti']::text[]),
  ('Bolitoglossa rostrata','Pr',2431306,ARRAY['Bolitoglossa rostrata','Spelerpes rostratum']::text[]),
  ('Bolitoglossa rufescens','Pr',2431299,ARRAY['Bolitoglossa rufescens','Oedipus rufescens']::text[]),
  ('Bolitoglossa stuarti','A',2431333,ARRAY['Bolitoglossa stuarti']::text[]),
  ('Bolitoglossa veracrucis','Pr',2431304,ARRAY['Bolitoglossa veracrucis']::text[]),
  ('Bolitoglossa yucatana','Pr',2431297,ARRAY['Bolitoglossa yucatana','Oedipus yucatanus']::text[]),
  ('Chiropterotriton arboreus','Pr',2431190,ARRAY['Chiropterotriton arboreus','Bolitoglossa arborea']::text[]),
  ('Chiropterotriton chiropterus','Pr',2431191,ARRAY['Chiropterotriton chiropterus','Spelerpes chiropterus']::text[]),
  ('Chiropterotriton chondrostega','Pr',2431194,ARRAY['Chiropterotriton chondrostega','Bolitoglossa chondrostega']::text[]),
  ('Chiropterotriton dimidiatus','Pr',2431195,ARRAY['Chiropterotriton dimidiatus','Bolitoglossa dimidiata']::text[]),
  ('Chiropterotriton lavae','P',2431187,ARRAY['Chiropterotriton lavae','Bolitoglossa lavae']::text[]),
  ('Chiropterotriton magnipes','Pr',2431192,ARRAY['Chiropterotriton magnipes']::text[]),
  ('Chiropterotriton mosaueri','Pr',2431188,ARRAY['Chiropterotriton mosaueri','Oedipus mosaueri']::text[]),
  ('Chiropterotriton multidentatus','Pr',2431184,ARRAY['Chiropterotriton multidentatus','Oedipus multidentatus']::text[]),
  ('Chiropterotriton priscus','Pr',2431185,ARRAY['Chiropterotriton priscus','Chiropterotriton prisca']::text[]),
  ('Cryptotriton alvarezdeltoroi','Pr',2431442,ARRAY['Cryptotriton alvarezdeltoroi','Nototriton alvarezdeltoroi']::text[]),
  ('Dendrotriton megarhinus','Pr',2431413,ARRAY['Dendrotriton megarhinus','Chiropterotriton megarhinus']::text[]),
  ('Dendrotriton xolocalcae','Pr',2431419,ARRAY['Dendrotriton xolocalcae','Bolitoglossa xolocalcae']::text[]),
  ('Ensatina eschscholtzii','Pr',2431643,ARRAY['Ensatina eschscholtzii','Ensatina klauberi']::text[]),
  ('Isthmura bellii','A',10849704,ARRAY['Isthmura bellii','Pseudoeurycea bellii','Spelerpes bellii']::text[]),
  ('Ixalotriton niger','P',2431378,ARRAY['Ixalotriton niger','Pseudoeurycea nigra']::text[]),
  ('Ixalotriton parvus','A',2431365,ARRAY['Ixalotriton parvus','Pseudoeurycea parva']::text[]),
  ('Nyctanolis pernix','Pr',2431656,ARRAY['Nyctanolis pernix']::text[]),
  ('Oedipina elongata','Pr',2431640,ARRAY['Oedipina elongata','Oedipus elongatus']::text[]),
  ('Parvimolge townsendi','P',2431551,ARRAY['Parvimolge townsendi','Oedipus townsendi']::text[]),
  ('Pseudoeurycea altamontana','Pr',2431360,ARRAY['Pseudoeurycea altamontana','Oedipus altamontanus']::text[]),
  ('Pseudoeurycea anitae','A',2431409,ARRAY['Pseudoeurycea anitae']::text[]),
  ('Pseudoeurycea brunnata','Pr',2431387,ARRAY['Pseudoeurycea brunnata']::text[]),
  ('Pseudoeurycea cochranae','A',2431371,ARRAY['Pseudoeurycea cochranae','Bolitoglossa cochranae']::text[]),
  ('Pseudoeurycea conanti','A',2431356,ARRAY['Pseudoeurycea conanti']::text[]),
  ('Pseudoeurycea firscheini','Pr',2431391,ARRAY['Pseudoeurycea firscheini']::text[]),
  ('Pseudoeurycea gadovii','Pr',2431382,ARRAY['Pseudoeurycea gadovii','Oedipus gadovii']::text[]),
  ('Pseudoeurycea goebeli','A',2431358,ARRAY['Pseudoeurycea goebeli','Oedipus goebeli']::text[]),
  ('Pseudoeurycea juarezi','A',2431405,ARRAY['Pseudoeurycea juarezi']::text[]),
  ('Pseudoeurycea leprosa','A',2431394,ARRAY['Pseudoeurycea leprosa','Spelerpes leprosus']::text[]),
  ('Pseudoeurycea lineola','Pr',2431406,ARRAY['Pseudoeurycea lineola','Lineatriton lineolus','Spelerpes lineolus']::text[]),
  ('Pseudoeurycea longicauda','Pr',2431372,ARRAY['Pseudoeurycea longicauda']::text[]),
  ('Pseudoeurycea melanomolga','P',2431384,ARRAY['Pseudoeurycea melanomolga','Bolitoglossa melanomolga']::text[]),
  ('Pseudoeurycea mystax','A',2431369,ARRAY['Pseudoeurycea mystax']::text[]),
  ('Pseudoeurycea nigromaculata','P',2431361,ARRAY['Pseudoeurycea nigromaculata','Bolitoglossa nigromaculata']::text[]),
  ('Pseudoeurycea rex','Pr',2431410,ARRAY['Pseudoeurycea rex','Oedipus rex']::text[]),
  ('Pseudoeurycea robertsi','A',2431398,ARRAY['Pseudoeurycea robertsi','Oedipus robertsi']::text[]),
  ('Pseudoeurycea saltator','A',2431357,ARRAY['Pseudoeurycea saltator']::text[]),
  ('Pseudoeurycea smithi','A',2431380,ARRAY['Pseudoeurycea smithi','Oedipus smithi']::text[]),
  ('Pseudoeurycea unguidentis','A',2431403,ARRAY['Pseudoeurycea unguidentis','Bolitoglossa unguidentis']::text[]),
  ('Pseudoeurycea werleri','Pr',2431392,ARRAY['Pseudoeurycea werleri']::text[]),
  ('Thorius adelos','Pr',8446208,ARRAY['Thorius adelos','Cryptotriton adelos','Nototriton adelos']::text[]),
  ('Thorius dubitus','Pr',2431685,ARRAY['Thorius dubitus']::text[]),
  ('Thorius macdougalli','Pr',2431694,ARRAY['Thorius macdougalli']::text[]),
  ('Thorius minutissimus','Pr',2431686,ARRAY['Thorius minutissimus']::text[]),
  ('Thorius narisovalis','Pr',2431702,ARRAY['Thorius narisovalis']::text[]),
  ('Thorius pennatulus','P',2431687,ARRAY['Thorius pennatulus','Thorius pennatribus','Thorius pennatulus pennatulus']::text[]),
  ('Thorius pulmonaris','Pr',2431695,ARRAY['Thorius pulmonaris']::text[]),
  ('Thorius schmidti','Pr',2431703,ARRAY['Thorius schmidti']::text[]),
  ('Thorius troglodytes','Pr',2431696,ARRAY['Thorius troglodytes']::text[]),
  ('Lithobates berlandieri','Pr',2427110,ARRAY['Lithobates berlandieri','Rana berlandieri']::text[]),
  ('Lithobates brownorum','Pr',2427163,ARRAY['Lithobates brownorum','Rana berlandieri brownorum','Rana brownorum']::text[]),
  ('Lithobates chiricahuensis','A',2427049,ARRAY['Lithobates chiricahuensis','Rana chiricahuensis']::text[]),
  ('Lithobates dunni','Pr',2427153,ARRAY['Lithobates dunni','Rana dunni']::text[]),
  ('Lithobates forreri','Pr',2427054,ARRAY['Lithobates forreri','Rana forreri']::text[]),
  ('Lithobates johni','P',2427140,ARRAY['Lithobates johni','Rana johni']::text[]),
  ('Lithobates megapoda','Pr',2427148,ARRAY['Lithobates megapoda','Rana megapoda','Rana trilobata']::text[]),
  ('Lithobates montezumae','Pr',2427052,ARRAY['Lithobates montezumae','Rana montezumae']::text[]),
  ('Lithobates neovolcanicus','A',2427179,ARRAY['Lithobates neovolcanicus','Rana neovolcanica']::text[]),
  ('Lithobates omiltemanus','P',2427131,ARRAY['Lithobates omiltemanus','Rana omiltemana']::text[]),
  ('Lithobates pueblae','P',2427089,ARRAY['Lithobates pueblae','Rana pueblae']::text[]),
  ('Lithobates pustulosus','Pr',2427066,ARRAY['Lithobates pustulosus','Rana pustulosa']::text[]),
  ('Lithobates sierramadrensis','Pr',2427151,ARRAY['Lithobates sierramadrensis','Rana sierramadrensis']::text[]),
  ('Lithobates tlaloci','P',2427108,ARRAY['Lithobates tlaloci','Rana tlaloci']::text[]),
  ('Lithobates yavapaiensis','Pr',2427144,ARRAY['Lithobates yavapaiensis','Rana yavapaiensis']::text[]),
  ('Rana boylii','Pr',2426814,ARRAY['Rana boylii']::text[]),
  ('Rana draytonii','P',2426756,ARRAY['Rana draytonii','Rana lecontii','Rana nigricans','Rana longipes','Rana lecontei','Epirhexis longipes','Rana aurora draytoni','Rana (Aurorana) draytonii']::text[]),
  ('Rhinophrynus dorsalis','Pr',2426369,ARRAY['Rhinophrynus dorsalis']::text[]),
  ('Notophthalmus meridionalis','P',5218395,ARRAY['Notophthalmus meridionalis','Diemyctylus miniatus meridionalis','Notophthalmus meridionalis kallerti']::text[]),
  ('Siren intermedia','A',2432063,ARRAY['Siren intermedia','Siren intermedia texana']::text[]),
  ('Siren lacertina','A',2432068,ARRAY['Siren lacertina']::text[]),
  ('Caiman crocodilus','Pr',8953936,ARRAY['Caiman crocodilus','Caiman sclerops','Lacerta crocodilus']::text[]),
  ('Abronia bogerti','P',5226602,ARRAY['Abronia bogerti']::text[]),
  ('Abronia chiszari','P',5226594,ARRAY['Abronia chiszari']::text[]),
  ('Abronia deppii','A',5226613,ARRAY['Abronia deppii','Gerrhonotus deppii']::text[]),
  ('Abronia fuscolabialis','A',5226616,ARRAY['Abronia fuscolabialis','Abronia kalaina','Gerrhonotus fuscolabialis']::text[]),
  ('Abronia graminea','A',5226604,ARRAY['Abronia graminea','Abronia taeniata graminea','Gerrhonotus gramineus','Gerrhonotus taeniatus gramineus']::text[]),
  ('Abronia lythrochila','A',5226588,ARRAY['Abronia lythrochila']::text[]),
  ('Abronia matudai','A',5226607,ARRAY['Abronia matudai','Gerrhonotus matudai']::text[]),
  ('Abronia mitchelli','Pr',5226590,ARRAY['Abronia mitchelli']::text[]),
  ('Abronia mixteca','A',5226611,ARRAY['Abronia mixteca']::text[]),
  ('Abronia oaxacae','A',5226593,ARRAY['Abronia oaxacae','Gerrhonotus oaxacae']::text[]),
  ('Abronia ochoterenai','P',8409229,ARRAY['Abronia ochoterenai','Gerrhonotus vasconcelosii ochoterenai']::text[]),
  ('Abronia ornelasi','P',5226595,ARRAY['Abronia ornelasi']::text[]),
  ('Abronia reidi','P',5226606,ARRAY['Abronia reidi']::text[]),
  ('Abronia taeniata','Pr',9120742,ARRAY['Abronia taeniata','Gerrhonotus taeniatus']::text[]),
  ('Anguis ceroni','A',NULL,ARRAY['Anguis ceroni','Ophisaurus ceroni']::text[]),
  ('Anguis incomptus','P',5226645,ARRAY['Anguis incomptus','Ophisaurus incomptus']::text[]),
  ('Barisia imbricata','Pr',2468455,ARRAY['Barisia imbricata','Barisia imbricata imbricata','Gerrhonotus imbricatus','Gerrhonotus lichenigerus']::text[]),
  ('Barisia levicollis','Pr',2468474,ARRAY['Barisia levicollis','Gerrhonotus levicollis']::text[]),
  ('Barisia rudicollis','P',2468470,ARRAY['Barisia rudicollis','Gerrhonotus rudicollis']::text[]),
  ('Celestus enneagrammus','Pr',2468441,ARRAY['Celestus enneagrammus','Diploglossus chalybaeus','Diploglossus enneagrammus','Diploglossus steindachneri','Siderolamprus enneagrammus']::text[]),
  ('Celestus rozellae','Pr',2468421,ARRAY['Celestus rozellae','Diploglossus rozellae']::text[]),
  ('Elgaria kingii','Pr',2468284,ARRAY['Elgaria kingii','Gerrhonotus kingii']::text[]),
  ('Elgaria multicarinata','Pr',2468262,ARRAY['Elgaria multicarinata','Cordylus multi- carinatus','Gerrhonotus multicarinatus']::text[]),
  ('Elgaria paucicarinata','Pr',2468247,ARRAY['Elgaria paucicarinata','Gerrhonotus paucicarinatus']::text[]),
  ('Gerrhonotus liocephalus','Pr',2468304,ARRAY['Gerrhonotus liocephalus','Gerrhonotus liocephalus austrinus','Gerrhonotus liocephalus liocephalus','Gerrhonotus tesselatus','Scincus ventralis']::text[]),
  ('Gerrhonotus lugoi','A',2468298,ARRAY['Gerrhonotus lugoi','Barisia lugoi']::text[]),
  ('Gerrhonotus parvus','Pr',2468302,ARRAY['Gerrhonotus parvus','Elgaria parva']::text[]),
  ('Mesaspis antauges','Pr',11156498,ARRAY['Mesaspis antauges','Barisia antauges','Barisia modesta','Gerrhonotus antauges','Gerrhonotus modestus','Pterogasterus modestus','Abronia antauges']::text[]),
  ('Mesaspis gadovii','Pr',11162516,ARRAY['Mesaspis gadovii','Gerrhonotus gadovii','Abronia gadovii']::text[]),
  ('Mesaspis juarezi','Pr',11112070,ARRAY['Mesaspis juarezi','Barisia juarezi','Abronia juarezi']::text[]),
  ('Mesaspis moreletii','Pr',5226577,ARRAY['Mesaspis moreletii','Barisia moreleti','Gerrhonotus moreleti']::text[]),
  ('Mesaspis viridiflava','Pr',11197640,ARRAY['Mesaspis viridiflava','Barisia viridiflava','Gerrhonotus bocourti','Gerrhonotus obscurus','Gerrhonotus viridiflavus','Abronia viridiflava']::text[]),
  ('Anniella geronimensis','Pr',2471883,ARRAY['Anniella geronimensis']::text[]),
  ('Anniella stebbinsi','Pr',9090896,ARRAY['Anniella stebbinsi']::text[]),
  ('Bipes biporus','Pr',5222409,ARRAY['Bipes biporus','Euchirotes biporus']::text[]),
  ('Bipes canaliculatus','Pr',7356571,ARRAY['Bipes canaliculatus','Bipes alvarezi','Chamaesaura propus','Chirotes canaliculatus','Lacerta lumbricoides','Lacerta mexicana','Lacerta sulcata']::text[]),
  ('Bipes tridactylus','Pr',5222402,ARRAY['Bipes tridactylus','Hemichirotes tridactylus']::text[]),
  ('Boa constrictor','A',2464899,ARRAY['Boa constrictor']::text[]),
  ('Exiliboa placata','Pr',2450372,ARRAY['Exiliboa placata']::text[]),
  ('Lichanura trivirgata','A',2465153,ARRAY['Lichanura trivirgata','Charina trivirgata','Charina trivirgata roseofusca','Charina trivirgata saslowi','Charina trivirgata trivirgata','Lichanura myriolepis','Lichanura roseofusca','Lichanura roseofusca gracia','Lichanura trivirgata bostici','Lichanura trivirgata roseofusca']::text[]),
  ('Ungaliophis continentalis','Pr',2450364,ARRAY['Ungaliophis continentalis']::text[]),
  ('Caretta caretta','P',8894817,ARRAY['Caretta caretta','Caouana elongata','Caretta atra','Caretta gigas','Caretta nasuta','Chelonia pelasgorum','Testudo caouana','Testudo caretta','Testudo cephalo','Testudo marina','Testudo nasicornis','Thalassochelys corticata']::text[]),
  ('Chelonia mydas','P',2442225,ARRAY['Chelonia mydas','Caretta esculenta','Caretta thunbergii','Chelonia agassizii','Chelonia albiventer','Chelonia bicarinata','Chelonia formosa','Chelonia lachrymata','Chelonia lata','Chelonia maculosa','Chelonia marmorata','Chelonia mydas carrinegra','Chelonia tenuis','Chelonia virgata']::text[]),
  ('Eretmochelys imbricata','P',8841716,ARRAY['Eretmochelys imbricata','Caretta rostrata','Caretta squamosa','Chelonia griseam','Chelonia pseudo- caretta','Chelonia pseudo-mydas','Chelonia radiata','Eretmochelys squamata','Onychochelys kraussi','Testudo imbricata']::text[]),
  ('Lepidochelys kempii','P',2442165,ARRAY['Lepidochelys kempii','Lepidochelys olivacea kempi','Testudo mydas minor','Thalassochelys kempii']::text[]),
  ('Lepidochelys olivacea','P',2442153,ARRAY['Lepidochelys olivacea','Caretta remivaga','Cephalochelys oceanica','Chelonia dussumierii','Chelonia multiscutata','Chelonia olivacea','Thalassochelys controversa','Thalassochelys tarapacona']::text[]),
  ('Chelydra serpentina','Pr',2441905,ARRAY['Chelydra serpentina']::text[]),
  ('Chilomeniscus savagei','Pr',11198352,ARRAY['Chilomeniscus savagei','Sonora savagei']::text[]),
  ('Chilomeniscus stramineus','Pr',11143523,ARRAY['Chilomeniscus stramineus','Chilomeniscus cinctus','Chilomeniscus punctatisimus','Sonora straminea']::text[]),
  ('Coluber anthonyi','A',7930844,ARRAY['Coluber anthonyi','Masticophis anthonyi']::text[]),
  ('Coluber aurigulus','A',8926885,ARRAY['Coluber aurigulus','Drymobius aurigulus','Masticophis aurigulus','Masticophis aurigulus aurigulus']::text[]),
  ('Coluber barbouri','A',2452172,ARRAY['Coluber barbouri','Masticophis aurigulus barbouri','Masticophis barbouri']::text[]),
  ('Coluber constrictor','A',6161776,ARRAY['Coluber constrictor','Bascanion constrictor','Coryphodon constrictor']::text[]),
  ('Coluber flagellum','A',8433585,ARRAY['Coluber flagellum','Masticophis flagellum']::text[]),
  ('Coluber mentovarius subsp. variolosus','A',NULL,ARRAY['Coluber mentovarius subsp. variolosus']::text[]),
  ('Conopsis biserialis','A',5223658,ARRAY['Conopsis biserialis']::text[]),
  ('Ficimia ramirezi','Pr',2457136,ARRAY['Ficimia ramirezi']::text[]),
  ('Ficimia ruspator','Pr',2457132,ARRAY['Ficimia ruspator']::text[]),
  ('Geagras redimitus','Pr',2452639,ARRAY['Geagras redimitus','Tantilla depressa']::text[]),
  ('Gyalopion quadrangulare','Pr',2456690,ARRAY['Gyalopion quadrangulare','Ficimia quadrangularis','Gyalopion quadrangulare desertorum']::text[]),
  ('Lampropeltis alterna','A',5224476,ARRAY['Lampropeltis alterna','Lampropeltis mexicana alterna']::text[]),
  ('Lampropeltis getula','A',9799308,ARRAY['Lampropeltis getula','Coluber getulus']::text[]),
  ('Lampropeltis mexicana','A',5224471,ARRAY['Lampropeltis mexicana']::text[]),
  ('Lampropeltis pyromelana','A',9089978,ARRAY['Lampropeltis pyromelana']::text[]),
  ('Lampropeltis ruthveni','A',5224478,ARRAY['Lampropeltis ruthveni']::text[]),
  ('Lampropeltis triangulum','A',5224503,ARRAY['Lampropeltis triangulum','Coluber triangulum']::text[]),
  ('Lampropeltis zonata','A',5224449,ARRAY['Lampropeltis zonata','Lampropeltis herrerae','Lampropeltis zonata herrerae']::text[]),
  ('Leptophis ahaetulla','A',10362429,ARRAY['Leptophis ahaetulla','Coluber ahaetulla']::text[]),
  ('Leptophis diplotropis','A',5959530,ARRAY['Leptophis diplotropis','Ahaetulla diplotropis']::text[]),
  ('Leptophis mexicanus','A',5959548,ARRAY['Leptophis mexicanus']::text[]),
  ('Leptophis modestus','Pr',5959533,ARRAY['Leptophis modestus','Ahaetulla modesta','Leptophis mexicanus mexicanus']::text[]),
  ('Phyllorhynchus browni','Pr',2452643,ARRAY['Phyllorhynchus browni','Lytorhynchus brownii','Phyllorhynchus browni fortitus','Phyllorhynchus browni klauberi']::text[]),
  ('Pituophis deppei','A',9208361,ARRAY['Pituophis deppei']::text[]),
  ('Pseudelaphe phaescens','Pr',10193080,ARRAY['Pseudelaphe phaescens']::text[]),
  ('Rhinocheilus etheridgei','A',5789768,ARRAY['Rhinocheilus etheridgei','Rhinocheilus lecontei etheridge']::text[]),
  ('Salvadora bairdi','Pr',5224355,ARRAY['Salvadora bairdi']::text[]),
  ('Salvadora intermedia','Pr',5224351,ARRAY['Salvadora intermedia']::text[]),
  ('Salvadora lemniscata','Pr',5224348,ARRAY['Salvadora lemniscata','Salvadora pulcherrima']::text[]),
  ('Salvadora mexicana','Pr',5224356,ARRAY['Salvadora mexicana','Zamenis mexicanus']::text[]),
  ('Sonora aemula','Pr',2453082,ARRAY['Sonora aemula','Procinura aemula','Scolecophis aemulus']::text[]),
  ('Symphimus leucostomus','Pr',2452505,ARRAY['Symphimus leucostomus']::text[]),
  ('Symphimus mayae','Pr',2452501,ARRAY['Symphimus mayae']::text[]),
  ('Tantilla atriceps','A',2456524,ARRAY['Tantilla atriceps','Homalocranium atriceps']::text[]),
  ('Tantilla briggsi','A',2456416,ARRAY['Tantilla briggsi']::text[]),
  ('Tantilla calamarina','Pr',2456466,ARRAY['Tantilla calamarina','Geophis gertschi','Tantilla bimaculata']::text[]),
  ('Tantilla cascadae','A',2456398,ARRAY['Tantilla cascadae']::text[]),
  ('Tantilla coronadoi','Pr',2456531,ARRAY['Tantilla coronadoi']::text[]),
  ('Tantilla cuniculator','Pr',2456428,ARRAY['Tantilla cuniculator','Tantilla moesta cuniculator']::text[]),
  ('Tantilla deppei','A',9494929,ARRAY['Tantilla deppei','Homalocranium deppei']::text[]),
  ('Tantilla flavilineata','A',2456508,ARRAY['Tantilla flavilineata']::text[]),
  ('Tantilla gracilis','A',2456417,ARRAY['Tantilla gracilis']::text[]),
  ('Tantilla oaxacae','Pr',2456510,ARRAY['Tantilla oaxacae']::text[]),
  ('Tantilla rubra','Pr',2456422,ARRAY['Tantilla rubra','Homalocranium boulengeri','Tantilla miniata','Tantilla morgani']::text[]),
  ('Tantilla shawi','Pr',2456506,ARRAY['Tantilla shawi']::text[]),
  ('Tantilla slavensi','Pr',2456460,ARRAY['Tantilla slavensi']::text[]),
  ('Tantilla striata','Pr',2456431,ARRAY['Tantilla striata']::text[]),
  ('Tantilla tayrae','Pr',2456464,ARRAY['Tantilla tayrae']::text[]),
  ('Tantillita brevissima','Pr',2457753,ARRAY['Tantillita brevissima']::text[]),
  ('Tantillita lintoni','Pr',2457756,ARRAY['Tantillita lintoni']::text[]),
  ('Trimorphodon vilkinsonii','A',2455927,ARRAY['Trimorphodon vilkinsonii','Trimorphodon biscutatus vilkinsoni','Trimorphodon lambda vilkinsoni']::text[]),
  ('Corytophanes cristatus','Pr',2448667,ARRAY['Corytophanes cristatus','Agama cristata']::text[]),
  ('Corytophanes hernandesii','Pr',2448670,ARRAY['Corytophanes hernandesii','Corytophanes chamaeleopsis','Corytophanes hernandezii','Chamaeleopsis hernandesii','Chamaeleopsis mexicanus']::text[]),
  ('Corytophanes percarinatus','A',2448664,ARRAY['Corytophanes percarinatus']::text[]),
  ('Laemanctus longipes','Pr',2448651,ARRAY['Laemanctus longipes','Laemanctus de borrei']::text[]),
  ('Laemanctus serratus','Pr',2448652,ARRAY['Laemanctus serratus']::text[]),
  ('Crocodylus acutus','Pr',2441329,ARRAY['Crocodylus acutus','Crocodilus acutus','Crocodilus americanus','Crocodylus americanus']::text[]),
  ('Crocodylus moreletii','Pr',2441352,ARRAY['Crocodylus moreletii']::text[]),
  ('Crotaphytus collaris','A',2470616,ARRAY['Crotaphytus collaris','Agama collaris','Leiosaurus collaris']::text[]),
  ('Crotaphytus reticulatus','A',2470613,ARRAY['Crotaphytus reticulatus']::text[]),
  ('Gambelia wislizenii','Pr',8613410,ARRAY['Gambelia wislizenii','Crotaphytus fasciatus','Crotaphytus gambelii','Crotaphytus wislizenii']::text[]),
  ('Anolis allisoni','Pr',2467262,ARRAY['Anolis allisoni']::text[]),
  ('Anolis anisolepis','Pr',2467724,ARRAY['Anolis anisolepis','Norops anisolepis']::text[]),
  ('Anolis barkeri','Pr',2467655,ARRAY['Anolis barkeri','Norops barkeri']::text[]),
  ('Anolis biporcatus subsp. biporcatus','Pr',NULL,ARRAY['Anolis biporcatus subsp. biporcatus']::text[]),
  ('Anolis boulengerianus','Pr',2467840,ARRAY['Anolis boulengerianus','Anolis isthmicus','Norops isthmicus']::text[]),
  ('Anolis conspersus','Pr',2467913,ARRAY['Anolis conspersus','Anolis utowanae','Norops utowanae']::text[]),
  ('Anolis cuprinus','Pr',2467764,ARRAY['Anolis cuprinus','Anolis breedlovei','Norops breedlovei','Norops cuprinus']::text[]),
  ('Anolis cymbops','A',2467716,ARRAY['Anolis cymbops','Norops cymbops']::text[]),
  ('Anolis duellmani','Pr',4287415,ARRAY['Anolis duellmani']::text[]),
  ('Anolis dunni','A',2467636,ARRAY['Anolis dunni','Norops dunni']::text[]),
  ('Anolis gadovii','A',9206800,ARRAY['Anolis gadovii','Norops gadovii']::text[]),
  ('Anolis liogaster','Pr',2467885,ARRAY['Anolis liogaster','Anolis adleri','Norops adleri','Norops liogaster']::text[]),
  ('Anolis macrinii','Pr',9411344,ARRAY['Anolis macrinii','Norops macrinii']::text[]),
  ('Anolis matudai','A',2467701,ARRAY['Anolis matudai','Norops matudai']::text[]),
  ('Anolis megapholidotus','Pr',2467673,ARRAY['Anolis megapholidotus','Norops megapholidotus']::text[]),
  ('Anolis microlepidotus','A',4287417,ARRAY['Anolis microlepidotus','Anolis forbesi','Anolis forbesorum','Norops forbesi','Norops microlepidotus']::text[]),
  ('Anolis milleri','A',2467521,ARRAY['Anolis milleri','Norops milleri']::text[]),
  ('Anolis naufragus','Pr',4287423,ARRAY['Anolis naufragus','Norops naufragus']::text[]),
  ('Anolis nebuloides','Pr',9502482,ARRAY['Anolis nebuloides','Anolis simmonsi','Norops nebuloides','Norops simmonsi']::text[]),
  ('Anolis omiltemanus','Pr',2467685,ARRAY['Anolis omiltemanus','Norops omiltemanus']::text[]),
  ('Anolis parvicirculatus','A',4287421,ARRAY['Anolis parvicirculatus','Anolis parvicirculata','Norops parvicirculata']::text[]),
  ('Anolis pentaprion','Pr',2467720,ARRAY['Anolis pentaprion','Anolis panamensis','Norops pentaprion']::text[]),
  ('Anolis pygmaeus','Pr',2467969,ARRAY['Anolis pygmaeus','Norops pygmaeus']::text[]),
  ('Anolis rubiginosus','Pr',9471600,ARRAY['Anolis rubiginosus','Anolis polyrhachis','Norops polyrhachis']::text[]),
  ('Anolis schiedii','Pr',2467689,ARRAY['Anolis schiedii','Dactyloa schiedii','Norops schiedii']::text[]),
  ('Anolis subocularis','Pr',4287422,ARRAY['Anolis subocularis','Norops subocularis']::text[]),
  ('Anolis taylori','Pr',2467638,ARRAY['Anolis taylori','Norops taylori']::text[]),
  ('Dermatemys mawii','P',2442495,ARRAY['Dermatemys mawii','Dermatemys abnormis','Dermatemys salvinii','Emys berardii','Limnochelone micrura']::text[]),
  ('Dermochelys coriacea','P',9789983,ARRAY['Dermochelys coriacea','Dermatochelys porcata','Dermochelys atlantica','Dermochelys coriacea schlegeli','Sphargis angusta','Sphargis mercurialis','Testudo arcuata','Testudo coriacea','Testudo lutaria','Testudo lyra','Testudo tuberculata']::text[]),
  ('Anelytropsis papillosus','A',2451717,ARRAY['Anelytropsis papillosus']::text[]),
  ('Adelphicos latifasciatum','Pr',2454349,ARRAY['Adelphicos latifasciatum','Adelphicos veraepacis latifasciatus']::text[]),
  ('Adelphicos nigrilatum','Pr',2454330,ARRAY['Adelphicos nigrilatum','Adelphicos veraepacis nigrilatus']::text[]),
  ('Adelphicos sargii','Pr',10785306,ARRAY['Adelphicos sargii','Adelphicos quadrivirgatum sargii','Rhegnops sargii']::text[]),
  ('Cryophis hallbergi','A',2456376,ARRAY['Cryophis hallbergi']::text[]),
  ('Chersodromus liebmanni','Pr',2456363,ARRAY['Chersodromus liebmanni','Chersodromus nigricans','Dirosema collare']::text[]),
  ('Chersodromus rubriventris','Pr',2456361,ARRAY['Chersodromus rubriventris']::text[]),
  ('Dipsas brevifacies','Pr',5223412,ARRAY['Dipsas brevifacies','Tropidodipsas brevifacies']::text[]),
  ('Dipsas gaigeae','Pr',5223416,ARRAY['Dipsas gaigeae','Sibynomorphus gaigeae']::text[]),
  ('Enulius oligostichus','Pr',2459445,ARRAY['Enulius oligostichus']::text[]),
  ('Geophis anocularis','Pr',2453705,ARRAY['Geophis anocularis','Catostoma anoculare']::text[]),
  ('Geophis bicolor','Pr',2453754,ARRAY['Geophis bicolor','Catostoma bicolor','Dirosema bicolor','Rhabdosoma bicolor']::text[]),
  ('Geophis blanchardi','Pr',2453709,ARRAY['Geophis blanchardi']::text[]),
  ('Geophis cancellatus','Pr',2453710,ARRAY['Geophis cancellatus']::text[]),
  ('Geophis chalybeus','Pr',2453757,ARRAY['Geophis chalybeus','Atractus chalybeus','Catostoma chalybaeum','Elapoides chalybaeus','Rhabdosoma guttulatum']::text[]),
  ('Geophis dubius','Pr',2453685,ARRAY['Geophis dubius','Atractus dubius','Catostoma dubium','Geophidium dubium','Geophis fuscus']::text[]),
  ('Geophis duellmani','Pr',2453660,ARRAY['Geophis duellmani']::text[]),
  ('Geophis incomptus','Pr',2453665,ARRAY['Geophis incomptus']::text[]),
  ('Geophis isthmicus','Pr',2453748,ARRAY['Geophis isthmicus','Atractus isthmicus','Atractus zebrinus','Geophis zebrina','Rhabdosoma zebrinum']::text[]),
  ('Geophis laticinctus','Pr',2453707,ARRAY['Geophis laticinctus','Geophis laticinctus albiventris']::text[]),
  ('Geophis laticollaris','Pr',2453667,ARRAY['Geophis laticollaris']::text[]),
  ('Geophis latifrontalis','Pr',2453759,ARRAY['Geophis latifrontalis','Atractus latifrontalis','Geophis semiannulatus']::text[]),
  ('Geophis maculiferus','Pr',2453671,ARRAY['Geophis maculiferus']::text[]),
  ('Geophis mutitorques','Pr',2453781,ARRAY['Geophis mutitorques','Atractus longiceps','Geophis longiceps','Rhabdosoma longiceps','Rhabdosoma mutitorques']::text[]),
  ('Geophis nasalis','Pr',2453672,ARRAY['Geophis nasalis','Catostoma nasale','Rhabdosoma nasale']::text[]),
  ('Geophis nigrocinctus','Pr',2453791,ARRAY['Geophis nigrocinctus']::text[]),
  ('Geophis omiltemanus','Pr',2453712,ARRAY['Geophis omiltemanus','Atractus omiltemanus','Catostoma omiltemanum','Dirosema omiltemanum','Geophis omiltemana']::text[]),
  ('Geophis petersii','Pr',2453729,ARRAY['Geophis petersii','Catostoma petersi','Geophis petersi']::text[]),
  ('Geophis pyburni','Pr',2453794,ARRAY['Geophis pyburni']::text[]),
  ('Geophis russatus','Pr',2453732,ARRAY['Geophis russatus','Geophis sallaei russatus']::text[]),
  ('Geophis sallaei','Pr',2453668,ARRAY['Geophis sallaei','Catostoma sallaei']::text[]),
  ('Geophis sieboldi','Pr',2453698,ARRAY['Geophis sieboldi','Catostoma sieboldii','Elapoides sieboldii','Ninia sieboldi']::text[]),
  ('Geophis tarascae','Pr',2453747,ARRAY['Geophis tarascae']::text[]),
  ('Heterodon nasicus','Pr',5223725,ARRAY['Heterodon nasicus']::text[]),
  ('Hypsiglena affinis','Pr',7700040,ARRAY['Hypsiglena affinis','Hypsiglena torquata affinis']::text[]),
  ('Hypsiglena catalinae','Pr',9326308,ARRAY['Hypsiglena catalinae']::text[]),
  ('Hypsiglena chlorophaea','Pr',8015329,ARRAY['Hypsiglena chlorophaea','Hypsiglena torquata chlorophaea']::text[]),
  ('Hypsiglena jani','Pr',9590300,ARRAY['Hypsiglena jani','Hypsiglena torquata jani']::text[]),
  ('Hypsiglena ochrorhyncha','Pr',NULL,ARRAY['Hypsiglena ochrorhyncha','Hypsiglena torquata ochrorhyncha']::text[]),
  ('Hypsiglena slevini','A',2454031,ARRAY['Hypsiglena slevini','Eridiphas marcosensis','Eridiphas slevini','Eridiphas slevini marcosensis']::text[]),
  ('Hypsiglena unaocularus','Pr',9253666,ARRAY['Hypsiglena unaocularus']::text[]),
  ('Hypsiglena torquata','Pr',9230860,ARRAY['Hypsiglena torquata','Leptodeira torquata']::text[]),
  ('Imantodes cenchoa','Pr',8960303,ARRAY['Imantodes cenchoa','Coluber cenchoa']::text[]),
  ('Imantodes gemmistratus','Pr',8914796,ARRAY['Imantodes gemmistratus','Dipsas gracillima','Dipsas splendida','Himantodes gemmistratus']::text[]),
  ('Imantodes tenuissimus','Pr',2458674,ARRAY['Imantodes tenuissimus','Himantodes tenuissimus']::text[]),
  ('Leptodeira annulata','Pr',2454954,ARRAY['Leptodeira annulata','Coluber annulatus']::text[]),
  ('Leptodeira maculata','Pr',2454952,ARRAY['Leptodeira maculata','Leptodeira albofusca','Leptodeira annulata cussiliris','Leptodeira cussiliris','Leptodeira septentrionalis maculata']::text[]),
  ('Leptodeira uribei','Pr',7566014,ARRAY['Leptodeira uribei','Pseudoleptodeira uribei']::text[]),
  ('Pliocercus elapoides','A',2455379,ARRAY['Pliocercus elapoides','Pliocercus andrewsi','Pliocercus bicolor','Urotheca andrewsi','Urotheca bicolor']::text[]),
  ('Pseudoleptodeira latifasciata','Pr',2459439,ARRAY['Pseudoleptodeira latifasciata','Hypsiglena latifasciata']::text[]),
  ('Rhadinaea bogertorum','Pr',5959352,ARRAY['Rhadinaea bogertorum']::text[]),
  ('Rhadinaea cuneata','Pr',5959371,ARRAY['Rhadinaea cuneata']::text[]),
  ('Rhadinaea forbesi','Pr',5959373,ARRAY['Rhadinaea forbesi']::text[]),
  ('Rhadinaea hesperia','Pr',5959379,ARRAY['Rhadinaea hesperia','Rhadinaea hesperia baileyi','Rhadinaea hesperia hesperia']::text[]),
  ('Rhadinaea macdougalli','Pr',5959345,ARRAY['Rhadinaea macdougalli']::text[]),
  ('Rhadinaea marcellae','Pr',5959383,ARRAY['Rhadinaea marcellae']::text[]),
  ('Rhadinaea montana','Pr',5959347,ARRAY['Rhadinaea montana']::text[]),
  ('Rhadinaea myersi','Pr',5959384,ARRAY['Rhadinaea myersi']::text[]),
  ('Rhadinaea omiltemana','Pr',5959364,ARRAY['Rhadinaea omiltemana']::text[]),
  ('Rhadinaea quinquelineata','Pr',5959353,ARRAY['Rhadinaea quinquelineata']::text[]),
  ('Rhadinella kanalchutchan','Pr',8086368,ARRAY['Rhadinella kanalchutchan','Rhadinaea kanalchutchan']::text[]),
  ('Rhadinella schistosa','Pr',5959386,ARRAY['Rhadinella schistosa','Rhadinaea schistosa']::text[]),
  ('Rhadinophanes monticola','Pr',2453656,ARRAY['Rhadinophanes monticola']::text[]),
  ('Tantalophis discolor','A',2458292,ARRAY['Tantalophis discolor','Leptodeira discolor']::text[]),
  ('Tropidodipsas annulifera','Pr',2458273,ARRAY['Tropidodipsas annulifera','Sibon annulifera']::text[]),
  ('Tropidodipsas philippii','Pr',2456590,ARRAY['Tropidodipsas philippii','Sibon philippi']::text[]),
  ('Tropidodipsas sartorii subsp. macdougalli','Pr',9075111,ARRAY['Tropidodipsas sartorii subsp. macdougalli','Sibon sartorii macdougalli']::text[]),
  ('Tropidodipsas zweifeli','Pr',2456587,ARRAY['Tropidodipsas zweifeli','Sibon zweifeli']::text[]),
  ('Micruroides euryxanthus','A',2470302,ARRAY['Micruroides euryxanthus','Elaps euryxanthus']::text[]),
  ('Micrurus bogerti','Pr',5227027,ARRAY['Micrurus bogerti']::text[]),
  ('Micrurus browni','Pr',5226983,ARRAY['Micrurus browni','Micrurus nigrocinctus browni']::text[]),
  ('Micrurus diastema','Pr',9073302,ARRAY['Micrurus diastema','Elaps diastema']::text[]),
  ('Micrurus distans','Pr',9588897,ARRAY['Micrurus distans','Elaps distans']::text[]),
  ('Micrurus elegans','Pr',5226967,ARRAY['Micrurus elegans','Elaps elegans']::text[]),
  ('Micrurus ephippifer','Pr',5226880,ARRAY['Micrurus ephippifer','Elaps ephippifer']::text[]),
  ('Micrurus laticollaris','Pr',5226910,ARRAY['Micrurus laticollaris']::text[]),
  ('Micrurus limbatus','Pr',5227023,ARRAY['Micrurus limbatus']::text[]),
  ('Micrurus nebularis','Pr',5226896,ARRAY['Micrurus nebularis']::text[]),
  ('Micrurus nigrocinctus subsp. zunilensis','Pr',5226856,ARRAY['Micrurus nigrocinctus subsp. zunilensis']::text[]),
  ('Micrurus proximans','Pr',5226913,ARRAY['Micrurus proximans','Micrurus diastema proximans']::text[]),
  ('Chrysemys picta','A',2443133,ARRAY['Chrysemys picta','Testudo picta']::text[]),
  ('Pseudemys gorzugi','A',2442831,ARRAY['Pseudemys gorzugi','Pseudemys concinna gorzugi']::text[]),
  ('Terrapene carolina','Pr',2443173,ARRAY['Terrapene carolina']::text[]),
  ('Terrapene coahuila','P',2443167,ARRAY['Terrapene coahuila']::text[]),
  ('Terrapene nelsoni','Pr',2443163,ARRAY['Terrapene nelsoni']::text[]),
  ('Terrapene ornata','Pr',2443168,ARRAY['Terrapene ornata','Cistudo ornata']::text[]),
  ('Trachemys scripta subsp. elegans','Pr',6157026,ARRAY['Trachemys scripta subsp. elegans','Emys elegans','Emys holbrooki','Emys sanguinolenta','Pseudemys scripta elegans','Trachemys elegans','Trachemys lineata']::text[]),
  ('Coleonyx brevis','Pr',2447240,ARRAY['Coleonyx brevis','Coleonyx variegatus brevis']::text[]),
  ('Coleonyx elegans','A',2447255,ARRAY['Coleonyx elegans','Coleonyx coleonyx','Gymnodactylus scapularis']::text[]),
  ('Coleonyx reticulatus','Pr',2447254,ARRAY['Coleonyx reticulatus']::text[]),
  ('Coleonyx variegatus','Pr',2447244,ARRAY['Coleonyx variegatus','Stenodactylus variegatus']::text[]),
  ('Rhinoclemmys areolata','A',2443675,ARRAY['Rhinoclemmys areolata','Emys areolata','Geoemyda areolata']::text[]),
  ('Rhinoclemmys pulcherrima','A',2443680,ARRAY['Rhinoclemmys pulcherrima','Geoemyda pulcherrima']::text[]),
  ('Rhinoclemmys rubida','Pr',2443638,ARRAY['Rhinoclemmys rubida','Geoemyda rubida']::text[]),
  ('Gymnophthalmus speciosus','Pr',2450891,ARRAY['Gymnophthalmus speciosus','Blepharactisis speciosa']::text[]),
  ('Heloderma horridum','A',2460820,ARRAY['Heloderma horridum','Trachyderma horridum']::text[]),
  ('Heloderma suspectum','A',2460817,ARRAY['Heloderma suspectum']::text[]),
  ('Ctenosaura acanthura','Pr',2459559,ARRAY['Ctenosaura acanthura','Ctenosaura teres','Cyclura acanthura','Cyclura denticulata','Cyclura teres','Lacerta acanthura','Uromastyx acanthurus']::text[]),
  ('Ctenosaura clarki','A',2459573,ARRAY['Ctenosaura clarki','Enyaliosaurus clarki']::text[]),
  ('Ctenosaura defensor','P',2459587,ARRAY['Ctenosaura defensor','Cachryx defensor','Ctenosaura erythromelas','Enyaliosaurus defensor']::text[]),
  ('Ctenosaura hemilopha','Pr',2459589,ARRAY['Ctenosaura hemilopha','Ctenosaura hemilopha hemilopha','Ctenosaura hemilopha insulana','Ctenosaura hemilopha interrupta','Ctenosaura insulana','Cyclura hemilopha']::text[]),
  ('Ctenosaura oaxacana','A',2459607,ARRAY['Ctenosaura oaxacana']::text[]),
  ('Ctenosaura pectinata','A',2459612,ARRAY['Ctenosaura pectinata','Ctenosaura brachylopha','Ctenosaura brevirostris','Ctenosaura teres brachylopha','Cyclura pectinata']::text[]),
  ('Ctenosaura similis','A',2459603,ARRAY['Ctenosaura similis','Ctenosaura completa','Iguana similis']::text[]),
  ('Iguana iguana','Pr',2459658,ARRAY['Iguana iguana','Iguana caerulea','Iguana emarginata','Iguana lophyroides','Iguana minima','Iguana sapidissima','Iguana squamosa','Iguana tuberculata','Iguana viridis','Iguana vulgaris','Lacerta iguana']::text[]),
  ('Sauromalus ater','Pr',2459705,ARRAY['Sauromalus ater','Sauromalus australis','Sauromalus interbrachialis','Sauromalus obesus']::text[]),
  ('Sauromalus hispidus','A',2459711,ARRAY['Sauromalus hispidus']::text[]),
  ('Sauromalus klauberi','A',2459708,ARRAY['Sauromalus klauberi','Sauromalus ater klauberi']::text[]),
  ('Sauromalus slevini','A',2459710,ARRAY['Sauromalus slevini']::text[]),
  ('Sauromalus varius','A',2459712,ARRAY['Sauromalus varius']::text[]),
  ('Kinosternon acutum','Pr',2442388,ARRAY['Kinosternon acutum','Cinosternon effeldtii','Cinosternum berendtianum','Kinosternon scorpioides acuta']::text[]),
  ('Kinosternon alamosae','Pr',2442435,ARRAY['Kinosternon alamosae']::text[]),
  ('Kinosternon herrerai','Pr',2442458,ARRAY['Kinosternon herrerai']::text[]),
  ('Kinosternon hirtipes','Pr',9400453,ARRAY['Kinosternon hirtipes']::text[]),
  ('Kinosternon integrum','Pr',2442447,ARRAY['Kinosternon integrum','Cinosternon guanajuantense','Cinosternon rostellum','Kinosternon scorpioides integrum']::text[]),
  ('Kinosternon leucostomum','Pr',2442350,ARRAY['Kinosternon leucostomum']::text[]),
  ('Kinosternon oaxacae','Pr',2442412,ARRAY['Kinosternon oaxacae']::text[]),
  ('Kinosternon scorpioides','Pr',2442361,ARRAY['Kinosternon scorpioides','Testudo scorpioides']::text[]),
  ('Kinosternon sonoriense subsp. longifemorale','P',6156858,ARRAY['Kinosternon sonoriense subsp. longifemorale']::text[]),
  ('Kinosternon vogti sp. nov.','P',11211119,ARRAY['Kinosternon vogti']::text[]),
  ('Rena bressoni','Pr',5789737,ARRAY['Rena bressoni','Leptotyphlops bressoni']::text[]),
  ('Loxocemus bicolor','Pr',2448616,ARRAY['Loxocemus bicolor','Loxocemus sumichrasti','Plastoseryx bronni']::text[]),
  ('Adelophis copei','Pr',2458189,ARRAY['Adelophis copei']::text[]),
  ('Adelophis foxi','Pr',2458188,ARRAY['Adelophis foxi']::text[]),
  ('Nerodia erythrogaster','A',5223362,ARRAY['Nerodia erythrogaster','Coluber erythrogaster','Natrix erythrogaster','Nerodia erythrogaster alta','Nerodia erythrogaster bogerti']::text[]),
  ('Thamnophis chrysocephalus','A',2457600,ARRAY['Thamnophis chrysocephalus','Eutaenia chrysocephala','Thamnophis eburatus']::text[]),
  ('Thamnophis cyrtopsis','A',2457562,ARRAY['Thamnophis cyrtopsis','Eutaenia cyrtopsis','Thamnophis eques cyrtopsis']::text[]),
  ('Thamnophis elegans','A',2457545,ARRAY['Thamnophis elegans','Eutaenia elegans']::text[]),
  ('Thamnophis eques','A',2457655,ARRAY['Thamnophis eques','Coluber eques','Eutaenia insigniarum']::text[]),
  ('Thamnophis exsul','A',2457616,ARRAY['Thamnophis exsul']::text[]),
  ('Thamnophis godmani','A',2457617,ARRAY['Thamnophis godmani','Eutaenia godmanii','Thamnophis scalaris godmani']::text[]),
  ('Thamnophis hammondii','A',2457494,ARRAY['Thamnophis hammondii','Eutaenia hammondi','Thamnophis couchii hammondii','Thamnophis digueti','Thamnophis elegans hammondii']::text[]),
  ('Thamnophis marcianus','A',9342283,ARRAY['Thamnophis marcianus','Eutaenia marciana','Eutainia marciana','Thamnophis bovalli','Thamnophis ruthveni']::text[]),
  ('Thamnophis melanogaster','A',2457500,ARRAY['Thamnophis melanogaster','Nerodia melanogaster']::text[]),
  ('Thamnophis mendax','A',2457574,ARRAY['Thamnophis mendax']::text[]),
  ('Thamnophis nigronuchalis','Pr',5789711,ARRAY['Thamnophis nigronuchalis','Thamnophis rufipunctatus nigronuchalis']::text[]),
  ('Thamnophis proximus','A',2457575,ARRAY['Thamnophis proximus','Coluber proximus','Eutaenia proxima','Thamnophis sauritus','Thamnophis sauritus proximus']::text[]),
  ('Thamnophis scalaris','A',2457518,ARRAY['Thamnophis scalaris']::text[]),
  ('Thamnophis scaliger','A',2457598,ARRAY['Thamnophis scaliger','Thamnophis scalaris scaliger']::text[]),
  ('Thamnophis sirtalis','Pr',2457522,ARRAY['Thamnophis sirtalis','Coluber sirtalis','Eutaenia sirtalis','Eutainia concinna','Eutainia dorsalis','Eutainia infernalis','Eutainia pickeringii']::text[]),
  ('Thamnophis sumichrasti','A',8578199,ARRAY['Thamnophis sumichrasti','Eutaenia sumichrasti']::text[]),
  ('Callisaurus draconoides','A',2451459,ARRAY['Callisaurus draconoides','Callisaurus draconoides splendidus']::text[]),
  ('Cophosaurus texanus','A',2451472,ARRAY['Cophosaurus texanus','Holbrookia affinis','Holbrookia texana']::text[]),
  ('Holbrookia lacerata','A',2451451,ARRAY['Holbrookia lacerata','Holbrookia maculata lacerata']::text[]),
  ('Petrosaurus mearnsi','Pr',2451121,ARRAY['Petrosaurus mearnsi','Petrosaurus mearnsi mearnsi','Uta mearnsi']::text[]),
  ('Petrosaurus thalassinus','Pr',2451126,ARRAY['Petrosaurus thalassinus','Petrosaurus thalassinus thalassinus','Uta thalassina']::text[]),
  ('Phrynosoma asio','Pr',5222411,ARRAY['Phrynosoma asio','Batrachosoma asio','Phrynosoma spinimentum']::text[]),
  ('Phrynosoma braconnieri','Pr',5222428,ARRAY['Phrynosoma braconnieri']::text[]),
  ('Phrynosoma cerroense','A',5222454,ARRAY['Phrynosoma cerroense']::text[]),
  ('Phrynosoma mcallii','A',5222418,ARRAY['Phrynosoma mcallii','Anota m´calli','Doliosaurus m´calli']::text[]),
  ('Phrynosoma orbiculare','A',8988031,ARRAY['Phrynosoma orbiculare','Agama orbicularis','Lacerta orbicularis','Phrynosoma orbiculare alticola']::text[]),
  ('Phrynosoma taurus','A',7426084,ARRAY['Phrynosoma taurus']::text[]),
  ('Sceloporus adleri','Pr',2451259,ARRAY['Sceloporus adleri']::text[]),
  ('Sceloporus angustus','A',2451409,ARRAY['Sceloporus angustus','Sator angustus']::text[]),
  ('Sceloporus asper','Pr',2451320,ARRAY['Sceloporus asper','Sceloporus obscurus']::text[]),
  ('Sceloporus cozumelae','Pr',2451377,ARRAY['Sceloporus cozumelae']::text[]),
  ('Sceloporus cryptus','Pr',2451339,ARRAY['Sceloporus cryptus']::text[]),
  ('Sceloporus exsul','A',2451161,ARRAY['Sceloporus exsul']::text[]),
  ('Sceloporus grammicus','Pr',2451167,ARRAY['Sceloporus grammicus','Sceloporus pleurostictus','Tropidolepis pleurostictus','Tropidurus grammicus']::text[]),
  ('Sceloporus grandaevus','A',2451354,ARRAY['Sceloporus grandaevus','Sator grandaevus']::text[]),
  ('Sceloporus hunsakeri','A',2451292,ARRAY['Sceloporus hunsakeri']::text[]),
  ('Sceloporus insignis','Pr',2451233,ARRAY['Sceloporus insignis']::text[]),
  ('Sceloporus licki','A',2451340,ARRAY['Sceloporus licki','Sceloporus orcutti licki']::text[]),
  ('Sceloporus lineatulus','A',2451315,ARRAY['Sceloporus lineatulus','Sceloporus magister lineatulus']::text[]),
  ('Sceloporus macdougalli','Pr',2451217,ARRAY['Sceloporus macdougalli']::text[]),
  ('Sceloporus maculosus','Pr',2451162,ARRAY['Sceloporus maculosus']::text[]),
  ('Sceloporus megalepidurus','Pr',2451272,ARRAY['Sceloporus megalepidurus','Sceloporus megalepidurus megalepidurus']::text[]),
  ('Sceloporus ornatus','A',2451150,ARRAY['Sceloporus ornatus']::text[]),
  ('Sceloporus salvini','A',2451279,ARRAY['Sceloporus salvini']::text[]),
  ('Sceloporus serrifer subsp. prezygus','A',6159798,ARRAY['Sceloporus serrifer subsp. prezygus']::text[]),
  ('Sceloporus stejnegeri','Pr',2451317,ARRAY['Sceloporus stejnegeri']::text[]),
  ('Sceloporus subpictus','A',2451220,ARRAY['Sceloporus subpictus']::text[]),
  ('Sceloporus tanneri','A',2451283,ARRAY['Sceloporus tanneri']::text[]),
  ('Sceloporus vandenburgianus','Pr',NULL,ARRAY['Sceloporus vandenburgianus','Sceloporus graciosus vandenburgianus']::text[]),
  ('Sceloporus zosteromus','Pr',2451318,ARRAY['Sceloporus zosteromus','Sceloporus magister zosteromus','Sceloporus rufidorsum']::text[]),
  ('Uma exsul','P',2451140,ARRAY['Uma exsul']::text[]),
  ('Uma notata','P',2451135,ARRAY['Uma notata']::text[]),
  ('Uma paraphygas','P',2451142,ARRAY['Uma paraphygas']::text[]),
  ('Urosaurus lahtelai','A',2451507,ARRAY['Urosaurus lahtelai']::text[]),
  ('Urosaurus nigricaudus','A',NULL,ARRAY['Urosaurus nigricaudus','Urosaurus microscutatus','Uta microscutata','Uta nigricauda','Uta parviscutata']::text[]),
  ('Uta nolascensis','A',2451041,ARRAY['Uta nolascensis']::text[]),
  ('Uta palmeri','A',2451024,ARRAY['Uta palmeri']::text[]),
  ('Uta squamata','A',2451044,ARRAY['Uta squamata']::text[]),
  ('Uta stansburiana','A',2451029,ARRAY['Uta stansburiana','Uta antiqua','Uta concinna','Uta mannophora','Uta stellata']::text[]),
  ('Phyllodactylus bordai','Pr',5959816,ARRAY['Phyllodactylus bordai']::text[]),
  ('Phyllodactylus bugastrolepis','A',5959870,ARRAY['Phyllodactylus bugastrolepis']::text[]),
  ('Phyllodactylus davisi','A',5959873,ARRAY['Phyllodactylus davisi']::text[]),
  ('Phyllodactylus delcampoi','A',5959850,ARRAY['Phyllodactylus delcampoi']::text[]),
  ('Phyllodactylus duellmani','Pr',5959874,ARRAY['Phyllodactylus duellmani']::text[]),
  ('Phyllodactylus homolepidurus','Pr',5959826,ARRAY['Phyllodactylus homolepidurus']::text[]),
  ('Phyllodactylus muralis','Pr',5959857,ARRAY['Phyllodactylus muralis']::text[]),
  ('Phyllodactylus nocticolus','Pr',5959828,ARRAY['Phyllodactylus nocticolus','Phyllodactylus xanti nocticolus']::text[]),
  ('Phyllodactylus partidus','Pr',5959809,ARRAY['Phyllodactylus partidus']::text[]),
  ('Phyllodactylus paucituberculatus','A',5959860,ARRAY['Phyllodactylus paucituberculatus']::text[]),
  ('Phyllodactylus unctus','Pr',5959871,ARRAY['Phyllodactylus unctus','Diplodactylus unctus']::text[]),
  ('Phyllodactylus xanti','Pr',5959812,ARRAY['Phyllodactylus xanti','Phyllodactylus angelensis','Phyllodactylus apricus','Phyllodactylus santacruzensis','Phyllodactylus tinklei']::text[]),
  ('Thecadactylus rapicauda','Pr',2445829,ARRAY['Thecadactylus rapicauda','Gekko rapicauda']::text[]),
  ('Mesoscincus altamirani','Pr',2461061,ARRAY['Mesoscincus altamirani','Eumeces altamirani']::text[]),
  ('Plestiodon colimensis','Pr',5789617,ARRAY['Plestiodon colimensis','Eumeces colimensis']::text[]),
  ('Plestiodon copei','Pr',5789612,ARRAY['Plestiodon copei','Eumeces copei']::text[]),
  ('Plestiodon dugesii','Pr',5789626,ARRAY['Plestiodon dugesii','Eumeces dugesii']::text[]),
  ('Plestiodon gilberti','Pr',5789627,ARRAY['Plestiodon gilberti','Eumeces gilberti','Eumeces skiltonianus']::text[]),
  ('Plestiodon lagunensis','Pr',5789614,ARRAY['Plestiodon lagunensis','Eumeces lagunensis','Plestiodon skiltonianus lagunensis']::text[]),
  ('Plestiodon lynxe','Pr',5789620,ARRAY['Plestiodon lynxe','Eumeces lynxe','Eumeces lynxe lynxe','Plestiodon quinquelineatum','Scincus quinquelineatus']::text[]),
  ('Plestiodon multilineatus','Pr',5789615,ARRAY['Plestiodon multilineatus','Eumeces multilineatus']::text[]),
  ('Plestiodon multivirgatus','Pr',5960567,ARRAY['Plestiodon multivirgatus','Eumeces gaigei','Eumeces multivirgatus','Eumeces taylori']::text[]),
  ('Plestiodon ochoterenae','Pr',5789616,ARRAY['Plestiodon ochoterenae','Eumeces ochoterenae']::text[]),
  ('Plestiodon parviauriculatus','Pr',5789629,ARRAY['Plestiodon parviauriculatus','Eumeces parviauriculatus']::text[]),
  ('Scincella forbesora','Pr',NULL,ARRAY['Scincella forbesora','Leiolopisma forbesorum','Scincella gemmingeri forbesorum']::text[]),
  ('Scincella lateralis','Pr',2461434,ARRAY['Scincella lateralis','Leiolopisma laterale','Scincus lateralis']::text[]),
  ('Scincella silvicola','A',2461368,ARRAY['Scincella silvicola','Leiolopisma silvicolum']::text[]),
  ('Aristelliger georgeensis','Pr',2448206,ARRAY['Aristelliger georgeensis','Aristelliger irregularis','Idiodactylus georgeensis']::text[]),
  ('Gonatodes albogularis','Pr',2447609,ARRAY['Gonatodes albogularis','Gonatodes fuscus','Gymnodactylus albogularis']::text[]),
  ('Sphaerodactylus glaucus','Pr',2445199,ARRAY['Sphaerodactylus glaucus']::text[]),
  ('Claudius angustatus','P',5220399,ARRAY['Claudius angustatus','Claudius megalocephalus']::text[]),
  ('Staurotypus salvinii','Pr',5960965,ARRAY['Staurotypus salvinii','Claudius severus','Staurotypus marmoratus']::text[]),
  ('Staurotypus triporcatus','A',5960971,ARRAY['Staurotypus triporcatus','Claudius pictus','Terrapene triporcata']::text[]),
  ('Aspidoscelis bacata','Pr',NULL,ARRAY['Aspidoscelis bacata','Cnemidophorus bacatus','Cnemidophorus tigris bacatus']::text[]),
  ('Aspidoscelis calidipes','Pr',2472436,ARRAY['Aspidoscelis calidipes','Cnemidophorus calidipes']::text[]),
  ('Aspidoscelis cana','A',NULL,ARRAY['Aspidoscelis cana','Cnemidophorus canus']::text[]),
  ('Aspidoscelis catalinensis','Pr',NULL,ARRAY['Aspidoscelis catalinensis','Cnemidophorus catalinensis']::text[]),
  ('Aspidoscelis celeripes','Pr',NULL,ARRAY['Aspidoscelis celeripes','Cnemidophorus celeripes']::text[]),
  ('Aspidoscelis ceralbensis','Pr',2472478,ARRAY['Aspidoscelis ceralbensis','Cnemidophorus ceralbensis','Verticaria ceralbensis']::text[]),
  ('Aspidoscelis communis','Pr',2472449,ARRAY['Aspidoscelis communis','Cnemidophorus communis','Cnemidophorus communis copei','Cnemidophorus communis occidentalis','Cnemidophorus sacki communis']::text[]),
  ('Aspidoscelis costata','Pr',NULL,ARRAY['Aspidoscelis costata','Cnemidophorus alpinus','Cnemidophorus costatus']::text[]),
  ('Aspidoscelis cozumela','A',5789651,ARRAY['Aspidoscelis cozumela','Cnemidophorus cozumela','Cnemidophorus deppii cozumelus']::text[]),
  ('Aspidoscelis danheimae','A',2472417,ARRAY['Aspidoscelis danheimae','Aspidoscelis hyperythra danheimae','Cnemidophorus danheimae','Cnemidophorus hyperythrus danheimae','Verticaria sericea']::text[]),
  ('Aspidoscelis espiritensis','A',2472402,ARRAY['Aspidoscelis espiritensis','Aspidoscelis hyperythra espiritensis','Cnemidophorus espiritensis','Cnemidophorus hyperythrus espiritensis','Verticaria espiritensis']::text[]),
  ('Aspidoscelis estebanensis','Pr',NULL,ARRAY['Aspidoscelis estebanensis']::text[]),
  ('Aspidoscelis hyperythra subsp. beldingi','A',11216863,ARRAY['Aspidoscelis hyperythra subsp. beldingi','Verticaria beldingi','Aspidoscelis hyperythrus beldingi']::text[]),
  ('Aspidoscelis hyperythra subsp. caeruleus','A',NULL,ARRAY['Aspidoscelis hyperythra subsp. caeruleus','Cnemidophorus hyperythrus caeruleus','Verticaria caerulea']::text[]),
  ('Aspidoscelis hyperythra subsp. schmidti','Pr',NULL,ARRAY['Aspidoscelis hyperythra subsp. schmidti','Cnemidophorus hyperythrus schmidti']::text[]),
  ('Aspidoscelis labialis','Pr',2472325,ARRAY['Aspidoscelis labialis','Cnemidophorus labialis']::text[]),
  ('Aspidoscelis lineattissima','Pr',NULL,ARRAY['Aspidoscelis lineattissima','Cnemidophorus deppii lineatissimus','Cnemidophorus lineattissimus']::text[]),
  ('Aspidoscelis martyris','Pr',5789653,ARRAY['Aspidoscelis martyris','Cnemidophorus martyris']::text[]),
  ('Aspidoscelis maslini','A',2472374,ARRAY['Aspidoscelis maslini','Cnemidophorus cozumela maslini','Cnemidophorus maslini']::text[]),
  ('Aspidoscelis maxima','Pr',NULL,ARRAY['Aspidoscelis maxima','Cnemidophorus maximus']::text[]),
  ('Aspidoscelis mexicana','Pr',NULL,ARRAY['Aspidoscelis mexicana','Cnemidophorus mexicanus']::text[]),
  ('Aspidoscelis neomexicana','Pr',NULL,ARRAY['Aspidoscelis neomexicana','Cnemidophorus neomexicanus']::text[]),
  ('Aspidoscelis parvisocia','Pr',NULL,ARRAY['Aspidoscelis parvisocia','Cnemidophorus parvisocius']::text[]),
  ('Aspidoscelis picta','A',NULL,ARRAY['Aspidoscelis picta','Aspidoscelis hyperythra pictus','Cnemidophorus hyperythrus pictus','Cnemidophorus pictus','Verticaria picta']::text[]),
  ('Aspidoscelis rodecki','P',2472351,ARRAY['Aspidoscelis rodecki','Cnemidophorus cozumela rodecki','Cnemidophorus rodecki']::text[]),
  ('Gopherus agassizii','A',2441814,ARRAY['Gopherus agassizii','Xerobates agassizii','Xerobates lepicocephalus']::text[]),
  ('Gopherus berlandieri','A',2441808,ARRAY['Gopherus berlandieri','Xerobates berlandieri']::text[]),
  ('Gopherus flavomarginatus','P',2441819,ARRAY['Gopherus flavomarginatus','Gopherus huecoensis']::text[]),
  ('Apalone spinifera','Pr',2442680,ARRAY['Apalone spinifera','Trionyx spiniferus']::text[]),
  ('Apalone spinifera subsp. atra','P',9573683,ARRAY['Apalone spinifera subsp. atra','Apalone ater','Trionyx ater']::text[]),
  ('Agkistrodon bilineatus','Pr',2444632,ARRAY['Agkistrodon bilineatus','Ancistrodon bilineatus']::text[]),
  ('Agkistrodon taylori','A',2444652,ARRAY['Agkistrodon taylori','Agkistrodon bilineatus taylori']::text[]),
  ('Atropoides nummifer','A',NULL,ARRAY['Atropoides nummifer','Atropos nummifer','Bothrops nummifer','Porthidium nummifer','Porthidium nummifer nummifer']::text[]),
  ('Atropoides olmec','A',11183450,ARRAY['Atropoides olmec','Porthidium olmec','Metlapilcoatlus olmec']::text[]),
  ('Bothriechis aurifer','A',2444692,ARRAY['Bothriechis aurifer']::text[]),
  ('Bothriechis bicolor','A',2444677,ARRAY['Bothriechis bicolor','Bothrops bicolor','Bothrops ornatus']::text[]),
  ('Bothriechis rowleyi','Pr',2444666,ARRAY['Bothriechis rowleyi','Bothrops rowleyi']::text[]),
  ('Cerrophidion tzotzilorum','Pr',2444912,ARRAY['Cerrophidion tzotzilorum','Bothrops tzotzilorum']::text[]),
  ('Crotalus aquilus','Pr',2444369,ARRAY['Crotalus aquilus','Crotalus triseriatus aquilus']::text[]),
  ('Crotalus atrox','Pr',2444356,ARRAY['Crotalus atrox','Crotalus confluentus','Crotalus tortugensis']::text[]),
  ('Crotalus basiliscus','Pr',2444435,ARRAY['Crotalus basiliscus','Caudisona basilisca']::text[]),
  ('Crotalus catalinensis','A',2444407,ARRAY['Crotalus catalinensis']::text[]),
  ('Crotalus cerastes','Pr',2444360,ARRAY['Crotalus cerastes']::text[]),
  ('Crotalus durissus','Pr',2444433,ARRAY['Crotalus durissus']::text[]),
  ('Crotalus enyo','A',9111295,ARRAY['Crotalus enyo','Caudisona enyo']::text[]),
  ('Crotalus intermedius','A',2444365,ARRAY['Crotalus intermedius']::text[]),
  ('Crotalus lannomi','A',2444472,ARRAY['Crotalus lannomi']::text[]),
  ('Crotalus lepidus','Pr',9142689,ARRAY['Crotalus lepidus','Caudisona lepida']::text[]),
  ('Crotalus mitchellii','Pr',2444376,ARRAY['Crotalus mitchellii','Caudisona mitchelli']::text[]),
  ('Crotalus molossus','Pr',2444473,ARRAY['Crotalus molossus']::text[]),
  ('Crotalus oreganus subsp. helleri','Pr',6157440,ARRAY['Crotalus oreganus subsp. helleri','Crotalus viridis helleri']::text[]),
  ('Crotalus polystictus','Pr',2444429,ARRAY['Crotalus polystictus','Caudisona polysticta']::text[]),
  ('Crotalus pricei','Pr',2444389,ARRAY['Crotalus pricei']::text[]),
  ('Crotalus pusillus','A',2444479,ARRAY['Crotalus pusillus']::text[]),
  ('Crotalus ravus','A',2444231,ARRAY['Crotalus ravus','Sistrurus ravus']::text[]),
  ('Crotalus ruber','Pr',2444393,ARRAY['Crotalus ruber','Crotalus adamanteus ruber','Crotalus exsul','Crotalus ruber monserratensis']::text[]),
  ('Crotalus scutulatus','Pr',2444480,ARRAY['Crotalus scutulatus','Caudisona scutulata']::text[]),
  ('Crotalus stejnegeri','A',2444405,ARRAY['Crotalus stejnegeri']::text[]),
  ('Crotalus tigris','Pr',2444355,ARRAY['Crotalus tigris']::text[]),
  ('Crotalus transversus','P',2444406,ARRAY['Crotalus transversus']::text[]),
  ('Crotalus viridis','Pr',8945077,ARRAY['Crotalus viridis']::text[]),
  ('Crotalus willardi','Pr',2444415,ARRAY['Crotalus willardi']::text[]),
  ('Mixcoatlus barbouri','Pr',7697089,ARRAY['Mixcoatlus barbouri','Bothrops barbouri','Cerrophidion barbouri','Lachesis barbouri','Porthidium barbouri','Trimeresurus barbouri']::text[]),
  ('Mixcoatlus melanurus','Pr',7551584,ARRAY['Mixcoatlus melanurus','Bothrops melanurus','Ophryacus melanurus','Porthidium melanurum','Trimeresurus melanurus']::text[]),
  ('Ophryacus undulatus','Pr',2443842,ARRAY['Ophryacus undulatus','Bothrops undulatus']::text[]),
  ('Porthidium dunni','A',2444269,ARRAY['Porthidium dunni','Bothrops dunni','Trimeresurus dunni']::text[]),
  ('Porthidium hespere','Pr',2444296,ARRAY['Porthidium hespere','Bothrops hesperis']::text[]),
  ('Porthidium nasutum','Pr',2444260,ARRAY['Porthidium nasutum','Bothrops nasutus']::text[]),
  ('Porthidium yucatanicum','Pr',2444298,ARRAY['Porthidium yucatanicum','Bothrops yucatanicus','Trimeresurus yucatanicus']::text[]),
  ('Sistrurus catenatus','Pr',9223124,ARRAY['Sistrurus catenatus']::text[]),
  ('Lepidophyma chicoasensis','A',2451765,ARRAY['Lepidophyma chicoasensis']::text[]),
  ('Lepidophyma dontomasi','A',2451773,ARRAY['Lepidophyma dontomasi','Gaigeia dontomasi']::text[]),
  ('Lepidophyma flavimaculatum','Pr',2451749,ARRAY['Lepidophyma flavimaculatum']::text[]),
  ('Lepidophyma gaigeae','Pr',2451766,ARRAY['Lepidophyma gaigeae','Gaigeia gaigeae']::text[]),
  ('Lepidophyma lipetzi','A',2451748,ARRAY['Lepidophyma lipetzi']::text[]),
  ('Lepidophyma micropholis','A',2451779,ARRAY['Lepidophyma micropholis']::text[]),
  ('Lepidophyma occulor','Pr',2451760,ARRAY['Lepidophyma occulor','Lepidophyma flavimaculatum occulor','Lepidophyma smithii occulor']::text[]),
  ('Lepidophyma pajapanensis','Pr',2451769,ARRAY['Lepidophyma pajapanensis']::text[]),
  ('Lepidophyma radula','A',2451780,ARRAY['Lepidophyma radula','Gaigeia radula']::text[]),
  ('Lepidophyma smithii','Pr',2451782,ARRAY['Lepidophyma smithii','Akleistops guatemalensis','Lepidophyma flavimaculatum smithii','Lepidophyma smithii smithii']::text[]),
  ('Lepidophyma sylvaticum','Pr',2451763,ARRAY['Lepidophyma sylvaticum','Gaigeia silvatica','Lepidophyma flavimaculatum tenebrarum']::text[]),
  ('Lepidophyma tarascae','A',2451772,ARRAY['Lepidophyma tarascae']::text[]),
  ('Lepidophyma tuxtlae','A',2451775,ARRAY['Lepidophyma tuxtlae','Lepidophyma alvarezi','Lepidophyma flavimaculatum tuxtlae','Lepidophyma sawini']::text[]),
  ('Xantusia bolsonae','P',2451738,ARRAY['Xantusia bolsonae','Xantusia henshawi bolsonae']::text[]),
  ('Xantusia sanchezi','P',2451744,ARRAY['Xantusia sanchezi']::text[]),
  ('Xenosaurus grandis','Pr',2448231,ARRAY['Xenosaurus grandis','Cubina grandis','Xenosaurus fasciatus']::text[]),
  ('Xenosaurus newmanorum','Pr',2448228,ARRAY['Xenosaurus newmanorum','Xenosaurus grandis newmanorum']::text[]),
  ('Xenosaurus platyceps','Pr',2448226,ARRAY['Xenosaurus platyceps']::text[]),
  ('Accipiter bicolor','A',2480599,ARRAY['Accipiter bicolor']::text[]),
  ('Accipiter cooperii','Pr',2480621,ARRAY['Accipiter cooperii']::text[]),
  ('Accipiter gentilis','A',2480589,ARRAY['Accipiter gentilis']::text[]),
  ('Accipiter striatus','Pr',9740253,ARRAY['Accipiter striatus']::text[]),
  ('Aquila chrysaetos','A',2480506,ARRAY['Aquila chrysaetos']::text[]),
  ('Busarellus nigricollis','Pr',2480692,ARRAY['Busarellus nigricollis']::text[]),
  ('Buteo albonotatus','Pr',2480541,ARRAY['Buteo albonotatus']::text[]),
  ('Buteo jamaicensis subsp. fumosus','Pr',6066250,ARRAY['Buteo jamaicensis subsp. fumosus']::text[]),
  ('Buteo jamaicensis subsp. socorroensis','Pr',6066251,ARRAY['Buteo jamaicensis subsp. socorroensis']::text[]),
  ('Buteo lagopus','Pr',2480524,ARRAY['Buteo lagopus']::text[]),
  ('Buteo lineatus','Pr',2480529,ARRAY['Buteo lineatus']::text[]),
  ('Buteo platypterus','Pr',2480538,ARRAY['Buteo platypterus']::text[]),
  ('Buteo regalis','Pr',2480566,ARRAY['Buteo regalis']::text[]),
  ('Buteo swainsoni','Pr',2480562,ARRAY['Buteo swainsoni']::text[]),
  ('Buteogallus anthracinus','Pr',2480651,ARRAY['Buteogallus anthracinus']::text[]),
  ('Buteogallus anthracinus subsp. subtilis','A',6066328,ARRAY['Buteogallus anthracinus subsp. subtilis','Buteogallus subtilis']::text[]),
  ('Buteogallus solitarius','P',2480374,ARRAY['Buteogallus solitarius','Harpyhaliaetus solitarius']::text[]),
  ('Buteogallus urubitinga','Pr',2480657,ARRAY['Buteogallus urubitinga']::text[]),
  ('Chondrohierax uncinatus','Pr',2480571,ARRAY['Chondrohierax uncinatus']::text[]),
  ('Elanoides forficatus','Pr',2480461,ARRAY['Elanoides forficatus']::text[]),
  ('Geranoaetus albicaudatus','Pr',2480519,ARRAY['Geranoaetus albicaudatus','Buteo albicaudatus']::text[]),
  ('Geranospiza caerulescens','A',2480435,ARRAY['Geranospiza caerulescens']::text[]),
  ('Haliaeetus leucocephalus','P',2480446,ARRAY['Haliaeetus leucocephalus']::text[]),
  ('Harpagus bidentatus','Pr',5229191,ARRAY['Harpagus bidentatus']::text[]),
  ('Harpia harpyja','P',2480516,ARRAY['Harpia harpyja']::text[]),
  ('Ictinia mississippiensis','Pr',2480719,ARRAY['Ictinia mississippiensis']::text[]),
  ('Ictinia plumbea','Pr',2480720,ARRAY['Ictinia plumbea']::text[]),
  ('Leptodon cayanensis','Pr',5229197,ARRAY['Leptodon cayanensis']::text[]),
  ('Morphnus guianensis','P',2480576,ARRAY['Morphnus guianensis']::text[]),
  ('Parabuteo unicinctus','Pr',2480410,ARRAY['Parabuteo unicinctus']::text[]),
  ('Pseudastur albicollis','Pr',2480403,ARRAY['Pseudastur albicollis','Leucopternis albicollis']::text[]),
  ('Rostrhamus sociabilis','Pr',2480415,ARRAY['Rostrhamus sociabilis']::text[]),
  ('Spizaetus melanoleucus','P',5788513,ARRAY['Spizaetus melanoleucus','Spizastur melanoleucus']::text[]),
  ('Spizaetus ornatus','P',2480679,ARRAY['Spizaetus ornatus']::text[]),
  ('Spizaetus tyrannus','P',2480672,ARRAY['Spizaetus tyrannus']::text[]),
  ('Psaltriparus minimus subsp. grindae','Pr',6172728,ARRAY['Psaltriparus minimus subsp. grindae']::text[]),
  ('Ptychoramphus aleuticus subsp. aleuticus','Pr',7059921,ARRAY['Ptychoramphus aleuticus subsp. aleuticus']::text[]),
  ('Ptychoramphus aleuticus subsp. australis','P',6178028,ARRAY['Ptychoramphus aleuticus subsp. australis']::text[]),
  ('Synthliboramphus craveri','P',2481348,ARRAY['Synthliboramphus craveri']::text[]),
  ('Synthliboramphus hypoleucus','P',2481351,ARRAY['Synthliboramphus hypoleucus']::text[]),
  ('Anas fulvigula','A',2498080,ARRAY['Anas fulvigula']::text[]),
  ('Anas platyrhynchos subsp. diazi','A',NULL,ARRAY['Anas platyrhynchos subsp. diazi']::text[]),
  ('Branta bernicla subsp. nigricans','A',5232449,ARRAY['Branta bernicla subsp. nigricans']::text[]),
  ('Cairina moschata','P',9751099,ARRAY['Cairina moschata']::text[]),
  ('Cygnus buccinator','E',2498345,ARRAY['Cygnus buccinator']::text[]),
  ('Cygnus columbianus','P',2498338,ARRAY['Cygnus columbianus']::text[]),
  ('Nomonyx dominicus','A',2498316,ARRAY['Nomonyx dominicus']::text[]),
  ('Cypseloides storeri','Pr',2477286,ARRAY['Cypseloides storeri']::text[]),
  ('Panyptila cayennensis','Pr',2477137,ARRAY['Panyptila cayennensis']::text[]),
  ('Panyptila sanctihieronymi','Pr',2477136,ARRAY['Panyptila sanctihieronymi']::text[]),
  ('Streptoprocne semicollaris','Pr',2477076,ARRAY['Streptoprocne semicollaris']::text[]),
  ('Aramus guarauna','A',2474337,ARRAY['Aramus guarauna']::text[]),
  ('Agamia agami','Pr',2480836,ARRAY['Agamia agami']::text[]),
  ('Ardea herodias subsp. santilucae','Pr',NULL,ARRAY['Ardea herodias subsp. santilucae']::text[]),
  ('Botaurus lentiginosus','A',2480911,ARRAY['Botaurus lentiginosus']::text[]),
  ('Botaurus pinnatus','A',2480913,ARRAY['Botaurus pinnatus']::text[]),
  ('Egretta rufescens','P',2480888,ARRAY['Egretta rufescens','Ardea rufescens']::text[]),
  ('Ixobrychus exilis','Pr',2480852,ARRAY['Ixobrychus exilis']::text[]),
  ('Nyctanassa violacea subsp. gravirostris','A',6085379,ARRAY['Nyctanassa violacea subsp. gravirostris']::text[]),
  ('Tigrisoma mexicanum','Pr',2480867,ARRAY['Tigrisoma mexicanum']::text[]),
  ('Malacoptila panamensis','A',2475147,ARRAY['Malacoptila panamensis']::text[]),
  ('Notharchus hyperrhynchus','A',7340220,ARRAY['Notharchus hyperrhynchus','Notharchus macrorhynchos']::text[]),
  ('Nyctiphrynus mcleodii','Pr',2497002,ARRAY['Nyctiphrynus mcleodii']::text[]),
  ('Amaurospiza concolor','P',2491733,ARRAY['Amaurospiza concolor']::text[]),
  ('Cardinalis cardinalis subsp. mariae','Pr',5230879,ARRAY['Cardinalis cardinalis subsp. mariae']::text[]),
  ('Granatellus venustus subsp. francescae','Pr',6173119,ARRAY['Granatellus venustus subsp. francescae']::text[]),
  ('Passerina Ciris','Pr',5230852,ARRAY['Passerina ciris']::text[]),
  ('Passerina rositae','A',5230860,ARRAY['Passerina rositae']::text[]),
  ('Cathartes burrovianus','Pr',2481928,ARRAY['Cathartes burrovianus']::text[]),
  ('Gymnogyps californianus','P',2481920,ARRAY['Gymnogyps californianus']::text[]),
  ('Sarcoramphus papa','P',2481923,ARRAY['Sarcoramphus papa']::text[]),
  ('Charadrius melodus','P',2480283,ARRAY['Charadrius melodus']::text[]),
  ('Charadrius montanus','A',2480292,ARRAY['Charadrius montanus']::text[]),
  ('Charadrius nivosus','A',6065879,ARRAY['Charadrius nivosus','Charadrius alexandrinus nivosus']::text[]),
  ('Charadrius wilsonia subsp. beldingi','A',6178294,ARRAY['Charadrius wilsonia subsp. beldingi','Pagolla wilsonia beldingi']::text[]),
  ('Jabiru mycteria','P',2481953,ARRAY['Jabiru mycteria']::text[]),
  ('Mycteria americana','Pr',2481937,ARRAY['Mycteria americana']::text[]),
  ('Cinclus mexicanus','Pr',9606873,ARRAY['Cinclus mexicanus']::text[]),
  ('Claravis mondetoura','P',2495914,ARRAY['Claravis mondetoura']::text[]),
  ('Columbina passerina subsp. socorroensis','A',6179600,ARRAY['Columbina passerina subsp. socorroensis']::text[]),
  ('Ectopistes migratorius','E',2495898,ARRAY['Ectopistes migratorius']::text[]),
  ('Leptotila cassinii','Pr',2496089,ARRAY['Leptotila cassinii']::text[]),
  ('Leptotila verreauxi subsp. capitalis','Pr',6179631,ARRAY['Leptotila verreauxi subsp. capitalis']::text[]),
  ('Patagioenas fasciata subsp. vioscae','Pr',6179649,ARRAY['Patagioenas fasciata subsp. vioscae','Columba fasciata vioscae']::text[]),
  ('Patagioenas leucocephala','A',2495310,ARRAY['Patagioenas leucocephala','Columba leucocephala']::text[]),
  ('Patagioenas nigrirostris','Pr',2495284,ARRAY['Patagioenas nigrirostris','Columba nigrirostris']::text[]),
  ('Patagioenas speciosa','Pr',2495339,ARRAY['Patagioenas speciosa','Columba speciosa']::text[]),
  ('Zenaida aurita','Pr',2495353,ARRAY['Zenaida aurita']::text[]),
  ('Zenaida graysoni','E',2495357,ARRAY['Zenaida graysoni']::text[]),
  ('Zentrygon albifacies','A',7420693,ARRAY['Zentrygon albifacies','Geotrygon albifacies']::text[]),
  ('Zentrygon carrikeri','P',8164124,ARRAY['Zentrygon carrikeri','Geotrygon carrikeri']::text[]),
  ('Aphelocoma unicolor','A',2482415,ARRAY['Aphelocoma unicolor']::text[]),
  ('Cyanocorax beecheii','P',2482570,ARRAY['Cyanocorax beecheii']::text[]),
  ('Cyanocorax dickeyi','P',2482562,ARRAY['Cyanocorax dickeyi']::text[]),
  ('Cyanolyca cucullata','A',2482550,ARRAY['Cyanolyca cucullata']::text[]),
  ('Cyanolyca mirabilis','P',2482547,ARRAY['Cyanolyca mirabilis']::text[]),
  ('Cyanolyca nana','P',NULL,ARRAY['Cyanolyca nana']::text[]),
  ('Cyanolyca pumilo','A',2482542,ARRAY['Cyanolyca pumilo']::text[]),
  ('Nucifraga columbiana','P',2482614,ARRAY['Nucifraga columbiana']::text[]),
  ('Cotinga amabilis','A',5230386,ARRAY['Cotinga amabilis']::text[]),
  ('Crax rubra','A',2482168,ARRAY['Crax rubra']::text[]),
  ('Crax rubra subsp. griscomi','P',6177857,ARRAY['Crax rubra subsp. griscomi']::text[]),
  ('Oreophasis derbianus','P',2482289,ARRAY['Oreophasis derbianus']::text[]),
  ('Ortalis leucogastra','Pr',5229440,ARRAY['Ortalis leucogastra','Ortalis vetula leucogastra']::text[]),
  ('Penelope purpurascens','A',2482225,ARRAY['Penelope purpurascens']::text[]),
  ('Penelopina nigra','P',2482286,ARRAY['Penelopina nigra']::text[]),
  ('Crotophaga sulcirostris subsp. pallidula','E',6170275,ARRAY['Crotophaga sulcirostris subsp. pallidula']::text[]),
  ('Phoebastria immutabilis','A',2481381,ARRAY['Phoebastria immutabilis','Campephilus immutabilis']::text[]),
  ('Phoebastria nigripes','A',2481383,ARRAY['Phoebastria nigripes','Campephilus nigripes']::text[]),
  ('Melozone biarcuata','Pr',2491175,ARRAY['Melozone biarcuata']::text[]),
  ('Melozone leucotis','Pr',2491171,ARRAY['Melozone leucotis']::text[]),
  ('Eurypyga helias','P',2474332,ARRAY['Eurypyga helias']::text[]),
  ('Caracara lutosa','E',2480992,ARRAY['Caracara lutosa','Polyborus lutosus']::text[]),
  ('Falco deiroleucus','P',2481021,ARRAY['Falco deiroleucus']::text[]),
  ('Falco femoralis','A',2481006,ARRAY['Falco femoralis']::text[]),
  ('Falco mexicanus','A',2481000,ARRAY['Falco mexicanus']::text[]),
  ('Falco peregrinus','Pr',2481047,ARRAY['Falco peregrinus']::text[]),
  ('Ibycter americanus','E',2480994,ARRAY['Ibycter americanus','Daptrius americanus']::text[]),
  ('Micrastur ruficollis','Pr',2481082,ARRAY['Micrastur ruficollis']::text[]),
  ('Micrastur semitorquatus','Pr',2481088,ARRAY['Micrastur semitorquatus']::text[]),
  ('Euphonia gouldi','Pr',2487976,ARRAY['Euphonia gouldi']::text[]),
  ('Euphonia minuta','Pr',2488004,ARRAY['Euphonia minuta']::text[]),
  ('Haemorhous mexicanus subsp. amplus','P',7716223,ARRAY['Haemorhous mexicanus subsp. amplus','Carpodacus mexicanus amplus']::text[]),
  ('Haemorhous mexicanus subsp. clementis','P',7907123,ARRAY['Haemorhous mexicanus subsp. clementis','Carpodacus mexicanus clementis']::text[]),
  ('Haemorhous mexicanus subsp. mcgregori','E',9126089,ARRAY['Haemorhous mexicanus subsp. mcgregori','Carpodacus mcgregori']::text[]),
  ('Spinus atriceps','A',6092792,ARRAY['Spinus atriceps','Carduelis atriceps']::text[]),
  ('Spinus pinus subsp. perplexus','Pr',6092796,ARRAY['Spinus pinus subsp. perplexus','Carduelis pinus perplexus']::text[]),
  ('Automolus ochrolaemus','Pr',5230249,ARRAY['Automolus ochrolaemus']::text[]),
  ('Clibanornis rubiginosus','A',5230262,ARRAY['Clibanornis rubiginosus','Automolus rubiginosus']::text[]),
  ('Dendrocincla anabatina','Pr',2485973,ARRAY['Dendrocincla anabatina']::text[]),
  ('Dendrocolaptes picumnus','A',9680445,ARRAY['Dendrocolaptes picumnus']::text[]),
  ('Dendrocolaptes sanctithomae','Pr',2485796,ARRAY['Dendrocolaptes sanctithomae']::text[]),
  ('Glyphorynchus spirurus','A',2485341,ARRAY['Glyphorynchus spirurus']::text[]),
  ('Sclerurus guatemalensis','A',2485239,ARRAY['Sclerurus guatemalensis']::text[]),
  ('Sclerurus mexicanus','A',2485221,ARRAY['Sclerurus mexicanus']::text[]),
  ('Xenops minutus','Pr',5230220,ARRAY['Xenops minutus']::text[]),
  ('Xiphocolaptes promeropirhynchu s subsp. omiltemensis','P',6171538,ARRAY['Xiphocolaptes promeropirhynchus subsp. omiltemensis']::text[]),
  ('Xiphorhynchus erythropygius','A',5230172,ARRAY['Xiphorhynchus erythropygius']::text[]),
  ('Galbula ruficauda','A',5228236,ARRAY['Galbula ruficauda']::text[]),
  ('Grallaria guatimalensis','P',2490529,ARRAY['Grallaria guatimalensis']::text[]),
  ('Antigone canadensis','Pr',2474953,ARRAY['Antigone canadensis','Grus canadensis']::text[]),
  ('Grus americana','P',2474941,ARRAY['Grus americana']::text[]),
  ('Haematopus bachmani','A',2480272,ARRAY['Haematopus bachmani']::text[]),
  ('Haematopus palliatus subsp. frazari','P',NULL,ARRAY['Haematopus palliatus subsp. frazari']::text[]),
  ('Heliornis fulica','Pr',2474343,ARRAY['Heliornis fulica']::text[]),
  ('Atticora pileata','Pr',2489176,ARRAY['Atticora pileata','Notiochelidon pileata']::text[]),
  ('Progne sinaloae','Pr',2489132,ARRAY['Progne sinaloae','Progne subis sinaloae']::text[]),
  ('Oceanodroma homochroa','P',2482005,ARRAY['Oceanodroma homochroa']::text[]),
  ('Oceanodroma leucorhoa subsp. chapmani','A',6178003,ARRAY['Oceanodroma leucorhoa subsp. chapmani']::text[]),
  ('Oceanodroma socorroensis','P',7681556,ARRAY['Oceanodroma socorroensis','Oceanodroma leucorhoa socorroensis']::text[]),
  ('Oceanodroma leucorhoa subsp. willetti','P',NULL,ARRAY['Oceanodroma leucorhoa subsp. willetti']::text[]),
  ('Oceanodroma macrodactyla','E',2482019,ARRAY['Oceanodroma macrodactyla']::text[]),
  ('Oceanodroma melania','A',2482006,ARRAY['Oceanodroma melania']::text[]),
  ('Oceanodroma microsoma','A',2481999,ARRAY['Oceanodroma microsoma']::text[]),
  ('Icterus maculialatus','A',5229902,ARRAY['Icterus maculialatus']::text[]),
  ('Icterus pustulatus subsp. graysoni','Pr',NULL,ARRAY['Icterus pustulatus subsp. graysoni']::text[]),
  ('Icterus spurius subsp. fuertesi','Pr',5229938,ARRAY['Icterus spurius subsp. fuertesi']::text[]),
  ('Psarocolius montezuma','Pr',2484246,ARRAY['Psarocolius montezuma']::text[]),
  ('Psarocolius wagleri','Pr',2484237,ARRAY['Psarocolius wagleri']::text[]),
  ('Quiscalus palustris','E',2484176,ARRAY['Quiscalus palustris']::text[]),
  ('Larus heermanni','Pr',2481130,ARRAY['Larus heermanni']::text[]),
  ('Larus livens','Pr',2481154,ARRAY['Larus livens','Larus occidentalis livens']::text[]),
  ('Onychoprion anaethetus subsp. nelsoni','P',6065873,ARRAY['Onychoprion anaethetus subsp. nelsoni','Sterna anaetheta nelsoni']::text[]),
  ('Sterna dougallii','A',5229249,ARRAY['Sterna dougallii']::text[]),
  ('Sternula antillarum','Pr',5789285,ARRAY['Sternula antillarum','Sterna antillarum']::text[]),
  ('Thalasseus elegans','Pr',2481285,ARRAY['Thalasseus elegans','Sterna elegans']::text[]),
  ('Melanoptila glabrirostris','Pr',2494934,ARRAY['Melanoptila glabrirostris']::text[]),
  ('Melanotis caerulescens subsp. longirostris','A',6092919,ARRAY['Melanotis caerulescens subsp. longirostris']::text[]),
  ('Mimus graysoni','P',5231681,ARRAY['Mimus graysoni','Mimodes graysoni']::text[]),
  ('Toxostoma guttatum','P',5231709,ARRAY['Toxostoma guttatum']::text[]),
  ('Aspatha gularis','P',2475274,ARRAY['Aspatha gularis']::text[]),
  ('Electron carinatum','P',2475320,ARRAY['Electron carinatum']::text[]),
  ('Hylomanes momotula','A',2475285,ARRAY['Hylomanes momotula']::text[]),
  ('Nyctibius grandis','A',2496801,ARRAY['Nyctibius grandis']::text[]),
  ('Colinus virginianus subsp. ridgwayi','P',5228097,ARRAY['Colinus virginianus subsp. ridgwayi']::text[]),
  ('Cyrtonyx montezumae','Pr',2474264,ARRAY['Cyrtonyx montezumae']::text[]),
  ('Cyrtonyx montezumae subsp. sallei','A',9627370,ARRAY['Cyrtonyx montezumae subsp. sallei']::text[]),
  ('Cyrtonyx ocellatus','A',2474263,ARRAY['Cyrtonyx ocellatus']::text[]),
  ('Dactylortyx thoracicus','Pr',2474238,ARRAY['Dactylortyx thoracicus']::text[]),
  ('Dendrortyx barbatus','P',2474251,ARRAY['Dendrortyx barbatus']::text[]),
  ('Dendrortyx leucophrys','A',2474259,ARRAY['Dendrortyx leucophrys']::text[]),
  ('Dendrortyx macroura','A',2474252,ARRAY['Dendrortyx macroura']::text[]),
  ('Odontophorus guttatus','Pr',5228048,ARRAY['Odontophorus guttatus']::text[]),
  ('Baeolophus inornatus subsp. cineraceus','Pr',6172809,ARRAY['Baeolophus inornatus subsp. cineraceus']::text[]),
  ('Cardellina versicolor','P',6091866,ARRAY['Cardellina versicolor','Ergaticus versicolor']::text[]),
  ('Geothlypis beldingi','P',2489638,ARRAY['Geothlypis beldingi']::text[]),
  ('Geothlypis flavovelata','P',2489644,ARRAY['Geothlypis flavovelata','Geothlypis beldingi flavovelata']::text[]),
  ('Geothlypis speciosa','P',2489664,ARRAY['Geothlypis speciosa']::text[]),
  ('Geothlypis tolmiei','A',5789146,ARRAY['Geothlypis tolmiei','Oporornis tolmiei']::text[]),
  ('Limnothlypis swainsonii','Pr',2489636,ARRAY['Limnothlypis swainsonii']::text[]),
  ('Oreothlypis crissalis','Pr',7512138,ARRAY['Oreothlypis crissalis','Vermivora crissalis','Leiothlypis crissalis']::text[]),
  ('Setophaga coronata subsp. goldmani','A',6542057,ARRAY['Setophaga coronata subsp. goldmani','Dendroica coronata goldmani']::text[]),
  ('Setophaga chrysoparia','P',6092637,ARRAY['Setophaga chrysoparia','Dendroica chrysoparia']::text[]),
  ('Setophaga pitiayumi subsp. graysoni','Pr',6542167,ARRAY['Setophaga pitiayumi subsp. graysoni']::text[]),
  ('Setophaga pitiayumi subsp. insularis','P',6542169,ARRAY['Setophaga pitiayumi subsp. insularis']::text[]),
  ('Aimophila notosticta','Pr',2491917,ARRAY['Aimophila notosticta']::text[]),
  ('Aimophila ruficeps subsp. sanctorum','E',6173750,ARRAY['Aimophila ruficeps subsp. sanctorum']::text[]),
  ('Amphispiza bilineata subsp. bangsi','A',6173765,ARRAY['Amphispiza bilineata subsp. bangsi','Amphispiza bilineata carmenae']::text[]),
  ('Amphispiza bilineata subsp. tortugae','A',6173762,ARRAY['Amphispiza bilineata subsp. tortugae']::text[]),
  ('Arremon brunneinucha subsp. apertus','A',6542233,ARRAY['Arremon brunneinucha subsp. apertus','Buarremon brunneinucha apertus']::text[]),
  ('Chlorospingus flavopectus subsp. wetmorei','A',8135644,ARRAY['Chlorospingus flavopectus subsp. wetmorei','Chlorospingus ophthalmicus wetmorei']::text[]),
  ('Junco insularis','P',2492016,ARRAY['Junco insularis','Junco hyemalis insularis']::text[]),
  ('Junco phaeonotus subsp. alticola','Pr',6173528,ARRAY['Junco phaeonotus subsp. alticola']::text[]),
  ('Junco bairdi','Pr',9501811,ARRAY['Junco bairdi','Junco phaeonotus bairdi']::text[]),
  ('Melospiza melodia subsp. coronatorum','P',NULL,ARRAY['Melospiza melodia subsp. coronatorum']::text[]),
  ('Passerculus sandwichensis subsp. beldingi','A',6173946,ARRAY['Passerculus sandwichensis subsp. beldingi']::text[]),
  ('Passerculus sandwichensis subsp. rostratus','Pr',6173944,ARRAY['Passerculus sandwichensis subsp. rostratus']::text[]),
  ('Passerculus sandwichensis subsp. sanctorum','A',6173958,ARRAY['Passerculus sandwichensis subsp. sanctorum']::text[]),
  ('Peucaea sumichrasti','P',6091860,ARRAY['Peucaea sumichrasti','Aimophila sumichrasti']::text[]),
  ('Pipilo maculatus subsp. consobrinus','E',6173311,ARRAY['Pipilo maculatus subsp. consobrinus','Pipilo erythrophthalmus consobrinus']::text[]),
  ('Pipilo maculatus subsp. magnirostris','Pr',6173304,ARRAY['Pipilo maculatus subsp. magnirostris','Pipilo erythrophthalmus magnirostris']::text[]),
  ('Pipilo maculatus subsp. socorroensis','A',6173320,ARRAY['Pipilo maculatus subsp. socorroensis','Pipilo erythrophthalmus socorrensis']::text[]),
  ('Spizella wortheni','P',2492094,ARRAY['Spizella wortheni']::text[]),
  ('Xenospiza baileyi','P',2491610,ARRAY['Xenospiza baileyi']::text[]),
  ('Pelecanus occidentalis subsp. californicus','A',5229161,ARRAY['Pelecanus occidentalis subsp. californicus']::text[]),
  ('Phaethon aethereus','A',9743996,ARRAY['Phaethon aethereus']::text[]),
  ('Meleagris ocellata','A',5227755,ARRAY['Meleagris ocellata']::text[]),
  ('Phoenicopterus ruber','A',9691034,ARRAY['Phoenicopterus ruber']::text[]),
  ('Campephilus guatemalensis','Pr',2478580,ARRAY['Campephilus guatemalensis']::text[]),
  ('Campephilus imperialis','E',2478577,ARRAY['Campephilus imperialis']::text[]),
  ('Celeus castaneus','Pr',5228940,ARRAY['Celeus castaneus']::text[]),
  ('Colaptes auratus subsp. rufipileus','E',6177455,ARRAY['Colaptes auratus subsp. rufipileus']::text[]),
  ('Melanerpes formicivorus subsp. angustifrons','Pr',6177143,ARRAY['Melanerpes formicivorus subsp. angustifrons']::text[]),
  ('Picoides stricklandi','A',8862287,ARRAY['Picoides stricklandi','Leuconotopicus stricklandi']::text[]),
  ('Chiroxiphia linearis','Pr',2487772,ARRAY['Chiroxiphia linearis']::text[]),
  ('Manacus candei','Pr',2487666,ARRAY['Manacus candei']::text[]),
  ('Tachybaptus dominicus','Pr',2482044,ARRAY['Tachybaptus dominicus']::text[]),
  ('Polioptila californica subsp. atwoodi','A',8843501,ARRAY['Polioptila californica subsp. atwoodi']::text[]),
  ('Polioptila plumbea','Pr',2487583,ARRAY['Polioptila plumbea']::text[]),
  ('Pterodroma cookii','P',2481491,ARRAY['Pterodroma cookii']::text[]),
  ('Puffinus auricularis subsp. auricularis','P',NULL,ARRAY['Puffinus auricularis subsp. auricularis']::text[]),
  ('Ardenna creatopus','Pr',5229358,ARRAY['Ardenna creatopus','Puffinus creatopus']::text[]),
  ('Ardenna pacifica','A',5229344,ARRAY['Ardenna pacifica','Puffinus pacificus']::text[]),
  ('Puffinus opisthomelas','P',5229356,ARRAY['Puffinus opisthomelas']::text[]),
  ('Puffinus pacificus','A',5229344,ARRAY['Puffinus pacificus']::text[]),
  ('Amazona albifrons','Pr',2479618,ARRAY['Amazona albifrons']::text[]),
  ('Amazona auropalliata','P',2479631,ARRAY['Amazona auropalliata']::text[]),
  ('Amazona autumnalis','A',2479623,ARRAY['Amazona autumnalis']::text[]),
  ('Amazona farinosa','P',2479606,ARRAY['Amazona farinosa']::text[]),
  ('Amazona finschi','P',2479669,ARRAY['Amazona finschi']::text[]),
  ('Amazona oratrix','P',2479646,ARRAY['Amazona oratrix']::text[]),
  ('Amazona viridigenalis','P',2479665,ARRAY['Amazona viridigenalis']::text[]),
  ('Amazona xantholora','A',2479622,ARRAY['Amazona xantholora']::text[]),
  ('Ara macao','P',5959227,ARRAY['Ara macao']::text[]),
  ('Ara militaris','P',5959230,ARRAY['Ara militaris']::text[]),
  ('Bolborhynchus lineola','A',5229121,ARRAY['Bolborhynchus lineola']::text[]),
  ('Brotogeris jugularis','A',2479563,ARRAY['Brotogeris jugularis']::text[]),
  ('Eupsittula canicularis','Pr',2479122,ARRAY['Eupsittula canicularis','Aratinga canicularis']::text[]),
  ('Eupsittula nana','Pr',2479107,ARRAY['Eupsittula nana','Aratinga nana']::text[]),
  ('Forpus cyanopygius','Pr',2479068,ARRAY['Forpus cyanopygius']::text[]),
  ('Forpus cyanopygius subsp. insularis','P',6170894,ARRAY['Forpus cyanopygius subsp. insularis']::text[]),
  ('Pionus senilis','A',2479906,ARRAY['Pionus senilis']::text[]),
  ('Psittacara holochlorus','A',2479146,ARRAY['Psittacara holochlorus','Aratinga holochlora']::text[]),
  ('Psittacara holochlorus subsp. brevipes','P',NULL,ARRAY['Psittacara holochlorus subsp. brevipes','Aratinga holochlora brevipes']::text[]),
  ('Psittacara holochlorus subsp. brewsteri','P',6170461,ARRAY['Psittacara holochlorus subsp. brewsteri','Aratinga holochlora brewsteri']::text[]),
  ('Psittacara strenuus','A',2479112,ARRAY['Psittacara strenuus','Aratinga holochlora strenua','Aratinga strenua']::text[]),
  ('Pyrilia haematotis','P',2479986,ARRAY['Pyrilia haematotis','Pionopsitta haematotis']::text[]),
  ('Rhynchopsitta pachyrhyncha','P',2480013,ARRAY['Rhynchopsitta pachyrhyncha']::text[]),
  ('Rhynchopsitta terrisi','P',2480012,ARRAY['Rhynchopsitta terrisi']::text[]),
  ('Amaurolimnas concolor','A',2474448,ARRAY['Amaurolimnas concolor']::text[]),
  ('Aramides axillaris','A',2474671,ARRAY['Aramides axillaris']::text[]),
  ('Coturnicops noveboracensis subsp. goldmani','P',6176705,ARRAY['Coturnicops noveboracensis subsp. goldmani']::text[]),
  ('Hapalocrex flaviventer','Pr',2474640,ARRAY['Hapalocrex flaviventer','Porzana flaviventer']::text[]),
  ('Laterallus jamaicensis subsp. coturniculus','P',6176697,ARRAY['Laterallus jamaicensis subsp. coturniculus']::text[]),
  ('Porzana flaviventer','Pr',2474640,ARRAY['Porzana flaviventer']::text[]),
  ('Rallus crepitans','A',7751637,ARRAY['Rallus crepitans','Rallus longirostris']::text[]),
  ('Rallus crepitans subsp. grossi','P',7678259,ARRAY['Rallus crepitans subsp. grossi']::text[]),
  ('Rallus crepitans subsp. pallidus','P',7746395,ARRAY['Rallus crepitans subsp. pallidus']::text[]),
  ('Rallus elegans','A',9480015,ARRAY['Rallus elegans']::text[]),
  ('Rallus limicola','A',2474825,ARRAY['Rallus limicola']::text[]),
  ('Rallus obsoletus subsp. levipes','P',9135908,ARRAY['Rallus obsoletus subsp. levipes']::text[]),
  ('Rallus tenuirostris','P',7566063,ARRAY['Rallus tenuirostris','Rallus elegans tenuirostris']::text[]),
  ('Aulacorhynchus prasinus','Pr',5229012,ARRAY['Aulacorhynchus prasinus']::text[]),
  ('Aulacorhynchus prasinus subsp. warneri','A',5229013,ARRAY['Aulacorhynchus prasinus subsp. warneri']::text[]),
  ('Pteroglossus torquatus','Pr',2478838,ARRAY['Pteroglossus torquatus']::text[]),
  ('Ramphastos sulfuratus','A',2478771,ARRAY['Ramphastos sulfuratus']::text[]),
  ('Regulus calendula subsp. obscurus','P',2484601,ARRAY['Regulus calendula subsp. obscurus']::text[]),
  ('Calidris alpina subsp. pacifica','A',6177959,ARRAY['Calidris alpina subsp. pacifica','Pelidna pacifica']::text[]),
  ('Calidris canutus subsp. roselaari','P',6065985,ARRAY['Calidris canutus subsp. roselaari']::text[]),
  ('Calidris mauri','A',2481742,ARRAY['Calidris mauri','Eureunetes mauri']::text[]),
  ('Limosa fedoa','A',2481684,ARRAY['Limosa fedoa','Scolopax fedoa']::text[]),
  ('Numenius borealis','P',2481783,ARRAY['Numenius borealis']::text[]),
  ('Sitta canadensis','E',2484879,ARRAY['Sitta canadensis']::text[]),
  ('Sitta carolinensis subsp. lagunae','Pr',6172821,ARRAY['Sitta carolinensis subsp. lagunae']::text[]),
  ('Aegolius ridgwayi','P',5232214,ARRAY['Aegolius ridgwayi']::text[]),
  ('Asio flammeus','Pr',2497295,ARRAY['Asio flammeus']::text[]),
  ('Asio stygius','A',2497311,ARRAY['Asio stygius']::text[]),
  ('Athene cunicularia subsp. hypugaea','Pr',6175974,ARRAY['Athene cunicularia subsp. hypugaea']::text[]),
  ('Athene cunicularia subsp. rostrata','A',6175970,ARRAY['Athene cunicularia subsp. rostrata']::text[]),
  ('Bubo virginianus subsp. mayensis','A',5959125,ARRAY['Bubo virginianus subsp. mayensis']::text[]),
  ('Ciccaba nigrolineata','A',4843093,ARRAY['Ciccaba nigrolineata','Strix nigrolineata']::text[]),
  ('Glaucidium gnoma subsp. hoskinsii','A',NULL,ARRAY['Glaucidium gnoma subsp. hoskinsii']::text[]),
  ('Glaucidium griseiceps','A',5232132,ARRAY['Glaucidium griseiceps']::text[]),
  ('Glaucidium palmarum','A',5232090,ARRAY['Glaucidium palmarum']::text[]),
  ('Glaucidium sanchezi','P',5232165,ARRAY['Glaucidium sanchezi']::text[]),
  ('Lophostrix cristata','A',2497873,ARRAY['Lophostrix cristata']::text[]),
  ('Megascops asio','Pr',2497415,ARRAY['Megascops asio','Otus asio']::text[]),
  ('Megascops barbarus','P',2497397,ARRAY['Megascops barbarus','Otus barbarus']::text[]),
  ('Megascops cooperi','Pr',2497390,ARRAY['Megascops cooperi','Otus cooperi']::text[]),
  ('Megascops seductus','A',2497364,ARRAY['Megascops seductus','Otus seductus']::text[]),
  ('Micrathene whitneyi subsp. graysoni','E',6176131,ARRAY['Micrathene whitneyi subsp. graysoni']::text[]),
  ('Pseudoscops clamator','A',2497774,ARRAY['Pseudoscops clamator']::text[]),
  ('Pulsatrix perspicillata','A',2497878,ARRAY['Pulsatrix perspicillata']::text[]),
  ('Strix fulvescens','P',2497508,ARRAY['Strix fulvescens']::text[]),
  ('Strix occidentalis','A',2497487,ARRAY['Strix occidentalis']::text[]),
  ('Strix varia','Pr',2497541,ARRAY['Strix varia']::text[]),
  ('Sula nebouxii','Pr',2480978,ARRAY['Sula nebouxii']::text[]),
  ('Sula sula','A',2480972,ARRAY['Sula sula']::text[]),
  ('Dysithamnus mentalis','A',2490033,ARRAY['Dysithamnus mentalis']::text[]),
  ('Microrhopias quixensis','Pr',2490240,ARRAY['Microrhopias quixensis']::text[]),
  ('Myrmotherula schisticolor','A',2490202,ARRAY['Myrmotherula schisticolor']::text[]),
  ('Taraba major','Pr',2490224,ARRAY['Taraba major']::text[]),
  ('Thamnistes anabatinus','A',9485798,ARRAY['Thamnistes anabatinus']::text[]),
  ('Cyanerpes lucidus','Pr',2488909,ARRAY['Cyanerpes lucidus']::text[]),
  ('Eucometis penicillata','Pr',2488524,ARRAY['Eucometis penicillata']::text[]),
  ('Haplospiza rustica','A',2491290,ARRAY['Haplospiza rustica']::text[]),
  ('Lanio aurantius','Pr',2488291,ARRAY['Lanio aurantius']::text[]),
  ('Tangara cabanisi','P',10927959,ARRAY['Tangara cabanisi','Poecilostreptus cabanisi']::text[]),
  ('Crypturellus boucardi','A',2477567,ARRAY['Crypturellus boucardi']::text[]),
  ('Crypturellus cinnamomeus','Pr',2477493,ARRAY['Crypturellus cinnamomeus']::text[]),
  ('Crypturellus soui','A',2477507,ARRAY['Crypturellus soui']::text[]),
  ('Tinamus major','A',2477630,ARRAY['Tinamus major']::text[]),
  ('Laniocera rufescens','Pr',2486353,ARRAY['Laniocera rufescens']::text[]),
  ('Pachyramphus major subsp. uropygialis','Pr',5230316,ARRAY['Pachyramphus major subsp. uropygialis']::text[]),
  ('Abeillia abeillei','Pr',2476145,ARRAY['Abeillia abeillei']::text[]),
  ('Amazilia rutila subsp. graysoni','Pr',6179010,ARRAY['Amazilia rutila subsp. graysoni']::text[]),
  ('Amazilia viridifrons','A',10980158,ARRAY['Amazilia viridifrons','Leucolia viridifrons']::text[]),
  ('Atthis ellioti','A',10938063,ARRAY['Atthis ellioti','Selasphorus ellioti']::text[]),
  ('Campylopterus excellens','Pr',11075355,ARRAY['Campylopterus excellens','Campylopterus curvipennis excellens','Pampa excellens']::text[]),
  ('Campylopterus rufus','Pr',11076589,ARRAY['Campylopterus rufus','Pampa rufa']::text[]),
  ('Cynanthus latirostris subsp. lawrencei','Pr',6178919,ARRAY['Cynanthus latirostris subsp. lawrencei']::text[]),
  ('Doricha eliza','P',5228555,ARRAY['Doricha eliza']::text[]),
  ('Doricha enicura','A',5228556,ARRAY['Doricha enicura']::text[]),
  ('Eupherusa cyanophrys','P',2476328,ARRAY['Eupherusa cyanophrys']::text[]),
  ('Eupherusa poliocerca','A',2476327,ARRAY['Eupherusa poliocerca','Eupherusa eximia poliocerca']::text[]),
  ('Heliomaster longirostris','Pr',2476994,ARRAY['Heliomaster longirostris']::text[]),
  ('Heliothryx barroti','A',2476219,ARRAY['Heliothryx barroti']::text[]),
  ('Lampornis viridipallens','Pr',2476733,ARRAY['Lampornis viridipallens']::text[]),
  ('Lamprolaima rhami','P',2476315,ARRAY['Lamprolaima rhami']::text[]),
  ('Lophornis brachylophus','P',2477012,ARRAY['Lophornis brachylophus']::text[]),
  ('Lophornis helenae','A',2477009,ARRAY['Lophornis helenae']::text[]),
  ('Phaethornis striigularis','Pr',2476600,ARRAY['Phaethornis striigularis','Phaethornis longuemareus']::text[]),
  ('Thalurania ridgwayi','A',10943932,ARRAY['Thalurania ridgwayi','Eupherusa ridgwayi']::text[]),
  ('Tilmatura dupontii','A',2476767,ARRAY['Tilmatura dupontii']::text[]),
  ('Campylorhynchus chiapensis','Pr',5231479,ARRAY['Campylorhynchus chiapensis']::text[]),
  ('Campylorhynchus rufinucha subsp. rufinucha','A',7341318,ARRAY['Campylorhynchus rufinucha subsp. rufinucha']::text[]),
  ('Campylorhynchus yucatanicus','P',5231473,ARRAY['Campylorhynchus yucatanicus']::text[]),
  ('Hylorchilus navai','P',2493831,ARRAY['Hylorchilus navai']::text[]),
  ('Hylorchilus sumichrasti','A',2493830,ARRAY['Hylorchilus sumichrasti']::text[]),
  ('Pheugopedius felix subsp. lawrencii','Pr',6089957,ARRAY['Pheugopedius felix subsp. lawrencii','Thryothorus felix lawrencei']::text[]),
  ('Salpinctes obsoletus subsp. exsul','E',6090527,ARRAY['Salpinctes obsoletus subsp. exsul']::text[]),
  ('Salpinctes obsoletus subsp. guadeloupensis','P',5231484,ARRAY['Salpinctes obsoletus subsp. guadeloupensis']::text[]),
  ('Salpinctes obsoletus subsp. tenuirostris','A',5231486,ARRAY['Salpinctes obsoletus subsp. tenuirostris']::text[]),
  ('Thryomanes bewickii subsp. brevicauda','E',6175009,ARRAY['Thryomanes bewickii subsp. brevicauda']::text[]),
  ('Troglodytes aedon subsp. beani','Pr',6089228,ARRAY['Troglodytes aedon subsp. beani']::text[]),
  ('Troglodytes sissonii','Pr',5789247,ARRAY['Troglodytes sissonii','Thryomanes sissonii']::text[]),
  ('Troglodytes tanneri','Pr',5231456,ARRAY['Troglodytes tanneri']::text[]),
  ('Euptilotis neoxenus','A',2496632,ARRAY['Euptilotis neoxenus']::text[]),
  ('Pharomachrus mocinno','P',2496723,ARRAY['Pharomachrus mocinno']::text[]),
  ('Trogon collaris','Pr',2496700,ARRAY['Trogon collaris']::text[]),
  ('Trogon massena','A',2496643,ARRAY['Trogon massena']::text[]),
  ('Catharus dryas','A',2490808,ARRAY['Catharus dryas']::text[]),
  ('Catharus frantzii','A',2490819,ARRAY['Catharus frantzii']::text[]),
  ('Catharus mexicanus','Pr',2490820,ARRAY['Catharus mexicanus']::text[]),
  ('Myadestes occidentalis','Pr',2490837,ARRAY['Myadestes occidentalis']::text[]),
  ('Myadestes townsendi','Pr',2490849,ARRAY['Myadestes townsendi']::text[]),
  ('Myadestes unicolor','A',2490852,ARRAY['Myadestes unicolor']::text[]),
  ('Ridgwayia pinicola','Pr',2490881,ARRAY['Ridgwayia pinicola']::text[]),
  ('Turdus infuscatus','P',2490786,ARRAY['Turdus infuscatus']::text[]),
  ('Turdus migratorius subsp. confinis','Pr',6171839,ARRAY['Turdus migratorius subsp. confinis']::text[]),
  ('Turdus plebejus','Pr',2490727,ARRAY['Turdus plebejus']::text[]),
  ('Turdus rufitorques','A',2490731,ARRAY['Turdus rufitorques']::text[]),
  ('Turdus rufopalliatus subsp. graysoni','Pr',6542299,ARRAY['Turdus rufopalliatus subsp. graysoni']::text[]),
  ('Attila spadiceus subsp. cozumelae','Pr',6174294,ARRAY['Attila spadiceus subsp. cozumelae']::text[]),
  ('Contopus sordidulus subsp. peninsulae','Pr',5229759,ARRAY['Contopus sordidulus subsp. peninsulae']::text[]),
  ('Deltarhynchus flammulatus','Pr',2483621,ARRAY['Deltarhynchus flammulatus']::text[]),
  ('Empidonax difficilis subsp. cineritius','Pr',6174833,ARRAY['Empidonax difficilis subsp. cineritius']::text[]),
  ('Empidonax traillii subsp. brewsteri','E',6174855,ARRAY['Empidonax traillii subsp. brewsteri','Empidonax traillii extimus']::text[]),
  ('Onychorhynchus coronatus','P',2483680,ARRAY['Onychorhynchus coronatus']::text[]),
  ('Ornithion semiflavum','Pr',2483381,ARRAY['Ornithion semiflavum']::text[]),
  ('Platyrinchus cancrominus','Pr',5229583,ARRAY['Platyrinchus cancrominus']::text[]),
  ('Terenotriccus erythrurus','Pr',2484022,ARRAY['Terenotriccus erythrurus']::text[]),
  ('Xenotriccus callizonus','A',2484065,ARRAY['Xenotriccus callizonus']::text[]),
  ('Xenotriccus mexicanus','Pr',2484066,ARRAY['Xenotriccus mexicanus']::text[]),
  ('Cyclarhis gujanensis subsp. insularis','Pr',6541229,ARRAY['Cyclarhis gujanensis subsp. insularis']::text[]),
  ('Pachysylvia decurtata','Pr',5230500,ARRAY['Pachysylvia decurtata','Hylophilus decurtatus']::text[]),
  ('Tunchiornis ochraceiceps','Pr',5230507,ARRAY['Tunchiornis ochraceiceps','Hylophilus ochraceiceps']::text[]),
  ('Vireo atricapilla','P',2487438,ARRAY['Vireo atricapilla']::text[]),
  ('Vireo bairdi','A',2487437,ARRAY['Vireo bairdi']::text[]),
  ('Vireo bellii subsp. pusillus','P',6175220,ARRAY['Vireo bellii subsp. pusillus']::text[]),
  ('Vireo brevipennis','A',2487428,ARRAY['Vireo brevipennis']::text[]),
  ('Vireo cassinii subsp. lucasanas','Pr',NULL,ARRAY['Vireo cassinii subsp. lucasanas','Vireo solitarius lucasanus']::text[]),
  ('Vireo gilvus subsp. victoriae','Pr',6175235,ARRAY['Vireo gilvus subsp. victoriae']::text[]),
  ('Vireo griseus subsp. perquisitor','A',6541567,ARRAY['Vireo griseus subsp. perquisitor']::text[]),
  ('Vireo huttoni subsp. cognatus','Pr',6175229,ARRAY['Vireo huttoni subsp. cognatus']::text[]),
  ('Vireo nelsoni','Pr',2487435,ARRAY['Vireo nelsoni']::text[]),
  ('Vireo pallens','Pr',2487436,ARRAY['Vireo pallens']::text[]),
  ('Vireolanius pulchellus','A',2487485,ARRAY['Vireolanius pulchellus']::text[]),
  ('Antilocapra americana','P',2440902,ARRAY['Antilocapra americana','Antilope americanus']::text[]),
  ('Alouatta palliata','P',2436649,ARRAY['Alouatta palliata','Alouatta villosa mexicana','Mycetes palliatus']::text[]),
  ('Alouatta villosa','P',NULL,ARRAY['Alouatta villosa','Alouatta palliata pigra','Alouatta pigra','Alouatta villosa pigra']::text[]),
  ('Ateles geoffroyi','P',2436643,ARRAY['Ateles geoffroyi']::text[]),
  ('Eubalaena japonica','P',9747921,ARRAY['Eubalaena japonica']::text[]),
  ('Balaenoptera acutorostrata','Pr',2440728,ARRAY['Balaenoptera acutorostrata']::text[]),
  ('Balaenoptera borealis','Pr',2440709,ARRAY['Balaenoptera borealis']::text[]),
  ('Balaenoptera edeni','Pr',2440714,ARRAY['Balaenoptera edeni','Balaenoptera brydei']::text[]),
  ('Balaenoptera musculus','Pr',2440735,ARRAY['Balaenoptera musculus']::text[]),
  ('Balaenoptera physalus','Pr',2440718,ARRAY['Balaenoptera physalus']::text[]),
  ('Megaptera novaeangliae','Pr',5220086,ARRAY['Megaptera novaeangliae']::text[]),
  ('Bison bison','P',2441176,ARRAY['Bison bison','Bos bison']::text[]),
  ('Ovis canadensis','Pr',2441119,ARRAY['Ovis canadensis']::text[]),
  ('Canis lupus subsp. baileyi','P',6164191,ARRAY['Canis lupus subsp. baileyi','Canis nubilus baileyi']::text[]),
  ('Vulpes macrotis','A',5219311,ARRAY['Vulpes macrotis','Vulpes macrotis arizonensis','Vulpes macrotis arsipus','Vulpes macrotis devius','Vulpes macrotis neomexicanus','Vulpes macrotis tenuirostris','Vulpes macrotis zinseri']::text[]),
  ('Castor canadensis','P',2439838,ARRAY['Castor canadensis']::text[]),
  ('Odocoileus hemionus subsp. cerrosensis','P',6165153,ARRAY['Odocoileus hemionus subsp. cerrosensis','Dama hemionus cerrosensis','Odocoileus cerrosensis']::text[]),
  ('Odocoileus hemionus subsp. sheldoni','A',4262336,ARRAY['Odocoileus hemionus subsp. sheldoni','Dama hemionus sheldoni']::text[]),
  ('Habromys simulatus','Pr',2438990,ARRAY['Habromys simulatus','Peromyscus simulatus']::text[]),
  ('Megadontomys cryophilus','A',2438696,ARRAY['Megadontomys cryophilus','Megadontomys thomasi cryophilus','Peromyscus thomasi cryophilus']::text[]),
  ('Megadontomys nelsoni','A',2438697,ARRAY['Megadontomys nelsoni','Megadontomys thomasi nelsoni','Peromyscus nelsoni','Peromyscus thomasi nelsoni']::text[]),
  ('Megadontomys thomasi','Pr',2438695,ARRAY['Megadontomys thomasi','Megadontomys thomasi thomasi','Peromyscus thomasi','Peromyscus thomasi thomasi']::text[]),
  ('Microtus californicus','P',2438603,ARRAY['Microtus californicus','Arvicola californica','Arvicola edax']::text[]),
  ('Microtus guatemalensis','A',2438646,ARRAY['Microtus guatemalensis']::text[]),
  ('Microtus oaxacensis','A',2438614,ARRAY['Microtus oaxacensis','Arvicola pinetorum']::text[]),
  ('Microtus pennsylvanicus','P',2438655,ARRAY['Microtus pennsylvanicus','Mus pennsylvanica']::text[]),
  ('Microtus quasiater','Pr',2438592,ARRAY['Microtus quasiater','Arvicola pinetorum quasiater','Arvicola quasiater']::text[]),
  ('Microtus umbrosus','Pr',2438599,ARRAY['Microtus umbrosus','Orthriomys umbrosus']::text[]),
  ('Nelsonia goldmani','Pr',5219813,ARRAY['Nelsonia goldmani']::text[]),
  ('Nelsonia neotomodon','Pr',5219812,ARRAY['Nelsonia neotomodon','Nelsonia neotomodon neotomodon']::text[]),
  ('Neotoma albigula subsp. seri','A',NULL,ARRAY['Neotoma albigula subsp. seri']::text[]),
  ('Neotoma albigula subsp. varia','P',NULL,ARRAY['Neotoma albigula subsp. varia','Neotoma varia']::text[]),
  ('Neotoma bryanti','A',2438451,ARRAY['Neotoma bryanti']::text[]),
  ('Neotoma bryanti subsp. Anthonyi población Isla Ángel de la Guarda','E',NULL,ARRAY[]::text[]),
  ('Neotoma bryanti subsp. marcosensis','A',NULL,ARRAY['Neotoma bryanti subsp. marcosensis','Neotoma lepida marcosensis']::text[]),
  ('Neotoma bryanti subsp. martinensis','P',8830534,ARRAY['Neotoma bryanti subsp. martinensis','Neotoma martinensis']::text[]),
  ('Neotoma insularis','A',NULL,ARRAY['Neotoma insularis','Neotoma lepida insularis']::text[]),
  ('Neotoma phenax','Pr',2438436,ARRAY['Neotoma phenax']::text[]),
  ('Ondatra zibethicus','A',5219858,ARRAY['Ondatra zibethicus','Castor zibethicus','Fiber zibethicus']::text[]),
  ('Oryzomys chapmani subsp. caudatus','Pr',NULL,ARRAY['Oryzomys chapmani subsp. caudatus','Handleyomys chapmani caudatus','Oryzomys alfaroi caudatus','Oryzomys caudatus']::text[]),
  ('Oryzomys couesi subsp. cozumelae','A',NULL,ARRAY['Oryzomys couesi subsp. cozumelae','Oryzomys cozumelae','Oryzomys palustris cozumelae']::text[]),
  ('Oryzomys fulgens','A',NULL,ARRAY['Oryzomys fulgens','Oryzomys crinitus','Oryzomys crinitus crinitus','Oryzomys couesi crinitus','Oryzomys couesi fulgens','Oryzomys palustris crinitus']::text[]),
  ('Oryzomys nelsoni','E',2438105,ARRAY['Oryzomys nelsoni']::text[]),
  ('Oryzomys peninsulae','E',NULL,ARRAY['Oryzomys peninsulae','Oryzomys couesi peninsulae','Oryzomys palustris peninsulae']::text[]),
  ('Otonyctomys hatti','A',2438376,ARRAY['Otonyctomys hatti']::text[]),
  ('Peromyscus boylii subsp. glasselli','A',NULL,ARRAY['Peromyscus boylii subsp. glasselli']::text[]),
  ('Peromyscus bullatus','Pr',2437994,ARRAY['Peromyscus bullatus']::text[]),
  ('Peromyscus caniceps','Pr',2437982,ARRAY['Peromyscus caniceps']::text[]),
  ('Peromyscus crinitus subsp. pallidissimus','A',NULL,ARRAY['Peromyscus crinitus subsp. pallidissimus']::text[]),
  ('Peromyscus dickeyi','Pr',2437975,ARRAY['Peromyscus dickeyi']::text[]),
  ('Peromyscus eremicus subsp. avius','A',NULL,ARRAY['Peromyscus eremicus subsp. avius']::text[]),
  ('Peromyscus eremicus subsp. cedrosensis','A',NULL,ARRAY['Peromyscus eremicus subsp. cedrosensis','Peromyscus cedrosensis']::text[]),
  ('Peromyscus eremicus subsp. cinereus','A',NULL,ARRAY['Peromyscus eremicus subsp. cinereus']::text[]),
  ('Peromyscus eremicus subsp. collatus','A',NULL,ARRAY['Peromyscus eremicus subsp. collatus','Peromyscus collatus']::text[]),
  ('Peromyscus eremicus subsp. insulicola','A',NULL,ARRAY['Peromyscus eremicus subsp. insulicola']::text[]),
  ('Peromyscus eremicus subsp. polypolius','A',NULL,ARRAY['Peromyscus eremicus subsp. polypolius']::text[]),
  ('Peromyscus eremicus subsp. tiburonensis','A',NULL,ARRAY['Peromyscus eremicus subsp. tiburonensis','Peromyscus tiburonensis']::text[]),
  ('Peromyscus eva subsp. carmeni','A',NULL,ARRAY['Peromyscus eva subsp. carmeni','Peromyscus eremicus carmeni']::text[]),
  ('Peromyscus guardia','P',2437986,ARRAY['Peromyscus guardia']::text[]),
  ('Peromyscus interparietalis','A',2438020,ARRAY['Peromyscus interparietalis']::text[]),
  ('Peromyscus leucopus subsp. cozumelae','A',NULL,ARRAY['Peromyscus leucopus subsp. cozumelae','Peromyscus cozumelae']::text[]),
  ('Peromyscus madrensis','A',2437979,ARRAY['Peromyscus madrensis','Peromyscus boylii madrensis']::text[]),
  ('Peromyscus maniculatus subsp. cineritius','E',NULL,ARRAY['Peromyscus maniculatus subsp. cineritius','Peromyscus cineritius']::text[]),
  ('Peromyscus maniculatus subsp. dorsalis','A',NULL,ARRAY['Peromyscus maniculatus subsp. dorsalis']::text[]),
  ('Peromyscus maniculatus subsp. dubius','A',NULL,ARRAY['Peromyscus maniculatus subsp. dubius','Peromyscus dubius']::text[]),
  ('Peromyscus maniculatus subsp. exiguus','A',NULL,ARRAY['Peromyscus maniculatus subsp. exiguus','Peromyscus maniculatus martinensis']::text[]),
  ('Peromyscus maniculatus subsp. geronimensis','A',NULL,ARRAY['Peromyscus maniculatus subsp. geronimensis','Peromyscus geronimensis']::text[]),
  ('Peromyscus maniculatus subsp. magdalenae','A',NULL,ARRAY['Peromyscus maniculatus subsp. magdalenae']::text[]),
  ('Peromyscus maniculatus subsp. margaritae','A',NULL,ARRAY['Peromyscus maniculatus subsp. margaritae']::text[]),
  ('Peromyscus mekisturus','A',2438030,ARRAY['Peromyscus mekisturus']::text[]),
  ('Peromyscus pembertoni','E',2437987,ARRAY['Peromyscus pembertoni']::text[]),
  ('Peromyscus pseudocrinitus','A',2438037,ARRAY['Peromyscus pseudocrinitus']::text[]),
  ('Peromyscus sejugis','A',2437992,ARRAY['Peromyscus sejugis']::text[]),
  ('Peromyscus slevini','A',2438029,ARRAY['Peromyscus slevini']::text[]),
  ('Peromyscus stephani','A',2438031,ARRAY['Peromyscus stephani']::text[]),
  ('Peromyscus winkelmanni','Pr',2437995,ARRAY['Peromyscus winkelmanni']::text[]),
  ('Peromyscus zarhynchus','Pr',2437977,ARRAY['Peromyscus zarhynchus','Peromyscus zarhynchus cristobalensis']::text[]),
  ('Reithrodontomys gracilis subsp. insularis','A',NULL,ARRAY['Reithrodontomys gracilis subsp. insularis']::text[]),
  ('Reithrodontomys microdon','A',2437856,ARRAY['Reithrodontomys microdon']::text[]),
  ('Reithrodontomys spectabilis','A',2437862,ARRAY['Reithrodontomys spectabilis']::text[]),
  ('Rheomys mexicanus','Pr',2439349,ARRAY['Rheomys mexicanus']::text[]),
  ('Rheomys thomasi subsp. chiapensis','Pr',NULL,ARRAY['Rheomys thomasi subsp. chiapensis']::text[]),
  ('Scotinomys teguina subsp. teguina','Pr',NULL,ARRAY['Scotinomys teguina subsp. teguina','Akodon teguina','Akodon teguina apricus','Scotinomys teguina subnubilis']::text[]),
  ('Tylomys bullaris','A',2438537,ARRAY['Tylomys bullaris']::text[]),
  ('Tylomys tumbalensis','Pr',2438538,ARRAY['Tylomys tumbalensis','Tylomys nudicaudus tumbalensis']::text[]),
  ('Xenomys nelsoni','A',2437945,ARRAY['Xenomys nelsoni']::text[]),
  ('Cyclopes didactylus','P',2436326,ARRAY['Cyclopes didactylus','Myrmecophaga didactyla']::text[]),
  ('Cabassous centralis','P',2440806,ARRAY['Cabassous centralis','Tatoua centralis']::text[]),
  ('Delphinus capensis','Pr',NULL,ARRAY['Delphinus capensis']::text[]),
  ('Delphinus delphis','Pr',8324617,ARRAY['Delphinus delphis']::text[]),
  ('Feresa attenuata','Pr',2440530,ARRAY['Feresa attenuata']::text[]),
  ('Globicephala macrorhynchus','Pr',2440605,ARRAY['Globicephala macrorhynchus']::text[]),
  ('Grampus griseus','Pr',5220027,ARRAY['Grampus griseus']::text[]),
  ('Lagenodelphis hosei','Pr',2440493,ARRAY['Lagenodelphis hosei']::text[]),
  ('Lagenorhynchus obliquidens','Pr',5220069,ARRAY['Lagenorhynchus obliquidens']::text[]),
  ('Lissodelphis borealis','Pr',2440467,ARRAY['Lissodelphis borealis']::text[]),
  ('Orcinus orca','Pr',2440483,ARRAY['Orcinus orca']::text[]),
  ('Peponocephala electra','Pr',2440470,ARRAY['Peponocephala electra']::text[]),
  ('Pseudorca crassidens','Pr',2440440,ARRAY['Pseudorca crassidens']::text[]),
  ('Stenella attenuata','Pr',5220050,ARRAY['Stenella attenuata']::text[]),
  ('Stenella clymene','Pr',5220064,ARRAY['Stenella clymene']::text[]),
  ('Stenella coeruleoalba','Pr',5220055,ARRAY['Stenella coeruleoalba']::text[]),
  ('Stenella frontalis','Pr',5220045,ARRAY['Stenella frontalis']::text[]),
  ('Stenella longirostris','Pr',5220060,ARRAY['Stenella longirostris']::text[]),
  ('Steno bredanensis','Pr',2440433,ARRAY['Steno bredanensis']::text[]),
  ('Tursiops truncatus','Pr',2440447,ARRAY['Tursiops truncatus']::text[]),
  ('Caluromys derbianus','A',2439992,ARRAY['Caluromys derbianus','Didelphis derbianus']::text[]),
  ('Chironectes minimus','P',5219955,ARRAY['Chironectes minimus','Lutra minima']::text[]),
  ('Metachirus nudicaudatus','A',9686324,ARRAY['Metachirus nudicaudatus','Didelphis nudicaudata']::text[]),
  ('Centronycteris centralis','Pr',4265249,ARRAY['Centronycteris centralis','Centronycteris maximiliani']::text[]),
  ('Peropteryx kappleri subsp. kappleri','Pr',7261660,ARRAY['Peropteryx kappleri subsp. kappleri']::text[]),
  ('Rhynchonycteris naso','Pr',2433095,ARRAY['Rhynchonycteris naso','Emballonura lineata','Proboscidea villosa','Vespertilio naso']::text[]),
  ('Saccopteryx leptura','Pr',5218730,ARRAY['Saccopteryx leptura','Saccopteryx lepturus','Vespertilio lepturus']::text[]),
  ('Coendou mexicanus','A',2437603,ARRAY['Coendou mexicanus','Sphiggurus mexicanus']::text[]),
  ('Erethizon dorsatum','P',NULL,ARRAY['Erethizon dorsatum','Erethizon dorsatus','Hystrix dorsata']::text[]),
  ('Eschrichtius robustus','Pr',2440704,ARRAY['Eschrichtius robustus']::text[]),
  ('Herpailurus yagouaroundi','A',2435146,ARRAY['Herpailurus yagouaroundi','Felis jaguarondi','Felis yagouaroundi','Puma yagouaroundi']::text[]),
  ('Leopardus pardalis','P',2434982,ARRAY['Leopardus pardalis','Felis pardalis','Leopardus pardilis']::text[]),
  ('Leopardus wiedii','P',2434950,ARRAY['Leopardus wiedii','Felis wiedii']::text[]),
  ('Panthera onca','P',5219426,ARRAY['Panthera onca','Felis onca']::text[]),
  ('Cratogeomys fumosus','A',4264557,ARRAY['Cratogeomys fumosus','Cratogeomys gymnurus','Cratogeomys gymnurus gymnurus','Geomys fumosus','Pappogeomys fumosus','Platygeomys fumosus']::text[]),
  ('Geomys personatus','A',2439375,ARRAY['Geomys personatus']::text[]),
  ('Geomys tropicalis','A',2439374,ARRAY['Geomys tropicalis','Geomys personatus tropicalis']::text[]),
  ('Orthogeomys cuniculus','A',2439412,ARRAY['Orthogeomys cuniculus']::text[]),
  ('Orthogeomys lanius','A',2439410,ARRAY['Orthogeomys lanius']::text[]),
  ('Pappogeomys bulleri subsp. alcorni','Pr',8942452,ARRAY['Pappogeomys bulleri subsp. alcorni','Pappogeomys alcorni','Pappogeomys bulleri alconi']::text[]),
  ('Zygogeomys trichopus','P',2439380,ARRAY['Zygogeomys trichopus']::text[]),
  ('Chaetodipus ammophilus subsp. ammophilus','A',NULL,ARRAY['Chaetodipus ammophilus subsp. ammophilus','Chaetodipus arenarius ammophilus','Perognathus arenarius ammophilus','Perognathus penicillatus ammophilus']::text[]),
  ('Chaetodipus ammophilus subsp. dalquesti','Pr',NULL,ARRAY['Chaetodipus ammophilus subsp. dalquesti','Chaetodipus dalquesti','Perognathus dalquesti']::text[]),
  ('Chaetodipus arenarius subsp. albulus','A',4263351,ARRAY['Chaetodipus arenarius subsp. albulus','Perognathus arenarius albulus','Perognathus penicillatus albulus']::text[]),
  ('Chaetodipus baileyi subsp. insularis','P',4263357,ARRAY['Chaetodipus baileyi subsp. insularis','Perognathus baileyi insularis']::text[]),
  ('Chaetodipus fallax subsp. anthonyi','A',4263334,ARRAY['Chaetodipus fallax subsp. anthonyi','Chaetodipus anthonyi']::text[]),
  ('Chaetodipus intermedius subsp. minimus','A',4263340,ARRAY['Chaetodipus intermedius subsp. minimus','Perognathus intermedius minimus','Perognathus penicillatus minimus']::text[]),
  ('Chaetodipus penicillatus subsp. seri','A',4263352,ARRAY['Chaetodipus penicillatus subsp. seri','Perognathus formosus goldmani','Perognathus penicillatus seri']::text[]),
  ('Chaetodipus siccus','A',8404054,ARRAY['Chaetodipus siccus','Chaetodipus arenarius siccus','Perognathus arenarius siccus','Perognathus penicillatus siccus']::text[]),
  ('Chaetodipus spinatus subsp. bryanti','P',4263331,ARRAY['Chaetodipus spinatus subsp. bryanti','Perognathus bryanti']::text[]),
  ('Chaetodipus spinatus subsp. evermanni','E',4263324,ARRAY['Chaetodipus spinatus subsp. evermanni','Perognathus evermanni','Perognathus spinatus evermanni']::text[]),
  ('Chaetodipus spinatus subsp. guardiae','A',4263317,ARRAY['Chaetodipus spinatus subsp. guardiae','Perognathus spinatus guardiae']::text[]),
  ('Chaetodipus spinatus subsp. lambi','A',4263311,ARRAY['Chaetodipus spinatus subsp. lambi','Perognathus spinatus lambi']::text[]),
  ('Chaetodipus spinatus subsp. latijugularis','P',4263304,ARRAY['Chaetodipus spinatus subsp. latijugularis','Perognathus spinatus latijugularis']::text[]),
  ('Chaetodipus spinatus subsp. lorenzi','A',4263298,ARRAY['Chaetodipus spinatus subsp. lorenzi','Perognathus spinatus lorenzi']::text[]),
  ('Chaetodipus spinatus subsp. macrosensis','A',4263288,ARRAY['Chaetodipus spinatus subsp. macrosensis']::text[]),
  ('Chaetodipus spinatus subsp. margaritae','A',4263364,ARRAY['Chaetodipus spinatus subsp. margaritae','Perognathus margaritae','Perognathus spinatus margaritae']::text[]),
  ('Chaetodipus spinatus subsp. occultus','A',4263356,ARRAY['Chaetodipus spinatus subsp. occultus','Perognathus spinatus nelsoni','Perognathus spinatus occultus']::text[]),
  ('Chaetodipus spinatus subsp. pullus','A',4263329,ARRAY['Chaetodipus spinatus subsp. pullus','Perognathus spinatus pullus']::text[]),
  ('Chaetodipus spinatus subsp. seorsus','A',4263315,ARRAY['Chaetodipus spinatus subsp. seorsus','Perognathus spinatus seorsus']::text[]),
  ('Dipodomys gravipes','E',2439544,ARRAY['Dipodomys gravipes']::text[]),
  ('Dipodomys merriami subsp. insularis','P',4263244,ARRAY['Dipodomys merriami subsp. insularis','Dipodomys insularis']::text[]),
  ('Dipodomys merriami subsp. margaritae','P',4263237,ARRAY['Dipodomys merriami subsp. margaritae','Dipodomys margaritae']::text[]),
  ('Dipodomys merriami subsp. mitchelli','A',4263214,ARRAY['Dipodomys merriami subsp. mitchelli','Dipodomys mitchelli']::text[]),
  ('Dipodomys phillipsii','Pr',2439519,ARRAY['Dipodomys phillipsii']::text[]),
  ('Dipodomys phillipsii subsp. oaxacae','A',4263195,ARRAY['Dipodomys phillipsii subsp. oaxacae']::text[]),
  ('Dipodomys phillipsii subsp. perotensis','A',4263178,ARRAY['Dipodomys phillipsii subsp. perotensis','Dipodomys perotensis','Dipodomys phillipsii perotae']::text[]),
  ('Dipodomys phillipsii subsp. phillipsii','A',7261489,ARRAY['Dipodomys phillipsii subsp. phillipsii']::text[]),
  ('Heteromys nelsoni','Pr',2439573,ARRAY['Heteromys nelsoni']::text[]),
  ('Heteromys spectabilis','Pr',2439504,ARRAY['Heteromys spectabilis','Liomys spectabilis']::text[]),
  ('Perognathus amplus subsp. amplus','Pr',7261480,ARRAY['Perognathus amplus subsp. amplus','Perognathus amplus jacksoni','Perognathus amplus rotundus']::text[]),
  ('Lepus alleni subsp. tiburonensis','Pr',6164867,ARRAY['Lepus alleni subsp. tiburonensis']::text[]),
  ('Lepus californicus subsp. insularis','Pr',NULL,ARRAY['Lepus californicus subsp. insularis','Lepus edwardsi','Lepus insularis']::text[]),
  ('Lepus californicus subsp. magdalenae','Pr',6164945,ARRAY['Lepus californicus subsp. magdalenae']::text[]),
  ('Lepus californicus subsp. xanti','Pr',8776554,ARRAY['Lepus californicus subsp. xanti','Lepus californicus sheldoni']::text[]),
  ('Lepus flavigularis','P',2436717,ARRAY['Lepus flavigularis','Lepus callotis flavigularis']::text[]),
  ('Romerolagus diazi','P',2436686,ARRAY['Romerolagus diazi','Lepus diazi','Romerolagus nelsoni']::text[]),
  ('Sylvilagus bachmani subsp. cerrosensis','P',6164823,ARRAY['Sylvilagus bachmani subsp. cerrosensis','Lepus cerrosensis']::text[]),
  ('Sylvilagus bachmani subsp. mansuetus','P',9174688,ARRAY['Sylvilagus bachmani subsp. mansuetus']::text[]),
  ('Sylvilagus graysoni','P',2436922,ARRAY['Sylvilagus graysoni']::text[]),
  ('Sylvilagus insonus','P',2436921,ARRAY['Sylvilagus insonus','Lepus insonus']::text[]),
  ('Conepatus semistriatus subsp. amazonicus','Pr',6164458,ARRAY['Conepatus semistriatus subsp. amazonicus','Conepatus semistriatus conepatl']::text[]),
  ('Spilogale pygmaea','A',2434821,ARRAY['Spilogale pygmaea']::text[]),
  ('Cynomops mexicanus','Pr',4266504,ARRAY['Cynomops mexicanus','Molossops greenhalli mexicanus']::text[]),
  ('Eumops nanus','Pr',8033239,ARRAY['Eumops nanus','Eumops bonariensis nanus','Promops nanus']::text[]),
  ('Pteronotus gymnonotus','A',5218624,ARRAY['Pteronotus gymnonotus','Dermonotus suapurensis','Pteronotus suapurensis','Pteronotus suapurensis centralis','Pteronotus suapurensis suapurensis']::text[]),
  ('Eira barbara','P',2433716,ARRAY['Eira barbara','Galictis barbara','Mustela barbara']::text[]),
  ('Enhydra lutris subsp. nereis','P',6163936,ARRAY['Enhydra lutris subsp. nereis','Enhydris lutris','Latax lutris nereis']::text[]),
  ('Galictis vittata','A',5218906,ARRAY['Galictis vittata','Galictis allamandi','Viverra vittata']::text[]),
  ('Lontra longicaudis subsp. annectens','A',6163971,ARRAY['Lontra longicaudis subsp. annectens','Lontra longicaudis annectes','Lutra annectens','Lutra annectens annectens','Lutra annectens latidens','Lutra latidens','Lutra longicaudis annectens']::text[]),
  ('Taxidea taxus','A',2434102,ARRAY['Taxidea taxus','Ursus taxus']::text[]),
  ('Tamandua mexicana subsp. mexicana','P',7059484,ARRAY['Tamandua mexicana subsp. mexicana','Tamandua mexicana hesperia']::text[]),
  ('Noctilio albiventris subsp. minor','Pr',4265266,ARRAY['Noctilio albiventris subsp. minor','Noctilio albiventer','Noctilio minor']::text[]),
  ('Arctocephalus townsendi','P',NULL,ARRAY['Arctocephalus townsendi']::text[]),
  ('Zalophus californianus','Pr',2433458,ARRAY['Zalophus californianus']::text[]),
  ('Mirounga angustirostris','A',2434813,ARRAY['Mirounga angustirostris']::text[]),
  ('Monachus tropicalis','E',8443316,ARRAY['Monachus tropicalis','Neomonachus tropicalis']::text[]),
  ('Phoca vitulina subsp. richardii','Pr',6163798,ARRAY['Phoca vitulina subsp. richardii']::text[]),
  ('Phocoena sinus','P',2440665,ARRAY['Phocoena sinus']::text[]),
  ('Phocoenoides dalli','Pr',2440684,ARRAY['Phocoenoides dalli']::text[]),
  ('Choeronycteris mexicana','A',2433207,ARRAY['Choeronycteris mexicana']::text[]),
  ('Chrotopterus auritus','A',5218753,ARRAY['Chrotopterus auritus']::text[]),
  ('Dermanura watsoni','Pr',4265337,ARRAY['Dermanura watsoni','Artibeus watsoni']::text[]),
  ('Diaemus youngi','Pr',NULL,ARRAY['Diaemus youngi','Desmodus youngi','Diaemus youngi cypselinus']::text[]),
  ('Enchisthenes hartii','Pr',4265356,ARRAY['Enchisthenes hartii','Artibeus hartii','Dermanura hartii']::text[]),
  ('Lampronycteris brachyotis','A',4265427,ARRAY['Lampronycteris brachyotis','Glyphonycteris brachyotis','Schizostoma brachyotis']::text[]),
  ('Leptonycteris nivalis','A',2433317,ARRAY['Leptonycteris nivalis']::text[]),
  ('Leptonycteris yerbabuenae','Pr',2433312,ARRAY['Leptonycteris yerbabuenae','Leptonycteris curasoae yerbabuenae']::text[]),
  ('Lonchorhina aurita','A',2433215,ARRAY['Lonchorhina aurita']::text[]),
  ('Lophostoma brasiliense','A',5706814,ARRAY['Lophostoma brasiliense','Tonatia nicaraguae']::text[]),
  ('Lophostoma evotis','A',5706817,ARRAY['Lophostoma evotis','Tonatia evotis']::text[]),
  ('Macrophyllum macrophyllum','A',5218752,ARRAY['Macrophyllum macrophyllum','Phyllostoma macrophyllum']::text[]),
  ('Micronycteris schmidtorum','A',2433285,ARRAY['Micronycteris schmidtorum']::text[]),
  ('Mimon cozumelae','A',4265293,ARRAY['Mimon cozumelae']::text[]),
  ('Mimon crenulatum','A',8962358,ARRAY['Mimon crenulatum','Phyllostoma crenulatum','Gardnerycteris crenulatum']::text[]),
  ('Musonycteris harrisoni','P',2433321,ARRAY['Musonycteris harrisoni','Choeronycteris harrisoni']::text[]),
  ('Phylloderma stenops','A',2433171,ARRAY['Phylloderma stenops']::text[]),
  ('Tonatia saurophila','A',7261667,ARRAY['Tonatia saurophila']::text[]),
  ('Trachops cirrhosus','A',2433300,ARRAY['Trachops cirrhosus','Vampyrus cirrhosus']::text[]),
  ('Vampyrum spectrum','P',2433341,ARRAY['Vampyrum spectrum','Vampyrum spectrum nelsoni','Vespertilio spectrum']::text[]),
  ('Kogia breviceps','Pr',2440694,ARRAY['Kogia breviceps']::text[]),
  ('Kogia sima','Pr',2440691,ARRAY['Kogia sima','Kogia simus','Physeter simus']::text[]),
  ('Physeter macrocephalus','Pr',8123917,ARRAY['Physeter macrocephalus']::text[]),
  ('Bassariscus astutus subsp. insulicola','A',6164408,ARRAY['Bassariscus astutus subsp. insulicola']::text[]),
  ('Bassariscus astutus subsp. saxicola','A',6164410,ARRAY['Bassariscus astutus subsp. saxicola','Bassariscus saxicola']::text[]),
  ('Bassariscus sumichrasti','Pr',2433551,ARRAY['Bassariscus sumichrasti','Bassaris sumichrasti','Jentinkia sumichrasti']::text[]),
  ('Nasua narica subsp. nelsoni','A',6164386,ARRAY['Nasua narica subsp. nelsoni','Nasua nelsoni','Nasua thersites']::text[]),
  ('Potos flavus','Pr',2433573,ARRAY['Potos flavus','Lemur flavus']::text[]),
  ('Procyon lotor subsp. insularis','P',5218800,ARRAY['Procyon lotor subsp. insularis','Procyon insularis','Procyon insularis insularis','Procyon insularis vicinus']::text[]),
  ('Procyon pygmaeus','P',5218818,ARRAY['Procyon pygmaeus']::text[]),
  ('Ammospermophil us leucurus subsp. insularis','A',NULL,ARRAY['Ammospermophilus leucurus subsp. insularis','Ammospermophilus insularis','Citellus insularis','Citellus leucurus insularis']::text[]),
  ('Callospermophilu s madrensis','Pr',8228292,ARRAY['Callospermophilus madrensis','Citellus madrensis','Spermophilus madrensis']::text[]),
  ('Cynomys ludovicianus','P',2437232,ARRAY['Cynomys ludovicianus','Arctomys ludoviciana']::text[]),
  ('Cynomys mexicanus','P',2437234,ARRAY['Cynomys mexicanus']::text[]),
  ('Glaucomys volans','A',2437338,ARRAY['Glaucomys volans','Mus volans']::text[]),
  ('Neotamias merriami','Pr',2437444,ARRAY['Neotamias merriami','Tamias merriami']::text[]),
  ('Sciurus aberti subsp. barberi','Pr',5706641,ARRAY['Sciurus aberti subsp. barberi']::text[]),
  ('Sciurus aberti subsp. durangi','Pr',5706636,ARRAY['Sciurus aberti subsp. durangi','Sciurus durangi','Sciurus aberti phaeurus']::text[]),
  ('Sciurus arizonensis','A',5219674,ARRAY['Sciurus arizonensis']::text[]),
  ('Sciurus griseus','A',5219672,ARRAY['Sciurus griseus','Sciurus fossor']::text[]),
  ('Sciurus oculatus','Pr',5219664,ARRAY['Sciurus oculatus']::text[]),
  ('Sciurus variegatoides','Pr',5219677,ARRAY['Sciurus variegatoides']::text[]),
  ('Tamiasciurus mearnsi','A',2437280,ARRAY['Tamiasciurus mearnsi','Sciurus douglasi mearnsi','Sciurus hudsonius mearnsi','Sciurus mearnsi']::text[]),
  ('Xerospermophilus spilosoma subsp. perotensis','A',NULL,ARRAY['Xerospermophilus spilosoma subsp. perotensis','Citellus perotensis','Spermophilus perotensis','Xerospermophilus perotensis']::text[]),
  ('Cryptotis alticola','Pr',5219500,ARRAY['Cryptotis alticola','Blarina alticola','Cryptotis euryrhynchis']::text[]),
  ('Cryptotis goldmani','Pr',5219488,ARRAY['Cryptotis goldmani','Blarina fossor','Blarina mexicana goldmani','Blarina mexicana machetes','Cryptotis fossor','Cryptotis guerrerensis']::text[]),
  ('Cryptotis magnus','Pr',NULL,ARRAY['Cryptotis magnus','Blarina magna']::text[]),
  ('Cryptotis mayensis','Pr',5219502,ARRAY['Cryptotis mayensis','Blarina mayensis','Blarina mexicana','Cryptotis micrura']::text[]),
  ('Cryptotis nelsoni','Pr',5219480,ARRAY['Cryptotis nelsoni','Blarina nelsoni']::text[]),
  ('Cryptotis obscurus','Pr',NULL,ARRAY['Cryptotis obscurus','Blarina obscura','Cryptotis mexicana madrea']::text[]),
  ('Cryptotis parvus subsp. soricinus','Pr',NULL,ARRAY['Cryptotis parvus subsp. soricinus','Blarina soricina','Cryptotis soricina']::text[]),
  ('Cryptotis peregrina','Pr',5219482,ARRAY['Cryptotis peregrina','Blarina mexicana peregrina']::text[]),
  ('Cryptotis tropicalis','Pr',5219496,ARRAY['Cryptotis tropicalis','Blarina micrura','Blarina tropicalis','Corsira tropicalis','Cryptotis parva tropicalis']::text[]),
  ('Megasorex gigas','A',2435912,ARRAY['Megasorex gigas','Notiosorex gigas']::text[]),
  ('Notiosorex crawfordi','A',2435812,ARRAY['Notiosorex crawfordi','Sorex crawfordi']::text[]),
  ('Notiosorex evotis','A',2435810,ARRAY['Notiosorex evotis','Sorex evotis']::text[]),
  ('Notiosorex villai','A',2435811,ARRAY['Notiosorex villai']::text[]),
  ('Sorex arizonae','P',2435958,ARRAY['Sorex arizonae']::text[]),
  ('Sorex macrodon','A',2436077,ARRAY['Sorex macrodon']::text[]),
  ('Sorex milleri','Pr',2436051,ARRAY['Sorex milleri']::text[]),
  ('Sorex monticola','A',NULL,ARRAY['Sorex monticola','Sorex obscurus']::text[]),
  ('Sorex ornatus subsp. juncensis','A',6163342,ARRAY['Sorex ornatus subsp. juncensis','Sorex californicus juncensis','Sorex juncensis']::text[]),
  ('Sorex ornatus subsp. ornatus','A',7059216,ARRAY['Sorex ornatus subsp. ornatus','Sorex oreinus','Sorex orinomus']::text[]),
  ('Sorex salvini subsp. cristobalensis','A',NULL,ARRAY['Sorex salvini subsp. cristobalensis','Sorex godmani','Sorex saussurei cristobalensis','Sorex saussurei godmani']::text[]),
  ('Sorex salvini subsp. oaxacae','A',NULL,ARRAY['Sorex salvini subsp. oaxacae','Sorex saussurei oaxacae']::text[]),
  ('Sorex salvini subsp. veraecrucis','Pr',NULL,ARRAY['Sorex salvini subsp. veraecrucis','Sorex saussurei veraecrucis','Sorex veraecrucis']::text[]),
  ('Sorex sclateri','A',2435988,ARRAY['Sorex sclateri']::text[]),
  ('Sorex stizodon','A',2436087,ARRAY['Sorex stizodon']::text[]),
  ('Sorex veraepacis subsp. chiapensis','A',6163322,ARRAY['Sorex veraepacis subsp. chiapensis']::text[]),
  ('Sorex veraepacis subsp. mutabilis','A',6163323,ARRAY['Sorex veraepacis subsp. mutabilis','Sorex saussurei mutabilis']::text[]),
  ('Scalopus aquaticus','P',2436230,ARRAY['Scalopus aquaticus','Sorex aquaticus']::text[]),
  ('Scapanus latimanus subsp. anthonyi','P',6163431,ARRAY['Scapanus latimanus subsp. anthonyi','Scapanus anthonyi']::text[]),
  ('Scapanus latimanus','A',2436194,ARRAY['Scapanus latimanus','Scalopus latimanus']::text[]),
  ('Tapirus bairdii','P',8395500,ARRAY['Tapirus bairdii','Elasmognathus bairdii','Elasmognathus dowii','Tapirella bairdii']::text[]),
  ('Tayassu pecari subsp. ringens','P',4262849,ARRAY['Tayassu pecari subsp. ringens','Dicotyles labiatus','Tayassu albirostris ringens']::text[]),
  ('Thyroptera tricolor subsp. albiventer','Pr',4265194,ARRAY['Thyroptera tricolor subsp. albiventer','Hyonycteris albiventer','Thyroptera albiventer','Thyroptera bicolor','Thyroptera tricolor albigula']::text[]),
  ('Trichechus manatus','P',2435296,ARRAY['Trichechus manatus']::text[]),
  ('Ursus americanus','P',2433407,ARRAY['Ursus americanus']::text[]),
  ('Ursus americanus subsp. eremicus pobl. Sierra El Burro, Coahuila','Pr',NULL,ARRAY[]::text[]),
  ('Ursus arctos subsp. horribilis','E',6163845,ARRAY['Ursus arctos subsp. horribilis','Ursus arctos californicus','Ursus arctos nelsoni','Ursus horribilis','Ursus kennerleyi','Ursus magister','Ursus nelsoni']::text[]),
  ('Euderma maculatum','Pr',2432579,ARRAY['Euderma maculatum','Euderma maculata','Histiotus maculatus']::text[]),
  ('Lasionycteris noctivagans','Pr',2432341,ARRAY['Lasionycteris noctivagans','Scotophilus noctivagans','Vespertilio noctivagans']::text[]),
  ('Myotis albescens','Pr',2432424,ARRAY['Myotis albescens','Myotis argentatus','Vespertilio aenobarbus','Vespertilio albescens','Vespertilio arsinoë','Vespertilio isidore','Vespertilio leucogaster']::text[]),
  ('Myotis evotis subsp. evotis','Pr',7261862,ARRAY['Myotis evotis subsp. evotis']::text[]),
  ('Myotis nigricans subsp. carteri','Pr',4266452,ARRAY['Myotis nigricans subsp. carteri','Myotis carteri']::text[]),
  ('Myotis planiceps','P',2432441,ARRAY['Myotis planiceps']::text[]),
  ('Myotis vivesi','P',2432394,ARRAY['Myotis vivesi','Pizonyx vivesi']::text[]),
  ('Rhogeessa genowaysi','A',2432272,ARRAY['Rhogeessa genowaysi']::text[]),
  ('Rhogeessa mira','Pr',2432275,ARRAY['Rhogeessa mira']::text[]),
  ('Berardius bairdii','Pr',2440388,ARRAY['Berardius bairdii']::text[]),
  ('Mesoplodon densirostris','Pr',2440403,ARRAY['Mesoplodon densirostris']::text[]),
  ('Mesoplodon europaeus','Pr',2440397,ARRAY['Mesoplodon europaeus']::text[]),
  ('Mesoplodon ginkgodens','Pr',2440410,ARRAY['Mesoplodon ginkgodens']::text[]),
  ('Mesoplodon peruvianus','Pr',2440406,ARRAY['Mesoplodon peruvianus']::text[]),
  ('Ziphius cavirostris','Pr',2440369,ARRAY['Ziphius cavirostris']::text[])
), upserted AS (
  INSERT INTO public.nom059_species (source, listed_name, category, gbif_key, names)
  SELECT 'dof-2019-11-14', v.listed_name, v.category, v.gbif_key, v.names FROM v
  ON CONFLICT (source, listed_name) DO UPDATE
     SET category = EXCLUDED.category, gbif_key = EXCLUDED.gbif_key, names = EXCLUDED.names
   WHERE (nom059_species.category, nom059_species.gbif_key, nom059_species.names)
         IS DISTINCT FROM (EXCLUDED.category, EXCLUDED.gbif_key, EXCLUDED.names)
  RETURNING 1
)
DELETE FROM public.nom059_species s
 WHERE s.source = 'dof-2019-11-14'
   AND NOT EXISTS (SELECT 1 FROM v WHERE v.listed_name = s.listed_name);
-- END GENERATED: nom059_species

UPDATE public.nom059_species s
   SET name_keys = k.keys
  FROM (SELECT source, listed_name,
               coalesce(ARRAY(SELECT DISTINCT key FROM unnest(names) n, public.taxon_name_key(n) key
                               WHERE key IS NOT NULL ORDER BY key), '{}') AS keys
          FROM public.nom059_species) k
 WHERE s.source = k.source AND s.listed_name = k.listed_name
   AND s.name_keys IS DISTINCT FROM k.keys;

-- Existing taxa: the no-op SET fires the BEFORE trigger, which raises
-- status and level where the list, the status or the family call for it,
-- and the AFTER trigger carries a new level to the taxon's observations.
UPDATE public.taxa t
   SET nom059_status = t.nom059_status
 WHERE t.nom059_status IS DISTINCT FROM public.strictest_nom059(
         t.nom059_status,
         public.nom059_category_for(ARRAY[t.scientific_name, t.canonical_name], t.gbif_taxon_key))
    OR t.obscure_level IS DISTINCT FROM public.strictest_obscure_level(
         t.obscure_level,
         public.taxon_obscure_level_for(
           public.strictest_nom059(
             t.nom059_status,
             public.nom059_category_for(ARRAY[t.scientific_name, t.canonical_name], t.gbif_taxon_key)),
           t.cites_appendix, t.iucn_category, t.family));

-- ════════════════════════════════════════════════════════════════════════
-- LOCATION PRIVACY BACKFILL (2026-12) — consistent public points
-- ════════════════════════════════════════════════════════════════════════
-- Brings existing rows in line with the rules above (public_point,
-- observation_location_privacy, observation_place_for, the project link
-- rules) and rebuilds the public aggregates with them. Every step only
-- touches rows that differ from what the rules give, so a replay is a
-- no-op apart from the two aggregate rebuilds, which are full rebuilds by
-- design.

-- 1. The requested level. Until now a new primary identification replaced
--    obscure_level with the taxon's, and no taxon had a level, so the
--    current value is what the observer or an admin set.
UPDATE public.observations
   SET obscure_level_requested = obscure_level
 WHERE obscure_level_requested IS NULL;

-- 2. Level and obscured point (the privacy trigger recomputes both; the
--    no-op SET only fires it). Rows whose level changes also get their
--    place and project re-evaluated by the triggers that follow it.
UPDATE public.observations o
   SET obscure_level_requested = o.obscure_level_requested
 WHERE o.obscure_level IS DISTINCT FROM public.strictest_obscure_level(
         o.obscure_level_requested,
         (SELECT t.obscure_level FROM public.taxa t WHERE t.id = o.primary_taxon_id))
    OR ST_AsEWKB(o.location_obscured::geometry) IS DISTINCT FROM ST_AsEWKB((CASE
         WHEN public.obscure_cell_deg(o.obscure_level) IS NULL THEN NULL
         ELSE public.public_point(o.obscure_level, o.location) END)::geometry);

-- 3. Places at public precision, 4. automatic cells regenerated from their
--    slug (never centred on an observation's point), 5. cells nobody points
--    to deleted.
DO $location_privacy_places$
DECLARE
  r       record;
  v_place uuid;
BEGIN
  FOR r IN SELECT id, location, obscure_level, place_id FROM public.observations WHERE location IS NOT NULL LOOP
    v_place := public.observation_place_for(r.location, r.obscure_level);
    IF v_place IS DISTINCT FROM r.place_id THEN
      UPDATE public.observations SET place_id = v_place WHERE id = r.id;
    END IF;
  END LOOP;

  UPDATE public.places pl
     SET geometry = g.geom, updated_at = now()
    FROM (SELECT id, public.auto_place_geom_from_slug(slug) AS geom
            FROM public.places WHERE source = 'auto_h3') g
   WHERE pl.id = g.id
     AND g.geom IS NOT NULL
     AND NOT ST_Equals(pl.geometry::geometry, g.geom::geometry);

  PERFORM public.prune_orphan_auto_places();
END;
$location_privacy_places$;

-- 6. Project links the rules do not allow are re-tagged.
UPDATE public.observations o
   SET project_id = public.observation_project_for(o.observer_id, o.obscure_level, o.location)
 WHERE o.project_id IS NOT NULL
   AND NOT public.observation_project_allowed(o.project_id, o.observer_id, o.obscure_level, o.location);

-- 7. Centroids from public points of public rows (as recompute_user_stats
--    now computes them).
UPDATE public.users u
   SET centroid_geog = c.centroid
  FROM (SELECT u2.id,
               (SELECT ST_Centroid(ST_Collect(o.location_public::geometry))::geography
                  FROM public.observations o
                 WHERE o.observer_id = u2.id
                   AND o.sync_status = 'synced'
                   AND NOT o.hidden
                   AND o.location_public IS NOT NULL) AS centroid
          FROM public.users u2) c
 WHERE u.id = c.id
   AND ST_AsEWKB(u.centroid_geog::geometry) IS DISTINCT FROM ST_AsEWKB(c.centroid::geometry);

-- 8. Aggregates readable by anyone, rebuilt from public points (both are
--    full rebuilds).
SELECT public.recompute_probable_taxa_cache();
SELECT public.refresh_taxon_ranges();
