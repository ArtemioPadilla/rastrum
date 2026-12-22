// Which NOM-059 list is in force on a day, for text built into pages. The
// same dates as public.nom059_sources (supabase-schema.sql): the 2019 list
// until 2027-06-18, NOM-059-SEMARNAT-2026 from 2027-06-19 (Transitorio
// PRIMERO). Names are in i18n under nom059_lists.<id>. Pages say which list
// is in force on the day they are built; nothing announces a list early.
export type Nom059ListId = '2019' | '2026';

export interface Nom059List {
  id: Nom059ListId;
  /** public.nom059_sources.source */
  source: string;
  csv: string;
  from: string | null;
  until: string | null;
}

export const NOM059_LISTS: readonly Nom059List[] = [
  { id: '2019', source: 'dof-2019-11-14', csv: 'docs/specs/infra/reference/nom059-anexo-iii-2019.csv', from: null, until: '2027-06-18' },
  { id: '2026', source: 'dof-2026-12-21', csv: 'docs/specs/infra/reference/nom059-2026.csv', from: '2027-06-19', until: null },
];

/** The day in Mexico City (YYYY-MM-DD), the day the lists' dates refer to. */
export function mexicoDay(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now);
}

export function nom059ListInForce(day: string = mexicoDay()): Nom059List {
  const list = NOM059_LISTS.find((l) => (l.from === null || l.from <= day) && (l.until === null || l.until >= day));
  if (!list) throw new Error(`no NOM-059 list in force on ${day}`);
  return list;
}
