#!/usr/bin/env bash
# One open `ops-alert: <workflow name>` issue per failing unattended
# workflow, closed automatically by its next green run on main.
#
#   ops-alert.sh event      handle one workflow_run (env: WF_NAME, CONCLUSION,
#                           RUN_ID, RUN_ATTEMPT, RUN_URL, RUN_EVENT, HEAD_SHA)
#   ops-alert.sh reconcile  check the latest run on main of every watched
#                           workflow; the backstop for an event that never
#                           arrived (ops-alert itself down, or a re-run whose
#                           completion GitHub did not report)
#
# Needs gh (GH_TOKEN) and jq. REPO=owner/name. Only workflow names, run URLs
# and conclusions are written: issues and logs of a public repo are public.
# Driven against a fake gh in tests/unit/ops-alert-script.test.ts.
set -euo pipefail

: "${REPO:?REPO=owner/name is required}"
WORKFLOW_FILE=${WORKFLOW_FILE:-.github/workflows/ops-alert.yml}

# Read-only workflows whose failures are often transient (runner, network,
# a third-party API). The first failed attempt gets ONE rerun-failed-jobs
# instead of an issue, and only while no alert is open for it (a workflow
# already known to be broken is not re-run every time). Never list deploys,
# db-apply, anything that writes data or sends mail, or anything that
# bills a provider (vision-providers-smoke). The one write allowed is Ops
# heartbeat's own job_heartbeats row: one idempotent upsert, safe to repeat.
RERUN_SAFE='Nightly Smoke Test
CodeQL
Scheduled scans
db-advisor-smoke
Keepalive (re-enable scheduled workflows)
Schema drift report
Ops heartbeat'

# Runs younger than this belong to the event path (it may be re-running
# them right now); reconcile leaves them alone.
RECONCILE_MIN_AGE_S=${RECONCILE_MIN_AGE_S:-900}

watched_workflows() {
  sed -n '/^    workflows:$/,/^    types:/p' "$WORKFLOW_FILE" | sed -n 's/^      - //p'
}

is_rerun_safe() {
  grep -Fxq -- "$1" <<<"$RERUN_SAFE"
}

# A read that decides whether to alert is tried up to four times: one bad
# answer from the API must not leave a failure unreported until the next
# reconcile. Writes are not repeated (a second POST could open a second issue).
gh_read() {
  local out delay
  for delay in ${GH_READ_DELAYS:-2 5 10} last; do
    if out=$(gh api "$@"); then
      printf '%s\n' "$out"
      return 0
    fi
    [ "$delay" = last ] || sleep "$delay"
  done
  echo "::error::GitHub API read failed after every retry" >&2
  return 1
}

open_issue_for() {
  gh_read "repos/$REPO/issues?labels=ops-alert&state=open&per_page=100" \
    | jq -r --arg t "ops-alert: $1" '.[] | select(.title == $t) | .number' | head -n1
}

close_issue() {
  gh api -X POST "repos/$REPO/issues/$1/comments" \
    -f body="Recovered: [green run]($2). Closing automatically." >/dev/null
  gh api -X PATCH "repos/$REPO/issues/$1" -f state=closed -f state_reason=completed >/dev/null
  echo "closed #$1"
}

# What a deploy run left undeployed: the message of each annotation titled
# "Undeployed" (deploy-functions.yml, db-apply.yml emit one on failure).
# Function and file names only; anything else is stripped.
undeployed_note() {
  local jobs id
  [ -n "${1:-}" ] || return 0
  jobs=$(gh api "repos/$REPO/actions/runs/$1/jobs?per_page=100" 2>/dev/null) || return 0
  # Best effort: an API error here must never stop the alert itself.
  {
    for id in $(jq -r '.jobs[]?.id // empty' <<<"$jobs" 2>/dev/null); do
      gh api "repos/$REPO/check-runs/$id/annotations?per_page=100" 2>/dev/null \
        | jq -r '.[]? | select(.title == "Undeployed") | .message' 2>/dev/null || true
    done | head -n 3 | tr -cd 'A-Za-z0-9_ ,.;:()\n-' | cut -c1-400 | paste -sd ';' -
  } || true
  return 0
}

# name conclusion event sha url [extra line...]
open_issue() {
  local body extra
  body=$(printf '%s\n' \
    "**$1** finished with \`$2\` on \`main\` (trigger \`$3\`, ${4:0:7})." \
    "" \
    "- Run: $5" \
    "- This issue stays open while the workflow keeps failing and closes itself on the next green run." \
    "- Runbook: docs/runbooks/ops-alerts.md")
  for extra in "${@:6}"; do
    if [ -n "$extra" ]; then body="$body"$'\n'"- $extra"; fi
  done
  gh api -X POST "repos/$REPO/issues" \
    -f title="ops-alert: $1" -f body="$body" -f 'labels[]=ops-alert' >/dev/null
  echo "opened alert for $1"
}

event() {
  : "${WF_NAME:?}" "${CONCLUSION:?}" "${RUN_ID:?}" "${RUN_ATTEMPT:?}" "${RUN_URL:?}"
  local existing count
  existing=$(open_issue_for "$WF_NAME")

  if [ "$CONCLUSION" = success ]; then
    if [ -n "$existing" ]; then close_issue "$existing" "$RUN_URL"; fi
    return 0
  fi

  if [ -z "$existing" ] && [ "$RUN_ATTEMPT" = 1 ] && is_rerun_safe "$WF_NAME" \
     && { [ "$CONCLUSION" = failure ] || [ "$CONCLUSION" = timed_out ]; }; then
    if gh api -X POST "repos/$REPO/actions/runs/$RUN_ID/rerun-failed-jobs" >/dev/null; then
      echo "::notice::$WF_NAME failed on its first attempt; re-ran the failed jobs once instead of alerting."
      return 0
    fi
    echo "::warning::GitHub refused to re-run $WF_NAME; alerting now."
  fi

  local note left=""
  note=$(undeployed_note "$RUN_ID") || note=""
  if [ -n "$note" ]; then left="Not deployed: $note"; fi

  if [ -n "$existing" ]; then
    count=$(gh_read "repos/$REPO/issues/$existing" --jq '.comments')
    gh api -X POST "repos/$REPO/issues/$existing/comments" \
      -f body="Still failing (\`$CONCLUSION\`, trigger \`${RUN_EVENT:-?}\`, ${HEAD_SHA:0:7}): [run]($RUN_URL). Consecutive failure #$((count + 2)).${left:+ $left.}" >/dev/null
    echo "commented on #$existing"
  else
    open_issue "$WF_NAME" "$CONCLUSION" "${RUN_EVENT:-?}" "${HEAD_SHA:-}" "$RUN_URL" "$left"
  fi
}

reconcile() {
  local workflows names=() name id latest conclusion url run_event sha existing line note
  workflows=$(gh_read "repos/$REPO/actions/workflows?per_page=100")
  while IFS= read -r line; do
    [ -n "$line" ] && names+=("$line")
  done < <(watched_workflows)
  if [ "${#names[@]}" -eq 0 ]; then
    echo "::error::found no watched workflows in $WORKFLOW_FILE"
    return 1
  fi

  for name in "${names[@]}"; do
    id=$(jq -r --arg n "$name" '[.workflows[] | select(.name == $n)][0].id // empty' <<<"$workflows")
    if [ -z "$id" ]; then
      echo "::warning::ops-alert watches \"$name\" but no workflow has that name"
      continue
    fi
    # The newest non-PR run on main decides. Still running (or being
    # re-run) → skip; too fresh → the event path owns it; cancelled or
    # skipped → look one further back.
    latest=$(gh_read "repos/$REPO/actions/workflows/$id/runs?branch=main&per_page=20" \
      | jq -c --argjson minage "$RECONCILE_MIN_AGE_S" '
          [.workflow_runs[] | select(.event != "pull_request")] as $r
          | if ($r | length) == 0 or $r[0].status != "completed" then empty
            else ([$r[] | select(.conclusion != "cancelled" and .conclusion != "skipped")][0] // empty)
                 | select((now - (.updated_at | fromdateiso8601)) >= $minage)
            end')
    [ -z "$latest" ] && continue
    conclusion=$(jq -r '.conclusion' <<<"$latest")
    url=$(jq -r '.html_url' <<<"$latest")
    run_event=$(jq -r '.event' <<<"$latest")
    sha=$(jq -r '.head_sha' <<<"$latest")
    existing=$(open_issue_for "$name")
    if [ "$conclusion" = success ]; then
      if [ -n "$existing" ]; then close_issue "$existing" "$url"; fi
    elif [ -z "$existing" ]; then
      note=$(undeployed_note "$(jq -r '.id // empty' <<<"$latest")") || note=""
      open_issue "$name" "$conclusion" "$run_event" "$sha" "$url" \
        "Opened by the 6-hourly reconcile: no event-driven alert was raised for this run." \
        "${note:+Not deployed: $note}"
    fi
  done
}

case "${1:-}" in
  event) event ;;
  reconcile) reconcile ;;
  *) echo "usage: $0 event|reconcile" >&2; exit 2 ;;
esac
