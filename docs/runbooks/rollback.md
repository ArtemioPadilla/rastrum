# Rollback: site, Edge Functions, schema

When a merge to `main` breaks production. The default for all three is the
same: **revert on `main` and let the normal deploy ship it**. The faster
paths below are for when that is too slow, and each ends by merging the
revert anyway, because the next push or the weekly rebuild deploys `main`
again.

What each step was checked against is listed at the end. Nothing here was
run against production except the read-only probes marked as such.

## 0. What is live now

| Part | How to see the deployed commit |
|---|---|
| Site | `curl -s https://rastrum.org/en/ \| grep -o '<meta name="build-sha" content="[0-9a-f]*"'` |
| Edge Functions | The last green "Deploy functions (push)" or "(all)" run: `gh run list --workflow deploy-functions.yml --branch main --status success --limit 5`. A "(name)" run deployed only that function. |
| Schema | The last green `db-apply` run: `gh run list --workflow db-apply.yml --branch main --status success --limit 5` |

Find the bad commit with `git log --oneline -15 origin/main`.

## 1. Revert on `main` (default for all three)

```bash
git fetch origin main
git switch -c revert/<short-sha> origin/main
git revert --no-edit <bad-sha>          # a merge commit: add -m 1
git push -u origin revert/<short-sha>
# open the PR, let CI pass, merge
```

On merge:

- **Site:** `deploy.yml` rebuilds and deploys `main`.
- **Edge Functions:** `deploy-functions.yml` deploys every function that
  changed since the last complete deploy that succeeded, which includes the
  reverted ones.
- **Schema:** `db-apply.yml` re-applies `supabase-schema.sql`. Read §4
  first, because a revert does not undo everything a schema change did.

## 2. Site, faster

**First, see what the older site lacks.** Pages that exist now but not in
the older build disappear on rollback, and links to them that are already
out (emails, shared links) break. Build the older commit locally and
compare page lists. This takes about a minute per build:

```bash
git worktree add --detach /tmp/site-old <good-sha>
cp .env.local /tmp/site-old/                   # a new worktree has none
(cd /tmp/site-old && npm ci && npm run build)
npm run build                                  # current main, in your checkout
comm -3 <(cd /tmp/site-old/dist && find . -name index.html | sort) \
        <(cd dist && find . -name index.html | sort)
# lines indented by a tab exist only in the current site
git worktree remove --force /tmp/site-old
```

Without `.env.local` the build fails on missing `PUBLIC_*` variables. Any
non-empty values build; the real ones are only needed to try the pages.

Re-run the last good Pages deploy. It rebuilds that run's commit and
publishes it:

```bash
gh run list --workflow deploy.yml --branch main --status success --limit 10
gh run rerun <run-id-of-the-last-good-commit>
gh run watch <run-id>
```

Then check with the `build-sha` probe in §0, and merge the revert (§1)
before the next push. A push to `main`, or the Wednesday 09:41 UTC rebuild,
redeploys `main`.

Limits:

- GitHub re-runs runs only within 30 days of their start.
- The re-run uses the old commit's workflow file and lockfile, but today's
  secrets.
- Not checked: whether the `github-pages` environment restricts which
  branches may deploy. That only matters if you try to deploy from a
  branch other than `main`; re-running a `main` run is not affected.

The service worker updates itself when `sw.js` changes. Visitors get the
rolled-back site on their next page load after the new worker activates.
Nothing needs clearing.

## 3. Edge Functions, faster

Deploy the reverted code of one function from a branch, without waiting
for review:

```bash
git fetch origin main
git switch -c rollback/<function> origin/main
git revert --no-edit <bad-sha>
git push -u origin rollback/<function>
gh workflow run deploy-functions.yml --ref rollback/<function> \
  -f function=<function> -f sync_secrets=false
# The new run takes a few seconds to appear; watch that one, not the last
# push deploy on main:
gh run list --workflow deploy-functions.yml --branch rollback/<function> \
  --event workflow_dispatch --limit 1
gh run watch <run-id from that list>
```

The workflow's own "Verify runtime serves every deployed function" step
checks that the function answers. To check it yourself (read-only, an
OPTIONS preflight):

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS \
  https://reppvlqejgoqvitturxp.supabase.co/functions/v1/<function> \
  -H 'Origin: https://rastrum.org' -H 'Access-Control-Request-Method: POST'
# 200 or 204: served. 404: not served, see ef-serving-layer-recovery.md
```

Then open a PR from `rollback/<function>` to `main` and merge it. Until
then, `main` still holds the bad code. A run from a branch is not a base
for the next push deploy, which diffs from the last complete deploy on
`main`.

- Do not deploy from a local machine. The local CLI is broken on this
  project's config (CLAUDE.md, "Known pitfalls").
- A function whose secret changed needs `-f sync_secrets=true`.
- Rolling back `_shared/` means deploying every function that imports it:
  use `-f function=all`.

## 4. Schema: forward-fix, never "down"

There are no down migrations. `db-apply` re-applies the whole idempotent
file, so reverting the file restores only what the file re-creates:

| Change being undone | Does a plain revert undo it? | Forward-fix |
|---|---|---|
| `CREATE OR REPLACE FUNCTION` / `VIEW`, `DROP POLICY IF EXISTS … CREATE POLICY` | Yes: the old definition is applied again | Revert is enough |
| A function whose return columns or argument defaults changed | **No:** `CREATE OR REPLACE` refuses ("cannot change return type", "cannot remove parameter defaults") and the apply stops | Drop it before the old definition, *only when the stored one is the new shape*, and keep drop, create and revoke in one transaction: see below. Check its callers (views, other functions, cron) first. |
| New column, table, index or enum value | **No:** `IF NOT EXISTS` leaves it in place | Add `ALTER TABLE … DROP COLUMN IF EXISTS …` (or `DROP TABLE / INDEX IF EXISTS`) to the file, if nothing needs its data |
| A CHECK that now rejects rows the app writes | Only if the file drops and re-adds the constraint | Add `DROP CONSTRAINT IF EXISTS` plus the old definition |
| Changed or deleted data (a backfill, an UPDATE) | No | Restore from a backup; see [`backups.md`](backups.md) |

**Never apply an older copy of the whole schema file.** Reverting one
commit is fine. Replaying the file from an older commit runs everything
up to the first statement that no longer fits, then stops. That leaves
production half old and half new. In the rehearsal below, the file from a
day earlier stopped at line 12,534 of 15,232 on a changed function.
Applying the current file again repaired it.

To get the old definition of a function, use `scripts/schema-function-def.sh`.
Many functions are defined more than once in the file
(`recompute_consensus` four times), and only the **last** definition is
live. The script prints that one, through its closing `;`:

```bash
F=docs/specs/infra/supabase-schema.sql
# Commits that changed the live definition:
git log --format='%h %ad %s' --date=short \
  -L "$(scripts/schema-function-def.sh --lines <name> < "$F"):$F" \
  | grep -E '^[0-9a-f]{7,} 20'
# Its text at a good commit:
git show <good-sha>:"$F" | scripts/schema-function-def.sh <name>
```

Also bring back the `REVOKE` / `GRANT` lines that follow it in the old file.
For a `SECURITY DEFINER` function, a plain `DROP FUNCTION` before its
`CREATE` re-opens the default EXECUTE grants (anon included) on every apply
until the `REVOKE` runs, and `tests/unit/schema-definer-drop-guard.test.ts`
rejects it. Copy the pattern the file uses for `digest_recipients()`:

```sql
BEGIN;
DO $drop_old_<name>$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc
              WHERE oid = to_regprocedure('public.<name>(<arg types>)')
                AND <a test that is true only for the shape you are undoing>) THEN
    DROP FUNCTION public.<name>(<arg types>);
  END IF;
END
$drop_old_<name>$;
CREATE OR REPLACE FUNCTION public.<name>(…) … ;   -- the old definition
REVOKE ALL    ON FUNCTION public.<name>(<arg types>) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.<name>(<arg types>) TO <the roles it had>;
COMMIT;
```

Put the fix in `supabase-schema.sql` as an idempotent statement and open a
PR. `db-validate` applies it twice to a fresh database and runs the SQL
tests. On merge, `db-apply` applies it to production.

**Emergency, before review.** Only for a statement already written into the
schema file on a branch:

```bash
# fix.sql: the statement(s) exactly as on the branch, after this first line
# (the schema file sets it at its top; SQL functions using pg_trgm such as
# normalize_country_code() fail to create without it):
#   SET search_path TO public, extensions, pg_temp;
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f fix.sql
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f scripts/db-sentinel.sql
```

Merge the same statement to `main` right after, or the next `db-apply`
undoes it. Never dispatch `db-apply.yml` from a branch: it applies that
branch's whole file to production.

**Cron jobs** (`cron-schedules.sql`): to stop a job at once, run
`psql "$SUPABASE_DB_URL" -c "SELECT cron.unschedule('<job-name>');"`. Then
remove or fix it in the file, which is re-applied on merge.

**Data:** this runbook does not restore data. The weekly copy and how to
restore it are in [`backups.md`](backups.md); it stores nothing until its
settings exist. Supabase's own backups and point-in-time recovery depend on
the plan: check Dashboard → Database → Backups before you need them.

## 5. After any rollback

- The `ops-alert` issue for the workflow closes itself on its next green run
  on `main`.
- Re-run the nightly smoke (Actions → Nightly Smoke Test → Run workflow).
- If a check should have caught the break, add the case to its test, and a
  row to [`../silent-failure-patterns.md`](../silent-failure-patterns.md)
  if a job went green while broken.

## Rehearsals (2026-12-22, nothing in production)

**Site.** Commit `7d7183a`, deployed on 2026-12-21, was rebuilt locally
next to current `main` (`011a528`):

- both builds succeeded, in under a minute each;
- the old build carried its own commit in `build-sha`;
- the old build had 4,249 pages and the current one 4,252.

Rolling back to it would remove three pages: `/en/unsubscribe/`,
`/es/cancelar-suscripcion/` (linked from digest emails) and
`/share/obs/en/`. That is why §2 starts with the comparison.

**Schema.** On a scratch Postgres 17 + PostGIS 3.4 with the CI stub, in
this order:

1. Applied the current schema.
2. Replayed the schema file from `7d7183a` on top. It stopped at line
   12,534 (`digest_recipients()`: "cannot change return type of existing
   function"), with everything before that line already applied.
3. Applied the current file again. It ran cleanly; `scripts/db-sentinel.sql`
   and `tests/sql/edge-function-rpcs.sql` passed.

Separately, on the same kind of database:

- a test column added by a change survived a re-apply of the file without
  it;
- a broken function body was restored by re-applying the file;
- `ALTER TABLE … DROP COLUMN IF EXISTS` removed the column and applied
  cleanly twice;
- for each of the 180 functions in the schema,
  `scripts/schema-function-def.sh` gave a definition that, run in a
  rolled-back transaction, left the stored body unchanged. So it prints
  exactly the live definition. `normalize_country_code` needed the
  `search_path` line above, and `award_karma` needed reading past its
  closing `$$` to the `SET search_path` that ends it.

## What was checked, and what was not

| Step | Checked | How |
|---|---|---|
| §0 site `build-sha` probe | Yes | Read-only request to production, 2026-12-22 |
| §0 / §2 / §3 `gh run list` / `rerun` / `watch` | No | Not run: `gh run rerun` would redeploy production. The run list was read through the REST API (`actions/workflows/deploy.yml/runs?branch=main&status=success`). |
| §1 `git revert` on a fresh branch | Yes | In a scratch worktree of `main` |
| §2 build an older commit and compare pages | Yes | See Rehearsals |
| §2 `github-pages` environment branch rules | No | Not readable with the access used |
| §3 dispatch from a branch | No | Would deploy to production |
| §3 OPTIONS probe | Yes | Read-only request to production (`identify` → 204) |
| §4 replaying an older file stops partway; applying the current file repairs it | Yes | See Rehearsals |
| §4 revert keeps added columns, restores replaced functions; `DROP COLUMN IF EXISTS` forward-fix applies twice; sentinel passes | Yes | Local Postgres 17 + PostGIS with the CI stub and the current schema |
| §4 `DROP FUNCTION IF EXISTS` before an old definition | No | Standard Postgres; the refusal it works around was reproduced |
| §4 `schema-function-def.sh` with `git log -L` / `git show` | Yes | All 180 functions (see Rehearsals); history for `recompute_consensus` |
| §4 conditional drop inside `BEGIN … COMMIT` | No | Pattern copied from `digest_recipients()`, which runs on every `db-validate` |
| §4 `psql "$SUPABASE_DB_URL"` emergency path, `cron.unschedule` | No | Production database; standard `psql` and pg_cron usage |
| §4 Supabase backups and PITR | No | Plan-dependent; check the dashboard |
