// Sitemap policy for @astrojs/sitemap (audit 2026-12-19 R5).
//
// Only public, indexable, content-bearing pages belong in the sitemap.
// Excluded: privileged or personal app surfaces (console, profile, inbox),
// auth flows, the share-target handler, `?id=`/`?slug=`/`?username=` shells
// that are empty without a query string, and pages that render
// `<meta name="robots" content="noindex…">` or are `Astro.redirect` stubs. The unit test
// tests/unit/sitemap-filter.test.ts cross-checks the last group against
// the page sources, so a new noindex page that is not listed here fails CI.

const SITE = 'https://rastrum.org';

/** Path prefixes (no locale) that never belong in the sitemap. */
export const EXCLUDED_PREFIXES = [
  '/console/', '/consola/',
  '/profile/', '/perfil/',
  '/inbox/', '/bandeja/',
  '/sign-in/', '/ingresar/',
  '/u/',
  '/auth/',
  '/share-target/',
  '/share/obs/',
  '/projects/detail/', '/proyectos/detail/',
  '/projects/new/', '/proyectos/nuevo/',
];

/** Exact paths (with locale) that render noindex or are redirect stubs. */
export const NOINDEX_PATHS = [
  '/',                    // locale picker (noindex,follow)
  '/es/docs/surprises/',  // legacy ES slug kept alive for links; canonical is /es/docs/sorpresas/
  '/en/identify/',        // Astro.redirect → /en/observe/?mode=identify
  '/es/identificar/',     // Astro.redirect → /es/observar/?mode=identify
  '/en/offline/',         // served by the service worker offline (noindex)
  '/es/sin-conexion/',
];

/** Path with trailing slash, or null when the URL is not on this site. */
function pathOf(page) {
  let url;
  try {
    url = new URL(page, SITE);
  } catch {
    return null;
  }
  if (url.origin !== SITE) return null;
  const p = url.pathname;
  return p.endsWith('/') ? p : p + '/';
}

/**
 * @param {string} page absolute URL as passed by @astrojs/sitemap
 * @param {Set<string>} [extraNoindex] extra noindex paths (e.g. thin species pages)
 */
export function includeInSitemap(page, extraNoindex = new Set()) {
  const p = pathOf(page);
  if (p === null) return false;
  if (NOINDEX_PATHS.includes(p) || extraNoindex.has(p)) return false;
  const rest = p.replace(/^\/(en|es)(?=\/)/, '');
  return !EXCLUDED_PREFIXES.some((prefix) => rest.startsWith(prefix));
}
