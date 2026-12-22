# Environment enrichment (moon + weather)

`enrich-environment` fills an observation's moon phase and illumination
(computed locally) and its daily weather: `precipitation_24h_mm`,
`temp_celsius` and `post_rain_flag`, from Open-Meteo. It runs in two ways.

| Path | Caller | Auth |
|---|---|---|
| One observation | the sync engine, after an observation upserts | user JWT; the user must own the observation |
| Nightly batch | pg_cron `enrich-environment-nightly`, 02:47 UTC, body `{"batch":true}` | `X-Cron-Secret` only |

The gateway does not verify JWTs for this function (`verify_jwt = false`,
`OTHER_NO_JWT` in `deploy-functions.yml`), so pg_cron's call reaches it.
The handler checks both kinds of caller itself.

## The batch

- **Queue:** `environment_backfill_queue(50)`. It lists synced observations
  with a location and no moon data or no weather, least-tried first, then
  oldest observed first.
- **Weather:** one Open-Meteo request per (coarse cell, UTC date). The cell
  is `coarsePoint()` (0.2°), so the precise point never leaves Rastrum. Dates
  less than 7 days old go to the forecast API; older ones go to the archive.
- **Attempts:** every row tried gets a row in
  `environment_enrichment_attempts` with `attempts` and `last_outcome`
  (`ok`, `no_weather`, `weather_failed`, `weather_outage`,
  `location_unreadable`, `update_failed`). A row leaves the queue once it has
  both values, or after 5 attempts. These are not counted against a row: a
  failed database write, or an outage (5xx, 429, timeout) that hit every
  request in the run. An outage that hit only some requests is counted, so
  a cell or date the service always fails on can't hold the queue. A
  material edit (the place moved over 1 km, or the date over 24 h) after
  the last attempt starts the count again.
- **Time:** requests run one at a time under an 80 s budget. The run stops
  asking after 3 outages in a row (`weather_not_asked`), so it can still
  record its results and answer within pg_cron's 120 s.
- **Outcome:** a 200 response lists counts (`processed`, `weather_requests`,
  `weather_filled`, `no_weather`, …). The run answers **502** when
  Open-Meteo is down or a write failed. The 6-hourly ops heartbeat alerts on
  that, and a `function_errors` row names the cause.

- **Run mark:** a batch run that did its work upserts the day's
  `api_usage` row with `provider = 'open-meteo-enrich'` (`used` = weather
  requests, `raw` = the counts). An empty queue counts as done. A failed
  queue read, an outage or a failed write leaves no mark. The ops
  heartbeat (`scripts/sql/heartbeat-stale-artefacts.sql`) reports
  `enrich-environment-nightly` when the row is more than 30 hours old: the
  job didn't run, or kept failing. A failed mark write makes the run 502
  (`run_mark_failed`). The console's API-quota view leaves this row out.

To see what is stuck:

```sql
SELECT last_outcome, count(*), max(attempts)
  FROM public.environment_enrichment_attempts GROUP BY 1;
```

To retry rows that ran out of attempts after a fix, reset them:
`UPDATE public.environment_enrichment_attempts SET attempts = 0 WHERE …`.

## Licence

Open-Meteo data is CC BY 4.0, and the archive also asks for "Generated
using Copernicus Climate Change Service information". The weather values
are not displayed anywhere today: not on the observation page, in the API,
in MCP or in the DwC export. Any surface that starts showing them must show
the credit next to them ("Weather data by Open-Meteo.com", linked), and
`tests/unit/open-meteo-credit.test.ts` fails until it does. The free tier is
for non-commercial use.
