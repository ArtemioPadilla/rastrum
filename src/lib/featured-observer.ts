/**
 * Pure parts of the home page's "Observador del mes" card (#748).
 * The month is the reader's local month, as the card says "this month".
 */
import { publicProfileHref } from './community';

export interface FeaturedObserverUser {
  username: string | null;
  display_name?: string | null;
  avatar_url: string | null;
}

/** `featured_observers.month_date` for the month `today` falls in. */
export function featuredMonthDate(today: Date): string {
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;
}

/** First and last second of that month, as ISO timestamps. */
export function featuredMonthRange(today: Date): { start: string; end: string } {
  return {
    start: new Date(today.getFullYear(), today.getMonth(), 1).toISOString(),
    end: new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59).toISOString(),
  };
}

export function featuredProfileHref(lang: string, user: FeaturedObserverUser): string {
  return publicProfileHref(`/${lang}/u`, user.username ?? '');
}

export function featuredDisplayName(user: FeaturedObserverUser): string {
  return user.display_name ?? user.username ?? '?';
}

export function featuredObsCountLabel(count: number, lang: string): string {
  return lang === 'es'
    ? `${count} ${count === 1 ? 'observación' : 'observaciones'} este mes`
    : `${count} observation${count !== 1 ? 's' : ''} this month`;
}

export interface FeaturedObsRow {
  identifications?: Array<{ taxa: { scientific_name: string } | null }> | null;
}

/** The `n` names seen most often, taking each observation's first identification. */
export function topSpecies(rows: FeaturedObsRow[], n = 3): string[] {
  const seen = new Map<string, number>();
  for (const obs of rows) {
    const name = obs.identifications?.[0]?.taxa?.scientific_name;
    if (!name) continue;
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name]) => name);
}
