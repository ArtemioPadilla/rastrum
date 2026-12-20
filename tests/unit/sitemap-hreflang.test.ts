/**
 * scripts/sitemap-hreflang.js adds EN/ES alternates to slug-aliased pages
 * (/en/about/ ↔ /es/acerca/). Adding `<lastmod>` to sitemap entries (R5)
 * made its old pattern match nothing, and hreflang vanished with a green
 * build. Pins both the injection and the post-condition it now enforces.
 */
import { describe, it, expect } from 'vitest';
import { injectHreflang, unpairedKnownUrls } from '../../scripts/sitemap-hreflang.js';

const S = 'https://rastrum.org';
const entry = (path: string, lastmod = '') =>
  `<url><loc>${S}${path}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`;
const wrap = (inner: string) => `<urlset>${inner}</urlset>`;

describe('injectHreflang', () => {
  it('pairs aliased pages that carry lastmod and keeps the lastmod', () => {
    const xml = wrap(entry('/en/about/', '2026-12-20T00:00:00.000Z') + entry('/es/acerca/', '2026-12-20T00:00:00.000Z'));
    const { xml: out, injected } = injectHreflang(xml);
    expect(injected).toBe(2);
    expect(out).toContain('<lastmod>2026-12-20T00:00:00.000Z</lastmod><xhtml:link rel="alternate" hreflang="en-US" href="https://rastrum.org/en/about/"/>');
    expect(out).toContain(`hreflang="es-MX" href="${S}/es/acerca/"`);
    expect(unpairedKnownUrls(out)).toEqual([]);
  });

  it('pairs entries without lastmod', () => {
    const { injected } = injectHreflang(wrap(entry('/en/observe/')));
    expect(injected).toBe(1);
  });

  it('covers the asymmetric pairs flagged by the audit', () => {
    const { xml: out } = injectHreflang(wrap(entry('/en/community/leaderboard/') + entry('/es/explorar/senderos/guia-de-campo/')));
    expect(out).toContain(`hreflang="es-MX" href="${S}/es/comunidad/tabla-de-lideres/"`);
    expect(out).toContain(`hreflang="en-US" href="${S}/en/explore/trails/field-guide/"`);
  });

  it('leaves unknown and already-paired URLs alone', () => {
    const paired = `<url><loc>${S}/en/species/x/</loc><xhtml:link rel="alternate" hreflang="en-US" href="${S}/en/species/x/"/></url>`;
    const xml = wrap(entry('/share/obs/') + paired);
    expect(injectHreflang(xml)).toEqual({ xml, injected: 0 });
  });

  it('unpairedKnownUrls reports a known pair left without alternates', () => {
    expect(unpairedKnownUrls(wrap(entry('/en/about/', '2026-12-20')))).toEqual([`${S}/en/about/`]);
  });
});
