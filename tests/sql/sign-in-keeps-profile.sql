-- handle_new_user() on a metadata update (what a sign-in does): a name or
-- photo the person removed or changed stays that way; a provider linked for
-- the first time still gives its photo. An account made with a magic link or
-- code (no provider name) gets no name, never one taken from its email.
-- Run by db-validate; rolled back.
BEGIN;
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('5e700000-0000-4000-8000-0000000000b1', 'cleared@test.rastrum', '{"full_name":"Provider Name","avatar_url":"https://x.test/p.png"}'),
  ('5e700000-0000-4000-8000-0000000000b2', 'own@test.rastrum',     '{"full_name":"Provider Name","avatar_url":"https://x.test/p.png"}'),
  ('5e700000-0000-4000-8000-0000000000b3', 'link@test.rastrum',    NULL),
  ('5e700000-0000-4000-8000-0000000000b4', 'magic.person@test.rastrum', NULL),
  ('5e700000-0000-4000-8000-0000000000b5', 'otp.person@test.rastrum',   '{}');
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.users WHERE id = '5e700000-0000-4000-8000-0000000000b1';
  IF r.display_name IS DISTINCT FROM 'Provider Name' OR r.avatar_url IS NULL OR r.username IS NULL THEN
    RAISE EXCEPTION 'FAIL [sign-in-1]: sign-up did not take the provider''s name and photo';
  END IF;

  SELECT * INTO r FROM public.users WHERE id = '5e700000-0000-4000-8000-0000000000b4';
  IF r.display_name IS NOT NULL OR r.username IS NULL OR r.username ILIKE '%magic%' THEN
    RAISE EXCEPTION 'FAIL [sign-in-5]: a magic-link sign-up got a name from its email, or no username';
  END IF;
  SELECT * INTO r FROM public.users WHERE id = '5e700000-0000-4000-8000-0000000000b5';
  IF r.display_name IS NOT NULL OR r.username IS NULL OR r.username ILIKE '%otp%' THEN
    RAISE EXCEPTION 'FAIL [sign-in-6]: a code sign-up got a name from its email, or no username';
  END IF;

  UPDATE public.users SET display_name = NULL, avatar_url = NULL WHERE id = '5e700000-0000-4000-8000-0000000000b1';
  UPDATE public.users SET display_name = 'Own Name', avatar_url = 'https://media.rastrum.org/a.jpg' WHERE id = '5e700000-0000-4000-8000-0000000000b2';
  UPDATE public.users SET display_name = NULL WHERE id = '5e700000-0000-4000-8000-0000000000b3';
  UPDATE auth.users SET raw_user_meta_data = '{"full_name":"Provider Name","picture":"https://x.test/new.png"}'
   WHERE id IN ('5e700000-0000-4000-8000-0000000000b1', '5e700000-0000-4000-8000-0000000000b2', '5e700000-0000-4000-8000-0000000000b3');

  -- A later magic-link sign-in rewrites the metadata without a name.
  UPDATE auth.users SET raw_user_meta_data = '{"email_verified":true}'
   WHERE id = '5e700000-0000-4000-8000-0000000000b4';
  SELECT * INTO r FROM public.users WHERE id = '5e700000-0000-4000-8000-0000000000b4';
  IF r.display_name IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [sign-in-7]: a magic-link sign-in gave a name from the email';
  END IF;

  SELECT * INTO r FROM public.users WHERE id = '5e700000-0000-4000-8000-0000000000b1';
  IF r.display_name IS NOT NULL OR r.avatar_url IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [sign-in-2]: a sign-in brought back a removed name or photo';
  END IF;
  SELECT * INTO r FROM public.users WHERE id = '5e700000-0000-4000-8000-0000000000b2';
  IF r.display_name <> 'Own Name' OR r.avatar_url <> 'https://media.rastrum.org/a.jpg' THEN
    RAISE EXCEPTION 'FAIL [sign-in-3]: a sign-in replaced the person''s own name or photo';
  END IF;
  SELECT * INTO r FROM public.users WHERE id = '5e700000-0000-4000-8000-0000000000b3';
  IF r.avatar_url IS DISTINCT FROM 'https://x.test/new.png' OR r.display_name IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [sign-in-4]: a provider linked later gives its photo, and never the name';
  END IF;
END $$;
ROLLBACK;
