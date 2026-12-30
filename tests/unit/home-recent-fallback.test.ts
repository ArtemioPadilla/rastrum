import { describe, it, expect } from 'vitest';
import { loadRecent } from '../../src/lib/home-loaders';

function chain(result: { data: unknown[] | null; error: unknown }) {
  const builder: Record<string, unknown> = {};
  const fn = () => builder;
  builder.eq = fn; builder.in = fn; builder.order = fn; builder.limit = () => Promise.resolve(result);
  return builder;
}

const IDS3 = { data: [{ id: '1' }, { id: '2' }, { id: '3' }], error: null };

function makeClient(localRows: unknown[], globalRows: unknown[], ids: { data: unknown[] | null; error: unknown } = IDS3) {
  let call = 0;
  return {
    rpc: (fn: string, args: unknown) => {
      expect(fn).toBe('recent_observation_ids_in_country');
      expect(args).toEqual({ p_country: 'MX', p_limit: 3 });
      return Promise.resolve(ids);
    },
    from: () => ({
      select: () => {
        call += 1;
        return chain({ data: call === 1 ? localRows : globalRows, error: null });
      },
    }),
  } as never;
}

describe('loadRecent fallback', () => {
  it('uses local scope when local returns 3 rows', async () => {
    const c = makeClient(
      [{ id: '1', observed_at: 'x', state_province: null, identifications: null, media_files: [] },
       { id: '2', observed_at: 'x', state_province: null, identifications: null, media_files: [] },
       { id: '3', observed_at: 'x', state_province: null, identifications: null, media_files: [] }],
      [],
    );
    const r = await loadRecent(c, 'en', 'MX');
    expect(r.usedLocalScope).toBe(true);
    expect(r.rows).toHaveLength(3);
  });

  it('falls back to global when local returns < 3 rows', async () => {
    const c = makeClient(
      [{ id: '1', observed_at: 'x', state_province: null, identifications: null, media_files: [] }],
      [{ id: 'g1', observed_at: 'x', state_province: null, identifications: null, media_files: [] },
       { id: 'g2', observed_at: 'x', state_province: null, identifications: null, media_files: [] },
       { id: 'g3', observed_at: 'x', state_province: null, identifications: null, media_files: [] }],
    );
    const r = await loadRecent(c, 'en', 'MX');
    expect(r.usedLocalScope).toBe(false);
    expect(r.rows.map(x => x.id)).toEqual(['g1', 'g2', 'g3']);
  });

  it('skips local query when country is null', async () => {
    // Country=null means only the global query fires; the mock's first
    // call must therefore return global rows.
    const single = {
      from: () => ({
        select: () => chain({ data: [
          { id: 'g1', observed_at: 'x', state_province: null, identifications: null, media_files: [] },
        ], error: null }),
      }),
    } as never;
    const r = await loadRecent(single, 'en', null);
    expect(r.usedLocalScope).toBe(false);
    expect(r.rows.map(x => x.id)).toEqual(['g1']);
  });

  it('throws when the read fails, so the strip can say so instead of "nothing yet"', async () => {
    const failing = {
      from: () => ({ select: () => chain({ data: null, error: { code: 'XX000', message: 'down' } }) }),
    } as never;
    await expect(loadRecent(failing, 'en', null)).rejects.toMatchObject({ code: 'XX000' });
  });

  it('fewer than 3 ids in the country: only the global read', async () => {
    const c = makeClient(
      [{ id: 'g1', observed_at: 'x', state_province: null, identifications: null, media_files: [] }],
      [],
      { data: [{ id: '1' }], error: null },
    );
    const r = await loadRecent(c, 'en', 'MX');
    expect(r.usedLocalScope).toBe(false);
    expect(r.rows.map((x) => x.id)).toEqual(['g1']);
  });

  it('a failed id read falls back to the global strip', async () => {
    const c = makeClient(
      [{ id: 'g1', observed_at: 'x', state_province: null, identifications: null, media_files: [] }],
      [],
      { data: null, error: { code: 'XX000' } },
    );
    const r = await loadRecent(c, 'en', 'MX');
    expect(r.usedLocalScope).toBe(false);
    expect(r.rows.map((x) => x.id)).toEqual(['g1']);
  });

  it('a failed local read still falls back to the global strip', async () => {
    let call = 0;
    const c = {
      rpc: () => Promise.resolve(IDS3),
      from: () => ({
        select: () => {
          call += 1;
          return call === 1
            ? chain({ data: null, error: { code: 'XX000' } })
            : chain({ data: [{ id: 'g1', observed_at: 'x', state_province: null, identifications: null, media_files: [] }], error: null });
        },
      }),
    } as never;
    const r = await loadRecent(c, 'en', 'MX');
    expect(r.rows.map((x) => x.id)).toEqual(['g1']);
  });
});
