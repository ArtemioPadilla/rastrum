/**
 * Consent gate (#781), run as shipped:
 *   - ConsentBanner.astro's inline script decides whether the banner shows
 *     and records the reader's choice;
 *   - posthog.astro's inline script loads PostHog only with consent and
 *     without Do Not Track.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runInlineScript } from '../helpers/inline-script';

// Node 22's experimental localStorage shadows happy-dom's and lacks
// `.clear()`; see CLAUDE.md → known pitfalls.
const _store = new Map<string, string>();
const _shim: Storage = {
  get length() { return _store.size; },
  clear() { _store.clear(); },
  getItem(k) { return _store.get(k) ?? null; },
  key(i) { return Array.from(_store.keys())[i] ?? null; },
  removeItem(k) { _store.delete(k); },
  setItem(k, v) { _store.set(k, String(v)); },
};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: _shim });

// The snippet inserts PostHog's <script>; never fetch it.
Object.assign((window as unknown as { happyDOM: { settings: object } }).happyDOM.settings, {
  disableJavaScriptFileLoading: true,
  handleDisabledFileLoadingAsSuccess: true,
});

const CONSENT_KEY = 'rastrum_analytics_consent';
const listeners: [string, EventListener][] = [];

function setDnt(value: string | null) {
  Object.defineProperty(navigator, 'doNotTrack', { configurable: true, get: () => value });
}

beforeEach(() => {
  localStorage.clear();
  setDnt(null);
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
    listeners.push([type, fn as EventListener]);
    add(type, fn, opts);
  });
});

afterEach(() => {
  for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  delete (window as { posthog?: unknown }).posthog;
});

describe('ConsentBanner', () => {
  function mountBanner() {
    document.body.innerHTML = `
      <div id="rastrum-consent-banner" class="hidden">
        <button id="rastrum-consent-decline"></button>
        <button id="rastrum-consent-accept"></button>
        <button id="rastrum-consent-toast"></button>
      </div>`;
    runInlineScript('src/components/ConsentBanner.astro');
    return document.getElementById('rastrum-consent-banner')!;
  }

  it('shows the banner when no choice is stored and DNT is off', () => {
    expect(mountBanner().classList.contains('hidden')).toBe(false);
  });

  it('shows the banner when DNT is "0"', () => {
    setDnt('0');
    expect(mountBanner().classList.contains('hidden')).toBe(false);
  });

  it('hides the banner when DNT is set', () => {
    setDnt('1');
    expect(mountBanner().classList.contains('hidden')).toBe(true);
  });

  it.each(['true', 'false'])('hides the banner when consent is already stored (%s)', (stored) => {
    localStorage.setItem(CONSENT_KEY, stored);
    expect(mountBanner().classList.contains('hidden')).toBe(true);
  });

  it.each([
    ['accept', true, 'true'],
    ['decline', false, 'false'],
  ])('%s: stores the choice, hides the banner and announces it', (button, accepted, stored) => {
    const banner = mountBanner();
    const events: CustomEvent[] = [];
    window.addEventListener('rastrum:consent-updated', (e) => events.push(e as CustomEvent));
    document.getElementById(`rastrum-consent-${button}`)!.click();
    expect(localStorage.getItem(CONSENT_KEY)).toBe(stored);
    expect(banner.classList.contains('hidden')).toBe(true);
    expect(events.map((e) => e.detail)).toEqual([{ accepted }]);
  });
});

describe('posthog.astro consent gate', () => {
  function loadSnippet() {
    document.head.innerHTML = '<script></script>';
    runInlineScript('src/components/posthog.astro', {
      apiKey: 'phc_test', apiHost: 'https://usage.example', uiHost: 'https://us.posthog.com',
    });
    return (window as { posthog?: unknown }).posthog;
  }

  it('does not load without a stored choice', () => {
    expect(loadSnippet()).toBeUndefined();
  });

  it('does not load when consent was declined', () => {
    localStorage.setItem(CONSENT_KEY, 'false');
    expect(loadSnippet()).toBeUndefined();
  });

  it('does not load under DNT even with consent', () => {
    localStorage.setItem(CONSENT_KEY, 'true');
    setDnt('1');
    expect(loadSnippet()).toBeUndefined();
  });

  it('loads when consent is stored and DNT is off', () => {
    localStorage.setItem(CONSENT_KEY, 'true');
    expect(loadSnippet()).toBeDefined();
  });

  it('starts once the reader accepts, without a reload', () => {
    expect(loadSnippet()).toBeUndefined();
    window.dispatchEvent(new CustomEvent('rastrum:consent-updated', { detail: { accepted: true } }));
    expect((window as { posthog?: unknown }).posthog).toBeDefined();
  });
});
