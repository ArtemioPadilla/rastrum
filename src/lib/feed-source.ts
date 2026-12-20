// Build-time read of the latest public observations for the Atom feeds.
// Uses the anon key, so RLS (obs_public_read) decides which rows exist; the
// select list names no coordinate column. Any failure yields [] so the build
// never breaks on a missing env or a network hiccup.
import { OBSERVATION_FEED_LIMIT, type FeedObservationRow } from './atom-feed';

const SELECT = [
  'id', 'observed_at', 'created_at', 'updated_at', 'state_province', 'obscure_level',
  'content_sensitive', 'vital_status', 'license',
  'identifications(scientific_name,is_primary,taxa(common_name_en,common_name_es))',
  'media_files(url,thumbnail_url,is_primary,media_type,deleted_at)',
].join(',');

let cached: Promise<FeedObservationRow[]> | null = null;

export function latestPublicObservations(url: string | undefined, key: string | undefined): Promise<FeedObservationRow[]> {
  cached ??= fetchRows(url, key);
  return cached;
}

async function fetchRows(url: string | undefined, key: string | undefined): Promise<FeedObservationRow[]> {
  if (!url || !key) return [];
  const qs = new URLSearchParams({
    select: SELECT,
    sync_status: 'eq.synced',
    hidden: 'eq.false',
    order: 'created_at.desc',
    limit: String(OBSERVATION_FEED_LIMIT),
  });
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/rest/v1/observations?${qs}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.warn(`[atom-feed] observations fetch returned ${res.status}; writing an empty feed`);
      return [];
    }
    const data: unknown = await res.json();
    return Array.isArray(data) ? (data as FeedObservationRow[]) : [];
  } catch (err) {
    console.warn('[atom-feed] observations fetch failed; writing an empty feed:', err instanceof Error ? err.message : err);
    return [];
  }
}
