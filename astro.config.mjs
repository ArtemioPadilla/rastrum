// @ts-check
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { includeInSitemap } from './scripts/lib/sitemap-filter.mjs';
import { noindexSpeciesPaths, speciesPairs } from './scripts/lib/species-snapshot.ts';
import { hiddenPages } from './src/lib/hidden-features.ts';

// lastmod for static pages = date of the commit being built. Static pages
// only change when a commit lands, so a weekly rebuild without commits keeps
// the same lastmod instead of claiming fresh content. Omitted when git is
// unavailable rather than faked with the build time.
function headCommitDate() {
  try {
    const iso = execSync('git log -1 --format=%cI', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
    return iso ? new Date(iso).toISOString() : undefined;
  } catch {
    return undefined;
  }
}
const SITE_LASTMOD = headCommitDate();

// Species pages (/en/species/<slug>/ ↔ /es/especies/<slug>/) come from the
// committed GBIF snapshot: thin pages (no common name in that locale) stay
// out of the sitemap, the rest carry the snapshot date as lastmod and an
// explicit hreflang pair (the i18n option only pairs identical paths).
const SPECIES = JSON.parse(readFileSync(new URL('./src/data/species-mx.json', import.meta.url), 'utf8'));
const SPECIES_NOINDEX = noindexSpeciesPaths(SPECIES);
// Pages of features taken out of the product (src/lib/hidden-features.ts) render noindex.
const SITEMAP_NOINDEX = new Set([...SPECIES_NOINDEX, ...hiddenPages()]);
const SPECIES_PAIRS = speciesPairs(SPECIES);
const SITE_ORIGIN = 'https://rastrum.org';

// Tailwind 3 via PostCSS (postcss.config.mjs). @astrojs/tailwind injected its
// base stylesheet into every page with injectScript('page-ssr'); this does the
// same with our own entry, so every page (including the ones that render their
// own <html> without BaseLayout) keeps exactly the same CSS.
/** @type {import('astro').AstroIntegration} */
const tailwindCss = {
  name: 'tailwind-css',
  hooks: {
    'astro:config:setup': ({ injectScript }) => {
      injectScript('page-ssr', "import '/src/styles/tailwind.css';");
    },
  },
};

// https://astro.build/config
export default defineConfig({
  site: 'https://rastrum.org',
  base: '/',
  output: 'static',
  // Astro 7 defaults to JSX whitespace rules ('jsx'), which drop the space
  // between inline elements on separate lines. Keep Astro 5/6 behaviour.
  compressHTML: true,
  vite: {
    build: {
      // Astro 7 / Vite 8 minify CSS with Lightning CSS, which keeps vendor
      // prefixes only for this target (Vite's default browser targets).
      cssTarget: ['chrome111', 'edge111', 'firefox114', 'safari16.4', 'ios16.4'],
    },
  },
  integrations: [
    tailwindCss,
    sitemap({
      i18n: {
        defaultLocale: 'en',
        locales: { en: 'en-US', es: 'es-MX' },
      },
      filter: (page) => includeInSitemap(page, SITEMAP_NOINDEX),
      serialize(item) {
        const pair = SPECIES_PAIRS.get(item.url.replace(SITE_ORIGIN, ''));
        if (pair) {
          item.lastmod = new Date(SPECIES.generatedAt).toISOString();
          item.links = pair.map(({ lang, path }) => ({ lang, url: `${SITE_ORIGIN}${path}` }));
        } else if (SITE_LASTMOD) {
          item.lastmod = SITE_LASTMOD;
        }
        return item;
      },
    }),
  ],
  i18n: {
    defaultLocale: 'en',
    locales: ['en', 'es'],
    routing: {
      prefixDefaultLocale: true,
      // Don't auto-redirect / to /en/ — we serve our own SEO-friendly
      // root index.astro with hreflang + locale picker so crawlers and
      // social-card scrapers get real metadata, not a thin redirect stub.
      redirectToDefaultLocale: false,
    },
  },
  // PR-1 (UX revamp) IA reshuffle: watchlist is public-data exploration,
  // not personal admin, so it lives under /explore now. Old URL keeps
  // working via 301 so existing bookmarks survive.
  redirects: {
    '/en/profile/watchlist':      { status: 301, destination: '/en/explore/watchlist/' },
    '/es/perfil/seguimiento':     { status: 301, destination: '/es/explorar/seguimiento/' },
    // PR-2 (settings shell): only `/profile/edit` has actually been consolidated
    // into the settings tabs. The other "legacy" pages (tokens, import, export,
    // expert-apply) still ship as standalone routes — settings tabs link to
    // them rather than inlining their UI. Redirecting back to /settings/<tab>/
    // here would create an infinite loop because the settings-tab buttons
    // point at these URLs. If/when their UI gets inlined into the tabs,
    // re-add the redirects in the same PR that does the inlining.
    '/en/profile/edit':           { status: 301, destination: '/en/profile/settings/profile/' },
    '/es/perfil/editar':          { status: 301, destination: '/es/perfil/ajustes/profile/' },
    // The classic observation form was removed; Observe replaces it.
    '/en/observe/classic':        { status: 301, destination: '/en/observe/' },
    '/es/observar/clasico':       { status: 301, destination: '/es/observar/' },
    // The trail pages were removed; old links land on Explore.
    '/en/explore/trails':         { status: 301, destination: '/en/explore/' },
    '/es/explorar/senderos':      { status: 301, destination: '/es/explorar/' },
    '/en/explore/trails/field-guide':          { status: 301, destination: '/en/explore/' },
    '/es/explorar/senderos/guia-de-campo':     { status: 301, destination: '/es/explorar/' },
    // The PIT landing page was removed (the pits table never had a row); a
    // QR code made for one still lands somewhere useful.
    '/en/explore/pits':           { status: 301, destination: '/en/explore/' },
    '/es/explorar/pits':          { status: 301, destination: '/es/explorar/' },
    // Species pages have per-locale slugs (/en/species/ ↔ /es/especies/).
    // The header/footer language switchers swap only the locale prefix
    // (getAlternateUrl), so the cross-locale spellings must resolve too.
    '/es/species':                { status: 301, destination: '/es/especies/' },
    '/en/especies':               { status: 301, destination: '/en/species/' },
    '/es/species/[slug]':         { status: 301, destination: '/es/especies/[slug]' },
    '/en/especies/[slug]':        { status: 301, destination: '/en/species/[slug]' },
  },
});
