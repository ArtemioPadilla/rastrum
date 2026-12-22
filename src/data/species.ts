// Build-time access to the committed GBIF species snapshot. Never fetches:
// refresh the snapshot with `npm run seed:species` and commit the JSON.
import raw from './species-mx.json';
import {
  isIndexable,
  observeSpeciesQuery,
  speciesGroup,
  speciesPath,
  type Lang,
  type SpeciesEntry,
  type SpeciesGroup,
  type SpeciesSnapshot,
} from '../../scripts/lib/species-snapshot';

export const snapshot = raw as unknown as SpeciesSnapshot;
export type { Lang, SpeciesEntry, SpeciesGroup };
export { isIndexable, observeSpeciesQuery, speciesGroup, speciesPath };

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

export function retrievedDate(lang: Lang): string {
  return new Intl.DateTimeFormat(lang === 'es' ? 'es-MX' : 'en-US', {
    year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  }).format(new Date(snapshot.generatedAt));
}
