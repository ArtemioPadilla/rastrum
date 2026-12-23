/**
 * Fetch the photo behind an identify `image_url`, only from our own media.
 *
 * Callers send our media URLs: the PWA and the CLI send the R2 public URL
 * of an upload (or a Supabase Storage public URL where R2 is not set up),
 * retry-unidentified sends media_files.url, and api /identify and mcp
 * identify_species pass the token user's URL through. So the function
 * fetches only:
 *   - https, default port, no credentials in the URL;
 *   - hosts: the media host (R2_PUBLIC_URL, media.rastrum.org) or this
 *     project's Supabase host, and there only public Storage objects;
 *   - redirects only to another allowed URL (at most MAX_REDIRECTS);
 *   - at most MAX_IMAGE_BYTES, within FETCH_TIMEOUT_MS.
 * Failures carry a code, never the remote status or body.
 * Pure: no Deno APIs, so vitest can import it.
 */

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_REDIRECTS = 2;
const DEFAULT_MEDIA_HOSTS = ['media.rastrum.org'];
const STORAGE_PUBLIC_PREFIX = '/storage/v1/object/public/';

export type ImageFetchCode = 'bad_url' | 'host_not_allowed' | 'too_large' | 'timeout' | 'fetch_failed';

export class ImageFetchError extends Error {
  constructor(public readonly code: ImageFetchCode) {
    super(code);
  }
}

/** User-facing text per code. Never includes anything from the remote. */
export const IMAGE_FETCH_HINT: Record<ImageFetchCode, string> = {
  bad_url: 'image_url must be an https URL of a photo uploaded to Rastrum.',
  host_not_allowed: 'image_url must point at Rastrum media (upload the photo first, e.g. with /api/upload-url).',
  too_large: `The image is larger than ${MAX_IMAGE_BYTES / (1024 * 1024)} MB.`,
  timeout: 'The image took too long to download.',
  fetch_failed: 'The image could not be downloaded.',
};

export interface ImageHostPolicy {
  /** Hosts whose whole path space is media. */
  mediaHosts: ReadonlySet<string>;
  /** This project's Supabase host: only public Storage objects. */
  supabaseHost: string | null;
}

function hostOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try { return new URL(url).host.toLowerCase(); } catch { return null; }
}

/** The allowed hosts, from the function's env. */
export function imageHostPolicy(env: (k: string) => string | undefined): ImageHostPolicy {
  const media = new Set(DEFAULT_MEDIA_HOSTS);
  const r2 = hostOf(env('R2_PUBLIC_URL'));
  if (r2) media.add(r2);
  return { mediaHosts: media, supabaseHost: hostOf(env('SUPABASE_URL')) };
}

/** The URL if the policy allows it; throws ImageFetchError otherwise. */
export function checkImageUrl(raw: string, policy: ImageHostPolicy, base?: string): URL {
  let u: URL;
  try { u = base ? new URL(raw, base) : new URL(raw); } catch { throw new ImageFetchError('bad_url'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.port !== '') throw new ImageFetchError('bad_url');
  const host = u.host.toLowerCase();
  if (policy.mediaHosts.has(host)) return u;
  if (policy.supabaseHost && host === policy.supabaseHost && u.pathname.startsWith(STORAGE_PUBLIC_PREFIX)
    && !u.pathname.includes('..')) {
    return u;
  }
  throw new ImageFetchError('host_not_allowed');
}

/** Download the image under the policy and limits. */
export async function fetchImageBytes(
  raw: string,
  policy: ImageHostPolicy,
  opts: { fetchFn?: typeof fetch; maxBytes?: number; timeoutMs?: number } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const doFetch = opts.fetchFn ?? fetch;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? FETCH_TIMEOUT_MS);
  try {
    let url = checkImageUrl(raw, policy);
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      try {
        res = await doFetch(url.toString(), { redirect: 'manual', signal: ac.signal });
      } catch {
        throw new ImageFetchError(ac.signal.aborted ? 'timeout' : 'fetch_failed');
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!loc || hop === MAX_REDIRECTS) throw new ImageFetchError('fetch_failed');
        url = checkImageUrl(loc, policy, url.toString());
        continue;
      }
      break;
    }
    if (!res || !res.ok || !res.body) {
      await res?.body?.cancel().catch(() => {});
      throw new ImageFetchError('fetch_failed');
    }
    const declared = Number(res.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body.cancel().catch(() => {});
      throw new ImageFetchError('too_large');
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try { step = await reader.read(); } catch { throw new ImageFetchError(ac.signal.aborted ? 'timeout' : 'fetch_failed'); }
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ImageFetchError('too_large');
      }
      chunks.push(step.value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.byteLength; }
    return out;
  } finally {
    clearTimeout(timer);
  }
}
