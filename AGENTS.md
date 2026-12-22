# AGENTS.md

> Briefing for AI coding agents (Claude Code, Copilot, Cursor, Codex, …)
> working in this repo. Read this before making changes.
>
> This file is the only copy: `CLAUDE.md` imports it, so edit it here.
> `tests/unit/agent-guide.test.ts` checks that every path it names exists.
> Don't write counts that change (tests, pages, tabs): they go stale.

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
| [`docs/specs/modules/00-index.md`](docs/specs/modules/00-index.md) | Catalog of module specs. Each module has its own design doc. |
| [`docs/runbooks/00-index.md`](docs/runbooks/00-index.md) | Operator runbook index (admin console, research workflow, ops hygiene). |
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
make test                     # vitest run
make typecheck                # tsc --noEmit
make db-apply                 # apply supabase-schema.sql (idempotent)
make db-verify                # show tables, RLS, triggers, extensions
make db-seed-badges           # seed the badge catalogue
make db-cron-schedule         # apply pg_cron schedules
make db-cron-test             # fire both cron jobs once + show responses
make db-psql                  # interactive psql shell
```

Edge Function deploys go through CI (the local `supabase` CLI 2.90.0
is broken on this project's config). **As of PR #62 this is automatic**
on push to `main` when any file under `supabase/functions/**` changes —
the workflow detects the changed function set via `git diff` against the
last complete deploy that succeeded (`scripts/deploy-base.sh`, not the
push's `before`, so a failed deploy is shipped by the next push) and only
redeploys those (`db-apply.yml` does the same for the SQL files). The workflow's
"all functions" list is derived from `ls supabase/functions/` at
runtime so it can't drift from disk.

Manual dispatch is still available for surgical rollback / redeploy /
secrets resync:

```bash
gh workflow run deploy-functions.yml --ref main \
  -f function=identify       # or all / follow / react / report / etc.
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
│   └── console/            Admin console panels and browsers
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
│   ├── taxonomy-synonyms.ts  Lightweight synonym map (Aratinga → Psittacara)
│   ├── console-tabs.ts     Console tab definitions (admin/mod/expert)
│   ├── console-keybindings.ts  g-prefix keyboard shortcuts for the console
│   ├── console-alerts.ts   Operational anomaly checks (stuck webhooks, cron silence)
│   ├── console-bulk.ts     Bulk selection shared by the entity browsers
│   ├── identifiers/        Plugin platform — see `13-identifier-registry.md`
│   │   ├── types.ts        Identifier interface + KeySpec + IdentifyInput
│   │   ├── registry.ts     Singleton registry (collision-detected)
│   │   ├── cascade.ts      runCascade() — license-cost-sorted waterfall
│   │   ├── index.ts        bootstrapIdentifiers() registers built-ins
│   │   └── *.ts            One file per plugin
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

cli/                            M30 — batch import CLI for camera-trap memory cards
├── bin/rastrum-import.js   Node entry point (loads compiled dist/cli.js)
├── src/cli.ts              Orchestrator + parseArgs (pure helper, unit-tested)
├── src/walker.ts           Recursive async-generator file walker
├── src/exif.ts             exifr wrapper, parity with PWA's fillFromExif
├── src/api-client.ts       /api/upload-url + /api/observe + /api/identify client
├── src/log.ts              Resumable import-log.json
└── test/                   Node native test runner (--import tsx --test)

docs/
├── progress.json           Roadmap (bilingual labels)
├── tasks.json              Per-item subtask breakdown (rendered at /docs/tasks/)
├── tasks.md                Phase summary (regenerated from tasks.json)
├── architecture.md         High-level architecture + critical-path flows
├── gbif-ipt.md             Operator notes for GBIF IPT publishing
├── runbooks/               Operator playbooks per module (M29 projects, M30 CLI,
│                           M31 camera stations, M32 multi-provider + pools, …)
└── specs/
    ├── infra/              SQL schema, cron, testing, future migrations, CI yml
    └── modules/            Module specs + 00-index.md (see numbering note)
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
- **Body copy minimum contrast = `text-zinc-600` / `dark:text-zinc-300` (4.5:1, WCAG AA).** `text-zinc-500` over white is ~3.2:1 and fails. So do `text-zinc-400` and any light-mode text in emerald, teal, sky, amber or yellow 500/600: use the 700 (800 on a tinted pill) with a `dark:text-*-400`. `dark:text-zinc-500` over `bg-zinc-900` is ~3.5:1 and also fails. Same applies to error states: any `text-red-(500|600|700)` must carry a `dark:text-red-400` (or `-300`) variant — `text-red-600` on `bg-zinc-900` is only 4.1:1. For brand emerald buttons with white text, use `bg-emerald-700` or darker (`bg-emerald-600` + white text is 3.76:1). Regression-guarded by `tests/unit/color-contrast-policy.test.ts` (PBI 3.1 / 3.1.2). For mechanical Tailwind class sweeps that change tokens used in JS (`classList.toggle('text-X', cond)`), see the `tailwind-sweep-classlist-trap` memory — single-token strings only.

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

### Schema security invariants

Four rules are enforced in `db-validate.yml` via
[`infra/lint-schema-security.sql`](infra/lint-schema-security.sql) and will
fail any PR that breaks them:

1. **Every view in `public` is `security_invoker = true`.** Postgres 15+
   defaults views to "definer" semantics, which bypass RLS at the view
   owner's perms. The Supabase advisor flags any view without this option
   as critical. Add `WITH (security_invoker = true)` at create time, or use
   `ALTER VIEW … SET (security_invoker = true)` to flip an existing view.
2. **No SECURITY DEFINER function in `public` is callable by `PUBLIC`.**
   Postgres' default ACL grants EXECUTE on new functions to PUBLIC (the
   implicit role that includes `anon`). Every definer function ships with
   an explicit `REVOKE EXECUTE … FROM PUBLIC` followed by a grant to the
   minimal role that needs it (typically `authenticated` or `service_role`).
   Extension-provided functions are exempt (the linter skips them).
3. **Every `pl*` function in `public` pins its `search_path`.** Defends
   against an attacker who can create objects in another schema earlier
   in the resolution path. Use
   `SET search_path = public, extensions, pg_temp` in the function
   declaration. The end-of-file remediation block in
   `supabase-schema.sql` ALTERs any function whose `proconfig` is missing
   this entry, so adding a new function without the clause will still
   pass — but explicit is better than implicit. `LANGUAGE sql` functions
   are exempt because they bind references at definition time.

4. **Every SECURITY DEFINER function `anon`/`authenticated` can EXECUTE is on `tests/sql/definer-exec-allowlist.txt`** (check 4; the list only shrinks). To keep one private, revoke it from `PUBLIC, anon, authenticated` (default privileges grant every new function to them). An apply keeps the permissions functions already have, so never add a `GRANT … ON ALL FUNCTIONS` and never `DROP FUNCTION` a definer function on every apply: both open it until the later revoke. `db-validate` watches a whole apply for that (`tests/sql/apply-window-watch.sql`).

`pg_trgm` lives in the `extensions` schema (post-2026-05-08); `pg_net`
keeps its self-managed `net` schema; `postgis` stays in `public` because
moving it post-install requires rewriting every geometry/geography
column reference. The advisor's "Extension in Public" warning for
`postgis` is accepted with that rationale.

**RLS policy-coverage gate (#1172).** Every `CREATE POLICY` in
`supabase-schema.sql` must be paired with an assertion in
`tests/sql/rls.sql` — at minimum, any reference to the policy's
`<schema>.<table>` in the test file counts; an explicit
`-- policy:<schema>.<table>.<name>` marker is preferred for precision.
`scripts/check-rls-coverage.sh` (wired into `db-validate.yml`)
enforces this on every PR. When testing a policy is genuinely out of
scope for a PR, append the entry to `tests/sql/rls-coverage-allowlist.txt`
with a `# justification:` comment — this is the deferral mechanism, not
a free pass. When *touching* a policy that has an allowlist entry,
prefer migrating it to a real assertion so the backlog drains over time.

**Contract gates (db-validate `contracts` job).** After the schema is
applied, `plpgsql_check` checks every plpgsql function body in `public`
(a body is only parsed at CREATE time, so a wrong table or column fails at
run time), and `scripts/check-client-schema-contract.mjs` checks every
supabase-js `.from()` / `.rpc()` call in `src/` and `supabase/functions/`
against the catalog: tables, columns, embeds, RPC arguments, CHECK/enum
literals, `onConflict` on a non-partial unique index, and the browser
role's grants. Known failures are listed in
`infra/plpgsql-check-allowlist.txt` and
`infra/client-schema-contract-allowlist.txt`; both lists only shrink (a
fixed entry left in the list fails the job too). A call the checker cannot
read statically (dynamic table name, a select list built at run time) is
counted, not judged.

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

### Social surfaces (M26)

The header bell (`BellIcon.astro`) is the entry to the social inbox at
`/{en,es}/{inbox,bandeja}/`. It polls `notifications` every 60s while
visible, uses `getSession()` (no server round-trip) to decide whether
to render itself, and shows a numeric badge capped at "9+". The legacy
m08 watchlist activity remains accessible from the profile page; a
unified inbox is a v1.1 follow-up.

Reports use `ReportDialog.astro` — a single global modal mounted in
`BaseLayout.astro`. Other surfaces open it by setting
`#rastrum-report-dialog` dataset (`target` / `targetId` /
`targetLabel`) and removing `.hidden`. Submit calls `reportTarget()`
from `src/lib/social.ts`. The dialog has a focus trap, restores
previous focus on close, and closes on Esc / backdrop click.

Public profile (`PublicProfileViewV2.astro`) renders follower/following
pills under the bio and an overflow ⋮ menu (Block + Report) for non-self
signed-in viewers. Block uses `confirm()` for v1; Report opens
`ReportDialog`. The follower/following pages live at
`/{en,es}/{profile,perfil}/u/{followers,following | seguidores,siguiendo}/`.

`FollowButton.astro` calls the `follow` Edge Function via
`followUser()` / `unfollowUser()` from `src/lib/social.ts` so
rate-limits and profile-privacy gating fire server-side. It paints
4 states: `signin` / `follow` / `following` / `requested` (amber
pill for follows in `pending` against private profiles).

`ReactionStrip.astro` is self-hydrating: it queries the relevant
`<target>_reactions` table on mount and listens for the
`rastrum:reactions-ready` event so dynamic surfaces (e.g.
`/share/obs/`) can set `data-reaction-target-id` after the
observation loads. Wired interactive on `/share/obs/`; feed-card
overlays are a v1.1 follow-up gated on an aggregate RPC to avoid
N+1 fetches.

i18n: m26 strings live under the `socialgraph.*` namespace —
`social.*` was already taken by the m08 flat namespace consumed by
six shipping components, so we added a parallel namespace rather than
rewriting consumers.

Full design rationale: `docs/superpowers/specs/2026-04-28-social-features-design.md`.

### Console / privileged surfaces

The `'console'` chrome mode (third value of `ChromeMode`) renders the
admin / moderator / expert dashboard at `/{en,es}/{console,consola}/*`.
Four load-bearing rules:

1. **`console-tabs.ts` is the single source of truth.** Sidebar, role
   pills, and the route table are pure projections. Adding a tab = one
   entry. Never hand-roll a route or a sidebar item.
2. **Every privileged write goes through `supabase/functions/admin/`.**
   The dispatcher re-verifies the JWT, enforces the action's required
   role, runs the handler, and inserts an `admin_audit` row in the same
   logical commit. No direct browser-side writes to privileged tables.
3. **`has_role(uid, role)` is the RLS predicate.** Don't check
   `users.is_expert` for new privilege checks — that's a denormalised
   cache for the consensus hot-path. Use `has_role()` in any new
   policy that gates console-relevant data.
4. **Every `/console/*` and `/consola/*` page MUST be wrapped in
   `ConsoleLayout`, never `BaseLayout` directly.** The chrome (sidebar +
   role pills + keybindings) is part of the console contract; without
   it the page renders as orphaned content with the public site
   header/footer. ConsoleLayout server-renders all three role tab lists
   (under `<ul data-role="admin|moderator|expert">`) and pills (with
   `data-console-pill`) initially hidden; a client script in the layout
   reads `getUserRoles(user.id)` and reveals the right ones after auth
   resolves. BaseLayout emits a `console.warn` at build time if a
   console-prefixed path slips through to it — treat any such warning
   as a regression.

The `console` accent rail uses slate-500 (top header pill, sidebar active
state). The classes are safelisted in `tailwind.config.mjs`; adding a
new console-related accent class requires extending the safelist or
production builds will purge it.

**Mobile chrome.** Below the `md` breakpoint the desktop sidebar is
hidden and a hamburger button (`md:hidden`) in the header opens a
left-side off-canvas drawer that mirrors the same role-scoped tab
lists. The hydrate script targets both copies via
`[data-console-sidebar] ul[data-role], [data-console-mobile-sidebar]
ul[data-role]` so pill-driven role flips reveal the right list in
whichever copy is currently visible. Esc / backdrop / in-drawer link
all close it; body scroll locked while open.

Bootstrap docs: `docs/runbooks/admin-bootstrap.md`. Role model:
`docs/runbooks/role-model.md`. Audit log: `docs/runbooks/admin-audit.md`.
Per-action runbook: `docs/runbooks/admin-ops.md`. Chrome-rendering
invariant (sidebar / role pills / `ConsoleLayout` / mobile drawer):
`docs/runbooks/admin-chrome-rendering.md`.

**Status:** 36 of 39 console tabs functional, 36 admin Edge Function handlers deployed, all admin write affordances live, CORS tightened to rastrum.org + dev/preview ports, token-bucket rate limit + pgTAP RLS suite enforced in CI. PR12 (observability) added Anomalies + Forensics tabs backed by hourly `detect_admin_anomalies()` cron, weekly `compute_admin_health_digest()` snapshot, and a structured `function_errors` sink wired into the dispatcher. PR13 (future-proofing) added Proposals + Webhooks tabs, time-bounded role grants (`expires_at` + daily `auto_revoke_expired_roles()` cron), a two-person-rule `admin_action_proposals` table with hourly expiry sweep, HMAC-SHA256 outbound webhook signing (`dispatch_admin_webhooks()`), and a v1 placeholder `compute_moderator_trust_score()` primitive. PR14 (deferred cleanup) closed the v1.1 follow-ups: per-admin timezone for the off_hours rule (`users.timezone`), webhook replay protection (`_meta` envelope + nonce + reconcile cron writing back async `pg_net` status_code), the real moderator trust score formula (anomaly + overturn + active-days + recency, clamped 0–100), the dispatcher-level `enforce_two_person_irreversible` enforcement gate (feature flag-gated), and the "Require approval (two-person rule)" toggle on irreversible slide-overs. PR15 (observability UI) shipped `/console/health/` (weekly-digest hero card with directional Δ pills + 12-week sparklines, manual `health.recompute`), `/console/errors/` (function_errors browser with severity-coloured pills + URL-driven filters + auto-refresh + single + bulk ack via `error.acknowledge[_bulk]`), and per-webhook deliveries drilldown on `/console/webhooks/` with click-to-replay (`webhook.replay_delivery`) + nonce copy. PR16 (entity browsers) shipped seven read-only paginated browsers — Identifications, Notifications, Media, Follows, Watchlists, Projects, Taxon changes — built on a shared `ConsoleEntityBrowser.astro` template + `src/lib/entity-browser.ts` runtime. Server-side paginated (50/page), URL-driven filter state, lazy FK lookups, auto-populated dropdown facets; runbook at `docs/runbooks/admin-entity-browsers.md`. Deferred stubs (no concrete users): License disputes, Identification overrides, Taxon notes, Bioblitz. **Sidebar (2026-12-22):** about ten pages per role are listed (admin: overview, users, experts, observations, cron, flags, audit, anomalies, health, errors, features; anomalies stays because nothing else shows the hourly detector's findings); every other tab carries a `hidden` reason in `console-tabs.ts` (or a hidden feature), keeps its page, route and role check, opens by URL and is listed under "More pages" in the `?` overlay for the same role. "Experts" and "Expert applications" were the same queue: Experts stays. Runbook: `docs/runbooks/admin-chrome-rendering.md`.

### Onboarding events + CI smoke

The onboarding tour exposes two public DOM events:
- **`rastrum:replay-onboarding`** (consumer → tour) re-opens the modal
  and resets the `localStorage.rastrum.onboardingV2` flag. Wired from
  Profile → Edit's "Replay tour" button.
- **`rastrum:onboarding-event`** (tour → consumer) fires at every state
  change with `{type, step, …}`. No analytics provider is wired by
  default — operators attach a listener in `BaseLayout.astro` to send
  to whatever backend they want.

`src/lib/anthropic-key.ts` exports `validateAnthropicKey()` for any UI
that takes an Anthropic key — it's a `max_tokens:1` probe that costs
≈ nothing per call. Reuse it before persisting any BYO key.

**`src/lib/onboarding-state.ts` is the centralised onboarding/user-state
store.** Replaces the 18 ad-hoc `rastrum.*` localStorage keys
(`rastrum.onboarding.seen`, `rastrum.console.onboardingDone`,
`rastrum.obs2.onboarding_shown`, every `rastrum.guide.*`, `rastrum.visitCount`,
`rastrum.installHintDismissed`, etc.) with a single typed JSON document
under `rastrum.user.onboardingState`. The first read does a one-time
non-destructive migration from the legacy keys; legacy reads still work
during the gradual call-site port. Use `getOnboardingState()`,
`setOnboardingState(patch)`, and the convenience accessors
(`markTourCompleted`, `markGuideSeen`, `incrementVisitCount`, …) for any
new UX-state flag — do NOT mint a new top-level `rastrum.*` key.
Full notes: [`docs/runbooks/onboarding-state.md`](docs/runbooks/onboarding-state.md).

Full notes: [`docs/runbooks/onboarding-events.md`](docs/runbooks/onboarding-events.md).

CI runs **`infra/smoke-model-assets.sh`** after every deploy and during
the nightly smoke run. It curls every operator-configured `PUBLIC_*_URL`
(BirdNET, EfficientNet, pmtiles MX, MegaDetector) and asserts HTTP 200
+ `access-control-allow-origin` + a sane minimum content-length.
Failure modes + fixes in [`docs/runbooks/ci-smoke-checks.md`](docs/runbooks/ci-smoke-checks.md).

### Community discovery (M28)

The Explore MegaMenu is split into two columns: **Biodiversity** (the
existing flat dropdown — Map / Recent / Watchlist / Species / Validate)
and **Community** (Observers / Top / Nearby / Experts by taxon / By
country). Community items land on locale-paired routes with composable filter
chips; the MegaMenu items just preset different URL params. Slug pairs:
`/community/observers/` ↔ `/comunidad/observadores/`,
`/community/leaderboard/` ↔ `/comunidad/tabla-de-lideres/`,
`/community/map/` ↔ `/comunidad/mapa/`.

Three load-bearing rules:

1. **Privacy gate at the SQL layer.** Two views with the same
   eligibility predicate (`hide_from_leaderboards = false`):
   `community_observers` (anon + authenticated, no centroid) and
   `community_observers_with_centroid` (authenticated only, includes
   centroid). The lack of `GRANT TO anon` on the centroid view is the
   security gate — Nearby's UI sign-in requirement is mirrored at the
   data layer.
2. **`recompute-user-stats` cron writes via `SECURITY DEFINER` wrapper.**
   `public.recompute_user_stats()` is `REVOKE ALL FROM PUBLIC` +
   `GRANT EXECUTE TO service_role`. The cron-only Edge Function
   (`--no-verify-jwt`, runs nightly 08:00 UTC) calls it via
   `db.rpc('recompute_user_stats')`. Don't try to run the multi-statement
   CTE+UPDATE directly from supabase-js — PostgREST won't accept it.
3. **`country_code_source` distinguishes user-set from inferred.** The
   cron sets `country_code` from `region_primary` only when NULL;
   Profile → Edit save flips `country_code_source` to `'user'`. Badge
   shows in the picker when `source='auto' AND country_code IS NOT NULL`.
4. **GPS coords for "Use my location" Nearby live in `sessionStorage`
   only — NEVER the URL querystring.** Putting them in `?lat=…&lng=…`
   would leak via the `Referer` header and the browser's history. The
   storage key is `rastrum.community.gps`; cleared on tab close. The
   `community_observers_nearby_at(lat, lng, …)` RPC takes coords
   per-call, never persisting server-side. Regression guard:
   `tests/unit/community-url.test.ts` asserts the serializer drops
   any `lat`/`lng`/`gps` keys.

Cron + manual fire: [`docs/runbooks/community-discovery.md`](docs/runbooks/community-discovery.md).

### Observation detail page (M03 redesign)

`/share/obs/?id=<uuid>` was rebuilt as a two-column desktop / stacked
mobile layout. Three reusable components fell out:

1. **`MapPicker.astro`** — `mode='view'|'edit'`, `pickerId` per instance
   (HTML IDs are suffixed `-${pickerId}` so multiple instances coexist).
   Consumed by `ObservationForm.astro` (edit), `ShareObsView.astro` (view),
   and `ObsManagePanel.Location` (edit; PR5).
2. **`PhotoGallery.astro`** — native lightbox (~106 lines: keyboard ←/→/Esc
   + swipe + per-photo share + `canShare` probe + dynamic "Photo N of M"
   aria-labels). `mode='owner'` renders a delete button per photo whose
   onClick dispatches `rastrum:photogallery-delete`; PR6's `delete-photo`
   Edge Function wires the handler.
3. **`ShareObsView.astro`** — the layout, one language per page. All
   view-side strings under `obs_detail.view.*` i18n.

Rebuilt 2026-12-22 for a person opening a shared link on a phone. Four
rules keep it fast and in the reader's language:

- **Two pages, one address to share.** `/share/obs/?id=` is what every
  link uses; it is the Spanish page and sends readers of English to
  `/share/obs/en/?id=` before painting (order: the page they came from →
  saved choice → browser → Spanish). Never link to the English page
  directly except from the language switch.
- **One read, started in `<head>`.** `src/lib/share-obs/query.ts` builds
  the request and embeds everything the first screen needs. Adding a
  field = add it there; don't add a second query.
- **`render.ts` paints first and imports only `model.ts`.** Every other
  import costs a round trip before the name shows. Behaviour goes in
  `page.ts`; decisions (what to show, to whom) go in `model.ts`, which is
  pure and unit-tested.
- **A visitor without an account sees usernames only**, and one invitation
  to take part instead of a row of sign-in buttons.

Material-edit semantics: a BEFORE UPDATE trigger on `observations` flags
`last_material_edit_at` when `ST_Distance(NEW.location, OLD.location) > 1000`
(1 km), `observed_at` moves > 24 h, or `primary_taxon_id` changes
(propagated by the existing `sync_primary_id_trigger` on `identifications`
that cascades into `observations.primary_taxon_id`). The "Edited after IDs"
badge in the community-IDs section is shown only when both
`last_material_edit_at IS NOT NULL` and at least one community ID exists.

Photo deletion is **always atomic via the `delete-photo` Edge Function**
(PR6): soft-delete + ID demote (`validated_by`/`validated_at`/`is_research_grade`
all nulled/false) + `last_material_edit_at` bump in one transaction.
Client-side two-call has a real race window. R2 blobs are left as
orphans for v1; `gc-orphan-media` cron is a v1.1 follow-up.

Full notes: [`docs/runbooks/obs-detail-redesign.md`](docs/runbooks/obs-detail-redesign.md).

### Projects (M29)

A *project* is a named polygon (typically an ANP or sampling grid)
under `/{en,es}/projects/`. Three load-bearing rules:

1. **Polygon is the routing key.** `assign_observation_to_project_trigger`
   runs `BEFORE INSERT OR UPDATE OF location` on `observations` —
   if `project_id IS NULL` and a location is set, the trigger picks
   the first project (by `created_at ASC`) whose polygon `ST_Covers`
   the point. Manual assignments via direct UPDATE are honoured.
2. **Geography writes go through `upsert_project()` SECURITY
   DEFINER**, not direct `INSERT INTO projects`. PostgREST has no
   WKB encoder for the `geography(MultiPolygon, 4326)` column, so
   the client posts GeoJSON to the RPC which parses + enforces
   `owner_user_id = auth.uid()`.
3. **Reads use `projects_with_geojson` view (SECURITY INVOKER).** RLS
   on the underlying table gates rows by visibility (`public` →
   anon; `private` → owner + members). Don't `SELECT polygon`
   directly from `projects` — base64 WKB is what comes back.

Spec: [`docs/specs/modules/29-projects-anp.md`](docs/specs/modules/29-projects-anp.md).
Runbook: [`docs/runbooks/projects-anp.md`](docs/runbooks/projects-anp.md).

### CLI batch import (M30)

Lives at [`cli/`](cli/) — a separate Node 20+ TypeScript package
with its own `package.json` so the PWA bundle never picks up
Node-only deps (`exifr`, AWS SDK). The CLI authenticates with an
`rst_*` token (scope: `observe`) against the `/api/upload-url` and
`/api/observe` endpoints in the existing `api` Edge Function.

Two contracts that must stay aligned:

1. **EXIF parsing parity with the PWA** — `cli/src/exif.ts` mirrors
   `ObservationForm.fillFromExif()` for property-name fallback
   (`latitude` / `Latitude` / `GPSLatitude`) and the (0,0)
   null-island rejection.
2. **Project auto-tagging happens server-side** via M29's trigger.
   The CLI doesn't pass `--project-slug`; observations whose EXIF
   GPS lands in a project polygon are tagged automatically.

Spec: [`docs/specs/modules/30-cli-batch-import.md`](docs/specs/modules/30-cli-batch-import.md).
Runbook: [`docs/runbooks/cli-batch-import.md`](docs/runbooks/cli-batch-import.md).

### Camera stations (M31)

Schema-only in v1 — a `camera_station` is a fixed deployment with
one or more `camera_station_periods` (start/end dates). Standardised
indices like RAI / detection-rate-per-100-trap-nights need to know
*how long the camera was sampling*, not just *what it captured*.

- Station uniqueness is **per project** (`UNIQUE(project_id,
  station_key)`), so two projects can both have a `SJ-CAM-01`.
- Station assignment to observations stays **explicit**
  (`observations.camera_station_id`); two stations within one
  polygon need different trap-night counts so the polygon trigger
  doesn't auto-fill it.
- Use `station_trap_nights(station_id, p_from, p_to)` for trap-night
  counts. NULL `end_date` is counted up to `current_date` (or
  `p_to`).

Create-station UI shipped on the project-detail page (PR #213) —
`/{en,es}/projects/detail/?slug=<slug>` shows a Camera stations
section with Add station + inline trap-night counts. CLI also
takes `--project-slug --station-key` for batch tagging at import
time (PR #208 / issue #156). Period editor + per-station
detection-rate dashboard remain v1.1 follow-ups.

Spec: [`docs/specs/modules/31-camera-stations.md`](docs/specs/modules/31-camera-stations.md).
Runbook: [`docs/runbooks/camera-stations.md`](docs/runbooks/camera-stations.md).

### Multi-provider vision + platform pool (M32)

`supabase/functions/_shared/vision-provider.ts` exports a
`VisionProvider` interface with a `buildProvider(credential)`
dispatcher. Six concrete providers: Anthropic-direct (api_key /
oauth_token), AWS Bedrock, OpenAI, Azure OpenAI, Google Gemini,
Vertex AI.

Three load-bearing rules:

1. **Don't add a new provider class without updating
   `buildProvider`'s exhaustive switch.** The `never`-typed default
   case is the compiler hook that catches missing dispatch.
2. **Bedrock secrets are JSON envelopes**
   `{ region, accessKeyId, secretAccessKey, sessionToken? }`. The
   AWS Sig V4 signer is hand-rolled (~70 LOC) instead of bundling
   `@aws-sdk/client-bedrock-runtime` (~3 MB) into the EF.
   `bedrockModelId(model)` auto-translates Anthropic shorthand
   (`claude-haiku-4-5` → `us.anthropic.claude-haiku-4-5-v1:0`).
3. **Pool resolution is atomic via `consume_pool_slot()` SECURITY
   DEFINER + FOR UPDATE SKIP LOCKED.** It picks an active pool with
   capacity, enforces `daily_user_cap` per beneficiary, increments
   both counters, and marks `exhausted` when the pool fills — all
   in a single PL/pgSQL transaction. The `identify` EF wraps the
   call after the personal-sponsorship resolution fails.

Resolution order: BYO key → personal sponsorship → platform pool →
skip Claude (PlantNet only).

**Hidden (2026-12-22).** Sponsoring another person, the platform pool and
the console Bioblitz tab are taken out of the product by one list,
[`src/lib/hidden-features.ts`](src/lib/hidden-features.ts): no menu,
drawer, profile, docs-list or console entry, no new donations in the UI,
pages noindex and out of the sitemap. Existing sponsorships and pools keep
working and stay manageable; a person's own saved key (`use_personally`)
is unchanged. Bringing one back is deleting its line from `HIDDEN`.
Only the UI is gated: the `sponsorships` Edge Function and the pool RPCs
still accept new sponsorships, requests, pools and higher caps from a
direct call or an old cached page.

UI shipped 2026-04-30 in `SponsoringView` (PR #215 / issue #152) —
provider radio (7 kinds, auto-detected from secret prefix) + model
field + conditional endpoint field for Azure/Bedrock/Vertex, plus
a "Donate to platform pool" section with progress bar +
Pause/Resume. Vertex AI tokens auto-rotate via service-account JWT
(PR #209 / issue #155). Pool maintenance crons live (#207).

Spec: [`docs/specs/modules/32-multi-provider-vision.md`](docs/specs/modules/32-multi-provider-vision.md).
Runbooks: [`docs/runbooks/multi-provider-vision.md`](docs/runbooks/multi-provider-vision.md),
[`docs/runbooks/sponsor-pools.md`](docs/runbooks/sponsor-pools.md).

### Persuasive Tech (Fogg) — v1.1.5 conventions

The v1.1.5 phase applied B.J. Fogg's *Persuasive Technology* chapter-by-chapter
to existing surfaces. Two patterns are now load-bearing across the codebase:

1. **`src/lib/algorithms.ts` is the single source of truth for ranked
   surfaces.** Every place that ranks something (`community_observers`,
   `explore_recent`, `explore_species_recent`, future feeds) registers
   one `AlgorithmId` entry holding inputs/window/settings copy in EN+ES,
   and renders a `<WhyAmISeeingThis algorithm="..." lang />` pill. The
   pill opens a single global `WhyAmISeeingThisDialog` (mounted once in
   `BaseLayout`, mirroring the `ReportDialog` pattern). **Do NOT add a
   new ranked surface without registering an entry** — the four
   principles documented at `/docs/algorithms/` ("no black box", "no
   hidden profiling", "a lever for every input", "no engagement bait")
   are part of the contract.

2. **Theme is a four-state machine** (`light | dark | auto | field`),
   not a boolean. The first-paint inline script in both `BaseLayout`
   and `ConsoleLayout` resolves the stored value through `src/lib/theme.ts`
   (`parseStoredTheme` → `resolveEffective` → `applyEffective`) before
   any pixels paint. Field is layered **on top of `.dark`** (so any
   `dark:*` Tailwind utility stays readable) plus a `<style is:global>`
   block that crushes the palette to pure black/white. The two-state
   header / footer / drawer / command-palette toggles must clear `.field`
   on use so an explicit Light/Dark click escapes Field. Adding a 5th
   state breaks the inline boot script's switch — extend, don't replace.

3. **Honest-norms invariant.** Any UI that shows a peer comparison
   (peer_norms bars, percentile cards, falta-dex region pool counts)
   must hide when `n < 50` (`MIN_N_THRESHOLD`) and never raw-rank.
   "Datos insuficientes" / "not enough data" is the v1 fallback — Fogg's
   normative influence applied honestly, never as a default-flip. The
   threshold lives in `src/lib/{peer-norms,percentile}.ts` so EN/ES
   never disagree.

4. **Photo praise is taxon-agnostic and EXIF-only.** `pickPraise(exif)`
   in `src/lib/photo-praise.ts` runs at upload time when the cascade
   hasn't seen the photo yet — so the praise is *technical* (sharp
   action / good light / portrait aperture / long lens / balanced
   exposure) and never aesthetic. Returns `null` when EXIF is missing
   or when the photo doesn't meet any of the 5 thresholds (don't lie).

Full per-PR context: `docs/progress.json` v1.1.5 phase + the per-PR
runbooks (`docs/runbooks/falta-dex.md`, `docs/runbooks/contextual-suggestions.md`,
`docs/runbooks/themes.md` once #769 lands).

### Observe AI progressive card (epic #1129)

`#obs2-card-v2` in `ObserveView2.astro` is the **only** identification
surface — the legacy `#obs2-id-result` block and the `cardV2Enabled`
flag are gone (C-4). One card morphs through six states (S0/S1a/S1b/
S2/S2′/S3); the observer's explicit affirmation is sovereign over a
later cloud upgrade. Five load-bearing rules:

1. **Pure logic stays pure + TDD'd.** `observe-card-{state,sovereignty,
   audit-trace,vm,vm-input,render,actions}.ts` are DOM-free. Add a card
   state ⇒ extend `observe-card-actions.ts` (the pure selector), never
   hand-roll buttons in the renderer. `data-card-state` /
   `data-card-action` / `data-card-trace[-panel]` are the wiring
   contract the `<script>` binds to.
2. **R1–R3 are the consensus firewall — don't regress them.** R1: a
   machine result is NEVER written `source='human'` (`identification-
   source.ts`). R2: `capConfidence(source, c)` from the single-source
   `confidence-ceiling.ts` is applied at **both** `upsert_primary_
   identification` sites in `sync.ts` (capped sources stay below the
   ≥0.4 RG floor). R3: the validate/expert queue orders by
   `source-trust.ts` (human < cloud < capped on-device).
   `recompute_consensus` + the RG floor are byte-frozen by
   `tests/unit/consensus-untouched.test.ts`.
3. **`validation_queue` columns are append-only.** `review_requested`,
   `current_kingdom`, `current_source` were appended last (CREATE OR
   REPLACE VIEW rule); the `sync_status`/`obscure_level`/RG gates are
   unchanged. Queue routing is pure visibility — it must not touch
   consensus.
4. **Downloads default to the curated chooser.** `DownloadChooser.astro`
   (built from pure `download-capabilities.ts`) is the default; the raw
   9-identifier registry is behind the collapsed `#ai-advanced`
   `<details>`. "Download selected" clicks the **existing**
   `#${prefix}-download` controls — `prefixByTarget` must stay in sync
   with `ON_DEVICE_DL_PREFIX` (`identifier-card-html.ts`), enforced by
   `tests/unit/download-chooser-prefix-sync.test.ts`. An e2e spec that
   asserts registry visibility must open `#ai-advanced` first.
5. **`ObserveView2`'s client `<script>` is e2e-gated.** `tsc`/`vitest`/
   `build` don't run the page in a browser (the `tr is not defined`
   class). `tests/e2e/observe-card.spec.ts` drives the card seam
   deterministically; the CI `test` job (Playwright) is the real gate.
   `bash scripts/e2e-for-changed.sh` maps a diff → the specs that cover
   it; local `/profile/*` e2e needs `.env.local` copied into the
   worktree + a rebuild or it false-fails on `supabaseUrl is required`.

i18n namespaces: `observe.card.*` / `observe.trace.*` /
`observe.downloads.*` / `validation.*` (EN/ES parity per namespace).
Full context: `docs/runbooks/observe-progressive-card.md` + the spec
`docs/superpowers/specs/2026-05-16-observe-ai-progressive-card-design.md`.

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
| Edge Function 403 from cron after rotation | `CRON_SECRET` mismatch — Vault and GitHub Secret out of sync | Rotate Vault **first**, then GitHub Secret, then re-run `db-apply`. See `docs/runbooks/cron-secret-rotation.md` |
| Cron EF returns 403 from `community-backfill.yml` | Workflow doesn't send `X-Cron-Secret` header | Pass `-H "X-Cron-Secret: ${{ secrets.CRON_SECRET }}"` to every curl call targeting a cron-only EF |
| Custom OAuth domain (`auth.rastrum.org`) fails | Requires Supabase Pro plan ($25/mo) | **Resolved by deferring** (2026-04-26): default Supabase callback host is fine for v1.0; revisit if billing changes. Out of scope for the zero-cost target. |
| `/es/share/obs/?id=…` 404s on production | The observation page lives at `/share/obs/` (Spanish, neutral address) and `/share/obs/en/`; building it as `/${lang}/share/obs/` from a list view 404s | All explore / profile / observation views must use `/share/obs/?id=` — never prefix the locale. Regression covered by `tests/e2e/smoke.spec.ts` ("share/obs/ is locale-neutral"). Bit us in MyObs first (fixed), then again in PublicProfile/ExploreSpecies/ExploreRecent (fixed 2026-04-27). |
| 404 on `media.rastrum.app/...` after domain migration | Old hostname `media.rastrum.app` retired | **Resolved 2026-04-26:** use `https://media.rastrum.org/...`. Service worker pass-through list and env vars updated. |
| Test file imports `phi-vision.ts` directly and panics in Node | WebLLM bundle pulls WebGPU APIs at import time | Mock at the module boundary in your test, not at the WebLLM SDK level (see `local-ai.test.ts`). |
| `gh` CLI deploys still hit `rastrum.artemiop.com` in docs | Old canonical domain | **Resolved 2026-04-26:** all docs migrated to `rastrum.org`; the old domain redirects but new content goes to `rastrum.org`. |
| `git add -A` in a worktree stages the `node_modules` symlink and breaks CI | In a worktree, `node_modules` is a symlink pointing to the main worktree's `node_modules`. `git add -A` picks it up as a new tracked entry. | Always stage specific files in worktrees: `git add <specific-files>` or `git add -p`. Never `git add -A` or `git add .` from the worktree root. |
| `git stash pop` in one worktree pops a stash that belongs to another | Git stash is global across all worktrees sharing the same `.git` directory. A stash created in worktree A is visible (and poppable) from worktree B. | Use named stashes: `git stash push -m "worktree-name: description"`. Or avoid `git stash` in worktrees entirely — use a WIP commit instead. |

### Pitfalls discovered 2026-05-01

| Symptom | Cause | Fix |
|---|---|---|
| Magic link loops on "Verificando tu enlace" in PWA | Race between `detectSessionInUrl` and manual token parsing in callback.astro | Strip hash/query BEFORE calling `getSupabase()` + `hasRun` guard + 8s timeout. Fixed in PR #350. |
| Sync loses AI identification | `syncOne` step 4.5 only persisted IDs with `status === 'accepted'` | Broadened to also accept `needs_review` + confidence > 0. Fixed in PR #353. |
| Audio media_files classified as photo | MIME type empty on iOS Safari MediaRecorder | Fallback chain: MIME → file extension → `evidenceType`. Fixed in PR #357. |
| Phi Vision crashes mobile browser | No device memory check before loading 4 GB model | `localAISupported()` now rejects `navigator.deviceMemory ≤ 4`. Fixed in PR #354. |
| E2E test fails after adding doc page to MegaMenu | New link duplicates text in mobile drawer, Playwright strict mode violation | Use `locator('p').filter()` instead of `getByText()` for group headings. |
| `flowType: 'pkce'` not set | Supabase defaulted to implicit flow with hash fragments | Set `flowType: 'pkce'` in `supabase.ts` — PKCE uses `?code=` (single-use, server-exchanged). |

### Pitfalls discovered 2026-05-06

| Symptom | Cause | Fix |
|---|---|---|
| Map page hits network for pmtiles even after user clicked "Download offline map" | Cache API entry written by `src/lib/offline-map.ts` was orphaned — MapLibre's pmtiles protocol uses `fetch()` directly, never consults the Cache API; the SW didn't intercept after the `.app → .org` migration | SW now intercepts `media.rastrum.org/maps/*.pmtiles` and slices the cached 200 into 206 Partial Content. Algorithm pinned by `tests/unit/sw-pmtiles-range.test.ts`. Fixed in PR #636. |
| Downloaded offline map (and in-flight share-target stash) silently wiped on every SW upgrade | `activate` handler deleted any cache whose name wasn't the current `VERSION`; `rastrum/pmtiles` and `rastrum-share-target-v1` are page-managed and got nuked too | `PERSISTENT_CACHES` allowlist in `public/sw.js` now skips those caches when pruning. Fixed in PR #636. |

### Pitfalls discovered 2026-05-09

| Symptom | Cause | Fix |
|---|---|---|
| Dynamic `await import('../lib/foo')` 404s as `/<page-path>/lib/foo` (not `/_astro/...`) | `<script define:vars={...}>` implicitly sets `is:inline=true` → no bundling, so the dynamic import ships as raw text and resolves against the page URL | Drop `define:vars`; read state from the DOM (`document.documentElement.lang`) or `data-*` attributes on a wrapper element. CI guard: `scripts/check-define-vars-imports.sh` (wired in `.github/workflows/ci.yml`). Pattern fixed in PRs #825 (kairos/streak-push) and the follow-up (surprises/pool-donate). |

### Pitfalls discovered 2026-06-09 — image variants + cdn-cgi

| Symptom | Cause | Fix |
|---|---|---|
| Every observation photo on `/explore/recent/` renders broken (alt text only) while the raw `media.rastrum.org/...jpg` URL returns 200 | `src/lib/image-variants.ts` (PR #1206) emits `<picture>` sources via Cloudflare Image Transformations (`/cdn-cgi/image/...`). When the feature is disabled for the zone — or the **5,000 unique-transformations/month quota** is exhausted — those URLs return 503, and `<picture>` does NOT fall back to the raw `<img src>` on a network failure of the selected source. e2e can't catch it (runs against the local build, not the production CDN). | Operator: keep Image Transformations enabled (re-enabled 2026-06-11). Code: `onerror` fallback that strips the `<source>`s, keep the variant matrix small (quota = widths × formats × unique photos/month), and probe a `cdn-cgi/image` URL in `infra/smoke-model-assets.sh`. Long-term: client-side thumbnail at upload (see `docs/site-and-code-audit-2026-06-09.md` §1.1) removes the dependency entirely. |

### Pitfalls discovered 2026-05-13 — TZ-determinism in tests

| Symptom | Cause | Fix |
|---|---|---|
| Unit tests fail locally (CST) but pass in CI (UTC) | Code calls `.getMonth()` / `.getFullYear()` / `.getDate()` on Dates parsed from UTC ISO strings — these are local-TZ accessors. ISO weeks, phenology histograms, and cohort math silently drift by a week/month at year/month boundaries. | Use `.getUTC*()` for any computation meant to be timezone-invariant (ISO weeks, phenology histograms, cohort math, day-of-year). User-facing surfaces (date pickers, seasonal greetings, `todayKey()` for daily caps, `pickSeasonalTheme()`) intentionally use local. Test suite pins `TZ=UTC` via `vitest.config.ts` and Playwright pins `timezoneId: 'UTC'` so future regressions of the same class fail in CI the same way they fail locally. |

### Pitfalls discovered 2026-05-11 — db-validate gate restoration

These three lessons came out of a single multi-hour session that restored the silently-broken `db-validate` workflow (#1015) and the cascading e2e debt it had hidden (#1018, #1019, #999).

| Symptom | Cause | Fix |
|---|---|---|
| Required branch-protection check expects a status that's never reported on the PR | `db-validate.yml` had `on: pull_request: paths: [supabase-schema.sql, …]` so the workflow only fired for schema PRs. Combined with `validate` being a required check, any PR not touching those paths became unmergeable — the rule waits for a status that never comes, including via `--admin` override (which still requires the check to be *present*, not just passing). | Remove the `paths:` filter so the workflow runs on every PR. Cost is ~1.5 min CI on each PR; the idempotent schema apply is also a useful smoke test for any change. Done in #1015. **Alternative anti-pattern:** relaxing the rule to "required when present" — hides the same misconfiguration if a future PR re-adds a path filter. |
| 6+ weeks of accumulated schema bugs ship silently from rushed merges | The validate gate was broken at line 1326 (`storage.foldername()` missing in CI Postgres bootstrap). For every PR after that, schema apply errored before validating anything. PRs #550, #803, #914, #995, #997, #1002 each shipped schema bugs that would have been caught: missing `);` in CREATE TABLE, missing `DROP POLICY IF EXISTS` guards, `taxon_id` vs `primary_taxon_id` column-name drift, nested `$$ … $$` dollar-quotes, missing `WITH (security_invoker = true)`, missing `SET search_path` on `SECURITY DEFINER` functions, broken `karma_events.reason` CHECK constraint that silently rejected `streak_freeze_consumed`/`pool_donation`/`ai_sponsorship_*` writes from PR #997's lottery feature redefinition. | Restore the gate AND peel the cascading bugs in one coherent PR (see next row). Going forward: if `db-validate` ever reports "skipped" on a PR that *should* trigger it, treat as a P0 incident — the gate may be silently broken. |
| Multiple PRs that share a CI gate, each splitting off one author's bugfix, deadlock each other because none can pass alone | Splitting cascading fixes into per-author PRs (#1006–#1013, #1018+#1019+#999) creates a circular dependency: each PR's CI tries to apply the whole schema (or run the whole test suite), so it fails on the *other* PRs' still-in-main bugs. None can be merged first because none can be green first. | When fixes are **independent in code** but **coupled in CI**, they are one concern. Bundle them into a single PR with **atomic commits**, one per bug, each commit's message naming the originating PR (e.g. `fix(schema): mv_recent_species selects primary_taxon_id (not taxon_id)\n\nIntroduced in #1002.`). GitHub's "Files changed → Show diffs for individual commits" preserves per-commit reviewability; the merge is atomic and revertable as one unit. This is the Pattern B (single PR, atomic commits) shape used by Linux kernel, git itself, and most OSS — **not** "one PR per author" which only applies when fixes are independent in CI too. |

---

### Pitfalls discovered 2026-12-19 — unattended operation

Full context: [`docs/autonomy-audit-2026-12-19.md`](docs/autonomy-audit-2026-12-19.md). Runbook: [`docs/runbooks/ops-alerts.md`](docs/runbooks/ops-alerts.md). Every verified case of "green but did nothing" is catalogued in [`docs/silent-failure-patterns.md`](docs/silent-failure-patterns.md): read it before adding an unattended job, add a row when you find a new one. The rule: verify the artefact (row written, page served, 2xx response), not the exit code.

| Symptom | Cause | Fix |
|---|---|---|
| Every new PR waits forever on `CodeQL` / `Analyze` / `audit`; nightly smoke, LHCI, enrich-taxa etc. silently stop | GitHub disables any workflow with a `schedule:` trigger after 60 days without commits (public repos), and a disabled workflow also stops reporting on `pull_request`. Hit on 2026-08-17. | `keepalive.yml` re-enables everything on the 1st/15th. **Never put `schedule:` in a workflow that produces a required check** — schedule it from `scheduled-scans.yml` via `workflow_call`. Guarded by `tests/unit/required-checks-unscheduled.test.ts`. |
| pg_cron job shows `succeeded` but the Edge Function never ran | `net.http_post` is async: the job succeeds as soon as the request is queued; a 401/403/500 only lands in `net._http_response` (pruned after ~6 h). `retry-unidentified` (no header) and `gc_orphan_media` (Bearer instead of `X-Cron-Secret`) were 403 for months. | Every cron → EF call uses the vault `X-Cron-Secret` header pattern — guarded by `tests/unit/cron-secret-headers.test.ts`. `ops-heartbeat.yml` checks `net._http_response` every 6 h. |
| A scheduled workflow fails for weeks and nobody notices | A red X in the Actions tab is not an alert | Add the workflow's exact `name:` to `ops-alert.yml`'s `workflow_run.workflows` list; failures then open/close an `ops-alert` issue automatically (a 6-hourly reconcile catches missed events). Read-only workflows may join `RERUN_SAFE` in `scripts/ops-alert.sh` for one retry before alerting; never deploys, writes or anything billed. |
| `playwright test tests/smoke/` reports "No tests found" and the nightly smoke fails every night | A path argument outside the config's `testDir` matches no files | Keep production smoke assertions in `tests/e2e/smoke.spec.ts`, run by `nightly-smoke.yml`; #1215 deletes the duplicate `smoke-nightly.yml` and `tests/smoke/`. |
| Push-triggered deploy never runs after a bot merge | Merges done with `GITHUB_TOKEN` (Dependabot auto-merge) never fire other workflows | `deploy.yml` also rebuilds weekly on a schedule. |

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
  (Since PR #62 a merge to `main` that changes `supabase/functions/**`
  deploys the changed functions; this is about anything beyond that.)

---

## How to add new work

### A new doc page
1. Create EN page at `src/pages/en/docs/<name>.astro`.
2. Mirror at `src/pages/es/docs/<name>.astro` — same component, only the
   `lang` prop differs. Body lives in a shared `<NameView lang />`.
3. Add the slug to `docPages` in `src/i18n/utils.ts`.
4. Add `sections.<name>` and `descriptions.<name>` to both i18n files.
5. Run `make build` and confirm both pages render identically.

### A new top-level route (with social-share preview)
For routes that get linked from outside (homepage, observe, explore, share
pages, profile sub-pages, etc.), add a localized OG card so scrapers don't
fall back to `default.png`:

1. Add EN + ES copy entries to `PAGES` in `scripts/generate-og.ts`. Slugs
   are language-neutral (e.g. `profile-dex`); copy is per-locale.
2. Add the path → slug mapping in `ogSlugForPath()` in
   `src/layouts/BaseLayout.astro`. Match BOTH the EN and ES path forms.
3. Run `npm run build:og`. Cards land at `public/og/{en,es}/<slug>.png`,
   plus a legacy `public/og/<slug>.png` (ES content) for cached scrapers.
4. Verify in `dist/` after `npm run build` — `/en/<route>/index.html`
   should reference `/og/en/<slug>.png` and `/es/<route>/` the ES one.

Routes that aren't shareable (auth flows, dynamic share/obs, etc.) can
fall back to `default.png` — no need to wire them up.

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
3. **Pre-merge gate** (`.github/workflows/db-validate.yml`) — fires on
   any PR touching the schema. Spins up an ephemeral Postgres 17 +
   PostGIS 3.4 service container, applies the schema TWICE (the second
   pass enforces idempotency), and runs the sentinel-table check. If
   anything errors — syntax, type mismatch (e.g., `MIN(uuid)`), missing
   `IF NOT EXISTS`, forward references — the PR fails. Required status
   check; do not bypass.
4. **CI auto-apply** (`.github/workflows/db-apply.yml`) fires on push to
   main when either SQL file changes. Requires `SUPABASE_DB_URL` Actions
   secret. The workflow can be fired manually via `gh workflow run
   db-apply.yml` with an optional `run_rarity_refresh=true` input to
   seed `taxon_rarity` immediately. Hardened with `fetch-depth: 0`,
   loud failure on unresolvable diff bases, and a sentinel-verify step
   that asserts critical tables/functions exist after apply.
5. If the change affects `progress.json` items, update the relevant
   item's subtasks in `docs/tasks.json` too.

**Why the validate gate exists.** PR #42 (admin console) merged with a
clean db-apply "success" status — but the apply step had silently
skipped because `actions/checkout@v4`'s shallow clone made `git diff
<before> <sha>` fail, and the script's `|| true` masked the error. A
later schema bug (`MIN(o.id)` on a UUID column from a different PR)
then made every subsequent apply fail mid-stream. Both issues survived
because nothing tested the schema against a real Postgres before merge.
The validate gate is the fix.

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

## Batch PR workflow (worktrees)

When fixing multiple issues in parallel, use git worktrees:

```bash
git checkout main && git pull --ff-only
git worktree add .worktrees/fix-NNN -b fix/NNN main
# ... work in .worktrees/fix-NNN ...
git worktree remove .worktrees/fix-NNN
```

Worktrees live in `.worktrees/` (gitignored). Each has its own working
tree but shares the same `.git` — branches don't interfere.

---

## Pre-PR checklist

```bash
npm run typecheck   # tsc --noEmit, zero errors
npm run test        # vitest run, all green
npm run build       # zero errors, EN/ES paired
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

CI time budgets, retry rules per layer, the flake-quarantine convention
(`*.flaky.spec.ts` / `*.flaky.test.ts`), and the current required-vs-informational
check matrix live in [`docs/qa-policy.md`](docs/qa-policy.md).
