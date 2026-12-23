/**
 * Observe's date and place lines, loaded when a photo arrives: reads each
 * photo's own date and place (photo-meta-read.ts), paints where each value
 * came from, the "was it here?" question and the note when photos differ.
 * The page keeps the state; this module only reads files and paints.
 */
import { askWhereTaken, combinePhotoMeta, type CombinedPhotoMeta } from './photo-meta';
import { readPhotoMeta } from './photo-meta-read';
import { t } from '../i18n/utils';

const lang = () => (document.documentElement.lang === 'es' ? 'es' : 'en');
const s = () => t(lang()).observe.when_where;
const $ = (id: string) => document.getElementById(id);

export interface FilesMeta extends CombinedPhotoMeta {
  /** No place in the photos and the photo is old: ask before using the current position. */
  askWhere: boolean;
}

export async function readFilesMeta(
  files: ReadonlyArray<{ kind: string; file: Blob }>,
  now: number = Date.now(),
): Promise<FilesMeta> {
  const photos = files.filter((f) => f.kind === 'photo');
  const metas = await Promise.all(photos.map((f) => readPhotoMeta(f.file, now)));
  const combined = combinePhotoMeta(metas);
  return { ...combined, askWhere: askWhereTaken(combined, now) };
}

function fmt(iso: string, opts: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(lang() === 'es' ? 'es-MX' : 'en-US', opts).format(new Date(iso));
}

function dayOf(iso: string): string {
  const sameYear = new Date(iso).getFullYear() === new Date().getFullYear();
  return fmt(iso, sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
}

/** `yyyy-MM-ddTHH:mm` in the device's time zone, for a datetime-local input. */
export function toLocalInput(epoch: number): string {
  const d = new Date(epoch);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export type WhenSource = 'photo' | 'manual' | 'now';

/** The date line: the date and where it came from. */
export function paintWhen(iso: string | null, source: WhenSource): void {
  const text = $('obs2-when-text');
  if (!text) return;
  const str = s();
  text.textContent = iso && source !== 'now'
    ? `${fmt(iso, { dateStyle: 'medium', timeStyle: 'short' })} · ${source === 'photo' ? str.from_photo : str.from_you}`
    : str.date_now;
}

/** The sentence under the date and place when the photos disagree. */
export function paintDiffer(meta: Pick<CombinedPhotoMeta, 'datesDiffer' | 'placesDiffer'> | null): void {
  const el = $('obs2-when-note');
  if (!el) return;
  const str = s();
  const parts = [meta?.datesDiffer ? str.dates_differ : '', meta?.placesDiffer ? str.places_differ : ''].filter(Boolean);
  el.textContent = parts.join(' ');
  el.classList.toggle('hidden', parts.length === 0);
}

/** "This photo is from 3 December and doesn't say where…": shown while `takenAt` is set. */
export function paintAsk(takenAt: string | null): void {
  const box = $('obs2-where-ask');
  const text = $('obs2-where-ask-text');
  if (!box || !text) return;
  if (!takenAt) { box.classList.add('hidden'); return; }
  text.textContent = s().ask.replace('{date}', dayOf(takenAt));
  box.classList.remove('hidden');
}

/** Opens the date input with `epoch` filled in. */
export function openWhenEditor(epoch: number): void {
  const input = $('obs2-observed-at') as HTMLInputElement | null;
  const btn = $('obs2-when-change');
  if (!input) return;
  input.max = toLocalInput(Date.now());
  input.value = toLocalInput(epoch);
  $('obs2-when-edit')?.classList.remove('hidden');
  btn?.setAttribute('aria-expanded', 'true');
  input.focus();
}

/**
 * The value typed in the date input as ISO UTC: null for an empty input,
 * 'invalid' for one before 1970 or in the future (the error is shown).
 */
export function readWhenInput(now: number = Date.now()): string | null | 'invalid' {
  const input = $('obs2-observed-at') as HTMLInputElement | null;
  const err = $('obs2-when-error');
  const raw = input?.value ?? '';
  err?.classList.add('hidden');
  if (!raw) return null;
  const epoch = new Date(raw).getTime();
  if (!Number.isFinite(epoch) || epoch < Date.UTC(1970, 0, 1) || epoch > now + 10 * 60_000) {
    if (err) { err.textContent = s().date_invalid; err.classList.remove('hidden'); }
    return 'invalid';
  }
  return new Date(epoch).toISOString();
}

/** Back to a new observation: every line empty and closed. */
export function resetWhenWhere(): void {
  paintWhen(null, 'now');
  paintDiffer(null);
  paintAsk(null);
  const input = $('obs2-observed-at') as HTMLInputElement | null;
  if (input) input.value = '';
  $('obs2-when-edit')?.classList.add('hidden');
  $('obs2-when-error')?.classList.add('hidden');
  $('obs2-when-change')?.setAttribute('aria-expanded', 'false');
}
