import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attachErrorView, safeChatReturnPath, signInHrefWithReturn } from './chat-attach-error';

const S = {
  signIn: 'Sign in to attach context from Rastrum.',
  signInLink: 'Sign in',
  signInHref: '/en/sign-in/',
  failed: 'Failed to load context.',
};

describe('safeChatReturnPath', () => {
  it.each([
    ['/en/chat/', '/en/chat/'],
    ['/es/chat/', '/es/chat/'],
    ['/en/chat/?attach=observation:abc-123', '/en/chat/?attach=observation:abc-123'],
    ['/es/chat/?x=1&attach=project:my-slug', '/es/chat/?x=1&attach=project:my-slug'],
    ['/en/chat/#top', '/en/chat/'],
  ])('keeps %s', (input, out) => {
    expect(safeChatReturnPath(input)).toBe(out);
  });

  it.each([
    null, undefined, '', 'en/chat/', 'https://evil.example/en/chat/', '//evil.example/en/chat/',
    '/\\evil.example/en/chat/', '\\\\evil.example', 'javascript:alert(1)', '/en/chat', '/en/chatty/',
    '/fr/chat/', '/en/profile/', '/en/chat/../profile/', '/en/chat/%2e%2e/profile/', ' /en/chat/',
    '/en/chat/\n', '/en/chat/\t?x', '/%2F%2Fevil.example/en/chat/',
  ])('rejects %j', (input) => {
    expect(safeChatReturnPath(input as string | null | undefined)).toBeNull();
  });
});

describe('signInHrefWithReturn', () => {
  it('adds an encoded ?next= for a safe chat path', () => {
    expect(signInHrefWithReturn('/en/sign-in/', '/en/chat/?attach=observation:abc'))
      .toBe('/en/sign-in/?next=%2Fen%2Fchat%2F%3Fattach%3Dobservation%3Aabc');
  });
  it('drops an unsafe return path', () => {
    expect(signInHrefWithReturn('/en/sign-in/', '//evil.example/en/chat/')).toBe('/en/sign-in/');
    expect(signInHrefWithReturn('/en/sign-in/', null)).toBe('/en/sign-in/');
  });
});

describe('attachErrorView', () => {
  it('signed out: asks to sign in, with a persistent link carrying the return path', () => {
    expect(attachErrorView(false, S, '/en/chat/?attach=species:Quercus')).toEqual({
      text: S.signIn,
      link: { label: 'Sign in', href: '/en/sign-in/?next=%2Fen%2Fchat%2F%3Fattach%3Dspecies%3AQuercus' },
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

  it('a failed session check is not treated as signed out', () => {
    expect(src).not.toMatch(/catch \{\s*return 'out'/);
  });

  it('checks the session before dispatching a deep-link attach', () => {
    const deep = src.slice(src.indexOf('Handle ?attach= deep-link'));
    const check = deep.indexOf("(await sessionState()) === 'out'");
    const dispatch = deep.indexOf('attachFromDeepLink(parsed)');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(dispatch);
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
