/**
 * Actions logs, step summaries and artifacts of this repository are public:
 * CI that reads production prints counts and codes only.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

describe('smoke-model-assets.sh', () => {
  it('never prints the image probe URL or curl\'s error, only a status', () => {
    const marker = ['probe', 'path', 'mark'].join('-');
    const res = spawnSync('bash', ['infra/smoke-model-assets.sh'], {
      cwd: ROOT,
      encoding: 'utf8',
      // Nothing listens on port 9: curl fails before anything is sent.
      env: { PATH: process.env.PATH, SMOKE_MEDIA_ORIGIN: 'http://127.0.0.1:9', SMOKE_CDN_IMAGE_PROBE_URL: `https://media.example/observations/${marker}/p.jpg` },
    });
    const out = res.stdout + res.stderr;
    expect(res.status).not.toBe(0);
    expect(out).toContain('cdn-cgi image');
    expect(out).toMatch(/HTTP 000/);
    expect(out).not.toContain(marker);
    expect(out).not.toMatch(/127\.0\.0\.1|curl:/);
  });
});

describe('karma-audit.yml', () => {
  it('prints counts and totals, no member ids or id prefixes', () => {
    const wf = read('.github/workflows/karma-audit.yml');
    expect(wf).not.toMatch(/\bid::text|left\(\s*id\b|\bAS id_prefix\b/i);
    expect(wf).toMatch(/top5_karma/);
  });
});

describe('community-backfill.yml', () => {
  it('prints the status, the error code and per-view words, never the body', () => {
    const wf = read('.github/workflows/community-backfill.yml');
    expect(wf).not.toMatch(/echo\s+"\$body"\s*$/m);
    expect(wf).not.toMatch(/(cat|printf\s+'%s\\n'?)\s+"?\$body"?\s*$/m);
  });
});
