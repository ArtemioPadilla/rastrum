# Schema drift: production objects not in `supabase-schema.sql`

`supabase-schema.sql` is meant to be the whole truth: `db-apply` replays it
on every schema change. Anything created in production by hand and never
committed is drift. Drift breaks that model in two ways: a later
`CREATE OR REPLACE` can fail against the hand-made object, and nothing
reviews or tests the object.

## Known drift

### #867 Globetrotter migration (May 2026, applied by hand): resolved by adoption

**Status: resolved by adoption (owner decision 2026-12-21).** The schema now
defines everything #867 left in production, so a replay converges it.

| Object | Production before | Schema now |
|---|---|---|
| `observations.country_code` | present (anon 42501: not in the column grant) | `ADD COLUMN IF NOT EXISTS`; deliberately left out of the anon/authenticated column grant (derived from the precise location) |
| `badge_eligible_country_diversity(integer)` | hand-made, parameter DEFAULT | dropped when it cannot be replaced in place (#1311), then the schema's version |
| `fill_observation_country_code()` + trigger | probably present, name unknown | schema body; every trigger on `observations` that runs it under another name is dropped, then `fill_observation_country_code_trigger` is created (`BEFORE INSERT OR UPDATE OF location, country_code`) |

- **The rule:** one helper, `public.country_code_at(geography)`, decides the
  country of a point: the smallest system-imported place
  (`created_by IS NULL`) covering it whose code looks like ISO alpha-2.
  `observations.place_id` cannot stand in: it is the smallest place of any
  creator, often user-drawn or country-less. The
  trigger, the backfill and the badge predicate all call it. #867's own
  proposed trigger body read `places.iso_a2` / `geom` / `admin_level`, which
  do not exist, so it was not copied.
- **Backfill:** each apply rewrites only rows whose stored code differs from
  the rule: rows with no code yet, codes from production's earlier trigger,
  and codes gone stale because a place was imported, recoded or removed
  (idempotent; a no-op on rerun).
- **Trigger convergence:** every other user trigger on `observations` that
  runs `fill_observation_country_code()` is dropped. A trigger running
  another function that also assigns `NEW.country_code` is *not* dropped (it
  may do more than that): db-apply logs a WARNING naming it and
  `db-sentinel.sql` fails. To clear it, read its function
  (`SELECT pg_get_functiondef('<fn>'::regprocedure)`), adopt anything else
  it does into the schema, then `DROP TRIGGER <name> ON public.observations`.
- **What the drift broke:** #1308's `CREATE OR REPLACE` of the badge
  predicate could not remove the hand-made version's parameter default, so
  db-apply run 50723094138 stopped there until #1311.

## Guards

- `db-validate.yml` → "Simulate production drift": recreates the #867
  objects between the two schema applies (the trigger under both candidate
  names, with #867's broken body), so the second pass must apply over them
  as production does; "Drift converged" then asserts one canonical trigger
  and the schema's function body. Add any newly found drift there.
- `scripts/db-sentinel.sql` checks for the last objects in the file
  (`refresh_materialized_view_safely`, the badge predicate *without* a
  parameter default, and `fill_observation_country_code_trigger`), so a
  db-apply that stops partway fails its sentinel step instead of looking
  applied.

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
