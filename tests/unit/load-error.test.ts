import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { showLoadError, hideLoadError, waitForRetry, errorCode, logLoadFailure, downloadFailureKind } from '../../src/lib/load-error';

function block(): HTMLElement {
  document.body.innerHTML = `
    <div id="le" class="hidden" role="alert" data-load-error>
      <p>We couldn't load this.</p>
      <button type="button" data-load-error-retry>Try again</button>
    </div>`;
  return document.getElementById('le')!;
}
const retryBtn = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('[data-load-error-retry]')!;

describe('showLoadError / hideLoadError', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('shows the block, and "Try again" hides it and re-runs the load', async () => {
    const el = block();
    const retry = vi.fn();
    showLoadError(el, retry);
    expect(el.classList.contains('hidden')).toBe(false);
    retryBtn(el).click();
    expect(el.classList.contains('hidden')).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('shows the block again when the retry itself throws', async () => {
    const el = block();
    showLoadError(el, () => { throw new Error('still down'); });
    retryBtn(el).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(el.classList.contains('hidden')).toBe(false);
  });

  it('does not stack handlers when shown twice', async () => {
    const el = block();
    const a = vi.fn(); const b = vi.fn();
    showLoadError(el, a);
    showLoadError(el, b);
    retryBtn(el).click();
    await Promise.resolve(); await Promise.resolve();
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('hides the button when there is nothing to retry', () => {
    const el = block();
    showLoadError(el);
    expect(retryBtn(el).classList.contains('hidden')).toBe(true);
    hideLoadError(el);
    expect(el.classList.contains('hidden')).toBe(true);
  });

  it('waitForRetry resolves when the person presses "Try again"', async () => {
    const el = block();
    let done = false;
    const p = waitForRetry(el).then(() => { done = true; });
    expect(el.classList.contains('hidden')).toBe(false);
    await Promise.resolve();
    expect(done).toBe(false);
    retryBtn(el).click();
    await p;
    expect(done).toBe(true);
  });
});

describe('logging a failure', () => {
  it('names the code, never the message', () => {
    expect(errorCode({ code: '42501', message: 'permission denied for table users (ana@example.com)' })).toBe('42501');
    expect(errorCode({ status: 503 })).toBe('HTTP 503');
    expect(errorCode(new TypeError('Failed to fetch https://x/?token=abc'))).toBe('TypeError');
    expect(errorCode({ code: 'not a code with spaces' })).toBe('unknown');
    expect(errorCode(null)).toBe('unknown');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logLoadFailure('map observations', { code: 'PGRST301', message: 'JWT for ana@example.com expired' });
    expect(warn).toHaveBeenCalledWith('[rastrum] map observations failed to load (PGRST301)');
    warn.mockRestore();
  });
});

describe('<LoadError> strings', () => {
  it.each(['en', 'es'])('%s has the load, retry, save and action strings', (lang) => {
    const common = JSON.parse(readFileSync(`src/i18n/${lang}.json`, 'utf8')).common;
    for (const k of ['load_error', 'retry', 'save_error', 'action_error']) expect(typeof common[k]).toBe('string');
  });
});

// Visitors never see a database message: these pages used to put
// `error.message` (or a "{error}" template filled with it) on screen.
const RAW_MESSAGE = /(?:textContent\s*=|innerHTML\s*=|set\w*Error\(|setNodeState\(|showToast\(|\.replace\(\s*'\{error\}')[^;\n]*(?:\b(?:e|err|error|\w+Err|result\.error)\??\.message\b|\)\??\.message\b|errorMessage\(|res\.last_error)/;

describe('pages show no raw error text', () => {
  it.each([
    'src/components/ExploreMap.astro', 'src/components/ExploreRecentView.astro', 'src/components/ExploreSpeciesView.astro',
    'src/components/Comments.astro', 'src/components/SuggestIdModal.astro', 'src/components/MyObservationsView.astro',
    'src/components/ReactionStrip.astro', 'src/lib/manage-panel.ts', 'src/lib/share-obs/page.ts',
    'src/components/InboxView.astro', 'src/components/PublicProfileViewV2.astro',
    'src/components/ExplorePlacesView.astro', 'src/components/PlaceDetailView.astro',
    'src/components/KarmaLeaderboardView.astro', 'src/components/CommunityView.astro',
    'src/components/PlaceCompareView.astro',
    'src/components/home/HomeRecent.astro',
    'src/components/ProfileView.astro',
    'src/components/profile/ProfileActivityTimeline.astro',
    'src/components/profile/ProfileBadgesGrid.astro',
    'src/components/profile/ProfileObservationMap.astro',
    'src/components/profile/ProfileTaxonomicDonut.astro',
    'src/components/profile/ProfileTopSpeciesGrid.astro',
    'src/components/ProfileBasicForm.astro',
    'src/components/ProfileEditForm.astro',
    'src/components/ObserveView2.astro', 'src/components/ObservationForm.astro', 'src/components/QuickObserveSheet.astro',
    'src/components/ProfileSecurityForm.astro', 'src/components/profile/ProfileKarmaSection.astro',
    'src/components/ChatEntityPicker.astro', 'src/components/PokedexView.astro',
    'src/components/SpeciesListsView.astro',
    'src/components/FollowersView.astro', 'src/components/FollowingView.astro',
  ])('%s', (f) => {
    const src = readFileSync(f, 'utf8');
    const bad = src.split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => RAW_MESSAGE.test(l));
    expect(bad).toEqual([]);
  });

  it('the pattern catches the forms that were there', () => {
    for (const line of [
      "status.textContent = error.message;",
      "errEl.textContent = (e as { message?: string })?.message ?? errLabel;",
      "composerError.textContent = error?.message ?? 'Error';",
      "setError(error.message);",
      "showToast(tpl.replace('{error}', res.last_error), 'err');",
      "errEl.textContent = errorMessage(err);",
      "setAiError(errorMessage(err));",
      "setNodeState(state, node.id, 'failed', undefined, (err as Error).message);",
      "showToast({ message: (err as Error).message, variant: 'error' });",
      "list.innerHTML = `<li>${escapeHtml(errorMessage(e))}</li>`;",
    ]) {
      expect(RAW_MESSAGE.test(line), line).toBe(true);
    }
  });
});

describe('<LoadError> is used where loads can fail', () => {
  it.each([
    'src/components/ExploreMap.astro', 'src/components/ExploreRecentView.astro', 'src/components/ExploreSpeciesView.astro',
    'src/components/Comments.astro', 'src/components/MyObservationsView.astro',
    'src/components/InboxView.astro', 'src/components/PublicProfileViewV2.astro',
    'src/components/ExplorePlacesView.astro', 'src/components/PlaceDetailView.astro',
    'src/components/KarmaLeaderboardView.astro', 'src/components/CommunityView.astro',
    'src/components/PlaceCompareView.astro',
    'src/components/home/HomeRecent.astro',
    'src/components/ProfileView.astro',
    'src/components/profile/ProfileActivityTimeline.astro',
    'src/components/profile/ProfileBadgesGrid.astro',
    'src/components/profile/ProfileObservationMap.astro',
    'src/components/profile/ProfileTaxonomicDonut.astro',
    'src/components/profile/ProfileTopSpeciesGrid.astro',
    'src/components/ChatEntityPicker.astro', 'src/components/PokedexView.astro',
    'src/components/SpeciesListsView.astro',
    'src/components/FollowersView.astro', 'src/components/FollowingView.astro',
  ])('%s', (f) => {
    expect(readFileSync(f, 'utf8')).toMatch(/<LoadError /);
  });
});

// classList.add/remove throw on a token with a space, which stopped the
// reaction strip from ever wiring its buttons.
describe('ReactionStrip class lists hold single tokens', () => {
  it('PRESSED_CLASSES and IDLE_CLASSES', () => {
    const src = readFileSync('src/components/ReactionStrip.astro', 'utf8');
    for (const name of ['PRESSED_CLASSES', 'IDLE_CLASSES']) {
      const body = src.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`))?.[1];
      expect(body, name).toBeTruthy();
      const tokens = [...body!.matchAll(/'([^']*)'/g)].map((m) => m[1]);
      expect(tokens.length, name).toBeGreaterThan(0);
      expect(tokens.filter((t) => /\s/.test(t)), name).toEqual([]);
    }
  });
});

describe('the place comparison is one page in two languages', () => {
  it.each(['src/pages/en/explore/places/compare/index.astro', 'src/pages/es/explorar/lugares/comparar/index.astro'])('%s', (f) => {
    const src = readFileSync(f, 'utf8');
    expect(src).toMatch(/<PlaceCompareView lang="(en|es)" \/>/);
    expect(src).not.toMatch(/<script/);
  });
});

describe('downloadFailureKind', () => {
  it.each([
    [new Error('Download cancelled'), 'cancelled'],
    [Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' }), 'cancelled'],
    [new Error('WebGPU not available — local AI unavailable on this browser.'), 'no_webgpu'],
    [new Error('Cache API is not available in this browser.'), 'no_storage'],
    [new Error('Offline map URL is not configured. Set PUBLIC_PMTILES_MX_URL to …'), 'unavailable'],
    [new Error('BirdNET weights URL is not configured. Set …'), 'unavailable'],
    [new Error('Failed to fetch https://example.test/x.onnx: HTTP 503'), 'other'],
    [new TypeError('Failed to fetch'), 'other'],
    [null, 'other'],
  ])('%s → %s', (err, kind) => {
    expect(downloadFailureKind(err)).toBe(kind);
  });
});
