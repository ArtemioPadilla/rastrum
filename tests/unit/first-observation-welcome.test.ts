// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WELCOME_MAX_AGE_DAYS, firstIsRecent, welcomeBlocked, welcomeDue, welcomeLines, type WelcomeStrings } from '../../src/lib/first-observation-welcome';

// Node 22's experimental localStorage shadows happy-dom's: a Map-backed shim.
const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  },
});

const ROOT = join(__dirname, '../..');
const en = JSON.parse(readFileSync(join(ROOT, 'src/i18n/en.json'), 'utf8')).onboarding.welcome as WelcomeStrings & Record<string, string>;
const es = JSON.parse(readFileSync(join(ROOT, 'src/i18n/es.json'), 'utf8')).onboarding.welcome as WelcomeStrings & Record<string, string>;
const NOW = new Date('2026-12-22T12:00:00Z');

describe('first-observation welcome: when', () => {
  it('shows once, within the window', () => {
    expect(welcomeDue(null, NOW)).toBe('none');
    expect(welcomeDue({ obs: 'o', at: '2026-12-22T11:00:00Z', shown: false }, NOW)).toBe('show');
    expect(welcomeDue({ obs: 'o', at: '2026-12-22T11:00:00Z', shown: true }, NOW)).toBe('none');
    const edge = new Date(NOW.getTime() - WELCOME_MAX_AGE_DAYS * 86_400_000).toISOString();
    expect(welcomeDue({ obs: 'o', at: edge, shown: false }, NOW)).toBe('show');
    expect(welcomeDue({ obs: 'o', at: '2026-12-14T11:00:00Z', shown: false }, NOW)).toBe('expired');
    expect(welcomeDue({ obs: 'o', at: 'not a date', shown: false }, NOW)).toBe('expired');
  });
});

describe('first-observation welcome: an old observation synced again is no first', () => {
  it('needs the server\'s created_at within the window', () => {
    expect(firstIsRecent('2026-12-21T10:00:00Z', NOW)).toBe(true);
    expect(firstIsRecent('2026-03-01T10:00:00Z', NOW)).toBe(false);
    expect(firstIsRecent(null, NOW)).toBe(false);
    expect(firstIsRecent('nope', NOW)).toBe(false);
  });
});

describe('first-observation welcome: what it says', () => {
  const facts = { hasIdentification: false, obscureLevel: 'none', ownLicense: null, defaultLicense: 'CC BY 4.0' };

  it('says at most two things, never that a person will identify it', () => {
    const lines = welcomeLines(facts, en);
    expect(lines).toEqual([en.id_unknown, 'It is shared under CC BY 4.0; you can change your default licence in your profile.']);
    for (const s of [...Object.values(en), ...Object.values(es)]) {
      expect(s).not.toMatch(/\b(expert|experts|will identify|soon|shortly|minutes)\b|en breve|pronto|expertos/i);
    }
  });

  it('with an identification, says anyone can confirm or correct it', () => {
    expect(welcomeLines({ ...facts, hasIdentification: true }, en)[0]).toBe(en.id_known);
  });

  it('a hidden location takes the second line, whatever the licence', () => {
    for (const level of ['1km', '0.1deg', '0.2deg', '5km', 'full']) {
      expect(welcomeLines({ ...facts, obscureLevel: level }, en)).toEqual([en.id_unknown, en.location_hidden]);
    }
  });

  it('names the observation\'s own licence, without pointing at the profile default', () => {
    expect(welcomeLines({ ...facts, ownLicense: 'CC0' }, en)[1]).toBe('It is shared under CC0.');
    expect(welcomeLines({ ...facts, ownLicense: 'CC0' }, es)[1]).toBe('Se comparte con licencia CC0.');
  });

  it('says nothing it could not read', () => {
    expect(welcomeLines({ hasIdentification: null, obscureLevel: null, ownLicense: null, defaultLicense: null }, en)).toEqual([]);
    expect(welcomeLines({ ...facts, obscureLevel: null }, en)).toEqual([en.id_unknown]);
    expect(welcomeLines({ ...facts, defaultLicense: null }, en)).toEqual([en.id_unknown]);
    expect(welcomeLines({ ...facts, obscureLevel: 'weird' }, en)).toEqual([en.id_unknown]);
    expect(welcomeLines({ ...facts, ownLicense: 'GPL' }, en)).toEqual([en.id_unknown]);
  });

  it('EN and ES carry the same keys and the same {license} slot', () => {
    expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort());
    for (const k of ['license_default', 'license_own']) {
      expect(en[k]).toContain('{license}');
      expect(es[k]).toContain('{license}');
    }
  });
});

describe('first-observation welcome: what it waits for', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('waits while an identification card is showing', () => {
    document.body.innerHTML = '<div id="obs2-card-v2" class="hidden"></div>';
    expect(welcomeBlocked(document)).toBeNull();
    document.getElementById('obs2-card-v2')!.classList.remove('hidden');
    expect(welcomeBlocked(document)).toBe('identification');
  });

  it('waits while a field holds unsaved text, but not for its own or for other inputs', () => {
    document.body.innerHTML = '<form><textarea id="t"></textarea><input type="checkbox" id="c"><input id="i" value="kept"></form><div id="own"><input id="o"></div>';
    expect(welcomeBlocked(document)).toBeNull();
    (document.getElementById('c') as HTMLInputElement).checked = true;
    expect(welcomeBlocked(document)).toBeNull();
    (document.getElementById('o') as HTMLInputElement).value = 'mine';
    expect(welcomeBlocked(document, document.getElementById('own'))).toBeNull();
    (document.getElementById('t') as HTMLTextAreaElement).value = 'a note';
    expect(welcomeBlocked(document)).toBe('unsaved_text');
  });
});

describe('first-observation welcome: per account on a shared device', () => {
  beforeEach(async () => {
    store.clear();
    (await import('../../src/lib/onboarding-state')).resetCache();
  });

  it('keeps one entry per account, never overwritten, done once', async () => {
    const s = await import('../../src/lib/onboarding-state');
    s.recordFirstObservation('ana', 'obs-a');
    s.recordFirstObservation('ana', 'obs-later');
    s.recordFirstObservation('ben', 'obs-b');
    expect(s.firstObsWelcomeFor('ana')).toMatchObject({ obs: 'obs-a', shown: false });
    expect(s.firstObsWelcomeFor('ben')).toMatchObject({ obs: 'obs-b', shown: false });
    s.markFirstObsWelcomeDone('ana');
    expect(s.firstObsWelcomeFor('ana')?.shown).toBe(true);
    expect(s.firstObsWelcomeFor('ben')?.shown).toBe(false);
    expect(s.firstObsWelcomeFor('carla')).toBeNull();
    s.resetCache();
    expect(s.firstObsWelcomeFor('ana')).toMatchObject({ obs: 'obs-a', shown: true });
  });

  it('a tab holding an older copy neither drops an entry nor brings a shown welcome back', async () => {
    const s = await import('../../src/lib/onboarding-state');
    s.markGuideSeen('observe'); // this "tab" now holds a copy without entries
    // Another tab records ana's first observation, then shows it.
    const other = JSON.parse(store.get('rastrum.user.onboardingState')!);
    other.firstObsWelcomes = { ana: { obs: 'obs-a', at: NOW.toISOString(), shown: true } };
    store.set('rastrum.user.onboardingState', JSON.stringify(other));
    s.markGuideSeen('community'); // the stale tab writes again
    expect(JSON.parse(store.get('rastrum.user.onboardingState')!).firstObsWelcomes.ana).toMatchObject({ obs: 'obs-a', shown: true });
    expect(s.firstObsWelcomeFor('ana')?.shown).toBe(true);
    // And a stale "not shown" never overwrites "shown".
    s.recordFirstObservation('ana', 'obs-other');
    expect(s.firstObsWelcomeFor('ana')).toMatchObject({ obs: 'obs-a', shown: true });
  });
});

describe('first-observation welcome: wiring', () => {
  const sync = readFileSync(join(ROOT, 'src/lib/sync.ts'), 'utf8');
  const comp = readFileSync(join(ROOT, 'src/components/FirstObservationCelebration.astro'), 'utf8');
  const base = readFileSync(join(ROOT, 'src/layouts/BaseLayout.astro'), 'utf8');

  it('sync announces the account\'s first observation only after every step, from the server count', () => {
    const wrapper = sync.slice(sync.indexOf('async function syncOne('), sync.indexOf('async function syncOneSteps('));
    expect(wrapper.indexOf('await syncOneSteps(record')).toBeLessThan(wrapper.indexOf('announceFirstObservation(f.userId, f.obsId)'));
    expect(wrapper).toContain('(await f.count) === 1');
    expect(wrapper).toContain('recordFirstObservation(userId, obsId)');
    expect(wrapper).toContain("'rastrum:first-observation-synced'");
    // Not gated by the device-wide key: a second account on this device gets its own.
    expect(wrapper).not.toContain('rastrum.obs.firstSyncedAt');
    const steps = sync.slice(sync.indexOf('async function syncOneSteps('));
    const countQuery = steps.slice(steps.indexOf('const syncedCount'), steps.indexOf('onFirst({'));
    expect(countQuery).toContain(".eq('observer_id', observerRef.id)");
    expect(countQuery).toContain("{ count: 'exact', head: true }");
  });

  it('the component asks the server which observation is the account\'s first before showing', () => {
    expect(comp).toMatch(/\.eq\('observer_id', user\.id\)\s*\.eq\('sync_status', 'synced'\)\s*\.order\('created_at', \{ ascending: true \}\)\s*\.limit\(1\)/);
    expect(comp).toContain('row.id !== entry.obs');
    expect(comp).toContain('firstIsRecent(row.created_at, new Date())');
    expect(comp).toContain('firstObsWelcomeFor(user.id)');
    expect(comp).not.toMatch(/confetti|canvas|requestAnimationFrame/i);
    expect(comp).toContain('`/share/obs/?id=${encodeURIComponent(row.id)}`');
  });

  it('is mounted once, in BaseLayout only', () => {
    expect(base.match(/<FirstObservationCelebration /g)).toHaveLength(1);
    expect(readFileSync(join(ROOT, 'src/components/MyObservationsView.astro'), 'utf8')).not.toContain('FirstObservationCelebration');
    expect(readFileSync(join(ROOT, 'src/components/ConsoleLayout.astro'), 'utf8')).not.toContain('FirstObservationCelebration');
  });
});
