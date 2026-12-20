# rastrum-og-card Worker

One Cloudflare Worker with two jobs (audit 2026-12-19, items R1 and W1).
It is its own package: nothing here is imported by the PWA.

## 1. Share cards (R1)

| Route | Who | Response |
|---|---|---|
| `GET /o/<observation-uuid>` | link-preview crawlers (WhatsApp, Facebook, X, Telegram, Slack, Discord, LinkedIn, …) | `text/html; charset=utf-8` with OG + Twitter meta |
| `GET /o/<observation-uuid>` | everyone else | `302` to `https://rastrum.org/share/obs/?id=<id>` |
| `GET /o/<observation-uuid>.png` | anyone | 1200×630 PNG card, edge-cached 1 h |

`?lang=en|es` picks the copy (default Spanish; `Accept-Language: en…`
switches to English).

Privacy: the Worker reads one row through PostgREST with the **publishable
key only**, so RLS (`obs_public_read`) decides visibility exactly as for an
anonymous visitor. The select list has no coordinate column at all; the
card shows the state/province at most, flags sensitive species, and treats
`obscure_level = 'full'` and RLS-hidden rows as not found (generic card).
Private profiles appear as "a Rastrum naturalist".

PNG without WASM: `scripts/build-font-atlas.py` pre-rasterises the glyphs
(Inter, Liberation Serif; see `FONTS.md`) into `src/font-atlas.ts`, and
`src/png.ts` draws them into an 8-bit palette image and deflates it with
the runtime's `CompressionStream`. No runtime dependency; ~78 KiB gzipped
bundle. A render costs ~5–8 ms in Node on a warm isolate (deflate is most
of it), and the result is cached in the edge cache for an hour, so most
scrapes cost no render at all.

## 2. External clock (W1)

The `*/15` cron trigger runs `scheduled()`, which dispatches a fixed
allowlist (`CLOCK_JOBS` in `src/clock.ts`) on `main`:

| Workflow | Cadence |
|---|---|
| `ops-heartbeat.yml` | every 6 h |
| `ops-alert.yml` (dispatch runs its `reconcile` job) | every 6 h |
| `keepalive.yml` | weekly |

- No HTTP route can dispatch; the tests drive every method on every path
  and assert GitHub is never called.
- Without the `GITHUB_DISPATCH_TOKEN` secret it logs a warning and does
  nothing. After a failed dispatch it waits an hour before retrying that
  workflow. It never logs the token or a response body.
- State lives in the `CLOCK` KV namespace: one JSON record per workflow,
  written only after a dispatch attempt (a handful of writes a day). KV
  because wrangler (>= 4.45) provisions the namespace on the first deploy
  without an id in `wrangler.toml`, it needs no migration, and its eventual
  consistency is irrelevant at a 15-minute tick.

`GET /health` returns JSON with `build_sha` and, per workflow, the last
success, last attempt and last HTTP status. It answers `503` when the clock
is unconfigured or a workflow has missed two cadences, so a monitor can
check the status code alone.

## Deploy

`.github/workflows/og-card-worker.yml` tests every PR that touches this
folder and deploys on push to `main` (or manual dispatch). Without the
`CLOUDFLARE_API_TOKEN` secret the deploy job ends green with a notice.
After deploying it checks that `/health` reports the new commit and that
the share route serves `text/html`.

To turn it on, the owner creates:

1. Repository secrets `CLOUDFLARE_API_TOKEN` (Account → Workers Scripts:
   Edit, Workers KV Storage: Edit; Account Settings: Read) and
   `CLOUDFLARE_ACCOUNT_ID`.
2. Worker secret `GITHUB_DISPATCH_TOKEN`: a fine-grained PAT for
   `ArtemioPadilla/rastrum` only, permission Actions: Read and write.
   `npx wrangler secret put GITHUB_DISPATCH_TOKEN` (or the dashboard).
3. Custom domain `og.rastrum.org` on the Worker (dashboard → Domains &
   Routes), and optionally the repository variable `OG_WORKER_URL` =
   `https://og.rastrum.org` so the deploy check uses it.

## Local

```bash
cd cloudflare-workers/og-card
npm ci
npm run typecheck && npm test
npm run dry-run            # wrangler bundle, no credentials
npm run build:atlas        # only after changing fonts, sizes or charset
```
