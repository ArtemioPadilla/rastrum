/**
 * Where the moderator flag queue links a reported target. Observations use
 * the one shared address, /share/obs/?id= (it sends English readers on by
 * itself); public profiles only exist under a locale, /{en,es}/u/.
 */
export type ReportTargetRef =
  | { type: 'observation'; observationId: string }
  | { type: 'user'; username: string };

export function reportTargetHref(ref: ReportTargetRef, lang: 'en' | 'es'): string {
  if (ref.type === 'observation') return `/share/obs/?id=${encodeURIComponent(ref.observationId)}`;
  return `/${lang}/u/?username=${encodeURIComponent(ref.username)}`;
}
