import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  identifyFailedMessage, mediaRejectedMessage, saveFailedMessage, saveFailureKind, savedNotUploadedMessage,
} from '../../src/lib/sync-notices';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';

describe('saveFailureKind', () => {
  it.each([
    [new DOMException('The quota has been exceeded.', 'QuotaExceededError'), 'storage_full'],
    [Object.assign(new Error('AbortError'), { name: 'AbortError', inner: { name: 'QuotaExceededError' } }), 'storage_full'],
    [new Error('QuotaExceededError: Encountered full disk while opening backing store'), 'storage_full'],
    [new Error('Transaction aborted'), 'other'],
    [null, 'other'],
  ])('%s → %s', (err, kind) => {
    expect(saveFailureKind(err)).toBe(kind);
  });
});

describe('observe-flow sentences carry no error text', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const leak = { code: 'XX000', message: 'permission denied for relation secret_table' };

  it('a failed save, per language and kind', () => {
    expect(saveFailedMessage(leak, 'en')).toBe(en.observe.save_failed);
    expect(saveFailedMessage(leak, 'es')).toBe(es.observe.save_failed);
    expect(saveFailedMessage(new DOMException('q', 'QuotaExceededError'), 'es')).toBe(es.observe.save_failed_storage_full);
  });

  it('a refused file says why and that it stayed on the device', () => {
    expect(mediaRejectedMessage('too_large', 'en')).toBe(en.observe.media_rejected_too_large);
    expect(mediaRejectedMessage('unsupported_type', 'es')).toBe(es.observe.media_rejected_unsupported);
  });

  it('on-device steps say why when retrying will not help', () => {
    expect(identifyFailedMessage(new Error('WebGPU not available — local AI unavailable on this browser.'), 'en')).toBe(en.common.download_no_webgpu);
    expect(identifyFailedMessage(new Error('Download cancelled'), 'es')).toBe(es.common.download_cancelled);
  });

  it('identify and upload-pending sentences, and only the code is logged', () => {
    expect(identifyFailedMessage(leak, 'en')).toBe(en.observe.identify_failed);
    expect(savedNotUploadedMessage(leak, 'en')).toBe(en.observe.saved_not_uploaded);
    for (const call of warn.mock.calls) expect(String(call[0])).not.toContain(leak.message);
  });
});

// A file the server refuses for good syncs without it; nothing else on the
// page said so, which read as "everything uploaded".
describe('sync tells the person about a refused file', () => {
  it('says it once per observation, after the row is marked synced', () => {
    const src = readFileSync('src/lib/sync.ts', 'utf8');
    const synced = src.indexOf("sync_status: 'synced'");
    const notify = src.indexOf('notifyMediaRejected(');
    expect(synced).toBeGreaterThan(0);
    expect(notify).toBeGreaterThan(synced);
    expect(src.split('notifyMediaRejected(').length - 1).toBe(1);
    expect(src).toMatch(/rejected\.push\(err\.reason\)/);
  });
});
