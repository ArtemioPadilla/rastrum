import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/lib/supabase', () => ({ getSupabase: vi.fn() }));
vi.mock('../../src/lib/upload', () => ({ uploadMedia: vi.fn(), resizeImage: vi.fn(), r2Enabled: vi.fn(() => false) }));
vi.mock('../../src/lib/db', () => ({ getDB: vi.fn() }));

const { idRetryBackoffMs, idRetryDue } = await import('../../src/lib/sync');

// Backoff used by processIdQueue (#588): min(60_000 * 2^attempts, 86_400_000).
describe('idQueue retry backoff (#588)', () => {
  it('first retry waits 60s', () => {
    expect(idRetryBackoffMs(0)).toBe(60_000);
  });
  it('second retry waits 120s', () => {
    expect(idRetryBackoffMs(1)).toBe(120_000);
  });
  it('fifth retry waits 32 min', () => {
    expect(idRetryBackoffMs(5)).toBe(60_000 * 32);
  });
  it('caps at 1 day', () => {
    expect(idRetryBackoffMs(20)).toBe(86_400_000);
  });

  const now = Date.parse('2026-06-01T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it('skips a retry still inside its backoff window', () => {
    expect(idRetryDue(0, ago(30_000), now)).toBe(false);
    expect(idRetryDue(1, ago(119_000), now)).toBe(false);
  });
  it('allows a retry once the window has elapsed', () => {
    expect(idRetryDue(0, ago(60_000), now)).toBe(true);
    expect(idRetryDue(1, ago(120_000), now)).toBe(true);
  });
  it('retries a row that was never attempted', () => {
    expect(idRetryDue(0, undefined, now)).toBe(true);
  });
});
