import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { lookupTaxonId } from './taxon-lookup.ts';

function fakeDb(reply: { data: { id?: string } | null; error: { message: string } | null }) {
  const seen: string[] = [];
  const chain = {
    select: (_c: string) => chain,
    eq: (_c: string, v: string) => { seen.push(v); return chain; },
    limit: (_n: number) => chain,
    maybeSingle: () => Promise.resolve(reply),
  };
  return { db: { from: (_t: string) => chain }, seen };
}

Deno.test('lookupTaxonId: exact name → id', async () => {
  const { db, seen } = fakeDb({ data: { id: 't1' }, error: null });
  assertEquals(await lookupTaxonId(db, 'Ara macao'), 't1');
  assertEquals(seen, ['Ara macao']);
});

Deno.test('lookupTaxonId: unknown name → null', async () => {
  const { db } = fakeDb({ data: null, error: null });
  assertEquals(await lookupTaxonId(db, 'Nomen novum'), null);
});

Deno.test('lookupTaxonId: no name → null without a query', async () => {
  const { db, seen } = fakeDb({ data: null, error: null });
  assertEquals(await lookupTaxonId(db, undefined), null);
  assertEquals(seen, []);
});

Deno.test('lookupTaxonId: lookup error → throws', async () => {
  const { db } = fakeDb({ data: null, error: { message: 'timeout' } });
  await assertRejects(() => lookupTaxonId(db, 'Ara macao'), Error, 'taxon lookup failed: timeout');
});
