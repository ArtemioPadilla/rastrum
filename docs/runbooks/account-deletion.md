# Account deletion ("Delete my account")

Settings → Data → Delete my account. The person chooses what happens to
their observations; everything else of theirs is removed.

## Flow

1. **Page** (`src/components/DeleteAccountSection.astro`, EN/ES): says what is
   deleted, what stays and under what name, that it can't be undone, and that
   backup copies (where any are kept) age out within 90 days. Offers the data
   export first. The person picks *delete* or *anonymous* and types their
   username.
2. **`delete-account` Edge Function** (verify_jwt): acts only on the signed-in
   caller (no user id in the request). Refuses unless the session making the
   request signed in within the last 10 minutes, read from the token's `amr`
   (a sign-in on another device does not count) (`reauth_required`; the page
   signs out and returns here after signing in), the username matches exactly (`username_mismatch`; a profile
   without one gets `username_missing`), and the per-account rate limit allows
   it (`rate_limited`).
3. **`public.delete_account(user, mode)`**: the database step, one
   transaction, service_role only, idempotent (`already_deleted`). Writes the
   R2 keys and the auth account to `account_deletion_queue` in the same
   transaction, and an `admin_audit` row (`account_delete`) whose actor is the
   former-member account, with mode and counts only.
4. The function drains the queue for that deletion for up to 20 seconds: R2
   and Storage objects first, the auth account only once nothing else of the
   deletion is left. Until then the auth account cannot sign in (it is banned
   in the same transaction), so no profile is re-created.
5. **`account-deletion-drain`** (cron, hourly at :23, X-Cron-Secret) retries
   whatever is left until the queue is empty, least-tried rows first; each row
   goes once its work is done. Answers 500 and records `drain_incomplete` in
   `function_errors` while anything still fails. An object row that has
   failed 24 times (`MAX_ATTEMPTS`, about a day) is no longer tried and no
   longer holds back the auth account, so the sign-in record is never kept
   because of one object; it stays in the queue for the operator (`gave_up`
   in the error context). The auth account row is never given up: it is
   tried, and reported, every run until it goes.
6. A retry after the database step (the profile row is gone) finishes the
   drain without asking for a fresh sign-in: it cannot delete anything more.
7. The page signs out and clears the offline outbox and `rastrum.*` storage.

The last admin is refused (`last_admin`) until someone else holds the role
without an expiry date (an expiring grant stops on its own, so it does not
count).
Admins leaving at the same time take turns on an advisory lock
(`lock_admin_roster`), so the second sees the first gone and is refused.
Revoking the admin role (console, `revoke_role`) takes the same lock and
refuses the last admin the same way (409, "give another person the admin
role first"). An expiring grant stops counting at its `expires_at` by
itself, and the expiry job only records that; so granting the role
(`grant_role`, the same lock) refuses an admin grant with an expiry unless
another person holds admin without one.

**Whose objects.** A key goes to the queue only from the person's own folders,
`avatars/<their id>/` and `observations/<their id or one of their
observations>/`, and never from a deleted account's kept folder or a key a kept
photo uses. A deleted account's kept photos stay under `observations/<its old
id>/`, an id no user has any more, and an observation id can be made to equal
it; `media_folder_kept(folder)` (a former-member media row points into it)
decides. get-upload-url, delete-observation and gc-orphan-media ask it too.
Other people's own rows are never asked: anyone can store any address on their
own observation, so such a row neither keeps someone's photo nor blocks their
uploads, and gc's soft-deleted pass counts only the owner's and kept rows.
In anonymous mode only rows in the person's own folders pass to former member
(that is what makes a folder kept); a row with an address on our storage in
someone else's folder is deleted instead. Outside addresses stay.

**Kept photos move.** In anonymous mode a kept photo whose key is under
`observations/<their id>/` (the API/CLI layout, which names them) is queued
as an `r2_move` / `storage_move` to `observations/<new folder>/…`, one new
folder per observation derived from the deletion's random batch. The drain
copies it (R2: a confirmed CopyObjectResult), points the media row at the
copy only if the row still holds the old key, and only then queues the old
key for deletion, once `media_key_in_use` says nothing members cannot write
still uses it (a kept media row, a featured photo, a logo, badge art; members'
own rows and avatars never keep it). If the row is gone or
changed, the copy is removed. A retry after a partial move finds it done.
Photos already under their observation's own folder are not moved (that
address names the observation, not the person).

When the auth account goes, the drain also removes the rate-limit bucket a
retry may have written and clears `function_errors.actor_id` for it (neither
has a foreign key).

## What happens to what

| | delete | anonymous |
|---|---|---|
| Their observations | deleted, with what is on them (others' IDs and comments too) | kept under **former member**; location replaced by the public point (none for `full`); notes, device data, photo EXIF/GPS/file names cleared, and the place name where the point is obscured; their licence choice is written on each observation (an empty one would take former member's default); they stay in their projects (former member joins private ones) |
| Their photos (R2, r2.dev, early Supabase Storage copies) | deleted (their own folders only) | kept; photos they had already deleted are removed |
| Their IDs on others' observations | deleted, consensus recomputed (`recompute_consensus` only promotes: research grade reached with their vote stays) | same |
| Their comments | deleted; one others replied to stays, emptied, under former member | same |
| Projects they own | longest-standing member becomes owner (notified, without the leaver's name); else former member if others' observations are in it; else deleted | same, and a project holding their kept observations goes to former member |
| Sponsoring | sponsorships, requests, pools, credentials and their Vault secrets deleted | same |
| Who-did-this columns (bans, roles, hidden observations, audit actor …) | former member | same |
| Records about them (audit target, proposals, reports, anomalies, webhook deliveries, function errors, reviewers' notes on others' appeals, others' bans) | kept. Only a record tied to them is touched: they are its target, or it holds their id, their email or @username (whole words), or their username under a username key. In it their id reads former member, snapshots and payloads about them are cleared, and their email, @username and display name in staff-written text read "former member"; op, time, actor and the rest stay | same |
| Others' notifications, feed items, surprises and cached yearly summaries that name them | deleted | same |
| Avatar, share cards | deleted from R2 | same |
| Everything else of theirs | deleted (profile row cascade) | same |
| Auth account, sessions, identities | deleted (auth admin API) | same |

Anything left unreferenced in their R2 folders is removed by
`gc-orphan-media` after its orphan window.

## Known limits

- **Photo addresses, until the drain runs.** A kept photo under
  `observations/<their id>/…` keeps that address until the drain has moved it
  (normally within the request; else the next hourly run).
- **A reused observation id.** If someone gives a new observation the id of
  one deleted earlier whose files gc has not removed yet, and then leaves
  anonymously, those leftover files become a kept folder and gc keeps them
  (storage only; nobody's uploads are affected).
- **Mentions by other people.** What other people wrote in their own name
  stays as written, including an @mention of the person: comments,
  observation notes, and the message of someone else's ban appeal.
- **Display names are not unique.** A display name is replaced only in a
  record already tied to the person; the same name in any other record is
  someone else's and stays.
- **Usernames are unique only in exact case** (ana and Ana can both exist);
  matching follows that. A unique index on the lower-case name is a later
  change, after counting existing pairs.
- **A recent session is the second check.** Anyone holding a session signed
  in within the last 10 minutes, and knowing the (public) username, can
  delete the account. A design option for later: a short undo window before
  the drain removes the auth account.
- **Short display names** (under 3 characters) are not replaced in records
  about the person.
- **Research grade.** `recompute_consensus` only promotes, so research grade
  that was reached with the person's vote stays after it is removed.

## Former member

`public.former_member_id()` (`f0000000-0000-4000-8000-000000000001`): an auth
account with no identity (banned until 2999 on Supabase), a public profile with
every facet closed, off leaderboards. It cannot be followed or blocked and gets
no notifications, karma, badges or streaks.

## Checking

- Queue: `SELECT kind, count(*), max(attempts), max(last_error) FROM account_deletion_queue GROUP BY 1;`
  (service role). An empty queue is the normal state.
- Failures: `function_errors` where `function_name = 'account-deletion-drain'`.

## Tests

`tests/sql/account-delete.sql` (db-validate, ephemeral Postgres only) runs
both modes on a fixture with other people's rows and checks theirs are
unchanged. After each mode it scans every uuid, text and json column of
every base table in public for the person's id, username, display name and
email; only the queue (and, in anonymous mode, photo addresses) may still hold
one. It also checks that every foreign key to a user that neither cascades
nor nulls is on its list and named by `delete_account`: a new one fails there
until the function handles it. Counts of people (`admin_platform_metrics`,
the console overview) leave the former-member account out. Edge Function tests stub Supabase and R2. Nothing in tests or CI
calls a real project.
