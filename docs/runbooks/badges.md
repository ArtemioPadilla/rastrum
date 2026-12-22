# Badges: catalogue, seed and rules

The badge catalogue is the `public.badges` table. Its rows come from
[`docs/specs/infra/seed-badges.sql`](../specs/infra/seed-badges.sql); the
nightly `award-badges` Edge Function reads each badge's `rule_json` and
inserts `user_badges` rows for everyone who qualifies. It never revokes.

## How the seed reaches production

Like every seed, through `db-apply.yml` and a key check after it; see
[`seeds.md`](seeds.md). By hand: `make db-seed-badges`, after the schema.
To check production without applying anything:

```bash
bash scripts/check-seed.sh badges "$SUPABASE_DB_URL"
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
