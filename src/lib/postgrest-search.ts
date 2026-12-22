/**
 * A PostgREST `.or()` filter that searches the given columns for `term`.
 * The term is pasted into the filter string, so the characters that give
 * that string its structure (commas, parentheses, quotes, backslashes) and
 * the wildcards are taken out: what someone types can only ever be text to
 * match, never more filter. Null when nothing is left to search for.
 */
export function ilikeAny(columns: readonly string[], term: string): string | null {
  const safe = term.replace(/[,()"'\\*%]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!safe) return null;
  return columns.map((c) => `${c}.ilike.%${safe}%`).join(',');
}
