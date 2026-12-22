/**
 * Post-build: every internal <a href> in dist must lead to a built file.
 * Catches doubled locales (/es/es/…), missing locales (/observar/) and
 * links to pages that were never built. Links written by client scripts are
 * not in the HTML and are not checked here.
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

function* htmlFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* htmlFiles(p);
    else if (entry.name.endsWith('.html')) yield p;
  }
}

/** @returns {string[]} one line per broken link, with a page that has it */
export function auditInternalLinks(distDir) {
  const known = new Map();
  const isBuilt = (path) => {
    if (!known.has(path)) {
      let rel;
      try { rel = decodeURIComponent(path); } catch { rel = path; }
      const file = join(distDir, rel);
      known.set(path,
        (existsSync(file) && statSync(file).isFile())
        || existsSync(join(file, 'index.html'))
        || existsSync(`${file.replace(/\/$/, '')}.html`));
    }
    return known.get(path);
  };
  const broken = new Map();
  let links = 0;
  for (const file of htmlFiles(distDir)) {
    const html = readFileSync(file, 'utf8');
    for (const m of html.matchAll(/<a\b[^>]*?\shref=["'](\/(?!\/)[^"'#?]*)/g)) {
      links++;
      if (!isBuilt(m[1]) && !broken.has(m[1])) broken.set(m[1], relative(distDir, file));
    }
  }
  if (links === 0) return ['no internal links found in dist'];
  return [...broken].sort().map(([href, from]) => `${href} (linked from ${from})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const problems = auditInternalLinks(dist);
  if (problems.length) {
    console.error(`[verify-internal-links] ${problems.length} broken link(s):\n  ${problems.slice(0, 30).join('\n  ')}`);
    process.exit(1);
  }
  console.log('[verify-internal-links] every internal link leads to a built page');
}
