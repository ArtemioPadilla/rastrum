/**
 * The admin audit snapshot rules (supabase/functions/admin/_shared/snapshot.ts):
 * "no row" is not a failed read, a failed before read throws, and a failed
 * after read becomes an explicit marker instead of a null.
 */
import { describe, it, expect } from 'vitest';
import { afterSnapshot, assertBeforeRead, readFailed } from '../../supabase/functions/admin/_shared/snapshot';

const failure = { code: 'XX000', message: 'boom' };
// What PostgREST answers .single() with no row, and with more than one.
const noRow = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 0 rows' };
const manyRows = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 2 rows' };

describe('admin audit snapshots', () => {
  it('"no row" is not a failed read', () => {
    expect(readFailed(null)).toBe(false);
    expect(readFailed(noRow)).toBe(false);
    expect(readFailed(failure)).toBe(true);
  });

  it('more than one row is a failed read, not "nothing there"', () => {
    expect(readFailed(manyRows)).toBe(true);
    expect(() => assertBeforeRead('role.revoke', manyRows)).toThrow('role.revoke: could not read the target (PGRST116)');
    expect(afterSnapshot(null, manyRows)).toEqual({ snapshot_unavailable: true, code: 'PGRST116' });
  });

  it('a failed before read throws, naming the op and the code only', () => {
    expect(() => assertBeforeRead('comment.hide', failure)).toThrow('comment.hide: could not read the target (XX000)');
    expect(() => assertBeforeRead('comment.hide', noRow)).not.toThrow();
    expect(() => assertBeforeRead('comment.hide', null)).not.toThrow();
  });

  it('a failed after read is marked, a successful one is the row', () => {
    expect(afterSnapshot({ id: 1 }, null)).toEqual({ id: 1 });
    expect(afterSnapshot(null, noRow)).toBeNull();
    expect(afterSnapshot(null, failure)).toEqual({ snapshot_unavailable: true, code: 'XX000' });
  });
});
