import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { lookupTaxonId } from '../../src/lib/taxon-lookup';

function fakeClient(reply: { data: unknown; error: { code?: string; message: string } | null }) {
  const calls: unknown[][] = [];
  const chain = {
    select: (c: string) => { calls.push(['select', c]); return chain; },
    eq: (c: string, v: string) => { calls.push(['eq', c, v]); return chain; },
    limit: (n: number) => { calls.push(['limit', n]); return chain; },
    maybeSingle: async () => reply,
  };
  const client = { from: (t: string) => { calls.push(['from', t]); return chain; } };
  return { client: client as unknown as SupabaseClient, calls };
}

describe('lookupTaxonId', () => {
  it('matches the name exactly, as the identification triggers do', async () => {
    const { client, calls } = fakeClient({ data: { id: 't1' }, error: null });
    await expect(lookupTaxonId(client, 'Ara macao')).resolves.toBe('t1');
    expect(calls).toContainEqual(['from', 'taxa']);
    expect(calls).toContainEqual(['eq', 'scientific_name', 'Ara macao']);
  });

  it('returns null for a name that is not in taxa', async () => {
    const { client } = fakeClient({ data: null, error: null });
    await expect(lookupTaxonId(client, 'Nomen novum')).resolves.toBeNull();
  });

  it('returns null without a query for an empty name', async () => {
    const { client, calls } = fakeClient({ data: null, error: null });
    await expect(lookupTaxonId(client, '')).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it('throws when the lookup stalls, instead of hanging the sync', async () => {
    const chain = {
      select: () => chain, eq: () => chain, limit: () => chain,
      maybeSingle: () => new Promise(() => { /* never settles */ }),
    };
    const client = { from: () => chain } as unknown as SupabaseClient;
    await expect(lookupTaxonId(client, 'Ara macao', { timeoutMs: 5 })).rejects.toThrow('taxon lookup timed out after 5 ms');
  });

  it('throws when the lookup fails, so the sync is retried', async () => {
    const { client } = fakeClient({ data: null, error: { code: '57014', message: 'timeout' } });
    await expect(lookupTaxonId(client, 'Ara macao')).rejects.toThrow('taxon lookup failed (57014): timeout');
  });
});

// Every writer that creates observations for a user sends the taxon with
// the row, so the taxon's location level applies from the first write.
describe('observation writers carry primary_taxon_id', () => {
  it.each([
    ['src/lib/sync.ts', /lookupTaxonId\(supabase, clientId\.scientificName\)[\s\S]*primary_taxon_id: primaryTaxonId[\s\S]*saveOwnObservation\(/],
    ['supabase/functions/api/index.ts', /lookupTaxonId\(supabase, body\.scientific_name\)[\s\S]*primary_taxon_id: primaryTaxonId[\s\S]*from\('identifications'\)/],
    ['supabase/functions/mcp/index.ts', /lookupTaxonId\(ctx\.supabase, args\.scientific_name\)[\s\S]*primary_taxon_id: primaryTaxonId[\s\S]*from\('identifications'\)/],
  ])('%s', (file, pattern) => {
    expect(readFileSync(file, 'utf8')).toMatch(pattern);
  });

  it('the admin obscure action sets the requested level too', () => {
    expect(readFileSync('supabase/functions/admin/handlers/observation-obscure.ts', 'utf8'))
      .toMatch(/update\(\{ obscure_level: payload\.obscure_level, obscure_level_requested: payload\.obscure_level \}\)/);
  });
});
