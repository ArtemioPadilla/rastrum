import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { placeLabel, placePattern } from '../../src/lib/place-label';

describe('placePattern', () => {
  const finds = (typed: string, name: string) => new RegExp(placePattern(typed), 'i').test(name);

  it('finds a place typed without accents or articles', () => {
    expect(finds('canon sumidero', 'Parque Nacional Cañón del Sumidero')).toBe(true);
    expect(finds('Reserva Biósfera tehuacan', 'Reserva de la Biosfera Tehuacán-Cuicatlán')).toBe(true);
    expect(finds('sian kaan', "Sian Ka'an")).toBe(true);
    expect(finds("ka'an", "Sian Ka'an")).toBe(true);
    expect(finds('ajusco', 'Parque Nacional Cañón del Sumidero')).toBe(false);
  });

  it('uses only letters and digits of what is typed', () => {
    expect(placePattern('(x|.*)[z]{9')).toBe('x.*z.*9');
    expect(placePattern('¿?')).toBe('.');
  });
});

describe('placeLabel', () => {
  it('shows a map zone by its point, in each language', () => {
    const zone = { slug: 'h3_19p38_m99p19', name: 'Zona H3 h3_19p38_m99p19' };
    expect(placeLabel(zone, true)).toBe('Zona 19.38° N, 99.19° O');
    expect(placeLabel(zone, false)).toBe('Zone 19.38° N, 99.19° W');
    expect(placeLabel({ slug: 'h3_m0p50_12p05', name: 'x' }, false)).toBe('Zone 0.50° S, 12.05° E');
  });

  it('never shows the internal name of a real H3 cell', () => {
    expect(placeLabel({ slug: 'h3_8749a5ca2ffffff', name: 'Zona H3 h3_8749a5ca2ffffff' }, true)).toBe('Zona del mapa');
  });

  it('keeps the name of any other place', () => {
    expect(placeLabel({ slug: 'reserva-biosfera-tehuacan', name: 'Tehuacán-Cuicatlán' }, true)).toBe('Tehuacán-Cuicatlán');
  });

  it('is what every page that names a place uses', () => {
    for (const f of ['ExplorePlacesView', 'PlaceDetailView', 'PlaceCompareView', 'ExploreMap']) {
      const src = readFileSync(`src/components/${f}.astro`, 'utf8');
      expect(src, f).toContain('placeLabel(');
      expect(src, f).not.toMatch(/(escHtml|escapeHtml|textContent = )\(?(place[AB]?|p)\.name/);
    }
  });
});
