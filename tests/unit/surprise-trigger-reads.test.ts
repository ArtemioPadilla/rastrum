// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A surprise is never built from a read that failed: any failed read of
// the observation, its taxon or its rarity means no surprise at all.

type Result = { data: unknown; error: unknown };
const results: Record<string, Result> = {};
const rpcCalls: string[] = [];

function builder(table: string) {
  const b: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'order', 'limit']) b[m] = () => b;
  b.maybeSingle = async () => results[table] ?? { data: null, error: null };
  return b;
}

vi.mock('../../src/lib/supabase', () => ({
  getSupabase: () => ({
    from: (t: string) => builder(t),
    rpc: async (fn: string) => {
      rpcCalls.push(fn);
      // Active observers today: a surprise exists even without rarity data.
      return { data: fn === 'record_surprise_event' ? 1 : fn === 'community_active_observers_today' ? 12 : 0, error: null };
    },
  }),
}));
vi.mock('../../src/lib/my-profile', () => ({
  getMyProfile: async () => ({ surprises_opt_in: true, preferred_lang: 'en', region_primary: 'Oaxaca', country_code: 'MX' }),
}));

const ERR = { code: 'XX000', message: 'db down' };

// Node's own localStorage shadows happy-dom's: a Map-backed one, fresh per
// test, so one test's surprise (and its daily cap) never stops the next.
let store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  },
});

beforeEach(() => {
  rpcCalls.length = 0;
  for (const k of Object.keys(results)) delete results[k];
  store = new Map();
  results.observations = { data: { id: 'o1', primary_taxon_id: 't1' }, error: null };
  results.taxa = { data: { scientific_name: 'Quercus rugosa', common_name_es: 'encino', common_name_en: 'oak' }, error: null };
  results.taxon_rarity = { data: { bucket: 'rare' }, error: null };
});

describe('maybeShowSurpriseAfterSync', () => {
  it('records a surprise when every read worked', async () => {
    const { maybeShowSurpriseAfterSync } = await import('../../src/lib/surprise-trigger');
    await maybeShowSurpriseAfterSync('o1');
    expect(rpcCalls).toContain('record_surprise_event');
  });

  it.each(['observations', 'taxa', 'taxon_rarity'])('a failed %s read means no surprise', async (table) => {
    results[table] = { data: null, error: ERR };
    const { maybeShowSurpriseAfterSync } = await import('../../src/lib/surprise-trigger');
    await maybeShowSurpriseAfterSync('o1');
    expect(rpcCalls).not.toContain('record_surprise_event');
  });
});
