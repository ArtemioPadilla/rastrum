/**
 * Post-build: verify the sitemap artefact, not the exit code (audit
 * 2026-12-19 R5). Every <loc> in dist/sitemap-*.xml must be a built HTML
 * page that is neither noindex nor a redirect stub. Fails the build
 * otherwise, so a page that turns noindex never ships in the sitemap.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = 'https://rastrum.org';

/** @returns {string[]} problems, empty when the sitemap is clean */
export function auditSitemap(distDir) {
  const problems = [];
  const files = readdirSync(distDir).filter((f) => /^sitemap-\d+\.xml$/.test(f));
  if (files.length === 0) return ['no sitemap-*.xml in dist'];
  let count = 0;
  for (const f of files) {
    const xml = readFileSync(join(distDir, f), 'utf8');
    for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      count++;
      const url = m[1];
      if (!url.startsWith(SITE + '/')) { problems.push(`${url}: not on ${SITE}`); continue; }
      const rel = url.slice(SITE.length).replace(/^\/+/, '');
      const html = join(distDir, rel, 'index.html');
      if (!existsSync(html)) { problems.push(`${url}: no built page`); continue; }
      const head = readFileSync(html, 'utf8').slice(0, 20000);
      if (/<meta name="robots" content="[^"]*noindex/i.test(head)) problems.push(`${url}: page is noindex`);
      else if (/<meta http-equiv="refresh"/i.test(head)) problems.push(`${url}: page is a redirect stub`);
    }
  }
  if (count === 0) problems.push('sitemap has no URLs');
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const problems = auditSitemap(dist);
  if (problems.length) {
    console.error(`[verify-sitemap] ${problems.length} problem(s):\n  ${problems.slice(0, 20).join('\n  ')}`);
    process.exit(1);
  }
  console.log('[verify-sitemap] every sitemap URL is a built, indexable page');
}
