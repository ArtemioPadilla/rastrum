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

## The four pieces

| File | What it does |
|---|---|
| `.github/workflows/keepalive.yml` | 1st and 15th of each month: calls `PUT /actions/workflows/{id}/enable` on every workflow not disabled *manually*. Resets the 60-day timer and revives anything already disabled for inactivity. Revivals show as `::warning::` lines in the run. |
| `.github/workflows/ops-alert.yml` | `workflow_run` listener for every unattended workflow (schedules + deploys on `main`). Failure → opens **one** issue per workflow titled `ops-alert: <workflow name>`, labelled `ops-alert`; repeat failures add a comment with a running count; the next green run comments and closes it. GitHub's own notifications (email / mobile) deliver the alert. |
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
3. **Dependabot secrets.** Dependabot-triggered runs cannot read Actions
   secrets. Copy `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`,
   `PUBLIC_R2_MEDIA_URL` and `PUBLIC_R2_TILES_URL` into Settings → Secrets
   and variables → Dependabot (same names). They already ship in the public
   bundle, so nothing new is exposed. Without them the build/e2e jobs fail
   on Dependabot PRs and nothing auto-merges.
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

## Adding a new unattended workflow

Add its exact `name:` to the `workflows:` list in `ops-alert.yml`. A name
that does not match any workflow is silently ignored, so copy it verbatim.
Keepalive needs no change: it enumerates workflows through the API.

## Known limits

- Keepalive relies on the enable endpoint resetting GitHub's inactivity
  timer (the approach `keepalive-workflow` uses in API mode). Even if
  GitHub changed that, the job also re-enables anything already disabled,
  so the worst case is a gap of up to 15 days, not a permanent stop.
- `ops-alert` only sees GitHub Actions. pg_cron jobs inside Supabase and
  Edge Function errors land in `cron.job_run_details` / `function_errors`;
  see the audit's heartbeat proposal for bridging those into the same
  issue stream.
