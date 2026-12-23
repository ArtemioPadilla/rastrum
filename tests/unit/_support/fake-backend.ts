/**
 * A fake of everything the PWA reaches over the network: Supabase Auth,
 * PostgREST, Edge Functions (fetch) and the R2 presigned PUT
 * (XMLHttpRequest). The real supabase-js client, upload.ts and sync.ts run
 * against it unchanged. Tests switch it offline, make a route fail, or
 * expire the token, and read back what reached the "server".
 */
import { vi } from 'vitest';

export const SB_URL = 'https://sb.test';
export const R2_PUBLIC = 'https://media.test';
export const USER_ID = '00000000-0000-4000-8000-000000000001';
export const STORAGE_KEY = 'rastrum-auth-v1';

export interface Req {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: unknown;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Override = (req: Req) => Reply | 'network-error' | undefined;

export interface R2Put {
  url: string;
  contentType: string | null;
  size: number;
  body: Blob;
}

export class FakeBackend {
  online = true;
  /** Access tokens the server accepts. */
  validTokens = new Set<string>(['at-1']);
  refreshTokens = new Map<string, string>([['rt-1', 'at-2']]);
  requests: Req[] = [];
  /** Rows the server holds, by table. */
  tables: Record<string, Record<string, unknown>[]> = {
    observations: [], media_files: [], identifications: [], taxa: [],
  };
  r2Objects = new Map<string, R2Put>();
  r2Status: number | 'network-error' = 200;
  beacons: Array<{ url: string; data: unknown }> = [];
  storageObjects = new Set<string>();
  otpCode = '123456';
  identities: Array<{ identity_id: string; id: string; user_id: string; provider: string; identity_data: Record<string, unknown>; created_at: string; last_sign_in_at: string; updated_at: string }> = [
    identity('email'),
  ];
  private overrides: Override[] = [];

  /** First matching override wins; return undefined to fall through. */
  on(fn: Override): () => void {
    this.overrides.unshift(fn);
    return () => { this.overrides = this.overrides.filter((o) => o !== fn); };
  }

  calls(method: string, path: string): Req[] {
    return this.requests.filter((r) => r.method === method && r.path === path);
  }

  private authorized(req: Req): boolean {
    const auth = req.headers.get('authorization') ?? '';
    return this.validTokens.has(auth.replace(/^Bearer /, ''));
  }

  handle(req: Req): Reply | 'network-error' {
    if (!this.online) return 'network-error';
    for (const o of this.overrides) {
      const r = o(req);
      if (r !== undefined) return r;
    }
    const { method, path } = req;

    if (path === '/auth/v1/token' && req.query.get('grant_type') === 'refresh_token') {
      const rt = (req.body as { refresh_token?: string }).refresh_token ?? '';
      const at = this.refreshTokens.get(rt);
      if (!at) return { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid Refresh Token' } };
      this.validTokens.add(at);
      return { status: 200, body: sessionBody(at, `${rt}-next`) };
    }
    if (path === '/auth/v1/user') {
      if (!this.authorized(req)) return { status: 401, body: { code: 401, msg: 'invalid JWT' } };
      return { status: 200, body: { ...user(), identities: this.identities } };
    }
    if (path === '/auth/v1/otp' && method === 'POST') return { status: 200, body: {} };
    if (path === '/auth/v1/verify' && method === 'POST') {
      const { token } = req.body as { token?: string };
      if (token !== this.otpCode) return { status: 403, body: { code: 'otp_expired', msg: 'Token has expired or is invalid' } };
      this.validTokens.add('at-otp');
      return { status: 200, body: sessionBody('at-otp', 'rt-otp') };
    }
    if (path === '/auth/v1/logout' && method === 'POST') {
      if (this.authorized(req)) this.validTokens.delete((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
      return { status: 204 };
    }
    if (path.startsWith('/auth/v1/user/identities/') && method === 'DELETE') {
      this.identities = this.identities.filter((i) => `/auth/v1/user/identities/${i.identity_id}` !== path);
      return { status: 200, body: {} };
    }
    if (path.startsWith('/storage/v1/object/media/') && method === 'POST') {
      if (!this.authorized(req)) return { status: 400, body: { statusCode: '403', error: 'Unauthorized', message: 'invalid signature' } };
      this.storageObjects.add(path.slice('/storage/v1/object/media/'.length));
      return { status: 200, body: { Key: path.slice('/storage/v1/object/'.length) } };
    }

    if (path.startsWith('/rest/v1/') || path.startsWith('/functions/v1/')) {
      if (!this.authorized(req)) {
        return { status: 401, body: { code: 'PGRST301', message: 'JWT expired' } };
      }
    }

    if (path === '/functions/v1/get-upload-url' && method === 'POST') {
      const { key } = req.body as { key: string };
      return {
        status: 200,
        body: { uploadUrl: `https://r2.test/put/${key}?sig=1`, publicUrl: `${R2_PUBLIC}/${key}`, expiresIn: 300 },
      };
    }
    if (path.startsWith('/functions/v1/')) return { status: 200, body: {} };

    if (path === '/rest/v1/rpc/upsert_primary_identification') {
      const b = req.body as Record<string, unknown>;
      this.tables.identifications.push({
        observation_id: b.p_observation_id, scientific_name: b.p_scientific_name,
        confidence: b.p_confidence, source: b.p_source, is_primary: true,
      });
      return { status: 200, body: null };
    }
    if (path === '/rest/v1/rpc/get_my_profile') return { status: 200, body: [] };

    const table = path.match(/^\/rest\/v1\/([a-z_]+)$/)?.[1];
    if (table && this.tables[table]) return this.rest(table, req);
    return { status: 404, body: { message: `no route ${method} ${path}` } };
  }

  private rest(table: string, req: Req): Reply {
    const rows = this.tables[table];
    const idFilter = req.query.get('id')?.replace(/^eq\./, '');
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (table === 'taxa') {
        const name = req.query.get('scientific_name')?.replace(/^eq\./, '');
        const hit = rows.filter((r) => r.scientific_name === name).slice(0, 1).map((r) => ({ id: r.id }));
        return { status: 200, body: hit[0] ?? null, headers: { 'content-range': `0-${hit.length - 1}/*` } };
      }
      const obsFilter = req.query.get('observer_id')?.replace(/^eq\./, '');
      const n = rows.filter((r) => !obsFilter || r.observer_id === obsFilter).length;
      return { status: 200, body: req.method === 'HEAD' ? undefined : [], headers: { 'content-range': `*/${n}` } };
    }
    if (req.method === 'POST') {
      const list = (Array.isArray(req.body) ? req.body : [req.body]) as Record<string, unknown>[];
      const upsert = (req.headers.get('prefer') ?? '').includes('resolution=merge-duplicates');
      for (const row of list) {
        const at = rows.findIndex((r) => r.id === row.id);
        if (at >= 0 && !upsert) {
          return { status: 409, body: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        if (at >= 0) rows[at] = { ...rows[at], ...row }; else rows.push({ ...row });
      }
      return { status: 201, body: null };
    }
    if (req.method === 'PATCH') {
      const hits = rows.filter((r) => r.id === idFilter);
      for (const r of hits) Object.assign(r, req.body as object);
      return { status: 200, body: hits.map((r) => ({ id: r.id })) };
    }
    return { status: 405, body: {} };
  }
}

export function identity(provider: string) {
  return {
    identity_id: `idn-${provider}`, id: `${provider}-sub`, user_id: USER_ID, provider,
    identity_data: { email: `${provider}@example.test` },
    created_at: '2026-01-01T00:00:00Z', last_sign_in_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  };
}

function user() {
  return {
    id: USER_ID, aud: 'authenticated', role: 'authenticated', email: 'observer@example.test',
    app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z', identities: [],
  };
}

function sessionBody(accessToken: string, refreshToken: string, expiresIn = 3600) {
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: 'bearer',
    expires_in: expiresIn,
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
    user: user(),
  };
}

/** The session supabase-js would have stored after sign-in. */
export function storedSession(opts: { accessToken?: string; refreshToken?: string; expiresIn?: number } = {}) {
  return JSON.stringify(sessionBody(opts.accessToken ?? 'at-1', opts.refreshToken ?? 'rt-1', opts.expiresIn ?? 3600));
}

function mapStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  };
}

async function readBody(init: RequestInit | undefined, input: RequestInfo | URL): Promise<unknown> {
  const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
  if (raw === undefined || raw === null) return undefined;
  const text = typeof raw === 'string' ? raw : raw instanceof Blob ? await raw.text() : String(raw);
  try { return JSON.parse(text); } catch { return text; }
}

/**
 * Installs the fake as fetch / XMLHttpRequest / localStorage and sets the
 * env the modules read at load time. Import the modules under test only
 * after this (vi.resetModules + dynamic import).
 */
export function installFakeBackend(opts: { signedIn?: boolean; r2?: boolean } = {}): FakeBackend {
  const be = new FakeBackend();
  vi.stubEnv('PUBLIC_SUPABASE_URL', SB_URL);
  vi.stubEnv('PUBLIC_SUPABASE_ANON_KEY', 'sb_publishable_test');
  vi.stubEnv('PUBLIC_R2_MEDIA_URL', opts.r2 === false ? '' : R2_PUBLIC);

  const storage = mapStorage();
  if (opts.signedIn !== false) storage.setItem(STORAGE_KEY, storedSession());
  vi.stubGlobal('localStorage', storage);

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const req: Req = { method, path: url.pathname, query: url.searchParams, headers, body: await readBody(init, input) };
    be.requests.push(req);
    const r = be.handle(req);
    if (r === 'network-error') throw new TypeError('Failed to fetch');
    const body = r.body === undefined || method === 'HEAD' ? null : JSON.stringify(r.body);
    return new Response(r.status === 204 ? null : body, {
      status: r.status,
      headers: { 'content-type': 'application/json', ...(r.headers ?? {}) },
    });
  }));

  class FakeXHR {
    status = 0;
    statusText = '';
    private url = '';
    private contentType: string | null = null;
    private listeners = new Map<string, Array<() => void>>();
    upload = { addEventListener: (_t: string, _cb: (ev: ProgressEvent) => void) => {} };
    open(_m: string, url: string) { this.url = url; }
    setRequestHeader(k: string, v: string) { if (k.toLowerCase() === 'content-type') this.contentType = v; }
    addEventListener(t: string, cb: () => void) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), cb]); }
    send(body: Blob) {
      queueMicrotask(() => {
        const outcome = be.online ? be.r2Status : 'network-error';
        if (outcome === 'network-error') { this.fire('error'); return; }
        this.status = outcome;
        if (outcome >= 200 && outcome < 300) {
          be.r2Objects.set(this.url.split('?')[0], { url: this.url, contentType: this.contentType, size: body.size, body });
        }
        this.fire('load');
      });
    }
    private fire(t: string) { for (const cb of this.listeners.get(t) ?? []) cb(); }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  be.beacons = [];
  vi.spyOn(navigator, 'sendBeacon').mockImplementation((url: string | URL, data?: BodyInit | null) => {
    be.beacons.push({ url: String(url), data });
    return true;
  });
  return be;
}
