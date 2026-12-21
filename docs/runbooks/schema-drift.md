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
| `fill_observation_country_code()` + trigger `tg_fill_obs_country_code` | present (drift report, 2026-12-21) | schema body; every trigger on `observations` that runs it under another name is dropped, then `fill_observation_country_code_trigger` is created (`BEFORE INSERT OR UPDATE OF location, country_code`) |

- **The rule:** one helper, `public.country_code_at(geography)`, decides the
  country of a point: the smallest system-imported place
  (`created_by IS NULL`) covering it whose code looks like ISO alpha-2.
  `observations.place_id` cannot stand in: it is the smallest place of any
  creator, often user-drawn or country-less. The
  trigger, the backfill and the badge predicate all call it. #867's own
  proposed trigger body read `places.iso_a2` / `geom` / `admin_level`, which
  do not exist, so it was not copied.
- **Constraint and index:** production also had
  `observations_country_code_check` and `idx_obs_country_code` (definitions
  unknown). Every CHECK and index on `observations` that covers
  `country_code` alone and is not exactly the schema's (whatever its name)
  is dropped before the backfill, and the schema's are created after it.
- **Backfill:** runs whenever the schema's CHECK is absent: a fresh install,
  or any apply that finds the trigger or function not yet in schema form
  (first adoption, later drift), which drops the CHECK first, or a drifted
  constraint just dropped. It rewrites only rows whose stored code differs
  from the rule. A routine apply does no per-row work; the trigger keeps
  every write on the rule. The badge predicate does not read the stored
  column: it applies the rule live, as one set-based join, so imports and
  corrections count at once (a SQL test asserts both agree).
- **Reconverge after importing places** (older rows keep the code they were
  written with): `ALTER TABLE public.observations DROP CONSTRAINT
  observations_country_code_check;` then run db-apply; the backfill recodes
  every row and the CHECK is recreated.
- **Trigger convergence:** every other user trigger on `observations` that
  runs `fill_observation_country_code()` is dropped. A trigger running
  another function that also assigns `NEW.country_code` is *not* dropped (it
  may do more than that): db-apply logs a WARNING naming it and
  `db-sentinel.sql` fails; while it exists the backfill and the CHECK are
  skipped. To clear it, read its function
  (`SELECT pg_get_functiondef('<fn>'::regprocedure)`), adopt anything else
  it does into the schema, then `DROP TRIGGER <name> ON public.observations`.
- **What the drift broke:** #1308's `CREATE OR REPLACE` of the badge
  predicate could not remove the hand-made version's parameter default, so
  db-apply run 50723094138 stopped there until #1311.

### #766 leftovers and other out-of-band objects: resolved by archiving

**Status: resolved by archiving (owner approved 2026-12-21).** The drift
report found objects in production that the file does not define, with no
references: the tables `cascade_config` and `taxon_pair_disambiguations`, the
functions `nearby_similar_species` (an orphan of #766, SECURITY DEFINER,
callable by anon until #1314) and `jsonb_to_geography`, and two duplicate
indexes on `places` (`places_geo_idx`, `places_slug_idx`).

- **Archived, not dropped.** The tables and functions move to the private
  `archive` schema (not exposed by PostgREST; no client privileges on the
  schema or on anything in it). Their data, indexes, constraints and
  policies move with them. They can be dropped after 2027-03-31.
- **Safety.** The move aborts, changing nothing, if anything outside the
  leftovers still references them: a view, a `public` function body, a
  pg_cron command, a trigger, column default, policy, constraint, foreign
  key, a use of a leftover table's row type, or another table's default on a
  sequence a leftover owns. It is skipped with a warning, changing nothing,
  if the applying role does not own every leftover or if any of their names
  already exists in `archive`. A leftover still in public gets no client
  privileges either way.
- **Duplicate indexes** are dropped only when provably duplicates:
  `places_geo_idx` when its definition equals `idx_places_geometry`'s, and
  `places_slug_idx` when it is a plain non-unique btree on `(slug)` and a
  unique index on `(slug)` exists. Otherwise they are kept with a warning.
- **Sentinel.** `db-sentinel.sql` fails while any of the six is in public.

**Restoring one** (as the database owner, e.g. in the SQL editor), then
re-granting what it needs:

```sql
ALTER TABLE archive.cascade_config SET SCHEMA public;
ALTER FUNCTION archive.jsonb_to_geography(jsonb) SET SCHEMA public;
```

A restored object is drift again: add it to `supabase-schema.sql` (and
remove the sentinel check), or the next db-apply archives it again.

## Guards

- `db-validate.yml` → "Simulate production drift": recreates the #867
  objects between the two schema applies (the trigger under both candidate
  names, with #867's broken body), so the second pass must apply over them
  as production does; "Drift converged" then asserts one canonical trigger
  and the schema's function body. Add any newly found drift there.
- `db-validate.yml` → "Leftovers archived (#766)" and "Archive and index
  safety cases": the leftovers end in `archive` with no client privileges;
  a still-referenced leftover aborts the apply with nothing moved; a
  same-named index with another definition is kept with a warning.
- `scripts/db-sentinel.sql` checks for the last objects in the file
  (`refresh_materialized_view_safely`, the badge predicate *without* a
  parameter default, and `fill_observation_country_code_trigger`), so a
  db-apply that stops partway fails its sentinel step instead of looking
  applied.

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
