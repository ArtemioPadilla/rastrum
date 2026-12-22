# Backups

The **Weekly backup** workflow (`.github/workflows/backup.yml`, Sundays 05:23
UTC) dumps the database, restores the dump into an empty Postgres and compares
the row counts, encrypts it for a public key whose private half only the owner
has, stores it in a private R2 bucket and reads it back. It also copies the
photos and audio there.

**Until the settings below exist it stores nothing.** The run then shows a
warning, and the Monday maintainer digest says `Backup: none stored in the
last runs`. The digest looks for the `stored` job, not for a green run.

## What is in a copy

| | |
|---|---|
| Database | Every schema except the ones Supabase or Postgres manage, so a schema added later is included. Rights and policies too |
| Accounts | `auth.users` and `auth.identities`: people can sign in again. No sessions, tokens or codes: a backup cannot be used to sign in |
| Photos and audio | Everything in the media bucket except `models/`, `maps/` (rebuilt or downloaded again) and `trash/` |
| **Not in it** | The vault (`cron_secret`, `sponsorships_cron_token`), Edge Function secrets, dashboard settings (sign-in providers, SMTP, redirect URLs), Supabase Storage files (production uses R2) |

Database copies are kept 90 days. A photo its author deletes leaves the copy
at the next run and waits 90 days in `media-removed/`. A run that would remove
more than 500 files stops there instead, so an emptied bucket cannot empty its
backup.

Row counts may differ by 5 rows or 1 % per table, because people keep using
the site between the count and the dump. A missing table, function, policy or
trigger stops the run before anything is stored.

## Turn it on (once, about 15 minutes)

1. **A key pair, on your own computer.** Install [age](https://github.com/FiloSottile/age)
   (`brew install age`, `winget install FiloSottile.age`, `apt install age`) and run:

   ```bash
   age-keygen -o rastrum-backup-key.txt
   ```

   Save that file in your password manager, and a second copy somewhere that
   isn't this computer. **Without it no copy can ever be opened.** It never
   goes to GitHub, to Cloudflare or into a chat. The line it prints,
   `Public key: age1…`, is not secret.
2. **A bucket.** Cloudflare → R2 → Create bucket, for example
   `rastrum-backup`. No public domain, no `r2.dev` address.
3. **A token for that bucket only.** R2 → Manage API tokens → Create:
   *Object Read & Write*, applied to `rastrum-backup` only.
4. **Four settings in GitHub**: Settings → Secrets and variables → Actions.

   | Kind | Name | Value |
   |---|---|---|
   | Variable | `BACKUP_AGE_RECIPIENT` | the `age1…` public key |
   | Variable | `BACKUP_R2_BUCKET` | the bucket's name |
   | Secret | `BACKUP_R2_ACCESS_KEY_ID` | from step 3 |
   | Secret | `BACKUP_R2_SECRET_ACCESS_KEY` | from step 3 |

   With only some of them the run fails and names what is missing.
5. **Run it**: Actions → Weekly backup → Run workflow. The `stored` job must
   appear.
6. **Open one copy.** Until you have done this you don't know that your key
   works. Download the newest file under `database/` and run:

   ```bash
   age -d -i rastrum-backup-key.txt -o copy.tar rastrum-….tar.age
   tar -tf copy.tar     # database.dump tables.tsv extensions.tsv roles.tsv
   ```

   Delete `copy.tar` afterwards: it holds everyone's data in the clear.
7. **Privacy page.** Add a line saying that copies are kept up to 90 days
   after something is deleted.

R2 charges for storage beyond its free 10 GB, counted across all buckets, so
the photo copy uses twice the space. Repeat step 6 twice a year.

`Run workflow` with **rehearse** ticked dumps and checks the restore without
storing anything. It needs none of the four settings.

## Restore

Into a **new, empty** Supabase project. The command refuses any other: to
undo a mistake in production, restore into a new project and copy the rows
you need from there.

1. Decrypt the newest copy (step 6 above) and unpack it:
   `mkdir copy && tar -C copy -xf copy.tar`.
2. Create the project, on the same Postgres major version (17).
3. Restore. It loads the accounts first, then the rest, and compares counts:

   ```bash
   bash scripts/backup-db.sh restore copy "$NEW_DB_URL"
   ```

4. **The project's address is written in the code.** On a branch, replace the
   old reference with the new one in every file that `git grep -l
   reppvlqejgoqvitturxp` lists (schema, cron jobs, workflows, a few pages).
5. In the new project's Vault create `cron_secret`
   ([`cron-secret-rotation.md`](cron-secret-rotation.md)) and
   `sponsorships_cron_token`. Then, with `SUPABASE_DB` pointing at the new
   project, `make db-apply` and `make db-cron-schedule`. This also replaces
   the restored functions that still call the old address.
6. In GitHub change `SUPABASE_DB_URL`, `PUBLIC_SUPABASE_URL`,
   `PUBLIC_SUPABASE_ANON_KEY` and the service-role key, merge the branch, and
   run `deploy-functions.yml` with `function=all` and `sync_secrets=true`.
   `CRON_SECRET` must match the one in the Vault.
7. In the dashboard: sign-in providers, SMTP, Site URL and redirect URLs.
   Everyone signs in again.
8. **Repeat the deletions made since the copy**: accounts, observations and
   photos that people deleted in between come back with a restore.
9. If the media bucket was lost too, copy `media/` back with
   `rclone sync backup:<bucket>/media media:<media bucket>`.
10. Delete the decrypted files.

## What was rehearsed

| Step | Run? | How |
|---|---|---|
| Dump, restore check, encrypt, decrypt with a throwaway key | Yes | `scripts/backup-selftest.sh`, on every pull request that touches these files |
| A copy with missing rows, or with one function missing, is refused | Yes | Same |
| Dump of production and its restore check | Yes | `rehearse` run on 2026-12-22: 93 tables, 3,975 rows, all matching; 1.2 MB, nothing stored |
| `restore` into a new project, then the schema file again; refusal of a database in use | Yes | Same, on plain Postgres with the CI stand-in for Supabase's own objects |
| `restore` into a real new Supabase project | No | Needs a second project |
| Storing, reading back, the 90-day rules, the 500-file stop | Rules only | With local folders. First real run: step 5 |
