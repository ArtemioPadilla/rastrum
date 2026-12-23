// Per-route JS bundle budgets for Rastrum's static Astro build.
//
// Each entry below maps a public route → a budget over the JS chunks
// referenced by that route's emitted `dist/<route>/index.html`.
//
// Why dynamic resolution? Astro emits content-hashed filenames
// (`/_astro/Foo.<hash>.js`) that change every build. Hard-coding paths
// would force us to edit this file on every chunk-name churn. Instead we
// scan the HTML for `/_astro/*.js` references at config-load time so the
// path arrays we hand to size-limit always reflect the real referenced
// set.
//
// Budgets: tests/ratchets.json (see below and docs/qa-policy.md).

const fs = require('node:fs');
const path = require('node:path');

const DIST = path.resolve(__dirname, 'dist');

// Routes covered by the gate. Each entry MUST exist post-build; if Astro
// renames a slug we want to fail loudly so the gate stays honest.
// Order is the order of the bundle-* entries in tests/ratchets.json.
//
// Budgets live in tests/ratchets.json (the bundle-* entries): brotli kB,
// set at the measured size + 5%, plus `noise` (50 B): chunk names are content
// hashes, so a page's size moves a few bytes when code it doesn't use changes.
// scripts/ratchet.mjs also fails a PR whose bundle shrank more than 10% below
// its budget and gives the new number, so a saving is kept. Raise a budget only in that file, with the reason in the
// PR (docs/qa-policy.md §6). NEVER raise one as a CI re-run workaround.
const { ratchets } = JSON.parse(fs.readFileSync(path.join(__dirname, 'tests/ratchets.json'), 'utf8'));
const ROUTES = Object.values(ratchets)
  .filter(r => r.size_limit_name)
  .map(r => ({ name: r.size_limit_name, html: r.route, limit: `${Number((r.value + (r.noise ?? 0)).toFixed(3))} kB` }));

function chunksFor(htmlRel) {
  const htmlAbs = path.join(DIST, htmlRel);
  if (!fs.existsSync(htmlAbs)) {
    // Treat a missing HTML as a config error rather than silently passing —
    // the gate should never be a no-op.
    throw new Error(
      `[.size-limit.cjs] expected ${htmlAbs} after build; route slug renamed? ` +
      `Update the ROUTES table or run \`npm run build\` first.`,
    );
  }
  const html = fs.readFileSync(htmlAbs, 'utf8');
  const refs = Array.from(html.matchAll(/\/_astro\/[A-Za-z0-9._-]+\.js/g))
    .map(m => m[0])
    .filter((v, i, a) => a.indexOf(v) === i)
    .sort();
  return refs.map(ref => path.join('dist', ref));
}

module.exports = ROUTES.map(r => ({
  name: r.name,
  path: chunksFor(r.html),
  limit: r.limit,
  // Brotli is the default compressor. Astro ships brotli-friendly chunks
  // already and CDN-served bytes are what users actually pay for.
  brotli: true,
}));
