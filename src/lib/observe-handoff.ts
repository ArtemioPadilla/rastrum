/**
 * Photos (and sounds, videos) handed to Observe from elsewhere: the share
 * sheet (public/sw.js stashes what another app shares) and chat's "Save as
 * observation". They wait in Cache Storage, which survives the navigation and
 * a reload, and Observe takes them in through the same path as a picked file.
 * The stash is cleared only once Observe has them in its saved state, so a
 * reload or an error in between does not lose them.
 *
 * Layout, shared with public/sw.js (tests/unit/observe-handoff.test.ts holds
 * both to it): `${STASH}/meta` = { v: 1, at, n, title, text }, then
 * `${STASH}/0` … `${STASH}/${n - 1}`, one file each, its name in
 * X-Rastrum-File-Name.
 */
export const HANDOFF_CACHE = 'rastrum-share-target-v1';
export const STASH = '/share-target-stash';
/** Older than this, a stash is left over from another day: dropped unread. */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface HandoffMeta { v: 1; at: number; n: number; title?: string; text?: string }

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
  if (m.v !== 1 || typeof m.at !== 'number' || !Number.isInteger(m.n) || (m.n ?? 0) < 1 || (m.n ?? 0) > 50) return null;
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
  for (let i = 0; i < files.length; i++) {
    await cache.put(`${STASH}/${i}`, new Response(files[i], {
      headers: {
        'Content-Type': files[i].type || 'application/octet-stream',
        'X-Rastrum-File-Name': encodeURIComponent(files[i].name || `shared-${i + 1}`),
      },
    }));
  }
  const meta: HandoffMeta = { v: 1, at: now, n: files.length };
  await cache.put(`${STASH}/meta`, new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
}

export interface Handoff { files: File[]; unusable: string[] }

/**
 * What is waiting, or null. A stash that is stale, unreadable or empty is
 * cleared here, since it can never be taken in.
 */
export async function readHandoff(now = Date.now()): Promise<Handoff | null> {
  if (typeof caches === 'undefined') return null;
  const cache = await caches.open(HANDOFF_CACHE);
  const metaRes = await cache.match(`${STASH}/meta`);
  if (!metaRes) return null;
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
  return { files, unusable };
}

/**
 * Observe's side: put what is waiting into the form as if it had been picked
 * (`rastrum:files-dropped`, so previews, praise, the repeat check and the
 * pipeline all run), say in words which files it could not use, and clear the
 * stash when the observation is saved (`rastrum:obs-saved`). Until then a
 * reload brings the files back.
 */
export async function deliverHandoff(doc: Document = document): Promise<Handoff | null> {
  const h = await readHandoff();
  if (!h) return null;
  const note = doc.getElementById('obs2-handoff-unusable');
  if (h.unusable.length && note) {
    note.textContent = (note.dataset.template ?? '{files}').replace('{files}', () => h.unusable.join(', '));
    note.classList.remove('hidden');
  }
  if (!h.files.length) { await clearHandoff(); return h; }
  doc.addEventListener('rastrum:obs-saved', () => { void clearHandoff().catch(() => {}); }, { once: true });
  doc.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: h.files } }));
  return h;
}
