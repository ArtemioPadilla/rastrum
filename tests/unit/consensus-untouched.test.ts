/**
 * #1126 guard — proves the review_requested queue-routing change did
 * NOT perturb consensus / research-grade machinery. Pure string asserts
 * against the schema source; no DB.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(
  resolve(here, '../../docs/specs/infra/supabase-schema.sql'),
  'utf8',
);

// The live recompute_consensus is the last definition in the file (what
// scripts/schema-function-def.sh prints, and what an apply leaves in place).
// Its exact text is pinned: any change to it, even whitespace, fails here and
// has to be made on purpose, with this hash, as a consensus change.
const LIVE_RECOMPUTE_CONSENSUS_SHA256 =
  '2db192da6dc7e727ead1071b6296df7ded21a51d5cb1944db33e68e969b0b05a';

function liveDefinition(sql: string, name: string): string {
  const r = spawnSync('bash', [resolve(here, '../../scripts/schema-function-def.sh'), name], {
    input: sql,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('#1126 consensus + research-grade floor untouched', () => {
  it('keeps the live recompute_consensus byte for byte', () => {
    expect(sha256(liveDefinition(schema, 'recompute_consensus'))).toBe(LIVE_RECOMPUTE_CONSENSUS_SHA256);
  });

  it('the pin follows the live definition, not an earlier one', () => {
    const live = liveDefinition(schema, 'recompute_consensus');
    const altered = schema.replace(live.trimEnd(), live.trimEnd().replace('winning_score >= 2.0', 'winning_score >= 1.0'));
    expect(altered).not.toBe(schema);
    expect(sha256(liveDefinition(altered, 'recompute_consensus'))).not.toBe(LIVE_RECOMPUTE_CONSENSUS_SHA256);
    const withEarlier =
      'CREATE OR REPLACE FUNCTION public.recompute_consensus(p uuid)\nRETURNS void AS $$ BEGIN END; $$ LANGUAGE plpgsql;\n\n' + schema;
    expect(sha256(liveDefinition(withEarlier, 'recompute_consensus'))).toBe(LIVE_RECOMPUTE_CONSENSUS_SHA256);
  });

  it('keeps the research-grade floor guard verbatim', () => {
    expect(schema).toContain(
      'IF NEW.is_research_grade = true AND COALESCE(NEW.confidence, 0) < 0.4 THEN',
    );
  });
});

describe('#1126 validation_queue routing is read-only', () => {
  const m = schema.match(
    /CREATE OR REPLACE VIEW public\.validation_queue AS[\s\S]*?;\n/,
  );

  it('the view definition is locatable', () => {
    expect(m).not.toBeNull();
  });

  const viewDef = m ? m[0] : '';

  it('does not call recompute_consensus', () => {
    expect(viewDef).not.toContain('recompute_consensus');
  });

  it('still gates on the unchanged research-grade column', () => {
    expect(viewDef).toContain('COALESCE(i.is_research_grade, false) = false');
  });

  it('surfaces the new review_requested + kingdom columns', () => {
    expect(viewDef).toContain('o.review_requested');
    expect(viewDef).toContain('t.kingdom');
  });
});

describe('#1128 R3 validation_queue surfaces source, consensus untouched', () => {
  const m = schema.match(
    /CREATE OR REPLACE VIEW public\.validation_queue AS[\s\S]*?;\n/,
  );
  const viewDef = m ? m[0] : '';

  it('still does not call recompute_consensus', () => {
    expect(viewDef).not.toContain('recompute_consensus');
  });

  it('still gates on the unchanged research-grade column', () => {
    expect(viewDef).toContain('COALESCE(i.is_research_grade, false) = false');
  });

  it('still surfaces review_requested + kingdom', () => {
    expect(viewDef).toContain('o.review_requested');
    expect(viewDef).toContain('t.kingdom');
  });

  it('now also surfaces the current ID source (R3 surface)', () => {
    expect(viewDef).toContain('i.source');
  });

  it('keeps the consensus expert weighting + research-grade floor verbatim', () => {
    expect(sha256(liveDefinition(schema, 'recompute_consensus'))).toBe(LIVE_RECOMPUTE_CONSENSUS_SHA256);
    expect(schema).toContain(
      'IF NEW.is_research_grade = true AND COALESCE(NEW.confidence, 0) < 0.4 THEN',
    );
  });
});
