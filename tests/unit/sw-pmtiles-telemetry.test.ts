/**
 * Unit test for #818: SW pmtiles response latency telemetry, run against
 * the real public/sw.js through its fetch handler.
 *
 * Verifies that servePmtilesRange:
 *   1. Posts a { type: 'pmtiles_latency', latencyMs, source } message to
 *      every client after serving a range request.
 *   2. Includes a non-negative latencyMs value.
 *   3. Reports the right `source` for memo-hit vs fresh-decode paths.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { loadServiceWorker, fakeClient, type SwHarness } from '../helpers/sw-harness';

const PMTILES_CACHE_NAME = 'rastrum/pmtiles';
let sw: SwHarness;

async function servePmtilesRange(req: Request): Promise<void> {
  const res = await sw.fetch(req);
  if (!res) throw new Error('service worker did not respond');
  await sw.settle();
}

// ── Helpers ────────────────────────────────────────────────────────────────

function makeRange(start: number, end: number) {
  return new Headers({ range: `bytes=${start}-${end}` });
}

async function seedCache(url: string, body: Uint8Array, etag = 'etag-v1') {
  const cache = await sw.caches.open(PMTILES_CACHE_NAME);
  await cache.put(url, new Response(body.buffer as BodyInit, {
    status: 200,
    headers: { 'content-type': 'application/octet-stream', etag },
  }));
}

function collectMessages(): { type: string; latencyMs: number; source: string }[] {
  return sw.clients.flatMap(c => c.messages as { type: string; latencyMs: number; source: string }[]);
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe('#818 — SW pmtiles latency telemetry', () => {
  const URL_STR = 'https://media.rastrum.org/maps/mexico_z0_10.pmtiles';
  const body = new Uint8Array(Array.from({ length: 64 }, (_, i) => i));

  beforeEach(() => {
    sw = loadServiceWorker();
    sw.clients.push(fakeClient(), fakeClient('https://rastrum.org/en/'));
  });

  it('broadcasts pmtiles_latency after a successful range request', async () => {
    await seedCache(URL_STR, body);
    const req = new Request(URL_STR, { headers: makeRange(0, 7) });
    await servePmtilesRange(req);
    // Allow microtasks to flush (matchAll().then())

    const msgs = collectMessages();
    expect(msgs.length).toBeGreaterThan(0);
    const msg = msgs[0];
    expect(msg.type).toBe('pmtiles_latency');
    expect(typeof msg.latencyMs).toBe('number');
    expect(msg.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('source is "cache-decode" on first fetch (no memo)', async () => {
    await seedCache(URL_STR, body);
    const req = new Request(URL_STR, { headers: makeRange(0, 7) });
    await servePmtilesRange(req);

    const msgs = collectMessages();
    expect(msgs.some(m => m.source === 'cache-decode')).toBe(true);
  });

  it('source is "cache-memo" on second fetch (memo hit)', async () => {
    await seedCache(URL_STR, body);
    // First call populates memo
    await servePmtilesRange(new Request(URL_STR, { headers: makeRange(0, 7) }));
    sw.clients.forEach(c => { c.messages.length = 0; });

    // Second call — memo hit
    await servePmtilesRange(new Request(URL_STR, { headers: makeRange(8, 15) }));

    const msgs = collectMessages();
    expect(msgs.some(m => m.source === 'cache-memo')).toBe(true);
  });

  it('source is "network-fallback" when cache is empty', async () => {
    const req = new Request(URL_STR, { headers: makeRange(0, 7) });
    await servePmtilesRange(req);

    const msgs = collectMessages();
    expect(msgs.some(m => m.source === 'network-fallback')).toBe(true);
  });

  it('broadcasts to ALL connected clients', async () => {
    await seedCache(URL_STR, body);
    const req = new Request(URL_STR, { headers: makeRange(0, 3) });
    await servePmtilesRange(req);

    // Both fake clients should have received the message.
    sw.clients.forEach(c => {
      expect(c.messages).toContainEqual(expect.objectContaining({ type: 'pmtiles_latency' }));
    });
  });

  it('source is "cache-416" when range starts beyond buffer end', async () => {
    await seedCache(URL_STR, body);
    const beyond = body.length + 100;
    const req = new Request(URL_STR, { headers: makeRange(beyond, beyond + 7) });
    await servePmtilesRange(req);

    const msgs = collectMessages();
    expect(msgs.some(m => m.source === 'cache-416')).toBe(true);
  });
});
