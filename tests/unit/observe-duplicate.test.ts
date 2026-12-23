import { describe, it, expect, vi } from 'vitest';
import { findNearRepeat, MAX_COMPARED, NEAR_REPEAT_BITS, type StoredPhoto } from '../../src/lib/observe-duplicate';

const photo = (id: string, createdAt: string): StoredPhoto => ({ id, createdAt, load: async () => new File([], id) });
const A = 'ffffffffffffffff';
const nearA = 'fffffffffffffff0'; // 4 bits differ
const farA = '0000000000000000';

describe('findNearRepeat', () => {
  it('finds the newest near-repeat and stops there', async () => {
    const stored = [photo('old', '2026-12-20T10:00:00Z'), photo('new', '2026-12-22T10:00:00Z'), photo('mid', '2026-12-21T10:00:00Z')];
    const hashes: Record<string, string> = { old: nearA, new: nearA, mid: farA };
    const hashOf = vi.fn(async (p: StoredPhoto) => hashes[p.id]);
    const hit = await findNearRepeat(A, stored, hashOf);
    expect(hit?.id).toBe('new');
    expect(hashOf).toHaveBeenCalledTimes(1);
  });

  it('says nothing for a different photo', async () => {
    expect(await findNearRepeat(A, [photo('x', '2026-12-22T10:00:00Z')], async () => farA)).toBeNull();
  });

  it(`treats ${NEAR_REPEAT_BITS} differing bits as different`, async () => {
    expect(await findNearRepeat(A, [photo('x', '2026-12-22T10:00:00Z')], async () => 'ffffffffffffffe0')).toBeNull();
  });

  it(`compares at most ${MAX_COMPARED} photos, newest first, so a slow phone does not stall`, async () => {
    const stored = Array.from({ length: MAX_COMPARED + 10 }, (_, i) => photo(`p${i}`, new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString()));
    const hashOf = vi.fn(async (_p: StoredPhoto) => farA);
    await findNearRepeat(A, stored, hashOf);
    expect(hashOf).toHaveBeenCalledTimes(MAX_COMPARED);
    expect(hashOf.mock.calls[0]?.[0].id).toBe(`p${MAX_COMPARED + 9}`);
  });

  it('skips a photo whose hash cannot be read', async () => {
    const stored = [photo('bad', '2026-12-22T10:00:00Z'), photo('ok', '2026-12-21T10:00:00Z')];
    const hit = await findNearRepeat(A, stored, async (p) => { if (p.id === 'bad') throw new Error('x'); return nearA; });
    expect(hit?.id).toBe('ok');
  });
});
