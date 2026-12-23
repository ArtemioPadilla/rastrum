import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  actionFailedMessage, identifyFailedMessage, mediaRejectedMessage, saveFailedMessage, saveFailureKind, savedNotUploadedMessage,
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
    expect(mediaRejectedMessage('location', 'en')).toBe(en.observe.media_rejected_location);
    expect(mediaRejectedMessage('location', 'es')).toBe(es.observe.media_rejected_location);
    const unclearable = Object.assign(new Error('x'), { name: 'LocationNotClearedError' });
    expect(identifyFailedMessage(unclearable, 'en')).toBe(en.observe.identify_location_unclearable);
    expect(identifyFailedMessage(unclearable, 'es')).toBe(es.observe.identify_location_unclearable);
  });

  it('a local action that failed is never read as a cancelled download', () => {
    const aborted = Object.assign(new Error('Transaction aborted'), { name: 'AbortError' });
    expect(actionFailedMessage(aborted, 'en')).toBe(en.common.action_error);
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
  it('says it once, after syncOne finished, from the stored refusal', () => {
    const src = readFileSync('src/lib/sync.ts', 'utf8');
    // Read from the blobs (a refusal on an earlier, failed flush still counts)
    // and remembered, so it is said once.
    expect(src).toMatch(/upload_rejected && !b\.rejection_notified/);
    expect(src).toMatch(/rejection_notified: true/);
    // Only on the loop's success path, never inside syncOne.
    const one = src.slice(src.indexOf('async function syncOne('), src.indexOf('async function triggerEnvEnrichment('));
    expect(one).not.toMatch(/notifyRejectedFiles|notifyMediaRejected/);
    const calls = [...src.matchAll(/await syncOne\([^)]*\);\s*synced\+\+;[\s\S]{0,200}?notifyRejectedFiles\(rec\.id\)/g)];
    expect(calls).toHaveLength(2);
  });
});

// When the person's own identification fails to reach the server, falling
// through to the server cascade replaced their name with a machine guess
// (and audio, which no server identifier covers, stayed unidentified).
describe('the person\'s identification is retried before the cascade takes over', () => {
  it('afterClientIdFailure keeps retrying, then hands over', async () => {
    vi.doMock('../../src/lib/supabase', () => ({ getSupabase: vi.fn(), getCachedSession: vi.fn(), getCachedUser: vi.fn() }));
    vi.doMock('../../src/lib/db', () => ({ getDB: vi.fn() }));
    const { afterClientIdFailure, CLIENT_ID_RETRIES } = await import('../../src/lib/sync');
    expect(afterClientIdFailure(0)).toBe('retry');
    expect(afterClientIdFailure(CLIENT_ID_RETRIES - 1)).toBe('retry');
    expect(afterClientIdFailure(CLIENT_ID_RETRIES)).toBe('cascade');
  });

  it('syncOne throws (row back to the outbox) instead of falling through', () => {
    const src = readFileSync('src/lib/sync.ts', 'utf8');
    const at = src.indexOf('if (clientIdErr) {');
    expect(at).toBeGreaterThan(0);
    const block = src.slice(at, at + 900);
    // Its own counter, not sync_attempts (which network failures use up).
    expect(block).toMatch(/const idAttempts = record\.client_id_attempts \?\? 0;/);
    expect(block).toMatch(/afterClientIdFailure\(idAttempts\) === 'retry'\)\s*\{[\s\S]{0,300}?client_id_attempts: idAttempts \+ 1[\s\S]{0,200}?throw /);
  });
});

// Discarding a local observation deleted its files and then the row, in two
// steps: a failure between them left the observation without its photos.
describe('discarding a local observation is all or nothing', () => {
  it('deletes the files and the row in one transaction', () => {
    const src = readFileSync('src/components/LocalObservationView.astro', 'utf8');
    expect(src).toMatch(/db\.transaction\('rw', db\.mediaBlobs, db\.observations, async \(\) => \{\s*await db\.mediaBlobs\.where\('observation_id'\)\.equals\(id\)\.delete\(\);\s*await db\.observations\.delete\(id\);\s*\}\)/);
  });
});
