import { describe, it, expect, vi, afterEach } from 'vitest';
import { oneAtATime } from '../../src/lib/one-at-a-time';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('oneAtATime', () => {
  it('starts a call only after the previous one has settled', async () => {
    const gates = [deferred<string>(), deferred<string>()];
    let started = 0;
    const run = oneAtATime(() => gates[started++].promise);
    const a = run();
    const b = run();
    await Promise.resolve();
    expect(started).toBe(1);
    gates[0].resolve('a');
    expect(await a).toBe('a');
    await Promise.resolve();
    expect(started).toBe(2);
    gates[1].resolve('b');
    expect(await b).toBe('b');
  });

  it('a call that fails does not stop the next one', async () => {
    let n = 0;
    const run = oneAtATime(async () => { if (n++ === 0) throw new Error('first'); return 'second'; });
    const a = run();
    const b = run();
    await expect(a).rejects.toThrow('first');
    await expect(b).resolves.toBe('second');
  });
});

describe('syncOutbox without Web Locks', () => {
  afterEach(() => { vi.doUnmock('../../src/lib/supabase'); vi.resetModules(); });

  it('two flushes started together run one after the other', async () => {
    vi.resetModules();
    let running = 0;
    let most = 0;
    vi.doMock('../../src/lib/supabase', () => ({
      getSupabase: () => ({}),
      getCachedUser: async () => null,
      getCachedSession: async () => {
        running++;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return null;
      },
    }));
    expect((navigator as Navigator & { locks?: unknown }).locks ?? null).toBeNull();
    const { syncOutbox } = await import('../../src/lib/sync');
    const [a, b] = await Promise.all([syncOutbox(), syncOutbox()]);
    expect(a.last_error).toBe('no_session');
    expect(b.last_error).toBe('no_session');
    expect(most).toBe(1);
  });
});
