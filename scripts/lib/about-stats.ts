/** Species count for the About page (scripts/fetch-about-stats.ts). */

/** Server-side DISTINCT count via count_distinct_observed_species(); null on any failure. */
export async function distinctSpeciesCount(url: string, key: string): Promise<number | null> {
  try {
    const res = await fetch(
      `${url.replace(/\/$/, '')}/rest/v1/rpc/count_distinct_observed_species`,
      {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
    );
    if (!res.ok) return null;
    const value = await res.json() as number | null;
    if (typeof value === 'number') return value;
    return null;
  } catch {
    return null;
  }
}

/**
 * If the RPC fails, keep the previous JSON value so the About page doesn't
 * show a blank species counter on transient RPC errors.
 */
export function resolveSpeciesCount(
  rpcResult: number | null,
  prev: { total_species?: number | null } | null,
): number | null {
  return rpcResult ?? prev?.total_species ?? null;
}
