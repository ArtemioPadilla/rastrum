/**
 * The manual "gc-orphan-media dry run" workflow must never be able to ask
 * the function to delete. gc-orphan-media deletes only for the body
 * {"mode":"delete"}, so the workflow takes no inputs, always sends '{}',
 * and never mentions a mode.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const yml = readFileSync(join(__dirname, '../../.github/workflows/gc-orphan-media-dry-run.yml'), 'utf8');
const body = yml.replace(/^\s*#.*$/gm, '');

describe('gc-orphan-media dry run workflow', () => {
  it('is manual only and takes no inputs', () => {
    expect(body).toMatch(/workflow_dispatch:\s*\{\}/);
    expect(body).not.toMatch(/\binputs\b/);
    expect(body).not.toMatch(/\bschedule:/);
  });

  it("always sends the body '{}' and nothing that could select delete", () => {
    expect(body).toContain("-d '{}'");
    expect(body.match(/-d\s/g)).toHaveLength(1);
    expect(body).not.toMatch(/"mode"\s*:/);
    expect(body).not.toMatch(/\bdelete\b/i);
  });

  it('never prints the raw response', () => {
    expect(body).toMatch(/-o "\$report"/);
    expect(body).not.toMatch(/cat\s+"?\$report/);
    expect(body).not.toMatch(/echo\s+"?\$\(cat/);
  });

  it('passes the secret through env, not inline in the script', () => {
    expect(body).toMatch(/CRON_SECRET:\s*\$\{\{\s*secrets\.CRON_SECRET\s*\}\}/);
    const run = body.slice(body.indexOf('run: |'));
    expect(run).not.toMatch(/\$\{\{\s*secrets\./);
  });

  it('prints abort reasons only as fixed labels and closed-pattern codes', () => {
    const labels = '"soft_deleted", "orphans", "list:observations/", "list:avatars/", "list:trash/"';
    expect(body.split(labels).length - 1).toBe(2);
    expect(body).toContain('test("^[A-Za-z_]{1,64}$")');
    expect(body).toContain('status: (.status | numbers)');
  });

  it('labels every phase the function can abort, so no abort prints blank', () => {
    // The prefixes live in the function and in the R2 helpers it shares.
    const src = ['gc-orphan-media/index.ts', '_shared/r2-objects.ts']
      .map((f) => readFileSync(join(__dirname, '../../supabase/functions', f), 'utf8')).join('\n');
    const prefixes = [...src.matchAll(/export const (?:PREFIXES|TRASH_PREFIX) = ([^;]+);/g)]
      .flatMap((m) => [...m[1].matchAll(/'([a-z]+\/)'/g)].map((x) => x[1]));
    expect(prefixes.sort()).toEqual(['avatars/', 'observations/', 'trash/']);
    for (const p of prefixes) expect(body.split(`"list:${p}"`).length - 1).toBe(2);
  });
});
