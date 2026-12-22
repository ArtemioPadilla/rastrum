/**
 * Query parameters of the current page, read in the browser.
 *
 * The site is built with `output: 'static'`: one HTML file per route,
 * written before anyone visits it, so `Astro.url.searchParams` (and
 * Astro.request, Astro.cookies) are always empty in a page. A page that
 * depends on `?slug=` or `?year=` ships every state and lets the browser
 * pick (guarded by scripts/check-static-request-reads.sh).
 */

export function pageParam(name: string, search: string = window.location.search): string {
  return (new URLSearchParams(search).get(name) ?? '').trim();
}

/**
 * Shows the elements meant for the parameter being present or absent and
 * hides the loading placeholder, with the `hidden` class (an attribute
 * would lose to a display utility such as `flex`). Ship them with it:
 *   data-param-present="slug"  shown when ?slug= has a value
 *   data-param-absent="slug"   shown when it has none
 *   data-param-loading="slug"  shown until this runs
 * Returns the value.
 */
export function revealByParam(name: string, root: ParentNode = document, search?: string): string {
  const value = pageParam(name, search);
  const show = (sel: string, on: boolean) =>
    root.querySelectorAll<HTMLElement>(sel).forEach((el) => el.classList.toggle('hidden', !on));
  show(`[data-param-present="${name}"]`, !!value);
  show(`[data-param-absent="${name}"]`, !value);
  show(`[data-param-loading="${name}"]`, false);
  return value;
}

/** A ?year= between `min` and the current year; anything else is the current year. */
export function yearParam(name: string, min: number, search?: string, now: Date = new Date()): number {
  const raw = pageParam(name, search);
  const current = now.getFullYear();
  const year = /^\d{4}$/.test(raw) ? Number(raw) : NaN;
  return year >= min && year <= current ? year : current;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a parameter can name a uuid row; anything else is "not found" without asking the database (which answers 400). */
export function isUuidParam(value: string): boolean {
  return UUID.test(value);
}
