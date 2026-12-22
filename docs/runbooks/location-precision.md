# Location precision: approximate by default

Every observation has one precise point (`observations.location`) and one
public point (`location_public`). Since 2026-12 the public point of a new
observation is snapped to a ~1 km grid (level `1km`) unless its observer
chooses exact. Protected species get their stricter level whatever is
chosen. The precise point is never changed or removed.

## Who decides the level

| Input | Where | Effect |
|---|---|---|
| Profile default | Profile → Edit, "Location others see on new observations"; table `user_location_prefs` (own row only, RLS) | `approx` (also when there is no row) or `exact` |
| Per observation | Observe form, "Location others see" (`LocationPrecisionField`); sync writes `obscure_level_requested` (`1km` or `none`), insert-only | Overrides the default for that observation |
| API / MCP | `location_precision: 'approx' \| 'exact'` on `POST /api/observe` and `submit_observation`; omitted = profile default | Same |
| Later change | Observation page → Manage → Location privacy (owner), console Observations (admin) | Any level |
| Taxon | `taxa.obscure_level` (NOM-059, CITES I, IUCN CR/EN/VU, cacti, orchids) | The strictest of the two applies |

`observation_location_privacy()` applies the default when a position first
appears without a chosen level. A row without a position keeps
`obscure_level_requested` NULL and level `none` (nothing to coarsen).

## Who reads what

| Reader | Reads | After the change |
|---|---|---|
| The observer | `get_own_observation_locations()` (owner only) | Exact point, always |
| Anyone else (signed in or not, followers, credentialed researchers) | `location_public` (column grants deny `location` and what belongs to it: `altitude_m`, `country_code`, a photo's `gps_*`) | 1 km cell centre by default; exact only when chosen; coarser for protected species |
| Explore map, recent, species, profile pins/heatmap, share page, atom feed, chat cards | `location_public` | Approximate by default |
| Places (`observation_place_for`) | the public cell | No fine automatic cell for approximate rows; a place (protected area, state) is linked only if it covers the whole 1 km cell |
| Projects (`observation_project_for/allowed`) | the public cell for public projects; the point for private ones (owner/members) | A public project smaller than the cell is not linked; a private project of the observer still is |
| Darwin Core / GBIF export (`export-dwca`, export page CSV) | `location_public` | Cell centre; `coordinateUncertaintyInMeters` = half-diagonal (~715 m) + GPS accuracy; `dataGeneralizations` says "1 km grid cell" |
| Probable taxa, species ranges, centroids, percentiles | public cells/points (`refresh_taxon_ranges`, `recompute_user_stats`) | Built from approximate points |
| Map tiles / OG share card | rendered from `location_public` | Approximate |
| `kairos_last_points`, `enrich-environment` | precise point, service role only, for the observer's own weather | Unchanged, never published |
| `compute_user_impact`, `list_user_impact_obs` | precise point, caller must be the subject | Unchanged |
| Photos and videos | camera position removed from the file before upload (`docs/runbooks/media-location.md`) | Unchanged |

There is no researcher path to precise points: `obs_credentialed_read`
widens which rows a credentialed researcher reads, not which columns.

## The one-time backfill

On its first apply, `location_default_backfill()` moves every existing
observation with a position whose requested level is `none` to `1km`, and
one without a position to "not chosen" (NULL: the default applies when a
position is added), except those whose latest admin decision set `none`. It records each row's
previous value in `observation_location_backfill` and the run in
`location_default_backfill_run`; it never runs again (a later `none` is
someone's choice). The places, projects, centroids and aggregates follow in
the "LOCATION PRIVACY BACKFILL" section of the same apply, and automatic
cells nobody points to any more are pruned (`prune_orphan_auto_places`).

Count before merging (read only, counts only):

```bash
psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -f scripts/sql/location-default-count.sql
```

Revert (rows nobody has changed since go back to what they were; places
and projects follow through the triggers):

```sql
UPDATE public.observations o
   SET obscure_level_requested = b.previous_requested
  FROM public.observation_location_backfill b
 WHERE b.observation_id = o.id
   AND (o.obscure_level_requested = '1km'
        OR (o.obscure_level_requested IS NULL AND o.location IS NULL));
```

## Places page

After the backfill, `/explore/places` lists mostly protected areas and
other official outlines: an approximate observation never creates a fine
automatic zone. That is expected.
