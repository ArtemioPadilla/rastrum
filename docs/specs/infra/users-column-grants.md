# `public.users` column-level GRANT inventory

**Last verified:** 2026-04-29 (after M26 follower counters landed via PR #68)

The `public.users` table has a column-level UPDATE GRANT to the
`authenticated` role to prevent self-elevation of fields like
`is_expert` / `karma_total` / streak counters via a hand-crafted
PostgREST call. RLS WITH CHECK can only gate rows, not columns —
this GRANT pattern is the actual mechanism. Authoritative SQL lives
in `docs/specs/infra/supabase-schema.sql` near the
`grants_locked_columns` block (search for
`REVOKE UPDATE ON public.users FROM authenticated`).

When you add a new trigger, function, or column that needs to write
to `users`, **check this table first**. If the column you want to
update is in the *locked* set, the function must run as
`SECURITY DEFINER` (bypasses the GRANT) — otherwise the write fails
with `permission denied for table users` and rolls back the parent
operation. This is exactly the bug that broke the M26 `follow` Edge
Function until PR #68: `tg_follows_counter` ran as INVOKER and tried
to update `follower_count`, which is locked.

## Writable by `authenticated` (column-level UPDATE granted)

These are the user-controllable profile fields. A signed-in user can
PATCH their own row through PostgREST, gated by RLS on row.

| Column | Type | Used by |
|---|---|---|
| `username` | text (unique, regex-checked) | Profile edit, username generator |
| `display_name` | text (≤80 chars) | Profile edit |
| `bio` | text (≤500 chars) | Profile edit |
| `avatar_url` | text | Profile edit (R2 upload) |
| `region_primary` | text | Profile edit |
| `preferred_lang` | text (enum: es/en/zap/mix/nah/myn/tzo/tze) | Language selector |
| `observer_license` | text (enum: CC BY 4.0 / CC BY-NC 4.0 / CC0) | Profile edit |
| `profile_public` | boolean | Legacy (m08); superseded by `profile_privacy` but still writable |
| `gamification_opt_in` | boolean | Settings → Preferences |
| `streak_digest_opt_in` | boolean | Settings → Preferences |
| `profile_privacy` | jsonb | PrivacyMatrix component (m25) |
| `dismissed_privacy_intro_at` | timestamptz | "Got it" button on the privacy intro banner |
| `expert_taxa` | text[] | Self-declared expertise (read-only metadata; expert status itself is gated separately) |
| `country_code` | text (ISO-3166 alpha-2) | Profile edit (m28 community discovery) |
| `country_code_source` | text ('auto' / 'user') | Profile edit (m28); flipped to 'user' on every save so the "inferred from your region" badge disappears |
| `hide_from_leaderboards` | boolean | Profile edit (m28); inverted UI ("Show me in community discovery and leaderboards") |

## Locked (UPDATE blocked at column level)

These columns are written ONLY by SECURITY DEFINER functions, admin
flows, or system triggers. A direct `update users set <col> = …`
from `authenticated` is denied.

| Column | Writer | Why locked |
|---|---|---|
| `id` | `auth.users` FK | Primary key, immutable |
| `created_at` / `joined_at` | column DEFAULT now() on INSERT | Audit columns; immutable after creation |
| `updated_at` | `tg_users_touch_updated_at` BEFORE UPDATE trigger | Audit column; trigger sets `NEW.updated_at = now()` so clients shouldn't touch it (and the GRANT prevents it). Bug surfaced when ProfileEditForm was setting it from the client → 403. |
| `is_expert` | `expert_applications` admin flow + `is_expert_in()` SQL + `sync_user_role_flags()` trigger (SECURITY DEFINER) | Self-elevation would let anyone weight their votes |
| `credentialed_researcher` / `credentialed_at` / `credentialed_by` | admin grant + `sync_user_role_flags()` trigger (SECURITY DEFINER) | Researcher flag; opens row visibility, never precise coords |
| `karma_total` / `karma_updated_at` / `vote_count` | karma engine triggers (SECURITY DEFINER) | Self-bump would game leaderboards + vote weighting |
| `grace_until` | karma onboarding (SECURITY DEFINER) | Backfilled to `created_at + 30 days`; users shouldn't extend their own grace period |
| `observation_count` | `tg_observation_count` trigger | Denormalised stat; trigger keeps it consistent |
| `last_observation_at` | `tg_observation_count` trigger | Same |
| `stats_cached_at` / `stats_json` | nightly stats refresh job | Server-rolled aggregates |
| `follower_count` / `following_count` | `tg_follows_counter` trigger (SECURITY DEFINER, M26) | Self-bump would inflate social-graph signal |

> **Note (#1071 — service_role column grant):** As of #1071, `service_role`
> additionally holds `UPDATE (is_expert, credentialed_researcher) ON public.users`
> via an explicit `GRANT` immediately after the `user_roles_sync_flags` trigger
> definition. This makes the `sync_user_role_flags()` SECURITY DEFINER path
> self-healing against function-owner drift (a function's OWNER must hold the
> column privilege for SECURITY DEFINER to bypass the authenticated REVOKE).
> This is NOT a privacy regression — `service_role` is the trusted backend role
> used only by Edge Functions and server-side jobs, never the browser-facing
> `authenticated` role.

## Readable by `anon` (column-level SELECT)

RLS `users_public_read` admits every row, so for signed-out readers the
column grant is the only gate. The authoritative list is the
`ANON: USERS COLUMN-LEVEL SELECT` block at the end of
`supabase-schema.sql` (it must stay after the blanket
`GRANT SELECT ON ALL TABLES … TO anon`, which re-grants on every apply).
**A new column is private to anon unless added there.**

| Column(s) | Needed by (signed out) |
|---|---|
| `id`, `username`, `avatar_url` | Every surface that names an observer: profile, explore, discover, share/obs, comments, followers/following, og-card |
| `bio`, `region_primary`, `joined_at`, `credentialed_researcher`, `follower_count`, `following_count` | Public profile header |
| `karma_total`, `karma_updated_at` | Profile karma, comments, explore, `profile_karma` view |
| `country_code`, `expert_taxa`, `is_expert`, `observation_count`, `species_count`, `obs_count_7d`, `obs_count_30d`, `last_observation_at`, `hide_from_leaderboards` | `community_observers` view, home recent strip, active-observers / region-pool RPCs |
| `profile_public`, `profile_privacy` | Real-name gating in explore / share / og-card; `can_see_facet()` (SECURITY INVOKER) reads `profile_privacy` |
| `gamification_opt_in` | Subqueries in the `user_badges` / `user_streaks` public-read RLS policies and the `user_expertise_regional` view: a visibility switch whose effect is public |

`display_name` is on neither list, for anon or authenticated: names follow
each member's `real_name` setting, which only `member_name()` /
`member_names()` apply (SECURITY DEFINER; a member always gets their own).
Pages ask for usernames and then for names (`src/lib/member-name.ts`,
`getMyProfile()` for the reader's own). The same goes for
`karma_leaderboard_30d`, a materialized view whose grants are column by
column for both roles. `tests/unit/member-name.test.ts` fails on a client
column list that asks for the name.

The profile fields (`bio`, `region_primary`, `country_code`, `joined_at`,
`is_expert`, `expert_taxa`, `karma_total`, `karma_updated_at`, the counts,
`last_observation_at`, `follower_count`, `following_count`) are still on both
lists, but nothing a browser runs reads them from the table any more, in a
select, an embed, a filter or an ordering: pages through `member_profiles()`
(`getMyProfile()` for the reader's own, `MY_PROFILE_FIELDS`) and
`admin_new_member_count()` (console overview), views and functions through
`member_profiles()`, `member_karma()`, `community_observer_rows()` and
`member_ids_in_country()`, each of which leaves out a profile closed to the
reader. `tests/unit/profile-fields-off-users.test.ts` holds the list and
fails on a direct read. They come off the lists once every open page has
those reads.

Everything else (birthday, centroid, timezone, notification and opt-in
preferences, activity timestamps, credential bookkeeping, …) is not
readable by anon. Client code reads `users` with explicit column lists
(`USER_PROFILE_COLUMNS` for the signed-in user's own row); guarded by
`tests/unit/users-select-explicit.test.ts` and `tests/sql/rls.sql`
(`anon-users-*`).

## Readable by `authenticated` (column-level SELECT)

Signed-in users read other users' public columns through the table and
**their own** private columns only through `get_my_profile()` (SECURITY
DEFINER, returns the caller's row; client: `getMyProfile()` in
`src/lib/my-profile.ts`). `authenticated` gets the anon list plus:

| Column | Needed by |
|---|---|
| `display_name` | Names in feeds, comments, profiles, console |
| `centroid_geog` | `community_observers_with_centroid` (M28 Nearby, signed-in only) and `community_observers_nearby()` |
| `observer_license` | Moderation console: filter / show observers' default licence |

The narrowing runs right after the blanket `GRANT … ON ALL TABLES` near the
top of `supabase-schema.sql` (`USERS: NARROW SELECT RIGHT AFTER THE BLANKET
GRANTS`), so neither role holds full read access during an apply or after an
apply that stops part-way:

1. anon, in its own block: revoke table-level and every column, grant the
   anon list (existing columns only).
2. authenticated, guarded: it first checks, as authenticated for an existing
   user, that `get_my_profile()` and the client's table read work; then
   revokes and grants; then checks again (own private columns, client read,
   `birthday` denied, an UPDATE filtered on `id`). Any failure rolls the whole
   block back and stops the apply with authenticated's access unchanged.

The end-of-file blocks (`ANON: …`, `AUTHENTICATED: USERS COLUMN-LEVEL
SELECT`) restate the lists as plain grants for columns added later in the
file. `tests/unit/users-select-explicit.test.ts` keeps all lists equal to
`MY_PUBLIC_COLUMNS` (anon's without `display_name`). `scripts/db-sentinel.sql` repeats the live check against
the final grants after every apply (including the `notification_prefs`
update); `tests/sql/rls.sql` (`auth-users-*`) asserts the exact grant,
cross-user denials and every settings write.

Filters and sorts need SELECT too: a client query on `users` must not
filter or order by a private column (`.gte('created_at', …)` would fail for
authenticated; use `joined_at`). Guarded by
`tests/unit/users-private-reads.test.ts`.

## Pattern checklist for new triggers / functions

When adding code that writes to `users`, work through this:

1. **Identify the column.** Find the row in the inventory above.
2. **Writable column?** No special handling — invoker permissions
   suffice. The function can be `SECURITY INVOKER` (default).
3. **Locked column?** The function MUST be `SECURITY DEFINER`. Add
   `SET search_path = public` in the same statement (defense against
   search-path manipulation). Drop a one-line comment explaining
   *which locked column* drove the choice — future readers will
   thank you.
4. **Adding a new locked column?** Update this doc + add a brief
   comment on the column's `ADD COLUMN IF NOT EXISTS` line in
   `supabase-schema.sql`.
5. **Adding a new writable column?** Update both this doc AND the
   `GRANT UPDATE (…) ON public.users TO authenticated` block. They
   must stay in lock-step.

## Why we have this pattern

RLS is row-level: it gates *which rows* an actor can read, write, or
delete. It cannot gate *which columns* an actor can update on a row
they otherwise own. Without column-level GRANTs, a signed-in user
could craft a PATCH against their own row and flip
`is_expert = true`, `karma_total = 999999`, etc. — all of which are
their own row, all of which RLS would happily allow.

Column-level GRANTs are Postgres's native answer to this. They're
verbose to maintain (every new locked column = one more line to
review) but the alternative — a separate "user-private" view that
authenticated users update through, with a security-definer trigger
that enforces field-level write rules — is significantly more code
for the same result.

The brittleness Nyx flagged in PR #68 is real: as more triggers
touch `users`, more of them will need `SECURITY DEFINER`, and a
forgotten one fails silently (the parent INSERT just rolls back).
This doc is the inventory we'll consult before writing the next one.
