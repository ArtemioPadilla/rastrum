# Sensitive species: automatic location levels

Observations of species at risk get a coarsened public point without anyone
asking for it. This runbook covers where the levels come from, how they
reach observations and how to update the list.

## What the public sees

| Rule | Level | Public point |
|---|---|---|
| NOM-059 **E** (probably extinct in the wild) | `full` | none: the observation is not publicly readable |
| NOM-059 **P** (endangered) or **A** (threatened) | `0.2deg` | snapped to a 0.2° grid (~22 km) |
| NOM-059 **Pr** (subject to special protection) | `0.1deg` | snapped to a 0.1° grid (~11 km) |
| CITES Appendix I | `0.2deg` | 0.2° grid |
| IUCN CR, EN or VU | `0.2deg` | 0.2° grid |
| Family Cactaceae or Orchidaceae, listed or not | `0.2deg` | 0.2° grid |

The strictest rule that applies wins. The mapping is one SQL function,
`public.taxon_obscure_level_for(nom059, cites, iucn, family)`, and nothing
else encodes it.

An observer can also pick a level for an observation of their own (on the
observation page: *Manage your observation* → *Details* → *Location
privacy*). It is stored as `observations.obscure_level_requested`; the
observation's `obscure_level` is the stricter of that and its taxon's
level (`observation_location_privacy()`), so a request can tighten a
sensitive species' level but never loosen it. The admin console's
*Obscure* action writes the requested level the same way.

## How a level reaches an observation

1. **`taxa`**: `taxa_conservation_privacy_trigger` (BEFORE INSERT or UPDATE of
   the name, GBIF key, status columns, family or level) raises
   `nom059_status` to the listed category and `obscure_level` to the derived
   level when they are stricter. It never lowers either.
2. **`observations`**: `taxa_obscure_level_cascade_trigger` (AFTER UPDATE,
   when the level changed) re-runs `observation_location_privacy()` on every
   observation of the taxon, which recomputes the level, the public point,
   the place and the project link.
3. **New observations** carry their taxon from the first write: the PWA
   (`src/lib/sync.ts`), `/api/observe` and the MCP `submit_observation`
   tool look the name up in `taxa` before the insert and send
   `primary_taxon_id` with the row. A failed lookup fails the write (the
   PWA retries on its next sync); an unknown name is inserted without a
   taxon. When a listed name has no `taxa` row yet,
   `sync_primary_identification()` creates one as the identification
   arrives, so the level applies then. Until that identification is written
   the observation has no taxon and keeps the level its observer asked for:
   in the PWA that is the next request of the same sync; if it fails, it is
   when the server identification runs. A cactus or orchid needs a `taxa`
   row with its family for the family rule to apply.

Nothing loosens a level automatically: not the triggers, not the backfill,
not the monthly IUCN refresh. If a species leaves the list or its category
drops, the stored level stays until an operator lowers it by hand in SQL
(`UPDATE public.taxa SET obscure_level = '…' WHERE id = '…'`; the trigger
still keeps it at least as strict as the mapping gives), and the new level
then carries down to its observations. There is no console action for it.

## The NOM-059 list

- **Source:** *MODIFICACIÓN del Anexo Normativo III, Lista de especies en
  riesgo de la Norma Oficial Mexicana NOM-059-SEMARNAT-2010*, Diario Oficial
  de la Federación, 14/11/2019 (DOF codigo 5578808):
  <https://dof.gob.mx/nota_detalle.php?codigo=5578808&fecha=14/11/2019>
- **Licence:** an official text of the Mexican federal government,
  published in the DOF; public.
- **In force until:** NOM-059-SEMARNAT-2026 (DOF 21/12/2026, codigo 5808289)
  takes effect 180 days after publication, on 2027-06-19, and replaces the
  2010 norm and its 2019 list. Its own list applies from that date until
  SEMARNAT publishes one by agreement. Both lists are loaded; see *Two
  lists by date* below.
- **The 2026 list:**
  `docs/specs/infra/reference/nom059-2026.csv`, generated from the DOF page
  by `scripts/nom059-from-dof.py` (`python3 -I`, standard library; GBIF
  answers cached in a JSON file so a second run is offline). 2,759 listings
  (Pr 1,170, A 943, P 599, E 47). Its header records the source, the page
  hash, both dates and the one-day doubt about 2027-06-19 (Transitorio
  PRIMERO).
- **What changed, for a person to review:**
  `docs/specs/infra/reference/nom059-2019-to-2026.md`, from
  `npx --yes tsx scripts/compare-nom059.ts`. It sorts every listing into
  one group: same name (unchanged, up, down), confirmed rename (and
  through what), real addition, real removal, or not sure. The sums at the
  top add up to both totals. `tests/unit/nom059-2026.test.ts` fails when
  the file is out of date.
- **File:** `docs/specs/infra/reference/nom059-anexo-iii-2019.csv`, with its
  provenance in the header lines. Columns `group`…`synonyms` are as
  published; the source groups all plants under one heading, so their
  `subgroup` is empty.
- **Rows:** 2,675 listings (Pr 1,183, A 910, P 534, E 48). Three rows of
  the source are left out because their category cell is blank in the
  published table (*Cupressus guadalupensis*, *Geonoma interrupta* subsp.
  *magnifica*, *Conocarpus erectus*); they are not invented.
- **`match_name`:** the name used for matching. It equals the published name
  except where the DOF HTML carries conversion damage (a word broken across
  a line, e.g. *Pseudomitrocereu s*), a subgenus in parentheses, a stray
  letter, a capitalised epithet or an accent; each correction was checked
  against GBIF. It is empty for listings limited to some populations
  (e.g. one island or one state): a name cannot tell those populations
  apart, so they match nothing automatically and are left to an admin.
- **`gbif_key` / `gbif_accepted_name`:** an exact, strict match against the
  GBIF Backbone Taxonomy (GBIF Secretariat, CC BY 4.0,
  <https://doi.org/10.15468/39omei>), read 2026-12-22. `gbif_key` is the
  accepted usage key, kept only when its rank equals the listing's;
  `gbif_accepted_name` is filled when GBIF accepts a different name, so a
  taxon named the GBIF way still matches. Only transfers to another genus
  with the same epithet are kept (119 rows): when GBIF merges a listed name
  into a species with another epithet (118 rows, e.g. a listed morel into
  the common one), following GBIF would make the whole merged species
  sensitive, so those keep their published names only.

### Matching

`public.nom059_species` holds one row per listing. A taxon matches a listing
when `taxon_name_key()` of its `scientific_name` or `canonical_name` equals
the key of the published name, a published synonym or the GBIF accepted
name, or when its `gbif_taxon_key` equals the listing's `gbif_key`. Keys
keep the rank: a subspecies listing (`canis lupus baileyi`) does not match
the species (`canis lupus`), because many common species have one listed
subspecies.

### Two lists by date

`public.nom059_sources` holds one row per list with the days it is in
force (Mexico City dates): `dof-2019-11-14` until 2027-06-18,
`dof-2026-12-21` from 2027-06-19. The start date follows Transitorio
PRIMERO (180 calendar days after 2026-12-21); counting the day of
publication it could be 2027-06-20, and the CSV header says so.
`src/lib/nom059-list.ts` holds the same dates for the static pages, and
`tests/unit/nom059-by-date.test.ts` fails when the two disagree.

- **The category shown** (`taxa.nom059_status`, species pages, FAQ and
  privacy texts) is the one of the list in force that day
  (`nom059_category_for`).
- **The hidden level** is the stricter of the list in force and the
  upcoming list (`nom059_category_upcoming`), so a species the 2026 list
  adds or moves up is hidden from now, not from the date.
- **A person's choice is kept:** an observation's level is the strictest
  of what its observer asked for and its taxon's level.
- **Nothing is un-hidden.** Levels only go up. When a list ends,
  `nom059_apply_lists()` lowers only the status that came from it (a
  status equal to the ended list's category and stricter than the new
  list) and leaves the level alone. A status set by hand stays: one
  stricter than the ended list's, and one an admin last set with the
  console's conservation toggle (`nom059_status_set_by_hand` reads the
  `taxon_conservation_set` audit rows). A status changed by hand some other
  way (SQL, no audit row) cannot be told apart from the list's and is
  lowered with it.
- **Daily job:** pg_cron `nom059-lists-daily` (06:13 UTC, 00:13 in Mexico
  City) runs `nom059_apply_lists()`, which raises taxa the lists now
  cover, carries levels to their observations (public ones included),
  writes the heartbeat `nom059-lists-daily` and returns
  `{raised, lowered, today}`. The same function runs at every schema
  apply. The heartbeat is flagged when older than 26 hours.
- **What could be un-hidden:** `public.nom059_unhide_candidates`
  (service_role only) lists taxa whose level is stricter than the rules
  give now. Nobody acts on it automatically; un-hiding is an owner
  decision, taken after 2027-06-19.
- **Static pages** take their text and category from the list in force
  at build time, so they switch at the first build on or after
  2027-06-19 (the weekly rebuild, or a manual deploy). The database
  switches the same night.

**Counting the effect before a change** (counts only, read only; run from
the repository root, it reads the 2026 CSV):

```bash
psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -f scripts/sql/nom059-2026-impact.sql
```

It prints how many taxa change level now, how many observations (all,
public, shown at their exact point) that hides, and what changes on the
date: taxa raised, lowered, cleared, kept because an admin set them, and
the un-hide candidates.

### Updating

1. Download the new list from the DOF and parse it as untrusted data
   (`python3 -I`), keeping the published columns.
2. Write it as a new CSV under `docs/specs/infra/reference/` with the same
   columns and a provenance header (source, DOF codigo, date, hash of the
   page, GBIF read date).
3. Add the list to `NOM059_LISTS` in `scripts/lib/nom059-sql.ts` and in
   `src/lib/nom059-list.ts`, add its row (with dates) to the
   `nom059_sources` seed in the schema, and its names to
   `nom059_lists.*` in both i18n files. Then run
   `npx --yes tsx scripts/generate-nom059-sql.ts`.
4. `tests/unit/nom059-sql.test.ts` fails until the schema block matches
   the CSV. Apply the schema (`make db-apply` locally, `db-apply.yml` on
   merge): `nom059_apply_lists()` at the end of the section raises the
   taxa the new list covers and carries the levels to their observations.

Listings that leave the list do not lower any level (see above).

## IUCN and CITES

- IUCN categories come from GBIF one taxon at a time
  (`refresh-conservation-status`, monthly; see
  [`conservation-status-etl.md`](conservation-status-etl.md)). IUCN Red List
  data has non-commercial terms, so it is not imported in bulk.
  Attribution: *IUCN. The IUCN Red List of Threatened Species.
  <https://www.iucnredlist.org>*, via GBIF.
- CITES appendices are public, but no CITES list is loaded yet:
  `taxa.cites_appendix` is set by hand with the console's conservation
  toggle (`taxon_conservation_set`). When it is `I`, the taxon gets
  `0.2deg`.

## Checks

```sql
-- Taxa whose stored level is looser than the mapping (should be 0).
SELECT count(*) FROM public.taxa t
 WHERE public.obscure_rank(t.obscure_level) < public.obscure_rank(
         public.taxon_obscure_level_for(t.nom059_status, t.cites_appendix, t.iucn_category, t.family));

-- Observations looser than their taxon (should be 0).
SELECT count(*) FROM public.observations o JOIN public.taxa t ON t.id = o.primary_taxon_id
 WHERE public.obscure_rank(o.obscure_level) < public.obscure_rank(t.obscure_level);
```
