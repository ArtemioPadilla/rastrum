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
    expect(view).not.toMatch(/sk-ant-oat01/);
  });

  it('refuses one before sending it, and maps the server refusal', () => {
    expect(view).toMatch(/isSubscriptionToken\(secret\)/);
    expect(view).toMatch(/subscription_token_not_accepted/);
  });

  it('never offers a subscription token as the credential to sponsor or fund a pool with', () => {
    // pool dialog, add beneficiary, approve request
    expect(view.match(/c\.kind !== 'oauth_token'/g)?.length).toBe(3);
    const donate = readFileSync(resolve(__dirname, '../../src/components/PoolDonateView.astro'), 'utf8');
    expect(donate).toMatch(/c\.kind !== 'oauth_token'/);
  });

  for (const [lang, bag] of [['en', en], ['es', es]] as const) {
    it(`${lang} explains that an API key is needed`, () => {
      const s = (bag as unknown as { sponsoring: Record<string, string> }).sponsoring;
      expect(s.subscription_token_refused).toMatch(/sk-ant-api03/);
      expect(s.subscription_token_stored.length).toBeGreaterThan(10);
      expect(JSON.stringify(bag)).not.toMatch(/long-lived token sk-ant-oat01|token sk-ant-oat01/);
    });
  }
});
