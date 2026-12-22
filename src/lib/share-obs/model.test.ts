import { describe, expect, it } from 'vitest';
import {
  audio, coordinatesText, invite, locationNote, namedPlace, names, observer, observerLine, ownerLocation, peopleIds, photos, primaryIdentification, signInPath,
  speciesPath, status, suggestions, withNames, type IdentificationRow, type MediaRow, type ObservationRow,
} from './model';
import { observationRestUrl, observationSelect } from './query';

const ident = (o: Partial<IdentificationRow> = {}): IdentificationRow => ({
  id: 'i1', scientific_name: 'Canis latrans', is_primary: true, is_research_grade: false, confidence: 0.9,
  source: 'plantnet', validated_by: null, created_at: '2026-05-01T00:00:00Z', ...o,
});
const row = (o: Partial<ObservationRow> = {}): ObservationRow => ({
  id: 'o1', observed_at: '2026-05-01T00:00:00Z', obscure_level: 'none', state_province: null, habitat: null, weather: null,
  establishment_means: null, observer_id: 'u1', last_material_edit_at: null, is_range_extension: false, location_public: null,
  evidence_type: null, primary_taxon_id: 't1', places: null,
  taxa: { slug: 'canis-latrans', scientific_name: 'Canis latrans', common_name_es: 'Coyote', common_name_en: null },
  users: { username: 'ana', display_name: 'Ana Pérez', profile_public: true },
  identifications: [ident()], media_files: [], ...o,
});
const guest = { signedIn: false, isOwner: false };
const member = { signedIn: true, isOwner: false };
const owner = { signedIn: true, isOwner: true };

describe('names', () => {
  it('leads with the common name in the reader\'s language', () => {
    expect(names(row(), 'es')).toEqual({ title: 'Coyote', scientific: 'Canis latrans', titleIsScientific: false });
  });
  it('falls back to the scientific name when that language has none', () => {
    expect(names(row(), 'en')).toEqual({ title: 'Canis latrans', scientific: null, titleIsScientific: true });
  });
  it('does not label one species with another\'s common name', () => {
    const r = row({ identifications: [ident({ scientific_name: 'Canis lupus' })] });
    expect(names(r, 'es')).toMatchObject({ title: 'Canis lupus', scientific: null });
  });
  it('is null when nobody has named it', () => {
    expect(names(row({ identifications: [], taxa: null }), 'es')).toBeNull();
    expect(names(row({ identifications: null }), 'es')).toBeNull();
  });
  it('uses the newest identification when none is primary', () => {
    const r = row({ identifications: [
      ident({ id: 'old', is_primary: false, scientific_name: 'A b' }),
      ident({ id: 'new', is_primary: false, scientific_name: 'C d', created_at: '2026-06-01T00:00:00Z' }),
    ] });
    expect(primaryIdentification(r)?.id).toBe('new');
  });
});

describe('status and invitation', () => {
  it('tells unidentified, unconfirmed and research grade apart', () => {
    expect(status(row({ identifications: [] }))).toBe('unidentified');
    expect(status(row())).toBe('unconfirmed');
    expect(status(row({ identifications: [ident({ is_research_grade: true })] }))).toBe('research');
  });
  it('asks a guest for what needs no account, and the owner for nothing', () => {
    for (const s of ['unidentified', 'unconfirmed', 'research'] as const) {
      expect(invite(s, guest)).toBe('guest');
      expect(invite(s, owner)).toBeNull();
    }
  });
  it('asks a member for a name only while one is needed', () => {
    expect(invite('unidentified', member)).toBe('name');
    expect(invite('unconfirmed', member)).toBe('confirm');
    expect(invite('research', member)).toBe('observe');
  });
});

describe('people', () => {
  it('shows a guest the username, never the display name', () => {
    expect(observer(row(), guest)).toEqual({ name: '@ana', username: 'ana' });
    expect(observer(row(), member).name).toBe('Ana Pérez');
  });
  it('keeps a private profile anonymous to everyone but its owner', () => {
    const r = row({ users: { username: 'ana', display_name: 'Ana Pérez', profile_public: false } });
    expect(observer(r, guest)).toEqual({ name: null, username: null });
    expect(observer(r, member)).toEqual({ name: null, username: null });
    expect(observer(r, owner).name).toBe('Ana Pérez');
  });
  it('lists only votes, oldest first, counting the ones that agree', () => {
    const vote = (o: Partial<IdentificationRow>) => ident({ is_primary: false, source: 'human', ...o });
    const list = suggestions(row({ identifications: [
      ident(),
      vote({ id: 'b', validated_by: 'v2', created_at: '2026-05-03T00:00:00Z', validator: { username: 'leo', profile_public: false } }),
      vote({ id: 'a', validated_by: 'v1', created_at: '2026-05-02T00:00:00Z', validator: [{ username: 'eva', display_name: 'Eva', profile_public: true }] }),
    ] }), false);
    expect(list.map((s) => s.by)).toEqual(['@eva', null]);
    expect(list.map((s) => s.support)).toEqual([2, 2]);
  });
});

describe('names from member_names()', () => {
  it('keeps the handle in place and gives the name its own reserved line', () => {
    expect(observerLine({ name: '@ana', username: 'ana' }, true)).toEqual({ handle: '@ana', realName: '', reserveName: true });
    expect(observerLine({ name: 'Ana Pérez', username: 'ana' }, true)).toEqual({ handle: '@ana', realName: 'Ana Pérez', reserveName: true });
    expect(observerLine({ name: '@ana', username: 'ana' }, false)).toEqual({ handle: '@ana', realName: '', reserveName: false });
    expect(observerLine({ name: null, username: null }, true).reserveName).toBe(false);
  });
  const voted = () => row({
    users: { username: 'ana', profile_public: true },
    identifications: [ident(), ident({ id: 'v', is_primary: false, source: 'human', validated_by: 'v1', validator: [{ username: 'eva', profile_public: true }] })],
  });
  it('asks for the observer and the validators, once each', () => {
    const r = voted();
    r.identifications!.push(ident({ id: 'w', is_primary: false, validated_by: 'v1' }));
    expect(peopleIds(r)).toEqual(['u1', 'v1']);
  });
  it('puts in the names the reader may see; the others keep their usernames', () => {
    const r = withNames(voted(), new Map([['v1', 'Eva Soto']]));
    expect(observer(r, member).name).toBe('@ana');
    expect(suggestions(r, true).map((x) => x.by)).toEqual(['Eva Soto']);
    expect(observer(withNames(voted(), new Map([['u1', 'Ana Pérez']])), member).name).toBe('Ana Pérez');
  });
});

describe('media, places and links', () => {
  const m = (o: Partial<MediaRow>): MediaRow => ({ id: 'm', url: 'u', thumbnail_url: null, is_primary: false, sort_order: 0, media_type: 'photo', mime_type: null, ...o });
  it('puts the main photo first and drops deleted files', () => {
    const r = row({ media_files: [
      m({ id: '2', sort_order: 2 }), m({ id: 'gone', deleted_at: '2026-01-01' }), m({ id: '1', is_primary: true, sort_order: 5 }),
      m({ id: 'a', media_type: 'audio' }), m({ id: '3', sort_order: 1, media_type: null }),
    ] });
    expect(photos(r).map((p) => p.id)).toEqual(['1', '3', '2']);
    expect(audio(r).map((p) => p.id)).toEqual(['a']);
  });
  it('does not present a grid cell as a place', () => {
    expect(namedPlace(row({ places: { slug: 'h3_19p38_m99p19', name: 'Zona H3 h3_19p38_m99p19', place_type: 'h3_cell' } }))).toBeNull();
    expect(namedPlace(row({ places: [{ slug: 'sierra-gorda', name: 'Sierra Gorda', place_type: 'protected_area' }] }))).toEqual({ slug: 'sierra-gorda', name: 'Sierra Gorda' });
  });
  it('rounds an approximate point so it does not look exact', () => {
    expect(coordinatesText(19.37512, -99.19034, true)).toBe('19.38, -99.19');
    expect(coordinatesText(19.37512, -99.19034, false)).toBe('19.3751, -99.1903');
  });
  it('links to a species page only for a clean species slug', () => {
    expect(speciesPath(row(), 'es')).toBe('/es/especies/canis-latrans/');
    expect(speciesPath(row(), 'en')).toBe('/en/species/canis-latrans/');
    for (const slug of ['gerbera-spp.', 'xysticus', '../evil', null]) {
      expect(speciesPath(row({ taxa: { slug, scientific_name: 'Canis latrans' } }), 'es')).toBeNull();
    }
  });
  it('brings a new session back to this observation', () => {
    expect(signInPath('o1', 'es', true)).toBe('/es/ingresar/?next=%2Fshare%2Fobs%2F%3Fid%3Do1%26suggest%3D1');
    expect(signInPath('o1', 'en')).toBe('/en/sign-in/?next=%2Fshare%2Fobs%2Fen%2F%3Fid%3Do1');
  });
});

describe('the request', () => {
  it('asks for usernames only, and for notes only with a session', () => {
    expect(observationSelect(false)).not.toMatch(/display_name|notes/);
    expect(observationSelect(true)).not.toMatch(/display_name/);
    expect(observationSelect(true)).toMatch(/users:observer_id\(username,profile_public\)/);
    expect(observationSelect(true)).toContain('notes');
  });
  it('ends ready for the id', () => {
    const url = observationRestUrl('https://db.test', false);
    expect(url).toMatch(/^https:\/\/db\.test\/rest\/v1\/observations\?select=.*&media_files\.deleted_at=is\.null&media_files\.order=is_primary.*&id=eq\.$/);
  });
});

describe('ownerLocation', () => {
  const pub = { coordinates: [-99.2, 19.4] as [number, number] };

  it('uses the exact point when the owner RPC answers with one', () => {
    expect(ownerLocation(pub, { data: [{ lat: 19.4321, lng: -99.1332 }], error: null })).toEqual({
      shown: { coordinates: [-99.1332, 19.4321] }, precise: true,
      editable: { coordinates: [-99.1332, 19.4321] }, unavailable: false,
    });
  });

  it('when the RPC fails, shows the public point but offers nothing to edit', () => {
    // An unchanged save would otherwise replace the exact point with the coarse one.
    expect(ownerLocation(pub, { data: null, error: { code: 'PGRST301' } })).toEqual({
      shown: pub, precise: false, editable: null, unavailable: true,
    });
  });

  it('when the observation has no exact point, keeps the public one (or none)', () => {
    expect(ownerLocation(pub, { data: [], error: null })).toEqual({ shown: pub, precise: false, editable: pub, unavailable: false });
    expect(ownerLocation(null, { data: [{ lat: null, lng: null }], error: null }).editable).toBeNull();
  });
});

describe('locationNote', () => {
  it('says approximate for the default level, coarser for any other, nothing for exact', () => {
    expect(locationNote(row({ obscure_level: '1km' }))).toBe('approximate');
    for (const level of ['5km', '0.1deg', '0.2deg', 'full']) expect(locationNote(row({ obscure_level: level }))).toBe('coarser');
    expect(locationNote(row({ obscure_level: 'none' }))).toBeNull();
    expect(locationNote(row({ obscure_level: null }))).toBeNull();
  });
});
