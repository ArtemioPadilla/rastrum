/**
 * The outbox sync (src/lib/sync.ts) end to end: real Dexie over
 * fake-indexeddb, the real supabase-js client, upload.ts and sync.ts, with
 * the network faked (tests/unit/_support/fake-backend.ts). Each test breaks
 * one step (no network, a refused upload, a failed write, an expired token,
 * a retry of work already done) and checks what the observer is left with:
 * nothing lost, nothing written twice, the failure kept for a later retry.
 */
import 'fake-indexeddb/auto';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installFakeBackend, storedSession, FakeBackend, USER_ID, R2_PUBLIC, STORAGE_KEY } from './_support/fake-backend';
import type { Observation } from '../../src/lib/types';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import exifr from 'exifr';

type SyncMod = typeof import('../../src/lib/sync');
type DbMod = typeof import('../../src/lib/db');

let be: FakeBackend;
let sync: SyncMod;
let db: ReturnType<DbMod['getDB']>;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);

async function load(opts: Parameters<typeof installFakeBackend>[0] = {}) {
  vi.resetModules();
  // IndexedDB stores Blobs by structured clone; happy-dom's Blob does not
  // survive Node's structuredClone, a browser's does. Node's own does.
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('File', NodeFile);
  be = installFakeBackend(opts);
  sync = await import('../../src/lib/sync');
  db = (await import('../../src/lib/db')).getDB();
  await Promise.all(db.tables.map((t) => t.clear()));
}

function observation(id: string, over: Partial<Observation> = {}): Observation {
  return {
    id,
    observerRef: { kind: 'user', id: USER_ID },
    createdAt: '2026-12-01T15:00:00.000Z',
    photos: [],
    primaryPhotoIndex: 0,
    location: { lat: 19.43, lng: -99.13, accuracyM: 8, altitudeM: null, capturedFrom: 'gps' },
    identification: {
      scientificName: '', commonNameEs: null, commonNameEn: null, taxonId: null,
      confidence: 0, source: 'human', status: 'pending',
    },
    habitat: null, weather: null, evidenceType: 'direct_sighting', cameraStationId: null,
    license: 'CC BY 4.0', contentSensitive: false, notes: null,
    moonPhase: null, moonIllumination: null, precipitation24hMm: null, ndviValue: null, phenologicalSeason: null,
    ...over,
  } as Observation;
}

let seq = 0;
async function queue(over: Partial<Observation> = {}, photos = 1): Promise<string> {
  const id = `00000000-0000-4000-9000-${String(++seq).padStart(12, '0')}`;
  const now = new Date().toISOString();
  await db.observations.put({
    id, observer_kind: 'user', data: observation(id, over),
    sync_status: 'pending', sync_attempts: 0, created_at: now, updated_at: now,
  });
  for (let i = 0; i < photos; i++) {
    await db.mediaBlobs.put({
      id: `${id.slice(0, -2)}b${i}`, observation_id: id,
      blob: new Blob([JPEG], { type: 'image/jpeg' }), mime_type: 'image/jpeg',
      size_bytes: JPEG.length, uploaded: false,
    });
  }
  return id;
}

/** navigator.locks with one holder per name at a time, as browsers do. */
function fakeLocks(): LockManager {
  const tails = new Map<string, Promise<unknown>>();
  return {
    request: (name: string, _opts: LockOptions, cb: (lock: Lock | null) => Promise<unknown>) => {
      const run = (tails.get(name) ?? Promise.resolve()).then(() => cb({ name, mode: 'exclusive' } as Lock));
      tails.set(name, run.catch(() => {}));
      return run;
    },
    query: async () => ({ held: [], pending: [] }),
  } as unknown as LockManager;
}

const serverObs = (id: string) => be.tables.observations.filter((r) => r.id === id);
const serverMedia = (id: string) => be.tables.media_files.filter((r) => r.observation_id === id);

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await load();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('syncOutbox', () => {
  it('uploads the photo, writes the observation and its media row, and marks it synced', async () => {
    const id = await queue();
    const r = await sync.syncOutbox();

    expect(r).toMatchObject({ synced: 1, failed: 0, last_error: null });
    expect(serverObs(id)).toHaveLength(1);
    expect(serverObs(id)[0]).toMatchObject({ observer_id: USER_ID, sync_status: 'synced' });
    const media = serverMedia(id);
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({ media_type: 'photo', is_primary: true });
    expect(String(media[0].url).startsWith(`${R2_PUBLIC}/observations/${id}/`)).toBe(true);
    expect(be.r2Objects.size).toBeGreaterThanOrEqual(1);
    expect((await db.observations.get(id))?.sync_status).toBe('synced');
    expect((await db.mediaBlobs.where('observation_id').equals(id).toArray()).every((b) => b.uploaded && b.upload_url)).toBe(true);
  });

  it('offline: keeps the observation queued with the error, then syncs it once when back online', async () => {
    const id = await queue();
    be.online = false;
    const offline = await sync.syncOutbox();

    expect(offline).toMatchObject({ synced: 0, failed: 1 });
    expect(offline.last_error).toBeTruthy();
    const local = await db.observations.get(id);
    expect(local).toMatchObject({ sync_status: 'error', sync_attempts: 1 });
    expect(local?.sync_error).toBeTruthy();
    expect(be.tables.observations).toHaveLength(0);

    be.online = true;
    const online = await sync.syncOutbox();
    expect(online).toMatchObject({ synced: 1, failed: 0 });
    expect(serverObs(id)).toHaveLength(1);
    expect(serverMedia(id)).toHaveLength(1);
    expect((await db.observations.get(id))?.sync_status).toBe('synced');
  });

  it('a refused photo PUT leaves the observation unwritten and queued; the retry uploads and writes it', async () => {
    const id = await queue();
    be.r2Status = 500;
    const first = await sync.syncOutbox();

    expect(first).toMatchObject({ synced: 0, failed: 1 });
    expect(first.last_error).toContain('500');
    expect(serverObs(id)).toHaveLength(0);
    expect(serverMedia(id)).toHaveLength(0);
    expect((await db.observations.get(id))?.sync_status).toBe('error');
    expect((await db.mediaBlobs.where('observation_id').equals(id).first())?.uploaded).toBe(false);

    be.r2Status = 200;
    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    expect(serverObs(id)).toHaveLength(1);
    expect(serverMedia(id)).toHaveLength(1);
  });

  it('a file the server refuses for good does not hold the observation back', async () => {
    const id = await queue({}, 2);
    let n = 0;
    be.on((req) => (req.path === '/functions/v1/get-upload-url' && n++ === 0
      ? { status: 415, body: { error: 'unsupported_type' } } : undefined));
    const rejected: unknown[] = [];
    window.addEventListener('rastrum:sync-media-rejected', (e) => rejected.push((e as CustomEvent).detail));

    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    expect(rejected).toHaveLength(1);
    const media = serverMedia(id);
    expect(media).toHaveLength(1);
    expect(media[0].is_primary).toBe(true);
    const blobs = await db.mediaBlobs.where('observation_id').equals(id).toArray();
    expect(blobs.filter((b) => b.upload_rejected === 'unsupported_type')).toHaveLength(1);
  });

  it("an original is sent without the camera's position; one whose position cannot be removed is not sent", async () => {
    const fixture = (name: string) => readFileSync(join(__dirname, '../fixtures/media-location', name));
    const id = await queue({}, 2);
    const blobs = await db.mediaBlobs.where('observation_id').equals(id).sortBy('id');
    // This test runtime has no canvas, so the originals are what sync sends.
    await db.mediaBlobs.update(blobs[0].id, { blob: new Blob([fixture('gps-im-text.png')], { type: 'image/png' }), mime_type: 'image/png' });
    await db.mediaBlobs.update(blobs[1].id, { blob: new Blob([fixture('gps-im-raw.png')], { type: 'image/png' }), mime_type: 'image/png' });
    const rejected: Array<{ reason: string }> = [];
    window.addEventListener('rastrum:sync-media-rejected', (e) => rejected.push((e as CustomEvent).detail));

    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    expect(rejected.map((r) => r.reason)).toEqual(['location']);
    expect(be.r2Objects.size).toBe(1);
    expect(be.requests.filter((r) => r.path === '/functions/v1/get-upload-url')).toHaveLength(1);
    const [sent] = [...be.r2Objects.values()];
    const bytes = Buffer.from(await sent.body.arrayBuffer());
    expect(bytes.length).toBe(fixture('gps-im-text.png').length);
    expect(await exifr.gps(bytes)).toBeUndefined();
    expect(serverMedia(id)).toHaveLength(1);
    const after = await db.mediaBlobs.where('observation_id').equals(id).sortBy('id');
    expect(after[1].upload_rejected).toBe('location');
    // The person is told why, in the page's language.
    const en = JSON.parse(readFileSync(join(__dirname, '../../src/i18n/en.json'), 'utf8'));
    await vi.waitFor(() => expect(document.body.textContent).toContain(en.observe.media_rejected_location));
  });

  it('when the observation write fails after the upload, the retry does not upload the photo again', async () => {
    const id = await queue();
    const off = be.on((req) => (req.path === '/rest/v1/observations' && req.method === 'POST'
      ? { status: 503, body: { message: 'upstream unavailable' } } : undefined));
    expect(await sync.syncOutbox()).toMatchObject({ synced: 0, failed: 1 });
    const presigns = be.calls('POST', '/functions/v1/get-upload-url').length;
    expect(presigns).toBeGreaterThanOrEqual(1);
    expect((await db.mediaBlobs.where('observation_id').equals(id).first())?.uploaded).toBe(true);
    expect(serverMedia(id)).toHaveLength(0);

    off();
    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    const photoPresigns = be.calls('POST', '/functions/v1/get-upload-url')
      .filter((r) => String((r.body as { key: string }).key).startsWith('observations/'));
    expect(photoPresigns).toHaveLength(1);
    expect(serverObs(id)).toHaveLength(1);
    expect(serverMedia(id)).toHaveLength(1);
  });

  it('a failed media row write keeps the observation queued; the retry adds the row without a second observation', async () => {
    const id = await queue();
    const off = be.on((req) => (req.path === '/rest/v1/media_files'
      ? { status: 500, body: { code: 'XX000', message: 'media write failed' } } : undefined));
    expect(await sync.syncOutbox()).toMatchObject({ synced: 0, failed: 1 });
    expect((await db.observations.get(id))?.sync_status).toBe('error');
    expect(serverMedia(id)).toHaveLength(0);

    off();
    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    expect(serverObs(id)).toHaveLength(1);
    expect(serverMedia(id)).toHaveLength(1);
  });

  it("a failed identification write is retried: the person's name is saved, not replaced by a machine guess", async () => {
    const id = await queue({
      identification: {
        scientificName: 'Quercus rugosa', commonNameEs: null, commonNameEn: 'netleaf oak', taxonId: null,
        confidence: 0.82, source: 'plantnet', status: 'accepted',
      },
    });
    const off = be.on((req) => (req.path === '/rest/v1/rpc/upsert_primary_identification'
      ? { status: 500, body: { message: 'boom' } } : undefined));

    // The observation is on the server; the row stays in the outbox.
    expect(await sync.syncOutbox()).toMatchObject({ synced: 0, failed: 1 });
    expect(serverObs(id)).toHaveLength(1);
    expect((await db.observations.get(id))?.sync_status).toBe('error');
    expect(await db.idQueue.get(id)).toBeUndefined();

    off();
    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    expect(serverObs(id)).toHaveLength(1);
    expect(be.tables.identifications).toEqual([
      expect.objectContaining({ observation_id: id, scientific_name: 'Quercus rugosa', source: 'plantnet' }),
    ]);
    expect(await db.idQueue.get(id)).toBeUndefined();
  });

  it('once the retries are spent, the observation syncs and the server identifies it', async () => {
    const id = await queue({
      identification: {
        scientificName: 'Quercus rugosa', commonNameEs: null, commonNameEn: null, taxonId: null,
        confidence: 0.82, source: 'plantnet', status: 'accepted',
      },
    });
    be.on((req) => (req.path === '/rest/v1/rpc/upsert_primary_identification'
      ? { status: 500, body: { message: 'boom' } } : undefined));

    let flushes = 0;
    let done = false;
    while (!done && flushes < 10) {
      flushes++;
      done = (await sync.syncOutbox()).synced === 1;
    }
    expect(flushes).toBe(sync.CLIENT_ID_RETRIES + 1);
    expect(serverObs(id)).toHaveLength(1);
    expect((await db.observations.get(id))?.sync_status).toBe('synced');
    expect(await db.idQueue.get(id)).toBeTruthy();
  });

  it('a client identification is written once, capped by its source, and skips the server queue', async () => {
    const id = await queue({
      identification: {
        scientificName: 'Quercus rugosa', commonNameEs: null, commonNameEn: null, taxonId: null,
        confidence: 0.82, source: 'plantnet', status: 'accepted',
      },
    });
    expect(await sync.syncOutbox()).toMatchObject({ synced: 1 });
    expect(be.tables.identifications).toEqual([
      expect.objectContaining({ observation_id: id, scientific_name: 'Quercus rugosa', source: 'plantnet' }),
    ]);
    expect(await db.idQueue.get(id)).toBeUndefined();
  });
});

describe('syncOutbox and the session', () => {
  it('without a session nothing is sent and the queue is kept', async () => {
    await load({ signedIn: false });
    const id = await queue();
    expect(await sync.syncOutbox()).toMatchObject({ synced: 0, failed: 0, last_error: 'no_session' });
    expect(be.requests.filter((r) => !r.path.startsWith('/auth/'))).toHaveLength(0);
    expect((await db.observations.get(id))?.sync_status).toBe('pending');
  });

  it('an expired access token is refreshed before the queue is sent', async () => {
    await load({ signedIn: false });
    localStorage.setItem(STORAGE_KEY, storedSession({ accessToken: 'at-old', expiresIn: -60 }));
    const id = await queue();

    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    expect(be.calls('POST', '/auth/v1/token')).toHaveLength(1);
    expect(serverObs(id)).toHaveLength(1);
    const writes = be.calls('POST', '/rest/v1/observations');
    expect(writes.every((w) => w.headers.get('authorization') === 'Bearer at-2')).toBe(true);
  });

  it('a 401 in the middle (token revoked after the upload) keeps the row for a retry, which then completes', async () => {
    const id = await queue();
    be.on((req) => {
      if (req.path === '/functions/v1/get-upload-url') queueMicrotask(() => be.validTokens.delete('at-1'));
      return undefined;
    });
    const first = await sync.syncOutbox();

    expect(first).toMatchObject({ synced: 0, failed: 1 });
    expect(serverObs(id)).toHaveLength(0);
    const local = await db.observations.get(id);
    expect(local?.sync_status).toBe('error');
    expect(local?.sync_error).toMatch(/JWT|401/);

    be.validTokens.add('at-1');
    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    expect(serverObs(id)).toHaveLength(1);
    expect(serverMedia(id)).toHaveLength(1);
  });
});

describe('syncOutbox retries work that already reached the server', () => {
  it('an observation the server already has is updated, not duplicated', async () => {
    const id = await queue();
    be.tables.observations.push({ id, observer_id: USER_ID, notes: 'first attempt' });

    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    expect(serverObs(id)).toHaveLength(1);
    expect(be.calls('PATCH', '/rest/v1/observations')).toHaveLength(1);
    expect(serverMedia(id)).toHaveLength(1);
  });

  it("the observer's precision is written on insert and never re-sent on a retry", async () => {
    const exact = await queue({ locationPrecision: 'exact' });
    const approx = await queue({ locationPrecision: 'approx' });
    const unset = await queue();
    expect(await sync.syncOutbox()).toMatchObject({ synced: 3, failed: 0 });
    const sent = (id: string) => be.calls('POST', '/rest/v1/observations')
      .map((r) => (Array.isArray(r.body) ? r.body[0] : r.body) as Record<string, unknown>)
      .find((b) => b.id === id)!;
    expect(sent(exact).obscure_level_requested).toBe('none');
    expect(sent(approx).obscure_level_requested).toBe('1km');
    // No choice: the server applies the profile default.
    expect('obscure_level_requested' in sent(unset)).toBe(false);

    // The row already exists (an earlier attempt landed): the update leaves the level alone.
    const retry = await queue({ locationPrecision: 'exact' });
    be.tables.observations.push({ id: retry, observer_id: USER_ID, obscure_level_requested: '5km' });
    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    const patch = be.calls('PATCH', '/rest/v1/observations').at(-1)!.body as Record<string, unknown>;
    expect('obscure_level_requested' in patch).toBe(false);
  });

  it("the photo's date is the observed date; an old outbox row without one still syncs with its save time", async () => {
    const dated = await queue({ observedAt: '2026-11-03T13:15:00.000Z' });
    const old = await queue();
    expect(await sync.syncOutbox()).toMatchObject({ synced: 2, failed: 0 });
    const sent = (id: string) => be.calls('POST', '/rest/v1/observations')
      .map((r) => (Array.isArray(r.body) ? r.body[0] : r.body) as Record<string, unknown>)
      .find((b) => b.id === id)!;
    expect(sent(dated).observed_at).toBe('2026-11-03T13:15:00.000Z');
    expect(sent(old).observed_at).toBe('2026-12-01T15:00:00.000Z');
  });

  it('a retry never sends the date again, so a later edit on the server stays', async () => {
    const id = await queue({ observedAt: '2026-11-03T13:15:00.000Z' });
    be.tables.observations.push({ id, observer_id: USER_ID, observed_at: '2026-11-04T09:00:00.000Z' });
    expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
    const patch = be.calls('PATCH', '/rest/v1/observations').at(-1)!.body as Record<string, unknown>;
    expect('observed_at' in patch).toBe(false);
    expect(serverObs(id)[0].observed_at).toBe('2026-11-04T09:00:00.000Z');
  });

  describe('saved before its photos were read', () => {
    const SAVED = '2026-12-22T15:00:00.000Z';
    const HERE = { lat: 21.15, lng: -86.85, accuracyM: 10, altitudeM: null, capturedFrom: 'gps' as const };
    const photo = (name: string) => readFileSync(join(__dirname, '../e2e/fixtures/photos', name));
    let n = 0;
    const put = async (status: 'pending' | 'draft', file: string, over: Partial<Observation> = {}) => {
      const id = `00000000-0000-4000-9000-0000000000${String(++n).padStart(2, '0')}`;
      const bytes = photo(file);
      await db.observations.put({ id, observer_kind: 'user', sync_status: status, sync_attempts: 0, created_at: SAVED, updated_at: SAVED,
        data: observation(id, { createdAt: SAVED, observedAtPending: true, photos: [{ id: `${id}-p` }] as Observation['photos'], ...over }) });
      await db.mediaBlobs.put({ id: `${id}-p`, observation_id: id,
        blob: new Blob([bytes], { type: 'image/jpeg' }), mime_type: 'image/jpeg', size_bytes: bytes.length, uploaded: false });
      return id;
    };
    const sent = (id: string) => be.calls('POST', '/rest/v1/observations')
      .map((r) => (Array.isArray(r.body) ? r.body[0] : r.body) as Record<string, unknown>)
      .find((b) => b.id === id);

    it("the photo's own date and place go in; a typed date and a map pick are kept", async () => {
      const pending = await put('pending', 'old-gps.jpg', { location: { ...HERE, capturedFrom: 'manual' } });
      const withFix = await put('draft', 'old-gps.jpg', { location: HERE });
      const typed = await put('draft', 'old-gps.jpg', { location: HERE, observedAt: '2026-12-02T10:30:00.000Z' });
      expect(await sync.promoteDraftsWithGps()).toBe(2);
      expect(await sync.syncOutbox()).toMatchObject({ synced: 3, failed: 0 });
      expect(sent(pending)!.observed_at).toBe('2026-12-03T13:15:00.000Z');
      expect(sent(pending)!.location_source).toBe('manual');
      expect(sent(withFix)!.observed_at).toBe('2026-12-03T13:15:00.000Z');
      expect(sent(withFix)!.location_source).toBe('exif');
      expect(sent(typed)!.observed_at).toBe('2026-12-02T10:30:00.000Z');
      expect((await db.observations.get(pending))?.data.observedAtPending).toBe(false);
    });

    it('an old photo with no place does not take the position the device had; a fresh one does', async () => {
      const old = await put('draft', 'old-no-gps.jpg', { location: HERE });
      const fresh = await put('draft', 'old-no-gps.jpg', { location: HERE, createdAt: '2026-12-03T13:20:00.000Z' });
      expect(await sync.promoteDraftsWithGps()).toBe(1);
      const kept = await db.observations.get(old);
      expect(kept?.sync_status).toBe('draft');
      expect(kept?.data.location).toMatchObject({ lat: 0, lng: 0 });
      expect(kept?.data.observedAt).toBe('2026-12-03T13:15:00.000Z');
      expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
      expect(sent(fresh)!.location_source).toBe('gps');
      expect(sent(old)).toBeUndefined();
    });

    it("several photos: the first in the observation's order decides, as in the form", async () => {
      const id = await put('draft', 'old-gps.jpg', { location: HERE });
      // A second photo stored under an id that sorts first, but listed first in the observation.
      const far = photo('far-gps.jpg');
      await db.mediaBlobs.put({ id: '00000000-0000-0000-0000-000000000000', observation_id: id,
        blob: new Blob([far], { type: 'image/jpeg' }), mime_type: 'image/jpeg', size_bytes: far.length, uploaded: false });
      const rec = (await db.observations.get(id))!;
      await db.observations.update(id, { data: { ...rec.data, photos: [{ id: `${id}-p` }, { id: '00000000-0000-0000-0000-000000000000' }] as Observation['photos'] } });
      expect(await sync.promoteDraftsWithGps()).toBe(1);
      expect((await db.observations.get(id))?.data.observedAt).toBe('2026-12-03T13:15:00.000Z');
    });

    it('a pending row whose old photo has no place goes back to draft, never out at (0,0)', async () => {
      const id = await put('pending', 'old-no-gps.jpg', { location: HERE });
      expect(await sync.syncOutbox()).toMatchObject({ synced: 0, failed: 0 });
      expect(sent(id)).toBeUndefined();
      const rec = await db.observations.get(id);
      expect(rec?.sync_status).toBe('draft');
      expect(rec?.data.observedAt).toBe('2026-12-03T13:15:00.000Z');
    });

    it('a row that becomes a draft for lack of a place says why, once', async () => {
      const notices = await import('../../src/lib/sync-notices');
      const told = vi.spyOn(notices, 'notifyNeedsPlace').mockResolvedValue();
      const id = await put('pending', 'old-no-gps.jpg', { location: HERE });
      await sync.syncOutbox();
      await sync.syncOutbox();
      await sync.promoteDraftsWithGps();
      await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1));
      expect(told).toHaveBeenCalledWith(id);
      expect((await db.observations.get(id))?.data.placeMissing).toBe('photo_elsewhere');
      told.mockRestore();
    });

    it('a draft saved with no position at all is not told its position was dropped', async () => {
      const notices = await import('../../src/lib/sync-notices');
      const told = vi.spyOn(notices, 'notifyNeedsPlace').mockResolvedValue();
      const { placeMissingReason } = await import('../../src/lib/draft-place');
      const id = await put('draft', 'old-no-gps.jpg', { location: { lat: 0, lng: 0, accuracyM: 0, altitudeM: null, capturedFrom: 'gps' } });
      await sync.promoteDraftsWithGps();
      const rec = (await db.observations.get(id))!;
      expect(rec.data.observedAtPending).toBe(false);
      expect(placeMissingReason(rec)).toBe('no_fix');
      expect(told).not.toHaveBeenCalled();
      told.mockRestore();
    });

    it('a place is not written over a row that no longer needs one', async () => {
      const { addPlace } = await import('../../src/lib/draft-place');
      const id = await queue();
      expect(await sync.syncOutbox()).toMatchObject({ synced: 1 });
      expect(await addPlace(id, { lat: 17.0651, lng: -96.7236, source: 'map' })).toBeNull();
      expect((await db.observations.get(id))?.sync_status).toBe('synced');
    });

    it('once the person adds a place, the draft uploads with it', async () => {
      const { addPlace, draftNeed } = await import('../../src/lib/draft-place');
      const id = await put('pending', 'old-no-gps.jpg', { location: HERE });
      await sync.syncOutbox();
      expect(draftNeed((await db.observations.get(id))!)).toBe('place');
      const saved = await addPlace(id, { lat: 17.0651, lng: -96.7236, source: 'map' });
      expect(saved?.sync_status).toBe('pending');
      expect(saved?.data.placeMissing).toBeUndefined();
      expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
      expect(sent(id)!.location).toBe('SRID=4326;POINT(-96.7236 17.0651)');
      expect(sent(id)!.location_source).toBe('manual');
      expect(sent(id)!.observed_at).toBe('2026-12-03T13:15:00.000Z');
    });

    it('a place given while the photos still wait to be read is kept when they are read', async () => {
      const { addPlace } = await import('../../src/lib/draft-place');
      const id = await put('draft', 'old-no-gps.jpg', { location: { lat: 0, lng: 0, accuracyM: 0, altitudeM: null, capturedFrom: 'gps' } });
      await addPlace(id, { lat: 17.0651, lng: -96.7236, accuracyM: 8, source: 'gps' });
      expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
      expect(sent(id)!.location).toBe('SRID=4326;POINT(-96.7236 17.0651)');
      expect(sent(id)!.location_source).toBe('gps');
    });

    it("the person's own place, even from the device's GPS, wins over the photo's", async () => {
      const { addPlace } = await import('../../src/lib/draft-place');
      const id = await put('draft', 'old-gps.jpg', { location: { lat: 0, lng: 0, accuracyM: 0, altitudeM: null, capturedFrom: 'gps' } });
      await addPlace(id, { lat: 17.0651, lng: -96.7236, accuracyM: 8, source: 'gps' });
      expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
      expect(sent(id)!.location).toBe('SRID=4326;POINT(-96.7236 17.0651)');
      expect(sent(id)!.location_source).toBe('gps');
    });

    it('a place the person gives while the photos are read is kept', async () => {
      const { readPhotosLater } = await import('../../src/lib/photo-date-later');
      const id = await put('draft', 'old-gps.jpg', { location: HERE });
      const reading = readPhotosLater((await db.observations.get(id))!);
      const rec = (await db.observations.get(id))!;
      await db.observations.update(id, { data: { ...rec.data, location: { ...HERE, lat: 17.06, capturedFrom: 'manual' } } });
      await reading;
      const after = (await db.observations.get(id))!;
      expect(after.data.location).toMatchObject({ lat: 17.06, capturedFrom: 'manual' });
      expect(after.data.observedAt).toBe('2026-12-03T13:15:00.000Z');
    });

    it('a stored photo that cannot be read holds back only its own row', async () => {
      const stuck = await put('pending', 'old-gps.jpg');
      const other = await queue();
      vi.spyOn(NodeBlob.prototype, 'arrayBuffer').mockRejectedValueOnce(new Error('NotReadableError'));
      expect(await sync.syncOutbox()).toMatchObject({ synced: 1, failed: 0 });
      expect(sent(other)).toBeDefined();
      expect(sent(stuck)).toBeUndefined();
      expect((await db.observations.get(stuck))?.data.observedAtPending).toBe(true);
    });

    it('while the reader cannot load, nothing goes out with the save time instead', async () => {
      vi.doMock('exifr', () => { throw new Error('chunk failed'); });
      await load();
      const draft = await put('draft', 'old-gps.jpg', { location: HERE });
      const pending = await put('pending', 'old-gps.jpg');
      expect(await sync.promoteDraftsWithGps()).toBe(0);
      // It waits, unsynced and not an error; the next sync tries again.
      expect(await sync.syncOutbox()).toMatchObject({ synced: 0, failed: 0 });
      expect(sent(pending)).toBeUndefined();
      expect((await db.observations.get(pending))?.sync_status).toBe('pending');
      expect((await db.observations.get(draft))?.data.observedAtPending).toBe(true);
      vi.doUnmock('exifr');
    });
  });

  it('syncing again after success sends nothing new', async () => {
    const id = await queue();
    await sync.syncOutbox();
    const before = be.requests.length;
    const objects = be.r2Objects.size;

    expect(await sync.syncOutbox()).toMatchObject({ synced: 0, failed: 0 });
    expect(be.requests.slice(before).filter((r) => r.method !== 'GET' && r.method !== 'HEAD')).toHaveLength(0);
    expect(be.r2Objects.size).toBe(objects);
    expect(serverObs(id)).toHaveLength(1);
    expect(serverMedia(id)).toHaveLength(1);
  });

  for (const locks of ['with Web Locks', 'without Web Locks (Safari before 15.4)'] as const) {
    it(`two syncs started together upload and write each observation once (${locks})`, async () => {
      if (locks === 'with Web Locks') vi.spyOn(navigator, 'locks', 'get').mockReturnValue(fakeLocks());
      const id = await queue();
      const [a, b] = await Promise.all([sync.syncOutbox(), sync.syncOutbox()]);

      expect(a.synced + b.synced).toBe(1);
      expect(a.failed + b.failed).toBe(0);
      expect(serverObs(id)).toHaveLength(1);
      expect(be.calls('POST', '/rest/v1/observations')).toHaveLength(1);
      expect(serverMedia(id)).toHaveLength(1);
      const photoPresigns = be.calls('POST', '/functions/v1/get-upload-url')
        .filter((r) => String((r.body as { key: string }).key).startsWith('observations/'));
      expect(photoPresigns).toHaveLength(1);
    });
  }
});
