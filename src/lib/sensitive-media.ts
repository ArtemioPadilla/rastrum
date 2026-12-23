// Sensitive observation photos (#1221): graphic content, or a dead organism.
// For anyone but the observer they render as a placeholder that never loads
// the image until the viewer chooses "Show image" — a CSS blur over the real
// image would still ship the pixels (and show in screenshots / no-CSS views).
import { escapeHtml as ESC } from './escape';

export interface SensitiveFlags {
  content_sensitive?: boolean | null;
  vital_status?: string | null;
  observer_id?: string | null;
  /** Flags could not be fetched (offline, error, row not returned): hide to be safe. */
  unverified?: boolean;
}

export interface SensitiveViewer {
  /** Signed-in user id, or null for anonymous viewers. */
  id: string | null;
  /** The viewer's "always show sensitive content" preference. */
  alwaysShow: boolean;
}

export type SensitiveReason = 'graphic' | 'dead' | 'unknown';

export function sensitiveReason(o: SensitiveFlags): SensitiveReason | null {
  if (o.content_sensitive === true) return 'graphic';
  if (o.vital_status === 'dead') return 'dead';
  if (o.unverified === true) return 'unknown';
  return null;
}

export function isSensitive(o: SensitiveFlags): boolean {
  return sensitiveReason(o) !== null;
}

/** Blur for everyone except the observer and viewers who opted out. */
export function shouldBlur(o: SensitiveFlags, viewer: SensitiveViewer): boolean {
  if (!isSensitive(o)) return false;
  if (viewer.alwaysShow) return false;
  if (viewer.id && o.observer_id && viewer.id === o.observer_id) return false;
  return true;
}

export interface SensitiveLabels {
  title: string;
  show: string;
  info: string;
  reasonGraphic: string;
  reasonDead: string;
  reasonUnknown: string;
}

export const DEFAULT_SENSITIVE_LABELS: SensitiveLabels = {
  title: 'Sensitive content',
  show: 'Show image',
  info: 'Why is this image hidden?',
  reasonGraphic: 'Marked by the observer as graphic content',
  reasonDead: 'Shows a dead organism',
  reasonUnknown: 'Could not check whether this photo is sensitive',
};

export interface PlaceholderOpts {
  src: string;
  alt?: string;
  /** Classes the real <img> would have; the placeholder takes the same box. */
  imgClass: string;
  reason: SensitiveReason;
  labels?: SensitiveLabels;
  /**
   * 'full' renders the Show image + (i) buttons. 'compact' is an icon only,
   * for thumbnails inside links or buttons, where a nested button is invalid;
   * the observation page behind the link has the full control.
   */
  variant?: 'full' | 'compact';
  /** Extra data-* passthrough (e.g. a photo id the host widget tracks). */
  photoId?: string;
}

export function reasonLabel(reason: string, l: SensitiveLabels): string {
  if (reason === 'dead') return l.reasonDead;
  if (reason === 'unknown') return l.reasonUnknown;
  return l.reasonGraphic;
}

const EYE_OFF =
  '<svg aria-hidden="true" class="w-6 h-6 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8"><path stroke-linecap="round" stroke-linejoin="round" d="M3 3l18 18M10.6 10.6a2 2 0 002.8 2.8M9.9 5.1A9.8 9.8 0 0112 5c5 0 9 4.5 10 7-.4 1-1.2 2.3-2.4 3.5M6.2 6.2C4.3 7.5 2.9 9.4 2 12c1 2.5 5 7 10 7 1.6 0 3.1-.4 4.4-1.1"/></svg>';

export function sensitivePlaceholderHtml(opts: PlaceholderOpts): string {
  const l = opts.labels ?? DEFAULT_SENSITIVE_LABELS;
  const reasonText = reasonLabel(opts.reason, l);
  const common =
    `data-sensitive-media data-src="${ESC(opts.src)}" data-alt="${ESC(opts.alt ?? '')}" ` +
    `data-img-class="${ESC(opts.imgClass)}" data-reason="${opts.reason}"` +
    (opts.photoId ? ` data-photo-id="${ESC(opts.photoId)}"` : '');
  const box = `${opts.imgClass} relative overflow-hidden flex flex-col items-center justify-center text-center bg-zinc-700 dark:bg-zinc-800 text-zinc-50`;
  if (opts.variant === 'compact') {
    return `<span ${common} role="img" aria-label="${ESC(`${l.title}. ${reasonText}`)}" class="${ESC(box)}">${EYE_OFF}</span>`;
  }
  return (
    `<div ${common} role="group" aria-label="${ESC(l.title)}" class="${ESC(box)} gap-2 p-2">` +
    EYE_OFF +
    `<p class="text-xs font-medium leading-tight">${ESC(l.title)}</p>` +
    `<div class="flex items-center gap-2">` +
    `<button type="button" data-sensitive-reveal class="inline-flex items-center min-h-[40px] rounded-md bg-white/90 text-zinc-900 px-3 py-1.5 text-xs font-medium hover:bg-white focus:outline-hidden focus-visible:ring-2 focus-visible:ring-emerald-400">${ESC(l.show)}</button>` +
    `<button type="button" data-sensitive-info aria-label="${ESC(l.info)}" title="${ESC(l.info)}" class="inline-flex items-center justify-center w-10 h-10 rounded-full border border-white/70 text-xs font-semibold hover:bg-white/10 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-emerald-400">i</button>` +
    `</div></div>`
  );
}

/** The plain <img> a placeholder turns into once revealed. */
export function revealedImgHtml(src: string, alt: string, imgClass: string): string {
  return `<img src="${ESC(src)}" alt="${ESC(alt)}" class="${ESC(imgClass)}" decoding="async" />`;
}
