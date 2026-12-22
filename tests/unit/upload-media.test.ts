/**
 * uploadMedia (src/lib/upload.ts) against the fake network: the presign
 * request, the PUT to R2, the one retry without a signed size, the
 * refusals that must not be retried, and the Supabase Storage fallback.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installFakeBackend, FakeBackend, R2_PUBLIC, SB_URL } from './_support/fake-backend';

type UploadMod = typeof import('../../src/lib/upload');
let be: FakeBackend;
let up: UploadMod;

async function load(opts: Parameters<typeof installFakeBackend>[0] = {}) {
  vi.resetModules();
  be = installFakeBackend(opts);
  up = await import('../../src/lib/upload');
}

const photo = () => new Blob([new Uint8Array(1234)], { type: 'image/jpeg' });
const KEY = 'observations/obs-1/photo-1.jpg';
const presigns = () => be.calls('POST', '/functions/v1/get-upload-url').map((r) => r.body as Record<string, unknown>);

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await load();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('uploadMedia to R2', () => {
  it('asks for a URL signed with the key, type and size, PUTs with that type, returns the public URL', async () => {
    const url = await up.uploadMedia(photo(), KEY, 'image/jpeg');

    expect(url).toBe(`${R2_PUBLIC}/${KEY}`);
    expect(presigns()).toEqual([{ key: KEY, contentType: 'image/jpeg', size: 1234 }]);
    expect(be.r2Objects.get(`https://r2.test/put/${KEY}`)).toMatchObject({ contentType: 'image/jpeg', size: 1234 });
  });

  it('when R2 refuses the PUT with a signed size, asks once more without the size', async () => {
    let puts = 0;
    be.r2Status = 403;
    be.on((req) => {
      if (req.path === '/functions/v1/get-upload-url' && ++puts === 2) be.r2Status = 200;
      return undefined;
    });
    await expect(up.uploadMedia(photo(), KEY, 'image/jpeg')).resolves.toBe(`${R2_PUBLIC}/${KEY}`);
    expect(presigns()).toEqual([
      { key: KEY, contentType: 'image/jpeg', size: 1234 },
      { key: KEY, contentType: 'image/jpeg' },
    ]);
  });

  it('retries only once: a second refusal is thrown', async () => {
    be.r2Status = 403;
    await expect(up.uploadMedia(photo(), KEY, 'image/jpeg')).rejects.toMatchObject({ status: 403 });
    expect(presigns()).toHaveLength(2);
  });

  it('a PUT server error is not retried', async () => {
    be.r2Status = 500;
    await expect(up.uploadMedia(photo(), KEY, 'image/jpeg')).rejects.toMatchObject({ status: 500 });
    expect(presigns()).toHaveLength(1);
  });

  it('losing the network during the PUT rejects after the one retry', async () => {
    be.on((req) => {
      if (req.path === '/functions/v1/get-upload-url') queueMicrotask(() => { be.online = false; });
      return undefined;
    });
    const err = await up.uploadMedia(photo(), KEY, 'image/jpeg').catch((e: unknown) => e);
    expect(err).toBeTruthy();
    expect(err).not.toBeInstanceOf(up.UploadRejectedError);
    expect(be.calls('POST', '/functions/v1/get-upload-url')).toHaveLength(2);
    expect(be.r2Objects.size).toBe(0);
  });

  it.each([
    [415, 'unsupported_type'],
    [413, 'too_large'],
  ] as const)('a presign answered %i is a refusal for good (%s), with no PUT', async (status, reason) => {
    be.on((req) => (req.path === '/functions/v1/get-upload-url' ? { status, body: { error: reason } } : undefined));
    const err = await up.uploadMedia(photo(), KEY, 'image/svg+xml').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(up.UploadRejectedError);
    expect((err as InstanceType<UploadMod['UploadRejectedError']>).reason).toBe(reason);
    expect(be.r2Objects.size).toBe(0);
  });

  it('a 401 on the presign is an ordinary failure (retried later), not a refusal', async () => {
    be.validTokens.clear();
    const err = await up.uploadMedia(photo(), KEY, 'image/jpeg').catch((e: unknown) => e);
    expect(err).toBeTruthy();
    expect(err).not.toBeInstanceOf(up.UploadRejectedError);
    expect(be.r2Objects.size).toBe(0);
  });

  it('without a session nothing is requested', async () => {
    await load({ signedIn: false });
    await expect(up.uploadMedia(photo(), KEY, 'image/jpeg')).rejects.toThrow(/Not signed in/);
    expect(be.requests.filter((r) => !r.path.startsWith('/auth/'))).toHaveLength(0);
  });
});

describe('uploadMedia without R2', () => {
  it('stores the file in Supabase Storage and returns its public URL', async () => {
    await load({ r2: false });
    const url = await up.uploadMedia(photo(), KEY, 'image/jpeg');
    expect(be.storageObjects.has(KEY)).toBe(true);
    expect(url).toBe(`${SB_URL}/storage/v1/object/public/media/${KEY}`);
    expect(presigns()).toHaveLength(0);
  });

  it('throws when Storage refuses the upload', async () => {
    await load({ r2: false });
    be.validTokens.clear();
    await expect(up.uploadMedia(photo(), KEY, 'image/jpeg')).rejects.toBeTruthy();
    expect(be.storageObjects.size).toBe(0);
  });
});
