/**
 * Explore → Recent's distance filter (#712), from src/lib/user-location.ts,
 * which ExploreRecentView.astro imports. Rows are judged by location_public,
 * the point the reader may see; the reader's own location stays in
 * sessionStorage.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  withinKm, publicPoint, distanceLabel, DISTANCE_RADII, haversineKm,
  getCachedUserLocation, setCachedUserLocation, USER_LOCATION_KEY,
} from '../../src/lib/user-location';

const CDMX = { lat: 19.4326, lng: -99.1332 };
// GeoJSON as PostgREST can return it; [lng, lat].
const at = (lat: number, lng: number) => ({ type: 'Point', coordinates: [lng, lat] });
// Due north of CDMX: 1° of latitude ≈ 111.19 km.
const north = (km: number) => at(CDMX.lat + km / 111.19, CDMX.lng);

type Row = { id: string; location_public: unknown };
const rows: Row[] = [
  { id: 'r3', location_public: north(3) },
  { id: 'r8', location_public: north(8) },
  { id: 'r20', location_public: north(20) },
  { id: 'r40', location_public: north(40) },
  { id: 'hidden', location_public: null },
];
const ids = (rs: Row[]) => rs.map((r) => r.id);
const filter = (km: number | null, reader: typeof CDMX | null = CDMX) =>
  ids(withinKm(rows, reader, km, (r) => publicPoint(r.location_public)));

describe('withinKm', () => {
  it('keeps every row for "All" or without a reader location', () => {
    expect(filter(null)).toEqual(ids(rows));
    expect(filter(5, null)).toEqual(ids(rows));
  });

  it.each([
    [5, ['r3']],
    [10, ['r3', 'r8']],
    [25, ['r3', 'r8', 'r20']],
    [50, ['r3', 'r8', 'r20', 'r40']],
  ])('within %d km', (km, want) => {
    expect(filter(km)).toEqual(want);
  });

  it('leaves out a row with no public location once a radius is chosen', () => {
    expect(filter(1000)).not.toContain('hidden');
  });

  it('keeps a row exactly on the radius', () => {
    const edge = [{ id: 'edge', location_public: at(CDMX.lat, CDMX.lng) }];
    expect(withinKm(edge, CDMX, 0, (r) => publicPoint(r.location_public))).toHaveLength(1);
  });

  it('reads PostgREST EWKB hex as well as GeoJSON', () => {
    // SRID 4326 point (lng -99.1332, lat 19.4326), little-endian EWKB.
    const buf = Buffer.alloc(25);
    buf.writeUInt8(1, 0); buf.writeUInt32LE(0x20000001, 1); buf.writeUInt32LE(4326, 5);
    buf.writeDoubleLE(CDMX.lng, 9); buf.writeDoubleLE(CDMX.lat, 17);
    expect(publicPoint(buf.toString('hex'))).toEqual(CDMX);
  });
});

describe('haversineKm', () => {
  it('is 0 for the same point and symmetric', () => {
    expect(haversineKm(19.43, -99.13, 19.43, -99.13)).toBeCloseTo(0, 6);
    expect(haversineKm(19.43, -99.13, 20.67, -103.35)).toBeCloseTo(haversineKm(20.67, -103.35, 19.43, -99.13), 9);
  });

  it('CDMX → Guadalajara is about 460 km', () => {
    expect(haversineKm(19.4326, -99.1332, 20.6597, -103.3496)).toBeGreaterThan(450);
    expect(haversineKm(19.4326, -99.1332, 20.6597, -103.3496)).toBeLessThan(470);
  });
});

describe('distance buttons', () => {
  it('offers All, 5, 10, 25 and 50 km', () => {
    expect([...DISTANCE_RADII]).toEqual([null, 5, 10, 25, 50]);
  });

  it('labels them from the page strings', () => {
    expect(distanceLabel(null, 'Todos', '{{km}} km de ti')).toBe('Todos');
    expect(distanceLabel(25, 'Todos', '{{km}} km de ti')).toBe('25 km de ti');
  });
});

describe('reader location cache', () => {
  const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m }; };
  const now = Date.parse('2026-12-22T12:00:00Z');

  it('round-trips under rastrum.user_location for 5 minutes', () => {
    const s = store();
    setCachedUserLocation(19.43, -99.13, s, now);
    expect([...s.m.keys()]).toEqual([USER_LOCATION_KEY]);
    expect(getCachedUserLocation(s, now + 5 * 60_000)).toEqual({ lat: 19.43, lng: -99.13 });
    expect(getCachedUserLocation(s, now + 5 * 60_000 + 1)).toBeNull();
  });

  it('is empty when nothing or something unreadable is stored', () => {
    const s = store();
    expect(getCachedUserLocation(s, now)).toBeNull();
    s.setItem(USER_LOCATION_KEY, '{bad json}');
    expect(getCachedUserLocation(s, now)).toBeNull();
  });
});

describe('blocked site storage', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('reading or writing the location never throws', () => {
    vi.stubGlobal('sessionStorage', undefined);
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
    expect(getCachedUserLocation()).toBeNull();
    expect(() => setCachedUserLocation(1, 2)).not.toThrow();
  });
});

describe('ExploreRecentView wiring', () => {
  it('selects location_public and never puts the reader location in the URL', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/components/ExploreRecentView.astro', 'utf8');
    expect(src).toMatch(/vital_status, location_public,/);
    expect(src).toContain("from '../lib/user-location'");
    expect(src).not.toMatch(/searchParams\.set\(['"](lat|lng|near)/);
  });
});
