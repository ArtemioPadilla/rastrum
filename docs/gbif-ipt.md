# GBIF IPT publishing

Operator notes for publishing Rastrum observations to the Global Biodiversity
Information Facility via the Integrated Publishing Toolkit (IPT).

This document covers two responsibilities the Rastrum codebase deliberately
does **not** automate:

1. Running an IPT instance.
2. Minting and rotating DOIs.

Both require human-in-the-loop steps that GBIF intentionally gates behind
the IPT admin UI. Rastrum produces the Darwin Core Archive (DwC-A) ZIP; an
IPT operator uploads it and clicks "Publish".

---

## What this code provides

| Piece | Path | Role |
|---|---|---|
| Edge Function | [`supabase/functions/export-dwca/index.ts`](../supabase/functions/export-dwca/index.ts) | Reads, zips and serves the DwC-A on demand |
| Archive builder | [`supabase/functions/export-dwca/archive.ts`](../supabase/functions/export-dwca/archive.ts) | What goes in, occurrence.txt, multimedia.txt, meta.xml, eml.xml (pure; [`src/lib/dwca.ts`](../src/lib/dwca.ts) re-exports it) |
| Row rules | [`supabase/functions/export-dwca/occurrence.ts`](../supabase/functions/export-dwca/occurrence.ts) | Public point, licences, names, vocabularies; shared with the CSV |
| Dataset facts | [`supabase/functions/export-dwca/dataset.ts`](../supabase/functions/export-dwca/dataset.ts) | Title, abstract, contact, methods for eml.xml (see the checklist below) |
| Tests | [`src/lib/dwca.test.ts`](../src/lib/dwca.test.ts) | A whole archive from fixtures, checked against its meta.xml and the rules below |
| UI | [`src/components/ExportView.astro`](../src/components/ExportView.astro) | Per-user "Download DwC-A ZIP" form |
| CLI | [`scripts/publish-to-ipt.sh`](../scripts/publish-to-ipt.sh) | Service-role pull + optional SCP upload |

The Edge Function accepts both **user JWT** (per-observer export — typically
all that observer's research-grade rows) and **service-role bearer**
(full-corpus export for operators / cron). Every record publishes only
its public point (`location_public`, the same point every public page
shows), and carries its own license.

---

## What is GBIF IPT?

The [Integrated Publishing Toolkit](https://www.gbif.org/ipt) is a
self-hosted Java web application that:

- Versions Darwin Core Archive datasets
- Mints DataCite DOIs (when an organisation account is approved by GBIF)
- Publishes RSS feeds that the GBIF Network polls on a schedule
- Provides search/browse over the published occurrence records

GBIF does not host IPT instances for publishers. Each publisher (university,
NGO, citizen-science platform) runs their own. Common deployment patterns:

- **Hosted by a partner institution.** A nearby herbarium / museum already
  runs IPT and adds Rastrum as one of their managed resources.
- **Self-hosted on a small VM.** ~2 GB RAM, Tomcat 9, Java 11.
- **Hosted by GBIF nodes.** Some national nodes (CONABIO in Mexico,
  SiB Colombia, etc.) offer IPT-as-a-service for smaller publishers.

Pick whichever path the publishing organisation already has a relationship
with — **don't** stand up a fresh IPT just for Rastrum unless you have a
DevOps person who can keep it patched.

---

## End-to-end publishing flow

1. **One-time:** Apply for a GBIF publisher account at
   <https://www.gbif.org/become-a-publisher>. Review takes ~2 weeks.
2. **One-time:** Get the publisher org added as the owner of an IPT
   resource on whichever IPT instance is hosting Rastrum data.
3. **Recurring (manual or via the script below):**
   1. Generate a fresh DwC-A ZIP from the Rastrum Edge Function.
   2. Upload it to the IPT host's "source data" directory.
   3. In the IPT admin UI, mark the new file as the active source.
   4. Click **Publish** — IPT validates, versions, and mints a new DOI
      (if DataCite credentials are configured on the IPT instance).
   5. Wait ~24h for GBIF to index the new version.

Each `Publish` click in IPT is a versioned, citeable event. **Don't**
publish more than once a month unless the changeset is significant —
researchers cite specific DOI versions and excessive churn fragments
citation graphs.

---

## Calling the Edge Function

The function lives at:

```
GET https://<project-ref>.supabase.co/functions/v1/export-dwca
```

### Auth

Either:

- `Authorization: Bearer <user JWT>` — exports the caller's own observations.
- `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` — exports the full
  corpus. Use this from the IPT host or from a trusted CI runner.

### Query params

| Param | Default | Meaning |
|---|---|---|
| `since` | (none) | ISO date — `eventDate ≥ since` |
| `until` | (none) | ISO date — `eventDate ≤ until` |
| `bbox`  | (none) | `west,south,east,north` decimal degrees, WGS84 |
| `quality` | `research_grade` | `research_grade` or `all` |
| `license` | `CC0-1.0` | `CC0-1.0`, `CC-BY-4.0` or `CC-BY-NC-4.0`: the loosest dataset licence wanted. The dataset gets the strictest of this and its records' licences (anything else is a 400) |
| `include_multimedia` | `0` | Set to `1` to emit `multimedia.txt` |

### Response

Binary ZIP body. Useful response headers:

- `Content-Disposition: attachment; filename="rastrum-dwca-YYYY-MM-DD.zip"`
- `X-Rastrum-Records: N`
- `X-Rastrum-Multimedia: N`
- `X-Rastrum-License: CC0 | CC BY 4.0 | CC BY-NC 4.0` (the dataset licence it got)

### What goes in

The archive follows the same visibility rules as the site: a record is in
it only if the public can see that observation on rastrum.org.

- synced (`sync_status = 'synced'`) and not hidden by moderation;
- not from a private profile (`users.profile_public = false`, or the
  `profile` privacy facet set to `private`);
- not `obscure_level = 'full'`, and an obscured observation only once it
  has its public point (`location_obscured`); `obs_public_read` hides
  both from the public;
- with a primary identification (research grade only, unless
  `quality=all`).

An observation its observer deletes is gone from the table, so it is not
in the next archive; its uuid is never given to another one.

People are named by their **username** only (`recordedBy`, `rightsHolder`,
`identifiedBy`), never their display name: the site shows a real name
only to signed-in people, and a published archive is read by anyone.
Only a person whose profile is open to anyone (`profile` facet `public`)
is named; an observation by someone whose profile is for signed-in people
only is in the archive without a name.

`countryCode` is filled only for unobscured records: `country_code` is
derived from the exact point, so near a border it would say more than the
public cell.

A person exporting their own archive gets only their public records too;
the export page says so when that leaves none. Their own CSV (the export
page's first section) has all of their observations, with their username.

### Sensitive species

Coordinates come from `observations.location_public`, the public point
the database keeps for every observation (`public_point()` in the
schema), whoever is exporting. Precise coordinates never leave.

When `obscure_level` is `0.1deg`, `0.2deg` or `5km`, the row carries the
grid-cell centre and:

- `coordinateUncertaintyInMeters` = the cell's half-diagonal plus the
  observation's GPS accuracy;
- `dataGeneralizations = "Coordinates generalized to the centre of a … grid cell"`;
- `informationWithheld = "Precise location withheld (sensitive species or observer request)"`.

When it is `full`, the row has no coordinates and
`informationWithheld = "Location withheld (…)"`.

### License per record

`license` is each observation's own license, else its observer's default
(`users.observer_license`, never empty), as the Creative Commons
`legalcode` URI the IPT manual uses. Multimedia rows carry their
observation's license and rightsHolder.

### occurrenceID

`occurrenceID` is the observation's uuid (`observations.id`), the same in
every exporter: this archive, the export page's CSV, `/api/export` and
the MCP `export_darwin_core` tool. `references` carries the
observation's page, `https://rastrum.org/share/obs/?id=<uuid>`.

**Do not turn it into a URL.** The 2026-12-19 autonomy audit (R6)
suggested a rastrum.org URI; we kept the bare uuid on purpose:

- GBIF requires it to be unique within the dataset and recommends
  identifiers "that do not encode information about the occurrence",
  e.g. "a simple large integer or UUID"
  ([data quality recommendations](https://techdocs.gbif.org/en/data-publishing/data-quality-recommendations));
- a uuid is globally unique already; a URL would put the domain into
  every record's identity;
- once published, changing more than half of a dataset's occurrenceIDs
  gets it flagged and needs an old-to-new mapping file (same page), so a
  domain move would become a re-identification of every record.

The page link lives in `references`, where it can change freely.

### GBIF's requirements (sources)

Quoted from GBIF's own pages, read 2026-12-22:

| Rule | Source |
|---|---|
| Required: `occurrenceID`. Strongly recommended: `basisOfRecord`, `scientificName`, `eventDate`, `decimalLatitude`, `decimalLongitude`, `taxonRank`, `kingdom`, `geodeticDatum`, `coordinateUncertaintyInMeters`. `taxonRank` is "the taxonomic rank of the supplied scientific name" | [techdocs: data quality recommendations](https://techdocs.gbif.org/en/data-publishing/data-quality-recommendations) |
| Identifiers "stable over time and are not being reused after the record is deleted" | [IPT manual: DwC-A guide](https://ipt.gbif.org/manual/en/ipt/latest/dwca-guide) |
| "CC0, CC-BY, or CC-BY-NC", version 4.0; "Only one license should be applied at the dataset level"; "All licenses specified at the record level should comply with the license at the dataset level"; record field: "the URI of the license"; EML wording and URIs | [IPT manual: applying a license](https://ipt.gbif.org/manual/en/ipt/latest/applying-license) |
| EML namespace `eml://ecoinformatics.org/eml-2.1.1`; `<dataset>` children are a sequence, `title`, `creator`, `pubDate`, `abstract`, `contact` required | [GBIF Metadata Profile](https://ipt.gbif.org/manual/en/ipt/latest/gbif-metadata-profile), [profile 1.2 schema](https://rs.gbif.org/schema/eml-gbif-profile/1.2/eml-gbif-profile.xsd) |
| Generalize to a grid; record "both the coordinates and the coordinate uncertainty in meters"; say so in `informationWithheld` / `dataGeneralizations`; for the most sensitive, no records or presence in a large region only | [Best practices for generalizing sensitive species data](https://docs.gbif.org/sensitive-species-best-practices/master/en/) |
| `occurrenceStatus` is present/absent (or detected/notDetected); `dead` is a `vitality` value | [Darwin Core terms](https://dwc.tdwg.org/terms/) |

Checked locally (not in CI, it needs the network): the generated
`eml.xml` validates with `xmllint --schema` against the GBIF profile 1.2
schema, and `meta.xml` against the TDWG text schema.

---

## Using the helper script

```bash
export SUPABASE_URL=https://reppvlqejgoqvitturxp.supabase.co
export SUPABASE_SERVICE_ROLE_KEY=eyJ...

# Pull the latest research-grade snapshot to disk
./scripts/publish-to-ipt.sh \
  --since 2025-01-01 \
  --quality research_grade \
  --license CC0-1.0 \
  --output ./out/rastrum-dwca-2026-04.zip
```

To upload to a remote IPT host in the same step, add the SCP env vars:

```bash
IPT_HOST=ipt.partner.example IPT_USER=ipt-deploy \
  IPT_DROP_DIR=/var/lib/ipt/sources \
  ./scripts/publish-to-ipt.sh --since 2025-01-01
```

Even with SCP enabled, the IPT operator still has to log in and click
**Publish** — IPT does not offer an unattended publish mode and we don't
emulate one.

---

## License implications

One licence applies to the dataset, and every record's licence must
comply with it, so the dataset licence is the **strictest** licence among
its records (CC0 < CC BY 4.0 < CC BY-NC 4.0), or the one asked for with
`?license=` if that is stricter. One CC BY-NC observation makes the whole
archive CC BY-NC.

To publish under a looser licence, publish fewer records: filter (for
example with `since` / `bbox`) or ask the observers concerned. Rastrum
never relicenses an observer's records. `users.observer_license` is the
authoritative per-observer licence; an observation's own `license`
overrides it.

---

## Before the first publication

Only the owner can fill these in. Each is a field of
[`dataset.ts`](../supabase/functions/export-dwca/dataset.ts) marked
`OWNER`, except the organisation, which GBIF takes from the registration:

- [ ] **Publishing organisation**, registered with GBIF and endorsed by a
      node or participant. Until then nothing can be published.
- [ ] `creator`: who made the dataset (GBIF shows it as the author).
- [ ] `contact`: who answers questions; the mailbox (`data@rastrum.org`
      today) must exist and be read.
- [ ] `metadataProvider`: who wrote the metadata.
- [ ] `title` and `abstract`: as they should appear on GBIF.org.
- [ ] Dataset licence: decide whether CC BY-NC records go in (see above).
- [ ] Citation and DOI: minted by the IPT at publication.

---

## Data flow diagram

```
Observer (PWA)
    │
    └─> observations (Supabase / PostGIS, RLS-protected)
            │
            ├── obs_owner               (observer reads own precise coords)
            ├── obs_public_read         (everyone reads obscured coords)
            └── obs_credentialed_read   (verified researchers read rows; public point only)

              │
              ├──> CSV export (existing)         /profile/export
              │
              └──> DwC-A export (this module)    /functions/v1/export-dwca
                        │
                        ▼
                  rastrum-dwca-YYYY-MM-DD.zip
                        │
                        ▼
                  scripts/publish-to-ipt.sh   (operator runs)
                        │
                        ▼
                  IPT host (operator-managed, e.g. ipt.partner.example)
                        │
                        ▼
                  GBIF.org (indexed via IPT RSS, ~24h latency)
```

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| IPT validation fails on `meta.xml` | Tab vs comma mismatch | The function emits TSV; do not edit `occurrence.txt` to comma-separated |
| `eml.xml` missing required fields | The profile requires `title`, `creator`, `pubDate`, `abstract`, `contact`, in schema order | All are emitted unconditionally and the order is tested (`src/lib/dwca.test.ts`); if it still fails, check the schema reference URL hasn't moved |
| Published archive empty | `quality=research_grade` and no rows are research-grade yet | Toggle `quality=all` for the first publish to seed the dataset; switch back once researcher validation kicks in |
| GBIF flags a licence conflict | A record's licence is stricter than the dataset's | Cannot happen from this function (the dataset takes the strictest); check the archive was not edited by hand |
| Records appear with generalized coords | The observation is a sensitive species or the observer asked for it | Intended: the archive carries what the public sees. The observer can download their exact points from the export page's CSV, for their own use |
| A person's records are missing | Their profile is private | Intended: the archive follows the site's visibility |

---

## Deploy / redeploy the Edge Function

Edge Function deploys go through CI (the local `supabase` CLI 2.90.0
has a regression on this project's config — see `AGENTS.md`):

```bash
gh workflow run deploy-functions.yml -f function=export-dwca
gh run watch
```

The function name `export-dwca` is one of the choices declared in
[`.github/workflows/deploy-functions.yml`](../.github/workflows/deploy-functions.yml).
Pass `function=all` to redeploy every function in one run.

---

## Future work

The roadmap item [`gbif-publisher`](./progress.json) tracks deeper
integration: monthly cron, DOI tracking in a `dataset_versions` table,
automatic POST to the IPT REST API once GBIF stabilises that surface. For
now, manual operator action keeps publishing intentional and auditable.
