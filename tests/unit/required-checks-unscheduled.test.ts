/**
 * Required status checks must never come from a scheduled workflow.
 *
 * GitHub disables every workflow with a `schedule:` trigger after 60 days
 * without commits in a public repo, and a disabled workflow reports
 * nothing — not even on `pull_request`. On 2026-08-17 that took out
 * codeql.yml (`CodeQL`, `Analyze (…)`) and lhci.yml (`audit`), so every
 * new PR waited forever on checks that could not run. Scheduled runs of
 * those workflows now live in scheduled-scans.yml, which calls them via
 * `workflow_call`.
 *
 * The required-check list lives in branch protection, not in the repo;
 * keep REQUIRED_JOB_IDS in sync with
 * `gh api repos/{owner}/{repo}/branches/main/protection`.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKFLOWS = join(__dirname, '../../.github/workflows');
const REQUIRED_JOB_IDS = ['audit', 'test', 'validate', 'verify', 'analyze'];

function topLevelBlock(src: string, key: string): string {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^[A-Za-z_"'-][^:]*:/.test(l));
  return rest.slice(0, end === -1 ? undefined : end).join('\n');
}

function jobIds(src: string): string[] {
  return [...topLevelBlock(src, 'jobs').matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
}

describe('required-check workflows are not scheduled', () => {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

  it('finds the workflows that produce required checks', () => {
    const producing = files.filter((f) =>
      jobIds(readFileSync(join(WORKFLOWS, f), 'utf8')).some((id) => REQUIRED_JOB_IDS.includes(id)),
    );
    expect(producing).toEqual(expect.arrayContaining(['ci.yml', 'codeql.yml', 'e2e.yml', 'lhci.yml']));
  });

  it('none of them has a schedule trigger', () => {
    const offenders = files.filter((f) => {
      const src = readFileSync(join(WORKFLOWS, f), 'utf8');
      const producesRequired = jobIds(src).some((id) => REQUIRED_JOB_IDS.includes(id));
      return producesRequired && /^\s+schedule:/m.test(topLevelBlock(src, 'on'));
    });
    expect(offenders).toEqual([]);
  });
});
