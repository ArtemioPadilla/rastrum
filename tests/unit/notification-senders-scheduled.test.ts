/**
 * Every Edge Function that sends something a Profile → Notifications toggle
 * controls is scheduled. notification-toggles-parity.test.ts ties each
 * toggle to a preference check in some function; this ties that function to
 * a pg_cron job, so a toggle can't promise a notice nothing ever runs.
 * (The migration-window notice was a toggle with no sender until #907 took
 * the toggle off the page.)
 *
 * A sender is a function that checks a preference before sending: it calls
 * pushVerdict(), rpc('digest_recipients') or tests `inbox.<key> === false`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const FN_DIR = join(ROOT, 'supabase/functions');
const SENDS = /pushVerdict\(|rpc\('digest_recipients'|inbox\.[a-z0-9_]+\s*===\s*false/;

function senders(): string[] {
  return readdirSync(FN_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => d.name)
    .filter((name) =>
      readdirSync(join(FN_DIR, name))
        .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
        .some((f) => SENDS.test(readFileSync(join(FN_DIR, name, f), 'utf8'))))
    .sort();
}

const sql = ['docs/specs/infra/cron-schedules.sql', 'docs/specs/infra/supabase-schema.sql']
  .map((p) => readFileSync(join(ROOT, p), 'utf8').replace(/^\s*--.*$/gm, ''))
  .join('\n');

/** The text from each cron.schedule( to the next cron.schedule( or cron.unschedule(. */
const scheduleCalls = sql.split(/cron\.schedule\(/).slice(1).map((s) => s.split(/cron\.unschedule\(/)[0]);

describe('notification senders are scheduled', () => {
  it('finds the senders behind the toggles', () => {
    expect(senders()).toEqual(['kairos-fire', 'streak-push', 'weekly-digest', 'weekly-expert-lottery']);
  });

  for (const name of senders()) {
    it(`${name} has a pg_cron job that calls it`, () => {
      const calls = scheduleCalls.filter((c) => c.includes(`/${name}'`) || c.includes(`/functions/v1/${name}'`));
      expect(calls.length).toBeGreaterThan(0);
    });
  }
});

describe('the migration-window toggle stays off the pages', () => {
  // kairos-fire sends no migration_window notice, so nothing may offer it.
  // KairosMigrationWindowSection is kept (unmounted) with the table and any
  // saved choice; mounting it again needs a sender first.
  function files(dir: string): string[] {
    return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : /\.(astro|ts)$/.test(e.name) ? [join(dir, e.name)] : []);
  }

  it('no page or component imports KairosMigrationWindowSection', () => {
    const importers = files('src').filter((f) =>
      !f.endsWith('KairosMigrationWindowSection.astro') &&
      /KairosMigrationWindowSection/.test(readFileSync(join(ROOT, f), 'utf8')));
    expect(importers).toEqual([]);
  });

  it('kairos-fire has no migration_window sender', () => {
    expect(readFileSync(join(FN_DIR, 'kairos-fire/index.ts'), 'utf8')).not.toMatch(/migration_window/);
  });
});
