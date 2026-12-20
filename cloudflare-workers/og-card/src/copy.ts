import type { CardData } from './observation';

export type Lang = 'en' | 'es';

export function pickLang(url: URL, acceptLanguage: string | null): Lang {
  const q = url.searchParams.get('lang');
  if (q === 'en' || q === 'es') return q;
  if (acceptLanguage && /^\s*en\b/i.test(acceptLanguage)) return 'en';
  return 'es';
}

const MONTHS: Record<Lang, string[]> = {
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  es: ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'],
};

// UTC on purpose: deterministic regardless of where the Worker runs.
export function formatDate(iso: string | null, lang: Lang): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const m = MONTHS[lang][d.getUTCMonth()];
  return lang === 'en'
    ? `${m} ${d.getUTCDate()}, ${d.getUTCFullYear()}`
    : `${d.getUTCDate()} ${m} ${d.getUTCFullYear()}`;
}

export const COPY = {
  en: {
    tagline: 'biodiversity observation',
    unidentified: 'Unidentified organism',
    observedBy: (n: string) => `Observed by ${n}`,
    anonymous: 'Observed by a Rastrum naturalist',
    sensitive: 'Sensitive species · location coarsened',
    siteTitle: 'Rastrum — biodiversity observations',
    siteDescription: 'Open biodiversity observations from Latin America.',
    open: 'Open in Rastrum',
    description: (d: CardData, date: string | null) =>
      [
        date ? `Observed ${date}` : 'Observation',
        d.region ? `in ${d.region}` : '',
      ]
        .filter(Boolean)
        .join(' ') + ' — Rastrum biodiversity observation.',
  },
  es: {
    tagline: 'observación de biodiversidad',
    unidentified: 'Organismo sin identificar',
    observedBy: (n: string) => `Observado por ${n}`,
    anonymous: 'Observado por un naturalista de Rastrum',
    sensitive: 'Especie sensible · ubicación generalizada',
    siteTitle: 'Rastrum — observaciones de biodiversidad',
    siteDescription: 'Observaciones abiertas de biodiversidad de América Latina.',
    open: 'Abrir en Rastrum',
    description: (d: CardData, date: string | null) =>
      [
        date ? `Observado el ${date}` : 'Observación',
        d.region ? `en ${d.region}` : '',
      ]
        .filter(Boolean)
        .join(' ') + ' — observación de biodiversidad en Rastrum.',
  },
} as const;
