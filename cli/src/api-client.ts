/**
 * Thin client for the rst_-token-authenticated REST API.
 * Wraps the three endpoints the CLI uses:
 *   POST /api/upload-url
 *   POST /api/observe
 *   POST /api/identify
 */

export interface ApiClientOpts {
  /** Supabase Edge Function base URL. e.g. https://<proj>.supabase.co/functions/v1 */
  baseUrl: string;
  /** Personal API token (rst_…). */
  token: string;
  /** Optional fetch implementation — useful for tests. */
  fetchImpl?: typeof fetch;
}

export interface UploadUrlResponse {
  key: string;
  upload_url: string;
  public_url: string;
  content_type: string;
}

export interface ObserveResponse {
  id: string;
  observed_at: string;
  created_at: string;
  /** Present when a secondary write (identification / photo attach) failed. */
  warnings?: string[];
}

export class ApiClient {
  constructor(private readonly opts: ApiClientOpts) {}

  private async post<T>(path: string, body: unknown, query?: Record<string, string>): Promise<T> {
    const f = this.opts.fetchImpl ?? fetch;
    const qs = query ? '?' + new URLSearchParams(query).toString() : '';
    const res = await f(`${this.opts.baseUrl}/api/${path}${qs}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.opts.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`POST /api/${path} → ${res.status}: ${text}`);
    }
    return res.json() as Promise<T>;
  }

  /** `size` (bytes) is signed into the URL, so the PUT must send exactly that many bytes. */
  uploadUrl(ext: string, contentType?: string, size?: number): Promise<UploadUrlResponse> {
    return this.post<UploadUrlResponse>('upload-url', { ext, content_type: contentType, size });
  }

  observe(input: {
    lat?: number | null;
    lng?: number | null;
    observed_at?: string | null;
    notes?: string | null;
    photo_url?: string;
    habitat?: string | null;
    evidence_type?: string;
    scientific_name?: string;
    /** M31 v1.1 (#156): server-side station lookup via (slug, key). */
    project_slug?: string;
    station_key?: string;
    /** Or pass the UUID directly if you already have it. */
    camera_station_id?: string;
  }): Promise<ObserveResponse> {
    return this.post<ObserveResponse>('observe', input);
  }

  identify(input: {
    image_url: string;
    lat?: number | null;
    lng?: number | null;
    user_hint?: string;
    /** When true, append ?include_trace=true to receive cascade_attempts (#591). */
    include_trace?: boolean;
  }): Promise<{ scientific_name?: string; confidence?: number; source?: string; cascade_attempts?: Array<{ provider: string; confidence: number | null; error?: string }> }> {
    const { include_trace, ...body } = input;
    return this.post('identify', body, include_trace ? { include_trace: 'true' } : undefined);
  }
}

/**
 * PUT raw bytes to a presigned R2 URL. Returns nothing on success;
 * throws with the response status + body excerpt on failure.
 */
export async function putBytes(
  url: string,
  bytes: Uint8Array,
  contentType: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  // Wrap in a Blob so Node's undici and browser fetch agree on the body type.
  const body = new Blob([new Uint8Array(bytes)], { type: contentType });
  const res = await fetchImpl(url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new PutError(res.status, `PUT ${url} → ${res.status}: ${text.slice(0, 200)}`);
  }
}

/** A non-2xx answer to the presigned PUT. */
export class PutError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Ask for an upload URL with the size signed and PUT; if R2 refuses that
 * PUT with 403, ask once for a URL without a signed size and PUT again. The
 * size check is new and has not been seen working against the real bucket
 * yet, so a mismatch there must not stop imports. Any other failure, or a
 * second failure, is thrown.
 */
export async function uploadWithSizeFallback(
  getUrl: (size: number | undefined) => Promise<UploadUrlResponse>,
  put: (uploadUrl: string) => Promise<void>,
  size: number,
  warn: (msg: string) => void = (m) => console.warn(m),
): Promise<UploadUrlResponse> {
  const first = await getUrl(size);
  try {
    await put(first.upload_url);
    return first;
  } catch (err) {
    if (!(err instanceof PutError) || err.status !== 403) throw err;
    warn('upload with a signed size was refused (HTTP 403); retrying once without it');
  }
  const second = await getUrl(undefined);
  await put(second.upload_url);
  return second;
}
