import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';

const view = readFileSync(resolve(__dirname, '../../src/components/SponsoringView.astro'), 'utf8');

// Claude subscription tokens are not offered for sponsoring, and the page
// says why in both languages.
describe('sponsoring page: no Claude subscription tokens', () => {
  it('does not offer the subscription-token kind', () => {
    expect(view).not.toMatch(/<option value="oauth_token"/);
    expect(view).not.toMatch(/sk-ant-oat0/);
  });

  it('refuses one before sending it, and maps the server refusal', () => {
    expect(view).toMatch(/isSubscriptionToken\(secret\)/);
    // the server's refusal is read as its own kind, with the same sentence
    const kinds = readFileSync(resolve(__dirname, '../../src/lib/sponsor-error.ts'), 'utf8');
    expect(kinds).toMatch(/subscription_token_not_accepted: 'subscription_token'/);
    expect(view).toMatch(/subscription_token: tr\.sponsoring\.subscription_token_refused/);
    // resuming a sponsorship says why it was refused
    expect(view).toMatch(/else if \(r\.error\) showToast\(\{ message: failText\(r\.error/);
  });

  it('never offers a subscription token as the credential to sponsor or fund a pool with', () => {
    // pool dialog, add beneficiary, approve request
    expect(view.match(/c\.kind !== 'oauth_token'/g)?.length).toBe(3);
    const donate = readFileSync(resolve(__dirname, '../../src/components/PoolDonateView.astro'), 'utf8');
    expect(donate).toMatch(/c\.kind !== 'oauth_token'/);
  });

  it('Settings refuses one as a personal Anthropic key, with the same message', () => {
    const form = readFileSync(resolve(__dirname, '../../src/components/ProfileEditForm.astro'), 'utf8');
    expect(form).toMatch(/data-subscription-refused=\{tr\.sponsoring\.subscription_token_refused\}/);
    expect(form).toMatch(/if \(isSubscriptionToken\(value\)\)/);
    for (const page of ['src/pages/en/profile/settings/[tab].astro', 'src/pages/es/perfil/ajustes/[tab].astro']) {
      const src = readFileSync(resolve(__dirname, '../..', page), 'utf8');
      expect(src, page).toMatch(/data-subscription-refused=\{tr\.sponsoring\.subscription_token_refused\}/);
      expect(src, page).toMatch(/val\?\.startsWith\('sk-ant-oat'\)\) \{\n\s+anthropicInput\.setCustomValidity/);
    }
  });

  for (const [lang, bag] of [['en', en], ['es', es]] as const) {
    it(`${lang} explains that an API key is needed`, () => {
      const s = (bag as unknown as { sponsoring: Record<string, string> }).sponsoring;
      expect(s.subscription_token_refused).toMatch(/sk-ant-api03/);
      expect(s.subscription_token_stored.length).toBeGreaterThan(10);
      expect(JSON.stringify(bag)).not.toMatch(/long-lived token|token de larga duración/i);
    });
  }
});
