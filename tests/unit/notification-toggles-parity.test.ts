/**
 * Every notification preference an Edge Function checks must have a toggle
 * in Profile → Notifications (NotificationPrefsView), under the same channel
 * and key. Otherwise the person cannot turn it off: the opt-out model reads
 * a missing key as "on". The day-3 nudge shipped with its check
 * (kairos-fire, trigger day3_nudge) and no toggle.
 *
 * Sources read here:
 *   push:  pushVerdict(db, …, '<trigger>', …) literals, plus the values of
 *          kairos-fire's KAIROS_TRIGGER map;
 *   inbox: `inbox.<key> === false` checks (weekly-expert-lottery).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';

const ROOT = join(__dirname, '../..');
const FN_DIR = join(ROOT, 'supabase/functions');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) return sources(p);
    return entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [readFileSync(p, 'utf8')] : [];
  });
}

const efSrc = sources(FN_DIR);

function checkedTriggers(): { push: Set<string>; inbox: Set<string>; dynamicCalls: number } {
  const push = new Set<string>();
  const inbox = new Set<string>();
  let dynamicCalls = 0;
  for (const src of efSrc) {
    for (const m of src.matchAll(/pushVerdict\(\s*db\s*,\s*[^,]+,\s*([^,]+),/g)) {
      const arg = m[1].trim();
      const lit = arg.match(/^'([a-z0-9_]+)'$/);
      if (lit) push.add(lit[1]);
      else if (/^KAIROS_TRIGGER\[/.test(arg)) { /* values collected below */ }
      else dynamicCalls++;
    }
    const map = src.match(/export const KAIROS_TRIGGER[^=]*=\s*\{([\s\S]*?)\};/);
    if (map) for (const v of map[1].matchAll(/:\s*'([a-z0-9_]+)'/g)) push.add(v[1]);
    for (const m of src.matchAll(/inbox\.([a-z0-9_]+)\s*===\s*false/g)) inbox.add(m[1]);
  }
  return { push, inbox, dynamicCalls };
}

const view = readFileSync(join(ROOT, 'src/components/NotificationPrefsView.astro'), 'utf8');

function toggles(list: string): Array<{ key: string; label: string }> {
  const block = view.match(new RegExp(`const ${list} = \\[([\\s\\S]*?)\\] as const;`));
  if (!block) return [];
  return [...block[1].matchAll(/key:\s*'([a-z0-9_]+)',\s*label:\s*p\.([a-z0-9_]+)/g)].map((m) => ({ key: m[1], label: m[2] }));
}

const { push, inbox, dynamicCalls } = checkedTriggers();

describe('notification toggles cover every checked preference', () => {
  it('finds the checks (sanity)', () => {
    expect(push.has('streak_reminder')).toBe(true);
    expect(push.has('kairos_golden_hour')).toBe(true);
    expect(inbox.has('validator_thanks')).toBe(true);
    // A trigger built at run time could not be checked here.
    expect(dynamicCalls).toBe(0);
  });

  it('every push trigger has a push toggle', () => {
    const keys = new Set(toggles('PUSH_TOGGLES').map((t) => t.key));
    expect([...push].filter((t) => !keys.has(t)), 'add it to PUSH_TOGGLES in NotificationPrefsView').toEqual([]);
    expect(view).toContain('data-channel="push"');
  });

  it('every inbox preference has an inbox toggle', () => {
    const keys = new Set(toggles('INBOX_TOGGLES').map((t) => t.key));
    expect([...inbox].filter((t) => !keys.has(t)), 'add it to INBOX_TOGGLES in NotificationPrefsView').toEqual([]);
    expect(view).toContain('data-channel="inbox"');
  });

  it('every toggle has an EN and ES label', () => {
    const enPrefs = en.notifications.prefs as Record<string, string>;
    const esPrefs = es.notifications.prefs as Record<string, string>;
    for (const t of [...toggles('PUSH_TOGGLES'), ...toggles('INBOX_TOGGLES'), ...toggles('EMAIL_TOGGLES')]) {
      expect(enPrefs[t.label], `en ${t.label}`).toBeTruthy();
      expect(esPrefs[t.label], `es ${t.label}`).toBeTruthy();
    }
  });
});
