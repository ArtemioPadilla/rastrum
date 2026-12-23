import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  buildCascadeInterpretationPrompt,
  buildVisionFallbackPrompt,
  buildChatSuggestions,
  handOffToObserve,
  type CascadeCandidate,
} from './chat-attachment-helpers';
import { readHandoff, stashHandoff } from './observe-handoff';
import { FakeCacheStorage } from '../../tests/helpers/sw-harness';

const photoTopMatch: CascadeCandidate = {
  scientific_name: 'Quetzalus mocinno',
  common_name_en: 'Resplendent Quetzal',
  common_name_es: 'Quetzal',
  family: 'Trogonidae',
  kingdom: 'Animalia',
  confidence: 0.82,
  source: 'plantnet',
};

describe('chat-attachment-helpers · cascade interpretation prompt', () => {
  it('embeds top species, percentage, source, family, kingdom', () => {
    const p = buildCascadeInterpretationPrompt({
      kind: 'photo',
      userText: 'is this a quetzal?',
      locale: 'en',
      best: photoTopMatch,
    });
    expect(p).toContain('Quetzalus mocinno');
    expect(p).toContain('82%');
    expect(p).toContain('plantnet');
    expect(p).toContain('Trogonidae');
    expect(p).toContain('Animalia');
    expect(p).toContain('"is this a quetzal?"');
    expect(p).toContain('English');
  });

  it('uses the requested language phrase for ES', () => {
    const p = buildCascadeInterpretationPrompt({
      kind: 'photo',
      userText: '',
      locale: 'es',
      best: photoTopMatch,
    });
    expect(p).toContain('Spanish');
    // Empty user text falls back to a locale-aware placeholder
    expect(p).toContain('¿qué es esto?');
  });

  it('defaults user text to the EN placeholder when empty + locale=en', () => {
    const p = buildCascadeInterpretationPrompt({
      kind: 'audio',
      userText: '   ',
      locale: 'en',
      best: photoTopMatch,
    });
    expect(p).toContain('what is this?');
    expect(p).toContain('audio recording');
  });

  it('renders the picked common name (ES preferred when locale=es)', () => {
    const p = buildCascadeInterpretationPrompt({
      kind: 'photo',
      userText: 'q',
      locale: 'es',
      best: photoTopMatch,
    });
    expect(p).toContain('Common name: Quetzal');
  });

  it('falls back to the EN common name when ES is missing and locale=es', () => {
    const c: CascadeCandidate = { ...photoTopMatch, common_name_es: null };
    const p = buildCascadeInterpretationPrompt({ kind: 'photo', userText: '', locale: 'es', best: c });
    expect(p).toContain('Common name: Resplendent Quetzal');
  });

  it('lists alternates without repeating the top match', () => {
    const alts: CascadeCandidate[] = [
      { scientific_name: 'Quetzalus mocinno', confidence: 0.5, source: 'x' }, // dupe — drop
      { scientific_name: 'Trogon massena', confidence: 0.31, source: 'plantnet' },
      { scientific_name: 'Pharomachrus auriceps', confidence: 0.22, source: 'plantnet' },
    ];
    const p = buildCascadeInterpretationPrompt({
      kind: 'photo', userText: '', locale: 'en', best: photoTopMatch, alternates: alts,
    });
    expect(p).toContain('Trogon massena');
    expect(p).toContain('31%');
    expect(p).toContain('Pharomachrus auriceps');
    // Top match should appear ONCE — in the "Top species" line, not in alternates.
    const matches = p.match(/Quetzalus mocinno/g);
    expect(matches?.length).toBe(1);
  });

  it('asks the model to call out low confidence', () => {
    const p = buildCascadeInterpretationPrompt({ kind: 'photo', userText: '', locale: 'en', best: photoTopMatch });
    expect(p).toMatch(/below 40%/i);
    expect(p).toMatch(/Do not invent/);
  });
});

describe('chat-attachment-helpers · vision fallback prompt', () => {
  it('mentions the user text and language', () => {
    const p = buildVisionFallbackPrompt({ userText: 'what bird is this?', locale: 'en' });
    expect(p).toContain('what bird is this?');
    expect(p).toContain('English');
  });

  it('locale=es picks Spanish', () => {
    const p = buildVisionFallbackPrompt({ userText: '', locale: 'es' });
    expect(p).toContain('Spanish');
    expect(p).toContain('¿qué es esto?');
  });
});

describe('chat-attachment-helpers · Save as observation', () => {
  const realCaches = (globalThis as { caches?: unknown }).caches;
  beforeEach(() => {
    (globalThis as { caches?: unknown }).caches = new FakeCacheStorage();
    vi.stubGlobal('fetch', async () => new Response(new Blob(['jpeg-bytes'], { type: 'image/jpeg' })));
  });
  afterEach(() => {
    (globalThis as { caches?: unknown }).caches = realCaches;
    vi.unstubAllGlobals();
  });

  it('stashes the photo for Observe and passes the species as a suggestion', async () => {
    const href = await handOffToObserve({
      blobUrl: 'blob:https://rastrum.org/abcd', mime: 'image/jpeg', kind: 'photo',
      scientificName: 'Pharomachrus mocinno', commonName: 'Quetzal', observePath: '/es/observar/',
    });
    expect(href).toBe('/es/observar/?species=Pharomachrus+mocinno&name=Quetzal');
    const h = await readHandoff();
    expect(h?.files.map((f) => [f.name, f.type])).toEqual([['chat-photo.jpeg', 'image/jpeg']]);
  });

  it('with no species, just Observe; a sound keeps its type', async () => {
    vi.stubGlobal('fetch', async () => new Response(new Blob(['ogg'], { type: 'audio/webm' })));
    const href = await handOffToObserve({ blobUrl: 'blob:x', mime: 'audio/webm;codecs=opus', kind: 'audio', observePath: '/en/observe/' });
    expect(href).toBe('/en/observe/');
    expect((await readHandoff())?.files[0]).toMatchObject({ name: 'chat-audio.webm', type: 'audio/webm;codecs=opus' });
  });

  it('a turn restored from history (no file) or a body that is not the attachment is not stashed', async () => {
    const restored = await handOffToObserve({ blobUrl: '', mime: 'image/jpeg', kind: 'photo', scientificName: 'Agave', observePath: '/en/observe/' });
    expect(restored).toBe('/en/observe/?species=Agave');
    expect(await readHandoff()).toBeNull();
    vi.stubGlobal('fetch', async () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }));
    await handOffToObserve({ blobUrl: 'blob:x', mime: '', kind: 'photo', observePath: '/en/observe/' });
    expect(await readHandoff()).toBeNull();
  });

  it('a photo with no type at all still goes, as a photo', async () => {
    vi.stubGlobal('fetch', async () => new Response(new Blob(['heic-bytes'])));
    await handOffToObserve({ blobUrl: 'blob:x', mime: '', kind: 'photo', observePath: '/en/observe/' });
    expect((await readHandoff())?.files[0]).toMatchObject({ name: 'chat-photo.jpeg', type: 'image/jpeg' });
  });

  it('a chat handoff that keeps no file never lets an earlier share open with its species', async () => {
    await stashHandoff([new File(['x'], 'shared-earlier.jpg', { type: 'image/jpeg' })]);
    await handOffToObserve({ blobUrl: '', mime: 'image/jpeg', kind: 'photo', scientificName: 'Agave', observePath: '/en/observe/' });
    expect(await readHandoff()).toBeNull();
  });

  it('if the file cannot be read, Observe still opens with the suggestion', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('revoked'); });
    const href = await handOffToObserve({ blobUrl: 'blob:gone', mime: 'image/jpeg', kind: 'photo', scientificName: 'Puma concolor', observePath: '/en/observe/' });
    expect(href).toBe('/en/observe/?species=Puma+concolor');
    expect(await readHandoff()).toBeNull();
  });
});

describe('chat-attachment-helpers · suggestion chips', () => {
  it('returns 3 generic chips on the first turn (no species in scope) — EN', () => {
    const chips = buildChatSuggestions({ locale: 'en' });
    expect(chips).toHaveLength(3);
    expect(chips[0].label).toMatch(/poisonous/i);
    expect(chips[1].label).toMatch(/tell.*apart/i);
    expect(chips[2].label).toMatch(/habitat/i);
  });

  it('returns 3 generic chips on the first turn (no species in scope) — ES', () => {
    const chips = buildChatSuggestions({ locale: 'es' });
    expect(chips).toHaveLength(3);
    expect(chips[0].label).toBe('¿Es venenosa?');
    expect(chips[1].label).toBe('¿Cómo la distingo?');
    expect(chips[2].label).toBe('Hábitat típico');
  });

  it('personalises chips when a scientific name is in scope', () => {
    const chips = buildChatSuggestions({
      locale: 'es',
      scientificName: 'Brongniartia argentea',
    });
    expect(chips[0].prompt).toContain('Brongniartia argentea');
    expect(chips[1].prompt).toContain('Brongniartia argentea');
    expect(chips[2].prompt).toContain('Brongniartia argentea');
  });

  it('uses the common name in chip labels when supplied', () => {
    const chips = buildChatSuggestions({
      locale: 'en',
      scientificName: 'Pharomachrus mocinno',
      commonName: 'Resplendent Quetzal',
    });
    expect(chips[0].label).toContain('Resplendent Quetzal');
    expect(chips[1].label).toContain('Resplendent Quetzal');
    expect(chips[2].label).toContain('Resplendent Quetzal');
    // Prompts still carry the scientific name
    expect(chips[0].prompt).toContain('Pharomachrus mocinno');
  });
});
