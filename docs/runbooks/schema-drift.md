# Schema drift: production objects not in `supabase-schema.sql`

`supabase-schema.sql` is meant to be the whole truth: `db-apply` replays it
on every schema change. Anything created in production by hand and never
committed is drift. Drift breaks that model in two ways: a later
`CREATE OR REPLACE` can fail against the hand-made object, and nothing
reviews or tests the object.

## Known drift

### #867 Globetrotter migration (May 2026, applied by hand)

The #867 CHANGELOG entry describes objects that were never committed. Probes
against production (2026-12-21) confirm the first two:

| Object | In production | In the schema file |
|---|---|---|
| `observations.country_code` | yes (anon gets 42501, not 42703) | no |
| `badge_eligible_country_diversity(integer)` with a parameter DEFAULT | yes, until the post-#1308 hotfix drops and recreates it | ours, no default |
| `fill_observation_country_code()` + its BEFORE INSERT/UPDATE trigger on `observations` | probably | no |

- **What it broke:** #1308 defined `badge_eligible_country_diversity` with
  `CREATE OR REPLACE`. Postgres cannot remove a parameter default that way
  ("cannot remove parameter defaults from existing function"), so db-apply
  run 50723094138 stopped there. Everything after that statement was
  missing until the hotfix, which drops the function before creating it.
- **Still open:** the column and the trigger, which are not touched yet.
  Either commit them to the schema (with the trigger's real body, read from
  production) or drop them. That is the owner's decision.

## Guards

- `db-validate.yml` → "Simulate production drift": recreates the #867
  objects between the two schema applies, so the second pass must apply
  over them as production does. Add any newly found drift there.
- `scripts/db-sentinel.sql` checks for the last objects in the file
  (`refresh_materialized_view_safely`, and the badge predicate *without* a
  parameter default), so a db-apply that stops partway fails its sentinel
  step instead of looking applied.

## Finding drift automatically

`schema-drift-report.yml` runs every Monday at 08:47 UTC, and can be run by hand
(`gh workflow run schema-drift-report.yml`). It fingerprints production
(read-only) and a fresh apply of the schema file with
`scripts/sql/schema-fingerprint.sql`, and lists kinds and names in three
groups: only in production, only in the schema file, different. Drift not
explained in `infra/schema-drift-allowlist.txt` fails the run, which opens
an ops-alert issue. The weekly maintainer digest shows the last result.

## Finding drift

Compare production's catalog with a fresh apply of the file:

```sql
-- functions in public
SELECT p.proname, pg_get_function_identity_arguments(p.oid), p.pronargdefaults
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public' ORDER BY 1, 2;

-- triggers on user tables
SELECT tgrelid::regclass, tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2;
```

Run both against production and against a database built from the file;
diff the results.
