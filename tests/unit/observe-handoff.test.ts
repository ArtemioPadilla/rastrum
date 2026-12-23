/**
 * Photos shared from another app (or saved from chat) reach Observe: the
 * service worker keeps every shared file, Observe takes them in through the
 * picked-file path, and the stash is cleared only once the observation is
 * saved. Runs the shipped public/sw.js and src/lib/observe-handoff.ts against
 * the same fake Cache Storage, so the layout they share cannot drift.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadServiceWorker, FakeCache, type SwHarness } from '../helpers/sw-harness';

const latestPipeline = vi.hoisted(() => ({ value: null as null | { files: Array<{ fileName: string }> } }));
vi.mock('../../src/lib/pipeline-engine', () => ({ loadPipelineState: async () => latestPipeline.value }));
import {
  HANDOFF_CACHE, MAX_AGE_MS, STASH, deliverHandoff, isUsable, parseMeta, readHandoff, stashHandoff,
} from '../../src/lib/observe-handoff';

let sw: SwHarness;
const realCaches = (globalThis as { caches?: unknown }).caches;

beforeEach(() => {
  sw = loadServiceWorker();
  (globalThis as { caches?: unknown }).caches = sw.caches;
  latestPipeline.value = null;
  document.body.innerHTML = '<div id="obs2-resume-banner"></div><p id="obs2-handoff-unusable" class="hidden" data-template="Cannot use {files}." data-more="{n} more not added."></p>'
    + '<div id="obs2-handoff-waiting" class="hidden"><button data-handoff="add"></button><button data-handoff="discard"></button></div>';
});
afterEach(() => {
  (globalThis as { caches?: unknown }).caches = realCaches;
  vi.useRealTimers();
});

const jpeg = (name: string) => new File([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], name, { type: 'image/jpeg' });

async function share(fields: Array<[string, File | string]>, lang = 'en-US,en;q=0.9'): Promise<Response> {
  const form = new FormData();
  for (const [k, v] of fields) form.append(k, v);
  const res = await sw.fetch(new Request('https://rastrum.org/share-target', {
    method: 'POST', body: form, headers: { 'accept-language': lang },
  }));
  if (!res) throw new Error('the service worker did not answer the share');
  return res;
}

const stashKeys = async () => (await (await sw.caches.open(HANDOFF_CACHE)).keys()).map((r) => new URL(r.url).pathname).sort();

describe('the service worker keeps what is shared', () => {
  it('keeps every shared file and opens Observe in the sharer\'s language', async () => {
    const res = await share([['image', jpeg('a.jpg')], ['image', jpeg('b.jpg')], ['audio', new File(['x'], 'c.m4a', { type: 'audio/mp4' })], ['title', 'From the gallery']]);
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/en/observe/');
    expect(await stashKeys()).toEqual([`${STASH}/0`, `${STASH}/1`, `${STASH}/2`, `${STASH}/meta`]);

    const es = await share([['image', jpeg('d.jpg')]], 'es-MX,es;q=0.9');
    expect(new URL(es.headers.get('location')!).pathname).toBe('/es/observar/');
    // A new share replaces what was waiting.
    expect(await stashKeys()).toEqual([`${STASH}/0`, `${STASH}/meta`]);
  });

  it('keeps the first 50 of a larger share and counts the rest', async () => {
    const res = await share(Array.from({ length: 52 }, (_, i) => ['image', jpeg(`p${i}.jpg`)] as [string, File]));
    expect(res.status).toBe(303);
    const h = await readHandoff();
    expect(h?.files).toHaveLength(50);
    expect(h?.more).toBe(2);
  });

  it('a share with no file still opens Observe and leaves a share already waiting alone', async () => {
    const res = await share([['text', 'just words']]);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/en/observe/');
    expect(await stashKeys()).toEqual([]);
    await share([['image', jpeg('waiting.jpg')]]);
    await share([['url', 'https://example.org']]);
    expect((await readHandoff())?.files.map((f) => f.name)).toEqual(['waiting.jpg']);
  });

  it('a share cut off part way leaves nothing behind', async () => {
    const cache = await sw.caches.open(HANDOFF_CACHE);
    const put = FakeCache.prototype.put;
    let calls = 0;
    cache.put = async function (req, res) {
      if (++calls === 2) throw new DOMException('full', 'QuotaExceededError');
      return put.call(this, req, res);
    };
    await share([['image', jpeg('a.jpg')], ['image', jpeg('b.jpg')]]);
    expect(await stashKeys()).toEqual([]);
  });
});

describe('Observe reads what the service worker kept', () => {
  it('gets back the files with their names and types', async () => {
    await share([['image', jpeg('flor.jpg')], ['video', new File(['v'], 'clip.mp4', { type: 'video/mp4' })]]);
    const h = await readHandoff();
    expect(h?.files.map((f) => [f.name, f.type])).toEqual([['flor.jpg', 'image/jpeg'], ['clip.mp4', 'video/mp4']]);
    expect(h?.unusable).toEqual([]);
  });

  it('names a file it cannot use instead of dropping it silently', async () => {
    await share([['image', jpeg('ok.jpg')], ['image', new File(['%PDF'], 'notes.pdf', { type: 'application/pdf' })]]);
    const h = await readHandoff();
    expect(h?.files.map((f) => f.name)).toEqual(['ok.jpg']);
    expect(h?.unusable).toEqual(['notes.pdf']);
  });

  it('a stash older than a day is dropped unread, and cleared', async () => {
    await stashHandoff([jpeg('old.jpg')], Date.now() - MAX_AGE_MS - 1000);
    expect(await readHandoff()).toBeNull();
    expect(await stashKeys()).toEqual([]);
  });

  it('nothing waiting is nothing to do; files with no meta are cleared', async () => {
    expect(await readHandoff()).toBeNull();
    await (await sw.caches.open(HANDOFF_CACHE)).put(`${STASH}/0`, new Response('orphan'));
    expect(await readHandoff()).toBeNull();
    expect(await stashKeys()).toEqual([]);
  });
});

describe('Observe takes them in and clears the stash only once saved', () => {
  it('puts the files in the form through the picked-file event, and keeps the stash until the save', async () => {
    await share([['image', jpeg('a.jpg')], ['image', jpeg('b.jpg')]]);
    const dropped: File[][] = [];
    document.addEventListener('rastrum:files-dropped', (e) => dropped.push((e as CustomEvent<{ files: File[] }>).detail.files));

    await deliverHandoff();
    expect(dropped.map((fs) => fs.map((f) => f.name))).toEqual([['a.jpg', 'b.jpg']]);
    expect(await stashKeys()).toHaveLength(3);

    document.dispatchEvent(new Event('rastrum:obs-saved'));
    await vi.waitFor(async () => expect(await stashKeys()).toEqual([]));
  });

  it('left unsaved, the next visit offers them instead of adding them again by itself', async () => {
    await share([['image', jpeg('a.jpg')]]);
    await deliverHandoff();
    const dropped = vi.fn();
    document.addEventListener('rastrum:files-dropped', dropped);
    const waiting = document.getElementById('obs2-handoff-waiting')!;

    await deliverHandoff();
    expect(dropped).not.toHaveBeenCalled();
    expect(waiting.classList.contains('hidden')).toBe(false);
    (waiting.querySelector('[data-handoff="add"]') as HTMLButtonElement).click();
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(waiting.classList.contains('hidden')).toBe(true);
    expect(await stashKeys()).toHaveLength(2);

    await deliverHandoff();
    (waiting.querySelector('[data-handoff="discard"]') as HTMLButtonElement).click();
    await vi.waitFor(async () => expect(await stashKeys()).toEqual([]));
    expect(dropped).toHaveBeenCalledTimes(1);
  });

  it('offered again and not taken: saving another observation leaves the share waiting', async () => {
    await share([['image', jpeg('a.jpg')]]);
    await deliverHandoff();
    // Fresh page: what the first visit registered is gone.
    const fresh = document.implementation.createHTMLDocument('');
    fresh.body.innerHTML = '<div id="obs2-handoff-waiting" class="hidden"><button data-handoff="add"></button></div>';
    await deliverHandoff(fresh);
    fresh.dispatchEvent(new Event('rastrum:obs-saved'));
    await new Promise((r) => setTimeout(r, 10));
    expect(await stashKeys()).toHaveLength(2);
  });

  it('read but never put in the form (the page closed first): the next visit still adds it by itself', async () => {
    await share([['image', jpeg('a.jpg')]]);
    await readHandoff();
    const dropped = vi.fn();
    document.addEventListener('rastrum:files-dropped', dropped);
    await deliverHandoff();
    expect(dropped).toHaveBeenCalledTimes(1);
  });

  it('offered again: the resume banner for the same share gives way to this one, another one stays', async () => {
    await share([['image', jpeg('a.jpg')], ['image', jpeg('b.jpg')]]);
    await deliverHandoff();
    const resume = document.getElementById('obs2-resume-banner')!;
    latestPipeline.value = { files: [{ fileName: 'other.jpg' }] };
    await deliverHandoff();
    expect(resume.classList.contains('hidden')).toBe(false);
    latestPipeline.value = { files: [{ fileName: 'b.jpg' }, { fileName: 'a.jpg' }] };
    await deliverHandoff();
    expect(resume.classList.contains('hidden')).toBe(true);
    expect(resume.dataset.handoff).toBe('1');
  });

  it('only unusable files: says so in words, puts nothing in the form, clears', async () => {
    await share([['image', new File(['zip'], 'photos.zip', { type: 'application/zip' })]]);
    const dropped = vi.fn();
    document.addEventListener('rastrum:files-dropped', dropped);
    await deliverHandoff();
    const note = document.getElementById('obs2-handoff-unusable')!;
    expect(note.classList.contains('hidden')).toBe(false);
    expect(note.textContent).toBe('Cannot use photos.zip.');
    expect(dropped).not.toHaveBeenCalled();
    expect(await stashKeys()).toEqual([]);
  });
});

describe('Observe\'s own resume banner', () => {
  it('does not show itself for a share the handoff banner is offering', () => {
    const src = readFileSync(join(__dirname, '../../src/components/ObserveView2.astro'), 'utf8');
    expect(src).toMatch(/if \(db && pipelineCanResume\(db\.status\) && !resumeBanner\?\.dataset\.handoff\) \{\s*resumeBanner\?\.classList\.remove\('hidden'\);/);
  });
});

describe('pure rules', () => {
  it('isUsable takes photos, sounds and videos, by type or by name when the type is missing', () => {
    expect(isUsable({ type: 'image/heic', name: 'x' })).toBe(true);
    expect(isUsable({ type: 'audio/webm', name: 'x' })).toBe(true);
    expect(isUsable({ type: 'video/quicktime', name: 'x' })).toBe(true);
    expect(isUsable({ type: '', name: 'IMG_0001.HEIC' })).toBe(true);
    expect(isUsable({ type: 'application/octet-stream', name: 'song.m4a' })).toBe(true);
    expect(isUsable({ type: 'application/pdf', name: 'trick.jpg' })).toBe(false);
    expect(isUsable({ type: '', name: 'notes.txt' })).toBe(false);
  });

  it('parseMeta accepts today\'s stash only', () => {
    const now = 1_800_000_000_000;
    expect(parseMeta({ v: 1, at: now - 1000, n: 2 }, now)).toMatchObject({ n: 2 });
    expect(parseMeta({ v: 1, at: now - MAX_AGE_MS - 1, n: 1 }, now)).toBe('stale');
    expect(parseMeta({ v: 1, at: now + 3_600_000, n: 1 }, now)).toBe('stale');
    expect(parseMeta({ v: 2, at: now, n: 1 }, now)).toBeNull();
    expect(parseMeta({ v: 1, at: now, n: 0 }, now)).toBeNull();
    expect(parseMeta('junk', now)).toBeNull();
  });
});
