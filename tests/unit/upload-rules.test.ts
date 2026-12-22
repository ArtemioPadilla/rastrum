/**
 * Presigned uploads: content types and sizes per prefix, and which keys can
 * be signed at all (supabase/functions/_shared/upload-rules.ts).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  allowedContentType,
  checkSize,
  classifyKey,
  maxBytesFor,
} from '../../supabase/functions/_shared/upload-rules';

const ME = '22222222-2222-4222-8222-222222222222';
const OBS = '11111111-1111-4111-8111-111111111111';
const MB = 1024 * 1024;

describe('classifyKey', () => {
  it('knows the four key shapes', () => {
    expect(classifyKey(`observations/${OBS}/b.jpg`, ME)).toEqual({ kind: 'observation', segment: OBS });
    expect(classifyKey(`avatars/${ME}/me.png`, ME)).toEqual({ kind: 'avatar' });
    expect(classifyKey(`og/${OBS}.png`, ME)).toEqual({ kind: 'og_observation', observationId: OBS });
    expect(classifyKey('og/u/ana_01.png', ME)).toEqual({ kind: 'og_user', username: 'ana_01' });
  });

  it('refuses everything else', () => {
    for (const key of [
      `avatars/${OBS}/me.png`,           // someone else's avatar folder
      `avatars/${ME}/`,
      'og/anything.html',
      'og/index.html',
      `og/${OBS}.html`,
      `og/${OBS}/x.png`,
      'og/u/../x.png',
      'og/u/a.png',                      // not a valid username (too short)
      'og/u/bad name.png',
      'og/u/x/y.png',
      'observations/not-a-uuid/a.jpg',
      `observations/${OBS}/`,
      `observations/${OBS}`,
      `observations/${OBS}/../x.jpg`,
      `/observations/${OBS}/a.jpg`,
      `observations//${OBS}/a.jpg`,
      'index.html',
      'models/x.onnx',
      'trash/a.jpg',
      42,
    ]) expect(classifyKey(key, ME), String(key)).toBeNull();
  });
});

describe('allowedContentType', () => {
  it('accepts the media the app uploads, with MediaRecorder codecs', () => {
    expect(allowedContentType('observation', 'image/jpeg')).toBe('image/jpeg');
    expect(allowedContentType('observation', 'IMAGE/HEIC')).toBe('image/heic');
    expect(allowedContentType('observation', 'audio/webm;codecs=opus')).toBe('audio/webm');
    expect(allowedContentType('observation', 'video/webm;codecs=vp9,opus')).toBe('video/webm');
    expect(allowedContentType('observation', 'video/mp4;codecs=hvc1')).toBe('video/mp4');
    expect(allowedContentType('observation', 'video/quicktime')).toBe('video/quicktime');
    expect(allowedContentType('og_observation', 'image/png')).toBe('image/png');
    expect(allowedContentType('avatar', 'image/webp')).toBe('image/webp');
  });

  it('keeps whatever media type the device gave an observation file (the outbox cannot change it)', () => {
    for (const ct of ['application/octet-stream', 'image/jpg', 'image/tiff', 'audio/mp3', 'audio/vnd.wave', 'video/x-matroska']) {
      expect(allowedContentType('observation', ct), ct).not.toBeNull();
    }
  });

  it('refuses anything a browser could run as a page or script, and other parameters', () => {
    for (const ct of [
      'text/html', 'text/html; charset=utf-8', 'image/svg+xml', 'application/xhtml+xml', 'application/xml',
      'text/xml', 'application/javascript', 'text/javascript', 'application/pdf',
      'text/plain', '', 'image/jpeg; charset=utf-8', 'image/jpeg;codecs=x;other=1', 'image/jpeg\r\nx: y',
      'image/svg', 'video/x-svg', 'image/xhtml', 'audio/xml', 'application/json',
    ]) {
      for (const kind of ['observation', 'avatar', 'og_observation', 'og_user'] as const) {
        expect(allowedContentType(kind, ct), `${kind} ${ct}`).toBeNull();
      }
    }
  });

  it('og/ takes only PNG; avatars only still images', () => {
    expect(allowedContentType('og_observation', 'image/jpeg')).toBeNull();
    expect(allowedContentType('og_user', 'image/gif')).toBeNull();
    expect(allowedContentType('avatar', 'video/mp4')).toBeNull();
    expect(allowedContentType('avatar', 'application/octet-stream')).toBeNull();
    expect(allowedContentType('og_user', 'application/octet-stream')).toBeNull();
  });
});

describe('checkSize', () => {
  it('signs a declared size up to the cap; none is still served (installed clients)', () => {
    expect(checkSize('observation', 'image/jpeg', 1234)).toEqual({ ok: true, size: 1234 });
    expect(checkSize('observation', 'image/jpeg', undefined)).toEqual({ ok: true, size: null });
    expect(checkSize('observation', 'image/jpeg', 0)).toEqual({ ok: true, size: 0 }); // empty recording
    expect(checkSize('observation', 'image/jpeg', 101 * MB)).toEqual({ ok: false, reason: 'too_large' });
    expect(checkSize('observation', 'audio/wav', 300 * MB)).toEqual({ ok: true, size: 300 * MB }); // long field recording
    expect(checkSize('observation', 'video/mp4', 900 * MB)).toEqual({ ok: true, size: 900 * MB });
    expect(checkSize('og_observation', 'image/png', 6 * MB)).toEqual({ ok: false, reason: 'too_large' });
    for (const bad of [-1, 1.5, '100', Number.NaN]) {
      expect(checkSize('observation', 'image/jpeg', bad)).toEqual({ ok: false, reason: 'bad_size' });
    }
    expect(maxBytesFor('avatar', 'image/png')).toBe(10 * MB);
  });
});

describe('wiring', () => {
  const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8');
  it('get-upload-url and api /upload-url sign content-type (and the size)', () => {
    for (const p of ['supabase/functions/get-upload-url/index.ts', 'supabase/functions/api/index.ts']) {
      const src = read(p);
      expect(src, p).toContain("signableHeaders: new Set(['content-type'])");
      expect(src, p).toContain('ContentLength: sized.size');
      expect(src, p).toMatch(/allowedContentType\(/);
    }
    const g = read('supabase/functions/get-upload-url/index.ts');
    expect(g).toContain('classifyKey(body.key, user.id)');
    expect(g).not.toContain('STATIC_PREFIXES');
  });

  it('the PWA and the CLI send the size', () => {
    expect(read('src/lib/upload.ts')).toContain('body: { key, contentType, size: blob.size }');
    expect(read('cli/src/cli.ts')).toContain('client.uploadUrl(ext, contentType, bytes.byteLength)');
  });
});

describe('PWA: a refused file does not hold back the observation', () => {
  it('maps the server\'s 413/415 to UploadRejectedError, and nothing else', async () => {
    const { uploadRejection, UploadRejectedError } = await import('../../src/lib/upload');
    const err = (status: number) => ({ context: new Response(null, { status }) });
    expect(uploadRejection(err(415))).toBeInstanceOf(UploadRejectedError);
    expect(uploadRejection(err(415))?.reason).toBe('unsupported_type');
    expect(uploadRejection(err(413))?.reason).toBe('too_large');
    for (const s of [400, 401, 403, 429, 500]) expect(uploadRejection(err(s)), String(s)).toBeNull();
    expect(uploadRejection(new Error('network'))).toBeNull();
    expect(uploadRejection(null)).toBeNull();
  });

  it('sync marks a rejected blob handled (no URL, so no media row) and goes on', () => {
    const src = readFileSync(join(__dirname, '../../src/lib/sync.ts'), 'utf8');
    const i = src.indexOf('if (err instanceof UploadRejectedError) {');
    expect(i).toBeGreaterThan(-1);
    const block = src.slice(i, src.indexOf('throw err;', i));
    expect(block).toContain('await db.mediaBlobs.update(b.id, { uploaded: true, upload_rejected: err.reason });');
    expect(block).toContain('continue;');
    expect(block).not.toContain('upload_url');
    expect(block).toContain('emit<MediaRejectedDetail>(SYNC_EVENTS.mediaRejected');
    // Media rows are written only for blobs with a URL, and each keeps its
    // own index, so a refused file does not shift the primary photo.
    expect(src).toContain('.map((b, idx) => ({ b, idx }))\n      .filter(({ b }) => b.upload_url)');
    expect(src).toContain('is_primary: idx === obs.primaryPhotoIndex');
  });
});
