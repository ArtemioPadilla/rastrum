# Species guide

`/en/species/` and `/es/especies/`: about 1,000 static pages, one per species
with the most GBIF records in Mexico. The build reads one committed file,
`src/data/species-mx.json`, and never the network.

## Refresh

```bash
npm run seed:species                    # everything (GBIF, then names)
npm run seed:species -- --names-only    # only Spanish names and NOM-059 marks
npm run seed:species -- --details-only  # only photos, months and states (about 20 minutes)
npm run seed:species -- --details-only --missing  # those, for species that lack them
```

Review the diff (one species per line) and commit the JSON. The script stops
without writing when GBIF or iNaturalist answers for too few species.

## Where each part comes from

| Part | Source |
|---|---|
| Species list, classification, record counts, English names | GBIF (CC BY 4.0) |
| Spanish name shown first | iNaturalist, asked with `locale=es` and Mexico as the preferred place |
| "Other names" | The name GBIF's checklists repeat most, when it is a different one |
| Photo | iNaturalist: uploaded there by its author under CC0, CC BY or CC BY-SA. The one already in the snapshot; else one curators chose for the species; else the most voted verified observations, in Mexico first |
| Records per month and state | GBIF occurrence facets (`month`, `gadmLevel1Gid`), state names from GBIF too |
| Protected species | `docs/specs/infra/reference/nom059-anexo-iii-2019.csv`, only when the whole species is listed |

GBIF merges Spanish checklists from every country, so its most repeated name
is often not the Mexican one: *Panthera onca* came out as "Otorongo". Names
are written in sentence case; people and places that keep their capital are
listed in `PROPER_NOUNS` (`scripts/lib/species-snapshot.ts`). After a refresh,
look for new ones that lost it.

## Photos

The page links the file in iNaturalist's open data bucket
(`inaturalist-open-data`, the URL its README documents) at 500 px, unchanged,
with the author, the licence and a link to the photo's page. Photos under
non-commercial or no-derivatives licences are never used, nor those imported
from Flickr or Wikimedia, whose licence version iNaturalist doesn't say.

A photo in the snapshot stays there: they were all looked at, one by one, on
2026-12-22, and some were picked by hand. A run replaces it only when its author
deleted it or closed its licence (it leaves the open bucket; until then the
page removes the frame), and prints `new photos, look at them:` with the
species. Do look: a photo can pass every rule and still show a feather, a
nest, a skull or an empty branch.

The plant photos are also the labelled set of the weekly PlantNet benchmark
([`plantnet-benchmark.md`](plantnet-benchmark.md)), which fetches them at
1024 px. A photo that has left the open bucket is left out of its count;
more than 5 gone in one run fails it, and the fix is the refresh above
(`--details-only --missing`). Replacing photos changes the benchmark's
sample, so its drop check starts again from the new photos.

To replace a photo that shows the wrong thing, add its id to `SKIP_PHOTOS` in
`scripts/lib/species-snapshot.ts` and run `--details-only --missing`, or write
another one into the snapshot by hand.

## Months

The sentence names a season only when three months hold 40% or more of the
records (a flat year gives 25%). Records follow people as much as animals, and
the page says so.

## From a species page to an observation

"Record this species" opens the observe page with `?species=…&name=…`. It is a
suggestion only: the page shows it, and asks "Is it …?" once the photo has been
processed. Nothing is written to the identification until the person says yes
(`src/lib/observe-species-param.ts`).
