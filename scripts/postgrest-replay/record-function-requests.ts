// Preload for `deno test`: logs every /rest/v1 request an Edge Function makes,
// whatever fetch stub a test installs. Method, path, query, the role of the key
// used, the test file, and RPC argument names only; no values.
//   RECORD_REST_LOG=/tmp/rest.jsonl deno test ... --allow-write=/tmp/rest.jsonl \
//     --preload scripts/postgrest-replay/record-function-requests.ts supabase/functions/
// See docs/runbooks/postgrest-replay.md.
const LOG = Deno.env.get('RECORD_REST_LOG')!;
let current: typeof fetch = globalThis.fetch;
const testName = () => (globalThis as { __testName?: string }).__testName ?? '';
function roleOf(auth: string | null, apikey: string | null): string {
  const token = (auth ?? '').replace(/^Bearer\s+/i, '') || apikey || '';
  const env = (k: string) => Deno.env.get(k) ?? '\u0000';
  if (token === env('SUPABASE_SERVICE_ROLE_KEY')) return 'service_role';
  if (token === env('SUPABASE_ANON_KEY') || token.startsWith('sb_publishable')) return 'anon';
  return token ? 'user-token' : 'none';
}
async function record(input: Request | URL | string, init?: RequestInit): Promise<void> {
  try {
    const req = new Request(input instanceof Request ? input.clone() : input, init);
    const u = new URL(req.url);
    const i = u.pathname.indexOf('/rest/v1/');
    if (i >= 0) {
      let args = '';
      if (req.method === 'POST' && u.pathname.includes('/rest/v1/rpc/')) {
        try { args = Object.keys(JSON.parse((await req.text()) || '{}')).sort().join(',') || '-'; } catch { args = '?'; }
      }
      const line = {
        method: req.method, path: u.pathname.slice(i + '/rest/v1'.length), query: u.search.replace(/^\?/, '') + (args ? `#args=${args}` : ''),
        accept: (req.headers.get('accept') ?? '').includes('vnd.pgrst.object') ? 'object' : '',
        prefer: req.headers.get('prefer') ?? '', role: roleOf(req.headers.get('authorization'), req.headers.get('apikey')),
        file: (globalThis as { __testFile?: string }).__testFile ?? '',
      };
      Deno.writeTextFileSync(LOG, JSON.stringify(line) + '\n', { append: true });
    }
  } catch { /* recording must never change a test */ }
}

// Each implementation gets its own logging wrapper, so a test that saves
// globalThis.fetch and puts it back restores exactly what it saved.
const wrappers = new WeakMap<typeof fetch, typeof fetch>();
const impls = new WeakMap<typeof fetch, typeof fetch>();
function wrapperOf(impl: typeof fetch): typeof fetch {
  let w = wrappers.get(impl);
  if (!w) {
    w = (async (input: Request | URL | string, init?: RequestInit) => {
      await record(input, init);
      return impl(input as Request, init);
    }) as typeof fetch;
    wrappers.set(impl, w);
    impls.set(w, impl);
  }
  return w;
}
Object.defineProperty(globalThis, 'fetch', {
  configurable: true,
  get: () => wrapperOf(current),
  set: (v: typeof fetch) => { current = impls.get(v) ?? v; },
});

// Note the test file around each test, so a request can be traced to it.
const realTest = Deno.test;
const fileOf = () => new Error().stack?.split('\n').map((l) => /(supabase\/functions\/[^:)]+\.test\.ts)/.exec(l)?.[1]).find(Boolean) ?? '';
const wrap = (fn: (t: Deno.TestContext) => unknown, file: string) => async (t: Deno.TestContext) => {
  (globalThis as { __testFile?: string }).__testFile = file;
  return await fn(t);
};
// deno-lint-ignore no-explicit-any
(Deno as any).test = function (...a: any[]) {
  const file = fileOf();
  // deno-lint-ignore no-explicit-any
  const fix = (x: any) => typeof x === 'function' ? wrap(x, file) : (x && typeof x.fn === 'function' ? { ...x, fn: wrap(x.fn, file) } : x);
  // deno-lint-ignore no-explicit-any
  return (realTest as any)(...a.map(fix));
};
// deno-lint-ignore no-explicit-any
(Deno as any).test.ignore = realTest.ignore; (Deno as any).test.only = realTest.only;
