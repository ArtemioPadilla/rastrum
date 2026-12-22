/**
 * Weekly backup (.github/workflows/backup.yml): what a public repository
 * must never let slip, and that "green" is not read as "stored". The dump and
 * restore themselves run in the workflow's `selftest` job.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const wf = read('.github/workflows/backup.yml');
const code = wf.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const script = read('scripts/backup-db.sh');
const steps = code.split(/\n {6}- (?=name:|uses:|run:)/);
const step = (name: string) => steps.find((s) => s.startsWith(`name: ${name}`)) ?? '';

describe('backup.yml', () => {
  it('stores only what the owner alone can open, and never as a GitHub artifact or cache', () => {
    expect(code).not.toMatch(/upload-artifact|actions\/cache/);
    const store = step('Encrypt, store and read back');
    const encrypt = store.indexOf('backup-db.sh encrypt');
    expect(encrypt).toBeGreaterThan(0);
    expect(store.indexOf('rclone copyto "$file"')).toBeGreaterThan(encrypt);
    // Nothing else sends the dump anywhere.
    expect(code.match(/rclone copy/g)).toHaveLength(1);
    expect(script).toMatch(/age -r "\$recipient"/);
  });

  it('restores the dump before storing it, and reads it back after', () => {
    const order = ['Dump the database', 'Restore it into an empty database and compare', 'Encrypt, store and read back', 'Copy the photos and audio']
      .map((n) => code.indexOf(`- name: ${n}`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const store = step('Encrypt, store and read back');
    expect(store.indexOf('echo "stored=true"')).toBeGreaterThan(store.indexOf('if [ "$want" != "$got" ]'));
    // Old copies go only after the new one is known to be good.
    expect(store.indexOf('--min-age 90d')).toBeGreaterThan(store.indexOf('echo "stored=true"'));
  });

  it('the `stored` job, which the digest reads, needs a verified copy', () => {
    expect(code).toMatch(/\n {2}stored:\n {4}needs: backup\n {4}if: \$\{\{ !cancelled\(\) && needs\.backup\.outputs\.stored == 'true' \}\}/);
    expect(read('scripts/lib/maintainer-digest.ts')).toContain("j.name === 'stored'");
  });

  it('pull requests see no secret, and failures open an ops alert', () => {
    const selftest = code.slice(code.indexOf('\n  selftest:'), code.indexOf('\n  backup:'));
    expect(selftest).toContain("if: github.event_name == 'pull_request'");
    expect(selftest).not.toMatch(/secrets\.|vars\./);
    expect(code.slice(code.indexOf('\n  backup:'))).toContain("if: github.event_name != 'pull_request'");
    expect(wf).toMatch(/^name: Weekly backup$/m);
    expect(read('.github/workflows/ops-alert.yml')).toMatch(/^ {6}- Weekly backup$/m);
  });

  it('keeps rclone messages, which name files, out of the public log', () => {
    const media = step('Copy the photos and audio');
    for (const cmd of ['rclone sync', 'rclone delete']) {
      const at = media.indexOf(cmd);
      expect(at, cmd).toBeGreaterThan(0);
      expect(media.slice(at, media.indexOf('$log"', at) + 5), cmd).toMatch(/2> "\$log"$/);
    }
    expect(media).toContain('--max-delete 500');
  });
});

describe('backup-db.sh', () => {
  it('leaves out the vault and every auth row but the accounts', () => {
    expect(script).toMatch(/^MANAGED=.*'vault'/m);
    expect(script).toMatch(/^AUTH_ROWS="'users','identities'"$/m);
    expect(script).toContain('--exclude-table-data="auth.$t"');
  });
});
