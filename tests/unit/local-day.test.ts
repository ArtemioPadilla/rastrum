import { describe, it, expect } from 'vitest';
import { daysBetween, loadMyDayCounts, loadMyLocalDay, observedOn, observedOnMyDay } from '../../src/lib/local-day';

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

describe("the member's own days (my_calendar_buckets)", () => {
  const rpcBy = (answers: Record<string, unknown>) => ({
    rpc: (fn: string) => Promise.resolve({ data: answers[fn] ?? null, error: null }),
  }) as never;

  it('reads the counts, dropping anything that is not a day and a number', async () => {
    const c = rpcBy({ my_calendar_buckets: [
      { bucket_date: '2026-12-21', daily_count: 2 },
      { bucket_date: 'garbage', daily_count: 1 },
      { bucket_date: '2026-12-22', daily_count: Number.NaN },
    ] });
    expect(await loadMyDayCounts(c, 2)).toEqual([{ bucket_date: '2026-12-21', daily_count: 2 }]);
    expect(await loadMyDayCounts(client(() => Promise.resolve({ data: null, error: { message: 'x' } })), 2)).toBeNull();
  });

  it('done today is the member\'s day, not UTC: 19:00 in Mexico counts for that evening', async () => {
    // At 01:00 UTC on the 22nd it is still the 21st in Mexico City; the
    // server says so (my_local_day) and counts the observation on the 21st.
    const c = rpcBy({
      my_local_day: '2026-12-21',
      my_calendar_buckets: [{ bucket_date: '2026-12-21', daily_count: 1 }],
    });
    expect(await observedOnMyDay(c)).toBe(true);
    // The member's next day, before observing: not done yet.
    expect(observedOn([{ bucket_date: '2026-12-21', daily_count: 1 }], '2026-12-22')).toBe(false);
  });

  it('unknown stays unknown, never shown as done', async () => {
    expect(observedOn(null, '2026-12-21')).toBeNull();
    expect(observedOn([], null)).toBeNull();
    expect(await observedOnMyDay(rpcBy({ my_local_day: '2026-12-21' }))).toBeNull();
  });
});
