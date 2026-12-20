# Silent failure patterns

Cases where something reported success (or reported nothing) while the work
it stood for did not happen. Each row was verified against the code, the
GitHub API or the live site on the date given. Add a row whenever you find
a new one, and a guard (test, check or alert) in the same PR when you can.

The format follows the same catalogue in the Watchboard repo, which proved
useful there: writing the case down once keeps the next agent from
re-discovering it the hard way.

## The cases

| # | Looked fine | What was actually happening | Found | Guard |
|---|---|---|---|---|
| 1 | Nothing red: scheduled workflows simply stopped running | GitHub disables a workflow with a `schedule:` trigger after 60 days without commits in a public repo. 8 workflows were `disabled_inactivity` on 2026-12-19 (since 2026-08-17), including `codeql.yml` and `lhci.yml`, which produce the required checks `CodeQL`, `Analyze (…)` and `audit`, so every new PR would wait forever on checks that never report. | 2026-12-19, Actions API | `keepalive.yml` re-enables every workflow on the 1st and 15th; `tests/unit/required-checks-unscheduled.test.ts` keeps `schedule:` out of required-check workflows (their schedules live in `scheduled-scans.yml`). |
| 2 | pg_cron job status `succeeded` | `net.http_post` is async: the job succeeds when the request is queued. `retry-unidentified` sent no `X-Cron-Secret` header and `gc_orphan_media` sends `Authorization: Bearer` instead, so both functions answer 403 on every run. The response only lands in `net._http_response`, pruned after about 6 h. | 2026-12-19, reading `cron-schedules.sql` against `requireCronSecret()` | `retry-unidentified` fixed; `gc-orphan-media` deliberately left (its first real run deletes R2 blobs, so it needs a `GC_DRY_RUN` pass first). `tests/unit/cron-secret-headers.test.ts` fails on any new cron call without the header; `ops-heartbeat.yml` reads `net._http_response` every 6 h. |
| 3 | A nightly production smoke exists | "Smoke Test – Nightly" ran `playwright test tests/smoke/` with the main config, whose `testDir` is `tests/e2e`: 0 tests found, job red every night since 2026-06-05, nobody looking. The three smoke tests themselves pass against production. | 2026-06 (#1215), re-checked 2026-12-19 with `playwright test --list` | #1215 ports its assertions into `tests/e2e/smoke.spec.ts` and deletes the duplicate workflow (pending merge); `Nightly Smoke Test` failures open an `ops-alert` issue. |
| 4 | A red X in the Actions tab | Failing scheduled jobs (row 3, `db-advisor-smoke` every Monday, `WDPA Import`) were visible only to someone who opened the Actions tab. | 2026-12-19 | `ops-alert.yml`: one self-closing issue per failing workflow, plus a 6-hourly reconcile in case the event never arrives. |
| 5 | The docs said alerts existed | `docs/runbooks/ci-smoke-checks.md` promised that nightly failures open `smoke-test` issues and that the model-asset smoke runs nightly. Neither was true. | 2026-12-19 | Runbook corrected; the issues it promised now exist (`ops-alert`). |
| 6 | `WDPA Import` is configured | It downloads a hard-coded monthly release URL (`…May2026…`), which now answers 404. A literal that encodes a date goes stale without any code change. | 2026-12-19, `curl` | `scripts/lib/wdpa-release.ts` probes `WDPA_<Mon><YYYY>_Public_shp.zip` from this month backwards and fails with the names it tried if none answers 200 (`tests/unit/wdpa-release.test.ts`); `WDPA_RELEASE` overrides. `ops-alert` still watches the run. |
| 7 | Sync failures are reported to the server | `sendSyncErrorBeacon()` in `src/lib/sync.ts` posts with `navigator.sendBeacon`, which cannot send an `Authorization` header. `sync-error` is not in `deploy-functions.yml`'s no-JWT lists, so the Supabase gateway answers 401 before the function runs, though its own header says "anonymous OK". An anonymous POST answers 401 today. Client errors from the field never arrive. | 2026-12-19, live POST | Fixed in #1258: `sync-error` is in `deploy-functions.yml`'s `OTHER_NO_JWT` list and hardened for anonymous calls (8 KB cap, strict schema, 30/h per caller through `anon_rate_limit` with a keyed IP hash, CORS limited to rastrum.org); `supabase/functions/sync-error/index.test.ts`. |
| 8 | Shared observation links have a preview card | The `share-card` function returns its OG HTML from `*.supabase.co`, which serves HTML as `text/plain` with `x-content-type-options: nosniff`. `cloudflare-workers/og-card/wrangler.toml` routes `og.rastrum.org/*` to a `src/index.ts` that does not exist, and that host does not resolve. | 2026-12-19, `curl -I` | **None yet.** See R1 in `docs/autonomy-audit-2026-12-19.md`. |
| 9 | New issues are triaged | `triage.yml` is green, but each of the last 4 issues (#1190, #1192, #1203, #1221) got its fallback comment "Could not auto-classify this issue" instead of labels. The cause is not diagnosed yet. | 2026-12-19, issue comments API; cause found 2026-12-20 | The classifier ran `gh models run … 2>/dev/null`; `gh models` is a gh extension hosted runners do not ship (most likely cause; the run logs had expired). `triage.yml` now uses `actions/ai-inference` and, when it falls back, posts the comment and then **fails** with the reason; `Triage issue` is watched by `ops-alert`. Rule: never `2>/dev/null` a call whose failure you then turn into a default. |
| 10 | On-device identifications are saved | `identifications_source_check` allows `phi_vision` but the client writes `webllm_phi35_vision` (and `onnx_gemma4_vision`), which the CHECK constraint rejects. The production effect has not been measured. | 2026-12-19, reading schema + `identify-runners.ts` | **None yet.** Widening a CHECK is additive, but it sits next to the consensus firewall (#1128), so it needs a deliberate PR. |
| 11 | `recompute-taxa-cache` keeps the taxa cache fresh | It is deployed as a cron-only function and the schema says it runs nightly at 03:00 UTC, but no `cron.schedule` calls it. | 2026-12-19, `grep` | **None yet.** A ratchet that every `CRON_ONLY` function has a schedule would catch it. |
| 12 | The sitemap helps crawlers | Of its 253 URLs, 150 are private or `noindex` pages, and none has `lastmod`. The build is green either way. | 2026-12-19, live `sitemap.xml` | **None yet.** See R3 in the audit. |
| 13 | (prevented) A weekly scheduled deploy | The CalVer guard failed the build when the month had no commits yet (`PATCH < 1`). Adding the weekly schedule would have made every deploy in a quiet month fail. | 2026-12-19, before shipping | The guard now checks for a shallow clone instead. |
| 14 | No code changed, so CI should stay green | `ubuntu-latest` moved to Ubuntu 26.04, where Playwright 1.59 cannot install browsers. The required `test` check failed on every PR at "Install Playwright browsers", before any test ran. A floating runner image is a dependency nobody pinned. | 2026-12-20, on #1222 | Playwright jobs pin `ubuntu-24.04`; `tests/unit/playwright-runner-pinned.test.ts` keeps them pinned. Same day, same class: `supabase/setup-cli` `latest` became CLI 3.x and the Edge Function deploy stopped at a confirmation prompt; the CLI is pinned and hosted changes pass `--yes` (`tests/unit/supabase-cli-pinned.test.ts`). |
| 15 | The heartbeat says which cron jobs stalled | Recreating a pg_cron job gives it a new jobid; a monitor keyed on jobid sees every job as never-run after each `db-apply`, because `cron-schedules.sql` unschedules and reschedules every job while the run history stays under the old jobid. | 2026-12-20, in #1235 | #1237: `ops-heartbeat.yml` matches runs by jobid or by command. Matching by exact command still broke when an apply also edited the command (#1239 added `timeout_milliseconds` on 2026-12-20): `plantnet-quota-daily` and `streak-push-nightly` looked never-run for most of a day. `scripts/sql/heartbeat-stalled-jobs.sql` now matches by jobid or by the URL the command posts to (else the whitespace-normalised command), prints schedule and last run, and is tested on a stand-in `cron` schema. |
| 16 | A commit or PR body only mentions a PR | A closing keyword (close/fix/resolve and their -s/-d forms, with or without a colon) right before `#N`, `owner/repo#N` or an issue URL makes GitHub close that PR or issue at merge, attributed to the merging token's user. #1215 was closed by ffbcf0c (the squash of #1222, which said "smoke-nightly fix: #1215"), and #1232 was closed when #1233 merged, before the deploy it tracked was green. | 2026-12-20, issue events API | `pr-references.yml` (`scripts/check-closing-keywords.mjs`, `tests/unit/closing-keywords.test.ts`) fails a PR whose title, body or commits would close an open PR or `ops-alert` issue. Write "see #N" / "refs #N". |
| 17 | Community validation promotes research grade | `public.recompute_consensus` (schema ~L7837) compares `ue.taxon_id = ANY(SELECT array_prepend(t.id, t.ancestor_path) …)`, uuid against uuid[], so every call fails when it runs (reproduced on Postgres 16). `SuggestIdModal` only `console.warn`s the RPC error. Production has 0 validated votes, so it is latent. | 2026-12-20, found by lane L1, reproduced by the orchestrator | **None yet.** Consensus is frozen (`tests/unit/consensus-untouched.test.ts`); the fix is the owner's decision. |
| 18 | `tests/sql/rls.sql` asserts per-role access | The main transaction ends at a ROLLBACK in the middle of the file. After it, `SET LOCAL ROLE` outside a transaction is a no-op, so every role assertion below it runs as the connecting superuser and passes whatever the policies say. | 2026-12-20, found by lane L1 | Being fixed in lane L1's PR. |
| 19 | `WDPA Import` reports "Done" with counts | Three ways it could finish green with wrong data, all fixed together. (a) Since 2026 the release is split into three `_shp_N` parts and the script used only the first polygon file it found, so most protected areas would never be imported. (b) The Dec2026 release renamed `WDPAID` to `SITE_ID`; the script read only `WDPAID`, skipped every feature, and exited 0 with `Inserted: 0`. (c) Each upsert passed its SQL and geometry as one `psql -c` argument (capped at 128 KB on Linux) and a failed upsert only bumped `Skipped`. | 2026-12-20, zip central directories and `.dbf` header read with HTTP range requests | `scripts/lib/wdpa-archive.ts` (every part, `SITE_ID` or `WDPAID`, OECMs skipped; `tests/unit/wdpa-archive.test.ts` against the real listing). The import fails when no site is importable or any upsert fails; SQL goes on stdin. |
| 20 | The `report` function emails the operator | The operator email's Resend response was never checked, so a rejected or failed send looked like a delivered one. | 2026-12-20, lane L2 (#1242) | #1242 writes `operator_email_failed` (non-2xx or throw) and `resend_daily_budget_exceeded`; the heartbeat's single-row rule (row 23) alerts on both. |
| 21 | `weekly-digest` answered 200 | Per-user send failures were swallowed: the run answered 200 and nothing was recorded, however many digests failed. | 2026-12-20, lane L2 (#1242) | #1242 writes one `digest_send_failed` row per run with counts; the heartbeat's single-row rule alerts on it. |
| 22 | `plantnet-monitor` reports the quota | If PlantNet's `/v2/usage` changed shape the monitor would read 0 used of 0 forever and never warn. | 2026-12-20, lane L2 (#1242) | #1242 writes `plantnet_usage_unparsed` when no usable quota is found (and `plantnet_usage_failed` / `plantnet_quota_low`); the heartbeat's single-row rule alerts on them. |
| 23 | The heartbeat watches `function_errors` | It alerted only on bursts of 5 or more rows of one function and code in 6 h. Since #1242, daily monitors and one-off failures write exactly one row (`plantnet_quota_low`, `digest_send_failed`, any `unhandled_exception` …), so none of them could ever open an issue. | 2026-12-20, reading #1242 against `ops-heartbeat.yml` | `scripts/sql/heartbeat-fn-errors-single.sql`: any unacknowledged row in 24 h with `context.severity = 'error'` or a monitored code fails the heartbeat (24 h, not 6, so a late scheduled run leaves no gap); the burst rule covers the rest. `tests/unit/heartbeat-function-errors.test.ts` runs both queries on a throwaway Postgres with fixture rows. |
| 24 | `kairos-fire` and `recompute-user-stats` run nightly | `kairos-fire` read `sub.user_id` with no `sub` in scope (a ReferenceError, so a 500 before any push the first time a user qualified). `recompute-user-stats` chained `.catch()` on a PostgREST builder (a TypeError after the recompute, so every run answered 500). Neither was visible: tests ran with `--no-check` on Deno 1.x. | 2026-12-20, the first Deno 2 `deno check` run (#1238) | Fixed with tests in #1242. The `deno-check` CI job stays report-only until the remaining type errors are gone (see #1242). |
| 25 | `db-advisor-smoke` checks the Database Advisor weekly | It never read a single finding. It requested `/v1/projects//advisors/lint`: the project ref came from a secret that was never set, and `/advisors/lint` is not a Management API endpoint anyway (404 once the ref was fixed). It failed every Monday on curl exit 22, which looked like a flaky API. On its first working run (2026-12-20) it reported one real ERROR and 9 WARN lint types. | 2026-12-20, ops-alert (see #1234) and dispatched runs | #1247 and #1252: the ref defaults to the public value, the documented `/advisors/security` and `/advisors/performance` are called, 401/403/404 and unknown shapes fail with a named reason. `.github/advisor-accepted.txt` accepts findings by exact `cache_key` with a justification (`scripts/advisor-summary.py`, `tests/unit/advisor-summary.test.ts`). |

## To check (not yet confirmed)

- `CONFIDENCE_CEILING` keys SpeciesNet as `speciesnet`, while `cascade-trace.ts`
  names the source `speciesnet_distilled`. If rows are written with the
  latter, `ceilingForSource()` returns 1 and the cap does not apply. Find
  the string the SpeciesNet runner actually writes before changing either.

## What catches these

Exit codes did not catch a single row above. What does:

- **Check the outcome, not the job.** `ops-heartbeat.yml` reads
  `net._http_response` (row 2) and compares the `build-sha` that rastrum.org
  serves with `main` (deploys can be green and ship nothing).
- **Two clocks.** `ops-alert.yml` reacts to every finished run and also
  reconciles every 6 hours, so a missed event is not a missed alert.
- **Ratchet tests over memory.** Rows 1 and 2 have a unit test that fails the
  moment someone reintroduces the pattern. Prefer that to a comment.
- **Read the docs against the code.** Row 5 survived because nobody compared
  the runbook with the workflows.

## The inverse: false alarms

An alert that fires on every run stops being read. Keep it quiet:

- One `ops-alert` issue per workflow, never one per run. Repeats add a
  comment with a count, and the next green run closes it.
- Read-only, flake-prone workflows get one `rerun-failed-jobs` before an
  issue opens (`RERUN_SAFE` in `scripts/ops-alert.sh`). Deploys, `db-apply`
  and anything that writes data or bills a provider never do.
- The first reconcile after `ops-alert.yml` lands opens issues for every
  watched workflow whose last run on `main` failed, even long ago. That is
  accurate, not noise; close the ones you accept by hand.

## The rule

**Verify the artefact, not the exit code.** When you add an unattended job,
also add the check that its result exists: a row written, a page served, a
response with status 2xx. Then add it to `ops-alert.yml`'s watch list.
