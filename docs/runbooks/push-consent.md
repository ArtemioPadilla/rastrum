# Push consent (Profile → Notifications)

Every Web Push that `streak-push` and `kairos-fire` send goes through
`supabase/functions/_shared/push-consent.ts` first. The check answers one
question: may we send this person this push now?

## What it checks

1. **Quiet hours:** `users.notification_prefs.quiet_hours` holds `{start,
   end}` in whole hours. The settings page shows 22:00–07:00 until the
   person changes it, so those defaults apply when the key is missing.
   `start == end` means no quiet hours. The hours are read in the push
   subscription's timezone, else `users.timezone`, else UTC. A push due
   inside quiet hours is skipped, not queued.
2. **The push's own toggle**, through
   `notification_prefs_get(uid, 'push', trigger)`. A missing key means on,
   the opt-out model the page documents.

| Push | Function | Trigger key |
|---|---|---|
| Streak reminder | streak-push | `streak_reminder` |
| Golden hour | kairos-fire | `kairos_golden_hour` |
| After rain | kairos-fire | `after_rain` |
| Lunar event | kairos-fire | `lunar_event` |
| Day-3 nudge | kairos-fire | `day3_nudge` (no toggle on the page yet: on unless set to false) |

## Streak reminders and timezones

With body `{"mode":"hourly"}` (an hourly cron at :55), streak-push handles
a push subscription only in the run where the subscription's local time
is 19:xx, so every timezone gets one reminder at 19:55 local, outside the
default quiet hours. With any other body it keeps the original once-a-day
run (01:55 UTC) for every subscription; there, UTC-3 is at 22:55, inside
the default quiet hours, so those reminders are held. The cron moves to
hourly with that body in a follow-up, shipped after this version is
deployed (an hourly cron calling an older version would remind everyone
every hour).

## Fail closed

If the preference cannot be read (the RPC errors or returns anything but
a boolean, or the `users` row is missing), the push is **not** sent. Each
run reports the count as `pref_unknown` in its response and writes one
`function_errors` row (`code = 'pref_unknown'`, severity warn) with the
count only, never a user id. The responses also carry `pref_off` and
`quiet_hours`.

Why: `notification_prefs_get` was called from #870 on but never created.
Every call errored, the callers only skipped on an explicit `false`, and
people who had turned pushes off still got them.

## The SQL function

`public.notification_prefs_get(p_uid uuid, p_channel text, p_trigger text)
RETURNS boolean`: `LANGUAGE sql STABLE`, security invoker, search_path
pinned. It returns `COALESCE((notification_prefs -> channel ->> trigger)::boolean,
true)`. Only `service_role` can execute it, because it answers for any
user id. Tests: the `notification-prefs-*` blocks in `tests/sql/rls.sql`.

`tests/unit/edge-function-rpcs-exist.test.ts` fails when an Edge Function
calls an RPC that `supabase-schema.sql` does not define. That is how this
went unnoticed.
