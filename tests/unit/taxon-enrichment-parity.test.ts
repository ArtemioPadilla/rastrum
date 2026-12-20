/**
 * enrich-taxon picks common names with a Deno-side copy of the static species
 * snapshot's pickVernacular() (Edge Functions cannot import scripts/). The
 * two must choose the same name, or a species page and its taxon row would
 * disagree on what to call the same animal.
 */
import { describe, it, expect } from 'vitest';
import { pickVernacular } from '../../scripts/lib/species-snapshot';
import { pickVernacularName, type GbifVernacular } from '../../supabase/functions/_shared/taxon-enrichment';

const CASES: GbifVernacular[][] = [
  [],
  [{ vernacularName: 'puma', language: 'spa', source: 'A' }],
  [
    { vernacularName: 'puma', language: 'spa', source: 'A' },
    { vernacularName: 'Puma', language: 'spa', source: 'B', country: 'MX' },
    { vernacularName: 'león de montaña', language: 'spa', source: 'C', preferred: true },
    { vernacularName: 'Cougar', language: 'eng', source: 'A', preferred: true },
    { vernacularName: 'mountain lion', language: 'eng', source: 'B' },
    { vernacularName: 'mountain lion', language: 'eng', source: 'C' },
  ],
  [
    { vernacularName: 'x', language: 'spa' },
    { vernacularName: '  colibrí   de  garganta rubí ', language: 'spa' },
    { vernacularName: 'a'.repeat(81), language: 'eng' },
    { vernacularName: 'Ruby-throated Hummingbird', language: 'eng', country: 'MX' },
    { vernacularName: 'ruby-throated hummingbird', language: 'eng', source: 'Z' },
  ],
  [
    { vernacularName: 'tie one', language: 'eng', source: 'A' },
    { vernacularName: 'tie two', language: 'eng', source: 'B' },
  ],
];

describe('pickVernacularName mirrors scripts/lib/species-snapshot pickVernacular', () => {
  CASES.forEach((rows, i) => {
    for (const lang of ['es', 'en'] as const) {
      it(`case ${i} (${lang})`, () => {
        expect(pickVernacularName(rows, lang)).toBe(pickVernacular(rows, lang)?.name ?? null);
      });
    }
  });
});
