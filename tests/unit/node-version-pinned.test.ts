/**
 * One Node version everywhere: every setup-node step uses the major in
 * .nvmrc, and the root package.json requires at least that major. Node 22
 * reaches end of life on 2027-04-30; mixing versions across workflows would
 * let one job keep testing on an EOL runtime unnoticed.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const WORKFLOWS = join(ROOT, '.github/workflows');
const NVMRC = readFileSync(join(ROOT, '.nvmrc'), 'utf8').trim();

export function nodeVersions(src: string): string[] {
  return [...src.matchAll(/^[^#\n]*\bnode-version:\s*['"]?([^'"\s,}]+)/gm)].map((m) => m[1]);
}

describe('Node version', () => {
  it('.nvmrc names a single major', () => {
    expect(NVMRC).toMatch(/^\d+$/);
  });

  it('every setup-node step uses the .nvmrc major', () => {
    const bad: string[] = [];
    let count = 0;
    for (const f of readdirSync(WORKFLOWS).filter((n) => /\.ya?ml$/.test(n))) {
      for (const v of nodeVersions(readFileSync(join(WORKFLOWS, f), 'utf8'))) {
        count++;
        if (v !== NVMRC) bad.push(`${f}: ${v}`);
      }
    }
    expect(count).toBeGreaterThan(5);
    expect(bad).toEqual([]);
  });

  it('the root package requires at least the .nvmrc major', () => {
    const engines = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).engines.node as string;
    expect(engines).toMatch(new RegExp(`^>=${NVMRC}(\\.|$)`));
  });

  it('the detector reads quoted, bare and inline versions and skips comments', () => {
    const src = [
      "          node-version: '24'",
      '          node-version: 22',
      "      with: { node-version: '20', cache: npm }",
      "  #       with: { node-version: '18', cache: npm }",
    ].join('\n');
    expect(nodeVersions(src)).toEqual(['24', '22', '20']);
  });
});
