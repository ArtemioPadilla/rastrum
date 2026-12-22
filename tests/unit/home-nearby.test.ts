/**
 * The home page's "Near you" cards (src/lib/home-nearby.ts) and its cached
 * reader location (src/lib/user-location.ts), both imported by
 * HomeNearby.astro.
 */
import { describe, it, expect } from 'vitest';
import { renderNearbyCard, type NearbyRow } from '../../src/lib/home-nearby';
import { getCachedUserLocation, setCachedUserLocation, USER_LOCATION_TTL_MS } from '../../src/lib/user-location';

const row = (over: Partial<NearbyRow>): NearbyRow => ({
  id: 'abc-123', scientific_name: 'Quercus rugosa', common_name_en: 'Netleaf Oak', common_name_es: 'Encino',
  photo_url: null, observed_at: '2026-05-01T10:00:00Z', distance_m: 1500, ...over,
});

describe('renderNearbyCard', () => {
  it('shows the English name, the distance and the observation link', () => {
    const html = renderNearbyCard(row({}), 'en', '/share/obs/', '{{dist}} km away');
    expect(html).toContain('Netleaf Oak');
    expect(html).toContain('1.5 km away');
    expect(html).toContain('href="/share/obs/?id=abc-123"');
  });

  it('uses the Spanish name in Spanish', () => {
    const html = renderNearbyCard(row({ distance_m: 3200 }), 'es', '/share/obs/', 'a {{dist}} km');
    expect(html).toContain('Encino');
    expect(html).toContain('a 3.2 km');
  });

  it('falls back to the other language, then the scientific name', () => {
    expect(renderNearbyCard(row({ common_name_es: null }), 'es', '/s/', '{{dist}}')).toContain('Netleaf Oak');
    expect(renderNearbyCard(row({ common_name_en: null, common_name_es: null }), 'en', '/s/', '{{dist}}')).toContain('Quercus rugosa');
  });

  it('omits the distance when it is 0', () => {
    expect(renderNearbyCard(row({ distance_m: 0 }), 'en', '/s/', '{{dist}} km away')).not.toContain('km away');
  });

  it('escapes names and the photo URL', () => {
    const html = renderNearbyCard(row({ common_name_en: '<script>x</script>', photo_url: 'https://m/"a.jpg' }), 'en', '/s/', '');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('src="https://m/&quot;a.jpg"');
  });

  it('puts a sensitive photo cover in place of the image', () => {
    const html = renderNearbyCard(row({ photo_url: 'https://m/a.jpg' }), 'en', '/s/', '', { slot: '<i data-slot></i>', overlay: '<b data-cover></b>' });
    expect(html).toContain('<i data-slot></i>');
    expect(html).toContain('<b data-cover></b>');
    expect(html).not.toContain('src="https://m/a.jpg"');
  });
});

describe('cached reader location', () => {
  const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } }; };
  const now = Date.parse('2026-12-22T12:00:00Z');

  it('is fresh up to the TTL and stale after it', () => {
    const s = store();
    setCachedUserLocation(19.43, -99.13, s, now - USER_LOCATION_TTL_MS);
    expect(getCachedUserLocation(s, now)).toEqual({ lat: 19.43, lng: -99.13 });
    expect(getCachedUserLocation(s, now + 1)).toBeNull();
  });

  it('keeps the newest location', () => {
    const s = store();
    setCachedUserLocation(19.43, -99.13, s, now);
    setCachedUserLocation(20.66, -103.35, s, now);
    expect(getCachedUserLocation(s, now)).toEqual({ lat: 20.66, lng: -103.35 });
  });
});
