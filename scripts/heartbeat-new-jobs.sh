#!/usr/bin/env bash
# Filters the ops-heartbeat stalled-jobs report (scripts/sql/heartbeat-stalled-jobs.sql)
# on stdin: a daily-or-faster job that has never run is late only once it
# has been scheduled for 26 h (it fires within 24 h, plus 2 h of margin).
# Before that it is new, not stalled, and is printed as a notice instead.
#
# "Scheduled since" comes from git, not the database: cron.job has no
# creation time, and db-apply re-creates every job (new jobid) on each
# apply. It is the oldest commit that put the job's quoted name into
# cron-schedules.sql or supabase-schema.sql; db-apply applies those on the
# push to main. A job not found in either file counts as old, and so does
# a job removed and later re-added: both err towards reporting. So does a
# job whose db-apply failed and was applied by a later push: it is dated
# from the first commit and may be reported early, never late.
#
# Cost: one pickaxe search per never-run job; all 38 jobs at once took
# 12.5 s on the full history (1,346 commits) in December 2026.
#
# A shallow clone would make old jobs look new, so it is refused.
#
# HEARTBEAT_NOW (epoch seconds) overrides the clock, for tests.
set -euo pipefail

if [ "$(git rev-parse --is-shallow-repository)" != "false" ]; then
  echo "heartbeat-new-jobs: needs full history (actions/checkout fetch-depth: 0)" >&2
  exit 2
fi

now=${HEARTBEAT_NOW:-$(date -u +%s)}
grace=$((26 * 3600))
files=(docs/specs/infra/cron-schedules.sql docs/specs/infra/supabase-schema.sql)

while IFS= read -r line || [ -n "$line" ]; do
  [ -n "$line" ] || continue
  if [[ "$line" == *'last run: none in 14 d' ]]; then
    name=${line%% *}
    since=$(git log --format=%ct -S"'$name'" -- "${files[@]}" | tail -n 1)
    if [ -n "$since" ] && [ $((now - since)) -lt "$grace" ]; then
      echo "::notice::$name is new (scheduled $(date -u -d "@$since" '+%Y-%m-%d %H:%M') UTC) and has not run yet" >&2
      continue
    fi
  fi
  printf '%s\n' "$line"
done
