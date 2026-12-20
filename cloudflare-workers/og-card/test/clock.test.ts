import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { handleFetch, type Env } from '../src/index';
import { CLOCK_JOBS, dispatchDue, isDue, REPO, stateKey, type JobState } from '../src/clock';
import { MemoryKV, mockFetch } from './helpers';

const T0 = Date.parse('2026-12-20T00:00:00Z');
const MIN = 60_000;
const TOKEN = 'github_pat_TESTTOKEN';

function ok() {
  return mockFetch(() => new Response(null, { status: 204 }));
}

afterEach(() => vi.restoreAllMocks());

describe('external clock', () => {
  it('dispatches only the fixed allowlist, on main, with the token', async () => {
    const kv = new MemoryKV();
    const f = ok();
    const res = await dispatchDue({ GITHUB_DISPATCH_TOKEN: TOKEN, CLOCK: kv }, T0, f);
    expect(res.map((r) => r.workflow)).toEqual(['ops-heartbeat.yml', 'ops-alert.yml', 'keepalive.yml']);
    expect(f).toHaveBeenCalledTimes(3);
    for (const [url, init] of f.mock.calls as [string, RequestInit][]) {
      expect(url).toMatch(new RegExp(`^https://api\\.github\\.com/repos/${REPO}/actions/workflows/(ops-heartbeat|ops-alert|keepalive)\\.yml/dispatches$`));
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({ ref: 'main' });
      expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    }
  });

  it('keeps each cadence: heartbeat/reconcile every 6 h, keepalive weekly', async () => {
    const kv = new MemoryKV();
    const env = { GITHUB_DISPATCH_TOKEN: TOKEN, CLOCK: kv };
    const counts = new Map<string, number>();
    const f = mockFetch((url) => {
      const wf = url.split('/workflows/')[1].split('/')[0];
      counts.set(wf, (counts.get(wf) ?? 0) + 1);
      return new Response(null, { status: 204 });
    });
    // Two weeks of ticks every 15 minutes, each landing up to 3 min late.
    for (let t = 0; t < 14 * 24 * 60; t += 15) {
      await dispatchDue(env, T0 + (t + (t % 4)) * MIN, f);
    }
    expect(counts.get('ops-heartbeat.yml')).toBe(56);
    expect(counts.get('ops-alert.yml')).toBe(56);
    expect(counts.get('keepalive.yml')).toBe(2);
  });

  it('does nothing without the token, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kv = new MemoryKV();
    const f = ok();
    expect(await dispatchDue({ CLOCK: kv }, T0, f)).toEqual([]);
    expect(f).not.toHaveBeenCalled();
    expect(kv.puts).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('GITHUB_DISPATCH_TOKEN'));
  });

  it('does nothing without KV storage', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = ok();
    expect(await dispatchDue({ GITHUB_DISPATCH_TOKEN: TOKEN }, T0, f)).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });

  it('backs off for an hour after a failed dispatch and never logs the token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kv = new MemoryKV();
    const env = { GITHUB_DISPATCH_TOKEN: TOKEN, CLOCK: kv };
    const fail = mockFetch(() => new Response('{"message":"Bad credentials"}', { status: 401 }));
    await dispatchDue(env, T0, fail);
    expect(fail).toHaveBeenCalledTimes(3);
    const state = JSON.parse(kv.store.get(stateKey('ops-heartbeat.yml'))!) as JobState;
    expect(state).toEqual({ lastSuccessAt: null, lastAttemptAt: new Date(T0).toISOString(), lastStatus: 401 });

    await dispatchDue(env, T0 + 45 * MIN, fail);
    expect(fail).toHaveBeenCalledTimes(3);
    await dispatchDue(env, T0 + 61 * MIN, fail);
    expect(fail).toHaveBeenCalledTimes(6);
    for (const call of warn.mock.calls) {
      expect(call.join(' ')).not.toContain(TOKEN);
      expect(call.join(' ')).not.toContain('Bad credentials');
    }
  });

  it('records a network failure as status 0', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kv = new MemoryKV();
    const res = await dispatchDue({ GITHUB_DISPATCH_TOKEN: TOKEN, CLOCK: kv }, T0, mockFetch(() => { throw new Error('down'); }));
    expect(res.every((r) => r.status === 0)).toBe(true);
  });

  it('treats a corrupt record as never dispatched', () => {
    expect(isDue(CLOCK_JOBS[0], { lastSuccessAt: 'garbage', lastAttemptAt: null, lastStatus: null }, T0)).toBe(true);
  });

  it('the allowlist is frozen', () => {
    expect(Object.isFrozen(CLOCK_JOBS)).toBe(true);
    expect(() => (CLOCK_JOBS as ClockJobArray).push({ workflow: 'deploy.yml', everyMinutes: 1, why: '' })).toThrow();
  });
});

type ClockJobArray = { workflow: string; everyMinutes: number; why: string }[];

describe('no HTTP route can dispatch', () => {
  it('any method on any path leaves GitHub untouched', async () => {
    const kv = new MemoryKV();
    const env: Env = { GITHUB_DISPATCH_TOKEN: TOKEN, CLOCK: kv, SUPABASE_URL: 'https://x.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'k' };
    const f = mockFetch(() => new Response('[]', { status: 200 }));
    const globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 204 }));
    const paths = ['/', '/health', '/dispatch', '/clock', '/scheduled', '/__scheduled', '/cdn-cgi/handler/scheduled', '/o/0b5c3d4e-1f2a-4b3c-8d9e-0123456789ab'];
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      for (const p of paths) {
        await handleFetch(new Request(`https://og.rastrum.org${p}`, { method, headers: { 'user-agent': 'facebookexternalhit/1.1' } }), env, f);
      }
    }
    const calls = [...f.mock.calls, ...globalFetch.mock.calls].map((c) => String(c[0] instanceof Request ? c[0].url : c[0]));
    expect(calls.filter((u) => new URL(u).hostname === 'api.github.com')).toEqual([]);
    expect(kv.puts).toEqual([]);
  });

  it('the scheduled handler is the one entry point that dispatches', async () => {
    const kv = new MemoryKV();
    const globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 204 }));
    const pending: Promise<unknown>[] = [];
    worker.scheduled({ scheduledTime: T0 }, { GITHUB_DISPATCH_TOKEN: TOKEN, CLOCK: kv }, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    expect(globalFetch).toHaveBeenCalledTimes(3);
  });
});

describe('GET /health', () => {
  it('reports the last dispatch per workflow without secrets', async () => {
    const kv = new MemoryKV();
    const env: Env = { GITHUB_DISPATCH_TOKEN: TOKEN, CLOCK: kv, BUILD_SHA: 'abc123' };
    await dispatchDue(env, Date.now(), ok());
    const res = await handleFetch(new Request('https://og.rastrum.org/health'), env, ok());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    const body = JSON.parse(text);
    expect(body.service).toBe('rastrum-og-card');
    expect(body.build_sha).toBe('abc123');
    expect(body.ok).toBe(true);
    expect(body.clock.workflows.map((w: { workflow: string }) => w.workflow)).toEqual(CLOCK_JOBS.map((j) => j.workflow));
    for (const w of body.clock.workflows) {
      expect(w.last_status).toBe(204);
      expect(typeof w.last_success_at).toBe('string');
      expect(w.stale).toBe(false);
    }
  });

  it('is 503 when the clock is unconfigured or stale', async () => {
    const noToken = await handleFetch(new Request('https://og.rastrum.org/health'), { CLOCK: new MemoryKV() }, ok());
    expect(noToken.status).toBe(503);
    expect((await noToken.json()).clock.configured).toBe(false);

    const kv = new MemoryKV();
    const env: Env = { GITHUB_DISPATCH_TOKEN: TOKEN, CLOCK: kv };
    await dispatchDue(env, Date.now() - 13 * 60 * MIN, ok());
    const stale = await handleFetch(new Request('https://og.rastrum.org/health'), env, ok());
    expect(stale.status).toBe(503);
    const body = await stale.json();
    expect(body.clock.workflows.find((w: { workflow: string }) => w.workflow === 'ops-heartbeat.yml').stale).toBe(true);
    expect(body.clock.workflows.find((w: { workflow: string }) => w.workflow === 'keepalive.yml').stale).toBe(false);
  });
});
