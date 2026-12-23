BEGIN TRANSACTION READ ONLY;
SELECT 'notifications all', count(*) FROM public.notifications
UNION ALL SELECT 'notifications with actor_display_name', count(*) FILTER (WHERE jsonb_typeof(payload)='object' AND payload ? 'actor_display_name') FROM public.notifications
UNION ALL SELECT 'notifications with actor_handle', count(*) FILTER (WHERE jsonb_typeof(payload)='object' AND payload ? 'actor_handle') FROM public.notifications
UNION ALL SELECT 'user_pii_read rows', count(*) FROM public.admin_audit WHERE op='user_pii_read'
UNION ALL SELECT 'user_pii_read rows without fields_read and with values', count(*) FROM public.admin_audit
  WHERE op='user_pii_read' AND (coalesce(before,'{}'::jsonb)::text ~ '"(email|display_name|full_name|name|username)":' OR coalesce(after,'{}'::jsonb)::text ~ '"(email|display_name|full_name|name|username)":');
SELECT 'payload key ' || k, count(*) FROM public.notifications,
  jsonb_object_keys(CASE WHEN jsonb_typeof(payload)='object' THEN payload ELSE '{}'::jsonb END) k GROUP BY k ORDER BY k;
SELECT 'pii read key ' || k, count(*) FROM public.admin_audit,
  jsonb_object_keys(CASE WHEN jsonb_typeof(after)='object' THEN after ELSE '{}'::jsonb END) k WHERE op='user_pii_read' GROUP BY k ORDER BY k;
ROLLBACK;
