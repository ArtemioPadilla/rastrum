/**
 * Weekly digest timing (supabase/functions/weekly-digest/schedule.ts): the
 * cron runs hourly; a user is due on Monday at 14:00 their time, at most
 * once in six days.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isDigestDue,
  localWeekdayHour,
  observationShareUrl,
} from '../../supabase/functions/weekly-digest/schedule';

// 2026-12-21 is a Monday.
const at = (iso: string) => new Date(iso);

describe('localWeekdayHour', () => {
  it('reads weekday and hour in the user time zone, UTC when unknown', () => {
    expect(localWeekdayHour(at('2026-12-21T20:00:00Z'), 'America/Mexico_City')).toEqual({ weekday: 1, hour: 14 });
    expect(localWeekdayHour(at('2026-12-21T14:00:00Z'), null)).toEqual({ weekday: 1, hour: 14 });
    expect(localWeekdayHour(at('2026-12-21T14:00:00Z'), 'Not/AZone')).toEqual({ weekday: 1, hour: 14 });
    expect(localWeekdayHour(at('2026-12-21T00:30:00Z'), 'UTC')).toEqual({ weekday: 1, hour: 0 });
  });
});

describe('isDigestDue', () => {
  const mx = 'America/Mexico_City';
  it('is due from Monday 14:00 local until Monday ends (a failed hour is retried)', () => {
    expect(isDigestDue(at('2026-12-21T20:00:00Z'), mx, null)).toBe(true);   // Mon 14:00 MX
    expect(isDigestDue(at('2026-12-21T21:00:00Z'), mx, null)).toBe(true);   // Mon 15:00 MX, not yet sent
    expect(isDigestDue(at('2026-12-22T05:00:00Z'), mx, null)).toBe(true);   // Mon 23:00 MX
    expect(isDigestDue(at('2026-12-22T06:00:00Z'), mx, null)).toBe(false);  // Tue 00:00 MX
    expect(isDigestDue(at('2026-12-22T20:00:00Z'), mx, null)).toBe(false);  // Tue 14:00 MX
    expect(isDigestDue(at('2026-12-21T14:00:00Z'), mx, null)).toBe(false);  // Mon 08:00 MX
    // Every hour of a week, recording each send: sent exactly once.
    let last: string | null = null;
    let sends = 0;
    for (let h = 0; h < 24 * 7; h++) {
      const t = new Date(Date.UTC(2026, 11, 20) + h * 3600_000);
      if (isDigestDue(t, mx, last)) { sends++; last = t.toISOString(); }
    }
    expect(sends).toBe(1);
  });

  it('never twice within six days', () => {
    const now = at('2026-12-21T20:00:00Z');
    expect(isDigestDue(now, mx, '2026-12-21T20:00:05Z')).toBe(false); // a repeated hour
    expect(isDigestDue(now, mx, '2026-12-17T20:00:00Z')).toBe(false); // 4 days ago
    expect(isDigestDue(now, mx, '2026-12-14T20:00:00Z')).toBe(true);  // last Monday
    expect(isDigestDue(now, mx, 'not a date')).toBe(true);
  });

  it('links observations to the locale-neutral share page', () => {
    expect(observationShareUrl('abc')).toBe('https://rastrum.org/share/obs/?id=abc');
  });
});

describe('weekly-digest stays off until turned on', () => {
  const src = readFileSync(join(__dirname, '../../supabase/functions/weekly-digest/index.ts'), 'utf8');
  it('checks the flag before any recipient query or send', () => {
    const flag = src.indexOf(".from('app_feature_flags').select('value').eq('key', DIGEST_FLAG)");
    const off = src.indexOf("if ((flag as { value?: boolean } | null)?.value !== true) return ok({ sent: 0, disabled: 'flag_off' });");
    expect(flag).toBeGreaterThan(-1);
    expect(off).toBeGreaterThan(flag);
    expect(off).toBeLessThan(src.indexOf("db.rpc('digest_recipients')"));
    expect(off).toBeLessThan(src.indexOf('sendEmail('));
    expect(src).toContain("export const DIGEST_FLAG = 'weeklyDigest';");
  });

  it('the flag is seeded off', () => {
    const schema = readFileSync(join(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');
    expect(schema).toMatch(/\('weeklyDigest',[^\n]*, false, 'notifications'\),/);
    // The seed never overwrites a live value.
    const seed = schema.slice(schema.indexOf("('weeklyDigest',"));
    expect(seed.slice(0, seed.indexOf('-- value is intentionally NOT updated on conflict'))).not.toMatch(/value\s*=\s*EXCLUDED\.value/);
  });

  it('digest_recipients honours the weekly-digest email toggle', () => {
    const schema = readFileSync(join(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');
    const fn = schema.slice(schema.indexOf('CREATE OR REPLACE FUNCTION public.digest_recipients()'));
    expect(fn.slice(0, fn.indexOf('$$;'))).toContain("COALESCE(u.notification_prefs #>> '{email,weekly_digest}', 'true') <> 'false'");
  });
});
