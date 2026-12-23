/**
 * `/observe/?species=Panthera onca&name=Jaguar`: the species page the person
 * came from. It is only a suggestion: the observe page asks before saving it
 * as their identification, because the photo they take may show something else.
 */
export interface SuggestedSpecies { scientificName: string; commonName: string | null }

// A genus alone, a species, or below it with its rank (var. / subsp. / f.).
const SCIENTIFIC = /^\p{Lu}[\p{Ll}-]+(?: (?:(?:var|subsp|ssp|f)\. )?(?:× ?)?[\p{Ll}-]+){0,3}$/u;
const COMMON = /^[\p{L}\p{M}][\p{L}\p{M}' ’-]{1,59}$/u;

export function parseSuggestedSpecies(search: string): SuggestedSpecies | null {
  const params = new URLSearchParams(search);
  const scientificName = (params.get('species') ?? '').trim();
  if (scientificName.length > 80 || !SCIENTIFIC.test(scientificName)) return null;
  const name = (params.get('name') ?? '').trim();
  return { scientificName, commonName: COMMON.test(name) ? name : null };
}

/** The same URL without the suggestion, for when the person removes it. */
export function withoutSuggestedSpecies(href: string): string {
  const url = new URL(href);
  url.searchParams.delete('species');
  url.searchParams.delete('name');
  return url.toString();
}
