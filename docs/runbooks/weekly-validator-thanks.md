# Weekly validator thank-you

Every Monday at 06:17 UTC the `weekly-validator-thanks` cron job
(`docs/specs/infra/cron-schedules.sql`) calls the `weekly-expert-lottery`
Edge Function. It draws one active validator at random and sends them a
thank-you note in the inbox.

It is **recognition only**. There is no prize, nothing to claim and nothing
to redeem. The column `weekly_validator_rewards.claimed_at` exists from an
earlier design and stays unused. The function name and the notification
kind (`expert_id_lottery_win`) are kept so the rows already written stay
valid.

## The rule

- **Eligible:** at least 3 accepted IDs in the 7 days before the run. An
  accepted ID is a `consensus_win` karma event, which `recompute_consensus`
  writes with a server timestamp for every voter who agreed when an
  observation reached research grade. It cannot be forged from the client.
- **Excluded:** active bans (`user_bans`), merged-away accounts
  (`deleted_merged_*` usernames), and last week's person, unless nobody
  else is eligible.
- **The draw:** uniform, from the platform CSPRNG. More IDs do not raise
  anyone's odds.
- **One per ISO week:** a unique index on `week_iso`. A second run in the
  same week awards nobody new; it only finishes whatever part of the award
  a failed run left out.

## What is written

1. A `weekly_validator_rewards` row (`week_iso`, `user_id`).
2. A `karma_events` row with `reason = 'expert_id_lottery_win'` and
   `delta = 0`, so leaderboards do not move.
3. A `notifications` row (kind `expert_id_lottery_win`). The payload has
   EN/ES `title_*` and `body_*`, `pool` (how many people were in the draw)
   and `cta_url` (the person's profile). The inbox renders it with its own
   template ("this week you were drawn among N") and a "Why am I seeing
   this?" link to the `validator_thanks_draw` entry in `src/lib/algorithms.ts`
   (also listed on `/docs/algorithms/`).

The copy thanks the person, explains the draw and says no action is
needed. It never mentions a prize, a claim or a deadline, and uses no
urgency or engagement bait. `tests/unit/validator-thanks.test.ts` and the
function's Deno tests fail on that kind of wording in either language.

## Privacy

No list of who was drawn is published. RLS lets each person read only
their own ledger and karma rows. The function's response and its logs
carry counts and codes only, never a user id.

## Turning it off

- **One person:** Profile → Notifications → Inbox → "Weekly thank-you for
  validators". This sets `users.notification_prefs.inbox.validator_thanks
  = false`. The draw still records the ledger and the karma event, but no
  note is sent. If the preference cannot be read, no note is sent either
  (`prefs_read_failed` in `function_errors`).
- **Everyone (operator):** set the Edge Function secret
  `WEEKLY_THANKS_DISABLED=true`. The function then answers
  `{"awarded":false,"reason":"disabled"}` and reads or writes nothing.
  Prefer this to `cron.unschedule('weekly-validator-thanks')`, which the
  next `db-apply` would undo. To remove the job for good, delete its block
  from `cron-schedules.sql` and add the function to the allowlist in
  `tests/unit/cron-only-scheduled.test.ts` with the reason.

## Checking a run

The response is `{"awarded":true,"week":"2026-W52","eligible":N,"pool":M,
"excluded_last_week":K,"completed":[...]}`, or `awarded:false` with
`reason` set to `already_awarded`, `no_eligible_validators` or `disabled`.
A failed write is a 500 plus a `function_errors` row. pg_net calls are
asynchronous, so `ops-heartbeat.yml` is what reports a non-2xx answer.
The heartbeat's stalled-job check covers only daily-or-faster jobs, so a
weekly job that silently stops is not flagged there.
