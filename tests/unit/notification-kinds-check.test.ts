/**
 * Every notification kind and karma reason the code writes is allowed by
 * the CHECK constraint the schema leaves in place.
 *
 * Both CHECKs are redefined several times in supabase-schema.sql; the last
 * definition wins on every apply. A redefinition that forgets a value makes
 * that INSERT fail, and nothing notices when the caller ignores the error:
 * #1015 found karma reasons rejected for weeks, and the ban/appeal widening
 * of notifications.kind silently dropped 'vertex_token_expiring'.
 */
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT, functionWrites, lastCheckValues, sqlNotificationKinds } from './helpers/notification-writers';

describe('CHECK constraints accept what the code writes', () => {
  const kinds = lastCheckValues('notifications_kind_check', 'kind');
  const reasons = lastCheckValues('karma_events_reason_check', 'reason');

  it('parses the constraints and the writers (sanity)', () => {
    expect(kinds.has('follow')).toBe(true);
    expect(reasons.has('consensus_win')).toBe(true);
    expect(functionWrites('notifications', 'kind').size).toBeGreaterThan(0);
    expect(sqlNotificationKinds().has('ops_watch_stale')).toBe(true);
    expect(existsSync(join(ROOT, 'supabase/functions/weekly-expert-lottery/index.ts'))).toBe(true);
  });

  it('every notification kind an Edge Function or SQL job inserts is allowed', () => {
    const missing = [...functionWrites('notifications', 'kind'), ...sqlNotificationKinds()]
      .filter(([k]) => !kinds.has(k))
      .map(([k, where]) => `${k} (${where})`);
    expect(missing).toEqual([]);
  });

  it('every karma reason an Edge Function inserts is allowed', () => {
    const missing = [...functionWrites('karma_events', 'reason')]
      .filter(([r]) => !reasons.has(r))
      .map(([r, where]) => `${r} (${where})`);
    expect(missing).toEqual([]);
  });
});
