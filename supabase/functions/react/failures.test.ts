/**
 * A failed read or write is never answered as done, against a stand-in for
 * Supabase Auth and PostgREST: an unknown rate count is not zero, and taking
 * a reaction back answers "deleted" only once it is.
 */
import { assertEquals } from '@std/assert';

// ./index.ts reads its env when imported: set it first.
Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
const { handler } = await import('./index.ts');

const ME = '22222222-2222-4222-8222-222222222222';
type Reply = { status: number; body: unknown };
const okR = (body: unknown = null): Reply => ({ status: 200, body });
const failR: Reply = { status: 500, body: { code: "XX000", message: "boom" } };

/** Routes keyed by "METHOD /path"; every request is recorded. */
function stub(routes: Record<string, Reply>) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const key = `${init?.method ?? "GET"} ${u.pathname}`;
    seen.push(key);
    const r = u.pathname === "/auth/v1/user" ? okR({ id: ME, aud: "authenticated", role: "authenticated" }) : routes[key] ?? okR([]);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}
const loose = { sanitizeOps: false, sanitizeResources: false };

const react = () => handler(new Request('http://localhost/', {
  method: 'POST', headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
  body: JSON.stringify({ target: 'observation', kind: 'fave', target_id: '11111111-1111-4111-8111-111111111111' }),
}));

Deno.test({ name: 'react: when the rate count fails → 503, nothing written', ...loose, fn: async () => {
  const s = stub({ 'HEAD /rest/v1/observation_reactions': failR });
  try {
    const res = await react();
    assertEquals(res.status, 503);
    await res.body?.cancel();
    assertEquals(s.seen.some((k) => k.startsWith('POST ') || k.startsWith('DELETE ')), false);
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'react: taking a reaction back when the delete fails → 500, not "deleted"', ...loose, fn: async () => {
  const s = stub({
    'GET /rest/v1/observation_reactions': okR({ id: 'r-1' }),
    'DELETE /rest/v1/observation_reactions': failR,
  });
  try {
    const res = await react();
    assertEquals(res.status, 500);
    assertEquals((await res.json()).error, 'reaction_delete_failed');
  } finally {
    s.restore();
  }
} });
