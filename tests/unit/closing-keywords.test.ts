import { describe, it, expect } from 'vitest';
import { findClosingRefs, forbiddenReason } from '../../scripts/check-closing-keywords.mjs';

const REPO = 'ArtemioPadilla/rastrum';
const nums = (text: string): number[] =>
  (findClosingRefs(text, REPO) as { number: number }[]).map((r) => r.number);

describe('findClosingRefs', () => {
  it('matches the forms GitHub treats as closing', () => {
    expect(nums('smoke-nightly fix: #1215')).toEqual([1215]);
    expect(nums('Fixes #12')).toEqual([12]);
    expect(nums('closes ArtemioPadilla/rastrum#34')).toEqual([34]);
    expect(nums('RESOLVED: #5, and closed #6')).toEqual([5, 6]);
    expect(nums('fixed https://github.com/ArtemioPadilla/rastrum/issues/7')).toEqual([7]);
    expect(nums('close https://github.com/ArtemioPadilla/rastrum/pull/8')).toEqual([8]);
  });

  it('ignores mentions without a closing keyword', () => {
    expect(nums('see #1215, refs #1232 (#1233)')).toEqual([]);
    expect(nums('fix(triage): issues #1190 and #1192 got the fallback')).toEqual([]);
    expect(nums('prefix #3 suffixes #4 unresolved #5 closest #6')).toEqual([]);
  });

  it('ignores other repositories', () => {
    expect(nums('fixes someone/else#9')).toEqual([]);
    expect(nums('fixes https://github.com/someone/else/issues/9')).toEqual([]);
  });
});

describe('forbiddenReason', () => {
  it('blocks open PRs and open ops-alert issues only', () => {
    expect(forbiddenReason({ number: 1, state: 'open', pull_request: {} })).toBe('open pull request');
    expect(forbiddenReason({ number: 2, state: 'open', labels: [{ name: 'ops-alert' }] })).toBe('open ops-alert issue');
    expect(forbiddenReason({ number: 3, state: 'open', labels: [{ name: 'bug' }] })).toBeNull();
    expect(forbiddenReason({ number: 4, state: 'closed', pull_request: {} })).toBeNull();
  });
});

describe('pr-references.yml wiring', () => {
  it('re-runs when the title or body is edited (a squash merge uses the title)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const wf = readFileSync(join(__dirname, '../../.github/workflows/pr-references.yml'), 'utf8');
    expect(wf).toMatch(/types:\s*\[[^\]]*\bedited\b[^\]]*\]/);
    expect(wf).toMatch(/node scripts\/check-closing-keywords\.mjs/);
  });
});
