/**
 * AGENTS.md is the one guide for coding agents and contributors. CLAUDE.md
 * only imports it: as a second copy it drifted for eight months, and
 * AGENTS.md, the one contributors and most tools read, was missing the
 * security rules and the known pitfalls.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, normalize } from 'node:path';

const guide = readFileSync('AGENTS.md', 'utf8');

/** Named in the guide because they do not exist (removed, or git-ignored). */
const ABSENT = new Set(['tests/smoke/', 'supabase/config.toml.bak', 'smoke-nightly.yml']);

const ROOTS = /^(src|docs|scripts|supabase|tests|infra|cli|public|\.github|skills)\//;

/** Expands `{a,b}`; `<name>` and `NN` stand for any name, like `*`. */
function variants(path: string): string[] {
  const m = /\{([^}]*)\}/.exec(path);
  if (!m) return [path];
  return m[1].split(',').flatMap((v) => variants(path.slice(0, m.index) + v + path.slice(m.index + m[0].length)));
}

function present(path: string): boolean {
  const parts = path.replace(/<[^>]*>|NN/g, '*').replace(/\/$/, '').split('/');
  let dirs = ['.'];
  for (const part of parts) {
    const re = new RegExp(`^${part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`);
    dirs = part.includes('*')
      ? dirs.flatMap((d) => (existsSync(d) ? readdirSync(d) : []).filter((n) => re.test(n)).map((n) => join(d, n)))
      : dirs.map((d) => join(d, part)).filter((p) => existsSync(p));
  }
  return dirs.length > 0;
}

describe('AGENTS.md is the only agent guide', () => {
  it('CLAUDE.md is the import and nothing else', () => {
    expect(readFileSync('CLAUDE.md', 'utf8').trim()).toBe('@AGENTS.md');
  });

  it('keeps the sections other documents point to', () => {
    const headings = guide.split('\n').filter((l) => /^#{2,3} /.test(l));
    for (const h of ['Schema security invariants', 'Known pitfalls', 'EN/ES parity is a hard rule', 'Pre-PR checklist', 'Things you should NOT do without asking']) {
      expect(headings.some((l) => l.includes(h)), h).toBe(true);
    }
  });

  it('names only paths that exist', () => {
    const paths = [
      ...[...guide.matchAll(/`([\w./{},*<>-]+\/[\w./{},*<>-]*)`/g)].map((m) => m[1]).filter((p) => ROOTS.test(p)),
      ...[...guide.matchAll(/\]\((?!https?:)([^)#\s]+)/g)].map((m) => m[1]),
    ].filter((p) => !ABSENT.has(p));
    expect(paths.length).toBeGreaterThan(80);
    const missing = [...new Set(paths)].filter((p) => !variants(p).every(present));
    expect(missing).toEqual([]);
  });

  it('names only files that exist', () => {
    const tracked = new Set(execFileSync('git', ['ls-files'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').map((f) => basename(f)));
    const names = [...guide.matchAll(/`([\w-]+\.(?:astro|ts|sql|sh|yml|json|md|mjs|js))`/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(20);
    expect([...new Set(names)].filter((n) => !tracked.has(n) && !ABSENT.has(n))).toEqual([]);
  });

  it('states no count that goes stale', () => {
    for (const f of ['AGENTS.md', 'README.md', 'CONTRIBUTING.md']) {
      expect(readFileSync(f, 'utf8').match(/~?\d[\d,]* (?:tests|pages) today/g), f).toBeNull();
    }
  });
});

/**
 * The runbooks and the architecture overview point to files too, and drift
 * the same way when code is removed. Dated audits, docs/superpowers and the
 * CHANGELOG are history and are not checked.
 */
describe('runbooks and the architecture overview name only files that exist', () => {
  /** Named because they are not in the repo: created at run time. */
  const GENERATED = new Set(['import-log.json']);
  const docs = ['docs/architecture.md',
    ...readdirSync('docs/runbooks').filter((f) => f.endsWith('.md')).map((f) => `docs/runbooks/${f}`)];
  const tracked = new Set(execFileSync('git', ['ls-files'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').map((f) => basename(f)));

  it('paths from the repository root', () => {
    const missing = docs.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/`([\w./{},*<>-]+\/[\w./{},*<>-]*)`/g)]
      .map((m) => m[1]).filter((p) => ROOTS.test(p) && !variants(p).every(present)).map((p) => `${f}: ${p}`));
    expect([...new Set(missing)]).toEqual([]);
  });

  it('links, relative to the document', () => {
    const missing = docs.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/\]\((?!https?:|mailto:)([^)#\s]+)/g)]
      .map((m) => m[1]).filter((p) => !present(normalize(join(dirname(f), p)))).map((p) => `${f}: ${p}`));
    expect([...new Set(missing)]).toEqual([]);
  });

  it('file names', () => {
    const missing = docs.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/`([\w-]+\.(?:astro|ts|sql|sh|yml|json|md|mjs|js))`/g)]
      .map((m) => m[1]).filter((n) => !tracked.has(n) && !GENERATED.has(n)).map((n) => `${f}: ${n}`));
    expect([...new Set(missing)]).toEqual([]);
  });
});
