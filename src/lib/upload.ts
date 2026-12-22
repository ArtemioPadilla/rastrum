/**
 * Client-side media upload — see docs/specs/modules/10-media-storage.md.
 *
 * Flow:
 *   1. Resize the image client-side (saves storage + bandwidth)
 *   2. Ask the get-upload-url Edge Function for a 5-minute presigned PUT URL
 *   3. PUT directly to R2 (zero egress fees, served via Cloudflare CDN)
 *
 * Falls back to Supabase Storage when R2 isn't configured. The fallback path
 * is the same one the v0.1 sync engine has been using; the migration is
 * controlled by the presence of PUBLIC_R2_MEDIA_URL.
 */
import {getCachedSession, getSupabase} from './supabase';

const R2_PUBLIC_URL = import.meta.env.PUBLIC_R2_MEDIA_URL;

/** The server refused this file for good (a type it never stores, or too
 *  large): retrying cannot help. */
export class UploadRejectedError extends Error {
  constructor(public readonly reason: 'unsupported_type' | 'too_large') {
    super(`upload rejected: ${reason}`);
  }
}

/** The rejection behind a functions.invoke error, if it is one. */
export function uploadRejection(err: unknown): UploadRejectedError | null {
  const ctx = (err as { context?: unknown } | null)?.context;
  const status = typeof ctx === 'object' && ctx !== null && 'status' in ctx ? (ctx as { status: unknown }).status : null;
  if (status === 415) return new UploadRejectedError('unsupported_type');
  if (status === 413) return new UploadRejectedError('too_large');
  return null;
}

/** Returns true when the build was made with R2 env vars set. */
export function r2Enabled(): boolean {
  return !!R2_PUBLIC_URL && R2_PUBLIC_URL.startsWith('http');
}

/**
 * Resize an image to the long-edge target. Uses OffscreenCanvas where
 * available (modern browsers + workers), falls back to a regular canvas.
 * Always re-encodes as JPEG q=0.85 — predictable size, broad CDN support.
 */
export async function resizeImage(
  file: File,
  opts: { maxLongEdge?: number; quality?: number } = {},
): Promise<Blob> {
  const maxLongEdge = opts.maxLongEdge ?? 1200;
  const quality = opts.quality ?? 0.85;

  const bitmap = await createImageBitmap(file);
  const long = Math.max(bitmap.width, bitmap.height);
  const scale = Math.min(1, maxLongEdge / long);
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);

  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0, w, h);
    return c.convertToBlob({ type: 'image/jpeg', quality });
  }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d')!.drawImage(bitmap, 0, 0, w, h);
  return new Promise<Blob>((resolve, reject) =>
    c.toBlob(b => b ? resolve(b) : reject(new Error('canvas blob failed')), 'image/jpeg', quality)
  );
}

interface PresignedResponse {
  uploadUrl: string;
  publicUrl: string;
  expiresIn: number;
}

export type UploadProgress = (loaded: number, total: number) => void;

export interface UploadOptions {
  /**
   * Fires repeatedly during the PUT — `loaded` and `total` are bytes.
   * Only the R2 path supports this today; the Supabase Storage SDK
   * doesn't expose a progress event, so it's a single 100% pulse on
   * completion.
   */
  onProgress?: UploadProgress;
}

/**
 * Upload a single media blob using the active backend (R2 if configured,
 * else Supabase Storage). Returns the resulting public URL.
 */
export async function uploadMedia(
  blob: Blob,
  key: string,
  contentType = 'image/jpeg',
  opts: UploadOptions = {},
): Promise<string> {
  if (r2Enabled()) {
    return uploadToR2(blob, key, contentType, opts);
  }
  return uploadToSupabaseStorage(blob, key, contentType, opts);
}

async function uploadToR2(
  blob: Blob,
  key: string,
  contentType: string,
  opts: UploadOptions,
): Promise<string> {
  const supabase = getSupabase();
  const session = await getCachedSession();
  if (!session) throw new Error('Not signed in — cannot upload to R2');

  // Adding a custom header here means the CORS preflight cache key
  // (URL + method + Access-Control-Request-Headers) changes whenever
  // PUBLIC_BUILD_VERSION changes — so a deploy that fixes a CORS bug
  // forces every browser to re-issue OPTIONS against the new function,
  // bypassing any stale failed-preflight state. The Edge Function
  // includes `x-rastrum-build` in its Access-Control-Allow-Headers list
  // so the new preflight succeeds.
  const buildVersion = (import.meta.env.PUBLIC_BUILD_VERSION as string | undefined)
    ?? new Date().toISOString().slice(0, 10);
  const { data, error } = await supabase.functions.invoke<PresignedResponse>('get-upload-url', {
    // size is signed into the URL (with contentType), so the PUT below must
    // send exactly this blob with exactly this Content-Type.
    body: { key, contentType, size: blob.size },
    headers: { 'x-rastrum-build': buildVersion },
  });
  if (error || !data) throw uploadRejection(error) ?? error ?? new Error('Failed to get presigned URL');

  // XHR over fetch so we can emit upload progress events. fetch() in browsers
  // gives no insight into PUT-body progress (the streams API workaround is
  // not yet broadly supported), and a frozen spinner on a 12 MP photo over
  // a slow Telcel connection looks identical to a hung app.
  await xhrPut(data.uploadUrl, blob, contentType, opts.onProgress);
  return data.publicUrl;
}

function xhrPut(
  url: string,
  blob: Blob,
  contentType: string,
  onProgress?: UploadProgress,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.setRequestHeader('Content-Type', contentType);
    if (onProgress) {
      xhr.upload.addEventListener('progress', (ev) => {
        if (ev.lengthComputable) onProgress(ev.loaded, ev.total);
      });
    }
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        if (onProgress) onProgress(blob.size, blob.size);
        resolve();
      } else {
        // R2 returns 403 when the access key lacks Object Write on the
        // bucket, or when the signed URL doesn't match the request shape.
        // Either way, surface the status — "R2 upload failed" alone hid
        // a 403 behind a CORS-shaped error for hours during the launch.
        reject(new Error(`R2 upload failed: HTTP ${xhr.status}${xhr.statusText ? ' ' + xhr.statusText : ''} — likely access key lacks Object Write permission on the bucket`));
      }
    });
    xhr.addEventListener('error', () => {
      // The browser fires `error` for both network failures AND CORS
      // rejections on the actual PUT response. When R2 returns a non-2xx
      // (e.g. 403), CORS headers are absent → the browser blocks the
      // response, the readyState fires error, and xhr.status is 0. Same
      // symptom as "DNS unreachable", different cause. The DevTools
      // Network tab is the only place that shows the real status.
      reject(new Error('R2 upload network error or CORS rejection — open DevTools → Network → click the failed PUT → Status shows the real code (403 = bad access key, 0 = network)'));
    });
    xhr.addEventListener('abort', () => reject(new Error('R2 upload aborted')));
    xhr.send(blob);
  });
}

async function uploadToSupabaseStorage(
  blob: Blob,
  key: string,
  contentType: string,
  opts: UploadOptions,
): Promise<string> {
  const supabase = getSupabase();
  const { error } = await supabase.storage
    .from('media')
    .upload(key, blob, { contentType, upsert: true });
  if (error) throw error;
  if (opts.onProgress) opts.onProgress(blob.size, blob.size);
  const { data } = supabase.storage.from('media').getPublicUrl(key);
  return data.publicUrl;
}
