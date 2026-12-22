# Platform-wide AI sponsor pool (M32, #115) — runbook

> **Spec:** [`docs/specs/modules/32-multi-provider-vision.md`](../specs/modules/32-multi-provider-vision.md) (M32 includes both multi-provider + the pool).
> **Schema:** `sponsor_pools`, `pool_consumption`, `consume_pool_slot()` RPC.
> **Status:** backend + UI shipped 2026-04-30 (PRs #143 + #215). Crons for monthly reset + ledger vacuum shipped (PR #207).
> **Hidden 2026-12-22:** no new pools or donations in the UI (`sponsorPools` and `thirdPartySponsorship` in `src/lib/hidden-features.ts`). Existing pools keep serving `identify` and stay pausable by their donors; nothing in the database changed. Delete the line from `HIDDEN` to bring it back. Only the UI is gated: the `sponsorships` Edge Function still accepts a new pool or a higher cap from a direct call or an old cached page.

A sponsor donates N calls to a shared pool that any user of the
platform can draw from — without a 1-to-1 sponsorship. Pool
beneficiaries are anonymous to the sponsor (only aggregate stats
visible).

## Resolution order in `identify`

```
1. BYO key (client_keys.anthropic) — always wins
2. User's personal M27 sponsorship → uses preferred_model + endpoint
3. Platform pool — consume_pool_slot() round-robin
4. Skip Claude (PlantNet only)
```

`consume_pool_slot()` is `SECURITY DEFINER` + `FOR UPDATE SKIP
LOCKED`, atomically picks an active pool with capacity AND the
caller is under their `daily_user_cap`. Returns NULL if either
check fails — no error thrown, the cascade falls through.

## Create a pool from the UI (PR #215)

Navigate to `/{en,es}/profile/sponsoring/`, scroll to the
**Platform pool** section, click **Donate to pool**. Pick a
credential, set total cap + preferred model + per-user daily cap,
optionally tick **Reset `used` on the 1st of every month**.

The pool appears in the inline list with a progress bar, marked
**Awaiting approval**: a new pool starts as `pending` and serves nobody
until an admin approves it (next section). Once it is active, use the
inline **Pause** / **Resume** buttons to toggle its status without
revoking the credential.

## Approve a pool (admin)

A pool sends other users' photos and coordinates to its sponsor's
credential, so it is reviewed first. Check the credential's provider
and endpoint, then run the `pool.approve` action through the admin
dispatcher (`supabase/functions/admin/`, admin role, audited as
`pool_approve`) with `{ "pool_id": "<uuid>" }`. It moves the pool from
`pending` to `active`; anything else is refused.

The database enforces the rest: a client can name only `sponsor_id`,
`credential_id`, `total_cap`, `preferred_model`, `daily_user_cap` and
`monthly_reset` on insert (status, usage and timestamps are the
server's), cannot move a pool out of `pending`, and a credential's
`endpoint` must be on the provider's own hosts (an `*.openai.azure.com`
or `*.cognitiveservices.azure.com` URL for Azure, `api.openai.com` for
OpenAI, a bare region name for Bedrock and Vertex, empty otherwise):
`public.ai_endpoint_allowed()` in the schema and `ENDPOINT_PATTERNS` in
`_shared/vision-provider.ts`.

## Create a pool via SQL (alternative)

For batch operations or scripted setup:

```sql
INSERT INTO public.sponsor_pools (
  sponsor_id, credential_id, total_cap, monthly_reset,
  preferred_model, daily_user_cap, status
)
SELECT auth.uid(),
       (SELECT id FROM public.sponsor_credentials WHERE label = 'My Anthropic key'),
       1000,                       -- total_cap: donate 1000 calls
       true,                       -- monthly_reset: cron auto-resets `used` on the 1st (PR #207)
       'claude-haiku-4-5',         -- preferred_model
       10,                         -- daily_user_cap per beneficiary
       'active';
```

Run as an operator (service_role / `make db-psql`), this is the
approval too. The same statement from a signed-in client is refused,
because `status` is not a client column.

`monthly_reset = true` is now honoured by the
`sponsor_pools_monthly_reset` cron (00:05 UTC on the 1st of each
month). The cron resets `used = 0` and flips `exhausted` →
`active` for any pool with the flag.

## Read aggregate stats (sponsor view)

```sql
SELECT id, total_cap, used, daily_user_cap, status, created_at
  FROM public.sponsor_pools
 WHERE sponsor_id = auth.uid();
```

Top-detected taxa via this pool (privacy-safe — no beneficiary IDs):

```sql
SELECT t.scientific_name, COUNT(*) AS detections
  FROM public.observations o
  JOIN public.taxa t ON t.id = o.primary_taxon_id
  -- Pool consumption isn't joined to ai_usage in v1 — this query
  -- assumes the operator filters by date/sponsor manually. v1.1
  -- adds a join column on ai_usage.pool_id.
 WHERE o.created_at >= now() - interval '30 days'
 GROUP BY t.scientific_name
 ORDER BY detections DESC
 LIMIT 20;
```

## Pause / resume a pool

```sql
-- Pause (calls fall through to "skip Claude" until resumed)
UPDATE public.sponsor_pools SET status = 'paused' WHERE id = '<uuid>' AND sponsor_id = auth.uid();

-- Resume
UPDATE public.sponsor_pools SET status = 'active' WHERE id = '<uuid>' AND sponsor_id = auth.uid();

-- Mark exhausted manually (when the underlying credential is being revoked)
UPDATE public.sponsor_pools SET status = 'exhausted' WHERE id = '<uuid>' AND sponsor_id = auth.uid();
```

## Per-user daily cap

Default: 10 calls/day per beneficiary. Anti-Sybil floor — heavy
users hit the cap and fall through to "skip Claude".

To raise the cap for a specific pool (e.g. researcher pool with
trusted users):

```sql
UPDATE public.sponsor_pools
   SET daily_user_cap = 50
 WHERE id = '<uuid>' AND sponsor_id = auth.uid();
```

The cap is enforced atomically by `consume_pool_slot()` — no
client-side check is honoured. A user can read their own
`pool_consumption` rows but cannot write to them (RLS
default-deny on INSERT for `authenticated`; only `service_role`
writes via the RPC).

## Vacuum the consumption ledger

`pool_consumption` accumulates one row per (user, day) pair. Old
rows past the rolling reset window are dead weight. Until the v1.1
cron lands, run periodically:

```sql
DELETE FROM public.pool_consumption
 WHERE day < current_date - 90;
```

90 days is generous; a 30-day window is also reasonable since the
daily cap only consults `day = current_date`.

## Privacy invariant

Sponsors **never** see which user_ids consumed their pool via the
legacy `pool_consumption` table (queryable by service_role only and
self-only).

Issue #468 (PR landing 2026-05-07) added an explicit sponsor-side
beneficiary list backed by a new `pool_user_usage(pool_id, user_id,
day, count)` table. Reads gated by:

- RLS owner-read: `EXISTS (sponsor_pools sp WHERE sp.id = pool_user_usage.pool_id AND sp.sponsor_id = auth.uid())`
- `pool_beneficiaries(p_pool_id, p_since)` RPC (`SECURITY DEFINER`)
  re-checks `sponsor_id = auth.uid()` before returning rows.

The list shows username + display_name + total_calls + last_seen,
limited to a rolling 30-day window. Donors can use this to identify
heavy beneficiaries for follow-up; it is NOT a real-time observability
tool.

## Soft-delete

`sponsor_pools.deleted_at` (added in PR for #468) is a tombstone
column. Pools with `deleted_at IS NOT NULL` are excluded from
`consume_pool_slot()`, the read RLS policy, and `claude_eligibility()`.
History (`pool_user_usage`, `pool_usage_daily`, audit) is preserved
because hard-delete would cascade those rows away.

To resurrect a soft-deleted pool (manual ops only):

```sql
UPDATE public.sponsor_pools
   SET deleted_at = NULL, status = 'paused'
 WHERE id = '<uuid>' AND sponsor_id = auth.uid();
```

## Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `consume_pool_slot()` always returns empty | No pool with `status='active'` AND `used < total_cap`, OR caller hit their daily cap | Verify a pool exists; check `pool_consumption` for the caller's day |
| Sponsor-side dashboard shows `used` not incrementing | `consume_pool_slot()` raised an exception inside the EF — check `[identify] consume_pool_slot failed` warnings in EF logs | Ensure `service_role` has EXECUTE on the RPC; check Vault decryption isn't failing |
| Pool exhausted but `status` still `active` | The "mark exhausted" UPDATE inside the RPC is best-effort and races with the `used + 1` UPDATE in pathological concurrency | Run the manual exhaust UPDATE above |

## Shipped 2026-04-30 (v1.1 follow-ups)

- UI for "Donate to platform pool" + inline progress bar + Pause/Resume (PR #215 / issue #152)
- `sponsor_pools_monthly_reset` cron — 1st of month at 00:05 UTC, resets `used` to 0 + flips `exhausted` → `active` (PR #207 / issue #153)
- `pool_consumption_vacuum` cron — daily at 03:30 UTC, drops rows > 90 days (PR #207 / issue #154)

## v1.1 follow-ups (still open)

- Sponsor dashboard with top-detected-taxa breakdown — needs `ai_usage.pool_id` column
- Pool karma incentives (donate calls → earn karma)
- `ai_usage.pool_id` column so per-pool taxon stats can join cleanly
