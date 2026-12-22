# PlantNet benchmark

A weekly measure of how often PlantNet names our plants right, on a fixed
labelled set, so a change in PlantNet (or in how we call it) shows up as a
number instead of as a feeling.

- Workflow: [`.github/workflows/plantnet-benchmark.yml`](../../.github/workflows/plantnet-benchmark.yml),
  Mondays 08:41 UTC, and by hand (`gh workflow run plantnet-benchmark.yml --ref main`).
- Logic: `scripts/plantnet-benchmark.ts`, `scripts/lib/plantnet-benchmark.ts`;
  tests in `tests/unit/plantnet-benchmark.test.ts`.
- History: `public.plantnet_benchmark_runs`, one row per run, counts only,
  server-only (RLS on, no policy).
- Results: the job summary, and one line in the Monday maintainer digest.

## What it measures

**The set.** The plants of `src/data/species-mx.json` that have a photo: one
research-grade iNaturalist photo per species, under an open licence, looked
at one by one (see [`species-guide.md`](species-guide.md)). The photo is
fetched at 1024 px from iNaturalist's open-data bucket.

**The sample.** The plants, ordered by GBIF key, are split into 4 fixed
chunks (every 4th plant). A run measures the chunk `ISO week mod 4`: at most
35 photos, and every plant once every 4 weeks. Each chunk is always the same
photos, so a run is compared only with earlier runs of the same chunk; a
fingerprint of the photos (`sample_hash`) makes sure of that, so a new
species snapshot starts a fresh comparison instead of a false alarm.

**The call.** The same as the app's: `POST /v2/identify/all?lang=es&nb-results=5`
with `organs=auto`, one photo at a time.

**The comparison.** Names are compared through GBIF, not as text: each
PlantNet candidate's GBIF id (or, without one, a GBIF name match) and the
expected species are resolved to their accepted GBIF species and genus. A
synonym PlantNet answers with counts as right.

**The numbers**, per run:

| Measure | Meaning |
|---|---|
| top-1 species | PlantNet's first answer is the species |
| top-1 genus | its first answer is in the right genus |
| top-5 species | the species is among its five answers |
| no answer | PlantNet had no candidate (`404 Species not found`) |
| median confidence, right / wrong | of the first answers that were right, and that were wrong |
| wrong at or above 0.4 | wrong first answers the app would still trust |
| right below 0.4 | right first answers the app would set aside |
| unavailable | photos no longer in the bucket: left out of the counts |
| errors | lookups that failed (network, GBIF): left out of the counts |

The last confidence rows say whether the 0.4 floor
(`CONFIDENCE_FLOOR`, the same as the research-grade floor) is in the right
place: many wrong answers above it means it lets too much through; many
right answers below it means it sets good ones aside.

**The caveat.** PlantNet may have been trained on some of these very
photos: they are popular, research-grade iNaturalist records. So the figure
is for watching change over time. It is not an accuracy to publish or to
compare with other tools.

## When it skips, and when it fails

**Quota.** Before identifying anything it reads `GET /v2/quota/daily`, which
costs no identify request. It skips the run, exits 0, writes a `skipped`
row and says so in the summary when fewer than
`max(sample + 50, 20% of the daily total)` identify requests are left, so
it never crowds out the app. On a 500/day key that is 100 left. A skip is
not hidden: the digest line gives the age of the last measured run and,
after 3 weeks without one, says "no run in the last N weeks", whatever the
reason (quota, a disabled workflow, failures).

**No key.** Without the `PLANTNET_API_KEY` Actions secret the run makes no
request, writes a `skipped` row with reason `no_key`, exits 0 and leaves a
warning, so the digest reads "no measured run yet; latest run …: skipped
(no_key)" every week until the secret is set ([`rotate-secret.md`](rotate-secret.md)).
A key PlantNet rejects is different: that fails the run.

**Fails** (exit 1, so `ops-alert` opens an issue; the reason code is in the
row and the summary):

| Reason | Meaning | What to do |
|---|---|---|
| `plantnet_key_rejected` | 401/403 from PlantNet | the key was rotated, revoked or is wrong: [`rotate-secret.md`](rotate-secret.md) |
| `plantnet_quota` | 429 during the run | quota ran out mid-run; the next week retries |
| `quota_unreadable` | the quota answer was not the documented shape | compare with plantnet-monitor, which reads the same endpoint |
| `photos_unavailable` | more than 5 photos of the chunk are gone | refresh the photos ([`species-guide.md`](species-guide.md), `--details-only --missing`) |
| `too_many_errors` | more than 3 lookups failed | look at GBIF and the bucket; the row is `failed` and is never used as a baseline |
| `top1_drop` | top-1 species fell beyond noise | see below |

A rejected key is a failure, never "no answer", so a key problem cannot
look like a bad week for PlantNet.

**The drop threshold.** The baseline is the pooled top-1 species rate `p` of
all earlier measured runs over the same photos. With `n` photos measured,
the run fails when the right answers `k` are both more than 2 binomial
standard deviations below `n·p` (`k < n·p − 2·√(n·p·(1−p))`) and at least 3
photos below it. One-sided at 2 sd, that is about a 2% false-alarm rate per
run if PlantNet did not change at all. In numbers:

| n | baseline p | expected | 1 sd | fails at k ≤ |
|---|---|---|---|---|
| 35 | 0.8 | 28 | 2.37 | 23 |
| 35 | 0.6 | 21 | 2.90 | 15 |
| 34 | 0.9 | 30.6 | 1.75 | 27 |
| 10 | 1.0 | 10 | 0 | 7 (the 3-photo minimum) |

The photos are the same every time, so most variation is PlantNet itself
changing (a model update), not sampling. A drop that is real becomes part
of the next baseline, so the alert fires when the change happens, not
forever after.

## Reading and running it

- The job summary has the table above for the run, and the baseline it was
  compared with.
- The digest line reads `public.plantnet_benchmark_runs` through
  `scripts/sql/maintainer-digest-plantnet.sql`.
- By hand: `gh workflow run plantnet-benchmark.yml --ref main`. It measures
  this week's chunk. A second run the same week measures the same photos
  again and joins their baseline; to look at another chunk locally, run
  `npx tsx scripts/plantnet-benchmark.ts --history <json> --out <json> --chunk N`
  with `PLANTNET_API_KEY` set.

The workflow reads the key only from the `PLANTNET_API_KEY` Actions secret,
and logs counts and reason codes only: never a URL (the PlantNet URL carries
the key) or a response body.

## Adding a billed model

Not done, on purpose: PlantNet is free, and nothing here may spend money
unattended. If the owner wants another model measured (for example the
Claude vision path of `identify`):

1. Add a provider function next to `identify()` in
   `scripts/plantnet-benchmark.ts` that returns the same `Candidate[]`,
   reusing the scoring and GBIF comparison unchanged.
2. Gate it behind an explicit `workflow_dispatch` input (default off) and
   its own secret, never the schedule, and give it a hard per-run cost cap
   (photos × price per call) checked before the first call.
3. Store it as its own rows (a `provider` column) so its baseline never
   mixes with PlantNet's.
