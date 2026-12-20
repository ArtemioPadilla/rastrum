/**
 * The sync-error beacon must reach the Edge Function:
 * - sendBeacon with a non-safelisted type (application/json) is preflighted
 *   or dropped by the browser, so the Blob is text/plain;charset=UTF-8;
 * - the Edge Function rejects unknown keys and out-of-range values with a
 *   400, so the payload is checked against the rules read from its source.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../../src/lib/supabase', () => ({
  getSupabase: vi.fn(),
  getCachedSession: vi.fn(async () => null),
  getCachedUser: vi.fn(async () => ({ id: '0b6f2a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b' })),
}));
vi.mock('../../src/lib/upload', () => ({ uploadMedia: vi.fn(), resizeImage: vi.fn(), r2Enabled: vi.fn(() => false) }));
vi.mock('../../src/lib/db', () => ({ getDB: vi.fn() }));

import {
  buildSyncErrorPayload, sanitizeAppVersion, sendSyncErrorBeacon, SYNC_ERROR_BEACON_TYPE,
} from '../../src/lib/sync';

const ef = readFileSync(resolve(__dirname, '../../supabase/functions/sync-error/index.ts'), 'utf8');
const KEYS = [...(/const KEYS = new Set\(\[([^\]]+)\]\)/.exec(ef)?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
const VERSION_RE = new RegExp((/const VERSION_RE = \/(.+)\/;/.exec(ef) ?? [])[1]);
const intRange = (field: string): [number, number] => {
  const m = new RegExp(`isInt\\(o\\.${field}, ([\\d_]+), ([\\d_]+)\\)`).exec(ef)!;
  return [Number(m[1].replace(/_/g, '')), Number(m[2].replace(/_/g, ''))];
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The Edge Function's acceptance rules, as read from its source. */
function accepted(body: Record<string, unknown>): string[] {
  const errs: string[] = [];
  for (const k of Object.keys(body)) if (!KEYS.includes(k)) errs.push(`unknown ${k}`);
  const msg = body.error_message;
  if (typeof msg !== 'string' || msg.length < 1 || msg.length > 500) errs.push('error_message');
  if (body.user_id !== null && !(typeof body.user_id === 'string' && UUID_RE.test(body.user_id))) errs.push('user_id');
  for (const f of ['blob_count', 'sync_attempts']) {
    const [lo, hi] = intRange(f);
    const v = body[f];
    if (!(typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi)) errs.push(f);
  }
  if (body.app_version !== null && !(typeof body.app_version === 'string' && VERSION_RE.test(body.app_version))) errs.push('app_version');
  return errs;
}

describe('rules read from the Edge Function source', () => {
  it('found the schema (non-vacuous)', () => {
    expect(KEYS.sort()).toEqual(['app_version', 'blob_count', 'error_message', 'sync_attempts', 'user_id']);
    expect(VERSION_RE.test('2026.5.5')).toBe(true);
    expect(intRange('blob_count')).toEqual([0, 10000]);
  });
});

describe('buildSyncErrorPayload', () => {
  const base = { message: 'upload failed: 503', blob_count: 2, user_id: null, app_version: '2026.5.5' };

  it.each([
    ['typical', base],
    ['long message', { ...base, message: 'x'.repeat(5000) }],
    ['blank message', { ...base, message: '   ' }],
    ['empty message', { ...base, message: '' }],
    ['huge and fractional blob count', { ...base, blob_count: 123456.7 }],
    ['negative / NaN blob count', { ...base, blob_count: Number.NaN }],
    ['version with spaces and slashes', { ...base, app_version: 'v1.2 (build/45)' }],
    ['very long version', { ...base, app_version: 'a'.repeat(200) }],
    ['missing version', { ...base, app_version: undefined }],
    ['signed-in user', { ...base, user_id: '0b6f2a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b' }],
  ])('%s passes the Edge Function schema', (_name, input) => {
    expect(accepted(JSON.parse(buildSyncErrorPayload(input)))).toEqual([]);
  });

  it('keeps the real values when they already fit', () => {
    expect(JSON.parse(buildSyncErrorPayload(base))).toEqual({
      user_id: null, error_message: 'upload failed: 503', blob_count: 2, sync_attempts: 1, app_version: '2026.5.5',
    });
  });

  it('sanitizeAppVersion keeps allowed characters and drops empties', () => {
    expect(sanitizeAppVersion('v1.2 (build/45)')).toBe('v1.2--build-45-');
    expect(sanitizeAppVersion('')).toBeNull();
    expect(sanitizeAppVersion(undefined)).toBeNull();
  });
});

describe('sendSyncErrorBeacon', () => {
  const sendBeacon = vi.fn(() => true);
  beforeEach(() => {
    vi.stubEnv('PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('PUBLIC_BUILD_VERSION', '2026.12.20');
    Object.defineProperty(navigator, 'sendBeacon', { value: sendBeacon, configurable: true });
    sendBeacon.mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('beacons a CORS-safelisted text/plain body the Edge Function accepts', async () => {
    await sendSyncErrorBeacon({ message: 'boom', blob_count: 3 });
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const [url, blob] = sendBeacon.mock.calls[0] as unknown as [string, Blob];
    expect(url).toBe('https://example.supabase.co/functions/v1/sync-error');
    expect(SYNC_ERROR_BEACON_TYPE).toBe('text/plain;charset=UTF-8');
    expect(blob.type.toLowerCase()).toBe('text/plain;charset=utf-8');
    const body = JSON.parse(await blob.text());
    expect(accepted(body)).toEqual([]);
    expect(body).toMatchObject({ error_message: 'boom', blob_count: 3, app_version: '2026.12.20' });
  });
});
