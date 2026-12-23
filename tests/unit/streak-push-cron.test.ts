/**
 * streak-push reminds each timezone at 19:55 local only when the cron is
 * hourly AND sends body {"mode":"hourly"}. Hourly without the body would
 * remind every subscription every hour; the body without hourly would
 * reach only UTC-6. Keep the two in step.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const sql = readFileSync(join(ROOT, 'docs/specs/infra/cron-schedules.sql'), 'utf8').replace(/(^|\s)--.*$/gm, '$1');
const ef = readFileSync(join(ROOT, 'supabase/functions/streak-push/index.ts'), 'utf8');

describe('streak-push cron', () => {
  const job = sql.split("PERFORM cron.schedule('streak-push-nightly'")[1]?.split('PERFORM cron.')[0] ?? '';

  it('runs hourly at :55 with the hourly body, posting to streak-push', () => {
    expect(job).toMatch(/^,\s*'55 \* \* \* \*'/);
    expect(job).toContain(`body    := '{"mode":"hourly"}'::jsonb`);
    expect(job).toContain("v_base || '/streak-push'");
  });

  it('the function understands that body and filters to 19:xx local', () => {
    expect(ef).toContain("=== 'hourly'");
    expect(ef).toContain('export const STREAK_LOCAL_HOUR = 19;');
    // The subscriptions a run is for: every one, or (hourly) those at 19:xx on their device.
    expect(ef).toMatch(/\(!hourly \|\| localHour\(resolveTz\(sub\.tz\), now\) === STREAK_LOCAL_HOUR\)/);
    expect(ef).toMatch(/for \(const sub of due\)/);
  });
});
