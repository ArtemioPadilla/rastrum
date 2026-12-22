import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEATURE_PAGES, HIDDEN, hiddenPages, isDocListed, isHidden, robotsFor } from '../../src/lib/hidden-features';
import { CONSOLE_TABS, isListed } from '../../src/lib/console-tabs';
import { includeInSitemap } from '../../scripts/lib/sitemap-filter.mjs';
import { docPages } from '../../src/i18n/utils';

// Hidden features (src/lib/hidden-features.ts) stay in the code and keep their
// pages, which are noindex and out of the sitemap; their entry points go.

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

describe('hidden features', () => {
  it('are the three taken out of the product', () => {
    expect([...HIDDEN].sort()).toEqual(['bioblitz', 'sponsorPools', 'thirdPartySponsorship']);
  });

  it('keep every page they had, as a file', () => {
    for (const path of Object.values(FEATURE_PAGES).flat()) {
      const file = path.replace(/\/$/, '');
      const found = [`src/pages${file}.astro`, `src/pages${file}/index.astro`].some((f) => existsSync(join(ROOT, f)));
      expect(found, path).toBe(true);
    }
  });

  it('keep their pages out of the sitemap and noindex', () => {
    const extra = hiddenPages();
    for (const path of extra) {
      expect(includeInSitemap(`https://rastrum.org${path}`, extra), path).toBe(false);
    }
    expect(robotsFor('sponsorPools')).toBe('noindex,follow');
    for (const p of ['src/pages/en/community/donate.astro', 'src/pages/es/comunidad/donar.astro']) {
      expect(read(p)).toContain("robots={robotsFor('sponsorPools')}");
    }
    expect(read('astro.config.mjs')).toMatch(/includeInSitemap\(page, SITEMAP_NOINDEX\)/);
  });

  it('take their docs pages off the docs lists (DocLayout makes them noindex)', () => {
    expect(isDocListed('sponsorships')).toBe(false);
    expect(isDocListed('sponsor-pools')).toBe(false);
    expect(isDocListed('roadmap')).toBe(true);
    expect(docPages).toContain('sponsorships'); // the page itself stays
    for (const p of ['src/components/DocSidebar.astro', 'src/components/DocsIndexView.astro', 'src/components/MobileDrawer.astro', 'src/layouts/DocLayout.astro']) {
      expect(read(p), p).toMatch(/docPages\.filter\(isDocListed\)/);
    }
  });

  it('take the Bioblitz tab off the console sidebar; its page stays in the tab list', () => {
    const tab = CONSOLE_TABS.find((t) => t.id === 'bioblitz')!;
    expect(tab).toBeDefined();
    expect(isListed(tab)).toBe(false);
    expect(CONSOLE_TABS.filter((t) => t.feature).map((t) => t.id)).toEqual(['bioblitz']);
    expect(read('src/components/ConsoleLayout.astro')).toMatch(/isListed\(t\)/);
  });

  it('bringing one back is deleting its line', () => {
    expect(isHidden('bioblitz')).toBe(true);
    const src = read('src/lib/hidden-features.ts');
    for (const f of HIDDEN) expect(src.match(new RegExp(`^  '${f}',`, 'gm')), f).toHaveLength(1);
  });
});
