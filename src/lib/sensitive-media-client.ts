// Browser side of #1221: viewer context, localized placeholders, and one
// capture-phase click handler for every "Show image" / (i) button on the page.
import { getCachedUser, getSupabase } from './supabase';
import { getOnboardingState } from './onboarding-state';
import {
  DEFAULT_SENSITIVE_LABELS,
  reasonLabel,
  revealedImgHtml,
  sensitivePlaceholderHtml,
  sensitiveReason,
  shouldBlur,
  type PlaceholderOpts,
  type SensitiveFlags,
  type SensitiveLabels,
  type SensitiveViewer,
} from './sensitive-media';

const DIALOG_ID = 'rastrum-sensitive-dialog';

export function getSensitiveLabels(): SensitiveLabels {
  const d = typeof document !== 'undefined' ? document.getElementById(DIALOG_ID)?.dataset : undefined;
  if (!d) return DEFAULT_SENSITIVE_LABELS;
  return {
    title: d.labelTitle ?? DEFAULT_SENSITIVE_LABELS.title,
    show: d.labelShow ?? DEFAULT_SENSITIVE_LABELS.show,
    info: d.labelInfo ?? DEFAULT_SENSITIVE_LABELS.info,
    reasonGraphic: d.labelReasonGraphic ?? DEFAULT_SENSITIVE_LABELS.reasonGraphic,
    reasonDead: d.labelReasonDead ?? DEFAULT_SENSITIVE_LABELS.reasonDead,
    reasonUnknown: d.labelReasonUnknown ?? DEFAULT_SENSITIVE_LABELS.reasonUnknown,
  };
}

let viewerPromise: Promise<SensitiveViewer> | null = null;

/** The current viewer, resolved once per page. Never throws. */
export function getSensitiveViewer(): Promise<SensitiveViewer> {
  viewerPromise ??= (async () => {
    let alwaysShow = false;
    try { alwaysShow = getOnboardingState().showSensitiveMedia === true; } catch { /* storage blocked */ }
    let id: string | null = null;
    try { id = (await getCachedUser())?.id ?? null; } catch { /* signed out / offline */ }
    return { id, alwaysShow };
  })();
  return viewerPromise;
}

/**
 * Sensitivity flags for observations a surface got without them (RPCs,
 * views), in one request. Fails closed: an id whose flags could not be read
 * (error, offline, row not returned) is marked `unverified` and stays hidden.
 */
export async function fetchSensitiveFlags(ids: string[]): Promise<Map<string, SensitiveFlags>> {
  const out = new Map<string, SensitiveFlags>();
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return out;
  try {
    const { data, error } = await getSupabase()
      .from('observations')
      .select('id, observer_id, content_sensitive, vital_status')
      .in('id', unique);
    if (!error) for (const r of (data ?? []) as Array<SensitiveFlags & { id: string }>) out.set(r.id, r);
  } catch { /* offline: everything below becomes unverified */ }
  for (const id of unique) if (!out.has(id)) out.set(id, { unverified: true });
  return out;
}

/**
 * Returns the placeholder HTML when `obs` must be blurred for `viewer`,
 * else null (render the normal image).
 */
export function blurredImageHtml(
  obs: SensitiveFlags,
  viewer: SensitiveViewer,
  opts: Omit<PlaceholderOpts, 'reason' | 'labels'>,
): string | null {
  if (!shouldBlur(obs, viewer)) return null;
  const reason = sensitiveReason(obs) ?? 'graphic';
  return sensitivePlaceholderHtml({ ...opts, reason, labels: getSensitiveLabels() });
}

/**
 * For images inside a link or button, where the placeholder's buttons would
 * be nested interactive content: `slot` goes inside the link (an empty box
 * that keeps the layout), `overlay` goes next to the link as a positioned
 * sibling over the same box. On "Show image" the image is put into the slot
 * and the overlay removed, so the link works again.
 */
export function blurredOverlayHtml(
  obs: SensitiveFlags,
  viewer: SensitiveViewer,
  opts: { src: string; alt?: string; imgClass: string; key: string; overlayClass: string },
): { slot: string; overlay: string } | null {
  const placeholder = blurredImageHtml(obs, viewer, {
    src: opts.src, alt: opts.alt, imgClass: 'w-full h-full', photoId: opts.key,
  });
  if (!placeholder) return null;
  const key = opts.key.replace(/"/g, '');
  return {
    slot: `<div data-sensitive-slot="${key}" data-img-class="${opts.imgClass.replace(/"/g, '')}" class="w-full h-full bg-zinc-700 dark:bg-zinc-800" aria-hidden="true"></div>`,
    overlay: `<div data-sensitive-overlay class="${opts.overlayClass.replace(/"/g, '')}">${placeholder}</div>`,
  };
}

function openInfo(reason: string, trigger: HTMLElement): void {
  const dialog = document.getElementById(DIALOG_ID) as HTMLDialogElement | null;
  if (!dialog) return;
  const labels = getSensitiveLabels();
  const reasonEl = dialog.querySelector<HTMLElement>('[data-sensitive-dialog-reason]');
  if (reasonEl) reasonEl.textContent = reasonLabel(reason, labels);
  dialog.addEventListener('close', () => trigger.focus(), { once: true });
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function reveal(host: HTMLElement): void {
  const ev = new CustomEvent('rastrum:sensitive-reveal', {
    bubbles: true,
    cancelable: true,
    detail: { photoId: host.dataset.photoId ?? null, src: host.dataset.src ?? '' },
  });
  host.dispatchEvent(ev);
  if (ev.defaultPrevented) return;
  const overlay = host.closest<HTMLElement>('[data-sensitive-overlay]');
  const key = host.dataset.photoId;
  const slot = overlay && key
    ? overlay.parentElement?.querySelector<HTMLElement>(`[data-sensitive-slot="${CSS.escape(key)}"]`)
    : null;
  if (overlay && slot) {
    slot.outerHTML = revealedImgHtml(host.dataset.src ?? '', host.dataset.alt ?? '', slot.dataset.imgClass ?? 'w-full h-full object-cover');
    const focusTarget = overlay.parentElement?.querySelector<HTMLElement>('a, button') ?? null;
    overlay.remove();
    focusTarget?.focus({ preventScroll: true });
    return;
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = revealedImgHtml(host.dataset.src ?? '', host.dataset.alt ?? '', host.dataset.imgClass ?? '');
  const img = tpl.content.firstElementChild as HTMLImageElement | null;
  if (!img) return;
  img.tabIndex = -1;
  host.replaceWith(img);
  img.focus({ preventScroll: true });
}

let installed = false;

/** Installs the page-wide handler once. Capture phase so card/link handlers never see the click. */
export function initSensitiveMedia(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    const revealBtn = target?.closest<HTMLElement>('[data-sensitive-reveal]');
    const infoBtn = target?.closest<HTMLElement>('[data-sensitive-info]');
    if (!revealBtn && !infoBtn) return;
    const host = (revealBtn ?? infoBtn)!.closest<HTMLElement>('[data-sensitive-media]');
    if (!host) return;
    e.preventDefault();
    e.stopPropagation();
    if (revealBtn) reveal(host);
    else openInfo(host.dataset.reason ?? 'graphic', infoBtn!);
  }, true);
}
