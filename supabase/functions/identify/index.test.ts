import { assertEquals, assert } from '@std/assert';
import { handler } from './index.ts';

const URL = 'http://localhost/functions/v1/identify';

Deno.test('identify: GET → 405 (POST-only)', async () => {
  const res = await handler(new Request(URL, { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('identify: OPTIONS → 204 (CORS preflight)', async () => {
  const res = await handler(new Request(URL, { method: 'OPTIONS' }));
  assertEquals(res.status, 204);
  assert(res.headers.get('access-control-allow-methods')?.includes('POST'));
});

Deno.test('identify: POST with malformed JSON → 400', async () => {
  const res = await handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer fake' },
    body: '{not json',
  }));
  assertEquals(res.status, 400);
});

Deno.test('identify: POST missing observation_id/image → 400', async () => {
  const res = await handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer fake' },
    body: JSON.stringify({}),
  }));
  assertEquals(res.status, 400);
});

// TODO: happy-path (cascade success) requires a real PlantNet/Claude/supabase
// stub — out of scope for Tier 1a smoke. Covered by vision-providers-smoke
// nightly probe + the existing _shared/vision-provider.test.ts unit tests.
Deno.test.ignore('identify: happy path → 200 with cascade_attempts', () => {});

// S10: a retired model id must reach function_errors, not just degrade to
// "no result". BYO key + force_provider keeps the run free of DB env.
import { setErrorSinkClientForTests, type ErrorSinkClient } from '../_shared/error-reporter.ts';

Deno.test('identify: retired Claude model → vision_model_unavailable row, same fallback response', async () => {
  const rows: Array<Record<string, unknown>> = [];
  const sink: ErrorSinkClient = {
    from: () => ({ insert: (row) => { rows.push(row); return Promise.resolve({ error: null }); } }),
  };
  setErrorSinkClientForTests(sink);
  // Other test files leave these set; without them identify makes no DB
  // client (no anon rate-limit round trip, no auth refresh timer).
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(new Response(
    '{"type":"error","error":{"type":"not_found_error","message":"model: claude-haiku-4-5"}}',
    { status: 404 },
  ));
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        force_provider: 'claude_haiku',
        client_keys: { anthropic: 'sk-ant-api03-test-key' },
      }),
    }));
    assertEquals(res.status, 200);
    assertEquals((await res.json()).error, 'identification_failed');
  } finally {
    globalThis.fetch = originalFetch;
    setErrorSinkClientForTests(undefined);
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  assertEquals(rows.length, 1);
  assertEquals(rows[0].function_name, 'identify');
  assertEquals(rows[0].code, 'vision_model_unavailable');
  assertEquals(rows[0].context, {
    provider_kind: 'api_key',
    model: 'claude-haiku-4-5',
    http_status: 404,
    reason: 'model_not_found',
    severity: 'error',
  });
  assert(!JSON.stringify(rows[0]).includes('sk-ant-api03-test-key'), 'key must never be recorded');
});

Deno.test('identify: the AI provider gets an approximate place, never the precise point', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (_url, init) => {
    sent.push(String(init?.body ?? ''));
    return Promise.resolve(new Response(JSON.stringify({ content: [{ type: 'text', text: '{}' }] }), { status: 200 }));
  };
  try {
    const call = (location: unknown) => handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        force_provider: 'claude_haiku',
        client_keys: { anthropic: 'sk-ant-api03-test-key' },
        location,
      }),
    }));
    await call({ lat: 19.43261, lng: -99.13321 });
    await call({ lat: null, lng: -99.13321 });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  assertEquals(sent.length, 2);
  assert(sent[0].includes('Approximate location: 19.4, -99.2.'), sent[0].slice(0, 600));
  for (const body of sent) assert(!/19\.43|99\.13/.test(body), 'precise coordinates sent');
  assert(!sent[1].includes('location'));
});

// A forced PlantNet call that PlantNet could not answer (auth, quota, 5xx)
// says so in cascade_attempts; a 4xx about the photo stays a plain no-result.
for (const [plantnetStatus, attempts] of [
  [401, [{ provider: 'plantnet', confidence: null, error: 'HTTP 401' }]],
  [429, [{ provider: 'plantnet', confidence: null, error: 'HTTP 429' }]],
  [503, [{ provider: 'plantnet', confidence: null, error: 'HTTP 503' }]],
  [404, undefined],
  [400, undefined],
  [413, undefined],
] as const) {
  Deno.test(`identify: forced PlantNet answering ${plantnetStatus} → plantnet_no_result, attempts ${attempts ? 'carry the failure' : 'absent'}`, async () => {
    const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
    for (const [k] of savedEnv) Deno.env.delete(k);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve(new Response('{}', { status: plantnetStatus }));
    let body: Record<string, unknown>;
    try {
      const res = await handler(new Request(URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          observation_id: 'cascade-only',
          image_data: 'data:image/jpeg;base64,/9j/4AAQ',
          force_provider: 'plantnet',
          client_keys: { plantnet: 'pn-test-key' },
        }),
      }));
      assertEquals(res.status, 200);
      body = await res.json();
    } finally {
      globalThis.fetch = originalFetch;
      for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
    }
    assertEquals(body.error, 'plantnet_no_result');
    assertEquals(body.cascade_attempts, attempts);
    assert(!JSON.stringify(body).includes('pn-test-key'), 'key must never be answered');
  });
}

Deno.test('identify: forced PlantNet with no key → the attempt says "no key", nothing is fetched', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'PLANTNET_API_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = () => { fetched++; return Promise.resolve(new Response('{}', { status: 500 })); };
  let body: Record<string, unknown>;
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        force_provider: 'plantnet',
      }),
    }));
    body = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  assertEquals(fetched, 0);
  assertEquals(body.cascade_attempts, [{ provider: 'plantnet', confidence: null, error: 'no key' }]);
});

Deno.test('identify: cascade with a plant hint — a PlantNet that could not answer is an errored attempt', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(new Response('{}', { status: 429 }));
  let body: Record<string, unknown>;
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        cascade: true,
        user_hint: 'fungi',
        client_keys: { plantnet: 'pn-test-key' },
      }),
    }));
    body = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  const attempts = body.cascade_attempts as Array<{ provider: string; error?: string }>;
  assertEquals(attempts.find((a) => a.provider === 'plantnet')?.error, 'HTTP 429');
  assert(!JSON.stringify(body).includes('pn-test-key'), 'key must never be answered');
});

// A Claude call that could not answer says so in cascade_attempts with a
// status or a fixed word only, never the provider's text.
const ECHO = 'echo-sk-ant-api03-test-key request body';
for (const [label, upstream, attempts] of [
  ['529 overloaded', () => new Response(ECHO, { status: 529 }), [{ provider: 'claude_haiku', confidence: null, error: 'HTTP 529' }]],
  ['429 rate limited', () => new Response(ECHO, { status: 429 }), [{ provider: 'claude_haiku', confidence: null, error: 'HTTP 429' }]],
  ['401 on the only credential', () => new Response(ECHO, { status: 401 }), [{ provider: 'claude_haiku', confidence: null, error: 'unauthorized' }]],
  ['a retired model', () => new Response('{"error":{"type":"not_found_error","message":"model: claude-haiku-4-5"}}', { status: 404 }), [{ provider: 'claude_haiku', confidence: null, error: 'model_unavailable' }]],
  ['the request failing', () => Promise.reject(new TypeError(ECHO)), [{ provider: 'claude_haiku', confidence: null, error: 'request_failed' }]],
  ['400 about the photo', () => new Response(ECHO, { status: 400 }), undefined],
  ['400 for a spent account', () => new Response('{"error":{"message":"Your credit balance is too low"}}', { status: 400 }), [{ provider: 'claude_haiku', confidence: null, error: 'billing' }]],
  ['an answer naming nothing', () => new Response(JSON.stringify({ content: [{ type: 'text', text: '{}' }] }), { status: 200 }), undefined],
] as const) {
  Deno.test(`identify: forced Claude, ${label} → attempts ${attempts ? attempts[0].error : 'absent'}`, async () => {
    const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
    for (const [k] of savedEnv) Deno.env.delete(k);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => upstream()) as typeof fetch;
    let body: Record<string, unknown>;
    try {
      const res = await handler(new Request(URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          observation_id: 'cascade-only',
          image_data: 'data:image/jpeg;base64,/9j/4AAQ',
          force_provider: 'claude_haiku',
          client_keys: { anthropic: 'sk-ant-api03-test-key' },
        }),
      }));
      assertEquals(res.status, 200);
      body = await res.json();
    } finally {
      globalThis.fetch = originalFetch;
      for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
    }
    assertEquals(body.error, 'identification_failed');
    assertEquals(body.cascade_attempts, attempts);
    assert(!JSON.stringify(body).includes('sk-ant-api03-test-key'), 'key must never be answered');
    assert(!JSON.stringify(body).includes('echo'), 'provider text must never be answered');
  });
}

Deno.test('identify: cascade, Claude 529 → an errored claude_haiku attempt', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(new Response(ECHO, { status: 529 }));
  let body: Record<string, unknown>;
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        cascade: true,
        user_hint: 'animal',
        client_keys: { anthropic: 'sk-ant-api03-test-key' },
      }),
    }));
    body = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  const attempts = body.cascade_attempts as Array<{ provider: string; error?: string }>;
  assertEquals(attempts.find((a) => a.provider === 'claude_haiku')?.error, 'HTTP 529');
  assert(!JSON.stringify(body).includes('echo'), 'provider text must never be answered');
});

Deno.test('identify: cascade, PlantNet wins and Claude is aborted → no errored attempt', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('plantnet')) {
      return Promise.resolve(new Response(JSON.stringify({ results: [{
        score: 0.95,
        species: { scientificNameWithoutAuthor: 'Quercus rugosa', commonNames: [], family: { scientificNameWithoutAuthor: 'Fagaceae' } },
      }] }), { status: 200 }));
    }
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(new DOMException('The signal has been aborted', 'AbortError')));
    });
  }) as typeof fetch;
  let body: Record<string, unknown>;
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        cascade: true,
        user_hint: 'plant',
        client_keys: { anthropic: 'sk-ant-api03-test-key', plantnet: 'pn-test-key' },
      }),
    }));
    body = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  assertEquals(body.scientific_name, 'Quercus rugosa');
  const attempts = body.cascade_attempts as Array<{ provider: string; error?: string }>;
  assertEquals(attempts.some((a) => a.error), false);
});

Deno.test('identify: failureWordForThrow', async () => {
  const { failureWordForThrow, RACE_TIMED_OUT } = await import('./index.ts');
  assertEquals(failureWordForThrow(undefined), 'request_failed');
  assertEquals(failureWordForThrow(new AbortController().signal), 'request_failed');
  const won = new AbortController(); won.abort();
  assertEquals(failureWordForThrow(won.signal), null);
  const late = new AbortController(); late.abort(RACE_TIMED_OUT);
  assertEquals(failureWordForThrow(late.signal), 'timeout');
});

Deno.test('identify: runServerCascade records only fixed words, and a timed-out runner', async () => {
  const { runServerCascade, RunnerFailure, RACE_TIMED_OUT } = await import('./index.ts');
  const out = await runServerCascade({
    leaky: () => Promise.reject(new TypeError('error sending request for url (https://x.test/?api-key=SECRET123)')),
    word: () => Promise.reject(new RunnerFailure('HTTP 429')),
    slow: (signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () =>
        reject(signal.reason === RACE_TIMED_OUT ? new RunnerFailure('timeout') : new Error('aborted')));
    }),
  }, 0.7, 20);
  const byId = Object.fromEntries(out.attempts.map((a) => [a.provider, a.error]));
  assertEquals(byId, { leaky: 'request_failed', word: 'HTTP 429', slow: 'timeout' });
  assert(!JSON.stringify(out).includes('SECRET123'));
});

Deno.test('identify: cascade, a PlantNet request that fails never answers its URL', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL) =>
    Promise.reject(new TypeError(`error sending request for url (${String(input)})`));
  let body: Record<string, unknown>;
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        cascade: true,
        user_hint: 'plant',
        client_keys: { plantnet: 'pn-test-key' },
      }),
    }));
    body = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  const attempts = body.cascade_attempts as Array<{ provider: string; error?: string }>;
  assertEquals(attempts.find((a) => a.provider === 'plantnet')?.error, 'request_failed');
  assert(!JSON.stringify(body).includes('pn-test-key'), 'key must never be answered');
});

Deno.test('identify: a sponsor or pool credential that cannot be used is provider_config', async () => {
  const { callViaProvider } = await import('./index.ts');
  for (const cred of [
    { kind: 'bedrock', secret: 'not-json', model: 'm', endpoint: null },
    { kind: 'vertex_ai', secret: '   ', model: 'm', endpoint: null },
    { kind: 'not_a_kind', secret: 'x', model: 'm', endpoint: null },
  ]) {
    const failure: { error?: string } = {};
    // deno-lint-ignore no-explicit-any
    const out = await callViaProvider(new Uint8Array([1]), 'image/jpeg', { failure }, cred as any);
    assertEquals(out, null);
    assertEquals(failure.error, 'provider_config', cred.kind);
  }
});

Deno.test('identify: default race, Claude 529 → an errored claude_haiku attempt', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(new Response(ECHO, { status: 529 }));
  let body: Record<string, unknown>;
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        user_hint: 'animal',
        client_keys: { anthropic: 'sk-ant-api03-test-key' },
      }),
    }));
    body = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  const attempts = body.cascade_attempts as Array<{ provider: string; error?: string }>;
  assertEquals(attempts.find((a) => a.provider === 'claude_haiku')?.error, 'HTTP 529');
});

Deno.test('identify: default race, PlantNet 429 → an errored plantnet attempt', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(new Response('{}', { status: 429 }));
  let body: Record<string, unknown>;
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        user_hint: 'plant',
        client_keys: { plantnet: 'pn-test-key' },
      }),
    }));
    body = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  const attempts = body.cascade_attempts as Array<{ provider: string; error?: string }>;
  assertEquals(attempts.find((a) => a.provider === 'plantnet')?.error, 'HTTP 429');
});

Deno.test('identify: default race that finds a result answers the single winning attempt', async () => {
  const savedEnv = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  for (const [k] of savedEnv) Deno.env.delete(k);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).includes('plantnet')) {
      return Promise.resolve(new Response(JSON.stringify({ results: [{
        score: 0.95,
        species: { scientificNameWithoutAuthor: 'Quercus rugosa', commonNames: [], family: { scientificNameWithoutAuthor: 'Fagaceae' } },
      }] }), { status: 200 }));
    }
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  }) as typeof fetch;
  let body: Record<string, unknown>;
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        observation_id: 'cascade-only',
        image_data: 'data:image/jpeg;base64,/9j/4AAQ',
        user_hint: 'plant',
        client_keys: { anthropic: 'sk-ant-api03-test-key', plantnet: 'pn-test-key' },
      }),
    }));
    body = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of savedEnv) if (v !== undefined) Deno.env.set(k, v);
  }
  assertEquals(body.cascade_attempts, [{ provider: 'plantnet', confidence: 0.95 }]);
});
