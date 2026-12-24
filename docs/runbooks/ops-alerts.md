# Ops alerts, keepalive and unattended dependency updates

> How Rastrum keeps its unattended jobs alive and tells the maintainer
> when one breaks, without anyone watching the Actions tab.

Background: the last commit to `main` landed on 2026-05-29. On 2026-08-17
GitHub disabled eight scheduled workflows for 60 days of repo inactivity
(nightly smoke, CodeQL, LHCI, enrich-taxa, vision-providers-smoke,
db-advisor-smoke, admin-observability-dryrun, the duplicate smoke). Before
that, `Smoke Test – Nightly` had failed every night and `db-advisor-smoke`
every Monday, and nobody was told. Because CodeQL is a required check,
the disabled `codeql.yml` also made every *new* PR unmergeable without an
admin override. Full context: [`../autonomy-audit-2026-12-19.md`](../autonomy-audit-2026-12-19.md).

## The pieces

| File | What it does |
|---|---|
| `.github/workflows/keepalive.yml` | 1st and 15th of each month: calls `PUT /actions/workflows/{id}/enable` on every workflow not disabled *manually*. Resets the 60-day timer and revives anything already disabled for inactivity. Revivals show as `::warning::` lines in the run. |
| `.github/workflows/ops-alert.yml` + `scripts/ops-alert.sh` | `workflow_run` listener for every unattended workflow (schedules + deploys on `main`). Failure → opens **one** issue per workflow titled `ops-alert: <workflow name>`, labelled `ops-alert`; repeat failures add a comment with a running count; the next green run comments and closes it. Read-only, flake-prone workflows (`RERUN_SAFE` in the script: Nightly Smoke Test, CodeQL, Scheduled scans, db-advisor-smoke, Keepalive (re-enable scheduled workflows), Schema drift report, Ops heartbeat) first get **one** `rerun-failed-jobs`, and only while no alert is open for them. Reads of the GitHub API are tried up to four times. A second job **reconciles every 6 hours** from the latest run of each watched workflow, so a missed event still opens or closes the issue. GitHub's own notifications (email / mobile) deliver the alert. |
| `.github/workflows/ops-heartbeat.yml` | Every 6 hours. Job 1 (needs `SUPABASE_DB_URL`): failed pg_cron runs, non-2xx `net._http_response` rows (cron → Edge Function calls), `function_errors`: any unacknowledged row in the last 24 h with `context.severity = 'error'` or a monitored code (`plantnet_quota_low`, `plantnet_usage_failed`, `plantnet_usage_unparsed`, `resend_daily_budget_exceeded`, `operator_email_failed`, `digest_send_failed`; list in `scripts/sql/heartbeat-fn-errors-single.sql`), and bursts of ≥ 5 of anything else; daily cron jobs with no run in 26 h (a job that has never run counts only 26 h after the commit that added it to `cron-schedules.sql` or `supabase-schema.sql`, `scripts/heartbeat-new-jobs.sh`; before that the run shows a notice. A job whose db-apply failed and landed with a later push may be reported early: rerun the heartbeat after its first due time). Acknowledging a row in Console → Errors stops it alerting. Job 2 (no secret): rastrum.org must serve a `build-sha` that is `main`, or at most 8 days behind it. Job 3 (no secret): every function directory under `supabase/functions/` must answer an `OPTIONS` preflight with something other than 404/5xx (`scripts/check-ef-serving.sh`; a 404 means Supabase stopped serving it, see `ef-serving-layer-recovery.md`), and rastrum.org must not expire within 60 days per RDAP (`scripts/check-domain-expiry.sh`; renew or confirm auto-renew). It also asks PlantNet's quota route with a dummy key (`scripts/check-plantnet-route.sh`): a 404 or a 5xx fails, and a runner that cannot connect only gets a warning, because `plantnet-monitor` watches PlantNet from Supabase. A failure opens an `ops-alert` issue like any other. |
| `.github/dependabot.yml` | Weekly grouped minor+patch PR for the PWA, monthly for `cli/` and GitHub Actions. Majors come as separate PRs. |
| `.github/workflows/dependabot-automerge.yml` | Arms GitHub auto-merge on non-major Dependabot PRs. The merge happens only when every required check on `main` is green. |

`deploy.yml` also gained a weekly schedule (Wednesdays 09:41 UTC) so that
merges made with `GITHUB_TOKEN` (which never trigger push workflows) still
reach production, and build-time data stays fresh in months without
commits.

## One-time setup

1. **Merge to `main`.** `workflow_run` and `schedule` triggers only read
   workflow files from the default branch.
2. **Run Keepalive once by hand** (Actions → Keepalive → Run workflow) to
   revive the workflows that are disabled today. Expect warnings listing
   each one it revived.
3. **Dependabot secrets: nothing to do.** Dependabot-triggered runs cannot
   read Actions secrets, so the PR workflows (`ci.yml`, `e2e.yml`,
   `lhci.yml`) fall back to the public build values (Supabase URL,
   publishable key, media URL). They already ship in the site's JS bundle,
   so nothing new is exposed. Guarded by
   `tests/unit/ci-public-env-fallback.test.ts`.
4. **Notifications.** Make sure GitHub notifications for this repo reach a
   channel you read (Watch → Custom → Issues, plus the GitHub mobile app).
   `ops-alert` issues are only as loud as that channel.

## When an `ops-alert` issue opens

1. Open the run linked in the issue; most schedules upload a report
   artifact on failure.
2. Fix forward on a branch. The issue closes itself when the workflow next
   passes on `main` — do not close it by hand unless the workflow was
   deleted or renamed.
3. If the workflow is legitimately retired, delete its name from the
   `workflows:` list in `ops-alert.yml` and close the issue manually.
4. For `Deploy Supabase Edge Functions` and `db-apply` the issue has a
   **Not deployed:** line naming the functions or SQL files the run left
   behind. The next push ships them anyway: both workflows diff against
   the last run that succeeded, not against the previous push. To ship
   them now: `gh workflow run deploy-functions.yml -f function=<name>`
   (or `all`), or `gh workflow run db-apply.yml`.
   To undo a bad change instead, see [`rollback.md`](rollback.md).
5. An issue that says "Opened by the 6-hourly reconcile" means the
   event-driven path missed that run. The first reconcile after this lands
   also opens issues for every watched workflow whose last run on `main`
   failed, even long ago; close the ones you accept by hand.
6. Found a new way for a job to look green and do nothing? Add a row to
   [`../silent-failure-patterns.md`](../silent-failure-patterns.md).

## Adding a new unattended workflow

Add its exact `name:` to the `workflows:` list in `ops-alert.yml`. A name
that matches no workflow would be silently ignored by GitHub, so
`tests/unit/ops-alert-script.test.ts` fails on it. Add it to `RERUN_SAFE`
in `scripts/ops-alert.sh` only if it is read-only (never deploys, writes,
mail or anything billed). Keepalive needs no change: it enumerates
workflows through the API.

## Known limits

- Keepalive relies on the enable endpoint resetting GitHub's inactivity
  timer (the approach `keepalive-workflow` uses in API mode). Even if
  GitHub changed that, the job also re-enables anything already disabled,
  so the worst case is a gap of up to 15 days, not a permanent stop.
- **Each side watches the other.** GitHub's scheduler and Supabase's
  pg_cron are independent clocks, and each checks a row the other writes
  in `job_heartbeats` (service role only; no HTTP, no third clock).
  - GitHub watches Supabase: `ops-heartbeat.yml` reports a
    `job_heartbeats` row older than 26 h, for `enrich-environment-nightly`
    and for the pg_cron watcher itself (`github-scheduler-watch`), through
    `scripts/sql/heartbeat-stale-artefacts.sql`. That is besides its checks
    on cron runs and pg_net responses.
  - Supabase watches GitHub: `ops-heartbeat.yml` writes its own row
    (`ops-heartbeat`) at the end of every run that completed its checks,
    whatever they found. The row means "GitHub's scheduler ran", not
    "all is well". The daily pg_cron job `github-scheduler-watch-daily`
    (plain SQL, `check_github_scheduler_heartbeat()`) alerts when that row
    is older than 24 h.
  - How the alert arrives: every current admin gets one in-app
    notification, the header bell, which shows on every page while signed
    in. It comes once per outage, not daily. When the row is fresh again,
    those notifications are marked read. If there is no admin to tell, the
    cron run fails. Tested in `tests/sql/job-heartbeats.sql`.
  - Why the bell: e-mail would add a provider and a budget, push needs an
    Edge Function (plain SQL can't sign one), and the console's anomalies
    are only seen by someone who opens the console.
- **Still not covered:**
  - **Supabase and GitHub both down at once.** Neither side can tell
    anyone. An external clock (a Cloudflare Worker cron, see the audit,
    section 8) would be the third watcher.
  - **An admin who doesn't open the app.** The bell only shows while
    signed in; nothing reaches e-mail or a phone.
  - **Late, not stopped.** If GitHub runs the heartbeat late but within
    24 h, nothing alerts. The reconcile and the heartbeat just run late
    too.
- `pg_net` keeps responses for about 6 hours, so the heartbeat's 6-hour
  cadence is the most it can be stretched to without missing rows.
