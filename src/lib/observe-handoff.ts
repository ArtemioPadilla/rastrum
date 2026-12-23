/**
 * Photos (and sounds, videos) handed to Observe from elsewhere: the share
 * sheet (public/sw.js stashes what another app shares) and chat's "Save as
 * observation". They wait in Cache Storage, which survives the navigation and
 * a reload, and Observe takes them in through the same path as a picked file.
 * The stash is cleared only once Observe has them in its saved state, so a
 * reload or an error in between does not lose them.
 *
 * The first visit after the handoff puts the files in the form by itself;
 * after that (they were not saved), Observe asks: add them, or discard them.
 *
 * Layout, shared with public/sw.js (tests/unit/observe-handoff.test.ts holds
 * both to it): `${STASH}/meta` = { v: 1, at, n, more?, d?, title, text }
 * (more: files beyond MAX_FILES that were shared; d: already offered), then
 * `${STASH}/0` … `${STASH}/${n - 1}`, one file each, its name in
 * X-Rastrum-File-Name.
 */
export const HANDOFF_CACHE = 'rastrum-share-target-v1';
export const STASH = '/share-target-stash';
/** Older than this, a stash is left over from another day: dropped unread. */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Files Observe takes from one share; public/sw.js keeps no more. */
export const MAX_FILES = 50;

export interface HandoffMeta { v: 1; at: number; n: number; more?: number; d?: 1; title?: string; text?: string }

/** A file Observe can take: photo, sound or video (pipeline-engine's triageFile). */
export function isUsable(file: { type?: string; name?: string }): boolean {
  const mime = (file.type ?? '').toLowerCase();
  if (/^(image|audio|video)\//.test(mime)) return true;
  if (mime && mime !== 'application/octet-stream') return false;
  return /\.(jpe?g|png|webp|hei[cf]|gif|avif|bmp|mp3|wav|ogg|m4a|aac|flac|opus|weba|mp4|mov|webm|avi|mkv|m4v|3gp)$/i.test(file.name ?? '');
}

export function parseMeta(raw: unknown, now: number): HandoffMeta | 'stale' | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Partial<HandoffMeta>;
  if (m.v !== 1 || typeof m.at !== 'number' || !Number.isInteger(m.n) || (m.n ?? 0) < 1 || (m.n ?? 0) > MAX_FILES) return null;
  if (now - m.at > MAX_AGE_MS || m.at - now > 60_000) return 'stale';
  return m as HandoffMeta;
}

export async function clearHandoff(): Promise<void> {
  const cache = await caches.open(HANDOFF_CACHE);
  for (const r of await cache.keys()) await cache.delete(r);
}

/** Writes files for Observe to take in, replacing anything waiting there. */
export async function stashHandoff(files: File[], now = Date.now()): Promise<void> {
  const cache = await caches.open(HANDOFF_CACHE);
  for (const r of await cache.keys()) await cache.delete(r);
  try {
    for (let i = 0; i < files.length; i++) {
      await cache.put(`${STASH}/${i}`, new Response(files[i], {
        headers: {
          'Content-Type': files[i].type || 'application/octet-stream',
          'X-Rastrum-File-Name': encodeURIComponent(files[i].name || `shared-${i + 1}`),
        },
      }));
    }
    await writeMeta(cache, { v: 1, at: now, n: files.length });
  } catch (err) {
    await clearHandoff();
    throw err;
  }
}

export interface Handoff {
  files: File[];
  unusable: string[];
  /** Shared beyond MAX_FILES, not kept. */
  more: number;
  /** Already put in the form once and not saved. */
  offered: boolean;
}

async function writeMeta(cache: Cache, meta: HandoffMeta): Promise<void> {
  await cache.put(`${STASH}/meta`, new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
}

/**
 * What is waiting, or null. A stash that is stale, unreadable or empty is
 * cleared here, since it can never be taken in.
 */
export async function readHandoff(now = Date.now()): Promise<Handoff | null> {
  if (typeof caches === 'undefined') return null;
  const cache = await caches.open(HANDOFF_CACHE);
  const metaRes = await cache.match(`${STASH}/meta`);
  if (!metaRes) {
    // Files with no meta: a write that stopped part way. Never readable.
    if ((await cache.keys()).length) await clearHandoff();
    return null;
  }
  const meta = parseMeta(await metaRes.json().catch(() => null), now);
  if (!meta || meta === 'stale') { await clearHandoff(); return null; }
  const files: File[] = [];
  const unusable: string[] = [];
  for (let i = 0; i < meta.n; i++) {
    const res = await cache.match(`${STASH}/${i}`);
    if (!res) continue;
    let name = `shared-${i + 1}`;
    try { name = decodeURIComponent(res.headers.get('X-Rastrum-File-Name') ?? name); } catch { /* keep the default */ }
    const blob = await res.blob();
    const file = new File([blob], name, { type: res.headers.get('Content-Type') ?? blob.type });
    if (file.size > 0 && isUsable(file)) files.push(file);
    else unusable.push(name);
  }
  if (!files.length && !unusable.length) { await clearHandoff(); return null; }
  return { files, unusable, more: Math.max(0, Math.floor(meta.more ?? 0)), offered: meta.d === 1 };
}

/** Records that the waiting files have been put in the form once. */
async function markOffered(): Promise<void> {
  const cache = await caches.open(HANDOFF_CACHE);
  const raw = await (await cache.match(`${STASH}/meta`))?.json().catch(() => null);
  const meta = parseMeta(raw, Date.now());
  if (meta && meta !== 'stale') await writeMeta(cache, { ...meta, d: 1 });
}

/**
 * Observe's side: put what is waiting into the form as if it had been picked
 * (`rastrum:files-dropped`, so previews, praise, the repeat check and the
 * pipeline all run), say in words what it could not take, and clear the stash
 * when the observation holding them is saved (`rastrum:obs-saved` after
 * they went in). Until then a reload brings the files back: the first time by
 * themselves, later behind an Add / Discard banner, so a share left unsaved is
 * not identified again on every visit, and saving something else leaves it.
 */
export async function deliverHandoff(doc: Document = document): Promise<Handoff | null> {
  const h = await readHandoff();
  if (!h) return null;
  const note = doc.getElementById('obs2-handoff-unusable');
  if (note && !h.offered && (h.unusable.length || h.more)) {
    const lines: string[] = [];
    if (h.unusable.length) lines.push((note.dataset.template ?? '{files}').replace('{files}', () => h.unusable.join(', ')));
    if (h.more) lines.push((note.dataset.more ?? '{n}').replace('{n}', String(h.more)));
    note.textContent = lines.join(' ');
    note.classList.remove('hidden');
  }
  if (!h.files.length) { await clearHandoff(); return h; }
  const take = () => {
    doc.addEventListener('rastrum:obs-saved', () => { void clearHandoff().catch(() => {}); }, { once: true });
    doc.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: h.files } }));
  };
  const waiting = doc.getElementById('obs2-handoff-waiting');
  if (!h.offered || !waiting) { take(); await markOffered().catch(() => {}); return h; }
  // The resume banner would offer the same share without its files (a reload
  // drops them): this banner has them, so it alone is shown. The flag stops
  // the resume code from showing it if it answers after this.
  const latest = await import('./pipeline-engine').then((m) => m.loadPipelineState('__latest__')).catch(() => null);
  const names = (xs: string[]) => [...xs].sort().join('\n');
  const resume = doc.getElementById('obs2-resume-banner');
  if (resume && latest && names(latest.files.map((f) => (f as { fileName?: string }).fileName ?? f.file?.name ?? '')) === names(h.files.map((f) => f.name))) {
    resume.dataset.handoff = '1';
    resume.classList.add('hidden');
  }
  waiting.classList.remove('hidden');
  waiting.querySelector('[data-handoff="add"]')?.addEventListener('click', () => { waiting.classList.add('hidden'); take(); }, { once: true });
  waiting.querySelector('[data-handoff="discard"]')?.addEventListener('click', () => {
    waiting.classList.add('hidden');
    void clearHandoff().catch(() => {});
  }, { once: true });
  return h;
}
