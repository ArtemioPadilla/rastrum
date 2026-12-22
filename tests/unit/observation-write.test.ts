import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { saveOwnObservation } from '../../src/lib/observation-write';

type Reply = { data?: unknown; error: { code?: string; message: string } | null };

function fakeClient(insertReply: Reply, updateReply: Reply = { data: [{ id: 'o1' }], error: null }) {
  const calls: Array<{ op: string; arg: unknown }> = [];
  const client = {
    from(table: string) {
      calls.push({ op: 'from', arg: table });
      return {
        insert: async (row: unknown) => { calls.push({ op: 'insert', arg: row }); return insertReply; },
        update: (row: unknown) => {
          calls.push({ op: 'update', arg: row });
          return {
            eq: (col: string, v: unknown) => {
              calls.push({ op: 'eq', arg: [col, v] });
              return { select: async (cols: string) => { calls.push({ op: 'select', arg: cols }); return updateReply; } };
            },
          };
        },
      };
    },
  };
  return { client: client as unknown as SupabaseClient, calls };
}

const row = { id: 'o1', observer_id: 'u1', location: 'SRID=4326;POINT(0 0)' };

describe('saveOwnObservation', () => {
  it('inserts, and stops there when the insert works', async () => {
    const { client, calls } = fakeClient({ error: null });
    await saveOwnObservation(client, row);
    expect(calls.map((c) => c.op)).toEqual(['from', 'insert']);
  });

  it('updates by id when an earlier attempt already created the row', async () => {
    const { client, calls } = fakeClient({ error: { code: '23505', message: 'duplicate key' } });
    await saveOwnObservation(client, row);
    expect(calls.find((c) => c.op === 'update')?.arg).toEqual({ observer_id: 'u1', location: row.location });
    expect(calls.find((c) => c.op === 'eq')?.arg).toEqual(['id', 'o1']);
    // Only `id` is read back: selecting `location` is refused.
    expect(calls.find((c) => c.op === 'select')?.arg).toBe('id');
  });

  it('keeps insertOnly columns out of the retry update', async () => {
    const { client, calls } = fakeClient({ error: { code: '23505', message: 'duplicate key' } });
    await saveOwnObservation(client, { ...row, primary_taxon_id: 't1' }, { insertOnly: ['primary_taxon_id'] });
    expect(calls.find((c) => c.op === 'insert')?.arg).toMatchObject({ primary_taxon_id: 't1' });
    expect(calls.find((c) => c.op === 'update')?.arg).toEqual({ observer_id: 'u1', location: row.location });
  });

  it('fails when the update matches no row the user may write', async () => {
    const { client } = fakeClient({ error: { code: '23505', message: 'duplicate key' } }, { data: [], error: null });
    await expect(saveOwnObservation(client, row)).rejects.toThrow(/matched no row/);
  });

  it('reports a readable Error for any other failure, without updating', async () => {
    const { client, calls } = fakeClient({ error: { code: '42501', message: 'permission denied for table observations' } });
    await expect(saveOwnObservation(client, row)).rejects.toThrow('observation insert failed (42501): permission denied');
    expect(calls.some((c) => c.op === 'update')).toBe(false);
  });
});

describe('observations are never upserted from the client', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|astro)$/.test(p) ? [p] : [];
  });

  it('no .from(\'observations\') chain in src/ calls .upsert(', () => {
    const bad = files(join(process.cwd(), 'src')).filter((p) =>
      /from\(\s*['"]observations['"]\s*\)\s*\.upsert\(/.test(readFileSync(p, 'utf8')));
    expect(bad).toEqual([]);
  });
});
