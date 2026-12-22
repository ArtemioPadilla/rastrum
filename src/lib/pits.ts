/**
 * PITs (Puntos de Información Territorial, #193): links, QR images and
 * slugs, shared by PITsView.astro (create + list) and PitLandingView.astro
 * (the page a QR code opens; it reads ?slug= with src/lib/page-params.ts).
 */

export type Lang = 'en' | 'es';

/** /{en,es}/{explore,explorar}/pits/?slug=… on `origin` ('' for a site-relative link). */
export function pitLink(slug: string, lang: Lang, origin = ''): string {
  const base = lang === 'es' ? '/es/explorar/pits/' : '/en/explore/pits/';
  return `${origin}${base}?slug=${encodeURIComponent(slug)}`;
}

/** Trail detail is /…/senderos/?slug=<trail id>. */
export function trailLink(trailId: string, lang: Lang): string {
  const base = lang === 'es' ? '/es/explorar/senderos/' : '/en/explore/trails/';
  return `${base}?slug=${encodeURIComponent(trailId)}`;
}

/** QR image of `data` from qrserver.com (no npm dependency). */
export function qrImageUrl(data: string, size = 200): string {
  return `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encodeURIComponent(data)}`;
}

/** A slug from a PIT name: lowercase ASCII, words joined by '-', at most 80 characters. */
export function slugifyPitName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}
