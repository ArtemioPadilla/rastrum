/**
 * The research-grade validator bar (how many agreeing validators, how old
 * their accounts) is tuned in one place, research_grade_validator_bar().
 * The trigger and the daily recheck read it; neither hard-codes the numbers.
 * Behaviour is tested in tests/sql/consensus.sql (cases 8-13).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const schema = readFileSync(resolve(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');
const cron = readFileSync(resolve(__dirname, '../../docs/specs/infra/cron-schedules.sql'), 'utf8');

function body(fn: string): string {
  const start = schema.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`);
  expect(start, `${fn} is defined`).toBeGreaterThan(0);
  return schema.slice(start, schema.indexOf('END $$;', start));
}

describe('research-grade validator bar', () => {
  it('is defined once, as the single tunable place', () => {
    expect(schema.match(/FUNCTION public\.research_grade_validator_bar\(\)/g)).toHaveLength(1);
    expect(schema).toMatch(/research_grade_validator_bar\(\)[\s\S]{0,200}SELECT 2, interval '7 days';/);
  });

  it.each(['research_grade_validator_bar_guard', 'recheck_pending_research_grade'])(
    '%s reads the bar and hard-codes no account age',
    (fn) => {
      const b = body(fn);
      expect(b).toContain('public.research_grade_validator_bar()');
      // The bar's own values live only in research_grade_validator_bar().
      expect(b).not.toContain("'7 days'");
      expect(b).not.toMatch(/<\s*2\b/);
    },
  );

  it('the guard fires after identifications_validation_guard', () => {
    expect('identifications_validation_rg_bar' > 'identifications_validation_guard').toBe(true);
    expect(schema).toMatch(/CREATE TRIGGER identifications_validation_rg_bar\s+BEFORE UPDATE OF is_research_grade ON public\.identifications/);
  });

  it('the daily recheck is scheduled', () => {
    expect(cron).toMatch(/'research-grade-recheck-daily',\s*'[^']+',\s*\$\$ SELECT public\.recheck_pending_research_grade\(\); \$\$/);
  });
});
