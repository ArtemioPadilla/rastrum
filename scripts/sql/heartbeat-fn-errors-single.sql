-- ops-heartbeat: function_errors rows that alert on their own (one row in
-- 6 h is enough). Daily monitors and one-off failures write a single row
-- (since #1242), so the burst rule (>= 5 of one function/code) never saw
-- them. Rows acknowledged in Console -> Errors stop alerting. Output is
-- function/code/count only: error_message stays in the database.
-- Keep the code list in sync with heartbeat-fn-errors-burst.sql.
SELECT function_name || '/' || code || ' x' || count(*)
FROM public.function_errors
WHERE created_at > now() - interval '6 hours'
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
GROUP BY function_name, code
ORDER BY count(*) DESC, 1;
