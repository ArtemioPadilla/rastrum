/**
 * What Observe does after an observation is written to this device: start
 * a sync, say where the observation is, and confirm with a toast. Loaded
 * on the first save, so the page carries none of it until then.
 */
import { promoteDraftsWithGps, syncOutbox } from './sync';
import { SYNC_EVENTS, type SyncRowDetail } from './sync-events';
import { t } from '../i18n/utils';
import { addPlaceHref } from './draft-place';

/**
 * Sync without blocking the success UI. If another tab holds the sync lock,
 * retry once after 3 s instead of giving up (the row stays in the outbox
 * either way and syncs on the next visit).
 */
export async function syncSoon(): Promise<void> {
  // A draft saved before its photos were read gets them read now.
  await promoteDraftsWithGps().catch(() => {});
  try {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    if (locks?.request) {
      let ran = false;
      await locks.request('rastrum-sync-outbox', { ifAvailable: true }, async (lock: Lock | null) => {
        if (!lock) return;
        ran = true;
        return syncOutbox();
      });
      if (!ran) {
        await new Promise<void>((r) => setTimeout(r, 3000));
        await locks.request('rastrum-sync-outbox', async () => syncOutbox());
      }
    } else {
      await syncOutbox();
    }
  } catch { /* non-fatal — the outbox row is persisted */ }
}

/** The way to the draft's place step (the local observation page). */
function addPlaceLink(obsId: string, isEs: boolean, label: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = addPlaceHref(obsId, isEs ? 'es' : 'en');
  a.dataset.addPlace = '';
  a.className = 'inline-flex min-h-[44px] items-center font-semibold text-emerald-800 dark:text-emerald-300 underline';
  a.textContent = label;
  return a;
}

export function showSaved(opts: { obsId: string | undefined; savedAsDraft: boolean; isGuest: boolean }): void {
  const isEs = document.documentElement.lang === 'es';
  const tr = t(isEs ? 'es' : 'en');
  const { obsId, savedAsDraft, isGuest } = opts;
  const linkEl = document.getElementById('obs2-success-link');
  if (linkEl && isGuest) {
    // Guest rows never sync: no "Syncing…", which would wait forever.
    const msg = document.createElement('p');
    msg.className = 'text-zinc-600 dark:text-zinc-300 text-sm';
    // Without a location it is also a draft: signing in alone won't publish it.
    msg.textContent = savedAsDraft
      ? `${tr.observe.draft_saved_offline} ${tr.observe.guest_saved_local}`
      : tr.observe.guest_saved_local;
    if (savedAsDraft && obsId) msg.append(' ', addPlaceLink(obsId, isEs, tr.observe.draft_place_add));
    const cta = document.createElement('a');
    const next = isEs ? '/es/perfil/observaciones/' : '/en/profile/observations/';
    cta.href = `${isEs ? '/es/ingresar/' : '/en/sign-in/'}?next=${encodeURIComponent(next)}`;
    cta.className = 'mt-3 inline-flex min-h-[44px] items-center rounded-xl bg-emerald-700 hover:bg-emerald-800 px-4 text-sm font-semibold text-white';
    cta.textContent = tr.observe.guest_saved_cta;
    linkEl.replaceChildren(msg, cta);
  } else if (linkEl && savedAsDraft) {
    // Drafts never sync, so the "View observation" link (and its
    // "Syncing…" gate) would dead-end. Tell the truth instead.
    const draftMsg = document.createElement('span');
    draftMsg.className = 'text-zinc-600 dark:text-zinc-400 text-sm';
    draftMsg.textContent = tr.observe.draft_saved_offline;
    if (obsId) draftMsg.append(' ', addPlaceLink(obsId, isEs, tr.observe.draft_place_add));
    linkEl.replaceChildren(draftMsg);
  } else if (linkEl && obsId) {
    // The /share/obs/?id= page reads from Supabase, so it 404s until the
    // outbox row reaches the server. Gate the link on the sync-row-done
    // event (the signal the SyncPill uses) instead of dead-linking.
    const href = `/share/obs/?id=${obsId}`;
    const viewLabel = isEs ? 'Ver observaci\u00f3n' : 'View observation';
    const syncingLabel = isEs ? 'Sincronizando\u2026' : 'Syncing\u2026';
    let resolved = false;
    const resolveOnce = () => {
      if (resolved) return;
      resolved = true;
      window.removeEventListener(SYNC_EVENTS.rowDone, onRowDone as EventListener);
      linkEl.innerHTML = `<a href="${href}" class="text-emerald-700 dark:text-emerald-400 underline text-sm">${viewLabel}</a>`;
    };
    const onRowDone = (ev: Event) => {
      if ((ev as CustomEvent<SyncRowDetail>).detail?.observation_id === obsId) resolveOnce();
    };
    linkEl.innerHTML = `<span class="text-zinc-600 dark:text-zinc-400 text-sm" aria-live="polite">${syncingLabel}</span>`;
    window.addEventListener(SYNC_EVENTS.rowDone, onRowDone as EventListener);
    // The row may have synced before the listener was attached.
    void (async () => {
      try {
        const { getDB } = await import('./db');
        const rec = await getDB().observations.get(obsId);
        if (!rec || rec.sync_status === 'synced') resolveOnce();
      } catch { /* the event listener is the fallback */ }
    })();
  }

  const toastEl = document.createElement('div');
  toastEl.setAttribute('role', 'status');
  toastEl.setAttribute('aria-live', 'polite');
  // In the global toast container, so it stacks with a karma toast fired by the same save.
  const toastHost = document.getElementById('rastrum-toast-container');
  toastEl.className = toastHost
    ? 'rounded-xl bg-emerald-700 text-white px-5 py-3 text-sm shadow-lg max-w-[340px] text-center pointer-events-none transition-opacity duration-300'
    : 'fixed toast-offset left-1/2 -translate-x-1/2 z-50 rounded-xl bg-emerald-700 text-white px-5 py-3 text-sm shadow-lg text-center pointer-events-none transition-opacity duration-300';
  toastEl.textContent = savedAsDraft
    ? tr.observe.draft_saved_offline
    : (isEs ? '¡Observación guardada!' : 'Observation saved!');
  (toastHost ?? document.body).appendChild(toastEl);
  setTimeout(() => { toastEl.style.opacity = '0'; setTimeout(() => toastEl.remove(), 300); }, 3000);
}
