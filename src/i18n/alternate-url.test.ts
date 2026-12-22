import { describe, it, expect } from 'vitest';
import { getAlternateUrl } from './utils';

describe('getAlternateUrl', () => {
  it('swaps observe to observar', () => {
    expect(getAlternateUrl('/en/observe/', 'es')).toBe('/es/observar/');
    expect(getAlternateUrl('/es/observar/', 'en')).toBe('/en/observe/');
  });

  it('handles homepage', () => {
    expect(getAlternateUrl('/en/', 'es')).toBe('/es/');
    expect(getAlternateUrl('/es/', 'en')).toBe('/en/');
  });

  it('preserves shared paths like /docs/', () => {
    expect(getAlternateUrl('/en/docs/architecture/', 'es')).toBe('/es/docs/architecture/');
  });

  it('falls through unmapped paths via locale prefix swap', () => {
    expect(getAlternateUrl('/en/some/random/', 'es')).toBe('/es/some/random/');
  });

  it('swaps identify/observe to observar/observe (consolidated routes)', () => {
    // After #273: /identify redirects to /observe; routes.identify → /observe
    // getAlternateUrl for /en/observe → /es/observar (via routes.identify key)
    expect(getAlternateUrl('/en/observe/', 'es')).toBe('/es/observar/');
    expect(getAlternateUrl('/es/observar/', 'en')).toBe('/en/observe/');
  });

  it('swaps explore map subroute', () => {
    expect(getAlternateUrl('/en/explore/map/', 'es')).toBe('/es/explorar/mapa/');
    expect(getAlternateUrl('/es/explorar/mapa/', 'en')).toBe('/en/explore/map/');
  });

  it('returns same-lang url when targetLang matches current', () => {
    expect(getAlternateUrl('/en/observe/', 'en')).toBe('/en/observe/');
  });

  it('returns locale-less paths unchanged (auth callback)', () => {
    expect(getAlternateUrl('/auth/callback/', 'es')).toBe('/auth/callback/');
    expect(getAlternateUrl('/auth/callback/', 'en')).toBe('/auth/callback/');
  });

  it('pairs the two observation pages', () => {
    for (const page of ['/share/obs/', '/share/obs/en/']) {
      expect(getAlternateUrl(page, 'es')).toBe('/share/obs/');
      expect(getAlternateUrl(page, 'en')).toBe('/share/obs/en/');
    }
  });
  it('translates the prefix of dynamic children (species, settings tabs)', () => {
    expect(getAlternateUrl('/en/species/puma-concolor/', 'es')).toBe('/es/especies/puma-concolor/');
    expect(getAlternateUrl('/es/especies/puma-concolor/', 'en')).toBe('/en/species/puma-concolor/');
    expect(getAlternateUrl('/en/species/', 'es')).toBe('/es/especies/');
    expect(getAlternateUrl('/en/profile/settings/ai/', 'es')).toBe('/es/perfil/ajustes/ai/');
  });

  it('uses the longest mapped prefix', () => {
    expect(getAlternateUrl('/en/explore/trails/field-guide/x/', 'es')).toBe('/es/explorar/senderos/guia-de-campo/x/');
  });

  it('maps the asymmetric pairs found in the 2026-12 audit', () => {
    expect(getAlternateUrl('/en/observe/classic/', 'es')).toBe('/es/observar/clasico/');
    expect(getAlternateUrl('/es/explorar/lugares/comparar/', 'en')).toBe('/en/explore/places/compare/');
    expect(getAlternateUrl('/en/docs/surprises/', 'es')).toBe('/es/docs/sorpresas/');
    expect(getAlternateUrl('/es/perfil/u/seguidores/', 'en')).toBe('/en/profile/u/followers/');
  });
});
