/**
 * Every third-party action is pinned to a full commit SHA, with the tag it
 * stands for in a trailing comment (`uses: owner/repo@<40 hex> # v1.2.3`).
 *
 * A tag or branch ref (`@v5`, `@stable`) can be moved by whoever controls the
 * action's repo, so the code CI runs (with this repo's secrets) can change
 * without a commit here. Dependabot's github-actions ecosystem keeps the SHAs
 * and their comments current.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const WORKFLOWS = join(ROOT, '.github/workflows');

// smoke-nightly.yml: the owner closed the PR that removed it (#1215) without
// saying why, so it is left untouched until they decide. Do not add others.
const EXEMPT = new Set(['smoke-nightly.yml']);

const USES = /^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/;
const PINNED = /^[^@\s]+@[0-9a-f]{40}$/;
const TAG_COMMENT = /^\s+#\s*\S+/;

export function unpinnedUses(file: string, src: string): string[] {
  const bad: string[] = [];
  src.split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    const m = line.match(USES);
    if (!m) return;
    const ref = m[1].replace(/^['"]|['"]$/g, '');
    if (ref.startsWith('./') || ref.startsWith('docker://')) return;
    if (!PINNED.test(ref) || !TAG_COMMENT.test(m[2])) bad.push(`${file}:${i + 1} ${ref}${m[2]}`);
  });
  return bad;
}

describe('workflow actions are pinned to a commit SHA', () => {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f) && !EXEMPT.has(f));

  it('scans the workflow directory', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('every `uses:` is owner/repo@<sha> # <tag>', () => {
    const bad = files.flatMap((f) => unpinnedUses(f, readFileSync(join(WORKFLOWS, f), 'utf8')));
    expect(bad).toEqual([]);
  });

  it('the detector flags tags, branches, short SHAs and missing comments', () => {
    const sha = 'fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09';
    const src = [
      '      - uses: actions/checkout@v5',
      '        uses: dtolnay/rust-toolchain@stable',
      `      - uses: actions/checkout@${sha.slice(0, 12)} # v5.1.0`,
      `      - uses: actions/checkout@${sha}`,
      `      - uses: actions/checkout@${sha} # v5.1.0`,
      `      - uses: "actions/checkout@${sha}" # v5.1.0`,
      '      # - uses: actions/checkout@v5',
      '    uses: ./.github/workflows/lhci.yml',
    ].join('\n');
    expect(unpinnedUses('x.yml', src).map((s) => s.split(' ')[0])).toEqual(['x.yml:1', 'x.yml:2', 'x.yml:3', 'x.yml:4']);
  });

  it('Dependabot keeps github-actions pins current', () => {
    const cfg = readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8');
    expect(cfg).toMatch(/package-ecosystem:\s*github-actions/);
  });
});
