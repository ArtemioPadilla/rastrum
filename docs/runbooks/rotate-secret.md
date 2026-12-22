# Runbook — Rotating a leaked secret

> Use this whenever a secret is exposed: pasted in chat, committed to
> git, captured in a screenshot, dumped to logs, screen-shared, or
> otherwise out of your control. Treat the worst case (it's been
> indexed by a search engine) until proven otherwise.

The order is fixed: **rotate first, audit second, communicate third.**
A leaked key is "live" the second it leaves your machine — every minute
between exposure and rotation is exploitable. Don't audit, don't
brainstorm causes, don't drop a ticket. Rotate.

---

## 1. Rotate first

Pick the section that matches what leaked. Each rotation is idempotent;
running it twice is fine. Each ends with the new secret deployed
through CI so a stale workflow can't reuse the old one.

### PlantNet API key (`PLANTNET_API_KEY`)

Server-side only: the `identify` Edge Function reads it from its
environment, and no browser bundle carries it. PlantNet quotas are
per key, so rotate it whenever it leaks.

```bash
# 1. On PlantNet (my.plantnet.org → account → API keys): create a new key,
#    then revoke the leaked one.

# 2. Store it as the GitHub Actions secret the deploy workflow syncs:
gh secret set PLANTNET_API_KEY

# 3. Push it into the Edge Functions' environment. The secret sync runs
#    on every function deploy from main and on manual dispatch:
gh workflow run deploy-functions.yml --ref main -f function=identify -f sync_secrets=true
gh run watch
```

The weekly PlantNet benchmark (`.github/workflows/plantnet-benchmark.yml`)
reads the same GitHub secret directly, so step 2 is all it needs: until this
secret is set in GitHub, the benchmark only skips (reason `no_key`). After
rotating, start one run (`gh workflow run plantnet-benchmark.yml --ref
main`): a revoked or wrong key fails it with `plantnet_key_rejected`.

An empty `PLANTNET_API_KEY` in GitHub leaves the stored Supabase secret
as it is ("skipping PLANTNET_API_KEY" in the log): it never blanks it.
Check the result with an identify call that forces PlantNet, or the
ops heartbeat's PlantNet probe.

### Anthropic API key (`ANTHROPIC_API_KEY` / `PUBLIC_ANTHROPIC_KEY`)

Three flavours:

- **Operator key** (`ANTHROPIC_API_KEY`, set as a Supabase secret on
  the `identify` Edge Function — used for server-side cascade fallback
  when the user has no BYO key).
- **Project-wide client key** (`PUBLIC_ANTHROPIC_KEY`, **OPTIONAL** and
  unset by default for the zero-cost target). When set as a GitHub
  Actions secret it ships in the static bundle so first-time visitors
  on `/identify` get an instant Claude vision identification without
  setting up their own BYO key. Treat any operator who configures this
  the same as the operator key — it's a public, single-shared bucket.
  Use only with a spending cap.
- **User BYO key** (lives in the user's `localStorage[rastrum.byoKeys]`,
  forwarded per-call as `client_keys.anthropic` and never persisted
  server-side).

If you want to enable the project-wide client key for instant ID:

```bash
gh secret set PUBLIC_ANTHROPIC_KEY  # paste a key with a $10/mo spending cap
                                    # configured at console.anthropic.com
gh workflow run deploy.yml
```

To disable, just delete the secret and re-deploy — the build is a
no-op without it (clients fall through to BYO + Phi-vision).

```bash
# Operator key:
# 1. Revoke at console.anthropic.com → API Keys → Revoke.
# 2. Issue a new key.
# 3. Update Supabase secret:
gh secret set ANTHROPIC_API_KEY     # if used by Edge Functions
# Or Dashboard → Project Settings → Edge Functions → Secrets → ANTHROPIC_API_KEY.
# 4. Re-deploy the identify function:
gh workflow run deploy-functions.yml -f function=identify
```

If the leaked key was a **user BYO key** (e.g. user pasted theirs in a
public bug report):

1. Tell that user to revoke at `console.anthropic.com` → API Keys.
2. Tell them to update at `https://rastrum.org/profile/edit` (BYO Keys
   section → Anthropic → Clear → enter new).
3. No server-side action needed — Rastrum never stored it.

### Supabase service role key (`SUPABASE_SERVICE_ROLE_KEY`)

This is the highest-blast-radius secret in the system. Bypasses RLS,
talks to every table.

```bash
# 1. Roll the key:
#    Dashboard → Project Settings → API → service_role → Roll
#    (the dashboard generates a new key and immediately invalidates the old one).

# 2. Update the GitHub Actions secret:
gh secret set SUPABASE_SERVICE_ROLE_KEY

# 3. Update any operator-side env (.env.local, Make targets relying on
#    PGURL with the service-role key embedded). Verify with:
make db-verify

# 4. Re-deploy every Edge Function that uses it:
gh workflow run deploy-functions.yml -f function=all
gh run watch
```

### Cloudflare R2 access key (`R2_ACCESS_KEY_ID` + `R2_SECRET_ACCESS_KEY`)

```bash
# 1. Cloudflare → R2 → Manage R2 API Tokens → revoke the leaked token.
# 2. Create a new token scoped to the rastrum-media bucket only.
#    Permissions: Object Read + Write.
# 3. Push both halves:
gh secret set R2_ACCESS_KEY_ID
gh secret set R2_SECRET_ACCESS_KEY
# 4. Re-deploy the Edge Functions that sign uploads:
gh workflow run deploy-functions.yml -f function=get-upload-url
gh workflow run deploy-functions.yml -f function=share-card
```

Verify a fresh presigned URL works against `media.rastrum.org/...`
before closing the incident.

### User API token (`rst_*`)

The simplest case. Tokens are SHA-256 hashed at rest, scoped per-row.

1. User visits `https://rastrum.org/profile/tokens`.
2. Clicks "Revoke" on the leaked row. Done.
3. (Optional) Issue a replacement and update the consumer
   (Claude Desktop config, Copilot Coding Agent secret, MCP client, …).

No further server action is needed. Revocation is immediate (the
`api` and `mcp` Edge Functions read `user_api_tokens` per request and
will reject the next call).

### VAPID keys (`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `PUBLIC_VAPID_PUBLIC_KEY`)

Used by the `streak-push` and `kairos-fire` Edge Functions to send Web
Push notifications. The kairos prod-deploy checklist (the minimum
operator path to make M34 actually fire pushes) lives in
[`kairos-prompts.md`](kairos-prompts.md#production-deploy-checklist-operator-action-required);
the rotation flow below applies to both. Three env vars work together:

- **`VAPID_PUBLIC_KEY`** (Supabase secret) — uncompressed P-256 public key,
  base64url-encoded (65 bytes raw, starts with `0x04`).
- **`VAPID_PRIVATE_KEY`** (Supabase secret) — 32-byte EC scalar,
  base64url-encoded.
- **`PUBLIC_VAPID_PUBLIC_KEY`** (GitHub Actions secret) — the *same*
  public key as above. Mirrored into the static bundle so the PWA's
  `pushManager.subscribe()` can pin to it.
- **`VAPID_SUBJECT`** (Supabase secret) — `mailto:owner@rastrum.org` or
  `https://rastrum.org`. Used as the JWT `sub` claim per RFC 8292.

#### First-time setup

VAPID keys aren't auto-generated — the operator runs this once. Use any
ECDSA P-256 generator that emits base64url. The cleanest path is the
`web-push` npm CLI (Node-only; not added to repo deps because it's
operator-only):

```bash
# 1. Generate a fresh keypair (no extra deps in this repo).
npx web-push generate-vapid-keys --json
# → { "publicKey": "B…", "privateKey": "Y…" }

# 2. Push to Supabase Edge Functions:
gh secret set VAPID_PUBLIC_KEY      # paste the publicKey
gh secret set VAPID_PRIVATE_KEY     # paste the privateKey
gh secret set VAPID_SUBJECT         # paste mailto:owner@rastrum.org

# 3. Push the public half into the static bundle so the PWA can subscribe:
gh secret set PUBLIC_VAPID_PUBLIC_KEY  # same publicKey

# 4. Re-deploy:
gh workflow run deploy-functions.yml -f function=streak-push
gh workflow run deploy.yml --ref main
```

Verify by visiting `/profile/edit`, scrolling to "Streak reminders",
clicking the toggle, and confirming a row lands in
`public.push_subscriptions`. Trigger a fan-out manually from
`make db-cron-test` after editing a streak's `last_qualifying_day` to
yesterday.

#### Rotation

If the private key leaks:

```bash
# 1. Generate a new keypair:
npx web-push generate-vapid-keys --json

# 2. Push the new pair as above (Supabase secrets + GitHub Actions secret).

# 3. Invalidate every existing subscription — the old public key is now
#    "wrong" from each browser's perspective, so the next push attempt
#    will 410 and the EF will reap them automatically. To force-clear
#    instead, run:
make db-psql
DELETE FROM public.push_subscriptions;
```

Users will need to re-toggle "Streak reminders" on `/profile/edit` to
re-subscribe with the new key.

### Other secrets you might encounter

- **`PUBLIC_SUPABASE_URL` / `PUBLIC_SUPABASE_ANON_KEY`** — these are
  meant to be public (RLS is the protection layer). Leaking them is
  not an incident. Don't rotate.
- **GitHub Actions OIDC tokens** — short-lived (hours). Investigate
  the workflow that produced them but don't try to "rotate" the
  token; it's already expired.
- **Custom SMTP password (Resend, Gmail App Password)** — revoke at
  the provider, generate new, update Supabase Auth → SMTP.

---

## 2. Audit

Once the secret is dead, look at what happened with it before you
killed it.

- **Supabase logs.** Dashboard → Logs Explorer → filter by
  `request.headers.authorization` or by IP. For service-role abuse,
  filter by `auth_method = service_role` for the exposure window.
  Look for: bulk reads of `users`, writes to `observations` from
  unfamiliar IPs, attempts to delete RLS policies.
- **R2 bucket access.** Cloudflare → R2 → `rastrum-media` → Metrics.
  Look at object download volume by IP for the exposure window.
  Anomalies: large `LIST` operations, downloads from regions the user
  base doesn't live in.
- **PlantNet quota.** my.plantnet.org → API tokens → look at the
  per-day call count. A spike = someone else used your key.
- **Anthropic console.** Check usage by API key for the exposure
  window. Anthropic also has IP-based audit logs accessible via support
  if you need them.
- **GitHub Actions runs.** Has a workflow run that you didn't trigger
  used the secret? `gh run list --workflow deploy.yml` and look for
  unexpected `actor` fields.

Document the audit in a private note (don't open a public issue with
the leaked-key value in the title). If user data was touched, escalate
to step 3.

---

## 3. Communicate

Most rotations stop at step 2 — no user data implicated, just clean
up internal docs and move on. Communicate when:

- The leaked secret could read `users`, `observations`, or `media_files`
  rows it shouldn't (service-role, R2 keys, or a misconfigured
  function).
- A user-supplied BYO key is involved (tell that user, even if no
  data of theirs leaked from Rastrum).
- The audit shows a non-zero number of "unexpected" requests.

When you do communicate:

- **GitHub Discussions.** Post in the security category with a
  redacted timeline (when, what, what was rotated, what you found).
  Don't include the leaked value or any sample of suspicious data.
- **Email affected users** if rows in `users` were touched. Use the
  Supabase Auth admin API or pgsql to scope to the affected
  `auth.users.email`. Be specific: what data, what you've done, what
  they should do.
- **Update `AGENTS.md`** if the leak was caused by a development
  workflow gap — add a row to the "things you should NOT do without
  asking" list so the next contributor sees it.

---

## After the dust settles

- File a follow-up to harden whatever leaked the secret in the first
  place: pre-commit hook (e.g. `gitleaks`), CI scan, screenshot redact
  workflow, etc. Most leaks are repeats.
- If the rotation invalidated a long-running cron, re-run
  `make db-cron-test` to confirm the nightly jobs still authenticate.
- If the rotation was for a key that appears anywhere in the repo (docs,
  comments, examples), remove it there too, so it is not documented
  again.

```bash
# Quick sweep for accidental committed secrets:
git log --all -p -G '(rst_|sk-ant-|sb_publishable_|sb_service_|cf_)' \
  --source --remotes | head -50
```

If that returns hits, treat each as a fresh leak and re-run this
runbook from the top.
