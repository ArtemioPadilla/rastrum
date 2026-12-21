/**
 * Quick-taxon hint chips: the TaxonHint union, ObservationForm's local copy
 * of it, and the chip rows in ObservationForm and ObserveView2 must list the
 * same hints, and each surface must hand the selected hint to the cascade.
 * A chip whose data-hint is not in the union is silently treated as an
 * animal hint (PlantNet dropped), and a union member with no chip is dead.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  filterRunnersByHint,
  runParallelIdentify,
  type IdentifierRunner,
  type TaxonHint,
} from '../../src/lib/identify-cascade-client';

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');

function unionMembers(src: string, re: RegExp): string[] {
  const m = src.match(re);
  if (!m) throw new Error('TaxonHint union not found');
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
}

function chipHints(src: string, chipClass: string): string[] {
  const re = new RegExp(String.raw`<button\b[^>]*\bdata-hint="([^"]+)"[^>]*class="${chipClass}\b`, 'g');
  return [...src.matchAll(re)].map((x) => x[1]).sort();
}

const LIB = read('src/lib/identify-cascade-client.ts');
const FORM = read('src/components/ObservationForm.astro');
const VIEW2 = read('src/components/ObserveView2.astro');
const UNION = unionMembers(LIB, /export type TaxonHint =([\s\S]*?);/);

describe('taxon hint chips stay in sync', () => {
  it('the union includes the four groups added for #1159', () => {
    expect(UNION).toEqual(expect.arrayContaining([
      'Animalia.Reptilia', 'Animalia.Amphibia', 'Animalia.Actinopterygii', 'Animalia.Arachnida',
    ]));
  });

  it("ObservationForm's local TaxonHint type matches the library union", () => {
    expect(unionMembers(FORM, /type TaxonHint =([^;]*);/)).toEqual(UNION);
  });

  it('ObservationForm has exactly one chip per hint', () => {
    expect(chipHints(FORM, 'taxon-chip')).toEqual(UNION);
  });

  it('ObserveView2 has exactly one chip per hint', () => {
    expect(chipHints(VIEW2, 'obs2-taxon-chip')).toEqual(UNION);
  });

  it('both surfaces route the selected hint into the cascade', () => {
    expect(VIEW2).toMatch(/runParallelIdentify\([^)]*taxonHint:\s*selectedTaxonHint/);
    expect(FORM).toMatch(/filterRunnersByHint\(runners,\s*activeTaxonHint/);
  });
});

describe('new hints route like the other animal hints', () => {
  const runners: Record<string, IdentifierRunner> = {
    plantnet: vi.fn(),
    claude_haiku: vi.fn(),
  };

  it.each([
    'Animalia.Reptilia', 'Animalia.Amphibia', 'Animalia.Actinopterygii', 'Animalia.Arachnida',
  ] as TaxonHint[])('%s drops PlantNet and keeps the vision runners', (hint) => {
    expect(Object.keys(filterRunnersByHint(runners, hint))).toEqual(['claude_haiku']);
  });

  it('runParallelIdentify never calls PlantNet for an amphibian hint', async () => {
    const result = (source: string, confidence: number) => ({
      source, scientific_name: 'Bufo sp.', common_name: null, confidence, alternates: [],
    });
    const plantnet = vi.fn(async () => result('plantnet', 0.95));
    const claude = vi.fn(async () => result('claude_haiku', 0.7));
    const out = await runParallelIdentify(new File([new Uint8Array(4)], 'x.jpg', { type: 'image/jpeg' }), {
      runners: { plantnet, claude_haiku: claude } as unknown as Record<string, IdentifierRunner>,
      taxonHint: 'Animalia.Amphibia',
    });
    expect(plantnet).not.toHaveBeenCalled();
    expect(claude).toHaveBeenCalled();
    expect(out.kind).not.toBe('all_failed');
  });
});
