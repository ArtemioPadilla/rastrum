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

## The cap

A bad run (a clock far in the future, a limit typed wrong) would empty a
table. So one run deletes at most `retention_max_rows()` rows from a table
(100 000; far above a night's worth at this database's size). A table that
would lose more loses nothing; the others are swept as usual, and the job's
heartbeat lists the table under `held`.

## Heartbeat

The job writes `job_heartbeats` row `retention-sweep-nightly` on every run:
`detail` holds, per table, the rows past the limit (`older`) and deleted
(`deleted`), the tables `held` and `max_rows`. Counts and names only.

`ops-heartbeat` reports the job (`scripts/sql/heartbeat-stale-artefacts.sql`)
when the row is older than 26 hours or when `held` is not empty.

## When a table is held

1. Run the dry run (`Retention dry run` workflow, manual): it prints, per
   table, the limit and the rows past it, without deleting.
2. If the count is wrong (a clock, a wrong limit), fix the cause; the next
   run deletes nothing from that table until the count is back under the cap.
3. If the count is right (a first run after a long pause, a burst of
   records), the owner decides. With their yes, raise the cap for one
   session and run the job once:
   `SET rastrum.retention_max_rows = <count + margin>; SELECT public.retention_sweep_nightly();`
   Note what you did in the ops-alert issue.

## Pausing it

```sql
SELECT cron.unschedule('retention-sweep-nightly');
```

The next `db-apply` of `cron-schedules.sql` schedules it again; to keep it
off, remove it there.

## Tests

- `tests/sql/retention.sql` (db-validate): a row one day inside each limit
  stays and one day past goes; member content is never touched; the cap
  holds a table back and the heartbeat shows it.
- `tests/unit/retention-sweep-callers.test.ts`: the nightly function is the
  only caller that deletes, and only pg_cron schedules it.
- `tests/sql/heartbeat-stale-artefacts-fixture.sql`: a held table is
  reported.
