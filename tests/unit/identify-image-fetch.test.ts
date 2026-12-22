/**
 * identify fetches image_url only from our own media
 * (supabase/functions/identify/image-fetch.ts), and the guest rate limit
 * covers every caller that is not a verified user or the service caller.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkImageUrl,
  fetchImageBytes,
  IMAGE_FETCH_HINT,
  ImageFetchError,
  imageHostPolicy,
  type ImageFetchCode,
} from '../../supabase/functions/identify/image-fetch';
import { GUEST_LIMIT_PER_HOUR, needsAnonRateLimit } from '../../supabase/functions/identify/anon-limit-policy';

const env: Record<string, string> = {
  R2_PUBLIC_URL: 'https://cdn.example.org',
  SUPABASE_URL: 'https://proj.supabase.co',
};
const policy = imageHostPolicy((k) => env[k]);

/** A media URL with userinfo, built at runtime (no literal credentials). */
function withCredentials(): string {
  const u = new URL('https://media.rastrum.org/a.jpg');
  u.username = 'a';
  u.password = 'b';
  return u.toString();
}

async function code(p: Promise<unknown> | (() => unknown)): Promise<ImageFetchCode | 'ok'> {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'ok';
  } catch (e) {
    if (e instanceof ImageFetchError) return e.code;
    throw e;
  }
}

function stubFetch(routes: Record<string, () => Response>): { fn: typeof fetch; seen: string[] } {
  const seen: string[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    expect(init?.redirect).toBe('manual');
    const r = routes[url];
    if (!r) throw new Error('unexpected fetch');
    return r();
  }) as typeof fetch;
  return { fn, seen };
}

describe('checkImageUrl', () => {
  it('allows the media hosts and public Storage objects on this project', async () => {
    for (const u of [
      'https://media.rastrum.org/observations/o/a.jpg',
      'https://cdn.example.org/observations/o/a.jpg',
      'https://proj.supabase.co/storage/v1/object/public/media/observations/o/a.jpg',
    ]) expect(await code(() => checkImageUrl(u, policy)), u).toBe('ok');
  });

  it('refuses other hosts, other Supabase paths, http, ports and credentials', async () => {
    const cases: Array<[string, ImageFetchCode]> = [
      ['https://elsewhere.example/a.jpg', 'host_not_allowed'],
      ['https://media.rastrum.org.elsewhere.example/a.jpg', 'host_not_allowed'],
      ['https://other.supabase.co/storage/v1/object/public/media/a.jpg', 'host_not_allowed'],
      ['https://proj.supabase.co/rest/v1/users', 'host_not_allowed'],
      ['https://proj.supabase.co/storage/v1/object/sign/media/a.jpg', 'host_not_allowed'],
      ['https://proj.supabase.co/storage/v1/object/public/../../rest/v1/x', 'host_not_allowed'],
      ['http://media.rastrum.org/a.jpg', 'bad_url'],
      ['https://media.rastrum.org:8443/a.jpg', 'bad_url'],
      [withCredentials(), 'bad_url'],
      ['file:///etc/passwd', 'bad_url'],
      ['not a url', 'bad_url'],
      ['https://169.254.169.254/latest/meta-data/', 'host_not_allowed'],
      ['https://localhost/a.jpg', 'host_not_allowed'],
    ];
    for (const [u, want] of cases) expect(await code(() => checkImageUrl(u, policy)), u).toBe(want);
  });

  it('without R2_PUBLIC_URL still allows media.rastrum.org', async () => {
    const p = imageHostPolicy(() => undefined);
    expect(await code(() => checkImageUrl('https://media.rastrum.org/a.jpg', p))).toBe('ok');
    expect(await code(() => checkImageUrl('https://cdn.example.org/a.jpg', p))).toBe('host_not_allowed');
  });
});

describe('fetchImageBytes', () => {
  const A = 'https://media.rastrum.org/a.jpg';

  it('returns the bytes of an allowed URL', async () => {
    const { fn } = stubFetch({ [A]: () => new Response(new Uint8Array([1, 2, 3])) });
    expect([...await fetchImageBytes(A, policy, { fetchFn: fn })]).toEqual([1, 2, 3]);
  });

  it('never fetches a refused URL', async () => {
    const { fn, seen } = stubFetch({});
    expect(await code(fetchImageBytes('https://elsewhere.example/a.jpg', policy, { fetchFn: fn }))).toBe('host_not_allowed');
    expect(seen).toEqual([]);
  });

  it('follows a redirect only to another allowed URL, and only a few times', async () => {
    const B = 'https://cdn.example.org/b.jpg';
    const ok = stubFetch({
      [A]: () => new Response(null, { status: 302, headers: { location: B } }),
      [B]: () => new Response(new Uint8Array([9])),
    });
    expect([...await fetchImageBytes(A, policy, { fetchFn: ok.fn })]).toEqual([9]);

    const away = stubFetch({ [A]: () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/x' } }) });
    expect(await code(fetchImageBytes(A, policy, { fetchFn: away.fn }))).toBe('host_not_allowed');
    expect(away.seen).toEqual([A]);

    const loop = stubFetch({ [A]: () => new Response(null, { status: 302, headers: { location: A } }) });
    expect(await code(fetchImageBytes(A, policy, { fetchFn: loop.fn }))).toBe('fetch_failed');
    expect(loop.seen.length).toBe(3);
  });

  it('caps the size by header and by the bytes actually read', async () => {
    const big = stubFetch({ [A]: () => new Response(new Uint8Array(10), { headers: { 'content-length': '999' } }) });
    expect(await code(fetchImageBytes(A, policy, { fetchFn: big.fn, maxBytes: 100 }))).toBe('too_large');
    const liar = stubFetch({ [A]: () => new Response(new Uint8Array(500)) });
    expect(await code(fetchImageBytes(A, policy, { fetchFn: liar.fn, maxBytes: 100 }))).toBe('too_large');
  });

  it('times out', async () => {
    const slow = ((_: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as typeof fetch;
    expect(await code(fetchImageBytes(A, policy, { fetchFn: slow, timeoutMs: 20 }))).toBe('timeout');
  });

  it('reports a failed response without its status or body', async () => {
    const { fn } = stubFetch({ [A]: () => new Response('internal detail', { status: 404 }) });
    const err = await fetchImageBytes(A, policy, { fetchFn: fn }).catch((e) => e);
    expect(err).toBeInstanceOf(ImageFetchError);
    expect(err.code).toBe('fetch_failed');
    expect(err.message).not.toMatch(/404|internal/);
    for (const hint of Object.values(IMAGE_FETCH_HINT)) expect(hint).not.toMatch(/\{|status/);
  });
});

describe('identify guest limit', () => {
  const src = readFileSync(join(__dirname, '../../supabase/functions/identify/index.ts'), 'utf8');
  it('is 30 per IP per hour (shared IPs: schools, workshops, carriers), used by the handler', () => {
    expect(GUEST_LIMIT_PER_HOUR).toBe(30);
    expect(src).toContain("checkAnonRateLimit(db(), ip, 'identify', GUEST_LIMIT_PER_HOUR, GUEST_LIMIT_WINDOW_SEC)");
    expect(new URL(withCredentials()).username).toBe('a');
  });

  it('applies unless the caller is the service caller or a verified user', () => {
    expect(needsAnonRateLimit({ isServiceCaller: false, userId: null })).toBe(true);
    expect(needsAnonRateLimit({ isServiceCaller: false, userId: 'u' })).toBe(false);
    expect(needsAnonRateLimit({ isServiceCaller: true, userId: null })).toBe(false);
  });

  it('is decided after the bearer is verified, before the body is read', () => {
    const verify = src.indexOf('await db().auth.getUser(bearer)');
    const limit = src.indexOf('if (needsAnonRateLimit({ isServiceCaller, userId: beneficiaryId }))');
    const body = src.indexOf('body = await req.json()');
    expect(verify).toBeGreaterThan(-1);
    expect(limit).toBeGreaterThan(verify);
    expect(body).toBeGreaterThan(limit);
    expect(src).not.toMatch(/if \(!hasAuth\) \{/);
  });

  it('fetches image_url only through fetchImageBytes and returns fixed hints', () => {
    expect(src).toContain('await fetchImageBytes(body.image_url!, imageHostPolicy(');
    expect(src).not.toMatch(/await fetch\(\s*body\.image_url/);
    expect(src).not.toContain('Failed to fetch image: ${');
  });
});
