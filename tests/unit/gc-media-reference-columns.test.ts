/**
 * gc-orphan-media moves an R2 object to trash/ when no row references it.
 * A column that can hold a media.rastrum.org URL or an R2 key but is
 * missing from the function's reference set would make every object it
 * points to look orphaned. This ratchet lists every URL- or key-like
 * column in supabase-schema.sql and fails on one nobody classified.
 *
 * REFERENCED: the function reads it (checked against its source below).
 * EXCLUDED: cannot hold one of our media URLs or keys, with the reason.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
const gc = readFileSync(join(ROOT, 'supabase/functions/gc-orphan-media/index.ts'), 'utf8');
// OTHER_REFERENCES lives in the shared module (delete-observation uses it too).
const shared = readFileSync(join(ROOT, 'supabase/functions/_shared/r2-media-keys.ts'), 'utf8');

const REFERENCED = [
  'media_files.url',
  'media_files.thumbnail_url',
  'users.avatar_url',
  'featured_observers.custom_photo_url',
  'institutions.logo_url',
  'badges.art_url',
];

const EXCLUDED: Record<string, string> = {
  'admin_webhooks.url': 'outbound webhook endpoint, not media',
  'taxa.description_en_source_url': 'external citation for the description',
  'taxa.description_es_source_url': 'external citation for the description',
  'taxon_traits.source_url': 'external citation',
  'taxon_traits_curated.source_url': 'external citation',
  'migration_windows.source_url': 'external citation',
  'karma_milestones.icon': 'an emoji (seeded in the schema), not a URL',
};

/** Column names that could hold a URL, a path or an object key. */
const URLISH = /(^|_)(url|uri|href|path)$|(^|_)(r2|object|storage|blob|media|file)_key$|^(image|avatar|logo|thumbnail|photo|picture|icon|banner|cover)(_|$)/i;

function tableColumns(sql: string): Set<string> {
  const src = sql.replace(/--.*$/gm, '');
  const cols = new Set<string>();
  const create = /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?(\w+)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = create.exec(src))) {
    let depth = 1;
    let i = create.lastIndex;
    for (; i < src.length && depth; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') depth--;
    }
    const parts: string[] = [];
    let d = 0;
    let cur = '';
    for (const ch of src.slice(create.lastIndex, i - 1)) {
      if (ch === '(') d++;
      if (ch === ')') d--;
      if (ch === ',' && d === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    for (const p of parts) {
      const c = p.trim().match(/^"?(\w+)"?\s+\w/);
      if (c && !/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE|LIKE)$/i.test(c[1])) cols.add(`${m[1]}.${c[1]}`);
    }
  }
  const alter = /ALTER TABLE\s+(?:IF EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?(\w+)\s+ADD COLUMN\s+(?:IF NOT EXISTS\s+)?"?(\w+)"?/gi;
  while ((m = alter.exec(src))) cols.add(`${m[1]}.${m[2]}`);
  return cols;
}

const all = tableColumns(schema);
/** Ids, timestamps and counters are never URLs (e.g. species_lists.cover_taxon_id). */
const NOT_URL = /_(id|ids|at|bytes|count|score|hours)$/i;
const urlish = [...all].filter((c) => {
  const col = c.split('.')[1];
  return URLISH.test(col) && !NOT_URL.test(col);
}).sort();

describe('gc-orphan-media reference set covers every media column', () => {
  it('the parser sees the schema (sanity)', () => {
    expect(all.has('media_files.url')).toBe(true);
    expect(all.has('taxa.description_es_source_url')).toBe(true);
    expect(all.size).toBeGreaterThan(200);
  });

  it('every URL- or key-like column is classified', () => {
    const unclassified = urlish.filter((c) => !REFERENCED.includes(c) && !(c in EXCLUDED));
    expect(unclassified, 'add each to REFERENCED (and to gc-orphan-media) or to EXCLUDED with a reason').toEqual([]);
  });

  it('every classified column still exists (the lists only describe the schema)', () => {
    for (const c of [...REFERENCED, ...Object.keys(EXCLUDED)]) expect(all.has(c), c).toBe(true);
  });

  it('every referenced column is read by the function', () => {
    for (const c of REFERENCED) {
      const [table, column] = c.split('.');
      if (table === 'media_files') {
        expect(gc).toContain(".select('url, thumbnail_url')");
        expect(gc).toContain(`countMatches('media_files', '${column}'`);
      } else {
        expect(shared).toContain(`{ table: '${table}', column: '${column}' }`);
        expect(gc).toMatch(/import \{[^}]*\bOTHER_REFERENCES\b[^}]*\} from '\.\.\/_shared\/r2-media-keys\.ts'/);
        expect(gc).toContain('for (const { table, column } of OTHER_REFERENCES)');
      }
    }
  });
});
