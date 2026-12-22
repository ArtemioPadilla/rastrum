/**
 * PITs (Puntos de Información Territorial, #193): links, QR images and slugs
 * from src/lib/pits.ts, which PITsView.astro and PitLandingView.astro import.
 * The landing page itself is covered by tests/e2e/static-query-params.spec.ts.
 */
import { describe, it, expect } from 'vitest';
import { pitLink, trailLink, qrImageUrl, slugifyPitName } from '../../src/lib/pits';
import { pageParam } from '../../src/lib/page-params';

describe('pitLink', () => {
  it('points at the landing page with ?slug=, in each language', () => {
    expect(pitLink('entrada-chapultepec', 'en', 'https://rastrum.org'))
      .toBe('https://rastrum.org/en/explore/pits/?slug=entrada-chapultepec');
    expect(pitLink('entrada-chapultepec', 'es', 'https://rastrum.org'))
      .toBe('https://rastrum.org/es/explorar/pits/?slug=entrada-chapultepec');
  });

  it('is site-relative without an origin, and encodes the slug', () => {
    expect(pitLink('a b&c', 'es')).toBe('/es/explorar/pits/?slug=a%20b%26c');
  });

  it('round-trips through the query string the landing page reads', () => {
    const link = new URL(pitLink('río-verde-1', 'es', 'https://rastrum.org'));
    expect(pageParam('slug', link.search)).toBe('río-verde-1');
  });
});

describe('trailLink', () => {
  it('uses ?slug=<trail id>, the address trail pages answer to', () => {
    expect(trailLink('7b1e', 'es')).toBe('/es/explorar/senderos/?slug=7b1e');
    expect(trailLink('7b1e', 'en')).toBe('/en/explore/trails/?slug=7b1e');
  });
});

describe('qrImageUrl', () => {
  it('asks qrserver.com for a square image of the encoded data', () => {
    expect(qrImageUrl('https://rastrum.org/es/explorar/pits/?slug=a&b', 120)).toBe(
      'https://api.qrserver.com/v1/create-qr-code/?size=120x120&data=https%3A%2F%2Frastrum.org%2Fes%2Fexplorar%2Fpits%2F%3Fslug%3Da%26b',
    );
    expect(qrImageUrl('x')).toContain('size=200x200');
  });
});

describe('slugifyPitName', () => {
  it('lowercases, drops accents and joins words with "-"', () => {
    expect(slugifyPitName('Entrada Chapultepec')).toBe('entrada-chapultepec');
    expect(slugifyPitName('Cañón del Sumidero')).toBe('canon-del-sumidero');
    expect(slugifyPitName('  Ojo de Agua — Norte!  ')).toBe('ojo-de-agua-norte');
  });

  it('keeps at most 80 characters', () => {
    expect(slugifyPitName('a'.repeat(120))).toHaveLength(80);
  });
});
