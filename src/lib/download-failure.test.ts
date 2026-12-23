import { describe, it, expect, vi } from 'vitest';
import { downloadFailureText, showDownloadFailure } from './download-failure';

const TEXT = { cancelled: 'Cancelled.', no_webgpu: 'No WebGPU.', no_storage: 'No storage.', unavailable: 'Not yet.', other: 'Try again.' };

describe('downloadFailureText', () => {
  it.each([
    [Object.assign(new Error('x'), { name: 'AbortError' }), 'Cancelled.'],
    [new Error('WebGPU not available in this browser'), 'No WebGPU.'],
    [new Error('Cache API is not available'), 'No storage.'],
    [new Error('PUBLIC_X URL is not configured'), 'Not yet.'],
    [new Error('secret detail 42'), 'Try again.'],
  ])('%s', (err, want) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(downloadFailureText('test', err, TEXT)).toBe(want);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret');
    warn.mockRestore();
  });
});

describe('showDownloadFailure', () => {
  it('fills the element from its data-failure-text', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const el = { dataset: { failureText: JSON.stringify(TEXT) }, textContent: '' } as unknown as HTMLElement;
    showDownloadFailure(el, 'test', new Error('secret'));
    expect(el.textContent).toBe('Try again.');
    warn.mockRestore();
  });
});
