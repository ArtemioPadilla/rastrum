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

/** The retired name of the media host. Rows written before the move still
 *  use it; only a delete the owner asks for (delete-observation) accepts it,
 *  never the unattended sweep. */
export const RETIRED_MEDIA_HOSTS: ReadonlySet<string> = new Set(['media.rastrum.app']);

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

/** Every R2 key a stored URL may point at: its path, plus any
 *  observations/… or avatars/… segment inside a longer path. */
export function keysFromUrl(u: string): string[] {
  const out = new Set<string>();
  const k = r2KeyFromUrl(u);
  if (k) out.add(k);
  for (const m of u.matchAll(/(?:observations|avatars)\/[^?#\s"]+/g)) out.add(m[0]);
  return [...out];
}

/** Columns outside media_files that hold media URLs (gc-orphan-media keeps
 *  any object they point at). */
export const OTHER_REFERENCES: Array<{ table: string; column: string }> = [
  { table: 'users', column: 'avatar_url' },
  { table: 'featured_observers', column: 'custom_photo_url' },
  { table: 'institutions', column: 'logo_url' },
  { table: 'badges', column: 'art_url' },
];

/** Read every page of a PostgREST range query (its default page limit is
 *  1000 rows). Throws on an error. */
export async function fetchAllPages<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  size = 1000,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += size) {
    const { data, error } = await page(from, from + size - 1);
    if (error) throw new Error('reference read failed');
    const rows = data ?? [];
    out.push(...rows);
    if (rows.length < size) return out;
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

/** R2_PUBLIC_HOSTS plus the host of a configured public base URL (and, with
 *  includeRetired, RETIRED_MEDIA_HOSTS). */
export function mediaHosts(publicBase: string | null | undefined, includeRetired = false): Set<string> {
  const out = new Set(R2_PUBLIC_HOSTS);
  if (includeRetired) for (const h of RETIRED_MEDIA_HOSTS) out.add(h);
  if (publicBase) {
    try { out.add(new URL(publicBase).host.toLowerCase()); } catch { /* ignore a malformed base */ }
  }
  return out;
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
): { keys: OwnedKey[]; skipped: number } {
  const keys = new Map<string, OwnedKey>();
  let skipped = 0;
  for (const m of media) {
    for (const u of [m.url, m.thumbnail_url]) {
      if (!u) continue;
      const k = ownedKey(u, owner, hosts);
      if (k) keys.set(k.key, k); else skipped++;
    }
  }
  return { keys: [...keys.values()], skipped };
}

/** Reject with KeyCheckError when `p` takes longer than `ms`. */
export function withinTime<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new KeyCheckError('timed out')), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Keys checked in parallel by observationDeleteKeys(). */
export const KEY_CHECK_BATCH = 4;

/** A media check failed or ran out of time. */
export class KeyCheckError extends Error {}

/** The spellings one key can have in a stored value: as written, decoded,
 *  and percent-encoded the way URL pathnames are. */
export function keySpellings(key: string): string[] {
  const out = new Set<string>([key]);
  let decoded = key;
  try { decoded = decodeURIComponent(key); } catch { /* keep as written */ }
  out.add(decoded);
  try { out.add(new URL(`https://k.invalid/${decoded}`).pathname.slice(1)); } catch { /* ignore */ }
  return [...out];
}

/** A LIKE pattern matching any value that contains `s`. */
export function likeContains(s: string): string {
  return '%' + s.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
}

export interface DeleteKeyChecks {
  /** Is this id some user's id? */
  isUserId(id: string): Promise<boolean>;
  /** Does something else still point at the key, in any of these spellings:
   *  the same observer's other observations, the observer's avatar, or an
   *  admin-set column of OTHER_REFERENCES? Rows other users control are not
   *  asked: they cannot keep someone's objects from being deleted. */
  isKeyUsedElsewhere(spellings: string[]): Promise<boolean>;
}

/**
 * planObservationKeys() plus two checks, run before anything is deleted:
 *  - observations/<observation id>/ is that observation's folder only when no
 *    user has that id (observation ids are client-generated); otherwise those
 *    keys are skipped (not ours). If this check fails or times out, it throws
 *    KeyCheckError and the caller deletes nothing.
 *  - a key something else still points at (see isKeyUsedElsewhere) is kept.
 *    If this check fails or the shared `referenceBudgetMs` (both checks
 *    together) runs out (reference_check: 'skipped'): keys in this
 *    observation's own folder are deleted anyway (the user asked for the
 *    delete; gc would otherwise hold them for months), and keys in the
 *    observer's folder, where shared files and avatars live, are kept
 *    (deferred) for gc-orphan-media, which removes unreferenced ones there
 *    after its orphan window.
 */
export async function observationDeleteKeys(
  media: ReadonlyArray<{ url?: string | null; thumbnail_url?: string | null }>,
  owner: { observation_id: string; observer_id: string },
  hosts: ReadonlySet<string>,
  checks: DeleteKeyChecks,
  referenceBudgetMs = 5000,
): Promise<{ keys: string[]; skipped: number; kept_shared: number; deferred: number; reference_check: 'done' | 'skipped' }> {
  const plan = planObservationKeys(media, owner, hosts);
  // One budget for both checks together.
  const deadline = Date.now() + referenceBudgetMs;
  const left = () => Math.max(0, deadline - Date.now());
  let skipped = plan.skipped;
  let deferred = 0;
  let obsFolderOk = true;
  if (plan.keys.some((k) => k.via === 'observation')) {
    try {
      obsFolderOk = !(await withinTime(checks.isUserId(owner.observation_id), left()));
    } catch {
      // Without an answer the caller must not delete the row: the folder's
      // objects would then sit unreferenced in what gc takes for a pending
      // sync. One primary-key lookup, so a retry is cheap.
      throw new KeyCheckError('user id check failed');
    }
  }
  const candidates = plan.keys.filter((k) => {
    if (k.via === 'observation' && !obsFolderOk) { skipped++; return false; }
    return true;
  });
  // A few keys at a time, so a large observation does not fire every
  // lookup at once.
  const lookUp = async (): Promise<boolean[]> => {
    const used: boolean[] = [];
    for (let i = 0; i < candidates.length; i += KEY_CHECK_BATCH) {
      const batch = candidates.slice(i, i + KEY_CHECK_BATCH);
      used.push(...await Promise.all(batch.map((k) => checks.isKeyUsedElsewhere(keySpellings(k.key)))));
    }
    return used;
  };
  let used: boolean[] | null = null;
  if (candidates.length > 0) {
    try { used = await withinTime(lookUp(), left()); } catch { used = null; }
  }
  const checked = candidates.length === 0 || used !== null;
  const keys: string[] = [];
  let keptShared = 0;
  candidates.forEach((k, i) => {
    if (used?.[i]) keptShared++;
    else if (!checked && k.via === 'observer') deferred++;
    else keys.push(k.key);
  });
  return { keys, skipped, kept_shared: keptShared, deferred, reference_check: checked ? 'done' : 'skipped' };
}
