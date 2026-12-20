-- ops-heartbeat: bursts (>= 5 rows of one function/code in 6 h) among the
-- rows the single-row rule does not already cover.
-- Keep the code list in sync with heartbeat-fn-errors-single.sql.
SELECT function_name || '/' || code || ' x' || n FROM (
  SELECT function_name, code, count(*) AS n
  FROM public.function_errors
  WHERE created_at > now() - interval '6 hours'
    AND NOT (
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
  GROUP BY 1, 2) s
WHERE n >= 5
ORDER BY n DESC, 1;
