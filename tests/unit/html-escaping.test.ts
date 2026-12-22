import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { astroSources } from '../../scripts/check-client-schema-contract.mjs';
import { describe, expect, it } from 'vitest';

// Text people can write (names, places, identifications, file names) must be
// escaped before it goes into an HTML string. This catches the plain form,
// `<b>${row.name}</b>`; wrap it in escapeHtml() from src/lib/escape.ts.
const FIELDS = 'display_name|username|avatar_url|thumbnail_url|scientific_name|taxon_name|current_scientific_name'
  + '|common_name|common_name_en|common_name_es|name|title|slug|bio|notes?|region|region_primary|state_province'
  + '|taxon_family|habitat|description|body|email|fileName|pagePath';
const PLAIN = new RegExp(`\\$\\{\\s*(\\w+(?:[?!]?\\.\\w+)*[?!]?\\.(?:${FIELDS}))\\s*(?:(?:\\?\\?|\\|\\|)[^}]*)?\\}`, 'g');
// Constants from our own files, never user text.
const OWN_TEXT = /^(?:tr|labels?|STRINGS|L|l|t|i18n|c|copy|strings|id\.provider)\./;

function plainInterpolations(html: string): string[] {
  const out: string[] = [];
  for (const line of html.split('\n')) {
    if (!/<[a-z/][^>]*/i.test(line)) continue;
    const rest = line.replace(/escapeHtml\(`[^`]*`\)/g, '');
    for (const m of rest.matchAll(PLAIN)) if (!OWN_TEXT.test(m[1])) out.push(m[1]);
  }
  return out;
}

const files = (dir: string, ext: string) => (readdirSync(dir, { recursive: true }) as string[])
  .filter((f) => f.endsWith(ext) && !f.includes('.test.')).map((f) => join(dir, f));

describe('HTML strings built in the browser', () => {
  it('sees a plain interpolation and accepts an escaped one', () => {
    expect(plainInterpolations('`<b>${p.name}</b>`')).toEqual(['p.name']);
    expect(plainInterpolations("`<b>${r.taxa?.scientific_name ?? '—'}</b>`")).toEqual(['r.taxa?.scientific_name']);
    expect(plainInterpolations('`<b>${escapeHtml(p.name)}</b>`')).toEqual([]);
  });

  it('escape the text people can write', () => {
    const offenders: string[] = [];
    for (const f of [...files('src/components', '.astro'), ...files('src/pages', '.astro'), ...files('src/lib', '.ts')]) {
      const src = readFileSync(f, 'utf8');
      const code = f.endsWith('.astro')
        ? astroSources(src).map((s: { code: string }) => s.code).join('\n')
        : src;
      for (const expr of plainInterpolations(code)) offenders.push(`${f}: ${expr}`);
    }
    expect(offenders).toEqual([]);
  });
});
