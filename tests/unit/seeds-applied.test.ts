import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Seed files under docs/specs/infra/ used to be applied only by hand
// (`make db-seed-badges`, or nothing at all for the taxon traits), so rows
// merged into them never reached production. These checks keep every seed
// wired into both database workflows through scripts/check-seed.sh.

const read = (p: string) => readFileSync(p, 'utf8');
const apply = read('.github/workflows/db-apply.yml');
const validate = read('.github/workflows/db-validate.yml');
const checkSeed = (...args: string[]) =>
  execFileSync('bash', ['scripts/check-seed.sh', ...args], { encoding: 'utf8' }).trim();
const NAMES = checkSeed('--names').split('\n');
const FILES = NAMES.map((n) => checkSeed(n, '--file'));

function stepIndex(yml: string, name: string): number {
  const i = yml.indexOf(`- name: ${name}`);
  expect(i, `step "${name}"`).toBeGreaterThan(-1);
  return i;
}
const stepBody = (yml: string, name: string) => {
  const at = stepIndex(yml, name);
  return yml.slice(at, yml.indexOf('- name:', at + 10));
};

describe('every seed reaches production', () => {
  it('every seed file under docs/specs/infra is one of check-seed.sh --names', () => {
    const onDisk = readdirSync('docs/specs/infra').filter((f) => /seed.*\.sql$/.test(f)).map((f) => `docs/specs/infra/${f}`).sort();
    expect([...FILES].sort()).toEqual(onDisk);
    expect(NAMES).toEqual(['badges', 'taxon-traits']);
  });

  it('db-apply runs when any seed changes, and decides seed=true for it or the schema', () => {
    const paths = apply.slice(apply.indexOf('paths:'), apply.indexOf('concurrency:'));
    const detect = apply.match(/grep -qxE 'docs\/specs\/infra\/\(([^)]+)\)\\\.sql'/)?.[1].split('|') ?? [];
    for (const f of FILES) {
      expect(paths).toContain(`'${f}'`);
      expect(detect).toContain(f.replace('docs/specs/infra/', '').replace('.sql', ''));
    }
    expect(detect).toContain('supabase-schema');
    // dispatch and "no earlier success" apply everything
    expect(apply.match(/echo "seed=true"\s+>> "\$GITHUB_OUTPUT"/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('db-apply applies every seed after the schema, cron and backfills, stopping on error, then checks it', () => {
    const lastBackfill = stepIndex(apply, 'Backfill place_id (idempotent — runs after every schema apply)');
    expect(stepIndex(apply, 'Apply schema')).toBeLessThan(stepIndex(apply, 'Apply cron schedules'));
    expect(stepIndex(apply, 'Apply cron schedules')).toBeLessThan(lastBackfill);
    expect(lastBackfill).toBeLessThan(stepIndex(apply, 'Apply seeds'));
    expect(stepIndex(apply, 'Apply seeds')).toBeLessThan(stepIndex(apply, 'Every seed row is in the database'));
    const body = stepBody(apply, 'Apply seeds');
    expect(body).toContain("if: steps.changes.outputs.seed == 'true'");
    expect(body).toContain('for s in $(bash scripts/check-seed.sh --names); do');
    expect(body).toMatch(/psql "\$SUPABASE_DB_URL" -v VERBOSITY=terse -v ON_ERROR_STOP=1 -q -f "\$\(bash scripts\/check-seed\.sh "\$s" --file\)"/);
    expect(body).toContain('set -euo pipefail');
    const check = stepBody(apply, 'Every seed row is in the database');
    expect(check).toContain('bash scripts/check-seed.sh "$s" "$SUPABASE_DB_URL"');
    for (const b of [body, check]) expect(b).not.toMatch(/\|\|\s*true|continue-on-error/);
  });

  it('db-apply names unapplied seeds in its failure report', () => {
    expect(apply).toContain('left="$left seeds (');
  });

  it('db-validate applies every seed twice, checks its keys exactly and runs the seed suite', () => {
    expect(stepIndex(validate, 'Apply every seed twice and check its keys')).toBeGreaterThan(
      stepIndex(validate, 'Apply supabase-schema.sql (second pass — idempotency check)'));
    const body = stepBody(validate, 'Apply every seed twice and check its keys');
    expect(body.match(/psql "\$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "\$f" > \/dev\/null/g)?.length).toBe(2);
    expect(body).toContain('bash scripts/check-seed.sh "$s" --exact "$DATABASE_URL"');
    expect(body).toContain('set -euo pipefail');
    expect(stepBody(validate, 'Run seed regression suite')).toContain('-f tests/sql/seeds.sql');
  });
});

describe('check-seed.sh reads the keys from each seed', () => {
  it.each(NAMES)('%s: one key per row, no duplicates', (name) => {
    const file = checkSeed(name, '--file');
    const keys = checkSeed(name, '--list').split('\n');
    const values = read(file).split(/\nON CONFLICT/)[0];
    const rows = name === 'badges' ? values.match(/'\{"type":/g)?.length : values.match(/ARRAY\[/g)?.length;
    expect(keys.length).toBe(rows);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('includes the badges production lacked and every trait species in both languages', () => {
    const badges = checkSeed('badges', '--list').split('\n');
    for (const k of ['globetrotter', 'midnight_owl', 'state_explorer_3', 'streak_7', 'streak_30']) expect(badges).toContain(k);
    const traits = checkSeed('taxon-traits', '--list').split('\n');
    expect(traits).toHaveLength(36);
    const species = new Set(traits.map((k) => k.split('/')[0]));
    for (const s of species) expect(traits).toEqual(expect.arrayContaining([`${s}/en`, `${s}/es`]));
  });

  it('ignores statements appended after the INSERT, as the runbook describes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seed-'));
    const file = join(dir, 'seed.sql');
    writeFileSync(file, `${read('docs/specs/infra/seed-badges.sql')}\nUPDATE public.badges SET rule_json = '{"type":"streak","min_days":7}'\n WHERE key = 'streak_7' AND rule_json IS DISTINCT FROM '{"type":"streak","min_days":7}'::jsonb;\n`);
    const keys = execFileSync('bash', ['scripts/check-seed.sh', 'badges', '--list'], {
      encoding: 'utf8', env: { ...process.env, SEED_FILE: file },
    }).trim().split('\n');
    expect(keys).toContain('streak_7');
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('the taxon traits seed does not depend on which taxa exist', () => {
  const seed = read('docs/specs/infra/taxon-traits-seed.sql');
  const schema = read('docs/specs/infra/supabase-schema.sql');
  it('writes the curated table by name and links what exists', () => {
    expect(seed).toContain('INSERT INTO taxon_traits_seed (scientific_name, lang, trait_marks, source_url) VALUES');
    expect(seed).toContain('INSERT INTO public.taxon_traits_curated (scientific_name, lang, trait_marks, source_url)\nSELECT');
    expect(seed).not.toMatch(/INSERT INTO public\.taxon_traits\b(?!_curated)/);
    expect(seed).toMatch(/DELETE FROM public\.taxon_traits_curated c\s+WHERE NOT EXISTS \(SELECT 1 FROM taxon_traits_seed/);
    expect(seed.trim()).toMatch(/^[\s\S]*\nBEGIN;[\s\S]*SELECT public\.link_curated_taxon_traits\(\);\s+COMMIT;$/);
  });
  it('a trigger on taxa links taxa created or renamed later', () => {
    expect(schema).toMatch(/CREATE TRIGGER taxa_link_curated_traits_trigger\s+AFTER INSERT OR UPDATE OF scientific_name ON public\.taxa/);
  });
});

describe('hidden badges stay out of the catalogue', () => {
  const seed = read('docs/specs/infra/seed-badges.sql');
  it('the seed hides midnight_owl and never overwrites a rule', () => {
    expect(seed).toMatch(/SET hidden = \(key IN \('midnight_owl'\)\)/);
    const onConflict = seed.slice(seed.indexOf('ON CONFLICT (key) DO UPDATE'));
    expect(onConflict.slice(0, onConflict.indexOf(';'))).not.toContain('rule_json');
  });

  it('the next-badge card leaves hidden badges out', () => {
    const home = read('src/components/HomeWidgets.astro');
    const call = home.match(/from\('badges'\)[^\n]*/)?.[0] ?? '';
    expect(call).toContain(".eq('hidden', false)");
    expect(home).toMatch(/if \(badgesErr\) \(\{ data: allBadges, error: badgesErr \} = await supabase\.from\('badges'\)\.select\(badgeCols\)\.limit/);
  });
});
