import { describe, it, expect } from 'vitest';
import { daysBetween, loadMyLocalDay } from '../../src/lib/local-day';

const client = (rpc: () => Promise<unknown>) => ({ rpc }) as never;

describe('loadMyLocalDay', () => {
  it("returns the member's day as my_local_day() answers it", async () => {
    expect(await loadMyLocalDay(client(() => Promise.resolve({ data: '2026-12-21', error: null })))).toBe('2026-12-21');
  });
  it('an error, nothing or something else is null, never a guess', async () => {
    expect(await loadMyLocalDay(client(() => Promise.resolve({ data: null, error: { message: 'x' } })))).toBeNull();
    expect(await loadMyLocalDay(client(() => Promise.resolve({ data: null, error: null })))).toBeNull();
    expect(await loadMyLocalDay(client(() => Promise.resolve({ data: '21/12/2026', error: null })))).toBeNull();
    expect(await loadMyLocalDay(client(() => Promise.reject(new Error('offline'))))).toBeNull();
  });
});

describe('daysBetween', () => {
  it('counts calendar days, across months and a year', () => {
    expect(daysBetween('2026-12-21', '2026-12-21')).toBe(0);
    expect(daysBetween('2026-12-20', '2026-12-21')).toBe(1);
    expect(daysBetween('2026-02-28', '2026-03-01')).toBe(1);
    expect(daysBetween('2026-12-31', '2027-01-02')).toBe(2);
  });
  it('anything that is not a calendar day is null', () => {
    expect(daysBetween('2026-12-21T00:00:00Z', '2026-12-22')).toBeNull();
    expect(daysBetween('', '2026-12-22')).toBeNull();
  });
});
