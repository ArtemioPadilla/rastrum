# Seeds: reference rows in `docs/specs/infra/`

Some tables hold rows the code expects to exist: the badge catalogue and
the curated field marks for the "Why this species?" panel. Their rows live
in seed files next to the schema:

| Seed | File | Table it fills |
|---|---|---|
| `badges` | [`seed-badges.sql`](../specs/infra/seed-badges.sql) | `badges` (see [`badges.md`](badges.md)) |
| `taxon-traits` | [`taxon-traits-seed.sql`](../specs/infra/taxon-traits-seed.sql) | `taxon_traits_curated`, then `taxon_traits` |

`scripts/check-seed.sh` holds this list (`--names`); both database
workflows loop over it.

## How a seed reaches production

- **On merge.** `db-apply.yml` applies every seed after the schema, cron
  and backfills whenever a seed file or `supabase-schema.sql` changed since
  the last successful apply, and on every manual dispatch. An error fails
  the job, and the failure report names the seeds.
- **Then it checks.** `check-seed.sh <seed> <db-url>` reads the keys from
  the seed file itself and fails if any is missing from the database. Rows
  in the database the file does not list are reported, not failed. It
  prints counts and keys only.
- **Before merge.** `db-validate.yml` applies every seed twice on the
  throwaway database, runs the check with `--exact` (the table must hold
  exactly the file's keys), then `tests/sql/seeds.sql`.

Check production without applying anything:

```bash
for s in $(bash scripts/check-seed.sh --names); do bash scripts/check-seed.sh "$s" "$SUPABASE_DB_URL"; done
```

## Adding a seed

1. Write the file under `docs/specs/infra/` (name it `*seed*.sql`):
   idempotent, one `INSERT … VALUES` list with one row per line start,
   then `ON CONFLICT`.
2. Add a case to `check-seed.sh`: the file, a `sed -E` expression that
   prints each row's key, a pattern each row has once, the table and its key
   expression.
3. Add the file to `db-apply.yml`'s `paths:` and to the `seed=true` pattern
   in its change detection. `tests/unit/seeds-applied.test.ts` fails until
   every `*seed*.sql` file is listed and wired.

## Taxon traits

The marks are curated by scientific name, but `taxon_traits` is keyed by
`taxa.id`, and the cascade creates `taxa` rows lazily, so a species often
has no row yet when the seed runs. So:

- the seed writes `taxon_traits_curated` (by name; server-only, RLS on, no
  policy) and ends with `SELECT public.link_curated_taxon_traits();`, which
  copies every entry whose taxon exists into `taxon_traits`;
- `taxa_link_curated_traits_trigger` (after insert, or update of
  `scientific_name`, on `taxa`) links a taxon the moment its row appears.
  There is no window to wait out and no nightly job;
- a `taxon_traits` row an expert edited (`updated_by` set) is never
  overwritten or removed by the seed;
- the seed runs as one transaction. A row removed from the file leaves
  `taxon_traits_curated`, and the copy it made in `taxon_traits` goes too
  (unless an expert edited it);
- to stop marks showing for one species without touching the file, set that
  `taxon_traits` row's `trait_marks` to `'{}'` with `updated_by` set: the
  panel treats an empty list as no marks and the seed leaves the row alone.
  Deleting the row instead lets the next apply restore it;
- the check for this seed also fails if a curated entry has a `taxa` row but
  no `taxon_traits` row.

**Sources.** Every row links its species' Naturalista page
(`https://www.naturalista.mx/taxa/<id>`, the same ids as iNaturalist). Before
merging a change to the rows or links, check that each id names the row's
species (needs the network, so not in CI):

```bash
node scripts/check-traits-sources.mjs
```

It exits 1 on any id whose taxon name differs from the row's
`scientific_name`, and lists links of any other kind for a check by hand.
Each mark should be supported by that page, Wikipedia or EncicloVida.

The panel (`WhyThisSpecies.astro`) finds the taxon by scientific name. With
marks it lists them and links the source; without them, or when the taxon
or the read is missing, it says "No curated field marks for this species
yet." / "Aún no hay rasgos curados para esta especie."
