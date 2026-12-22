# AGENTS.md

> Briefing for AI coding agents (Claude Code, Copilot, Cursor, Codex, …)
> working in this repo. Read this before making changes.
>
> **Last full doc sync:** 2026-05-01 (v1.0.1 — 42 PRs: field bug fixes,
> admin console buildout, E2E tests, observability, docs).

---

## What this is

**Rastrum** is an open-source biodiversity observation PWA targeting Latin
America. Astro + Tailwind frontend, Supabase backend (Postgres + PostGIS +
RLS), Cloudflare R2 for media, Edge Functions (Deno) for AI identification.
Bilingual EN/ES from day one.

- **Public site:** https://rastrum.org
- **Repo:** https://github.com/ArtemioPadilla/rastrum
- **License:** MIT (code), AGPL-3.0 (server per README), per-observation CC
  (BY / BY-NC / CC0)

---

## Project orientation (in priority order)

| Read first | Why |
|---|---|
| [`docs/progress.json`](docs/progress.json)              | Source of truth for the roadmap. Bilingual labels (`_es` suffix). |
| [`docs/tasks.json`](docs/tasks.json) + [`docs/tasks.md`](docs/tasks.md) | Per-roadmap-item subtask breakdown. Check current status before starting work. |
| [`docs/specs/modules/00-index.md`](docs/specs/modules/00-index.md) | Catalog of 20 module specs (numbers `01`–`19`, with two `15-` files). Each module has its own design doc. |
| [`docs/architecture.md`](docs/architecture.md)            | High-level architecture diagram + critical-path flows. |
| [`docs/specs/infra/supabase-schema.sql`](docs/specs/infra/supabase-schema.sql) | Idempotent SQL — apply with `make db-apply`. |
| `Makefile`                                                | Run `make help` to see every dev workflow. |

---

## Quick commands

```bash
make help                     # list every target with descriptions
make install                  # npm ci
make dev                      # astro dev — http://localhost:4321
make build                    # static build into dist/
make test                     # vitest run (734 tests today)
make typecheck                # tsc --noEmit
make db-apply                 # apply supabase-schema.sql (idempotent)
make db-verify                # show tables, RLS, triggers, extensions
make db-seed-badges           # seed 39-badge catalogue
make db-cron-schedule         # apply pg_cron schedules
make db-cron-test             # fire both cron jobs once + show responses
make db-psql                  # interactive psql shell
```

Edge Function deploys go through CI because the local `supabase` CLI
(2.90.0) is broken on this project's config:

```bash
gh workflow run deploy-functions.yml --ref main \
  -f function=identify   # or all / get-upload-url / etc.
gh run watch <run-id>
```

---

## Architecture cheatsheet

```
src/
├── components/             Astro components — both pages + shared widgets
│   ├── *View.astro         Shared per-feature views (RoadmapView, TasksView,
│   │                       ProfileView, ExploreMap, ExportView, …)
│   ├── *Form.astro         Forms (ObservationForm, ProfileEditForm, SignInForm)
│   ├── Header.astro        Verb-first chrome (Observe/Explore ▾/Chat | About/Docs ▾)
│   ├── MegaMenu.astro      3-col dropdown shell, used by Docs ▾
│   ├── MobileBottomBar.astro 5-slot bottom bar with center camera FAB (signed-in)
│   ├── MobileDrawer.astro  Right-side hamburger overlay (mobile only)
│   ├── console/            Admin console components
│   │   ├── ExpertApplicationsBrowser.astro
│   │   ├── FlagsBrowser → ConsoleFlagsView.astro
│   │   ├── RateLimitPanel.astro
│   │   ├── PlantNetQuotaPanel.astro
│   │   └── ConsoleOnboarding.astro  First-time admin walkthrough
├── i18n/{en,es}.json       Translations. ANY new UI string lives here.
├── i18n/utils.ts           t(lang) helper, routes + routeTree, docPages list.
├── layouts/                BaseLayout (PWA, theme, SW reg) + DocLayout (sidebar)
├── lib/
│   ├── chrome-mode.ts      resolveChromeMode(path) → 'app' | 'read'
│   ├── chrome-helpers.ts   getFabTarget, isActiveSection
│   ├── supabase.ts         Singleton supabase-js client
│   ├── auth.ts             Magic link, OAuth, OTP, passkey, signOut
│   ├── byo-keys.ts         Per-plugin user-supplied API keys (localStorage)
│   ├── db.ts               Dexie IndexedDB outbox (RastrumDB)
│   ├── sync.ts             Outbox → R2 → Supabase + cascade engine
│   ├── upload.ts           R2 (preferred) / Supabase Storage upload helper
│   ├── local-ai.ts         WebLLM (Phi-3.5-vision, Llama-3.2-1B)
│   ├── darwin-core.ts      DwC mapping (CSV + SNIB + CONANP presets)
│   ├── identifiers/        Plugin platform — see `13-identifier-registry.md`
│   │   ├── types.ts        Identifier interface + KeySpec + IdentifyInput
│   │   ├── registry.ts     Singleton registry (collision-detected)
│   │   ├── cascade.ts      runCascade() — parallel race, first-past-threshold
│   │   ├── index.ts        bootstrapIdentifiers() registers built-ins
│   │   └── *.ts            One file per plugin
│   ├── taxonomy-synonyms.ts  Lightweight synonym map (Aratinga → Psittacara)
│   ├── console-tabs.ts    Console tab definitions (admin/mod/expert)
│   ├── console-keybindings.ts  g-prefix keyboard shortcuts for console
│   ├── console-alerts.ts  Operational anomaly checks (stuck webhooks, cron silence)
│   ├── console-bulk.ts    Shared bulk-selection helpers for entity browsers
│   └── types.ts            ObserverRef, Observation, MediaFile, …
├── pages/{en,es}/          Locale-paired routes. /en/observe ↔ /es/observar;
│                           explore subroutes: /explore/{recent,watchlist,species}
├── pages/auth/callback.astro  Language-neutral OAuth/PKCE landing page
├── pages/share/obs/        Observation page: index (Spanish + neutral address) and en
└── env.d.ts                Typed import.meta.env

supabase/
├── functions/<name>/index.ts    Deno Edge Functions (deploy via CI)
│   ├── identify              Photo cascade entry point
│   ├── enrich-environment    Lunar phase + OpenMeteo backfill
│   ├── recompute-streaks     Nightly cron
│   ├── award-badges          Nightly cron
│   ├── share-card            Public OG card renderer
│   ├── get-upload-url        R2 presigned upload URLs
│   ├── export-dwca           Darwin Core Archive ZIP
│   ├── gc-orphan-media       R2 GC: soft-deleted + orphan blobs (nightly cron)
│   ├── plantnet-monitor      PlantNet quota probe + webhook alert (nightly cron)
│   ├── api                   REST API (rst_* token auth)
│   └── mcp                   MCP server for AI agents (rst_* token auth, JSON-RPC over HTTP)
└── config.toml             Local CLI config (deploy via CI, not local)

docs/
├── progress.json           Roadmap (60+ items, bilingual labels)
├── tasks.json              Per-item subtask breakdown (rendered at /docs/tasks/)
├── tasks.md                Phase summary (regenerated from tasks.json)
├── architecture.md         High-level architecture + critical-path flows
├── gbif-ipt.md             Operator notes for GBIF IPT publishing
├── runbooks/
│   ├── taxonomy-references.md   Official taxonomy authorities per taxon group
│   └── deprecate-profile-public.md  3-phase migration plan for profile_privacy
└── specs/
    ├── infra/              SQL schema, cron, testing, future migrations, CI yml
    └── modules/            20 module specs + 00-index.md (see numbering note)
```

---

## Conventions

### Code style
- **TypeScript strict mode.** `any` is a smell; prefer `unknown` + narrowing.
- **Default to no comments.** Only add a comment when *why* is non-obvious.
  Never explain what the code does — well-named identifiers do that.
- **No emoji in code or commits unless asked.** UI emoji are fine when
  intentional (icons, brand marks).
- **No `console.log` in shipped code.** `console.warn` for genuinely
  exceptional ignored errors only.
- **Below-fold images use `loading="lazy"`.** The hero / first-paint image stays default-loaded for LCP; everything below the fold (doc screenshots, observation thumbnails, profile avatars in lists) gets `loading="lazy"`.

### Astro JSX gotcha — `Record<…>` is parsed as a tag
Inline TypeScript casts like `(foo as Record<string, unknown>).bar` inside
JSX expressions get parsed as opening tags by Astro's esbuild integration.
**Always extract these casts to typed local variables in the frontmatter:**

```astro
---
// ✓ Good — cast in frontmatter
const map = data as unknown as Record<string, MyShape>;
const item = map[key];
---
<div>{item.label}</div>
```

```astro
<!-- ✗ Bad — build error -->
<div>{(data as Record<string, MyShape>)[key].label}</div>
```

### EN/ES parity is a hard rule
- Every public-facing string lives in `src/i18n/en.json` AND `src/i18n/es.json`.
- Doc pages (`/{en,es}/docs/*`) must be **structurally identical** —
  enforce by extracting the body into a shared `*View.astro` component.
- The `_es` suffix pattern in `progress.json` and `tasks.json` provides
  per-record translation; the `loc()` helper in views picks the right one.
- New routes get a slug pair: `routes.signIn = { en: '/sign-in', es: '/ingresar' }`.

### Idempotent everything
- SQL: `CREATE TABLE IF NOT EXISTS`, `DROP POLICY IF EXISTS … ; CREATE POLICY …`,
  `ALTER TABLE … ADD COLUMN IF NOT EXISTS`.
- Seed data: `INSERT … ON CONFLICT (key) DO UPDATE SET …`.
- Cron schedules: `cron.unschedule()` then `cron.schedule()` by name.
- Migrations: replay-safe so `make db-apply` is callable any time.

### RLS and privacy invariants
- **Every public table has RLS enabled.** No exceptions.
- **`obs_public_read`** depends on the denormalised `obscure_level` +
  `location_obscured` columns on `observations` — kept in sync by the
  `sync_primary_id_trigger` whenever the primary identification changes.
- **BYO API keys** (`localStorage[rastrum.byoKeys]`) are forwarded
  per-call to the Edge Function as `client_keys.<provider>`. Never
  persisted server-side, never logged.
- **Sensitive species** (NOM-059 / CITES) use the `obscure_level` enum
  to coarsen public coordinates; precise coords only readable by the
  observer or a credentialed researcher.

### Module spec convention
- Implementation specs live at `docs/specs/modules/NN-*.md`, numbered
  sequentially. **The module spec wins** when it disagrees with
  `rastrum-v1.md` (the older monolithic spec, now vision-only).
- New modules: claim the next `NN-*.md`, register in
  `modules/00-index.md`, link from any consuming module.

### Identifier plugin contract
Adding a new model/service for species ID is a 3-step recipe:
1. Write `src/lib/identifiers/<plugin>.ts` exporting an `Identifier`.
2. `import` + `register()` in `src/lib/identifiers/index.ts`.
3. (Server-side only) extend the Edge Function's `force_provider` switch.
The registry has runtime collision detection on `id`. See
`docs/specs/modules/13-identifier-registry.md` for the full contract.

### Chrome / IA conventions

The app chrome is verb-first. Three action items on the left of the header
— **Observe**, **Explore ▾** (dropdown), **Chat** — and a reference cluster
on the right — **About**, **Docs ▾**. Identify is hub-spoke off the home
hero and is intentionally absent from persistent nav.

Mobile uses a bottom bar (`MobileBottomBar.astro`) with a center camera FAB;
when the user is on `/observe`, the FAB shifts to `/identify` with a
"⚡ Quick ID" badge. A right-side drawer (`MobileDrawer.astro`) handles
reference links, account, and preferences.

Per-section accent rail: Observe = emerald (brand), Explore = teal, Chat =
sky, About/Docs = stone. The dynamic `railClass()` helper in `Header.astro`
builds these class names at runtime, so they must be **SAFELISTED** in
`tailwind.config.mjs`. Adding a new top-level section with its own accent
colour requires extending that safelist or the classes will be purged in
production builds.

Full design rationale: `docs/superpowers/specs/2026-04-26-ux-revamp-design.md`.

---

## Known pitfalls (things that bit me)

| Symptom | Cause | Fix |
|---|---|---|
| `supabase functions deploy` → "Missing required field: db.port" | CLI 2.90.0 has a regression on this project's config | Deploy via `gh workflow run deploy-functions.yml`. Never local. |
| Astro build: `Expected ")" but found <string,…>` | Inline `Record<…>` cast in JSX | Pull the cast into the frontmatter as a typed const |
| Astro page renders `[object Object]` for translation keys | `t(lang)` returns a translation **tree**, not a getter — the tokens.astro pages tripped on this | Drill into the tree directly: `const tr = t(lang); tr.profile.tokens.heading`. Don't call it like a function on a key path. |
| Vitest: `localStorage.clear is not a function` | Node 22's experimental localStorage shadows happy-dom's | Map-backed shim at top of test file (see `byo-keys.test.ts`) |
| Magic link redirects to `localhost:3000` | Supabase Site URL still default | Dashboard → Authentication → URL Configuration → set Site URL + allow-list `/auth/callback/` |
| Email auth "rate limit exceeded" after 3 sends | Supabase free tier built-in SMTP cap | Custom SMTP (Gmail App Password or Resend) — see module 04 |
| 403 from `/rest/v1/users` even with valid JWT | "Auto-expose new tables" was disabled at project creation | Schema includes explicit `GRANT SELECT/INSERT/UPDATE/DELETE` to anon + authenticated; replay `make db-apply` |
| OAuth provider returns no email | GitHub user has private email | `signInWithGitHub('read:user user:email')` scope requested in `auth.ts` |
| Edge Function 401 from cron | publishable `sb_publishable_…` key not accepted as Bearer by Edge Functions | Cron-only functions are deployed `--no-verify-jwt` |
| Custom OAuth domain (`auth.rastrum.org`) fails | Requires Supabase Pro plan ($25/mo) | **Resolved by deferring** (2026-04-26): default Supabase callback host is fine for v1.0; revisit if billing changes. Out of scope for the zero-cost target. |
| 404 on `media.rastrum.app/...` after domain migration | Old hostname `media.rastrum.app` retired | **Resolved 2026-04-26:** use `https://media.rastrum.org/...`. Service worker pass-through list and env vars updated. |
| Test file imports `phi-vision.ts` directly and panics in Node | WebLLM bundle pulls WebGPU APIs at import time | Mock at the module boundary in your test, not at the WebLLM SDK level (see `local-ai.test.ts`). |
| `gh` CLI deploys still hit `rastrum.artemiop.com` in docs | Old canonical domain | **Resolved 2026-04-26:** all docs migrated to `rastrum.org`; the old domain redirects but new content goes to `rastrum.org`. |

### Pitfalls discovered 2026-05-01

| Symptom | Cause | Fix |
|---|---|---|
| Magic link loops on "Verificando tu enlace" in PWA | Race between `detectSessionInUrl` and manual token parsing in callback.astro | Strip hash/query BEFORE calling `getSupabase()` + `hasRun` guard + 8s timeout. Fixed in PR #350. |
| Sync loses AI identification | `syncOne` step 4.5 only persisted IDs with `status === 'accepted'` | Broadened to also accept `needs_review` + confidence > 0. Fixed in PR #353. |
| Audio media_files classified as photo | MIME type empty on iOS Safari MediaRecorder | Fallback chain: MIME → file extension → `evidenceType`. Fixed in PR #357. |
| Phi Vision crashes mobile browser | No device memory check before loading 4 GB model | `localAISupported()` now rejects `navigator.deviceMemory ≤ 4`. Fixed in PR #354. |
| E2E test fails after adding doc page to MegaMenu | New link duplicates text in mobile drawer, Playwright strict mode violation | Use `locator('p').filter()` instead of `getByText()` for group headings. |
| `flowType: 'pkce'` not set | Supabase defaulted to implicit flow with hash fragments | Set `flowType: 'pkce'` in `supabase.ts` — PKCE uses `?code=` (single-use, server-exchanged). |

---

## Things you should NOT do without asking

- **Don't run destructive git** (`git reset --hard`, `git push --force`,
  `git checkout --` against unstaged changes, `branch -D`) without explicit
  user permission. This repo is solo-developed but the user occasionally
  pushes from another machine.
- **Don't skip hooks** (`--no-verify`). Investigate the failure instead.
- **Don't commit `.env.local`, `supabase/config.toml.bak`, or anything in
  `.claude/`**. These are gitignored for a reason.
- **Don't enable a Supabase RLS policy without testing it.** A broken
  policy is a silent data leak. Use `make db-policies` to inspect.
- **Don't add new dependencies** without justifying. The bundle is
  performance-sensitive; every package adds to the PWA install size.
- **Don't auto-deploy Edge Functions on every push.** They use shared
  secrets; intentional `workflow_dispatch` keeps deploys deliberate.

---

## How to add new work

### A new doc page
1. Create EN page at `src/pages/en/docs/<name>.astro`.
2. Mirror at `src/pages/es/docs/<name>.astro` — same component, only the
   `lang` prop differs. Body lives in a shared `<NameView lang />`.
3. Add the slug to `docPages` in `src/i18n/utils.ts`.
4. Add `sections.<name>` and `descriptions.<name>` to both i18n files.
5. Run `make build` and confirm both pages render identically.

### A new identifier plugin
See "Identifier plugin contract" above. Use the existing plugins
(`plantnet.ts`, `claude.ts`, `phi-vision.ts`) as templates.

### A new module spec
1. Find the next free number in `modules/00-index.md` (currently `20-`).
2. Create `docs/specs/modules/NN-<slug>.md`. Use the structure of an
   existing spec (`07-licensing.md` is a good template).
3. Add the row to `00-index.md` under the right phase section.
4. Cross-link from any consuming module.

### A new schema change
1. Edit `docs/specs/infra/supabase-schema.sql` directly. Make every
   statement idempotent.
2. Apply via `make db-apply`. Verify with `make db-verify` and
   `make db-policies`.
3. If the change affects `progress.json` items, update the relevant
   item's subtasks in `docs/tasks.json` too.

### A new roadmap item
1. Add to `docs/progress.json` (the right phase, with `_es` translation).
2. Add a corresponding entry to `docs/tasks.json` with subtasks.
3. Optionally add to `docs/tasks.md` for the prose narrative.
4. The `/docs/roadmap/` and `/docs/tasks/` pages re-render automatically.

### Fixing a GitHub issue
1. Read the issue on GitHub: `gh issue view NNN`.
2. Check `docs/tasks.json` for related subtasks.
3. Create a worktree: `git worktree add .worktrees/fix-NNN -b fix/NNN main`.
4. Read the relevant code before changing it.
5. Make the fix. Run `npx tsc --noEmit` + `npm run test`.
6. Commit, push, create PR: `gh pr create --base main --head fix/NNN`.
7. Clean up: `git worktree remove .worktrees/fix-NNN`.

---

## Batch PR workflow (worktrees + subagents)

When fixing multiple issues in parallel, use this pattern:

```bash
# 1. Pull latest main
git checkout main && git pull --ff-only

# 2. Create worktrees (one per issue)
git worktree add .worktrees/fix-NNN -b fix/NNN main

# 3. Work in each worktree independently
cd .worktrees/fix-NNN
# ... make changes ...
npx tsc --noEmit && npm run test
git add -A && git commit -m "fix(area): description (#NNN)"
git push -u origin fix/NNN
gh pr create --base main --head fix/NNN --title "..." --body "Closes #NNN"

# 4. Clean up
git worktree remove .worktrees/fix-NNN
```

Worktrees live in `.worktrees/` (gitignored). Each has its own working
tree but shares the same `.git` — branches don't interfere with each other.

---

## Pre-PR checklist

```bash
npm run typecheck   # tsc --noEmit, zero errors
npm run test        # vitest run — 734 tests today, all green
npm run build       # zero errors, 209 pages today, EN/ES paired
git status -s       # nothing untracked except .claude/ or .env.local
```

Optional but encouraged when touching the UI shell, identifier UX, or
service worker:

```bash
npm run test:e2e        # Playwright on chromium + mobile-chrome
npm run test:lhci       # Lighthouse CI against ./dist
npm run test:audit      # build + e2e + lhci end-to-end
```

If touching SQL: `make db-apply` then `make db-verify`. If touching Edge
Functions: deploy via `gh workflow run deploy-functions.yml -f function=<name>`.

---

## When to ask vs when to just do

- **Just do**: refactors, bug fixes, doc updates, parity work, test
  additions, new components that don't change UX, performance fixes.
- **Ask first**: new external dependencies, schema changes that aren't
  additive, deleting code, anything that touches RLS, anything that
  changes the BYO-key privacy model, anything that bills the operator.

---

## Useful URLs while working

| What | URL |
|---|---|
| Production | https://rastrum.org |
| Supabase project | https://supabase.com/dashboard/project/reppvlqejgoqvitturxp |
| GitHub Actions | https://github.com/ArtemioPadilla/rastrum/actions |
| R2 bucket settings | https://dash.cloudflare.com/?to=/:account/r2/default/buckets/rastrum-media |
| Roadmap | https://rastrum.org/en/docs/roadmap/ |
| Tasks | https://rastrum.org/en/docs/tasks/ |
| MCP server | https://reppvlqejgoqvitturxp.supabase.co/functions/v1/mcp |
| API tokens | https://rastrum.org/en/profile/tokens |

---

## Audit / E2E

End-to-end browser tests run via Playwright; performance and a11y budgets
via Lighthouse CI. Both are wired into GitHub Actions
(`.github/workflows/e2e.yml`, `.github/workflows/lhci.yml`).

```bash
npm run test:e2e            # Playwright on chromium + mobile-chrome
npm run test:e2e:ui         # Playwright UI mode (debug locally)
npm run test:e2e:mobile     # mobile-chrome project only
npm run test:lhci           # Lighthouse CI against ./dist
npm run test:audit          # build + e2e + lhci end-to-end
```

Reports land in:
- `playwright-report/` — HTML report, opened with `npx playwright show-report`
- `test-results/` — failure traces, screenshots, videos
- `.lighthouseci/` — JSON + HTML for each URL audited

The suite is **intentionally minimal** — smoke + nav + docs + observe form +
PWA + a11y + mobile + offline. Total runtime under a minute locally on
chromium. Add tests sparingly; if you need a complex flow, ask whether
mocking is cheaper than a real test, and skip it if it depends on a real
Supabase session. See the per-spec comments for what's deliberately out of
scope (auth flows, identifier cascade, real SW caching).

The Playwright preview server uses port `4329` to avoid colliding with a
stray `astro dev` on `4321`. Override with `E2E_PORT=…` if needed.
