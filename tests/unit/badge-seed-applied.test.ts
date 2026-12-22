import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// seed-badges.sql used to be applied only by hand (`make db-seed-badges`),
// so badges merged into the file never reached production. These checks
// keep it wired into both database workflows.

const read = (p: string) => readFileSync(p, 'utf8');
const SEED = 'docs/specs/infra/seed-badges.sql';
const apply = read('.github/workflows/db-apply.yml');
const validate = read('.github/workflows/db-validate.yml');
const seed = read(SEED);

function stepIndex(yml: string, name: string): number {
  const i = yml.indexOf(`- name: ${name}`);
  expect(i, `step "${name}"`).toBeGreaterThan(-1);
  return i;
}

describe('badge seed reaches production', () => {
  it('db-apply runs when the seed changes', () => {
    const paths = apply.slice(apply.indexOf('paths:'), apply.indexOf('concurrency:'));
    expect(paths).toContain("'docs/specs/infra/seed-badges.sql'");
  });

  it('db-apply decides seed=true when the seed or the schema changed', () => {
    expect(apply).toMatch(/grep -qxE 'docs\/specs\/infra\/\(seed-badges\|supabase-schema\)\\\.sql'/);
    // dispatch and "no earlier success" apply everything
    expect(apply.match(/echo "seed=true"\s+>> "\$GITHUB_OUTPUT"/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('db-apply applies the seed after the schema, stopping on error, then checks its keys', () => {
    const schema = stepIndex(apply, 'Apply schema');
    // after cron and the backfills too, so a bad seed cannot hold them back
    const lastBackfill = stepIndex(apply, 'Backfill place_id (idempotent — runs after every schema apply)');
    expect(stepIndex(apply, 'Apply cron schedules')).toBeLessThan(lastBackfill);
    const seedStep = stepIndex(apply, 'Apply badge seed');
    const check = stepIndex(apply, 'Every seed badge is in the database');
    expect(schema).toBeLessThan(seedStep);
    expect(lastBackfill).toBeLessThan(seedStep);
    expect(seedStep).toBeLessThan(check);
    const body = apply.slice(seedStep, check);
    expect(body).toContain("if: steps.changes.outputs.seed == 'true'");
    expect(body).toMatch(/psql "\$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -q -f docs\/specs\/infra\/seed-badges\.sql/);
    expect(body).not.toMatch(/\|\|\s*true|continue-on-error/);
    const checkBody = apply.slice(check, apply.indexOf('- name:', check + 10));
    expect(checkBody).toContain('bash scripts/check-badge-seed.sh "$SUPABASE_DB_URL"');
    expect(checkBody).not.toMatch(/\|\|\s*true|continue-on-error/);
  });

  it('db-apply names an unapplied seed in its failure report', () => {
    expect(apply).toContain('left="$left seed-badges.sql"');
  });

  it('db-validate applies the seed twice and checks the keys exactly', () => {
    const at = stepIndex(validate, 'Apply seed-badges.sql twice and check its keys');
    expect(at).toBeGreaterThan(stepIndex(validate, 'Apply supabase-schema.sql (second pass — idempotency check)'));
    const body = validate.slice(at, validate.indexOf('- name:', at + 10));
    const applies = body.match(/psql "\$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f docs\/specs\/infra\/seed-badges\.sql/g);
    expect(applies?.length).toBe(2);
    expect(body).toContain('bash scripts/check-badge-seed.sh --exact "$DATABASE_URL"');
  });
});

describe('check-badge-seed.sh reads the keys from the seed', () => {
  it('lists one key per badge row', () => {
    const keys = execFileSync('bash', ['scripts/check-badge-seed.sh', '--list'], { encoding: 'utf8' })
      .trim().split('\n');
    const values = seed.slice(0, seed.indexOf('\nON CONFLICT'));
    const rows = values.match(/'\{"type":/g)?.length ?? 0;
    expect(keys.length).toBe(rows);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of ['globetrotter', 'midnight_owl', 'state_explorer_3', 'streak_7', 'streak_30']) {
      expect(keys).toContain(k);
    }
  });

  it('ignores a rule fix appended after the INSERT, as the runbook describes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'badge-seed-'));
    const file = join(dir, 'seed.sql');
    writeFileSync(file, `${seed}\nUPDATE public.badges SET rule_json = '{"type":"streak","min_days":7}'\n WHERE key = 'streak_7' AND rule_json IS DISTINCT FROM '{"type":"streak","min_days":7}'::jsonb;\n`);
    const keys = execFileSync('bash', ['scripts/check-badge-seed.sh', '--list'], {
      encoding: 'utf8', env: { ...process.env, SEED_FILE: file },
    }).trim().split('\n');
    expect(keys).toContain('streak_7');
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('hidden badges stay out of the catalogue', () => {
  it('the seed hides midnight_owl and never overwrites a rule', () => {
    expect(seed).toMatch(/SET hidden = \(key IN \('midnight_owl'\)\)/);
    const onConflict = seed.slice(seed.indexOf('ON CONFLICT (key) DO UPDATE'));
    expect(onConflict.slice(0, onConflict.indexOf(';'))).not.toContain('rule_json');
  });

  it('the next-badge card leaves hidden badges out', () => {
    const home = read('src/components/HomeWidgets.astro');
    const call = home.match(/from\('badges'\)[^\n]*/)?.[0] ?? '';
    expect(call).toContain(".eq('hidden', false)");
    // a database without the column yet still gets the card
    expect(home).toMatch(/if \(badgesErr\) \(\{ data: allBadges, error: badgesErr \} = await supabase\.from\('badges'\)\.select\(badgeCols\)\.limit/);
  });
});
