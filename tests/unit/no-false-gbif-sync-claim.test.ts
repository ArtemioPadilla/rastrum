/**
 * Audit 2026-12-19 R6: copy claimed observations "sync to GBIF and CONABIO".
 * They do not — publishing is a manual IPT step and the app only exports
 * Darwin Core files. Pins the absence of any automatic-sync/publish claim
 * in page sources and i18n copy until a real pipeline exists.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(__dirname, '../..');
const FALSE_CLAIM =
  /\b(sync(?:s|ed|ing)?|exported|published|sent)\s+(?:to|with)\s+(?:GBIF|CONABIO)|\bsincroniza\w*\s+con\s+(?:GBIF|CONABIO)|\b(?:exportad|publicad|enviad)[oa]s?\s+a\s+(?:GBIF|CONABIO)/i;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(astro|json|ts)$/.test(name)) out.push(p);
  }
  return out;
}

describe('no false "syncs to GBIF/CONABIO" claim (R6)', () => {
  const files = [
    ...walk(join(ROOT, 'src/pages')),
    join(ROOT, 'src/i18n/en.json'),
    join(ROOT, 'src/i18n/es.json'),
  ];
  for (const f of files) {
    it(f.replace(ROOT + '/', ''), () => {
      const hits = readFileSync(f, 'utf8')
        .split('\n')
        .filter((l) => FALSE_CLAIM.test(l));
      expect(hits).toEqual([]);
    });
  }
});
