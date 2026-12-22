// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { countOrNull, dash, runWithRetry } from '../../src/lib/console-load';

describe('countOrNull / dash', () => {
  it('a failed count is unknown, never 0, and the error is handed on', () => {
    const onError = vi.fn();
    const err = { code: 'XX000' };
    expect(countOrNull({ count: null, error: err }, onError)).toBeNull();
    expect(onError).toHaveBeenCalledWith(err);
    expect(dash(null)).toBe('—');
  });
  it('a loaded count is its number (no rows is 0)', () => {
    const onError = vi.fn();
    expect(countOrNull({ count: 7, error: null }, onError)).toBe(7);
    expect(countOrNull({ count: null, error: null }, onError)).toBe(0);
    expect(onError).not.toHaveBeenCalled();
    expect(dash(0)).toBe('0');
  });
});

describe('runWithRetry', () => {
  function block() {
    document.body.innerHTML = '<div id="e" class="hidden"><button data-load-error-retry></button></div>';
    return document.getElementById('e')!;
  }

  it('a failed load shows the block, and "Try again" runs it again and hides it', async () => {
    const el = block();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let fail = true;
    const load = vi.fn(async () => { if (fail) throw new Error('db down'); });
    await runWithRetry(el, 'test', load);
    expect(el.classList.contains('hidden')).toBe(false);

    fail = false;
    el.querySelector<HTMLButtonElement>('[data-load-error-retry]')!.click();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(el.classList.contains('hidden')).toBe(true));
  });

  it('a load that works leaves the block hidden', async () => {
    const el = block();
    await runWithRetry(el, 'test', async () => {});
    expect(el.classList.contains('hidden')).toBe(true);
  });
});
