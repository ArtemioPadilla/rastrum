// The taxa row id for a scientific name, matched exactly as the
// identification triggers match it, so a new observation can carry its
// taxon (and the taxon's location level) from the first write. Null when
// the name is not in taxa; throws when the lookup itself fails, so the
// caller does not write the observation without its level.

type TaxaQuery = {
  from(table: 'taxa'): {
    select(cols: 'id'): {
      eq(col: 'scientific_name', v: string): {
        limit(n: number): {
          maybeSingle(): PromiseLike<{ data: { id?: string } | null; error: { message: string } | null }>;
        };
      };
    };
  };
};

export async function lookupTaxonId(db: unknown, scientificName: unknown): Promise<string | null> {
  if (typeof scientificName !== 'string' || scientificName === '') return null;
  const { data, error } = await (db as TaxaQuery)
    .from('taxa')
    .select('id')
    .eq('scientific_name', scientificName)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`taxon lookup failed: ${error.message}`);
  return data?.id ?? null;
}
