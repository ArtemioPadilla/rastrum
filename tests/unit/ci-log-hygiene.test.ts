/**
 * Actions logs, step summaries and artifacts of this repository are public:
 * CI that reads production prints counts and codes only.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const WORKFLOWS = join(ROOT, '.github', 'workflows');
const workflowFiles = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

describe('Lighthouse reports stay on the runner', () => {
  it('nothing uploads to temporary-public-storage', () => {
    const files = ['lighthouserc.cjs', 'docs/specs/infra/github-actions.yml', ...workflowFiles.map((f) => join('.github', 'workflows', f))];
    for (const f of files) expect(read(f), f).not.toMatch(/temporary-public-storage/);
    expect(read('lighthouserc.cjs')).not.toMatch(/^\s*upload\s*:/m);
  });

  it('the lighthouseci artifact carries the scores only, not .lighthouseci/', () => {
    const lhci = read('.github/workflows/lhci.yml');
    expect(lhci).toMatch(/node scripts\/lhci-scores\.mjs \.lighthouseci lhci-scores/);
    const uploads = [...lhci.matchAll(/uses: actions\/upload-artifact@[\s\S]*?path:\s*(\S+)/g)].map((m) => m[1]);
    expect(uploads).toEqual(['lhci-scores/']);
    expect(lhci).not.toMatch(/include-hidden-files/);
  });
});
