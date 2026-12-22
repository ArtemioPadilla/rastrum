// Build-time access to the committed GBIF species snapshot. Never fetches:
// refresh the snapshot with `npm run seed:species` and commit the JSON.
import raw from './species-mx.json';
import nom059Csv2019 from '../../docs/specs/infra/reference/nom059-anexo-iii-2019.csv?raw';
import nom059Csv2026 from '../../docs/specs/infra/reference/nom059-2026.csv?raw';
import { nom059ListInForce } from '../lib/nom059-list';
import {
  isIndexable,
  observeSpeciesQuery,
  parseNom059,
  peakMonths,
  PHOTO_LICENCES,
  photoFile,
  relatedSpecies,
  speciesGroup,
  speciesPath,
  type Lang,
  type SpeciesEntry,
  type SpeciesGroup,
  type SpeciesSnapshot,
} from '../../scripts/lib/species-snapshot';

// The NOM-059 category of each species follows the list in force on the day
// the site is built (src/lib/nom059-list.ts), so the pages switch to the
// 2026 list at the first build from 2027-06-19 without a new snapshot.
const nom059InForce = parseNom059(nom059ListInForce().id === '2026' ? nom059Csv2026 : nom059Csv2019);
const snapshotRaw = raw as unknown as SpeciesSnapshot;
export const snapshot: SpeciesSnapshot = {
  ...snapshotRaw,
  species: snapshotRaw.species.map((s) => ({ ...s, nom059: nom059InForce.get(s.key) ?? null })),
};
export type { Lang, SpeciesEntry, SpeciesGroup };
export { isIndexable, observeSpeciesQuery, peakMonths, PHOTO_LICENCES, photoFile, relatedSpecies, speciesGroup, speciesPath };

export function countryName(lang: Lang, code: string = snapshot.country): string {
  try {
    return new Intl.DisplayNames([lang], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** `{key}` placeholder fill for i18n strings. */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

export function formatCount(lang: Lang, n: number): string {
  return new Intl.NumberFormat(lang === 'es' ? 'es-MX' : 'en-US').format(n);
}

export function retrievedDate(lang: Lang, at: string = snapshot.generatedAt): string {
  return new Intl.DateTimeFormat(lang === 'es' ? 'es-MX' : 'en-US', {
    year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  }).format(new Date(at));
}

/** Month name, 0 = January. */
export function monthName(lang: Lang, month: number, style: 'long' | 'narrow' = 'long'): string {
  return new Intl.DateTimeFormat(lang === 'es' ? 'es-MX' : 'en-US', { month: style, timeZone: 'UTC' })
    .format(new Date(Date.UTC(2026, month, 1)));
}

export function listOf(lang: Lang, items: string[]): string {
  return new Intl.ListFormat(lang === 'es' ? 'es-MX' : 'en-US', { type: 'conjunction' }).format(items);
}

const STATE_EN: Record<string, string> = { 'Ciudad de México': 'Mexico City', 'Estado de México': 'State of Mexico' };

export function stateName(lang: Lang, name: string): string {
  return lang === 'en' ? STATE_EN[name] ?? name : name;
}

/** Meta description: names only what the page has. */
export function speciesDescription(lang: Lang, species: SpeciesEntry, sp: Record<string, string>): string {
  const common = species.vernacular[lang];
  const what = listOf(lang, [
    ...(species.photo ? [sp.detail_meta_photo] : []),
    ...(species.records ? [sp.detail_meta_records] : []),
    fill(sp.detail_meta_classification, { family: species.family ?? species.order ?? species.kingdom ?? '—' }),
  ]);
  return fill(common ? sp.detail_meta_description : sp.detail_meta_description_no_name, {
    name: common?.name ?? '',
    sci: species.scientificName,
    country: countryName(lang),
    count: formatCount(lang, species.occurrences),
    what,
  });
}
