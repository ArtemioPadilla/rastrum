import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileExtension, filesOnlyHere, isGuestNotUploaded, isOrphanToPrune, isOtherAccount, ORPHAN_BLOB_AGE_MS } from '../../src/lib/unsynced';

const ME = 'u-me';
const row = (kind: 'user' | 'guest', id?: string) =>
  ({ observer_kind: kind, data: { observerRef: id ? { kind, id } : { kind } } }) as never;

describe('isOtherAccount', () => {
  it.each([
    ['my row', row('user', ME), false],
    ['another account\'s row', row('user', 'u-other'), true],
    ['a guest row (nobody\'s yet)', row('guest'), false],
    ['a user row without an id', row('user'), false],
  ])('%s', (_n, r, expected) => {
    expect(isOtherAccount(r, ME)).toBe(expected);
  });
});

describe('isGuestNotUploaded', () => {
  it.each([
    ['a guest draft', { observer_kind: 'guest', sync_status: 'draft' }, true],
    ['a guest row waiting to upload', { observer_kind: 'guest', sync_status: 'pending' }, true],
    ['a guest row that failed', { observer_kind: 'guest', sync_status: 'error' }, true],
    ['an uploaded guest row', { observer_kind: 'guest', sync_status: 'synced' }, false],
    ['an account\'s row', { observer_kind: 'user', sync_status: 'pending' }, false],
  ])('%s', (_n, r, expected) => {
    expect(isGuestNotUploaded(r as never)).toBe(expected);
  });
});

describe('isOrphanToPrune', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const live = new Set(['obs-1']);
  it('keeps the files of an observation still on this device', () => {
    expect(isOrphanToPrune({ observation_id: 'obs-1', created_at: '2020-01-01T00:00:00Z' }, live, now)).toBe(false);
  });
  it('keeps a recent orphan (a save may still be writing it)', () => {
    expect(isOrphanToPrune({ observation_id: 'gone', created_at: new Date(now - ORPHAN_BLOB_AGE_MS + 60_000).toISOString() }, live, now)).toBe(false);
  });
  it('never prunes a file the server refused (it may be the only copy)', () => {
    expect(isOrphanToPrune({ observation_id: 'gone', upload_rejected: 'too_large' }, live, now)).toBe(false);
  });
  it('reads only the orphans, not every file on the device', () => {
    const src = readFileSync('src/lib/unsynced.ts', 'utf8');
    const fn = src.slice(src.indexOf('export async function pruneOrphanBlobs'));
    expect(fn.slice(0, 600)).toContain(".where('observation_id').noneOf([...live])");
    expect(fn.slice(0, 600)).not.toContain('mediaBlobs.toArray()');
  });
  it('prunes an orphan older than a day, and one from before timestamps', () => {
    expect(isOrphanToPrune({ observation_id: 'gone', created_at: new Date(now - ORPHAN_BLOB_AGE_MS - 1).toISOString() }, live, now)).toBe(true);
    expect(isOrphanToPrune({ observation_id: 'gone' }, live, now)).toBe(true);
  });
});

describe('filesOnlyHere', () => {
  it('is the refused files only', () => {
    const blobs = [
      { id: 'a', upload_rejected: 'too_large' },
      { id: 'b', uploaded: true },
      { id: 'c', upload_rejected: 'unsupported_type' },
    ] as never[];
    expect(filesOnlyHere(blobs).map((b: { id: string }) => b.id)).toEqual(['a', 'c']);
  });
});

describe('another account\'s rows are skipped, not failed', () => {
  it('the flush leaves them out of the queue before it starts', () => {
    const src = readFileSync('src/lib/sync.ts', 'utf8');
    const filter = src.indexOf('waiting.filter((rec) => !isOtherAccount(rec, session.user.id))');
    expect(filter).toBeGreaterThan(0);
    expect(filter).toBeLessThan(src.indexOf('emit(SYNC_EVENTS.start'));
    expect(filter).toBeLessThan(src.indexOf('for (const rec of queued) {'));
  });
});

describe('orphan files are removed on the next flush', () => {
  it('the flush prunes before reading the queue, and a prune failure does not stop it', () => {
    const src = readFileSync('src/lib/sync.ts', 'utf8');
    const prune = src.indexOf('pruneOrphanBlobs(');
    expect(prune).toBeGreaterThan(0);
    expect(prune).toBeLessThan(src.indexOf('for (const rec of queued) {'));
    expect(src.slice(prune, prune + 200)).toMatch(/\.catch\(/);
  });
});

describe('fileExtension', () => {
  it.each([
    ['image/jpeg', 'jpg'],
    ['audio/webm;codecs=opus', 'webm'],
    ['image/svg+xml', 'svg'],
    ['AUDIO/MP4', 'm4a'],
    ['', 'bin'],
    [undefined, 'bin'],
    ['application/x-weird', 'bin'],
  ])('%s -> %s', (mime, ext) => {
    expect(fileExtension(mime)).toBe(ext);
  });
});

describe('another account, signed out', () => {
  it('with no account signed in, every account\'s row is another\'s; guest rows are not', () => {
    expect(isOtherAccount(row('user', ME), null)).toBe(true);
    expect(isOtherAccount(row('guest'), null)).toBe(false);
  });
});

describe('another account\'s rows stay off this account\'s map', () => {
  it('the Explore map skips them before adding a point', () => {
    const src = readFileSync('src/components/ExploreMap.astro', 'utf8');
    const loop = src.slice(src.indexOf('for (const rec of local) {'));
    expect(loop.indexOf('if (isOtherAccount(rec, uid)) continue;')).toBeGreaterThan(0);
    expect(loop.indexOf('if (isOtherAccount(rec, uid)) continue;')).toBeLessThan(loop.indexOf('features.push('));
  });
});
