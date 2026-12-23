/**
 * The pages that count "today" ask the server for the member's own day
 * (member_day: their zone, else solar time where they observed), so the
 * page and the server never disagree: the daily challenge's "done today",
 * the member's own heatmap and the once-a-day surprise cap.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8');

describe("today is the member's own day", () => {
  it('the daily challenge is done by the member\'s day, not the device\'s or UTC', () => {
    const src = read('src/components/HomeWidgets.astro');
    expect(src).toMatch(/observedOnMyDay\(supabase\)/);
    expect(src).not.toMatch(/startOfLocalDayUTC/);
  });

  it('the own heatmap reads my_calendar_buckets and ends on my_local_day; someone else\'s stays on UTC days', () => {
    const src = read('src/components/profile/ProfileCalendarHeatmap.astro');
    expect(src).toMatch(/loadMyDayCounts\(supabase, 365\), loadMyLocalDay\(supabase\)/);
    expect(src).toMatch(/from\('profile_calendar_buckets'\)/);
  });

  it('the surprise cap on the page uses the member\'s day', () => {
    const src = read('src/lib/surprise-trigger.ts');
    expect(src).toMatch(/loadMyLocalDay\(getSupabase\(\)\)/);
    expect(src).toMatch(/dailyCapReached\(day\)/);
    expect(src).toMatch(/recordShown\(candidate\.kind, day\)/);
  });

  it('the server counts the same days', () => {
    const sql = read('docs/specs/infra/supabase-schema.sql');
    expect(sql).toMatch(/v_doy\s+int := EXTRACT\(DOY FROM public\.member_day\(p_user_id\)\)::int;/);
    expect(sql).toMatch(/v_count := public\.surprises_on_member_day\(v_uid\);/);
    expect(sql).toMatch(/AND o\.observed_at > now\(\) - interval '24 hours'/);
  });
});
