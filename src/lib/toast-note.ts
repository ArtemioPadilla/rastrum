/**
 * A short confirmation ("link copied") in the shared toast stack
 * (Toast.astro), for buttons on every page: smaller than ./toast, which
 * they would otherwise pull into each page's first load.
 */
export function pushNote(message: string, durationMs = 2500): void {
  const host = document.getElementById('rastrum-toast-container');
  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  el.className = `${host ? '' : 'fixed toast-offset left-1/2 -translate-x-1/2 z-50 '}rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 px-4 py-2 text-sm font-medium shadow-lg`;
  el.textContent = message;
  (host ?? document.body).appendChild(el);
  setTimeout(() => el.remove(), durationMs);
}
