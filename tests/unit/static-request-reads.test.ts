/**
 * scripts/check-static-request-reads.sh: a static page cannot read the
 * request (query string, headers, cookies) because it is built without one.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/check-static-request-reads.sh');
const tmp = mkdtempSync(join(tmpdir(), 'static-reads-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function run(...dirs: string[]) {
  const r = spawnSync('bash', [SCRIPT, ...dirs], { cwd: ROOT, encoding: 'utf8' });
  return { status: r.status, err: r.stderr };
}

function page(name: string, frontmatter: string): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.astro'), `---\n${frontmatter}\n---\n<p>x</p>\n`);
  return dir;
}

describe('check-static-request-reads.sh', () => {
  it.each([
    ['searchParams', "const slug = Astro.url.searchParams.get('slug') ?? '';"],
    ['search', 'const q = Astro.url.search;'],
    ['request', "const ua = Astro.request.headers.get('user-agent');"],
    ['cookies', "const c = Astro.cookies.get('theme');"],
    ['clientAddress', 'const ip = Astro.clientAddress;'],
  ])('fails on Astro.%s and names the file', (name, line) => {
    const dir = page(`bad-${name}`, line);
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.err).toContain(join(dir, 'index.astro'));
  });

  it('passes on what a static page can read', () => {
    const dir = page('ok', "const path = Astro.url.pathname;\nconst site = Astro.site;\nreturn Astro.redirect('/x/');");
    expect(run(dir).status).toBe(0);
  });

  it('passes on the repository', () => {
    expect(run().status).toBe(0);
  });

  it('runs in CI, before the unit tests', () => {
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain('run: npm run check:static-request-reads');
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['check:static-request-reads']).toBe('bash scripts/check-static-request-reads.sh');
  });

  it('holds only while the site is built static', () => {
    expect(readFileSync(join(ROOT, 'astro.config.mjs'), 'utf8')).toMatch(/output:\s*'static'/);
  });
});
