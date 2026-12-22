import { describe, it, expect } from 'vitest';
import { runAllChecks, checkCronSilence } from '../../src/lib/console-alerts';

const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString().replace('Z', '+00:00');
const stale = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

function rpcReturning(data: unknown, error: unknown = null) {
  return { rpc: (_fn: string, _args: unknown) => Promise.resolve({ data, error }) };
}

describe('console-alerts', () => {
  it('returns empty array when all checks pass', async () => {
    const mockSupabase = {
      from: () => ({
        select: () => ({
          gte: () => ({ eq: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }), limit: () => Promise.resolve({ data: [], error: null }) }),
          is: () => ({ gte: () => Promise.resolve({ count: 0, error: null }) }),
          limit: () => Promise.resolve({ data: [], error: null }),
        }),
      }),
      ...rpcReturning([
        { jobname: 'streaks-nightly', last_run_at: recent, last_status: 'succeeded' },
        { jobname: 'badges-nightly', last_run_at: recent, last_status: 'succeeded' },
      ]),
    };
    const alerts = await runAllChecks(mockSupabase as never);
    expect(alerts).toEqual([]);
  });
});

describe('checkCronSilence (pg_cron run history, not admin_audit)', () => {
  it('names a nightly job with no recent successful run', async () => {
    const alert = await checkCronSilence(rpcReturning([
      { jobname: 'streaks-nightly', last_run_at: stale, last_status: 'succeeded' },
      { jobname: 'badges-nightly', last_run_at: recent, last_status: 'succeeded' },
    ]))();
    expect(alert?.id).toBe('cron-silence');
    expect(alert?.detail).toContain('streaks-nightly');
    expect(alert?.detail).not.toContain('badges-nightly');
  });

  it('a recent failed run is not a successful one', async () => {
    const alert = await checkCronSilence(rpcReturning([
      { jobname: 'streaks-nightly', last_run_at: recent, last_status: 'failed' },
      { jobname: 'badges-nightly', last_run_at: recent, last_status: 'succeeded' },
    ]))();
    expect(alert?.detail).toContain('streaks-nightly');
  });

  it('a job missing from the history is silent', async () => {
    const alert = await checkCronSilence(rpcReturning([
      { jobname: 'badges-nightly', last_run_at: recent, last_status: 'succeeded' },
    ]))();
    expect(alert?.detail).toContain('streaks-nightly');
  });

  it('no alert when the history cannot be read (not an admin)', async () => {
    expect(await checkCronSilence(rpcReturning(null, { message: 'requires admin role' }))()).toBeNull();
  });
});
