import { stripTrailingSlashes } from './url';

// Reads one observation through the public PostgREST surface with the
// publishable key, so RLS (obs_public_read) decides what is visible, exactly
// as for an anonymous visitor of /share/obs/. No coordinate column is ever
// selected: the card names the state/province at most.

export interface CardData {
  id: string;
  scientificName: string | null;
  observedAt: string | null;
  region: string | null;
  observer: string | null; // null when the profile is private
  sensitive: boolean;
}

export type LookupResult =
  | { kind: 'found'; data: CardData }
  | { kind: 'missing' }
  | { kind: 'error' };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const OBSERVATION_SELECT = [
  'id',
  'observed_at',
  'obscure_level',
  'state_province',
  'identifications(scientific_name,is_primary)',
  'users:observer_id(username,profile_public)',
].join(',');

interface Row {
  id: string;
  observed_at: string | null;
  obscure_level: string | null;
  state_province: string | null;
  identifications: { scientific_name: string | null; is_primary: boolean | null }[] | null;
  users:
    | { username: string | null; profile_public: boolean | null }
    | null;
}

export function observationUrl(supabaseUrl: string, id: string): string {
  const base = stripTrailingSlashes(supabaseUrl);
  const qs = new URLSearchParams({ id: `eq.${id}`, select: OBSERVATION_SELECT });
  return `${base}/rest/v1/observations?${qs.toString()}`;
}

export async function lookupObservation(
  supabaseUrl: string | undefined,
  key: string | undefined,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LookupResult> {
  if (!supabaseUrl || !key) return { kind: 'error' };
  let res: Response;
  try {
    res = await fetchImpl(observationUrl(supabaseUrl, id), {
      headers: { apikey: key, accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return { kind: 'error' };
  }
  if (!res.ok) return { kind: 'error' };
  let rows: unknown;
  try {
    rows = await res.json();
  } catch {
    return { kind: 'error' };
  }
  if (!Array.isArray(rows) || rows.length === 0) return { kind: 'missing' };
  const row = rows[0] as Row;
  // 'full' withholds the species entirely (mirrors the share-card EF).
  if (row.obscure_level === 'full') return { kind: 'missing' };

  const ids = Array.isArray(row.identifications) ? row.identifications : [];
  const primary = ids.find((i) => i.is_primary) ?? null;
  const user = row.users;
  // The card is public, so it carries the username, never the real name.
  const observer = user?.profile_public && user.username ? `@${user.username}` : null;

  return {
    kind: 'found',
    data: {
      id: row.id,
      scientificName: primary?.scientific_name?.trim() || null,
      observedAt: row.observed_at,
      region: row.state_province?.trim() || null,
      observer,
      sensitive: !!row.obscure_level && row.obscure_level !== 'none',
    },
  };
}
