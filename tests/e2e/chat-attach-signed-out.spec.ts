/**
 * Chat context cards are for signed-in users: the database refuses anon.
 * A signed-out deep link (?attach=observation:<id>, e.g. from Ask Rastrum
 * on a public observation) does not call chat_entity_card at all: it shows
 * a sign-in message whose link carries the chat URL as ?next=, keeps
 * ?attach= in the address bar, and the Context button isn't offered.
 */
import { test, expect } from '@playwright/test';

/** #chat-form stays hidden until a chat model is cached; keep it visible. */
async function pinComposerVisible(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    const pin = () => {
      const form = document.getElementById('chat-form');
      if (!form) return;
      form.classList.remove('hidden');
      // Only touch the class when it changed: an unconditional remove rewrites
      // the attribute and re-fires the observer forever.
      new MutationObserver(() => { if (form.classList.contains('hidden')) form.classList.remove('hidden'); })
        .observe(form, { attributes: true, attributeFilter: ['class'] });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', pin);
    else pin();
  });
}

for (const { lang, path, text, link, href } of [
  { lang: 'en', path: '/en/chat/', text: 'Sign in to attach context from Rastrum.', link: 'Sign in', href: '/en/sign-in/' },
  { lang: 'es', path: '/es/chat/', text: 'Ingresa para adjuntar contexto de Rastrum.', link: 'Ingresar', href: '/es/ingresar/' },
] as const) {
  test(`signed-out attach shows a sign-in message (${lang})`, async ({ page }) => {
    await pinComposerVisible(page);
    let rpcCalls = 0;
    await page.route('**/rest/v1/rpc/chat_entity_card*', (route) => {
      rpcCalls += 1;
      return route.fulfill({ status: 401, contentType: 'application/json', body: '{"code":"42501"}' });
    });
    const attach = 'observation:00000000-0000-0000-0000-000000000001';
    await page.goto(`${path}?attach=${attach}`);
    const err = page.locator('#chat-attach-error');
    await expect(err).toBeVisible();
    await expect(err).toContainText(text);
    const next = encodeURIComponent(`${path}?attach=${attach}`);
    await expect(err.getByRole('link', { name: link })).toHaveAttribute('href', `${href}?next=${next}`);
    await expect(err).not.toContainText('permission denied');
    await expect(page).toHaveURL(new RegExp(`\\?attach=${attach}$`));
    await expect(page.locator('#chat-attach-entity-btn')).toBeHidden();
    expect(rpcCalls).toBe(0);
  });
}
