/**
 * identifications.source parity (autonomy plan 1.8).
 *
 * Four lists name the same thing and drifted apart: the plugin ids the client
 * writes as `identifications.source` (Identifier.id, see types.ts), the
 * `identifications_source_check` CHECK, the upsert_primary_identification()
 * mirror list, and the confidence ceiling / source-trust tables. Drift had two
 * silent effects: inserts from webllm_phi35_vision, onnx_gemma4_vision and
 * speciesnet_distilled failed the CHECK (sync.ts only warns), and the ceiling
 * was keyed `speciesnet`, so ceilingForSource('speciesnet_distilled') was 1.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootstrapIdentifiers } from '../../src/lib/identifiers/index';
import { CONFIDENCE_CEILING, ceilingForSource } from '../../src/lib/confidence-ceiling';
import { sourceTrustRank } from '../../src/lib/source-trust';

const SCHEMA = readFileSync(join(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');

// Allowed in the CHECK without being a registered client plugin id.
const NON_REGISTRY_SOURCES: Record<string, string> = {
  human: 'observer / community identifications',
  claude_sonnet: 'server cascade and claude plugin model variant',
  onnx_offline: 'legacy on-device source; rows may exist',
  phi_vision: 'legacy id of webllm_phi35_vision; rows may exist',
  speciesnet_distilled: 'removed on-device plugin; kept so any existing rows stay valid',
  bedrock: 'M32 provider kind (server-side)',
  openai: 'M32 provider kind (server-side)',
  azure_openai: 'M32 provider kind (server-side)',
  gemini: 'M32 provider kind (server-side)',
  vertex_ai: 'M32 provider kind (server-side)',
};

// CONFIDENCE_CEILING keys that are not persisted sources.
const CEILING_ALIASES = new Set(['speciesnet']);

function quotedList(block: string): string[] {
  return [...block.replace(/--.*$/gm, '').matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]);
}

function lastMatch(re: RegExp, label: string): string {
  const all = [...SCHEMA.matchAll(re)];
  if (all.length === 0) throw new Error(`${label} not found in supabase-schema.sql`);
  return all[all.length - 1][1];
}

const checkList = quotedList(lastMatch(
  /ADD CONSTRAINT identifications_source_check\s+CHECK \(source IN \(([\s\S]*?)\)\);/g,
  'identifications_source_check',
));
const createTableList = quotedList(lastMatch(
  /CREATE TABLE IF NOT EXISTS public\.identifications \([\s\S]*?CHECK \(source IN \(([\s\S]*?)\)\)/g,
  'identifications CREATE TABLE',
));
const rpcList = quotedList(lastMatch(
  /p_source NOT IN \(([\s\S]*?)\)\s*THEN/g,
  'upsert_primary_identification mirror list',
));

const plugins = bootstrapIdentifiers().list();
const pluginIds = plugins.map((p) => p.id);
const CHECK = new Set(checkList);

describe('identifications.source parity', () => {
  it('parses the inputs (sanity)', () => {
    expect(checkList.length).toBeGreaterThanOrEqual(10);
    expect(pluginIds.length).toBeGreaterThanOrEqual(7);
  });

  it('CHECK, CREATE TABLE and the RPC mirror list are the same set', () => {
    expect([...new Set(createTableList)].sort()).toEqual([...CHECK].sort());
    expect([...new Set(rpcList)].sort()).toEqual([...CHECK].sort());
  });

  it('every registered plugin id is an allowed source', () => {
    expect(pluginIds.filter((id) => !CHECK.has(id))).toEqual([]);
  });

  it('every allowed source is a plugin id or documented', () => {
    const extra = [...CHECK].filter((s) => !pluginIds.includes(s) && !(s in NON_REGISTRY_SOURCES));
    expect(extra).toEqual([]);
    for (const s of Object.keys(NON_REGISTRY_SOURCES)) {
      expect(CHECK.has(s), `${s} left the CHECK — drop it from NON_REGISTRY_SOURCES`).toBe(true);
    }
  });

  it("the ceiling table matches each plugin's declared confidence_ceiling", () => {
    for (const p of plugins) {
      const declared = p.capabilities.confidence_ceiling ?? 1;
      expect(ceilingForSource(p.id), p.id).toBe(declared);
    }
  });

  it('every ceiling key is an allowed source (or a documented alias)', () => {
    const stray = Object.keys(CONFIDENCE_CEILING).filter((k) => !CHECK.has(k) && !CEILING_ALIASES.has(k));
    expect(stray).toEqual([]);
  });

  it('every allowed source has a queue trust rank; capped sources rank as on-device', () => {
    expect([...CHECK].filter((s) => sourceTrustRank(s) === 3)).toEqual([]);
    for (const [s, ceiling] of Object.entries(CONFIDENCE_CEILING)) {
      if (ceiling < 1 && CHECK.has(s)) expect(sourceTrustRank(s), s).toBe(2);
    }
  });
});
