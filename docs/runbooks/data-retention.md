# Data retention

Records that are not member content are deleted once they reach their
limit, every night at 03:39 UTC, by the pg_cron job
`retention-sweep-nightly`. It runs `public.retention_sweep_nightly()`,
which calls `public.retention_sweep(true)` (the only caller that deletes)
and records what it did in `job_heartbeats`.

Member content is never in scope: observations, photos (`media_files`),
identifications and comments stay until their owner deletes them. The
members' privacy page says the same (`/en/privacy/#retention`,
`/es/privacidad/#retention`).

## Limits

| Table | Kept for | Kept longer |
|---|---|---|
| `rate_limit_buckets` | 30 days (`updated_at`) | |
| `surprise_events` | 30 days (`shown_at`) | |
| `function_errors` | 90 days (`created_at`) | not yet acknowledged |
| `admin_anomalies` | 90 days (`created_at`) | not yet acknowledged |
| `admin_webhook_deliveries` | 90 days (`attempted_at`) | |
| `gc_orphan_media_log` | 90 days (`run_at`) | |
| `api_usage` | 90 days (`date`) | |
| `activity_events` | 1 year (`created_at`) | |
| `ai_usage` | 13 months, in whole UTC months; the month's totals in `ai_usage_monthly` are rewritten from the rows first and kept | |
| `admin_audit` | 2 years (`created_at`) | rows an executed two-person proposal points to; `taxon_conservation_set` rows |

Not swept, on purpose, with the reasons, in the comment above
`retention_sweep()` in `docs/specs/infra/supabase-schema.sql`:
`karma_events`, `dwc_export_log`, `notifications` (its own job prunes
it), `ai_usage_monthly`, `pool_usage_daily`, `pool_user_usage`.

Changing a limit is a schema change to the `VALUES` list in
`retention_sweep()`, the table above, the privacy page (EN/ES) and
`tests/sql/retention.sql`.

## The guard

A bad run (a clock far in the future, a limit typed wrong) would empty a
table. So a run holds a table back, deleting nothing from it, when:

- more than 100 of its rows are more than 7 days past their limit, and those
  are more than a quarter of the table's rows; or
- it would delete more than `retention_max_rows()` rows (100 000), whatever
  their age.

A nightly run never leaves rows a week past their limit, so a burst that
reaches its limit together (one incident's hundreds of errors) is swept the
night it expires, with no upkeep. Many rows a week past their limit mean a
wrong clock, a wrong limit, or a long pause. `ai_usage` goes in whole
months: there it counts rows more than one month and 7 days past the month
boundary, so a normal month change is swept.

The other tables are swept as usual; the held one is listed under `held` in
the heartbeat, with `deleted` null.

## Heartbeat

The job writes `job_heartbeats` row `retention-sweep-nightly` on every run:
`detail` holds, per table, the rows past the limit (`older`) and deleted
(`deleted`), the tables `held` and `max_rows`. Counts and names only.

`ops-heartbeat` reports the job (`scripts/sql/heartbeat-stale-artefacts.sql`)
when the row is older than 26 hours or when `held` is not empty.

## When a table is held

1. Run the dry run (`Retention dry run` workflow, manual): it prints, per
   table, the limit and the rows past it, without deleting.
2. If the count is wrong (a clock, a wrong limit), fix the cause. Until
   then every run holds the table again and the heartbeat stays red.
3. If the count is right, the cause is a long pause: after more than a
   week without a run, a short-limit table can legitimately have more than a
   quarter of its rows a week past their limit. The table stays held, and
   the heartbeat red, until it is released. The owner decides. With their
   yes, release that table for one session and run the job once:

   ```sql
   SET rastrum.retention_release = 'rate_limit_buckets';  -- comma-separated table names
   SELECT public.retention_sweep_nightly();
   ```

   A release lifts only the week-past rule; the 100 000 ceiling still holds.
   If the count is over that too, also raise it for the same session
   (`SET rastrum.retention_max_rows = <count + margin>;`). The setting ends
   with the session; nothing is stored. Note what you did in the
   ops-alert issue. The next nightly run writes a clean heartbeat.

## Pausing it

```sql
SELECT cron.unschedule('retention-sweep-nightly');
```

The next `db-apply` of `cron-schedules.sql` schedules it again; to keep it
off, remove it there.

## Tests

- `tests/sql/retention.sql` (db-validate): the approved limits; a row one
  day inside each limit stays and one day past goes; member content is
  never touched; a small table where every row is a week past its limit is
  held, 100 such rows or a large table with 15 % of them are swept; a burst
  of 600 errors in a 1 400-row table is swept the night it expires and held
  when found 8 days late; a normal month change in `ai_usage` is swept, a
  month found more than a month and 7 days late is held; a release lifts
  the week-past rule but not the ceiling; the heartbeat shows a held
  table.
- `tests/unit/retention-sweep-callers.test.ts`: the nightly function is the
  only caller that deletes, and only pg_cron schedules it.
- `tests/sql/heartbeat-stale-artefacts-fixture.sql`: a held table is
  reported.
