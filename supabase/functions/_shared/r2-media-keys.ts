/**
 * Which R2 objects a media_files row may point at.
 *
 * media_files.url is written by the client, so a URL is not proof that the
 * object behind it belongs to the row. A key counts as the row's own only
 * when it is on our public media host and inside the row's own folder:
 * observations/<observer id>/… or observations/<observation id>/….
 * Used by gc-orphan-media and delete-observation. Pure: no Deno APIs, so
 * vitest can import it.
 */

/** Hosts whose URL paths are keys in our bucket. */
export const R2_PUBLIC_HOSTS: ReadonlySet<string> = new Set(['media.rastrum.org']);

/**
 * Extract the R2 object key from a media_files.url value.
 * URLs look like: https://media.rastrum.org/observations/<obs-id>/<blob-id>.jpg
 * The key is the path after the host: observations/<obs-id>/<blob-id>.jpg
 */
export function r2KeyFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const key = parsed.pathname.replace(/^\//, '');
    return key || null;
  } catch {
    // Bare key (no protocol): return as-is if it looks like a path.
    if (url.includes('/') && !url.startsWith('http')) return url;
    return null;
  }
}

export interface OwnedKey {
  key: string;
  /** Which id the folder matched. An 'observation' folder whose id is also
   *  some user's id is that user's folder: callers must check. */
  via: 'observer' | 'observation';
  folderId: string;
}

export interface KeyOwner {
  observation_id: string | null;
  observer_id: string | null;
}

/** The bucket key this row owns behind `url`, or null when the URL is on
 *  another host or outside the row's own observations/<obs|observer>/ path. */
export function ownedKey(url: string, row: KeyOwner, hosts: ReadonlySet<string> = R2_PUBLIC_HOSTS): OwnedKey | null {
  let key: string | null;
  if (/^https?:\/\//i.test(url)) {
    let host: string;
    try { host = new URL(url).host.toLowerCase(); } catch { return null; }
    if (!hosts.has(host)) return null;
    key = r2KeyFromUrl(url);
  } else {
    key = url.replace(/^\/+/, '');
  }
  if (!key || key.includes('..')) return null;
  if (row.observer_id && key.startsWith(`observations/${row.observer_id}/`)) {
    return { key, via: 'observer', folderId: row.observer_id };
  }
  if (row.observation_id && key.startsWith(`observations/${row.observation_id}/`)) {
    return { key, via: 'observation', folderId: row.observation_id };
  }
  return null;
}

/** R2_PUBLIC_HOSTS plus the host of a configured public base URL. */
export function mediaHosts(publicBase: string | null | undefined): Set<string> {
  const out = new Set(R2_PUBLIC_HOSTS);
  if (publicBase) {
    try { out.add(new URL(publicBase).host.toLowerCase()); } catch { /* ignore a malformed base */ }
  }
  return out;
}

/** A key a row owns, with the stored URLs that point at it. */
export interface PlannedKey extends OwnedKey {
  urls: string[];
}

/**
 * The R2 keys delete-observation may remove for one observation: each
 * media URL (and thumbnail) that ownedKey() accepts for that observation and
 * its observer, deduplicated, plus how many URLs were skipped as not owned.
 */
export function planObservationKeys(
  media: ReadonlyArray<{ url?: string | null; thumbnail_url?: string | null }>,
  owner: { observation_id: string; observer_id: string },
  hosts: ReadonlySet<string> = R2_PUBLIC_HOSTS,
): { keys: PlannedKey[]; skipped: number } {
  const keys = new Map<string, PlannedKey>();
  let skipped = 0;
  for (const m of media) {
    for (const u of [m.url, m.thumbnail_url]) {
      if (!u) continue;
      const k = ownedKey(u, owner, hosts);
      if (!k) { skipped++; continue; }
      const prev = keys.get(k.key);
      if (prev) { if (!prev.urls.includes(u)) prev.urls.push(u); } else keys.set(k.key, { ...k, urls: [u] });
    }
  }
  return { keys: [...keys.values()], skipped };
}

/** A check delete-observation needs before it deletes anything failed. */
export class KeyCheckError extends Error {}

export interface DeleteKeyChecks {
  /** Is this id some user's id? */
  isUserId(id: string): Promise<boolean>;
  /** Of these stored URLs, the ones another observation of the same
   *  observer still uses. Rows of other users are not asked: they cannot
   *  keep someone's objects from being deleted. */
  urlsUsedElsewhere(urls: string[]): Promise<Set<string>>;
}

/**
 * planObservationKeys() plus two checks, run before anything is deleted:
 *  - observations/<observation id>/ is that observation's folder only when no
 *    user has that id (observation ids are client-generated); otherwise those
 *    keys are skipped;
 *  - a key another observation of the same observer still points at is kept.
 * A failed check throws KeyCheckError: the caller deletes nothing.
 */
export async function observationDeleteKeys(
  media: ReadonlyArray<{ url?: string | null; thumbnail_url?: string | null }>,
  owner: { observation_id: string; observer_id: string },
  hosts: ReadonlySet<string>,
  checks: DeleteKeyChecks,
): Promise<{ keys: string[]; skipped: number; kept_shared: number }> {
  const plan = planObservationKeys(media, owner, hosts);
  let skipped = plan.skipped;
  let obsFolderOk = true;
  if (plan.keys.some((k) => k.via === 'observation')) {
    try { obsFolderOk = !(await checks.isUserId(owner.observation_id)); } catch { throw new KeyCheckError('user id check failed'); }
  }
  const candidates = plan.keys.filter((k) => {
    if (k.via === 'observation' && !obsFolderOk) { skipped++; return false; }
    return true;
  });
  let shared = new Set<string>();
  const urls = candidates.flatMap((k) => k.urls);
  if (urls.length > 0) {
    try { shared = await checks.urlsUsedElsewhere(urls); } catch { throw new KeyCheckError('reference check failed'); }
  }
  const keys: string[] = [];
  let keptShared = 0;
  for (const k of candidates) {
    if (k.urls.some((u) => shared.has(u))) { keptShared++; continue; }
    keys.push(k.key);
  }
  return { keys, skipped, kept_shared: keptShared };
}
