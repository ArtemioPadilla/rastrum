/**
 * PGRST116 means "no row" only when PostgREST says 0 rows; more than one row
 * is a failed read (supabase/functions/_shared/no-row.ts).
 */
import { describe, it, expect } from 'vitest';
import { isNoRow } from '../../supabase/functions/_shared/no-row';

const message = 'JSON object requested, multiple (or no) rows returned';

describe('isNoRow', () => {
  it.each([
    [{ code: 'PGRST116', message, details: 'The result contains 0 rows' }, true],
    [{ code: 'PGRST116', message, details: 'The result contains 2 rows' }, false],
    [{ code: 'PGRST116', message: 'The result contains 0 rows' }, true],
    [{ code: 'XX000', message: 'boom' }, false],
    [null, false],
  ])('%j → %s', (error, expected) => {
    expect(isNoRow(error)).toBe(expected);
  });
});
