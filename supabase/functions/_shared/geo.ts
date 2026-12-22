/**
 * Read a point from whatever PostgREST hands back for a PostGIS column.
 *
 * A `geography` / `geometry` column comes back as EWKB hex (PostGIS's JSON
 * output, e.g. "0101000020E6100000…"). A view or RPC may instead return
 * GeoJSON, or WKT / EWKT text. Returns null for anything that is not a 2-D
 * point with finite coordinates.
 */
export interface LngLat { lng: number; lat: number }

const WKB_POINT = 1;
const EWKB_Z = 0x80000000;
const EWKB_M = 0x40000000;
const EWKB_SRID = 0x20000000;

function fromEwkbHex(hex: string): LngLat | null {
  if (hex.length < 42 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const view = new DataView(bytes.buffer);
  const little = bytes[0] === 1;
  if (bytes[0] !== 0 && bytes[0] !== 1) return null;
  const type = view.getUint32(1, little);
  if ((type & 0x0fffffff) !== WKB_POINT) return null;
  let offset = 5;
  if (type & EWKB_SRID) offset += 4;
  const dims = 2 + (type & EWKB_Z ? 1 : 0) + (type & EWKB_M ? 1 : 0);
  if (bytes.length < offset + dims * 8) return null;
  const lng = view.getFloat64(offset, little);
  const lat = view.getFloat64(offset + 8, little);
  return finite(lng, lat);
}

function finite(lng: number, lat: number): LngLat | null {
  return Number.isFinite(lng) && Number.isFinite(lat) ? { lng, lat } : null;
}

export function readPoint(value: unknown): LngLat | null {
  if (value == null) return null;
  if (typeof value === 'object') {
    const g = value as { type?: unknown; coordinates?: unknown };
    if (g.type === 'Point' && Array.isArray(g.coordinates) && g.coordinates.length >= 2) {
      return finite(Number(g.coordinates[0]), Number(g.coordinates[1]));
    }
    return null;
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  const wkt = s.match(/^(?:SRID=\d+;)?POINT\s*Z?M?\s*\(\s*(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)/i);
  if (wkt) return finite(parseFloat(wkt[1]), parseFloat(wkt[2]));
  return fromEwkbHex(s);
}
