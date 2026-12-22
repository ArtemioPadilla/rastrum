#!/usr/bin/env bash
# Print the commit the last complete, successful deploy on main was built
# from, so a deploy can diff against it instead of against the push's
# `before`. Diffing against `before` let a later green run cover a failed
# one: what the failed run should have shipped was never shipped.
#
#   deploy-base.sh <workflow file> <run-name regex> <head sha>
#
# Newest by run_started_at, not created_at: a re-run of an old deploy ships
# old code, so it is the newest state of production and the next diff must
# start from it.
#
# A run counts when it succeeded on main, its run-name (display_title)
# matches the regex (deploys of a single function don't), and its commit is
# an ancestor of <head sha>. Prints nothing when there is no such run (the
# first run after this change, an API error, a rewritten history): the
# caller then deploys everything, which is idempotent.
#
# Needs gh (GH_TOKEN), jq, git with full history. REPO=owner/name.
# Driven against a fake gh in tests/unit/deploy-base.test.ts.
set -uo pipefail

: "${REPO:?REPO=owner/name is required}"
workflow=${1:?workflow file}
pattern=${2:?run-name regex}
head=${3:?head sha}

runs=$(gh api "repos/$REPO/actions/workflows/$workflow/runs?branch=main&status=success&per_page=100" 2>/dev/null) || {
  echo "::warning::could not list $workflow runs; deploying everything" >&2
  exit 0
}

candidates=$(jq -r --arg p "$pattern" '
  [.workflow_runs[]? | select(.conclusion == "success" and (.display_title | test($p)))]
  | sort_by(.run_started_at // .created_at) | reverse | .[].head_sha' <<<"$runs" 2>/dev/null) || {
  echo "::warning::unreadable run list for $workflow; deploying everything" >&2
  exit 0
}

for sha in $candidates; do
  if git merge-base --is-ancestor "$sha" "$head" 2>/dev/null; then
    echo "$sha"
    exit 0
  fi
done
exit 0
