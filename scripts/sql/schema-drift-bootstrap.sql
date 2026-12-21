-- schema-drift-report: the Supabase-managed objects a fresh database needs
-- before docs/specs/infra/supabase-schema.sql can apply (auth, storage,
-- cron and net stubs, the Supabase roles). Copied from db-validate.yml's
-- "Stub Supabase auth schema and helpers" step, which this workflow does
-- not share so the two can change independently. If that step changes in
-- a way that matters to the comparison, copy it again.
--
-- One addition at the end: Supabase's default privileges for tables and
-- sequences, not only functions. Production grants every new table to
-- anon/authenticated through them, so without this every table grant
-- would show up as drift.

CREATE SCHEMA IF NOT EXISTS auth;

-- Minimal stub of auth.users with the columns the rastrum schema reads.
-- raw_user_meta_data is the JSONB Supabase populates from the
-- OAuth provider's identity payload (name, avatar_url, picture, etc.).
CREATE TABLE IF NOT EXISTS auth.users (
  id                 uuid PRIMARY KEY,
  email              text,
  phone              text,
  raw_user_meta_data jsonb,
  raw_app_meta_data  jsonb,
  created_at         timestamptz DEFAULT now(),
  updated_at         timestamptz DEFAULT now()
);

-- auth.uid() returns the calling user's UUID; null in this validate context.
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

-- auth.role() and auth.email() are referenced by some policies.
CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT COALESCE(current_setting('request.jwt.claim.role', true), 'anon') $$;
CREATE OR REPLACE FUNCTION auth.email() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT current_setting('request.jwt.claim.email', true) $$;

-- Roles Supabase defines on a real project.
DO $$ BEGIN CREATE ROLE anon          NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role  NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

-- Supabase projects ship this default privilege, so every function
-- the schema creates gets an explicit EXECUTE grant for anon and
-- authenticated that `REVOKE ... FROM PUBLIC` does not remove.
-- Mirrored here (functions only) so lint check 4 sees function
-- EXECUTE for anon as production does. Supabase's defaults also
-- cover tables and sequences; those are not mirrored yet.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;

-- Storage stubs (Supabase manages these on real projects).
CREATE SCHEMA IF NOT EXISTS storage;

CREATE TABLE IF NOT EXISTS storage.buckets (
  id                 text PRIMARY KEY,
  name               text NOT NULL,
  public             boolean DEFAULT false,
  file_size_limit    bigint,
  allowed_mime_types text[],
  created_at         timestamptz DEFAULT now(),
  updated_at         timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS storage.objects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id   text REFERENCES storage.buckets(id),
  name        text,
  owner       uuid,
  created_at  timestamptz DEFAULT now(),
  updated_at  timestamptz DEFAULT now(),
  metadata    jsonb,
  path_tokens text[]
);

ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
GRANT ALL ON storage.buckets, storage.objects TO authenticated, service_role;
GRANT SELECT ON storage.buckets, storage.objects TO anon;

-- storage.foldername(text) — Supabase's real impl splits a path by '/' and
-- returns the array of folder segments minus the final filename. For the
-- validate context we just need a function that lets the policy compile
-- and evaluate correctly; the simplest equivalent splits on '/' and returns
-- all segments, which the only consuming policy ([1] != '.keep') reads
-- positionally from. See docs/specs/infra/supabase-schema.sql media_authenticated_list.
CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$ SELECT string_to_array($1, '/') $$;

-- Cron stubs MUST be created before supabase-schema.sql is applied,
-- because rastrum's schema now defines SQL functions whose body
-- references cron.job and cron.job_run_details (see
-- list_admin_cron_runs in PR3). LANGUAGE sql functions parse and
-- validate referenced relations at CREATE time, so cron.* must
-- exist before the schema apply, not after the cron-schedules apply.
CREATE SCHEMA IF NOT EXISTS cron;
CREATE TABLE IF NOT EXISTS cron.job (
  jobid    bigserial PRIMARY KEY,
  schedule text,
  command  text,
  nodename text DEFAULT 'localhost',
  nodeport int  DEFAULT 5432,
  database text DEFAULT 'postgres',
  username text DEFAULT 'postgres',
  active   boolean DEFAULT true,
  jobname  text
);
CREATE TABLE IF NOT EXISTS cron.job_run_details (
  runid           bigserial PRIMARY KEY,
  jobid           bigint REFERENCES cron.job(jobid),
  job_pid         int,
  database        text,
  username        text,
  command         text,
  status          text,
  return_message  text,
  start_time      timestamptz,
  end_time        timestamptz
);
CREATE OR REPLACE FUNCTION cron.schedule(jobname text, schedule text, command text)
  RETURNS bigint LANGUAGE sql AS $$
    INSERT INTO cron.job (jobname, schedule, command) VALUES ($1, $2, $3) RETURNING jobid;
  $$;
CREATE OR REPLACE FUNCTION cron.unschedule(jobname text)
  RETURNS boolean LANGUAGE sql AS $$
    DELETE FROM cron.job WHERE jobname = $1; SELECT true;
  $$;
CREATE OR REPLACE FUNCTION cron.unschedule(jobid bigint)
  RETURNS boolean LANGUAGE sql AS $$
    DELETE FROM cron.job WHERE jobid = $1; SELECT true;
  $$;
GRANT USAGE ON SCHEMA cron TO anon, authenticated, service_role;
GRANT SELECT ON cron.job, cron.job_run_details TO authenticated, service_role;

-- Net stubs (pg_net), same reason — schema may reference net.* in SQL functions.
CREATE SCHEMA IF NOT EXISTS net;
CREATE OR REPLACE FUNCTION net.http_post(
  url text, body jsonb DEFAULT '{}'::jsonb, params jsonb DEFAULT '{}'::jsonb,
  headers jsonb DEFAULT '{}'::jsonb, timeout_milliseconds integer DEFAULT 1000
) RETURNS bigint LANGUAGE sql AS $$ SELECT 0::bigint $$;
CREATE OR REPLACE FUNCTION net.http_get(
  url text, params jsonb DEFAULT '{}'::jsonb,
  headers jsonb DEFAULT '{}'::jsonb, timeout_milliseconds integer DEFAULT 1000
) RETURNS bigint LANGUAGE sql AS $$ SELECT 0::bigint $$;
GRANT USAGE ON SCHEMA net TO anon, authenticated, service_role;


-- Supabase's defaults also cover tables and sequences (see the header).
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
