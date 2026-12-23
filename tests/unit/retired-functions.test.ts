/**
 * Retired Edge Functions (infra/retired-functions.txt) are deleted from the
 * project by deploy-functions.yml: an explicit list, never "whatever is
 * missing from disk". The step's own script runs here against a fake
 * `supabase` CLI and a fake gateway (curl).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const LIST = 'infra/retired-functions.txt';
const WORKFLOW = '.github/workflows/deploy-functions.yml';

function entries(text: string): Array<{ name: string; reason: string }> {
  return text.split('\n')
    .filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
    .map((l) => {
      const m = l.match(/^(\S+)\s+(.*)$/);
      return { name: m ? m[1] : l.trim(), reason: m ? m[2].trim() : '' };
    });
}

/** The `run: |` block of the step named `name`, dedented. */
function stepRun(name: string): string {
  const lines = readFileSync(join(ROOT, WORKFLOW), 'utf8').split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (at < 0) throw new Error(`step ${name} not found`);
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

describe('the retired-functions list', () => {
  const list = entries(readFileSync(join(ROOT, LIST), 'utf8'));

  it('names each function once, with a reason (it may be empty)', () => {
    for (const e of list) {
      expect(e.name, e.name).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(e.reason.length, `${e.name} needs a reason`).toBeGreaterThan(0);
    }
    expect(new Set(list.map((e) => e.name)).size).toBe(list.length);
  });

  it('holds only functions whose source is gone', () => {
    for (const e of list) expect(existsSync(join(ROOT, 'supabase/functions', e.name)), e.name).toBe(false);
  });

  it('is the only place the workflow takes names to delete from', () => {
    const yml = readFileSync(join(ROOT, WORKFLOW), 'utf8');
    const deletes = yml.split('\n').filter((l) => /functions delete/.test(l) && !/^\s*#/.test(l));
    expect(deletes).toEqual(['            if ! supabase functions delete "$fn" --project-ref "$PROJECT_REF" --yes >/dev/null 2>&1; then']);
    expect(stepRun('Remove retired functions')).toContain("infra/retired-functions.txt");
    expect(yml).toMatch(/- name: Remove retired functions\n\s+if: \$\{\{ !cancelled\(\) \}\}/);
  });
});

describe('Remove retired functions (the step script)', () => {
  let dir: string;
  let fake: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'retired-'));
    fake = join(dir, 'bin');
    mkdirSync(fake);
    mkdirSync(join(dir, 'infra'));
    mkdirSync(join(dir, 'supabase/functions/identify'), { recursive: true });
    writeFileSync(join(dir, LIST), '# comment\n\nold-a   gone for good\nold-b   also gone\n');
    // curl: the next answer for a function, from $FAKE/<name> (one per line;
    // the last one repeats): a status, "gw404" for the gateway's own 404, or
    // "000" for no connection (printed, then exit 7, as real curl does).
    // Records every call.
    writeFileSync(join(fake, 'curl'), `#!/usr/bin/env bash
url="\${@: -1}"; fn="\${url##*/}"; hdr=""
while [ $# -gt 0 ]; do [ "$1" = "-D" ] && hdr="$2"; shift; done
echo "curl $fn" >> "$FAKE/calls"
f="$FAKE/$fn"
code=$(head -n1 "$f"); [ "$(wc -l < "$f")" -gt 1 ] && sed -i 1d "$f"
: > "$hdr"
if [ "$code" = "gw404" ]; then printf 'HTTP/2 404\r\nsb-error-code: NOT_FOUND\r\n' > "$hdr"; code=404; fi
printf '%s' "$code"
[ "$code" = "000" ] && exit 7
exit 0
`, { mode: 0o755 });
    writeFileSync(join(fake, 'supabase'), `#!/usr/bin/env bash
echo "supabase $*" >> "$FAKE/calls"
echo "a body that must not be printed"
[ -f "$FAKE/delete-fails" ] && exit 1
exit 0
`, { mode: 0o755 });
    writeFileSync(join(fake, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function codes(fn: string, ...c: string[]) { writeFileSync(join(fake, fn), c.join('\n') + '\n'); }
  function run() {
    const r = spawnSync('bash', ['-e', '-c', stepRun('Remove retired functions')], {
      cwd: dir, encoding: 'utf8',
      env: { PATH: `${fake}:${process.env.PATH}`, FAKE: fake, PROJECT_REF: 'ref', RUNNER_TEMP: dir },
    });
    const calls = existsSync(join(fake, 'calls')) ? readFileSync(join(fake, 'calls'), 'utf8').trim().split('\n') : [];
    return { status: r.status, out: r.stdout + r.stderr, calls };
  }
  const deletes = (calls: string[]) => calls.filter((c) => c.startsWith('supabase'));

  it('with nothing deployed, deletes nothing and passes', () => {
    codes('old-a', 'gw404'); codes('old-b', 'gw404');
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(deletes(r.calls)).toEqual([]);
    expect(r.out).toContain('gone    old-a -> 404');
  });

  it('deletes a function still served, for this project, and checks it is 404 after', () => {
    codes('old-a', '401', '401', 'gw404'); codes('old-b', 'gw404');
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(deletes(r.calls)).toEqual(['supabase functions delete old-a --project-ref ref --yes']);
    expect(r.out).toContain('deleted old-a -> 404');
    expect(r.out).not.toContain('a body that must not be printed');
  });

  it('fails when a delete fails, and still tries the others', () => {
    codes('old-a', '401'); codes('old-b', '401', 'gw404');
    writeFileSync(join(fake, 'delete-fails'), '');
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('::error::delete failed: old-a');
    expect(deletes(r.calls)).toHaveLength(2);
  });

  it('fails when a deleted function still answers', () => {
    codes('old-a', '401'); codes('old-b', 'gw404');
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('::error::old-a still answers 401 after delete');
  });

  it('fails when the gateway cannot be reached, without deleting', () => {
    codes('old-a', '000'); codes('old-b', 'gw404');
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('::error::could not reach the gateway for old-a');
    expect(deletes(r.calls)).toEqual([]);
  });

  it('deletes a function that answers 404 itself, not the gateway', () => {
    codes('old-a', '404', 'gw404'); codes('old-b', 'gw404');
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(deletes(r.calls)).toEqual(['supabase functions delete old-a --project-ref ref --yes']);
  });

  it('passes with an empty list', () => {
    writeFileSync(join(dir, LIST), '# nothing retired\n\n');
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it('refuses a listed name whose folder exists', () => {
    writeFileSync(join(dir, LIST), 'identify   wrong\n');
    codes('identify', '401');
    const r = run();
    expect(r.status).not.toBe(0);
    expect(deletes(r.calls)).toEqual([]);
  });
});
