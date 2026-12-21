/**
 * Schema drift report (scripts/lib/schema-drift.ts): parsing fingerprints,
 * the three-way diff, allowlist matching, and what is printed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyAllowlist,
  diffFingerprints,
  driftCount,
  parseAllowlist,
  parseFingerprints,
  renderReport,
} from '../../scripts/lib/schema-drift';

const ROOT = join(__dirname, '../..');
const H1 = 'd1a824f7aab6effe3e737b1a72abed73';
const H2 = 'b45b4c4e05d87f44270145f0cb14b18f';

const FILE = [
  `table|public.observations|${H1}`,
  `column|public.observations.id|${H1}`,
  `function|public.badge_eligible_country_diversity(p_min integer)|${H1}`,
  `policy|public.observations.obs_public_read|${H1}`,
  'execute_grant|public.award_karma(uuid) to authenticated|',
].join('\n');

const PROD = [
  `table|public.observations|${H1}`,
  `column|public.observations.id|${H1}`,
  `column|public.observations.country_code|${H1}`,
  `function|public.badge_eligible_country_diversity(p_min integer)|${H2}`,
  `function|public.fill_observation_country_code()|${H1}`,
  `trigger|public.observations.trg_fill_observation_country_code|${H2}`,
  'execute_grant|public.fill_observation_country_code() to anon|',
  '',
].join('\n');

describe('parseFingerprints', () => {
  it('reads kind, name and md5, and tolerates a trailing newline and CRLF', () => {
    const f = parseFingerprints(`${FILE}\r\n`);
    expect(f.size).toBe(5);
    expect(f.get('policy public.observations.obs_public_read')).toBe(H1);
    expect(f.get('execute_grant public.award_karma(uuid) to authenticated')).toBe('');
  });

  it('keeps a "|" inside a quoted name', () => {
    const f = parseFingerprints(`column|public."we|ird".c|${H1}`);
    expect([...f.keys()]).toEqual(['column public."we|ird".c']);
  });

  it('rejects malformed and duplicate lines instead of reporting them as drift', () => {
    expect(() => parseFingerprints('table public.x')).toThrow(/malformed/);
    expect(() => parseFingerprints('table|public.x|not-an-md5')).toThrow(/malformed/);
    expect(() => parseFingerprints(`Table|public.x|${H1}`)).toThrow(/malformed/);
    expect(() => parseFingerprints(`table||${H1}`)).toThrow(/malformed/);
    expect(() => parseFingerprints(`table|public.x|${H1}\ntable|public.x|${H2}`)).toThrow(/repeats/);
  });

  it('never keeps more than kind, name and an md5', () => {
    expect(() => parseFingerprints('function|public.f()|SELECT secret FROM vault')).toThrow();
  });
});

describe('diffFingerprints', () => {
  const d = diffFingerprints(parseFingerprints(PROD), parseFingerprints(FILE));

  it('lists what exists only in production', () => {
    expect(d.onlyProd).toEqual([
      'column public.observations.country_code',
      'execute_grant public.fill_observation_country_code() to anon',
      'function public.fill_observation_country_code()',
      'trigger public.observations.trg_fill_observation_country_code',
    ]);
  });

  it('lists what exists only in the schema file', () => {
    expect(d.onlyFile).toEqual([
      'execute_grant public.award_karma(uuid) to authenticated',
      'policy public.observations.obs_public_read',
    ]);
  });

  it('lists objects in both whose definition differs (the #867 parameter default)', () => {
    expect(d.different).toEqual(['function public.badge_eligible_country_diversity(p_min integer)']);
  });

  it('finds nothing between identical sets', () => {
    const f = parseFingerprints(FILE);
    expect(driftCount(diffFingerprints(f, f))).toBe(0);
  });
});

describe('allowlist', () => {
  const drift = diffFingerprints(parseFingerprints(PROD), parseFingerprints(FILE));

  it('needs a justification on every entry', () => {
    expect(() => parseAllowlist('any table public.x')).toThrow(/justification/);
    expect(() => parseAllowlist('any table public.x  # justification:   ')).toThrow(/justification/);
    expect(() => parseAllowlist('sometimes table public.x  # justification: y')).toThrow(/<list>/);
    expect(() => parseAllowlist('any  # justification: y')).toThrow(/<list>/);
    expect(parseAllowlist('# comment\n\nany table public.x  # justification: managed by Supabase')).toHaveLength(1);
  });

  it('matches exact names, * patterns, and only the list named', () => {
    const allow = parseAllowlist([
      'only-in-production column public.observations.country_code  # justification: test',
      'any execute_grant public.fill_observation_country_code() to *  # justification: test',
      'only-in-schema function public.badge_eligible_country_diversity(*)  # justification: wrong list on purpose',
      'different policy public.nothing.*  # justification: stale',
    ].join('\n'));
    const r = applyAllowlist(drift, allow);
    expect(r.explained.onlyProd).toEqual([
      'column public.observations.country_code',
      'execute_grant public.fill_observation_country_code() to anon',
    ]);
    expect(r.unexplained.onlyProd).toEqual([
      'function public.fill_observation_country_code()',
      'trigger public.observations.trg_fill_observation_country_code',
    ]);
    // listed for only-in-schema, so it does not excuse a definition change
    expect(r.unexplained.different).toEqual(['function public.badge_eligible_country_diversity(p_min integer)']);
    expect(r.unused.map((e) => e.line)).toEqual([3, 4]);
  });

  it('treats regex characters in a pattern literally', () => {
    const allow = parseAllowlist('any function public.f(integer)  # justification: x');
    const d = diffFingerprints(parseFingerprints(`function|public.f(integer)|${H1}\nfunction|public.fXintegerX|${H1}`), new Map());
    expect(applyAllowlist(d, allow).unexplained.onlyProd).toEqual(['function public.fXintegerX']);
  });

  it('the committed allowlist parses and does not hide the #867 objects', () => {
    const allow = parseAllowlist(readFileSync(join(ROOT, 'infra/schema-drift-allowlist.txt'), 'utf8'));
    const r = applyAllowlist(drift, allow);
    expect(r.unexplained.onlyProd).toContain('column public.observations.country_code');
    expect(r.unexplained.onlyProd).toContain('trigger public.observations.trg_fill_observation_country_code');
  });
});

describe('renderReport', () => {
  it('prints the three lists with kinds and names only, and the counts', () => {
    const r = applyAllowlist(diffFingerprints(parseFingerprints(PROD), parseFingerprints(FILE)), []);
    const md = renderReport(r, { prod: 7, file: 5 });
    expect(md).toContain('## Schema drift: 7 unexplained');
    expect(md).toContain('Unexplained: 4 only in production, 2 only in the schema file, 1 different.');
    expect(md).toContain('### Different (1)');
    expect(md).not.toMatch(/[0-9a-f]{32}/);
  });

  it('says none when there is nothing', () => {
    const f = parseFingerprints(FILE);
    const md = renderReport(applyAllowlist(diffFingerprints(f, f), []), { prod: 5, file: 5 });
    expect(md).toContain('## Schema drift: none unexplained');
    expect(md).toContain('### Only in production: none');
  });
});

describe('schema-drift-report.yml', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/schema-drift-report.yml'), 'utf8');
  const alert = readFileSync(join(ROOT, '.github/workflows/ops-alert.yml'), 'utf8');
  const script = readFileSync(join(ROOT, 'scripts/ops-alert.sh'), 'utf8');

  it('reads production in a read-only transaction that the SQL itself enforces', () => {
    const sql = readFileSync(join(ROOT, 'scripts/sql/schema-fingerprint.sql'), 'utf8');
    const begin = sql.indexOf('BEGIN TRANSACTION READ ONLY;');
    const guard = sql.indexOf("current_setting('transaction_read_only') <> 'on'");
    const select = sql.indexOf('SELECT DISTINCT');
    expect(begin).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(begin);
    expect(select).toBeGreaterThan(guard);
    expect(sql.trimEnd().endsWith('ROLLBACK;')).toBe(true);
    expect(sql).not.toMatch(/^\s*SET (?!LOCAL)/m);
    expect(wf).toContain('psql "$SUPABASE_DB_URL" -X -At -v ON_ERROR_STOP=1 -f scripts/sql/schema-fingerprint.sql');
  });

  it('never prints a fingerprint file and uses no secret but the database URL', () => {
    expect(wf).not.toMatch(/\b(cat|head|tail|tee|diff)\b[^\n]*fp-(prod|file)\.txt/);
    expect([...new Set([...wf.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))]).toEqual(['SUPABASE_DB_URL']);
    expect(wf).not.toMatch(/echo[^\n]*\$\{?SUPABASE_DB_URL/);
  });

  it('does not touch db-validate and builds its own fresh database', () => {
    expect(wf).toContain('scripts/sql/schema-drift-bootstrap.sql');
    expect(wf).not.toContain('db-validate.yml');
  });

  it('is watched by ops-alert and may be re-run once (read-only)', () => {
    expect(wf).toMatch(/^name: Schema drift report$/m);
    expect(alert).toMatch(/^ {6}- Schema drift report$/m);
    expect(script).toMatch(/^Schema drift report'?$/m);
  });
});
