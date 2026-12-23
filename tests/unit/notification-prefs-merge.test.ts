/**
 * Notification settings write only the toggles changed on the page, on top
 * of the stored preferences, so a stale tab cannot undo an email
 * unsubscribe (or another tab's change). The page doing so is checked in
 * tests/e2e/notification-settings.spec.ts.
 */
import { describe, it, expect } from 'vitest';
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
