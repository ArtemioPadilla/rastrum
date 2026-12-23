# Streak Freeze Runbook (#866)

## Overview

Streak freezes are auto-consumed credits that preserve a user's streak when they miss a day. Introduced in v1.5 to reduce rage-quit churn (Duolingo-style; ~13% lift in 7-day retention on streak cohort).

## How It Works

1. **Earning:** +1 freeze is granted every 7-day streak milestone (cur_streak % 7 == 0). Hard cap: **2**.
2. **Consuming:** When `recompute_streak` detects a missed day (the member's today minus `last_qualifying_day` is more than 1), it checks `streak_freezes_available`. If > 0: streak is preserved, freeze decremented, `streak_freeze_used` incremented, and a `karma_events` row is inserted with `reason='streak_freeze_consumed'` and `delta=0`.
3. **Reset:** If `streak_freezes_available == 0` at miss time, streak resets to 0 as before.

## Whose day

Every streak day, "today" and "yesterday" is the member's own calendar day,
not UTC's (an observation at 19:00 in Mexico is 01:00 UTC the next day).
`member_day_zone(uid)` gives their zone: `users.timezone` when Postgres
knows it, else the zone of their most recent push subscription. Without
one, `local_day()` uses solar time at a longitude: the observation's own,
or for "now" where they last observed. In Mexico solar time runs up to an
hour behind the clock, so an observation in the first minutes after
midnight can count for the day before; a zone in Profile avoids it. The
page (`my_local_day()`), the streak reminder (`members_day()`) and the
birthday badge ask the same functions, so they agree with the streak.

`scripts/sql/streak-day-rule-change.sql` counts (read-only, counts only)
how many streaks the UTC rule and the member's-day rule give differently.

## Schema Columns (user_streaks)

| Column | Type | Default | Notes |
|--------|------|---------|-------|
| `streak_freezes_available` | `smallint` | 0 | Hard cap 2; decremented on use |
| `streak_freezes_used` | `integer` | 0 | Lifetime count (transparency) |
| `streak_freeze_last_used_at` | `timestamptz` | null | Shown in freeze ledger |

## Database Function

`public.recompute_streak(p_user_id uuid)` — SECURITY DEFINER, REVOKED FROM PUBLIC, GRANTED TO service_role.

Called nightly by the `recompute-streaks` Edge Function.

## UI

- **Home streak pill** (`HomeWidgets.astro`): shows ❄️ + count badge when `streak_freezes_available > 0`. Hidden at 0 (no shaming).
- **Profile freeze ledger** (`ProfileView.astro`): `<details>` disclosure showing available count, last used date, and lifetime count. Tooltip explains mechanic *before* it's needed (Fogg honesty principle).

## Operator Notes

### Granting freezes manually

```sql
UPDATE public.user_streaks
SET streak_freezes_available = LEAST(streak_freezes_available + 1, 2)
WHERE user_id = '<uuid>';
```

### Checking freeze audit trail

```sql
SELECT created_at, delta, reason
FROM public.karma_events
WHERE user_id = '<uuid>' AND reason = 'streak_freeze_consumed'
ORDER BY created_at DESC;
```

### Resetting a user's freeze state

```sql
UPDATE public.user_streaks
SET streak_freezes_available = 0
WHERE user_id = '<uuid>';
```

## Out of Scope (v1.5)

- Streak repair (retroactive) — v2.0
- Vacation mode (multi-day pause) — v2.0
- Push notification on freeze consumption — v1.6 (after #800 ships)
