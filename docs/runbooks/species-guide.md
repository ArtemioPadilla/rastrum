# Species guide

`/en/species/` and `/es/especies/`: about 1,000 static pages, one per species
with the most GBIF records in Mexico. The build reads one committed file,
`src/data/species-mx.json`, and never the network.

## Refresh

```bash
npm run seed:species                    # everything (GBIF, then names)
npm run seed:species -- --names-only    # only Spanish names and NOM-059 marks
```

Review the diff (one species per line) and commit the JSON. The script stops
without writing when GBIF or iNaturalist answers for too few species.

## Where each part comes from

| Part | Source |
|---|---|
| Species list, classification, record counts, English names | GBIF (CC BY 4.0) |
| Spanish name shown first | iNaturalist, asked with `locale=es` and Mexico as the preferred place |
| "Other names" | The name GBIF's checklists repeat most, when it is a different one |
| Protected species | `docs/specs/infra/reference/nom059-anexo-iii-2019.csv`, only when the whole species is listed |

GBIF merges Spanish checklists from every country, so its most repeated name
is often not the Mexican one: *Panthera onca* came out as "Otorongo". Names
are written in sentence case; people and places that keep their capital are
listed in `PROPER_NOUNS` (`scripts/lib/species-snapshot.ts`). After a refresh,
look for new ones that lost it.

## From a species page to an observation

"Record this species" opens the observe page with `?species=…&name=…`. It is a
suggestion only: the page shows it, and asks "Is it …?" once the photo has been
processed. Nothing is written to the identification until the person says yes
(`src/lib/observe-species-param.ts`).
