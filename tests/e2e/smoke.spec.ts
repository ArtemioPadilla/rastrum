import { test, expect, type Page, type ConsoleMessage } from '@playwright/test';
import { maskLogText } from './log-mask';

// Mirrors src/i18n/utils.ts `routes` — the canonical list of public top-level
// pages we care about. Keep in sync if `routes` changes.
const ROUTES: Record<'en' | 'es', string[]> = {
  en: [
    '/en/',
    '/en/identify/',
    '/en/observe/',
    '/en/explore/',
    '/en/explore/map/',
    '/en/explore/recent/',
    '/en/about/',
    '/en/docs/',
    '/en/sign-in/',
    '/en/profile/',
  ],
  es: [
    '/es/',
    '/es/identificar/',
    '/es/observar/',
    '/es/explorar/',
    '/es/explorar/mapa/',
    '/es/explorar/recientes/',
    '/es/acerca/',
    '/es/docs/',
    '/es/ingresar/',
    '/es/perfil/',
  ],
};

// Console errors we tolerate. PWA/Supabase/MapLibre warnings on a static
// preview without secrets/network are expected — we only care about real
// page errors that indicate broken JS bundles.
const IGNORED_CONSOLE = [
  /Failed to load resource/i,
  /supabase/i,
  /sw\.js/i,
  /favicon/i,
  /maplibre/i,
  /webgl/i,
  /Cannot read properties of undefined.*supabase/i,
];

function shouldIgnoreConsole(msg: ConsoleMessage): boolean {
  if (msg.type() !== 'error') return true;
  const text = msg.text();
  return IGNORED_CONSOLE.some(rx => rx.test(text));
}

// /en/profile/ and /es/perfil/ render an h1 only after the Supabase auth
// check resolves a session. In our preview env there's no session, so the
// h1 stays inside a `hidden` wrapper. Accept that as a smoke-level pass
// (the deeper "renders properly" check belongs in an authed e2e suite,
// out of scope for this audit).
const H1_OPTIONAL = new Set(['/en/profile/', '/es/perfil/']);

async function loadAndCheck(page: Page, path: string) {
  const consoleErrors: string[] = [];
  page.on('console', msg => {
    // The failure message lands in a public CI log: masked, not raw.
    if (!shouldIgnoreConsole(msg)) consoleErrors.push(maskLogText(`[${msg.type()}] ${msg.text()}`));
  });
  page.on('pageerror', err => consoleErrors.push(maskLogText(`[pageerror] ${err.message}`)));

  const response = await page.goto(path, { waitUntil: 'domcontentloaded' });
  expect(response, `Navigation to ${path} returned no response`).not.toBeNull();
  expect(response!.status(), `Bad status for ${path}`).toBeLessThan(400);

  // Every page must have a non-empty <title>.
  await expect(page).toHaveTitle(/\S/);

  // Most pages have a visible <h1>; auth-gated pages render their h1
  // conditionally (see H1_OPTIONAL).
  if (!H1_OPTIONAL.has(path)) {
    await expect(page.locator('h1').first()).toBeVisible();
  } else {
    await expect(page.locator('h1').first()).toHaveCount(1);
  }

  // Hard-fail on any unexpected console errors.
  expect(consoleErrors, `Unexpected console errors on ${path}`).toEqual([]);
}

for (const lang of ['en', 'es'] as const) {
  test.describe(`smoke (${lang})`, () => {
    for (const path of ROUTES[lang]) {
      test(`loads ${path}`, async ({ page }) => {
        await loadAndCheck(page, path);
      });
    }
  });
}

// Ported from the retired tests/smoke/home.spec.ts (consolidated into the
// nightly-smoke workflow): the home page title must brand-check, not just
// be non-empty — catches a wrong site being served at the apex.
test('home title contains Rastrum', async ({ page }) => {
  await page.goto('/en/');
  await expect(page).toHaveTitle(/Rastrum/i);
  await page.goto('/es/');
  await expect(page).toHaveTitle(/Rastrum/i);
});

test('lang attribute matches locale segment', async ({ page }) => {
  await page.goto('/en/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.goto('/es/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
});

// Regression: an observation lives at /share/obs/ (Spanish, and the neutral
// address) and /share/obs/en/. Three explore views previously built `/${lang}/share/obs/`
// which 404'd in production. Catch any future regression by hitting the
// canonical path with a junk id; the page must render its "id required"
// state, not a 404.
test('share/obs/ is locale-neutral and renders for any id', async ({ page }) => {
  const okPaths = ['/share/obs/', '/share/obs/en/', '/share/obs/?id=00000000-0000-0000-0000-000000000000'];
  for (const p of okPaths) {
    const res = await page.goto(p);
    expect(res?.status(), `expected 200 for ${p}`).toBe(200);
  }
  // The locale-prefixed forms must NOT exist.
  for (const bad of ['/en/share/obs/', '/es/share/obs/']) {
    const res = await page.goto(bad);
    expect(res?.status(), `expected non-200 for ${bad}`).not.toBe(200);
  }
});

// M34: Pokédex page renders the H1. The h1 is server-rendered with
// pokedex.title from i18n ("Tu Pokédex" / "Your Pokédex") regardless of
// auth state — the data-pokedex-title attribute uniquely identifies it
// (avoids ambiguity with the menu link of the same text).
test('Pokédex page renders title', async ({ page }) => {
  await page.goto('/es/perfil/dex/');
  await expect(page.locator('[data-pokedex-title]')).toBeVisible();
});

// M34: Especies hero (title + filter chips) renders on the public catalog.
test('Especies hero + filter chips render', async ({ page }) => {
  await page.goto('/es/explorar/especies/');
  await expect(page.getByRole('heading', { name: 'Especies' })).toBeVisible();
  await expect(page.locator('[data-filter-chips]')).toBeVisible();
});

// M34: clicking a filter chip serializes its state to the URL.
test('Especies endemic chip toggle updates URL', async ({ page }) => {
  await page.goto('/es/explorar/especies/');
  await page.click('[data-filter-chips] [data-chip="endemic"]');
  await expect(page).toHaveURL(/[?&]endemic=1/);
});
