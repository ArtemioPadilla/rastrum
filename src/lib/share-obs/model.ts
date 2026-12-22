// What /share/obs/ says about an observation, as pure functions: names, state,
// who recorded it, and which invitation to show. No DOM, no Supabase.
import type { SensitiveFlags } from '../sensitive-media';

export type Lang = 'en' | 'es';

interface UserRef { username?: string | null; display_name?: string | null; profile_public?: boolean | null }
interface TaxonRef { slug?: string | null; scientific_name?: string | null; common_name_es?: string | null; common_name_en?: string | null }
interface PlaceRef { slug?: string | null; name?: string | null; place_type?: string | null }

export interface IdentificationRow {
  id: string;
  scientific_name: string | null;
  is_primary: boolean | null;
  is_research_grade: boolean | null;
  confidence: number | null;
  source: string | null;
  validated_by: string | null;
  created_at: string;
  validator?: UserRef | UserRef[] | null;
}

export interface MediaRow {
  id: string;
  url: string;
  thumbnail_url: string | null;
  is_primary: boolean | null;
  sort_order: number | null;
  deleted_at?: string | null;
  media_type: string | null;
  mime_type: string | null;
}

export interface ObservationRow extends SensitiveFlags {
  id: string;
  observed_at: string;
  obscure_level: string | null;
  state_province: string | null;
  habitat: string | null;
  weather: string | null;
  establishment_means: string | null;
  observer_id: string | null;
  last_material_edit_at: string | null;
  is_range_extension: boolean | null;
  location_public: unknown;
  evidence_type: string | null;
  primary_taxon_id: string | null;
  notes?: string | null;
  places: PlaceRef | PlaceRef[] | null;
  taxa: TaxonRef | TaxonRef[] | null;
  users: UserRef | UserRef[] | null;
  identifications: IdentificationRow[] | null;
  media_files: MediaRow[] | null;
}

/** PostgREST returns a to-one embed as an object, or as a one-item array. */
function one<T>(v: T | T[] | null | undefined): T | null {
  return Array.isArray(v) ? v[0] ?? null : v ?? null;
}

/** The people whose names the page shows: the observer and the validators. */
export function peopleIds(row: ObservationRow): string[] {
  const ids = [row.observer_id, ...(row.identifications ?? []).map((i) => i.validated_by)];
  return [...new Set(ids.filter((id): id is string => !!id))];
}

/** Puts in the names the reader may see (member_names(), by id); the others
 *  keep their usernames. The request itself asks for usernames only. */
export function withNames(row: ObservationRow, names: Map<string, string>): ObservationRow {
  const set = (u: UserRef | null, id: string | null) => { if (u) u.display_name = id ? names.get(id) ?? null : null; };
  set(one(row.users), row.observer_id);
  for (const i of row.identifications ?? []) set(one(i.validator), i.validated_by);
  return row;
}

const newestFirst = (a: IdentificationRow, b: IdentificationRow) => b.created_at.localeCompare(a.created_at);

export function primaryIdentification(row: ObservationRow): IdentificationRow | null {
  const ids = [...(row.identifications ?? [])].sort(newestFirst);
  return ids.find((i) => i.is_primary) ?? ids[0] ?? null;
}

export interface Names {
  /** Heading: the common name in the reader's language, else the scientific one. */
  title: string;
  /** Shown in italics under a common name; null when the heading is already it. */
  scientific: string | null;
  /** The heading itself is a scientific name (italics). */
  titleIsScientific: boolean;
}

/** Null when nobody has named the observation yet. */
export function names(row: ObservationRow, lang: Lang): Names | null {
  const scientific = primaryIdentification(row)?.scientific_name?.trim();
  if (!scientific) return null;
  const taxon = one(row.taxa);
  // The taxon row belongs to the primary identification; if the two disagree
  // (a rename in flight) its common name would label the wrong species.
  const same = taxon?.scientific_name?.trim().toLowerCase() === scientific.toLowerCase();
  const common = same ? (lang === 'es' ? taxon?.common_name_es : taxon?.common_name_en)?.trim() : '';
  return common
    ? { title: common, scientific, titleIsScientific: false }
    : { title: scientific, scientific: null, titleIsScientific: true };
}

export type Status = 'research' | 'unconfirmed' | 'unidentified';

export function status(row: ObservationRow): Status {
  const primary = primaryIdentification(row);
  if (!primary?.scientific_name) return 'unidentified';
  return primary.is_research_grade ? 'research' : 'unconfirmed';
}

/** Path of the species page this observation could link to, or null. */
export function speciesPath(row: ObservationRow, lang: Lang): string | null {
  const taxon = one(row.taxa);
  if (!names(row, lang) || !taxon?.slug || !/^[a-z]+(?:-[a-z]+)+$/.test(taxon.slug)) return null;
  return lang === 'es' ? `/es/especies/${taxon.slug}/` : `/en/species/${taxon.slug}/`;
}

/** Name to show for a person, or null for "Anonymous". */
function personName(u: UserRef | null, viewerSignedIn: boolean): string | null {
  const handle = u?.username ? `@${u.username}` : null;
  return viewerSignedIn ? u?.display_name?.trim() || handle : handle;
}

export interface Person { name: string | null; username: string | null }

/** How the observer line reads: the handle, which keeps its place, and the
 *  real name on a line of its own that is reserved for a signed-in reader
 *  from the first paint (the name arrives after it), so nothing moves. */
export function observerLine(who: Person, signedIn: boolean): { handle: string | null; realName: string; reserveName: boolean } {
  const handle = who.username ? `@${who.username}` : null;
  const realName = who.name && who.name !== handle ? who.name : '';
  return { handle, realName, reserveName: signedIn && !!handle };
}

/** A private profile is anonymous to everyone but its owner. */
export function observer(row: ObservationRow, viewer: { signedIn: boolean; isOwner: boolean }): Person {
  const u = one(row.users);
  if (!u?.profile_public && !viewer.isOwner) return { name: null, username: null };
  return { name: personName(u, viewer.signedIn), username: u?.username ?? null };
}

export interface Suggestion {
  scientificName: string | null;
  confidence: number | null;
  researchGrade: boolean;
  by: string | null;
  /** How many suggestions, this one included, carry the same name. */
  support: number;
}

/** Votes from people, oldest first. */
export function suggestions(row: ObservationRow, viewerSignedIn: boolean): Suggestion[] {
  const votes = (row.identifications ?? []).filter((i) => i.validated_by).sort((a, b) => newestFirst(b, a));
  return votes.map((i) => {
    const u = one(i.validator);
    return {
      scientificName: i.scientific_name,
      confidence: i.confidence,
      researchGrade: i.is_research_grade === true,
      by: u?.profile_public ? personName(u, viewerSignedIn) : null,
      support: votes.filter((v) => v.scientific_name === i.scientific_name).length,
    };
  });
}

function media(row: ObservationRow): MediaRow[] {
  return (row.media_files ?? [])
    .filter((m) => !m.deleted_at)
    .sort((a, b) => Number(b.is_primary ?? false) - Number(a.is_primary ?? false) || (a.sort_order ?? 0) - (b.sort_order ?? 0));
}

export const photos = (row: ObservationRow) => media(row).filter((m) => !m.media_type || m.media_type === 'photo');
export const audio = (row: ObservationRow) => media(row).filter((m) => m.media_type === 'audio');

/** A place a reader would recognise. Grid cells ("Zona H3 …") are not. */
export function namedPlace(row: ObservationRow): { slug: string; name: string } | null {
  const p = one(row.places);
  return p?.slug && p.name && p.place_type !== 'h3_cell' ? { slug: p.slug, name: p.name } : null;
}

export const isObscured = (row: ObservationRow) => !!row.obscure_level && row.obscure_level !== 'none';

/**
 * The note under the map: approximate (about 1 km, the default for every
 * observation) or coarser (a sensitive species, or the observer's choice);
 * none for an exact point.
 */
export function locationNote(row: ObservationRow): 'approximate' | 'coarser' | null {
  if (!isObscured(row)) return null;
  return row.obscure_level === '1km' ? 'approximate' : 'coarser';
}

export function coordinatesText(lat: number, lng: number, obscured: boolean): string {
  const digits = obscured ? 2 : 4;
  return `${lat.toFixed(digits)}, ${lng.toFixed(digits)}`;
}

export type Invite = 'guest' | 'name' | 'confirm' | 'observe';

/** What to ask of this viewer. The owner has the manage panel instead. A guest
 *  is asked for the one thing that needs no account. */
export function invite(s: Status, viewer: { signedIn: boolean; isOwner: boolean }): Invite | null {
  if (viewer.isOwner) return null;
  if (!viewer.signedIn) return 'guest';
  if (s === 'research') return 'observe';
  return s === 'unidentified' ? 'name' : 'confirm';
}

/** This page's own address. Neutral on purpose: it opens in the language of
 *  whoever follows the link. */
export const sharePath = (id: string) => `/share/obs/?id=${encodeURIComponent(id)}`;

/** Sign-in that comes back here, optionally straight to the suggestion form. */
export function signInPath(id: string, lang: Lang, suggest = false): string {
  const next = `/share/obs/${lang === 'en' ? 'en/' : ''}?id=${encodeURIComponent(id)}${suggest ? '&suggest=1' : ''}`;
  return `${lang === 'es' ? '/es/ingresar/' : '/en/sign-in/'}?next=${encodeURIComponent(next)}`;
}

/** A point as the page passes it around: GeoJSON order, [lng, lat]. */
export interface Point { coordinates: [number, number] }

/**
 * Where an owner's observation is shown, and what the manage panel may
 * edit. The exact point comes from an owner-only RPC; when that read fails
 * the public point is still right to show, but it must not be offered as
 * the exact one to edit: saving it unchanged would replace the exact point
 * with the coarsened one.
 */
export function ownerLocation(
  publicPoint: Point | null,
  rpc: { data: unknown; error: unknown },
): { shown: Point | null; precise: boolean; editable: Point | null; unavailable: boolean } {
  if (rpc.error) return { shown: publicPoint, precise: false, editable: null, unavailable: true };
  const own = Array.isArray(rpc.data) ? (rpc.data[0] as { lat?: unknown; lng?: unknown } | undefined) : undefined;
  if (own && typeof own.lat === 'number' && typeof own.lng === 'number' && Number.isFinite(own.lat) && Number.isFinite(own.lng)) {
    const exact: Point = { coordinates: [own.lng, own.lat] };
    return { shown: exact, precise: true, editable: exact, unavailable: false };
  }
  // The RPC answered: the observation has no exact point of its own.
  return { shown: publicPoint, precise: false, editable: publicPoint, unavailable: false };
}
