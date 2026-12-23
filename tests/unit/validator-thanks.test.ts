/**
 * Weekly validator thank-you (weekly-expert-lottery, notification kind
 * expert_id_lottery_win). Recognition only: no prize and nothing to claim.
 *
 * - The inbox copy (EN/ES) explains the draw and promises nothing.
 * - InboxView renders the kind with its own template, with and without the
 *   number of people in the draw.
 * - The opt-out toggle writes the key the Edge Function reads.
 * - The weekly cron calls the function with X-Cron-Secret and body '{}'.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';
import { ALGORITHMS } from '../../src/lib/algorithms';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

/** Same list as BANNED_WORDING in the Edge Function's Deno test. */
const BANNED = /\b(won|win|winner|prize|reward|free|claim|gift|redeem|congrat\w*|hurry|now|today only|don'?t miss|last chance|ganaste|ganador\w*|premio|recompensa|gratis|regal\w*|reclam\w*|canjea\w*|felicidades|apresúrate|no te lo pierdas|última oportunidad)\b|!|🎉/i;

const COPY = {
  en: { ...en.socialgraph.inbox, ...en.notifications.prefs },
  es: { ...es.socialgraph.inbox, ...es.notifications.prefs },
};

/** InboxView's validatorThanksText(), on the strings it reads. */
function render(lang: 'en' | 'es', pool: unknown): string {
  const c = COPY[lang];
  if (typeof pool === 'number' && Number.isInteger(pool) && pool > 0) {
    return c.kind_validator_thanks.replace('{{n}}', String(pool));
  }
  return c.kind_validator_thanks_no_count;
}

describe('weekly validator thank-you', () => {
  it.each(['en', 'es'] as const)('%s copy promises nothing (no prize, claim or urgency)', (lang) => {
    const c = COPY[lang];
    for (const key of ['kind_validator_thanks', 'kind_validator_thanks_no_count', 'inbox_validator_thanks'] as const) {
      expect(c[key], key).toBeTruthy();
      expect(BANNED.test(c[key]), `${lang}.${key}: ${c[key]}`).toBe(false);
    }
    expect(BANNED.test('You won a free expert ID! 🎉')).toBe(true);
  });

  it.each(['en', 'es'] as const)('%s template renders with and without the pool size', (lang) => {
    expect(COPY[lang].kind_validator_thanks).toContain('{{n}}');
    expect(COPY[lang].kind_validator_thanks_no_count).not.toContain('{{n}}');
    const withCount = render(lang, 12);
    expect(withCount).toContain('12');
    expect(withCount).not.toContain('{{');
    expect(withCount).toContain('3');
    for (const bad of [null, 0, -1, 1.5, '7']) expect(render(lang, bad)).toBe(COPY[lang].kind_validator_thanks_no_count);
  });

  it('InboxView gives the kind its own template, link and disclosure', () => {
    const src = read('src/components/InboxView.astro');
    expect(src).toContain("const VALIDATOR_THANKS = 'expert_id_lottery_win'");
    // Its two sentences reach the page with every other kind's (VIEW_KEYS).
    const view = read('src/lib/notification-view.ts');
    expect(view).toMatch(/'kind_validator_thanks', 'kind_validator_thanks_no_count'/);
    expect(view).toMatch(/case 'expert_id_lottery_win'/);
    expect(src).toContain('VIEW_KEYS.map');
    expect(src).toContain('data-algorithm="validator_thanks_draw"');
    // The text is escaped, never injected from the payload: the template is
    // escaped first, then each value.
    expect(src).toContain('if (html) out = escapeText(out);');
    expect(src).toContain('join(esc(val))');
  });

  it('is disclosed in the algorithms catalog, pointing at the notification settings', () => {
    const entry = ALGORITHMS.validator_thanks_draw;
    // A bare route like every other entry: the consumers add the locale.
    expect(entry.settings_path).toEqual({ en: '/profile/notifications', es: '/perfil/notificaciones' });
    expect(existsSync(join(ROOT, 'src/pages/en/profile/notifications.astro'))).toBe(true);
    expect(existsSync(join(ROOT, 'src/pages/es/perfil/notificaciones.astro'))).toBe(true);
    for (const lang of ['en', 'es'] as const) {
      for (const text of [entry.headline[lang], entry.summary[lang], ...entry.copy[lang].inputs]) {
        expect(BANNED.test(text), text).toBe(false);
      }
    }
  });

  it('the opt-out toggle writes the key the Edge Function reads', () => {
    const view = read('src/components/NotificationPrefsView.astro');
    expect(view).toContain("{ key: 'validator_thanks', label: p.inbox_validator_thanks");
    const ef = read('supabase/functions/weekly-expert-lottery/index.ts');
    expect(ef).toContain('inbox.validator_thanks === false');
  });

  it('is scheduled weekly with X-Cron-Secret and an empty body', () => {
    const sql = read('docs/specs/infra/cron-schedules.sql').replace(/(^|\s)--.*$/gm, '$1');
    const job = sql.split("PERFORM cron.schedule('weekly-validator-thanks'")[1]?.split('PERFORM cron.')[0] ?? '';
    expect(job).toMatch(/^,\s*'17 6 \* \* 1'/);
    expect(job).toContain("v_base || '/weekly-expert-lottery'");
    expect(job).toContain('X-Cron-Secret');
    expect(job).toContain("body    := '{}'::jsonb");
  });

  it('the Edge Function copy carries no prize wording either', () => {
    const ef = read('supabase/functions/weekly-expert-lottery/index.ts');
    const strings = [...ef.matchAll(/(title|body)_(en|es):\s*([^\n]+)/g)].map((m) => m[3]);
    expect(strings.length).toBeGreaterThanOrEqual(4);
    for (const s of strings) expect(BANNED.test(s.replace(/\$\{[^}]+\}/g, '')), s).toBe(false);
  });
});
