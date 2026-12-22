import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * The taxa row id for a scientific name, matched exactly as the server's
 * identification triggers match it. Null when the name is not in taxa (it
 * then has no level to apply). Throws when the lookup fails or takes longer
 * than `timeoutMs` (a stalled fetch would otherwise hang the sync, #618),
 * so the caller retries instead of writing an observation without its
 * taxon's level.
 */
export async function lookupTaxonId(
  supabase: SupabaseClient,
  scientificName: string,
  { timeoutMs = 8_000 }: { timeoutMs?: number } = {},
): Promise<string | null> {
  if (!scientificName) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`taxon lookup timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    const { data, error } = await Promise.race([
      supabase.from('taxa').select('id').eq('scientific_name', scientificName).limit(1).maybeSingle(),
      timeout,
    ]);
    if (error) throw new Error(`taxon lookup failed (${error.code ?? 'no code'}): ${error.message}`);
    return (data as { id?: string } | null)?.id ?? null;
  } finally {
    clearTimeout(timer);
  }
}
