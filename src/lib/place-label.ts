/**
 * What to call a place on screen. A map zone is stored as "Zona H3
 * h3_19p38_m99p19" (auto_place_cell() in the schema), which says nothing to
 * a reader: it is shown by the point its square is centred on.
 */
export function placeLabel(place: { slug: string; name: string }, isEs: boolean): string {
  if (!place.slug.startsWith('h3_')) return place.name;
  const m = /^h3_(m?)(\d+)p(\d\d)_(m?)(\d+)p(\d\d)$/.exec(place.slug);
  if (!m) return isEs ? 'Zona del mapa' : 'Map zone';
  const lat = `${m[2]}.${m[3]}° ${m[1] ? 'S' : 'N'}`;
  const lng = `${m[5]}.${m[6]}° ${m[4] ? (isEs ? 'O' : 'W') : 'E'}`;
  return `${isEs ? 'Zona' : 'Zone'} ${lat}, ${lng}`;
}

const ACCENTS: Record<string, string> = { a: '[aá]', e: '[eé]', i: '[ií]', o: '[oó]', u: '[uúü]', n: '[nñ]' };

/**
 * Pattern (Postgres `imatch`) for a typed place name: "canon sumidero" finds
 * "Cañón del Sumidero", and "kaan" finds "Ka'an". Only letters and digits of the text are used.
 */
export function placePattern(text: string): string {
  const words = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]+/g);
  return words?.map((w) => [...w].map((c) => ACCENTS[c] ?? c).join("'?")).join('.*') ?? '.';
}
