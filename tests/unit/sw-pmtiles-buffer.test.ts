/**
 * Unit test for #817: SW pmtiles buffer memo stale-on-redownload fix.
 *
 *   1. public/sw.js: a PMTILES_CACHE_UPDATED message clears the decoded
 *      archive, so the next range request reads the new one.
 *   2. src/lib/offline-map.ts: downloadPmtilesMx posts PMTILES_CACHE_UPDATED
 *      to the controlling worker after storing the archive.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadServiceWorker, type SwHarness } from '../helpers/sw-harness';
import { downloadPmtilesMx, PMTILES_CACHE_NAME } from '../../src/lib/offline-map';

const ARCHIVE_URL = 'https://media.rastrum.org/maps/mexico_z0_10.pmtiles';

// ── 1. SW-side: message handler ──────────────────────────────────────────

describe('#817 — SW message handler clears buffer memo', () => {
  let sw: SwHarness;
  const memo = () => sw.read<{ key: string } | null>('pmtilesBufferMemo');

  async function seedAndRead(body: number[]): Promise<number[]> {
    const cache = await sw.caches.open(PMTILES_CACHE_NAME);
    await cache.put(ARCHIVE_URL, new Response(new Uint8Array(body), {
      headers: { etag: 'same-etag' },
    }));
    const res = await sw.fetch(new Request(ARCHIVE_URL, { headers: { Range: 'bytes=0-1' } }));
    return Array.from(new Uint8Array(await res!.arrayBuffer()));
  }

  beforeEach(async () => {
    sw = loadServiceWorker();
    await seedAndRead([1, 2, 3]);
  });

  it('clears memo when PMTILES_CACHE_UPDATED is received', () => {
    expect(memo()).not.toBeNull();
    sw.message({ type: 'PMTILES_CACHE_UPDATED', url: ARCHIVE_URL });
    expect(memo()).toBeNull();
  });

  it('does NOT clear memo for unrelated messages', () => {
    sw.message('SKIP_WAITING');
    expect(memo()).not.toBeNull();
  });

  it('does NOT clear memo for unrelated typed messages', () => {
    sw.message({ type: 'SOME_OTHER_EVENT' });
    expect(memo()).not.toBeNull();
  });

  it('serves the re-downloaded archive even when its ETag is unchanged', async () => {
    expect(await seedAndRead([9, 8, 7])).toEqual([1, 2]);
    sw.message({ type: 'PMTILES_CACHE_UPDATED', url: ARCHIVE_URL });
    expect(await seedAndRead([9, 8, 7])).toEqual([9, 8]);
  });
});

// ── 2. Page-side: downloadPmtilesMx notifies the worker ───────────────────

describe('#817 — page notifies SW after cache.put', () => {
  const order: string[] = [];
  let postMessage: ReturnType<typeof vi.fn<(m: unknown) => void>>;

  function stubWorker(controller: { postMessage: (m: unknown) => void } | null) {
    vi.stubGlobal('navigator', { serviceWorker: { controller } });
  }

  beforeEach(() => {
    order.length = 0;
    vi.stubEnv('PUBLIC_PMTILES_MX_URL', ARCHIVE_URL);
    vi.stubGlobal('caches', {
      open: async () => ({ put: async () => { order.push('put'); } }),
    });
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-length': '3' },
    }));
    postMessage = vi.fn((_m: unknown) => { order.push('postMessage'); });
    stubWorker({ postMessage });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('sends PMTILES_CACHE_UPDATED with the archive url after storing it', async () => {
    await downloadPmtilesMx();
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({ type: 'PMTILES_CACHE_UPDATED', url: ARCHIVE_URL });
    expect(order).toEqual(['put', 'postMessage']);
  });

  it('sends the message on every re-download', async () => {
    await downloadPmtilesMx();
    await downloadPmtilesMx();
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  it('does nothing when no worker controls the page', async () => {
    stubWorker(null);
    await expect(downloadPmtilesMx()).resolves.toBeUndefined();
  });
});
