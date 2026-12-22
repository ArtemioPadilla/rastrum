-- maintainer-digest: counts from the latest gc-orphan-media report, as one JSON
-- document (or an empty line when there is none). Kept apart from
-- maintainer-digest.sql so a log row whose notes are not JSON costs only this
-- line of the digest. Counts only: notes also holds per-prefix details,
-- which never leave the database.
SELECT json_build_object(
  'run_at', to_char(l.run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
  'mode', (l.notes::jsonb ->> 'mode'),
  'moved', l.deleted,
  'purged', (l.notes::jsonb -> 'trash' ->> 'purged'),
  'errors', l.errors)
  FROM public.gc_orphan_media_log l
 WHERE l.prefix = 'all'
 ORDER BY l.run_at DESC
 LIMIT 1;
