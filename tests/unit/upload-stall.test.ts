/**
 * The R2 PUT is given up only when no byte has moved for R2_PUT_STALL_MS,
 * never for being long: a slow upload that keeps moving always finishes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase', () => ({
  getCachedSession: async () => ({ access_token: 'at' }),
  getSupabase: () => ({
    functions: {
      invoke: async (_name: string, { body }: { body: { key: string } }) => ({
        data: { uploadUrl: `https://r2.test/put/${body.key}`, publicUrl: `https://media.test/${body.key}`, expiresIn: 300 },
        error: null,
      }),
    },
  }),
}));

class FakeXHR {
  static last: FakeXHR;
  status = 0;
  statusText = '';
  aborted = false;
  private on = new Map<string, Array<(ev?: unknown) => void>>();
  private onUpload = new Map<string, Array<(ev: unknown) => void>>();
  upload = { addEventListener: (t: string, cb: (ev: unknown) => void) => { this.onUpload.set(t, [...(this.onUpload.get(t) ?? []), cb]); } };
  constructor() { FakeXHR.last = this; }
  open() {}
  setRequestHeader() {}
  send() {}
  addEventListener(t: string, cb: () => void) { this.on.set(t, [...(this.on.get(t) ?? []), cb]); }
  abort() { this.aborted = true; this.fire('abort'); this.fire('loadend'); }
  progress(loaded: number, total: number) {
    for (const cb of this.onUpload.get('progress') ?? []) cb({ lengthComputable: true, loaded, total });
  }
  finish(status = 200) { this.status = status; this.fire('load'); this.fire('loadend'); }
  private fire(t: string) { for (const cb of this.on.get(t) ?? []) cb(); }
}

type UploadMod = typeof import('../../src/lib/upload');
let up: UploadMod;
const blob = () => new Blob([new Uint8Array(10)], { type: 'video/mp4' });

/** Lets the presign resolve and the PUT start. */
async function started() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.stubEnv('PUBLIC_R2_MEDIA_URL', 'https://media.test');
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  up = await import('../../src/lib/upload');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('R2 PUT stall timeout', () => {
  it('a PUT that never moves is aborted after R2_PUT_STALL_MS and not retried', async () => {
    const p = up.uploadMedia(blob(), 'observations/o/v', 'video/mp4');
    const outcome = p.catch((e: unknown) => e);
    await started();
    const xhr = FakeXHR.last;
    await vi.advanceTimersByTimeAsync(up.R2_PUT_STALL_MS - 1);
    expect(xhr.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBeInstanceOf(up.R2PutStalledError);
    expect(xhr.aborted).toBe(true);
    expect(FakeXHR.last).toBe(xhr);
  });

  it('a slow upload that keeps moving is never cut, however long it takes', async () => {
    const seen: number[] = [];
    const p = up.uploadMedia(blob(), 'observations/o/v', 'video/mp4', { onProgress: (l) => seen.push(l) });
    await started();
    const xhr = FakeXHR.last;
    // Ten hours of progress events just inside the limit.
    const step = up.R2_PUT_STALL_MS - 1_000;
    const steps = Math.ceil((10 * 3600_000) / step);
    for (let i = 1; i <= steps; i++) {
      await vi.advanceTimersByTimeAsync(step);
      xhr.progress(i, steps + 1);
    }
    expect(xhr.aborted).toBe(false);
    xhr.finish(200);
    await expect(p).resolves.toBe('https://media.test/observations/o/v');
    expect(seen.length).toBeGreaterThanOrEqual(steps);
  });

  it('progress that stops counts from the last progress', async () => {
    const p = up.uploadMedia(blob(), 'observations/o/v', 'video/mp4');
    const outcome = p.catch((e: unknown) => e);
    await started();
    const xhr = FakeXHR.last;
    await vi.advanceTimersByTimeAsync(30_000);
    xhr.progress(5, 10);
    await vi.advanceTimersByTimeAsync(up.R2_PUT_STALL_MS - 1);
    expect(xhr.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBeInstanceOf(up.R2PutStalledError);
  });

  it('a finished PUT leaves no timer behind', async () => {
    const p = up.uploadMedia(blob(), 'observations/o/v', 'video/mp4');
    await started();
    const xhr = FakeXHR.last;
    xhr.finish(200);
    await expect(p).resolves.toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    expect(xhr.aborted).toBe(false);
  });

  it('a limit no shorter than five minutes', () => {
    expect(up.R2_PUT_STALL_MS).toBeGreaterThanOrEqual(300_000);
  });

  it('time with the page hidden never counts, and coming back starts a fresh window', async () => {
    let state: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
    const p = up.uploadMedia(blob(), 'observations/o/v', 'video/mp4');
    const outcome = p.catch((e: unknown) => e);
    await started();
    const xhr = FakeXHR.last;
    state = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(3 * up.R2_PUT_STALL_MS + 60_000);
    expect(xhr.aborted).toBe(false);
    state = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(up.R2_PUT_STALL_MS - 1);
    expect(xhr.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBeInstanceOf(up.R2PutStalledError);
  });

  it('a finished PUT stops listening for the page coming back', async () => {
    const remove = vi.spyOn(document, 'removeEventListener');
    const p = up.uploadMedia(blob(), 'observations/o/v', 'video/mp4');
    await started();
    FakeXHR.last.finish(200);
    await p;
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });
});
