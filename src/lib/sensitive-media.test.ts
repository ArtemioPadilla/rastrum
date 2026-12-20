import { describe, it, expect } from 'vitest';
import {
  isSensitive, revealedImgHtml, sensitivePlaceholderHtml, sensitiveReason, shouldBlur,
} from './sensitive-media';

const anon = { id: null, alwaysShow: false };
const OWNER = '11111111-1111-4111-8111-111111111111';

describe('sensitiveReason / isSensitive', () => {
  it('flags graphic content and dead organisms only', () => {
    expect(sensitiveReason({ content_sensitive: true })).toBe('graphic');
    expect(sensitiveReason({ vital_status: 'dead' })).toBe('dead');
    expect(sensitiveReason({ content_sensitive: true, vital_status: 'dead' })).toBe('graphic');
    for (const v of ['alive', 'injured', 'unknown', null, undefined]) {
      expect(isSensitive({ content_sensitive: false, vital_status: v })).toBe(false);
    }
  });
});

describe('unverified flags', () => {
  it('hide the photo with the unknown reason, even for a signed-in viewer', () => {
    expect(sensitiveReason({ unverified: true })).toBe('unknown');
    expect(shouldBlur({ unverified: true }, { id: OWNER, alwaysShow: false })).toBe(true);
    expect(shouldBlur({ unverified: true }, { id: null, alwaysShow: true })).toBe(false);
  });
});

describe('shouldBlur', () => {
  const obs = { content_sensitive: true, observer_id: OWNER };
  it('blurs for anonymous and other viewers', () => {
    expect(shouldBlur(obs, anon)).toBe(true);
    expect(shouldBlur(obs, { id: '22222222-2222-4222-8222-222222222222', alwaysShow: false })).toBe(true);
  });
  it('never blurs the observer’s own photos', () => {
    expect(shouldBlur(obs, { id: OWNER, alwaysShow: false })).toBe(false);
  });
  it('honours the always-show preference', () => {
    expect(shouldBlur(obs, { id: null, alwaysShow: true })).toBe(false);
  });
  it('does not blur ordinary photos', () => {
    expect(shouldBlur({ content_sensitive: false, vital_status: 'alive', observer_id: OWNER }, anon)).toBe(false);
  });
  it('blurs when the observer is unknown', () => {
    expect(shouldBlur({ vital_status: 'dead' }, { id: OWNER, alwaysShow: false })).toBe(true);
  });
});

describe('sensitivePlaceholderHtml', () => {
  const html = sensitivePlaceholderHtml({
    src: 'https://media.rastrum.org/a.jpg?x="1"', alt: 'Deer <b>', imgClass: 'w-full h-full object-cover', reason: 'dead',
  });

  it('never puts the image in a src (no pixels until reveal)', () => {
    expect(html).not.toMatch(/\ssrc=/);
    expect(html).not.toMatch(/<img/);
    expect(html).toContain('data-src="https://media.rastrum.org/a.jpg?x=&quot;1&quot;"');
  });

  it('has real buttons with accessible names and keeps the image box classes', () => {
    expect(html).toMatch(/<button type="button" data-sensitive-reveal[^>]*>Show image<\/button>/);
    expect(html).toMatch(/<button type="button" data-sensitive-info aria-label="Why is this image hidden\?"/);
    expect(html).toContain('class="w-full h-full object-cover relative');
    expect(html).toContain('data-alt="Deer &lt;b&gt;"');
  });

  it('compact variant has no nested buttons and an accessible label', () => {
    const c = sensitivePlaceholderHtml({ src: 'u', imgClass: 'w-14 h-14', reason: 'graphic', variant: 'compact' });
    expect(c).not.toContain('<button');
    expect(c).toMatch(/role="img" aria-label="Sensitive content\. Marked by the observer as graphic content"/);
  });

  it('revealed image is a plain escaped <img>', () => {
    expect(revealedImgHtml('u"x', 'a', 'c')).toBe('<img src="u&quot;x" alt="a" class="c" decoding="async" />');
  });
});
