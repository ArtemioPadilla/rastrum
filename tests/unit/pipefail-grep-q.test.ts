/**
 * Under `set -o pipefail`, `cmd | grep -q x` can report "no match" when there
 * is one: grep exits at the first match, cmd dies of SIGPIPE writing the rest,
 * and the pipeline's status is cmd's. In an `if` that turns a failed check into
 * a pass. Scripts and workflows that set pipefail grep a file or a here-string.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');

function files(dir: string, keep: (p: string) => boolean): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((n) => {
    const rel = join(dir, n);
    return statSync(join(ROOT, rel)).isDirectory() ? files(rel, keep) : keep(rel) ? [rel] : [];
  });
}

// A pipe into a quiet grep, also when the pipe ends one line and grep starts the next.
const PIPED_QUIET_GREP = /\|\s*(?:\\\s*)?\n?\s*grep\s+(?:-[A-Za-z]+\s+|--\S+\s+)*(?:-[A-Za-z]*q[A-Za-z]*|--quiet|--silent)\b/;

export function pipedQuietGreps(text: string): string[] {
  if (!/pipefail/.test(text)) return [];
  const lines = text.split('\n');
  return lines.flatMap((line, i) => {
    const two = i + 1 < lines.length && /\|\s*\\?\s*$/.test(line) ? `${line}\n${lines[i + 1]}` : line;
    return !/^\s*#/.test(line) && PIPED_QUIET_GREP.test(two) ? [`${i + 1}: ${line.trim()}`] : [];
  });
}

describe('no piped grep -q under pipefail', () => {
  it('the pattern is recognised', () => {
    expect(pipedQuietGreps('set -o pipefail\nif printf x | grep -Fxq y; then :; fi')).toHaveLength(1);
    expect(pipedQuietGreps('set -euo pipefail\nfoo |\n  grep -q bar')).toHaveLength(1);
    expect(pipedQuietGreps('set -o pipefail\ncmd | grep --quiet x')).toHaveLength(1);
    expect(pipedQuietGreps('set -o pipefail\ngrep -q x <<< "$v"\ngrep -q x file\ncmd | grep -c x')).toEqual([]);
    expect(pipedQuietGreps('cmd | grep -q x')).toEqual([]);
  });

  it('scripts, infra and workflows that set pipefail have none', () => {
    const all = [
      ...files('scripts', (p) => p.endsWith('.sh')),
      ...files('infra', (p) => p.endsWith('.sh')),
      ...files('.github/workflows', (p) => /\.ya?ml$/.test(p)),
    ];
    const hits = all.flatMap((p) => pipedQuietGreps(readFileSync(join(ROOT, p), 'utf8')).map((h) => `${p}:${h}`));
    expect(hits).toEqual([]);
  });
});
