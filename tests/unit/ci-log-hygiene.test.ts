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

// A failing statement makes psql print DETAIL (the whole row, or the key),
// CONTEXT and the statement line with any substituted value. Against
// production every psql runs with VERBOSITY=terse (message only, for steps
// whose NOTICE lines are their report) or sqlstate (the error code only).
const VERBOSE_OK = /-v\s+'?VERBOSITY=(terse|sqlstate)\b|'VERBOSITY=(terse|sqlstate)'/;
// Scripts that are handed the production URL, and how.
const PROD_SCRIPTS = ['scripts/backup-db.sh', 'scripts/check-seed.sh', 'scripts/import-conanp.ts'];
// Scripts run in a step that has the URL but that open no database
// themselves (they read files or stdin). A new script in such a step must be
// put in one list or the other.
const NO_DATABASE = [
  'scripts/heartbeat-new-jobs.sh',
  'scripts/maintainer-digest.ts',
  'scripts/plantnet-benchmark.ts',
  'scripts/schema-drift.ts',
  'scripts/schema-drift-default-acl.sh',
];

function logicalLines(text: string): string[] {
  return text.replace(/\\\n\s*/g, ' ').split('\n');
}

describe('psql against production prints no row, detail or statement', () => {
  it('every psql on $SUPABASE_DB_URL in a workflow sets VERBOSITY', () => {
    const missing: string[] = [];
    let seen = 0;
    for (const f of workflowFiles) {
      for (const line of logicalLines(read(join('.github', 'workflows', f)))) {
        if (!/\bpsql\s/.test(line) || !line.includes('$SUPABASE_DB_URL')) continue;
        seen++;
        if (!VERBOSE_OK.test(line)) missing.push(`${f}: ${line.trim().slice(0, 100)}`);
      }
    }
    expect(seen).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });

  it('every script a workflow hands the production URL to is checked here', () => {
    const handed = new Set<string>();
    for (const f of workflowFiles) {
      const text = read(join('.github', 'workflows', f));
      for (const line of logicalLines(text)) {
        if (!line.includes('$SUPABASE_DB_URL')) continue;
        for (const m of line.matchAll(/scripts\/[\w./-]+\.(?:sh|ts|mjs)/g)) handed.add(m[0]);
      }
      // A step whose env carries the URL and runs a script reads it itself.
      for (const step of text.split(/\n\s*- (?:name|uses):/)) {
        if (!/SUPABASE_DB_URL:\s*\$\{\{\s*secrets\.SUPABASE_DB_URL/.test(step)) continue;
        for (const m of step.matchAll(/(?:bash|tsx@[\d.]+|node)\s+(scripts\/[\w./-]+\.(?:sh|ts|mjs))/g)) handed.add(m[1]);
      }
    }
    const unchecked = [...handed].filter((s) => !PROD_SCRIPTS.includes(s) && !NO_DATABASE.includes(s));
    expect(unchecked).toEqual([]);
  });

  it.each(PROD_SCRIPTS)('%s sets VERBOSITY on every psql', (script) => {
    const calls = logicalLines(read(script)).filter((l) => /\bpsql\b['"]?[\s,]/.test(l) && !/^\s*(#|\/\/|\*)/.test(l));
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c, c.trim()).toMatch(VERBOSE_OK);
  });
});
