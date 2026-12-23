-- ops-heartbeat: function_errors rows that alert on their own (one row is
-- enough). Daily monitors and one-off failures write a single row (since
-- #1242), so the burst rule (>= 5 of one function/code) never saw them.
-- The window is 24 h, not the 6 h schedule: scheduled runs start late by
-- varying amounts, and with back-to-back 6 h windows a row written in the
-- gap would be missed. Acknowledging the row in Console -> Errors stops the
-- alert sooner. Output is function/code/count (plus a reason token, below)
-- only: error_message stays in the database.
-- Keep the code list in sync with heartbeat-fn-errors-burst.sql.
-- A context.reason that is a fixed enum token (e.g. plantnet-monitor's
-- parse outcome: wrong_day, no_total) is shown and grouped by, so the alert
-- says which branch failed. Anything else in reason is never printed: it is
-- grouped with rows that have no reason. No other context field is read.
-- An unhandled_exception also shows the error's class (TypeError, Http …),
-- which error-reporter.ts writes before the first colon of error_message.
-- Only a name of that fixed shape is printed, never the message.
SELECT function_name || '/' || code
       || coalesce('(reason=' || reason_token || ')', '')
       || coalesce('(type=' || error_type || ')', '')
       || ' x' || count(*)
FROM (
  SELECT function_name, code,
         CASE WHEN context->>'reason' ~ '^[a-z_]{1,40}$' THEN context->>'reason' END AS reason_token,
         CASE WHEN code = 'unhandled_exception'
              THEN substring(error_message FROM '^([A-Z][A-Za-z]{0,38}Error|Error|Http|BadResource|Interrupted|ConnectionReset|ConnectionAborted|BrokenPipe|UnexpectedEof|TimedOut): ')
         END AS error_type
  FROM public.function_errors
  WHERE created_at > now() - interval '24 hours'
    AND acknowledged_at IS NULL
    AND (
      coalesce(context->>'severity', '') = 'error'
      OR code IN (
        'plantnet_quota_low',
        'plantnet_usage_failed',
        'plantnet_usage_unparsed',
        'resend_daily_budget_exceeded',
        'operator_email_failed',
        'digest_send_failed'
      )
    )
) e
GROUP BY function_name, code, reason_token, error_type
ORDER BY count(*) DESC, 1;
