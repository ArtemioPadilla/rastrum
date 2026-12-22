/**
 * Three cron jobs did nothing (docs/silent-failure-patterns.md): they are
 * unscheduled by name on every cron apply and scheduled nowhere, so a
 * database that still has them loses them on the next db-apply. Their
 * functions and tables stay.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const CRON = readFileSync('docs/specs/infra/cron-schedules.sql', 'utf8');
const SCHEMA = readFileSync('docs/specs/infra/supabase-schema.sql', 'utf8');
const RETIRED = ['vertex_token_expiry_monitor', 'ai_errors_log_cleanup', 'recompute-taxa-rarity'];
const strip = (s: string) => s.replace(/--[^\n]*/g, '');

describe('retired cron jobs', () => {
  it('are unscheduled by name in cron-schedules.sql', () => {
    const block = /SELECT cron\.unschedule\(jobname\) FROM cron\.job\s+WHERE jobname IN \(([^)]*)\);/.exec(strip(CRON));
    expect(block).not.toBeNull();
    expect(block![1].split(',').map((x) => x.trim().replace(/'/g, '')).sort()).toEqual([...RETIRED].sort());
  });

  it('are scheduled nowhere', () => {
    for (const name of RETIRED) {
      for (const sql of [CRON, SCHEMA]) {
        expect(strip(sql)).not.toMatch(new RegExp(`cron\\.schedule\\(\\s*'${name}'`));
      }
    }
  });

  it('what they would have done is still done or never needed', () => {
    // recompute_user_stats() (nightly) recomputes the rarity tiers itself.
    const fn = SCHEMA.slice(SCHEMA.indexOf('CREATE OR REPLACE FUNCTION public.recompute_user_stats()'));
    expect(fn.slice(0, fn.indexOf('$$;'))).toMatch(/\n\s*PERFORM public\.recompute_taxa_rarity\(\);/);
    expect(strip(CRON)).toMatch(/cron\.schedule\(\s*'recompute-user-stats-nightly'/);
    // Nothing writes the token expiry the Vertex monitor read, or the AI error log.
    const writers = (re: RegExp) => [strip(SCHEMA), strip(CRON)].some((s) => re.test(s));
    expect(writers(/token_expires_at\s*=|INSERT INTO public\.sponsor_credentials[^;]*token_expires_at/)).toBe(false);
    expect(writers(/INSERT INTO public\.ai_errors_log/)).toBe(false);
  });
});
