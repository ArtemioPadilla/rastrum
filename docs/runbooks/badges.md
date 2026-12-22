# Badges: catalogue, seed and rules

The badge catalogue is the `public.badges` table. Its rows come from
[`docs/specs/infra/seed-badges.sql`](../specs/infra/seed-badges.sql); the
nightly `award-badges` Edge Function reads each badge's `rule_json` and
inserts `user_badges` rows for everyone who qualifies. It never revokes.

## How the seed reaches production

- **On merge.** `db-apply.yml` applies the seed after the schema whenever
  `seed-badges.sql` or `supabase-schema.sql` changed since the last
  successful apply, and on every manual dispatch. An error fails the job.
- **Then it checks.** `scripts/check-badge-seed.sh` reads the keys from the
  seed file and fails if any is missing from the database. It prints counts
  and badge keys only. Badges in the database that the file does not list
  are reported, not failed.
- **Before merge.** `db-validate.yml` applies the seed twice on the
  throwaway database and runs the same check with `--exact`.
- **By hand.** `make db-seed-badges` still works; run it after the schema.

To check production without applying anything:

```bash
bash scripts/check-badge-seed.sh "$SUPABASE_DB_URL"
```

## Adding a badge

1. Add a row to `seed-badges.sql` (key, names, descriptions, category,
   tier, `rule_json`).
2. If its `rule_json.type` is new, add the case to
   `supabase/functions/award-badges/index.ts` and its predicate to the
   schema; `tests/unit/award-badges-rule-coverage.test.ts` fails otherwise.
3. Merge. The next `db-apply` run inserts it; the next nightly
   `award-badges` run awards it to everyone already eligible, all at once.

## Hidden badges (easter eggs)

`badges.hidden = true` keeps a badge off catalogue surfaces (the home
"next badge" card) until someone earns it; earned badges show like any
other. The seed's last statement sets the flag from its own list of keys
(`midnight_owl` today), so edit that list to hide or reveal one. Any new
surface that lists unearned badges must filter `hidden = false`.

## Changing a rule

The seed's `ON CONFLICT` updates names, descriptions, category and tier,
but **never `rule_json`**, by design: re-applying the seed must not quietly
change who qualifies for a badge people already hold. Editing the rule in
the file therefore changes fresh databases only, not production.

- **The meaning changes** (a different threshold, a different taxon): add a
  new key with the new rule, and retire the old one by setting
  `retired_at` (`award-badges` skips retired badges; earned rows stay).
- **A fix that keeps the meaning** (a wrong parameter name, a typo in a
  kingdom): edit the rule in the seed so fresh databases match, and in the
  same PR add an explicit, idempotent statement after the `INSERT`:

  ```sql
  UPDATE public.badges
     SET rule_json = '{"type":"…"}'
   WHERE key = '…' AND rule_json IS DISTINCT FROM '{"type":"…"}'::jsonb;
  ```

  Remember that badges are not revoked: tightening a rule leaves badges
  already awarded under the old one in place.
