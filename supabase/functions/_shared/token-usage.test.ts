import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { touchTokenLastUsed, type TokenUsageClient } from './token-usage.ts';
import type { ErrorSinkClient } from './error-reporter.ts';

const NOW = new Date('2026-12-20T03:30:00Z');

/** Mimics PostgREST: nothing is sent until the builder is .then'd. */
function lazyDb(result: 'ok' | 'error' | 'throw') {
  const sent: Array<{ table: string; values: Record<string, unknown>; id: string }> = [];
  const db: TokenUsageClient = {
    from: (table) => ({
      update: (values) => ({
        eq: (_col, id) => ({
          then(onOk, onErr) {
            sent.push({ table, values, id });
            const p = result === 'throw'
              ? Promise.reject(new Error('network down'))
              : Promise.resolve({ error: result === 'error' ? { message: 'denied' } : null });
            return p.then(onOk, onErr);
          },
        }),
      }),
    }),
  };
  return { db, sent };
}

function sink() {
  const rows: Array<Record<string, unknown>> = [];
  const s: ErrorSinkClient = { from: () => ({ insert: (row) => { rows.push(row); return Promise.resolve({ error: null }); } }) };
  return { s, rows };
}

Deno.test('touchTokenLastUsed actually sends the update (the builder is lazy)', async () => {
  const { db, sent } = lazyDb('ok');
  const { s, rows } = sink();
  await touchTokenLastUsed(db, 'tok-1', 'api', { now: NOW, sink: s });
  assertEquals(sent, [{ table: 'user_api_tokens', values: { last_used_at: NOW.toISOString() }, id: 'tok-1' }]);
  assertEquals(rows.length, 0);
});

Deno.test('touchTokenLastUsed runs without the caller awaiting it', async () => {
  const { db, sent } = lazyDb('ok');
  void touchTokenLastUsed(db, 'tok-1', 'api', { now: NOW, sink: sink().s });
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(sent.length, 1);
});

Deno.test('touchTokenLastUsed: an error or a throw is a warn row, never a rejection', async () => {
  for (const mode of ['error', 'throw'] as const) {
    const { db } = lazyDb(mode);
    const { s, rows } = sink();
    await touchTokenLastUsed(db, 'tok-1', 'mcp', { now: NOW, sink: s });
    assertEquals(rows.length, 1);
    assertEquals(rows[0].function_name, 'mcp');
    assertEquals(rows[0].code, 'token_last_used_update_failed');
    assertEquals((rows[0].context as Record<string, unknown>).severity, 'warn');
  }
});

Deno.test('touchTokenLastUsed hands the work to EdgeRuntime.waitUntil when present', async () => {
  const kept: Promise<unknown>[] = [];
  const g = globalThis as { EdgeRuntime?: unknown };
  const before = g.EdgeRuntime;
  g.EdgeRuntime = { waitUntil: (p: Promise<unknown>) => { kept.push(p); } };
  try {
    const p = touchTokenLastUsed(lazyDb('ok').db, 'tok-1', 'api', { now: NOW, sink: sink().s });
    assertEquals(kept.length, 1);
    assertEquals(kept[0], p);
    await p;
  } finally {
    g.EdgeRuntime = before;
  }
});
