-- ops-heartbeat: active daily-or-faster pg_cron jobs with no run in 26 h.
--
-- cron-schedules.sql unschedules and reschedules every job on each apply,
-- which gives it a new jobid; its run history stays under the old jobid.
-- Matching runs by jobid OR by the exact command text (#1237) still broke
-- whenever an apply also edited the command: on 2026-12-20 #1239 added
-- timeout_milliseconds to every call, and every daily job looked never-run
-- until its first run under the new text (plantnet-quota-daily and
-- streak-push-nightly for most of a day).
--
-- So a run matches its job by jobid, or by a target key: the URL the
-- command posts to (net.http_post(url := '...')), else the command with
-- whitespace collapsed. Changing headers or timeouts keeps the history;
-- pointing a job at another function or statement does not, which is right.
--
-- Output, one line per stalled job: name, schedule, last matched run's start
-- (UTC) and status, or "never". Times and statuses only.
WITH runs AS (
  SELECT jobid,
         coalesce(substring(command from $re$url\s*:=\s*'([^']+)'$re$),
                  btrim(regexp_replace(command, '\s+', ' ', 'g'))) AS target,
         start_time,
         status
  FROM cron.job_run_details
),
jobs AS (
  SELECT jobid, jobname, schedule,
         coalesce(substring(command from $re$url\s*:=\s*'([^']+)'$re$),
                  btrim(regexp_replace(command, '\s+', ' ', 'g'))) AS target
  FROM cron.job
  WHERE active
    AND split_part(schedule, ' ', 3) = '*'
    AND split_part(schedule, ' ', 4) = '*'
    AND split_part(schedule, ' ', 5) = '*'
)
SELECT j.jobname || '  [' || j.schedule || ']  last run: ' ||
       coalesce(to_char(lr.start_time AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC ' || lr.status, 'never')
FROM jobs j
LEFT JOIN LATERAL (
  SELECT r.start_time, r.status FROM runs r
  WHERE r.jobid = j.jobid OR r.target = j.target
  ORDER BY r.start_time DESC
  LIMIT 1) lr ON true
WHERE coalesce(lr.start_time, '-infinity') < now() - interval '26 hours'
ORDER BY j.jobname;
