import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attachErrorView } from './chat-attach-error';

const S = {
  signIn: 'Sign in to attach observations, species and projects.',
  signInLink: 'Sign in',
  signInHref: '/en/sign-in/',
  failed: 'Failed to load context.',
};

describe('attachErrorView', () => {
  it('signed out: asks to sign in, with a persistent link to the sign-in route', () => {
    expect(attachErrorView(false, S)).toEqual({
      text: S.signIn,
      link: { label: 'Sign in', href: '/en/sign-in/' },
      persist: true,
    });
  });

  it('signed in: the generic text, no link', () => {
    expect(attachErrorView(true, S)).toEqual({ text: S.failed, persist: false });
  });
});

describe('ChatView attach handler', () => {
  const src = readFileSync(join(__dirname, '../components/ChatView.astro'), 'utf8');
  const handler = src.slice(src.indexOf("addEventListener('rastrum:chat-attach-entity'"));
  const body = handler.slice(0, handler.indexOf('\n    });'));

  it('never shows raw error text from the fetch', () => {
    expect(body).toContain('attachErrorView');
    expect(body).not.toMatch(/e\.message|\.message\b/);
  });
});

describe('i18n', () => {
  for (const lang of ['en', 'es']) {
    it(`${lang} has the attach error strings`, () => {
      const chat = JSON.parse(readFileSync(join(__dirname, `../i18n/${lang}.json`), 'utf8')).chat;
      for (const k of ['attach_sign_in', 'attach_sign_in_link', 'attach_failed']) {
        expect(typeof chat[k], `${lang} chat.${k}`).toBe('string');
        expect(chat[k].length).toBeGreaterThan(3);
      }
    });
  }
});
