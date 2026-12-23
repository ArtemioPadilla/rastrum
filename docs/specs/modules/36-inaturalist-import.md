# Module 36 — Import a person's own iNaturalist observations

**Status:** Design v0.1 — 2026-12-22. No code, no migration yet.
**Roadmap item:** `inat-bridge` (v2.0, import half only).
**Depends on:** [`07-licensing.md`](07-licensing.md),
[`06-export.md`](06-export.md), the privacy rules in `AGENTS.md`
(obscure levels, sensitive species).

---

## Problem

People who already log on iNaturalist want their history in Rastrum: their
profile, their species list, their own map. They should not have to upload
everything again. The import must stay theirs. It must not become a way to
copy someone else's account, to republish photos against their licence, to
reveal coordinates iNaturalist hides, or to inflate streaks, karma, badges,
leaderboards and the Darwin Core export with records Rastrum did not
collect.

## Scope

- Import only: iNaturalist → Rastrum, the person's own observations.
- Out of scope: export to iNaturalist, other people's observations, iNaturalist
  identifications by others, comments, projects.

---

## 1. Proving the iNaturalist account is theirs

iNaturalist's OAuth requires an app registered by the operator, so it is the
owner's call (§8). Until then, a **profile code** works without OAuth and
without a password:

1. In Rastrum the signed-in person enters their iNaturalist login. Rastrum
   shows a one-time code (`rastrum-` plus 128 random bits, valid 30 min),
   bound to their Rastrum user id.
2. They paste the code anywhere in their iNaturalist profile description,
   then press "Check".
3. An Edge Function reads the public profile
   (`GET https://api.inaturalist.org/v2/users/{login}?fields=id,login,description`,
   no authentication; the field is public) and looks for the exact code.
   On a match it stores the numeric iNaturalist user id, which survives a
   change of login.
4. The person can remove the code afterwards.

The page must warn people never to paste a Rastrum code that somebody else
sent them: that would link their iNaturalist account to that person's
Rastrum account.

Why it can't be used on someone else's account: only the account holder can
edit that profile description. The code is random, single-use, expires, and
is bound to one Rastrum user, so a code seen on someone else's profile can't
be replayed from a different Rastrum account. One iNaturalist account links to
at most one Rastrum account; a second claim needs a new code on the profile.

Known limits:
- Anyone who controls the iNaturalist account (a shared or compromised
  account) can link it.
- The proof is a point-in-time check. Each import re-reads only public data,
  so a link that is later disputed can be undone without touching
  iNaturalist.

With OAuth (if the owner registers an app), the profile code is no longer
needed, and the authenticated API also lists deletions (§4). Hidden
coordinates must still never be imported (§3).

## 2. Photo licences: copy or link

Each iNaturalist photo has its own `license_code` (`cc0`, `cc-by`,
`cc-by-nc`, `cc-by-sa`, `cc-by-nd`, `cc-by-nc-sa`, `cc-by-nc-nd`, or null =
all rights reserved). The API docs say the host tells them apart:
`inaturalist-open-data.s3.amazonaws.com` for open licences,
`static.inaturalist.org` for the rest.

| Photo licence | Rastrum does |
|---|---|
| `cc0`, `cc-by`, `cc-by-nc` | May copy to R2 (they match Rastrum's own BY / BY-NC / CC0), keep the iNaturalist licence, and show the attribution string the API returns. |
| `cc-by-sa`, `cc-by-nd`, `cc-by-nc-sa`, `cc-by-nc-nd` | Link only: shown from the iNaturalist URL with its attribution, never copied or re-encoded (ND forbids derivatives such as our thumbnails; SA would bind our copy to SA). |
| null (all rights reserved) | Link to the iNaturalist observation page; no image. |

The person owns their photos and could grant more, but v1 does not ask.
That would need a separate, explicit consent step and is an owner decision
(§8).

Showing a non-open photo from `static.inaturalist.org` inside a Rastrum page
is hotlinking. Until someone has read iNaturalist's terms (§8), v1 shows
only photos in the open-data bucket and links to the observation page for
the rest.

Default for v1: **link only, copy nothing.** Copying is a later switch, and
then only for the first row of the table. Linking means no media downloads,
no R2 cost, and no question of what we host.

## 3. Coordinates and protected species

Rule: **never more precise than what iNaturalist shows the public, then our
own rule on top.**

- Rastrum reads the public API without authentication, so it only ever sees
  public coordinates. Rastrum never requests `private_location`, even when
  OAuth exists.
- `geoprivacy = obscured`, or `taxon_geoprivacy` obscured: the public point
  is already moved within its cell. Store that point with
  `public_positional_accuracy` as the accuracy, and set the Rastrum obscure
  level to at least `0.2deg`.
- `geoprivacy = private` or `taxon_geoprivacy = private`: no location. The
  row is kept without a point (species list only, never on a map).
- Then Rastrum's own rule: if the taxon is sensitive in Rastrum
  (NOM-059 / CITES), the stricter level wins.
- If a later re-read finds an observation newly obscured or made private,
  the stored point is replaced or removed in that run (§4).

## 4. Re-import, edits and deletions

- **Key:** `(inat_user_id, inat_observation_id)`, unique. A re-import is an
  upsert on it, so running it twice changes nothing.
- **Edits:** each run asks for the person's observations with
  `updated_since` set to the last successful run. Changed rows are
  overwritten, since an imported row is a mirror and is not edited in
  Rastrum. Coordinates follow §3 on every update.
- **Deletions:** without OAuth the deleted-observations endpoint is not
  available; the docs say `/observations/deleted` "requires
  authentication". So a weekly sweep re-reads the stored ids, 200 per
  request (`id=…`), and treats an id that is no longer returned as deleted
  or hidden.
- **What a deletion does:** the row is hidden at once (not shown, not on
  maps) and deleted after 30 days, unless it shows up again. The 30 days
  cover iNaturalist answering partially or briefly.
- **Unlinking:** hides every imported row at once and deletes them after
  30 days. The person can also delete them at once.

## 5. Keeping imports out of exports, streaks, karma, badges and leaderboards

Recommended: **imported rows live in their own table,
`inat_imported_observations`, not in `observations`.**

Six triggers fire on every insert into `observations`: karma, counts,
created events, moderation, material edit and take-back. Many readers also
use the table: streaks, badges, `recompute_user_stats`, community views,
`export-dwca`, consensus and the validation queue. A flag column would have
to be checked in every one of them, and the next new reader would leak.

A separate table keeps imports out of all of them by construction:
- They are not in the Darwin Core export. iNaturalist research-grade
  records already reach GBIF, so a second copy would duplicate them.
- They are not in streaks, karma, badges, leaderboards, `observation_count`,
  the consensus or the validation queue.
- They are shown only where the person's own history is: their profile
  (an "Imported from iNaturalist" section and badge on each item), their
  species list, and their own map, read through a `security_invoker` view.
- RLS: the owner reads and deletes their rows. Others read them only if the
  person makes their imports public (default off), with the coordinates
  from §3.
- Taxon: the iNaturalist community taxon name, matched to Rastrum `taxa`
  when it matches exactly. No `identifications` row is created, so the
  R1–R3 rules and research grade are untouched.

The alternative is a flag on `observations`, so imports can receive Rastrum
identifications and comments. It would need a guard on every trigger and
reader above plus a test that lists them. That is the owner's choice (§8).
This design does not recommend it for v1.

## 6. Limits

iNaturalist's API docs (`https://api.inaturalist.org/v1/docs/`, "Terms of
Use"): "we throttle API usage to a max of 100 requests per minute, though we
ask that you try to keep it to 60 requests per minute or lower, and to keep
under 10,000 requests per day", and "The API is intended to support
application development, not data scraping." The recommended-practices and
developer pages refused automated fetches when this was written; read them
before building.

Rastrum's own limits, well under theirs:

| Limit | Value |
|---|---|
| Request rate | ≤ 1 request/second from one worker (≤ 60/min), with a `User-Agent` that names Rastrum and a contact URL. On 429 or 5xx, back off and retry on the next run. |
| Requests per day | ≤ 2,000 over all imports, about 20 % of iNaturalist's daily figure. A daily counter row stops the job at the cap. |
| Observations per person per run | 200 per page, ≤ 10 pages (2,000 observations). A larger history continues on the next nightly run (`id_above` keeps the place). |
| Deletion sweep | Weekly, 200 ids per request, inside the same daily cap. |
| Photos | None downloaded in v1 (link only). If copying is turned on later, it gets its own byte budget per day. |

A first import of 10,000 observations takes 5 nights. The UI says so and
shows progress.

## 7. Data stored (proposed, not yet a migration)

- `inat_links`:
  - `user_id` (Rastrum) and `inat_user_id` (numeric, unique), plus
    `inat_login` (display only);
  - `verified_at`, `last_import_at` and an `id_above` cursor;
  - `imports_public` (default false).
- `inat_link_codes`: the one-time codes (hash only), `user_id`, `expires_at`.
- `inat_imported_observations`:
  - the key `(inat_user_id, inat_observation_id)`, `user_id`, `observed_on`;
  - the taxon name and the matched `taxon_id`, if there is one;
  - `location` (the public point only, or null) with its accuracy and
    `obscure_level`;
  - the observation licence, and the photo URLs with their licence and
    attribution;
  - `inat_updated_at`, `hidden_at`.
- One import function (`inat-import`): the verify action, plus a nightly
  batch with `X-Cron-Secret`, attempts and a 502 on outage, the same
  pattern as `enrich-environment`.

## 8. What the owner must decide

1. **Account proof:** the profile code now, or register an iNaturalist OAuth
   app (and accept its terms) first.
2. **Separate table or a flag on `observations`.** The separate table is
   recommended (§5). A flag means imports can get Rastrum IDs and comments,
   at the cost of guarding every trigger and reader.
3. **Photos:** link only (recommended for v1), or copy the CC0 / BY / BY-NC
   ones to R2. Copying adds storage cost and a byte budget.
4. **Visibility:** are imports private by default (recommended), or public?
   Do they ever count for anything, for example a separate "imported
   species" total?
5. **Deletion:** hide at once and delete after 30 days, or delete at once.
6. **iNaturalist's terms:** someone has to read the Terms of Service and the
   API recommended-practices page (both refused automated fetches) and
   confirm that importing a user's own data at these rates is acceptable.
   Contacting iNaturalist before launch is advisable.
7. **Commercial status:** whether Rastrum is non-commercial for the
   purposes of NC licences (it matters if photos are ever copied) and for
   Open-Meteo's free tier.
