# Private profiles: approved followers only

A member sets their profile to private in Profile → Privacy (the "Public
profile" row, level Private; `users.profile_privacy ->> 'profile' =
'private'`). From then on their observations, stats and connections open
only to:

- the member,
- their accepted followers (a block either way ends that),
- console staff (moderators and admins), whose access is unchanged.

Everyone else (signed out, signed in, pending followers, credentialed
researchers) sees none of it. People who already followed the member stay
followers; new follows are requests the member accepts or rejects from the
inbox (`follows_approval_guard` stores them as `pending`). The member
removes an existing follower from their followers page ("Remove": the
`follow` function's `remove` action deletes the follow; the person is not
told and may ask again). Blocking also ends it: a block made from now on
deletes the follow both ways (`blocks_end_follows`), no new follow is
accepted while it stands (`follows_approval_guard`), and unblocking brings
no one back. Follows kept by older blocks stay until either person ends
them; the rule closes them while the block stands.

## The rule

One function in the schema decides, and every reader uses it:

| Function | Use |
|---|---|
| `profiles_closed_to(viewer)` | The private profiles closed to the viewer, as a set. RLS policies read it as `<column> NOT IN (SELECT public.profiles_closed_to((SELECT auth.uid())))`, computed once per query and hashed. Definer: it reads the caller's follows, blocks and role, and answers only for the caller (or the service role); for anyone else every private profile is closed. |
| `profile_closed_to(target, viewer)` | The same answer for one member, for `can_see_facet()` and definer readers. |
| `accepted_follower_of(target, viewer)` | Opens the private profile's page itself (the `profile` facet) to followers, not to staff, as before. |

## What follows it

| Surface | How |
|---|---|
| Observations (map, recent, species, profile, share page, feeds, chat) | `obs_private_profile_gate`, a restrictive policy: it binds every read policy (public, credentialed researcher, collaborator, admin) |
| Identifications, photos, comments, reactions on their observations | Their policies read the observation under RLS, so they follow it |
| Writes by others (comment, react, identify) | `may_interact_with()` and the identification insert policy read the observation the same way, so they are refused |
| Validation queue, expert surfaces | `validation_queue` and the counts are invoker: a private member's observations are in the queue of their followers and staff only, so only they can identify them (the setting says so) |
| Connections | `follows_read`, `follows_public_read` (accepted edges only) |
| Badges, streak, activity | `user_badges_public_read`, `streaks_public_read`, `activity_public_read`, even if the legacy `profile_public` flag still says public |
| Profile widgets | `can_see_facet()` closes every facet |
| Profile fields (bio, region, country, counts, karma, expertise) | `member_profiles(ids)`: blank for a profile closed to the reader; pages read them there, own row included (`src/lib/member-profile.ts`, `getMyProfile()`) |
| Views and functions that list, rank or count members | None that runs with the reader's privileges reads the profile fields from the `users` columns (`tests/sql/rls.sql` `[profile-readers]` runs them with those columns off the client grants; definer functions such as `profile_pokedex_with_missing()` read them as their owner, and their unattributed counts are kept as below). `community_observers(_with_centroid)` read their rows from `community_observer_rows()` (the list's rule inside it); `profile_karma` reads karma and its date through `member_karma()` row by row; `region_species_pool_size()`, `community_active_observers_today()` and the home page's `recent_observation_ids_in_country()` filter observers with `member_ids_in_country()`; `chat_self_profile_card()`, `falta_dex_summary()` and `pending_validation_count()` read the reader's own through `member_profiles()`. Each applies `profiles_closed_to()` |
| Institutional affiliations | `affiliations_public_read` |
| Public species lists and their items, public trails | `species_lists_public_read` (`species_list_items_read` reads the list under RLS), `trails_public_read` |
| Lists, rankings and search | `community_observers`, `community_observers_with_centroid` (also behind member search and the chat observer tools), `place_top_observers`, `karma_leaderboard_30d`, `user_expertise_regional`, observer of the month (`featured_observers_public_read`): private profiles are in none, for anyone, followers included |
| `nearby_observations`, daily challenge photo | `profile_closed_to()` |
| Share card (`share-card`) | 404, as for a missing observation (`share-card/gate.ts`) |
| Darwin Core / GBIF export | Already left out private profiles (`export-dwca/archive.ts`) |
| Notifications | Payloads carry ids only; the inbox reads the observation under RLS |
| Follow digest | `digest_followee_observations` asks as the service role on the recipient's behalf |

Kept as before:

- **Unattributed aggregates** (species counts, ranges, probable taxa,
  percentiles, platform stats) still count private members' observations.
- **What they gave others.** Identifications and comments a private member
  left on other people's observations stay, under their username.
- **Collaborators** of a member read what that tier allows, as before (a
  collaborator of a private member is an accepted follower; a block ends it).

## Known limits

- **Photos are files at public addresses** (`media.rastrum.org`). Anyone who
  already has a photo's address can still open it. Rastrum stops showing
  the address; it does not move or delete the file. The same holds for
  the static share image each observation gets at upload,
  `media.rastrum.org/og/<observation id>.png` (species name, date, photo).
  The UI does not promise otherwise.
- **Cached copies.** A share card may stay in a link preview's cache for up
  to a day (`max-age=86400`).
- **Prerendered feeds.** The atom feeds (`/feed/observations.xml`) are
  built with the public key, so they follow RLS, but only change on the
  next deploy (at least weekly).
- **Staff.** Moderators and admins still see everything; the setting says
  so.
- **Leaderboard delay.** The 30-day leaderboard is a materialized view,
  refreshed every 6 hours, so a member who just went private can stay on it
  until the next refresh (the setting says so). Everything else applies on
  the next request.
- **Second step.** Some profile columns on `users` move behind a function
  in the second step.

## Guard

db-validate check 5 (`infra/lint-schema-security.sql`) fails when a
SECURITY DEFINER function anon or signed-in users can call, or a
materialized view they can read, reads `observations`, `media_files`,
`follows`, `user_badges`, `user_streaks`, `activity_events` or
`species_lists` without applying the rule, unless it is on
`tests/sql/private-profile-reader-allowlist.txt` with a reason (own rows
only, unattributed counts, returns nothing). The list only shrinks.

## Count before merging

Read only, counts only:

```bash
psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -f scripts/sql/private-profile-count.sql
```

It prints:

- how many profiles are private and how many observations they have,
- how many of those observations are public today,
- how many accepted followers, requests and collaborators they have,
- what non-followers left on their observations (stays, but its authors no
  longer see it),
- what the private members gave others.

## Tests

`tests/sql/rls.sql`, section "Private profiles", covers each reader against
these viewers:

- owner,
- accepted follower,
- blocked follower,
- pending follower,
- stranger,
- signed out,
- credentialed researcher,
- moderator.
