import { afterEach, describe, expect, it, vi } from 'vitest';

// Karma toasts stack with the other toasts: in the global toast container
// when the page has one, so a "saved" toast and a karma toast fired by the
// same save never sit on top of each other.

afterEach(() => {
  document.body.innerHTML = '';
  vi.resetModules();
});

describe('karma toasts and the global toast container', () => {
  it('go inside it when the page has one', async () => {
    document.body.innerHTML = '<div id="rastrum-toast-container" class="fixed toast-offset"></div>';
    const { showKarmaToast } = await import('../../src/lib/karma-toast');
    showKarmaToast({ delta: 10, reason: 'observation_synced', label: 'x', timestamp: 0 });
    const list = document.getElementById('karma-toast-container')!;
    expect(list.parentElement?.id).toBe('rastrum-toast-container');
    expect(list.className).not.toMatch(/\bfixed\b/);
  });

  it('sit at the toast offset on their own when it is missing', async () => {
    const { showKarmaToast } = await import('../../src/lib/karma-toast');
    showKarmaToast({ delta: 10, reason: 'observation_synced', label: 'x', timestamp: 0 });
    const list = document.getElementById('karma-toast-container')!;
    expect(list.parentElement).toBe(document.body);
    expect(list.className).toMatch(/\bfixed\b.*\btoast-offset\b/);
  });
});
