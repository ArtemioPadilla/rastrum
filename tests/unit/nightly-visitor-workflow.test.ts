/**
 * The nightly production visitor (tests/e2e/prod-visitor.spec.ts) may spend
 * one free PlantNet call per run. Anything that runs it twice — a retry, an
 * automatic re-run, a PR trigger — breaks that budget, and a failure has to
 * reach a person.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const wf = read('.github/workflows/nightly-visitor.yml');
const spec = read('tests/e2e/prod-visitor.spec.ts');

describe('nightly visitor workflow', () => {
  it('runs on a schedule or by hand only', () => {
    const on = wf.slice(wf.indexOf('\non:'), wf.indexOf('\npermissions:'));
    expect(on).toMatch(/schedule:/);
    expect(on).toMatch(/workflow_dispatch:/);
    expect(on).not.toMatch(/pull_request|push:|workflow_run|workflow_call/);
  });

  it('never retries and never records traces', () => {
    expect(wf).toMatch(/npx playwright test tests\/e2e\/prod-visitor\.spec\.ts .*--retries=0 --trace=off/);
    expect(spec).toMatch(/test\.describe\.configure\(\{ retries: 0 \}\)/);
  });

  it('targets production explicitly, and the spec skips everywhere else', () => {
    expect(wf).toMatch(/PLAYWRIGHT_BASE_URL: https:\/\/rastrum\.org/);
    expect(wf).toMatch(/PROD_VISITOR: '1'/);
    expect(spec).toMatch(/test\.skip\(!LIVE,/);
    expect(spec).toMatch(/process\.env\.PROD_VISITOR === '1'/);
  });

  it('a failure opens an ops alert, and is never re-run automatically', () => {
    const name = wf.match(/^name: (.+)$/m)![1];
    expect(read('.github/workflows/ops-alert.yml')).toContain(`      - ${name}\n`);
    const rerunSafe = read('scripts/ops-alert.sh').match(/RERUN_SAFE='([^']*)'/)![1].split('\n');
    expect(rerunSafe).not.toContain(name);
  });
});
