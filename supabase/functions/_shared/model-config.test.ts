import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { defaultBedrockModel, defaultClaudeModel, MODEL_DEFAULTS, readEnvList } from './model-config.ts';
import {
  assertValidModel,
  bedrockModelId,
  buildProvider,
  classifyModelUnavailable,
  validModelsFor,
  VALID_MODELS,
  type CredentialKind,
  type ModelUnavailableInfo,
  type VisionInput,
} from './vision-provider.ts';
import { defaultModelFor } from './vision-validate.ts';

async function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const before: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    before[k] = Deno.env.get(k);
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
    }
  }
}

async function withFetch(res: () => Response, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(res());
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const INPUT: Omit<VisionInput, 'onModelUnavailable'> = {
  imageBase64: 'AAAA',
  mimeType: 'image/jpeg',
  systemPrompt: 'sys',
  userText: 'id',
};

// ── defaults are unchanged when no env is set ───────────────────────

Deno.test('model defaults: unset env keeps today\'s ids', async () => {
  await withEnv({
    VISION_DEFAULT_CLAUDE_MODEL: undefined,
    VISION_DEFAULT_BEDROCK_MODEL: undefined,
    VISION_DEFAULT_MODEL_GEMINI_API_KEY: undefined,
  }, () => {
    assertEquals(defaultClaudeModel(), 'claude-haiku-4-5');
    assertEquals(defaultBedrockModel(), 'us.anthropic.claude-haiku-4-5-v1:0');
    assertEquals(bedrockModelId(''), MODEL_DEFAULTS.bedrock);
    assertEquals(defaultModelFor('gemini_api_key'), 'gemini-2.0-flash-exp');
    assertEquals(defaultModelFor('api_key'), 'claude-haiku-4-5-20251001');
  });
});

Deno.test('model defaults: blank env is ignored', async () => {
  await withEnv({ VISION_DEFAULT_CLAUDE_MODEL: '   ' }, () => {
    assertEquals(defaultClaudeModel(), 'claude-haiku-4-5');
  });
});

Deno.test('model defaults: env overrides each default', async () => {
  await withEnv({
    VISION_DEFAULT_CLAUDE_MODEL: 'claude-haiku-9',
    VISION_DEFAULT_BEDROCK_MODEL: 'us.anthropic.claude-haiku-9-v1:0',
    VISION_DEFAULT_MODEL_GEMINI_API_KEY: 'gemini-9-flash',
  }, () => {
    assertEquals(defaultClaudeModel(), 'claude-haiku-9');
    assertEquals(bedrockModelId(''), 'us.anthropic.claude-haiku-9-v1:0');
    assertEquals(defaultModelFor('gemini_api_key'), 'gemini-9-flash');
  });
});

Deno.test('defaultModelFor: the shared Claude/Bedrock knobs move the probe defaults too', async () => {
  await withEnv({
    VISION_DEFAULT_CLAUDE_MODEL: 'claude-haiku-9',
    VISION_DEFAULT_BEDROCK_MODEL: 'us.anthropic.claude-haiku-9-v1:0',
    VISION_DEFAULT_MODEL_OAUTH_TOKEN: undefined,
    VISION_DEFAULT_MODEL_API_KEY: 'claude-sonnet-9',
  }, () => {
    assertEquals(defaultModelFor('oauth_token'), 'claude-haiku-9');
    assertEquals(defaultModelFor('api_key'), 'claude-sonnet-9');
    assertEquals(defaultModelFor('bedrock'), 'us.anthropic.claude-haiku-9-v1:0');
    assertEquals(defaultModelFor('openai_api_key'), 'gpt-4o-mini');
  });
});

Deno.test('readEnvList trims and drops empties', async () => {
  await withEnv({ X_TEST_LIST: ' a, ,b ,' }, () => {
    assertEquals(readEnvList('X_TEST_LIST'), ['a', 'b']);
  });
});

// ── VALID_MODELS can be extended from env ───────────────────────────

Deno.test('validModelsFor: env extras extend, never replace, the built-in list', async () => {
  await withEnv({ VISION_EXTRA_MODELS_GEMINI_API_KEY: undefined }, () => {
    assertEquals(validModelsFor('gemini_api_key'), VALID_MODELS.gemini_api_key);
  });
  await withEnv({ VISION_EXTRA_MODELS_GEMINI_API_KEY: 'gemini-3-flash, gemini-2.0-flash' }, () => {
    const list = validModelsFor('gemini_api_key')!;
    assertEquals(list.includes('gemini-3-flash'), true);
    assertEquals(list.filter((m) => m === 'gemini-2.0-flash').length, 1);
    assertValidModel('gemini_api_key', 'gemini-3-flash');
  });
  assertEquals(validModelsFor('azure_openai'), undefined);
});

Deno.test('assertValidModel still rejects an id that is in neither list', async () => {
  await withEnv({ VISION_EXTRA_MODELS_OPENAI_API_KEY: 'gpt-9' }, () => {
    let threw = false;
    try { assertValidModel('openai_api_key', 'gpt-typo'); } catch { threw = true; }
    assertEquals(threw, true);
  });
});

// ── "model not found / retired" classification ──────────────────────

Deno.test('classifyModelUnavailable recognises each provider\'s answer', () => {
  const cases: Array<[number, string, string | null]> = [
    [404, '{"type":"error","error":{"type":"not_found_error","message":"model: claude-3-haiku-20240307"}}', 'model_not_found'],
    [404, '{"error":{"code":"model_not_found","message":"The model `gpt-4-vision-preview` does not exist"}}', 'model_not_found'],
    [404, '{"error":{"message":"The model `gpt-4-vision-preview` has been deprecated"}}', 'model_retired'],
    [404, '{"error":{"code":404,"message":"models/gemini-1.5-pro is not found for API version v1beta","status":"NOT_FOUND"}}', 'model_not_found'],
    [400, '{"message":"The provided model identifier is invalid."}', 'model_not_found'],
    [400, '{"message":"This model version has reached the end of its life. Please refer to the AWS documentation for more details."}', 'model_retired'],
    [404, '{"error":{"code":"DeploymentNotFound","message":"The API deployment for this resource does not exist."}}', 'model_not_found'],
    [410, '{"error":"model gone"}', 'model_not_found'],
  ];
  for (const [status, body, want] of cases) {
    assertEquals(classifyModelUnavailable(status, body), want, `${status} ${body}`);
  }
});

Deno.test('classifyModelUnavailable ignores auth, rate limits, outages and unrelated 400s', () => {
  assertEquals(classifyModelUnavailable(401, 'model not found'), null);
  assertEquals(classifyModelUnavailable(403, 'no access to model'), null);
  assertEquals(classifyModelUnavailable(429, 'model overloaded'), null);
  assertEquals(classifyModelUnavailable(500, 'model not found'), null);
  assertEquals(classifyModelUnavailable(400, '{"message":"max_tokens: 99999 > 8192, the maximum for this model"}'), null);
  assertEquals(classifyModelUnavailable(404, 'Not Found'), null);
});

// ── providers report, and still return null ────────────────────────

const PROVIDER_CASES: Array<{ kind: CredentialKind; secret: string; endpoint: string | null; status: number; body: string }> = [
  { kind: 'api_key', secret: 'sk-ant-api03-x', endpoint: null, status: 404,
    body: '{"type":"error","error":{"type":"not_found_error","message":"model: claude-old"}}' },
  { kind: 'openai_api_key', secret: 'sk-x', endpoint: null, status: 404,
    body: '{"error":{"code":"model_not_found","message":"The model `gpt-old` does not exist"}}' },
  { kind: 'gemini_api_key', secret: 'AIzaX', endpoint: null, status: 404,
    body: '{"error":{"message":"models/gemini-old is not found for API version v1beta"}}' },
  { kind: 'bedrock', secret: '{"accessKeyId":"a","secretAccessKey":"b"}', endpoint: null, status: 400,
    body: '{"message":"The provided model identifier is invalid."}' },
  { kind: 'azure_openai', secret: 'k', endpoint: 'https://x.openai.azure.com/openai/deployments/d/chat/completions', status: 404,
    body: '{"error":{"code":"DeploymentNotFound","message":"deployment does not exist"}}' },
];

for (const c of PROVIDER_CASES) {
  Deno.test(`${c.kind}: retired model → onModelUnavailable fires, identify() still returns null`, async () => {
    const seen: ModelUnavailableInfo[] = [];
    await withFetch(() => new Response(c.body, { status: c.status }), async () => {
      const provider = buildProvider({ kind: c.kind, secret: c.secret, model: 'old-model', endpoint: c.endpoint });
      const result = await provider.identify({ ...INPUT, onModelUnavailable: (i) => { seen.push(i); } });
      assertEquals(result, null);
    });
    assertEquals(seen.length, 1);
    assertEquals(seen[0].kind, c.kind);
    assertEquals(seen[0].status, c.status);
  });
}

Deno.test('provider: a 500 does not fire onModelUnavailable', async () => {
  const seen: ModelUnavailableInfo[] = [];
  await withFetch(() => new Response('upstream model error not found', { status: 500 }), async () => {
    const provider = buildProvider({ kind: 'api_key', secret: 'sk-ant-api03-x', model: 'm', endpoint: null });
    assertEquals(await provider.identify({ ...INPUT, onModelUnavailable: (i) => { seen.push(i); } }), null);
  });
  assertEquals(seen.length, 0);
});

Deno.test('provider: a throwing callback never changes the result', async () => {
  await withFetch(() => new Response('{"error":{"type":"not_found_error","message":"model: x"}}', { status: 404 }), async () => {
    const provider = buildProvider({ kind: 'api_key', secret: 'sk-ant-api03-x', model: 'x', endpoint: null });
    const r = await provider.identify({ ...INPUT, onModelUnavailable: () => { throw new Error('sink down'); } });
    assertEquals(r, null);
  });
});
