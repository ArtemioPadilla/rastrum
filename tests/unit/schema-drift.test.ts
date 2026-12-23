/**
 * Schema drift report (scripts/lib/schema-drift.ts): parsing fingerprints,
 * the three-way diff, allowlist matching, and what is printed.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyAllowlist,
  explainTargets,
  parseExplain,
  renderExplain,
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

  it('the committed allowlist explains Supabase\'s rls_auto_enable helper and nothing of ours', () => {
    const allow = parseAllowlist(readFileSync(join(ROOT, 'infra/schema-drift-allowlist.txt'), 'utf8'));
    const d = diffFingerprints(parseFingerprints([
      `function|public.rls_auto_enable()|${H1}`,
      'execute_grant|public.rls_auto_enable() to anon|',
      'execute_grant|public.rls_auto_enable() to authenticated|',
      `function|public.jsonb_to_geography(jsonb)|${H1}`,
      `table|public.cascade_config|${H1}`,
    ].join('\n')), new Map());
    const r = applyAllowlist(d, allow);
    expect(r.explained.onlyProd).toHaveLength(3);
    expect(r.unexplained.onlyProd).toEqual(['function public.jsonb_to_geography(jsonb)', 'table public.cascade_config']);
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

describe('explain', () => {
  const report = applyAllowlist(diffFingerprints(parseFingerprints(PROD), parseFingerprints(FILE)), []);

  it('asks only about production-only indexes, functions and tables', () => {
    expect(explainTargets(report)).toEqual([{ kind: 'function', name: 'public.fill_observation_country_code()' }]);
  });

  it('parses facts and renders them under each object', () => {
    const facts = parseExplain([
      'function public.fill_observation_country_code()|depended_on_by|trigger tg_fill_obs_country_code on table observations',
      'function public.fill_observation_country_code()|security_definer|false',
      'index public.places_geo_idx|same_definition_as|public.idx_places_geometry',
    ].join('\n'));
    const md = renderExplain([
      { kind: 'function', name: 'public.fill_observation_country_code()' },
      { kind: 'table', name: 'public.gone' },
    ], facts);
    expect(md).toContain('- `function public.fill_observation_country_code()`\n  - depended_on_by: trigger tg_fill_obs_country_code on table observations\n  - security_definer: false');
    expect(md).toContain('- `table public.gone`\n  - no facts (object not found)');
    expect(renderExplain([{ kind: 'table', name: 'public.x' }], null)).toContain('Explain query did not run.');
    expect(renderExplain([], facts)).toBe('');
  });

  it('rejects lines that are not object|fact|value', () => {
    expect(() => parseExplain('nonsense')).toThrow(/malformed/);
    expect(() => parseExplain('table public.x|Rows|1')).toThrow(/malformed/);
    expect(() => parseExplain(`table public.x|rows|${'9'.repeat(2001)}`)).toThrow(/malformed/);
  });
});

describe('schema-drift-default-acl.sh', () => {
  const check = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'acl-'));
    try {
      writeFileSync(join(dir, 'acl.sql'), text);
      const r = spawnSync('bash', [join(ROOT, 'scripts/schema-drift-default-acl.sh'), join(dir, 'acl.sql')], { encoding: 'utf8' });
      return { status: r.status, out: r.stdout + r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('accepts the statements schema-default-acl.sql produces', () => {
    const r = check([
      'ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT DELETE, INSERT, MAINTAIN, SELECT, UPDATE ON TABLES TO authenticated;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon;',
      'ALTER DEFAULT PRIVILEGES GRANT USAGE ON TYPES TO PUBLIC;',
      '',
    ].join('\n'));
    expect(r.status).toBe(0);
    expect(r.out).toContain('default privileges: 4 statement(s)');
  });

  it('refuses anything else, so only these statements can run on the fresh side', () => {
    for (const bad of [
      'DROP TABLE public.observations;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO evil;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon; DROP TABLE x;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA auth GRANT SELECT ON TABLES TO anon;',
    ]) {
      const r = check(`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO anon;\n${bad}\n`);
      expect(r.status, bad).toBe(1);
      expect(r.out).not.toContain(bad);
    }
  });

  it('refuses an empty answer instead of guessing', () => {
    expect(check('').status).toBe(1);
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
    expect(wf).toContain('psql "$SUPABASE_DB_URL" -v VERBOSITY=sqlstate -X -At -v ON_ERROR_STOP=1 -f scripts/sql/schema-fingerprint.sql');
  });

  it('never prints a fingerprint file and uses no secret but the database URL', () => {
    expect(wf).not.toMatch(/\b(cat|head|tail|tee|diff)\b[^\n]*fp-(prod|file)\.txt/);
    expect([...new Set([...wf.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))]).toEqual(['SUPABASE_DB_URL']);
    expect(wf).not.toMatch(/echo[^\n]*\$\{?SUPABASE_DB_URL/);
  });

  it('db-validate applies the same stub, then its own default privileges, then the schema', () => {
    const dv = readFileSync(join(ROOT, '.github/workflows/db-validate.yml'), 'utf8');
    const order = [...dv.matchAll(/-f (scripts\/sql\/ci-[a-z-]+\.sql|docs\/specs\/infra\/supabase-schema\.sql)/g)].map((m) => m[1]);
    const stub = 'scripts/sql/ci-supabase-stub.sql';
    const privileges = 'scripts/sql/ci-default-privileges.sql';
    const jobs = order.flatMap((f, i) => (f === stub ? [order.slice(i, i + 3)] : []));
    expect(jobs).toEqual([1, 2].map(() => [stub, privileges, 'docs/specs/infra/supabase-schema.sql']));
  });

  it('does not touch db-validate and builds its own fresh database with production\'s default privileges', () => {
    expect(wf).not.toContain('db-validate.yml');
    const boot = wf.indexOf('-f scripts/sql/ci-supabase-stub.sql');
    const acl = wf.indexOf('-f "$RUNNER_TEMP/default-acl.sql"');
    const schema = wf.indexOf('-f docs/specs/infra/supabase-schema.sql');
    expect(wf.indexOf('bash scripts/schema-drift-default-acl.sh')).toBeLessThan(acl);
    expect(boot).toBeGreaterThan(0);
    expect(acl).toBeGreaterThan(boot);
    expect(schema).toBeGreaterThan(acl);
    // two passes, as production is the result of many applies
    expect(wf.split('-f docs/specs/infra/supabase-schema.sql').length - 1).toBe(2);
    expect(readFileSync(join(ROOT, 'scripts/sql/ci-supabase-stub.sql'), 'utf8')).not.toMatch(/^\s*ALTER DEFAULT PRIVILEGES/m);
  });

  it('fingerprints and explains schema public only', () => {
    for (const f of ['schema-fingerprint.sql', 'schema-drift-explain.sql']) {
      const sql = readFileSync(join(ROOT, 'scripts/sql', f), 'utf8');
      expect(sql, f).not.toMatch(/archive/);
      expect(sql, f).toMatch(/nspname = 'public'|'public'::regnamespace/);
    }
  });

  it('checks private schemas even when the drift comparison fails', () => {
    const step = wf.slice(wf.indexOf('- name: No private schema is open'));
    expect(step).toMatch(/if: \$\{\{ !cancelled\(\)/);
    expect(step).toContain('-f scripts/sql/schema-usage-check.sql');
    expect(readFileSync(join(ROOT, 'scripts/sql/schema-usage-check.sql'), 'utf8')).not.toMatch(/'archive'/);
  });

  it('is watched by ops-alert and may be re-run once (read-only)', () => {
    expect(wf).toMatch(/^name: Schema drift report$/m);
    expect(alert).toMatch(/^ {6}- Schema drift report$/m);
    expect(script).toMatch(/^Schema drift report'?$/m);
  });
});
