import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handler } from './index.ts';

Deno.test('weekly-digest: without UNSUBSCRIBE_SECRET it sends nothing and answers 200 (no hourly alert)', async () => {
  const keys = ['CRON_SECRET', 'UNSUBSCRIBE_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
  const saved = keys.map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set('CRON_SECRET', 'cron-test');
  Deno.env.delete('UNSUBSCRIBE_SECRET');
  Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'svc');
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => { fetches++; throw new Error('no query or send expected'); };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron-test' } }));
    assertEquals(res.status, 200);
    assertEquals(await res.json(), { sent: 0, disabled: 'unsubscribe_secret_missing' });
    assertEquals(fetches, 0);
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
});

Deno.test('weekly-digest: still refuses a caller without the cron secret', async () => {
  const saved = Deno.env.get('CRON_SECRET');
  Deno.env.set('CRON_SECRET', 'cron-test');
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST' }));
    assertEquals(res.status, 403);
  } finally {
    if (saved === undefined) Deno.env.delete('CRON_SECRET'); else Deno.env.set('CRON_SECRET', saved);
  }
});
