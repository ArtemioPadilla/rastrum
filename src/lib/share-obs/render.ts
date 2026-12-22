// First paint of /share/obs/: name, who, when, photo. Runs ahead of every
// other bundle, so it imports only model.ts: one more import is one more
// round trip before anything shows (sensitive-media and cascade-trace cost
// 1.1 s on a slow phone).
import { names, observer, observerLine, primaryIdentification, sharePath, status, type Lang, type MediaRow, type ObservationRow } from './model';
import { EARLY_KEY } from './query';

export type Text = Record<string, string>;

export interface EarlyRead {
  id: string;
  signedIn: boolean;
  rows: Promise<ObservationRow[]>;
  /** Main photo, already downloading. Unset for one we hide first (#1221). */
  hero?: MediaRow;
  /** What is downloading for `hero`: a phone-sized copy on small screens.
   *  Unset when that is the photo itself, or once the copy failed. */
  heroSrc?: string;
}

export const earlyRead = () => (window as unknown as Record<string, EarlyRead | undefined>)[EARLY_KEY];

export const pageLang = (): Lang => (document.documentElement.lang === 'es' ? 'es' : 'en');

interface PageText { text: Text; sources: Text; observe: unknown }
let textCache: PageText | null = null;
export function pageText(): PageText {
  textCache ??= JSON.parse(document.getElementById('obs-text')?.textContent || '{"text":{},"sources":{},"observe":{}}') as PageText;
  return textCache;
}

export const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

export function show(id: string, visible = true): void {
  el(id)?.classList.toggle('hidden', !visible);
}

export function setText(id: string, value: string): void {
  const node = el(id);
  if (node) node.textContent = value;
}

/** Everything that depends only on the row and on who is looking. Safe to call
 *  again after a change. */
export function paintIdentity(row: ObservationRow, viewer: { signedIn: boolean; isOwner: boolean }): void {
  const lang = pageLang();
  const { text, sources } = pageText();
  const n = names(row, lang);
  const title = n?.title ?? text.title_unidentified;

  const h1 = el('species');
  if (h1) {
    h1.textContent = title;
    h1.classList.toggle('italic', n?.titleIsScientific === true);
  }
  setText('species-scientific', n?.scientific ?? '');
  show('species-scientific', !!n?.scientific);

  const s = status(row);
  const chip = el('id-status');
  if (chip) {
    chip.textContent = text[`status_${s}`];
    chip.dataset.status = s;
  }
  const primary = primaryIdentification(row);
  const human = !primary?.source || primary.source === 'human';
  const by = !n || !primary ? ''
    : human ? text.source_person
    : text.source_ai.replace('{name}', sources[primary.source ?? ''] ?? primary.source)
      + (typeof primary.confidence === 'number' ? ` · ${Math.round(primary.confidence * 100)}%` : '');
  setText('id-source', by);
  show('id-source', !!by);

  const who = observer(row, viewer);
  const line = observerLine(who, viewer.signedIn);
  const observerEl = el('observer');
  if (observerEl) {
    observerEl.textContent = '';
    if (line.handle && who.username) {
      const a = document.createElement('a');
      a.href = `/${lang}/u/?username=${encodeURIComponent(who.username)}`;
      a.textContent = line.handle;
      a.className = 'font-medium text-emerald-700 dark:text-emerald-400 hover:underline';
      observerEl.append(a);
    } else {
      observerEl.textContent = who.name ?? text.anonymous;
    }
  }
  setText('observer-name', line.realName);
  show('observer-name', line.reserveName);
  const when = new Date(row.observed_at).toLocaleDateString(lang === 'es' ? 'es-MX' : 'en-US', { dateStyle: 'long' });
  setText('meta', [when, row.state_province].filter(Boolean).join(' · '));

  document.title = `${title} — Rastrum`;
  const share = el('obs-share-btn');
  if (share) {
    share.dataset.shareTitle = document.title;
    share.dataset.shareText = text.share_text.replace('{name}', title);
    share.dataset.shareUrl = `${location.origin}${sharePath(row.id)}`;
  }
}

/** Put the main photo on screen without waiting for the gallery's bundle. */
function paintHero(early: EarlyRead): void {
  const first = early.hero;
  if (!first) return;
  const btn = document.querySelector<HTMLElement>('[data-gallery-id="obs-detail"] [data-photo-hero]');
  const img = btn?.querySelector('img');
  if (!btn || !img || img.getAttribute('src')) return;
  img.fetchPriority = 'high';
  img.dataset.photoId = first.id;
  img.dataset.fullSrc = first.url;
  if (early.heroSrc) {
    // The resizer answers 503 when it is off or over quota.
    img.addEventListener('error', () => {
      if (img.getAttribute('src') !== early.heroSrc) return;
      early.heroSrc = undefined;
      img.src = first.url;
    });
  }
  img.src = early.heroSrc ?? first.url;
  btn.classList.remove('hidden');
  document.querySelector('[data-gallery-id="obs-detail"] [data-photo-empty]')?.classList.add('hidden');
}

export function reveal(): void {
  show('loading', false);
  show('err', false);
  show('obs');
}

export async function paintEarly(): Promise<void> {
  const early = earlyRead();
  if (!early) return;
  const row = (await early.rows.catch(() => []))[0];
  if (!row) return; // the page script decides what an empty answer means
  paintIdentity(row, { signedIn: early.signedIn, isOwner: false });
  paintHero(early);
  reveal();
}
