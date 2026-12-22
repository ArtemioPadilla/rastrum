# gc-orphan-media: trash and restore

The `gc-orphan-media` Edge Function runs every Sunday at 04:30 UTC
(`gc_orphan_media` in `docs/specs/infra/cron-schedules.sql`, body
`{"mode":"delete"}`). It never deletes a photo outright. It moves it to
`trash/`, and only objects that have been in `trash/` for 30 days are
deleted for good.

## What moves to trash

- **Soft-deleted media:** `media_files` rows with `deleted_at` at least 7
  days ago, when the object is under that row's own
  `observations/<observation_id|observer_id>/` folder and no other row
  points at it. After the move, the `media_files` row is hard-deleted.
- **Orphans:** objects under `observations/` and `avatars/` that are at
  least 30 days old and that no row references (`media_files.url`,
  `media_files.thumbnail_url`, `users.avatar_url`,
  `featured_observers.custom_photo_url`, `institutions.logo_url`,
  `badges.art_url`). `tests/unit/gc-media-reference-columns.test.ts`
  fails if a new URL column shows up in the schema without being
  classified.
- An orphan under `observations/<folder>/` is kept until it is 180 days
  old (`pending_sync`) unless the folder is an observation that already
  has at least one `media_files` row: the PWA uploads photos before it
  writes the observation and its media rows, so a device whose sync keeps
  failing may still claim it. Folders named after a user id (the API/CLI
  layout `observations/<user_id>/`) are not held. Side effect: leftovers
  of a deleted observation whose R2 delete failed also wait 180 days.
  Phase 2 examines at most 1000 candidates per run.
- Objects whose LastModified or Size R2 does not report are kept
  (`unknown_age` / `unknown_size` in the report).
- An object that is already missing when the move starts is counted as
  `already_gone`; its soft-deleted row is still hard-deleted.
- At most 50 objects are moved per run, and up to 50 more purged from
  `trash/` (separate budget). The function secret `GC_MAX_DELETES`
  (1 to 500) changes both.

Nothing outside `observations/`, `avatars/` and `trash/` is ever listed,
copied or deleted.

## Trash layout

```
trash/<yyyy-mm-dd>/<16 random hex>/<original key>
```

`<yyyy-mm-dd>` is the day of the move (UTC). The random segment means a
trashed photo cannot be found by guessing its URL on `media.rastrum.org`
from the original key. To make the trash unreachable from the public
domain altogether, add a Cloudflare rule on `media.rastrum.org` that
blocks paths starting with `/trash/` (owner action; restores use the S3
API, not the public domain).

## Restore an object

You need R2 S3 API credentials (Cloudflare dashboard → R2 → Manage API
tokens) with read and write access to the bucket. With the AWS CLI:

```bash
export AWS_ACCESS_KEY_ID=...          # R2 token access key
export AWS_SECRET_ACCESS_KEY=...      # R2 token secret
export AWS_DEFAULT_REGION=auto
R2=https://<account-id>.r2.cloudflarestorage.com
BUCKET=rastrum-media
KEY='observations/<obs-id>/<file>.jpg'   # the key you want back

# 1. Find it in trash (the date folder is the Sunday it was moved).
aws s3api list-objects-v2 --endpoint-url "$R2" --bucket "$BUCKET" \
  --prefix trash/ --query 'Contents[].Key' --output text \
  | tr '\t' '\n' | grep -F "/$KEY"

# 2. Copy it back to its original key.
TRASH_KEY='trash/<yyyy-mm-dd>/<random>/'"$KEY"   # from step 1
aws s3api copy-object --endpoint-url "$R2" --bucket "$BUCKET" \
  --copy-source "$BUCKET/$TRASH_KEY" --key "$KEY"

# 3. Optional: remove the trash copy so the next run does not count it.
aws s3api delete-object --endpoint-url "$R2" --bucket "$BUCKET" --key "$TRASH_KEY"
```

If the key contains spaces or other special characters, URL-encode the
`--copy-source` value.

The object is back at the same URL. Two cases need more than that:

- **A soft-deleted photo:** its `media_files` row was hard-deleted after
  the move. Restoring the object does not bring the row back; re-insert
  it (same `url`, `observation_id`, `observer_id`) if the photo should
  appear on the observation again.
- **An orphan:** nothing pointed at it, so nothing changes until a row
  references it again. If a valid row did point at it, that row's column
  was missing from the reference set: stop the job (below) and add the
  column to the function and to the ratchet test before running again.

After 30 days in `trash/` an object is deleted permanently and cannot be
restored. The 30 days count from the later of the date in the trash key
and the object's LastModified.

## Pause or go back to counting only

- Function secret `GC_DRY_RUN=true`: the cron keeps running but only
  reports counts (wins over the body).
- Function secret `GC_ORPHAN_MEDIA_DISABLED=true`: the function does
  nothing.
- The manual workflow **gc-orphan-media dry run**
  (`.github/workflows/gc-orphan-media-dry-run.yml`) is always a dry run;
  it prints counts and fails if any phase aborted.

## Where the numbers are

Each run writes a `gc_orphan_media_log` row; `notes` holds the JSON report
(counts only: `soft_deleted`, `orphans.<prefix>`, `trash`, `capped`,
`aborted`, `abort_details`). Failures and aborts also land in
`function_errors` (`gc_incomplete`). No keys or URLs are logged.
