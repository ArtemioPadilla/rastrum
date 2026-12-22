import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserSetupFailed } from '../../src/lib/entity-browser';

// A console browser whose setup threw shows the page's own sentence and
// "Try again", never the error's text, and logs the code only.

const LEAK = 'permission denied for relation secret_table';

function mount(): HTMLElement {
  document.body.innerHTML = `
    <div id="x-skeleton"></div>
    <p id="x-error" class="hidden" data-load-error="No pudimos cargar esto." data-retry="Reintentar"></p>`;
  return document.getElementById('x-error')!;
}

describe('browserSetupFailed', () => {
  afterEach(() => vi.restoreAllMocks());

  it('says so in the page language, logs the code, and retries', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const el = mount();
    const retry = vi.fn().mockResolvedValue(undefined);
    browserSetupFailed('x', Object.assign(new Error(LEAK), { code: '42501' }), retry);

    expect(el.classList.contains('hidden')).toBe(false);
    expect(el.textContent).toContain('No pudimos cargar esto.');
    expect(el.textContent).not.toContain(LEAK);
    expect(document.getElementById('x-skeleton')!.classList.contains('hidden')).toBe(true);
    expect(warn).toHaveBeenCalledWith('[rastrum] x setup failed to load (42501)');

    el.querySelector('button')!.click();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(el.classList.contains('hidden')).toBe(true);
  });

  it('by default "Try again" reloads the page (no second browser on the same table)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    try {
      const el = mount();
      browserSetupFailed('x', new Error(LEAK));
      el.querySelector('button')!.click();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a retry that fails again shows the error again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const el = mount();
    const retry = vi.fn().mockRejectedValue(new Error(LEAK));
    browserSetupFailed('x', new Error(LEAK), retry);
    el.querySelector('button')!.click();
    await vi.waitFor(() => expect(el.classList.contains('hidden')).toBe(false));
    expect(el.textContent).not.toContain(LEAK);
    expect(el.querySelectorAll('button')).toHaveLength(1);
  });
});
