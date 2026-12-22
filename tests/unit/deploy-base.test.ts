/**
 * A failed deploy must not be covered by a later green one. deploy-functions
 * and db-apply diff against the last complete deploy that succeeded
 * (scripts/deploy-base.sh), not against the push's `before`.
 *
 * The script and the workflows' own target-selection steps run here in a
 * throwaway git repo, against a fake `gh` that serves a run list.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const hasTools = (() => {
  try {
    execFileSync('bash', ['-c', 'command -v jq >/dev/null && command -v git >/dev/null']);
    return true;
  } catch {
    return false;
  }
})();

const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE/calls.log"
[ -n "\${FAKE_GH_FAIL:-}" ] && exit 1
cat "$FAKE/runs.json"
`;

let dir: string;
let fake: string;

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}
function commit(files: Record<string, string>, msg: string): string {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  git('add', '-A');
  git('commit', '-q', '-m', msg);
  return git('rev-parse', 'HEAD');
}
function runs(list: Array<{ title: string; sha: string; at: string; started?: string; conclusion?: string }>) {
  writeFileSync(join(fake, 'runs.json'), JSON.stringify({
    workflow_runs: list.map((r) => ({
      display_title: r.title, head_sha: r.sha, created_at: r.at, run_started_at: r.started ?? r.at, conclusion: r.conclusion ?? 'success',
    })),
  }));
}
function env(extra: Record<string, string> = {}) {
  return { PATH: `${fake}:${process.env.PATH}`, FAKE: fake, REPO: 'o/r', GH_TOKEN: 'x', ...extra };
}
function base(pattern: string, head: string, extra: Record<string, string> = {}) {
  const r = spawnSync('bash', ['scripts/deploy-base.sh', 'deploy-functions.yml', pattern, head], { cwd: dir, encoding: 'utf8', env: env(extra) });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

/** The `run: |` block of the step named `name`, dedented. */
function stepRun(workflow: string, name: string): string {
  const lines = readFileSync(join(ROOT, '.github/workflows', workflow), 'utf8').split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (at < 0) throw new Error(`step ${name} not found in ${workflow}`);
  const runAt = lines.findIndex((l, i) => i > at && /^\s+run: \|$/.test(l));
  const body: string[] = [];
  let indent = -1;
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() === '') { body.push(''); continue; }
    const n = l.length - l.trimStart().length;
    if (indent < 0) indent = n;
    if (n < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}

/** Run one workflow step's `run:` script with its env, as Actions would. */
function step(workflow: string, name: string, extra: Record<string, string>) {
  const out = join(fake, 'output');
  writeFileSync(out, '');
  const r = spawnSync('bash', ['-e', '-c', stepRun(workflow, name)], { cwd: dir, encoding: 'utf8', env: env({ GITHUB_OUTPUT: out, ...extra }) });
  const outputs = Object.fromEntries(readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i), l.slice(i + 1)];
  }));
  return { status: r.status, outputs, log: r.stdout + r.stderr };
}

describe.skipIf(!hasTools)('deploy base: the last complete deploy that succeeded', () => {
  let c1: string, c2: string, c3: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-base-'));
    fake = mkdtempSync(join(tmpdir(), 'deploy-base-gh-'));
    writeFileSync(join(fake, 'gh'), FAKE_GH, { mode: 0o755 });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(ROOT, 'scripts/deploy-base.sh'), join(dir, 'scripts/deploy-base.sh'));
    c1 = commit({ 'supabase/functions/a/index.ts': '1', 'supabase/functions/b/index.ts': '1', 'supabase/functions/c/index.ts': '1', 'supabase/functions/_shared/x.ts': '1' }, 'c1');
    c2 = commit({ 'supabase/functions/a/index.ts': '2' }, 'c2');
    c3 = commit({ 'supabase/functions/b/index.ts': '3' }, 'c3');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fake, { recursive: true, force: true });
  });

  const P = '^Deploy functions \\((push|all)\\)$';

  it('picks the newest matching success that is an ancestor of HEAD', () => {
    runs([
      { title: 'Deploy functions (push)', sha: c1, at: '2026-01-01T00:00:00Z' },
      { title: 'Deploy functions (push)', sha: c2, at: '2026-01-02T00:00:00Z' },
    ]);
    expect(base(P, c3).out).toBe(c2);
  });

  it('ignores single-function deploys, older-style runs, failures and other branches of history', () => {
    const off = (() => { git('checkout', '-q', '-b', 'side', c1); const s = commit({ 'x.txt': 'side' }, 'side'); git('checkout', '-q', 'main'); return s; })();
    runs([
      { title: 'Deploy functions (push)', sha: c1, at: '2026-01-01T00:00:00Z' },
      { title: 'Deploy functions (identify)', sha: c2, at: '2026-01-02T00:00:00Z' },
      { title: 'feat: something (#123)', sha: c2, at: '2026-01-02T01:00:00Z' },
      { title: 'Deploy functions (push)', sha: c2, at: '2026-01-02T02:00:00Z', conclusion: 'failure' },
      { title: 'Deploy functions (all)', sha: off, at: '2026-01-03T00:00:00Z' },
    ]);
    expect(base(P, c3).out).toBe(c1);
  });

  it('a re-run of an older deploy is the newest state of production', () => {
    // c2's run was re-run after c3's deployed: production runs c2's code for
    // whatever c2..c3 changed, so the next diff must start at c2.
    runs([
      { title: 'Deploy functions (push)', sha: c2, at: '2026-01-02T00:00:00Z', started: '2026-01-04T00:00:00Z' },
      { title: 'Deploy functions (push)', sha: c3, at: '2026-01-03T00:00:00Z' },
    ]);
    expect(base(P, c3).out).toBe(c2);
  });

  it('prints nothing (deploy everything) when there is no base or the API fails', () => {
    runs([{ title: 'feat: older run without a marker', sha: c2, at: '2026-01-02T00:00:00Z' }]);
    expect(base(P, c3)).toMatchObject({ status: 0, out: '' });
    expect(base(P, c3, { FAKE_GH_FAIL: '1' })).toMatchObject({ status: 0, out: '' });
  });

  describe('deploy-functions.yml "Determine deploy targets"', () => {
    const targets = (extra: Record<string, string> = {}) =>
      step('deploy-functions.yml', 'Determine deploy targets', { EVENT: 'push', HEAD: c3, INPUT_FUNCTION: '', INPUT_SYNC: '', ...extra });

    it('a failed deploy is shipped by the next push', () => {
      // c2 (function a) failed to deploy; c3 changes only b. The base is c1,
      // so both a and b go out.
      runs([
        { title: 'Deploy functions (push)', sha: c1, at: '2026-01-01T00:00:00Z' },
        { title: 'Deploy functions (push)', sha: c2, at: '2026-01-02T00:00:00Z', conclusion: 'failure' },
      ]);
      const r = targets();
      expect(r.status, r.log).toBe(0);
      expect(r.outputs.fns).toBe('a b');
    });

    it('deploys only what changed since a successful base', () => {
      runs([{ title: 'Deploy functions (push)', sha: c2, at: '2026-01-02T00:00:00Z' }]);
      expect(targets().outputs.fns).toBe('b');
    });

    it('deploys everything without a base, or when _shared changed', () => {
      runs([]);
      expect(targets().outputs.fns).toBe('a b c');
      const c4 = commit({ 'supabase/functions/_shared/x.ts': '4' }, 'c4');
      runs([{ title: 'Deploy functions (push)', sha: c3, at: '2026-01-03T00:00:00Z' }]);
      expect(targets({ HEAD: c4 }).outputs.fns).toBe('a b c');
    });

    it('deploys everything when the shared dependency versions or lock changed', () => {
      runs([{ title: 'Deploy functions (push)', sha: c3, at: '2026-01-03T00:00:00Z' }]);
      const c4 = commit({ 'supabase/functions/deno.json': '{}' }, 'c4');
      expect(targets({ HEAD: c4 }).outputs.fns).toBe('a b c');
      runs([{ title: 'Deploy functions (push)', sha: c4, at: '2026-01-04T00:00:00Z' }]);
      const c5 = commit({ 'supabase/functions/deno.lock': '{}' }, 'c5');
      expect(targets({ HEAD: c5 }).outputs.fns).toBe('a b c');
    });

    it('skips a function that was deleted since the base', () => {
      git('rm', '-q', '-r', 'supabase/functions/c');
      const c4 = commit({ 'supabase/functions/a/index.ts': '4' }, 'c4');
      runs([{ title: 'Deploy functions (push)', sha: c3, at: '2026-01-03T00:00:00Z' }]);
      expect(targets({ HEAD: c4 }).outputs.fns).toBe('a');
    });

    it('a manual run takes any function on disk and refuses other names', () => {
      expect(targets({ EVENT: 'workflow_dispatch', INPUT_FUNCTION: 'b', INPUT_SYNC: 'false' }).outputs).toMatchObject({ fns: 'b', sync_secrets: 'false' });
      expect(targets({ EVENT: 'workflow_dispatch', INPUT_FUNCTION: 'all', INPUT_SYNC: 'true' }).outputs.fns).toBe('a b c');
      expect(targets({ EVENT: 'workflow_dispatch', INPUT_FUNCTION: '_shared', INPUT_SYNC: 'true' }).status).not.toBe(0);
      expect(targets({ EVENT: 'workflow_dispatch', INPUT_FUNCTION: 'nope', INPUT_SYNC: 'true' }).status).not.toBe(0);
    });
  });

  describe('the report steps name what was left', () => {
    it('deploy-functions: targets minus what deployed and is served', () => {
      writeFileSync(join(fake, 'deployed'), 'a\n');
      const r = step('deploy-functions.yml', 'Report what was not deployed', { FNS: 'a b c', RUNNER_TEMP: fake });
      expect(r.log).toContain('::error title=Undeployed::2 of 3 functions: b c');
      writeFileSync(join(fake, 'deployed'), 'a\nb\nc\n');
      expect(step('deploy-functions.yml', 'Report what was not deployed', { FNS: 'a b c', RUNNER_TEMP: fake }).log)
        .toContain('::error title=Undeployed::all 3 functions deployed and served');
      expect(step('deploy-functions.yml', 'Report what was not deployed', { FNS: '', RUNNER_TEMP: fake }).log)
        .toContain('::error title=Undeployed::target selection failed');
    });

    it('db-apply: the files whose apply did not succeed', () => {
      const rep = (e: Record<string, string>) => step('db-apply.yml', 'Report what was not applied', e).log;
      expect(rep({ WANT_SCHEMA: 'true', WANT_CRON: 'true', SCHEMA: 'failure', CRON: 'skipped' }))
        .toContain('::error title=Undeployed::supabase-schema.sql cron-schedules.sql');
      expect(rep({ WANT_SCHEMA: 'true', WANT_CRON: 'false', SCHEMA: 'success', CRON: '' }))
        .toContain('::error title=Undeployed::no SQL file left unapplied');
      expect(rep({ WANT_SCHEMA: 'false', WANT_CRON: 'true', SCHEMA: '', CRON: 'failure' }))
        .toContain('::error title=Undeployed::cron-schedules.sql');
      expect(rep({ WANT_SCHEMA: '', WANT_CRON: '', SCHEMA: '', CRON: '' }))
        .toContain('::error title=Undeployed::change detection failed');
    });
  });

  describe('db-apply.yml "Detect changed SQL files"', () => {
    const detect = (head: string) => step('db-apply.yml', 'Detect changed SQL files', { EVENT: 'push', HEAD: head });

    it('a failed apply is applied by the next push', () => {
      const s1 = commit({ 'docs/specs/infra/supabase-schema.sql': '1', 'docs/specs/infra/cron-schedules.sql': '1' }, 's1');
      const s2 = commit({ 'docs/specs/infra/supabase-schema.sql': '2' }, 's2');
      const s3 = commit({ 'README.md': 'x' }, 's3');
      writeFileSync(join(fake, 'runs.json'), JSON.stringify({ workflow_runs: [
        { display_title: 'db-apply (push)', head_sha: s1, created_at: '2026-01-01T00:00:00Z', conclusion: 'success' },
        { display_title: 'db-apply (push)', head_sha: s2, created_at: '2026-01-02T00:00:00Z', conclusion: 'failure' },
      ] }));
      expect(detect(s3).outputs).toEqual({ schema: 'true', cron: 'false', seed: 'true' });
      writeFileSync(join(fake, 'runs.json'), JSON.stringify({ workflow_runs: [
        { display_title: 'db-apply (push)', head_sha: s2, created_at: '2026-01-02T00:00:00Z', conclusion: 'success' },
      ] }));
      expect(detect(s3).outputs).toEqual({ schema: 'false', cron: 'false', seed: 'false' });
      runs([]);
      expect(detect(s3).outputs).toEqual({ schema: 'true', cron: 'true', seed: 'true' });
    });

    it('a change to the badge seed alone applies the seed only', () => {
      const s1 = commit({ 'docs/specs/infra/seed-badges.sql': '1' }, 'b1');
      const s2 = commit({ 'docs/specs/infra/seed-badges.sql': '2' }, 'b2');
      runs([{ title: 'db-apply (push)', sha: s1, at: '2026-01-01T00:00:00Z', conclusion: 'success' }]);
      expect(detect(s2).outputs).toEqual({ schema: 'false', cron: 'false', seed: 'true' });
    });
  });
});

describe('deploy workflows: wiring', () => {
  const read = (f: string) => readFileSync(join(ROOT, '.github/workflows', f), 'utf8');
  const fns = readdirSync(join(ROOT, 'supabase/functions'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('_') && existsSync(join(ROOT, 'supabase/functions', e.name)))
    .map((e) => e.name).sort();

  it('the manual menu lists every function', () => {
    const t = read('deploy-functions.yml');
    const menu = t.slice(t.indexOf('        options:\n'), t.indexOf('      sync_secrets:'));
    const opts = [...menu.matchAll(/^          - (\S+)$/gm)].map((m) => m[1]);
    expect(opts[0]).toBe('all');
    expect([...opts.slice(1)].sort()).toEqual(fns);
  });

  it('run names carry the marker deploy-base.sh looks for', () => {
    const df = read('deploy-functions.yml');
    expect(df).toMatch(/run-name: .*format\('Deploy functions \(\{0\}\)', inputs\.function\) \|\| 'Deploy functions \(push\)'/);
    expect(df).toContain(`scripts/deploy-base.sh deploy-functions.yml '^Deploy functions \\((push|all)\\)$'`);
    const da = read('db-apply.yml');
    expect(da).toMatch(/run-name: .*'db-apply \(dispatch\)' \|\| 'db-apply \(push\)'/);
    expect(da).toContain(`scripts/deploy-base.sh db-apply.yml '^db-apply \\((push|dispatch)\\)$'`);
    for (const t of [df, da]) {
      expect(t).not.toContain('github.event.before');
      expect(t).toMatch(/actions: read/);
      expect(t).toMatch(/title=Undeployed::/);
    }
    expect(df).toMatch(/concurrency:\n  group: deploy-functions-prod-\$\{\{ github\.event_name \}\}\n  cancel-in-progress: false/);
  });
});
