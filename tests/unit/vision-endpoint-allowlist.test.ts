/**
 * A sponsor credential's `endpoint` decides where photos and coordinates go.
 * The allowlist lives twice: ENDPOINT_PATTERNS in the Edge Functions and
 * public.ai_endpoint_allowed() in the schema (a CHECK on sponsor_credentials).
 * This keeps the two identical and pins the accepted shapes per kind; the
 * same cases run against the database in tests/sql/rls.sql (pools3-7).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ENDPOINT_PATTERNS,
  isAllowedEndpoint,
  buildProvider,
  type CredentialKind,
} from '../../supabase/functions/_shared/vision-provider';

const schema = readFileSync(resolve(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');

function sqlPatterns(): Record<string, string> {
  const fn = schema.slice(schema.indexOf('CREATE OR REPLACE FUNCTION public.ai_endpoint_allowed('));
  const body = fn.slice(0, fn.indexOf('$$;'));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/WHEN '([a-z_]+)'\s+THEN p_endpoint ~ '([^']+)'/g)) out[m[1]] = m[2];
  return out;
}

const CASES: Array<[CredentialKind, string, boolean]> = [
  ['azure_openai',   'https://res.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-02-01', true],
  ['azure_openai',   'https://res.cognitiveservices.azure.com/openai/deployments/d/chat/completions', true],
  ['azure_openai',   'https://example.com/openai.azure.com/', false],
  ['azure_openai',   'https://res.openai.azure.com.example.com/', false],
  ['azure_openai',   'https://user@res.openai.azure.com/', false],
  ['azure_openai',   'http://res.openai.azure.com/', false],
  ['openai_api_key', 'https://api.openai.com/v1/chat/completions', true],
  ['openai_api_key', 'https://api.openai.com.example.com/v1/', false],
  ['bedrock',        'us-east-1', true],
  ['bedrock',        'us-gov-west-1', true],
  ['bedrock',        'example.com/x#', false],
  ['vertex_ai',      'us-central1', true],
  ['vertex_ai',      'europe-west4', true],
  ['vertex_ai',      'example.com/x?', false],
  ['api_key',        'https://example.com/', false],
  ['oauth_token',    'https://example.com/', false],
  ['gemini_api_key', 'https://example.com/', false],
];

describe('sponsor credential endpoint allowlist', () => {
  it('the schema and the Edge Functions allow the same patterns', () => {
    const sql = sqlPatterns();
    const ts = Object.fromEntries(
      Object.entries(ENDPOINT_PATTERNS)
        .filter(([, re]) => re !== null)
        .map(([k, re]) => [k, (re as RegExp).source.replace(/\\\//g, '/')]),
    );
    expect(Object.keys(sql).length).toBeGreaterThan(0);
    expect(sql).toEqual(ts);
  });

  it.each(CASES)('%s %s → %s', (kind, endpoint, ok) => {
    expect(isAllowedEndpoint(kind, endpoint)).toBe(ok);
  });

  it('no endpoint is always fine (the provider default is used)', () => {
    for (const kind of Object.keys(ENDPOINT_PATTERNS) as CredentialKind[]) {
      expect(isAllowedEndpoint(kind, null)).toBe(true);
      expect(isAllowedEndpoint(kind, '')).toBe(true);
    }
  });

  it('buildProvider refuses a stored endpoint that is not allowed', () => {
    expect(() => buildProvider({ kind: 'openai_api_key', secret: 'x', model: 'm', endpoint: 'https://example.com/v1/' }))
      .toThrow(/endpoint not allowed/);
    expect(() => buildProvider({ kind: 'openai_api_key', secret: 'x', model: 'm', endpoint: null })).not.toThrow();
  });
});
