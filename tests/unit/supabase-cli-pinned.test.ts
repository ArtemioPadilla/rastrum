/**
 * The Supabase CLI used by CI is pinned, and every command that changes the
 * hosted project confirms non-interactively.
 *
 * On 2026-12-20 `supabase/setup-cli` with `version: latest` installed CLI 3.7,
 * which asks for confirmation before `secrets set` / `functions deploy` and
 * aborts when stdout is not a terminal. The deploy went red and the merged
 * function fixes stayed undeployed until someone noticed.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKFLOWS = join(__dirname, '../../.github/workflows');
const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
const sources = files.map((f) => ({ file: f, src: readFileSync(join(WORKFLOWS, f), 'utf8') }));

const HOSTED_CHANGE = /\bsupabase\s+(secrets\s+(set|unset)|functions\s+(deploy|delete)|db\s+push)\b/;

describe('Supabase CLI in CI', () => {
  it('every setup-cli step pins an exact version', () => {
    const bad: string[] = [];
    for (const { file, src } of sources) {
      const lines = src.split('\n');
      lines.forEach((line, i) => {
        if (!/uses:\s*supabase\/setup-cli@/.test(line)) return;
        const version = lines.slice(i + 1, i + 5).join('\n').match(/version:\s*(\S+)/)?.[1];
        if (!version || !/^\d+\.\d+\.\d+$/.test(version)) bad.push(`${file}:${i + 1} version=${version ?? '(none)'}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('finds the deploy-functions call sites', () => {
    const deploy = sources.find((s) => s.file === 'deploy-functions.yml')!.src;
    expect(deploy.split('\n').filter((l) => HOSTED_CHANGE.test(l)).length).toBeGreaterThanOrEqual(2);
  });

  it('every hosted-change command passes --yes', () => {
    const bad: string[] = [];
    for (const { file, src } of sources) {
      src.split('\n').forEach((line, i) => {
        if (/^\s*#/.test(line) || !HOSTED_CHANGE.test(line)) return;
        if (!/(^|\s)--yes(\s|$)/.test(line)) bad.push(`${file}:${i + 1}`);
      });
    }
    expect(bad).toEqual([]);
  });
});
