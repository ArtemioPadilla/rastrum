/**
 * Cron-only Edge Functions must actually be scheduled.
 *
 * A function deployed as cron-only (deploy-functions.yml CRON_ONLY) or gated
 * by requireCronSecret() does nothing unless something calls it. Nothing
 * fails when the schedule is missing: recompute-taxa-cache shipped with a
 * "nightly 03:00" comment and no pg_cron job, so probable_taxa_cache never
 * refreshed (docs/autonomy-audit-2026-12-19.md, S8).
 *
 * Every such function needs a cron.schedule() call in the SQL files below,
 * or an ALLOWLIST entry saying why not. Header correctness of those calls is
 * cron-secret-headers.test.ts's job.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SQL_FILES = [
  'docs/specs/infra/cron-schedules.sql',
  'docs/specs/infra/supabase-schema.sql',
];

const ALLOWLIST: Record<string, string> = {
  'enrich-taxon':
    'Batch mode is fired by .github/workflows/enrich-taxa.yml; single mode by identify.',
  'weekly-expert-lottery':
    'Awards karma to users; scheduling it is an owner decision.',
  'sync-gbif-regional-baseline':
    'Deployed with gateway JWT verification (not in CRON_ONLY or config.toml '
    + 'verify_jwt = false), so a cron call would 401 before the function runs.',
  'enrich-environment':
    'User-facing (JWT); its X-Cron-Secret path is for Edge Function callers, not a schedule.',
};

function stripSqlComments(sql: string): string {
  return sql.replace(/(^|\s)--.*$/gm, '$1');
}

function scheduledFunctions(): Set<string> {
  const fns = new Set<string>();
  for (const file of SQL_FILES) {
    const sql = stripSqlComments(readFileSync(join(ROOT, file), 'utf8'));
    for (const raw of sql.split(/cron\.schedule\s*\(/).slice(1)) {
      const segment = raw.split(/cron\.(?:un)?schedule\s*\(/)[0];
      for (const m of segment.matchAll(/\/functions\/v1\/([a-z0-9-]+)/g)) fns.add(m[1]);
      for (const m of segment.matchAll(/v_base\s*\|\|\s*'\/([a-z0-9-]+)'/g)) fns.add(m[1]);
    }
  }
  return fns;
}

function cronOnlyList(): string[] {
  const yml = readFileSync(join(ROOT, '.github/workflows/deploy-functions.yml'), 'utf8');
  const m = yml.match(/CRON_ONLY="([^"$]+)"/);
  if (!m) throw new Error('CRON_ONLY list not found in deploy-functions.yml');
  return m[1].trim().split(/\s+/);
}

function cronSecretGated(): string[] {
  const dir = join(ROOT, 'supabase/functions');
  return readdirSync(dir).filter((fn) => {
    const entry = join(dir, fn, 'index.ts');
    return existsSync(entry) && /requireCronSecret\s*\(/.test(readFileSync(entry, 'utf8'));
  });
}

describe('cron-only Edge Functions have a schedule', () => {
  const scheduled = scheduledFunctions();
  const cronOnly = cronOnlyList();
  const inScope = new Set([...cronOnly, ...cronSecretGated()]);

  it('parses the inputs (sanity)', () => {
    expect(cronOnly.length).toBeGreaterThanOrEqual(10);
    expect(cronOnly).toContain('recompute-taxa-cache');
    expect(scheduled).toContain('weekly-digest');
  });

  it('recompute-taxa-cache is scheduled', () => {
    expect(scheduled).toContain('recompute-taxa-cache');
  });

  it('every cron-only function is scheduled or allowlisted', () => {
    const missing = [...inScope].filter((fn) => !scheduled.has(fn) && !(fn in ALLOWLIST));
    expect(missing).toEqual([]);
  });

  it('allowlist entries are still unscheduled and still in scope', () => {
    for (const fn of Object.keys(ALLOWLIST)) {
      expect(scheduled.has(fn), `${fn} is scheduled now — remove it from ALLOWLIST`).toBe(false);
      expect(inScope.has(fn), `${fn} is no longer cron-only — remove it from ALLOWLIST`).toBe(true);
    }
  });

  it('enrich-taxon is still called from a workflow', () => {
    const dir = join(ROOT, '.github/workflows');
    const callers = readdirSync(dir).filter((f) =>
      /\/functions\/v1\/enrich-taxon\b/.test(readFileSync(join(dir, f), 'utf8')));
    expect(callers.length).toBeGreaterThan(0);
  });
});
