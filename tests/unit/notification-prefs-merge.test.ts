/**
 * Notification settings write only the toggles changed on the page, on top
 * of the stored preferences, so a stale tab cannot undo an email
 * unsubscribe (or another tab's change).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyPrefChanges } from '../../src/lib/notification-prefs-merge';

describe('applyPrefChanges', () => {
  it('keeps keys changed elsewhere (e.g. an unsubscribe) and applies only the page changes', () => {
    const stored = { email: { weekly_digest: false, badge_unlock: true }, push: { streak_reminder: true } };
    const out = applyPrefChanges(stored, [{ path: ['push', 'streak_reminder'], value: false }]);
    expect(out).toEqual({ email: { weekly_digest: false, badge_unlock: true }, push: { streak_reminder: false } });
    expect(stored.push.streak_reminder).toBe(true); // input untouched
  });

  it('creates missing groups and replaces whole values like quiet_hours', () => {
    expect(applyPrefChanges(null, [
      { path: ['email', 'weekly_digest'], value: true },
      { path: ['quiet_hours'], value: { start: 22, end: 7 } },
    ])).toEqual({ email: { weekly_digest: true }, quiet_hours: { start: 22, end: 7 } });
    expect(applyPrefChanges({ email: 'x' }, [{ path: ['email', 'a'], value: false }])).toEqual({ email: { a: false } });
  });
});

describe('NotificationPrefsView', () => {
  const src = readFileSync(join(__dirname, '../../src/components/NotificationPrefsView.astro'), 'utf8');
  it('re-reads the stored prefs and writes the merge, never the page copy', () => {
    const save = src.slice(src.indexOf('async function savePrefsNow()'), src.indexOf('function scheduleSave()'));
    expect(save).toContain('const fresh = await getMyProfile({ fresh: true });');
    expect(save).toContain('applyPrefChanges(fresh.notification_prefs, pending.map(([, c]) => c))');
    expect(save).toContain('.update({ notification_prefs: merged })');
    expect(save).not.toContain('.update({ notification_prefs: prefs })');
    // A change made while this save was in flight is kept.
    expect(save).toContain('if (changes.get(key) === c) changes.delete(key);');
    expect(save).toContain('prefs = applyPrefChanges(merged, changes.values()) as NotifPrefs;');
    // Saves are serialized.
    expect(src).toContain('saving = saving.then(savePrefsNow, savePrefsNow);');
  });
});
