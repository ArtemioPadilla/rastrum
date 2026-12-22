# Weekly Digest — Operator Runbook

**Issue:** #868  
**Edge Functions:** `weekly-digest`, `email-unsubscribe`  
**Trigger:** pg_cron, every hour (`0 * * * *`)

**Status: OFF until the owner turns it on.** Every run answers 200 with
`sent: 0` and sends nothing unless both are true:

1. the feature flag `weeklyDigest` is on (Console → Feature flags; seeded
   off, never overwritten by a schema apply), and
2. `UNSUBSCRIBE_SECRET` is set (see below).

## Turning it on

1. Set `UNSUBSCRIBE_SECRET` (GitHub Actions secret, synced on the next
   function deploy) and confirm `RESEND_API_KEY` is set.
2. Console → Feature flags → **Weekly email digest** (`weeklyDigest`) → on.
   The toggle is audited (`feature_flag_toggle`).
3. The next Monday at 14:00 in each recipient's time zone (UTC when unknown),
   the hourly run sends their digest.

Turning the flag off stops all sends at the next hourly run.

**Who receives it:** users with `email_notifications_enabled`, the "Weekly
digest" email toggle in notification settings on (on unless they turned it
off), at least one observation and none in the last 7 days
(`digest_recipients()`). Once a week, Monday 14:00 local, never twice within
six days (`supabase/functions/weekly-digest/schedule.ts`). Resend's free tier
allows 100 emails a day; the run warns before a batch would exceed it.

---

## Required Environment Variables (Supabase Vault Secrets)

| Secret | Description |
|---|---|
| `RESEND_API_KEY` | Resend API key for outbound email — already in use |
| `CRON_SECRET` | Shared secret; sent in the `X-Cron-Secret` header by pg_cron (from the Vault) |
| `UNSUBSCRIBE_SECRET` | Random secret used to sign HMAC-SHA256 unsubscribe tokens |
| `SUPABASE_URL` | Injected automatically by Supabase EF runtime |
| `SUPABASE_SERVICE_ROLE_KEY` | Injected automatically by Supabase EF runtime |

### Generate `UNSUBSCRIBE_SECRET`

```bash
openssl rand -hex 32
```

Store it as the GitHub Actions secret `UNSUBSCRIBE_SECRET`; the deploy
workflow syncs it to the Edge Functions (an empty value leaves the stored
one alone). Or set it directly in Supabase Dashboard → **Project Settings →
Edge Functions → Secrets**.

Without it (or without `RESEND_API_KEY`), `weekly-digest` with the flag on
sends nothing and answers 503
`{ "sent": 0, "error": "not_configured", "missing": ["UNSUBSCRIBE_SECRET"] }`,
which the ops heartbeat reports; with the flag off it answers 200
`{ "sent": 0, "disabled": "flag_off" }` whatever is configured, so the
hourly cron raises no alert while the digest is off on purpose.
`email-unsubscribe` answers 503 without the secret.

---

## Deploy Edge Functions

Deployed by `.github/workflows/deploy-functions.yml` on merge to main (or
`gh workflow run deploy-functions.yml -f function=weekly-digest`). Both run
without gateway JWT checks: `weekly-digest` is cron-only (X-Cron-Secret),
and `email-unsubscribe` is opened by readers who are not signed in (the
HMAC token is the authorization).

---

## Apply Schema Migration

```bash
# From repo root — append the #868 block to your migration:
psql "$DATABASE_URL" -c "
  ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS email_notifications_enabled boolean NOT NULL DEFAULT true;
  ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS last_digest_sent_at timestamptz;
"
```

Then register the cron job (once per project):

```sql
SELECT cron.schedule(
  'weekly-digest',
  '0 * * * *',
  $$SELECT net.http_post(
    url     := current_setting('app.supabase_url') || '/functions/v1/weekly-digest',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || current_setting('app.cron_secret')
    ),
    body    := '{}'::jsonb
  )$$
);
```

---

## Manual Fire (Testing)

```bash
curl -X POST \
  "https://<project>.supabase.co/functions/v1/weekly-digest" \
  -H "X-Cron-Secret: $CRON_SECRET" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Expected response (outside a recipient's Monday 14:00 nobody is due):

```json
{ "total_eligible": 12, "sent": 12, "failed": 0 }
```

While off: `{ "sent": 0, "disabled": "flag_off" }` (200). On but missing a
secret: 503 `{ "sent": 0, "error": "not_configured", "missing": [...] }`.

---

## Unsubscribe Flow

1. Each digest email contains a footer link to the unsubscribe page:  
   `https://rastrum.org/en/unsubscribe/?uid={user_id}&token={hmac}` or
   `https://rastrum.org/es/cancelar-suscripcion/?uid={user_id}&token={hmac}`
2. The HMAC is `HMAC-SHA256(uid + "weekly-digest", UNSUBSCRIBE_SECRET)`, hex-encoded
   (`supabase/functions/_shared/unsubscribe-token.ts`).
3. The page asks the reader to confirm (mail scanners open links, so opening
   it changes nothing), then POSTs `{ uid, token }` to `email-unsubscribe`.
4. `email-unsubscribe` verifies the HMAC and turns off the "Weekly digest"
   email toggle (`notification_prefs.email.weekly_digest = false`), the same
   switch Profile → Notifications shows, so the user can turn it back on
   there. The page shows the result; a GET to the function only redirects to
   the page. `email_notifications_enabled` stays a master switch for all
   email (only operators change it).

---

## Rotate `CRON_SECRET`

See [`docs/runbooks/cron-secret-rotation.md`](./cron-secret-rotation.md) for the full procedure.

---

## Rotate `UNSUBSCRIBE_SECRET`

> ⚠️ Rotating invalidates all existing unsubscribe links in sent emails. Only rotate if the secret is compromised.

1. Generate a new secret: `openssl rand -hex 32`
2. Update the Supabase Vault secret `UNSUBSCRIBE_SECRET`.
3. Sync it to the Edge Functions: update the GitHub secret, then
   `gh workflow run deploy-functions.yml -f function=all -f sync_secrets=true`.

---

## Disable Digest for All Users (Emergency)

Turn the `weeklyDigest` flag off in the Console (takes effect at the next
hourly run). Harder stops:

```sql
-- Disable the cron schedule
SELECT cron.unschedule('weekly-digest');

-- Or unsubscribe everyone
UPDATE public.users SET email_notifications_enabled = false;
```

---

## Monitoring

- Check **Supabase Dashboard → Edge Function Logs** for `weekly-digest` errors.
- The function logs `[weekly-digest] error for user <uid>` per user failure.
- Response body includes `errors[]` array on partial failure.
- `last_digest_sent_at` on the `users` table tracks send history.
