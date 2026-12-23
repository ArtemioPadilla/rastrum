// Behaviour of /share/obs/ once the bundles are in: photos, map, audio,
// community suggestions, sign-in links and the owner's manage panel. The
// first paint happens earlier, in render.ts.
import { getCachedUser, getSupabase, getSupabaseUrl } from '../supabase';
import { SUPABASE_AUTH_STORAGE_KEY } from '../auth-storage-key';
import { escapeHtml } from '../escape';
import { parseLocationToGeoJSON } from '../geo';
import { labelFor } from '../observation-enums';
import { shouldBlur } from '../sensitive-media';
import { getSensitiveViewer } from '../sensitive-media-client';
import { logLoadFailure } from '../load-error';
import { memberNames } from '../member-name';
import {
  audio, coordinatesText, invite, isObscured, locationNote, namedPlace, names, ownerLocation, peopleIds, photos, primaryIdentification, sharePath,
  signInPath, speciesPath, status, suggestions, withNames, type MediaRow, type ObservationRow, type Point,
} from './model';
import { observationSelect } from './query';
import { earlyRead, el, pageLang, pageText, paintIdentity, reveal, setText, show } from './render';

interface Viewer { id: string | null; signedIn: boolean; isOwner: boolean }

const STALE_MS = 30_000;

function hasStoredSession(): boolean {
  try { return !!localStorage.getItem(SUPABASE_AUTH_STORAGE_KEY); } catch { return false; }
}

/** The request asks for usernames; the names this reader may see come from
 *  member_names(). Every row the page paints goes through here. */
async function addNames(row: ObservationRow, viewer: { signedIn: boolean }): Promise<boolean> {
  if (!viewer.signedIn) return false;
  const names = await memberNames(peopleIds(row));
  withNames(row, names);
  return names.size > 0;
}

async function readRow(id: string, signedIn: boolean): Promise<ObservationRow | null> {
  const { data, error } = await getSupabase()
    .from('observations')
    .select(observationSelect(signedIn))
    .eq('id', id)
    .is('media_files.deleted_at', null)
    .maybeSingle();
  if (error) throw error;
  return data as unknown as ObservationRow | null;
}

/** The request started in <head>, or a fresh one when it could not answer:
 *  it failed, or it saw nothing and there is a session that might see more
 *  (an owner opening their own hidden observation with an expired token). */
async function firstRow(id: string): Promise<{ row: ObservationRow | null; full: boolean }> {
  const early = earlyRead();
  const session = hasStoredSession();
  if (early?.id === id) {
    try {
      const row = (await early.rows)[0] ?? null;
      if (row && early.signedIn === session) return { row, full: session };
      if (!row && !session) return { row: null, full: false };
    } catch { /* fall through to the client, which can refresh the session */ }
  }
  return { row: await readRow(id, session), full: session };
}

function fail(kind: 'missing_id' | 'unavailable' | 'load_failed'): void {
  show('loading', false);
  show('obs', false);
  setText('err-text', pageText().text[kind]);
  show('err-retry', kind === 'load_failed');
  show('err');
}

export async function initShareObsPage(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const id = params.get('id');
  if (!id) return fail('missing_id');
  el('err-retry')?.addEventListener('click', () => location.reload());

  let row: ObservationRow | null;
  let full: boolean;
  try {
    ({ row, full } = await firstRow(id));
  } catch (e) {
    // An id that is not a UUID is a broken link, not a failure to retry.
    return fail((e as { code?: string } | null)?.code === '22P02' ? 'unavailable' : 'load_failed');
  }
  if (!row) return fail('unavailable');

  const user = await getCachedUser().catch(() => null);
  const viewer: Viewer = { id: user?.id ?? null, signedIn: !!user, isOwner: !!user && user.id === row.observer_id };
  // Names arrive in parallel with the rest. The observer's has a reserved
  // line; a signed-in reader's suggestions are painted once, with them. A
  // read that finishes after a newer one has painted does not paint.
  let latest = 0;
  let painted = 0;
  // If the names cannot be read, the suggestions still show, with usernames.
  void addNames(row, viewer).catch(() => false).then((changed) => {
    if (painted !== 0) return;
    if (changed) paintIdentity(row, viewer);
    if (viewer.signedIn) paintSuggestions(row, viewer);
  });
  paintIdentity(row, viewer);
  reveal();
  paintDetails(row);
  if (!viewer.signedIn) paintSuggestions(row, viewer);
  wireInvite(row, viewer);
  wireSocial(row, viewer);
  wireSharePreview(row);

  await Promise.all([paintMedia(row), paintPlace(row, viewer), linkSpecies(row)]);

  let lastRead = Date.now();
  const refresh = async () => {
    lastRead = Date.now();
    const mine = ++latest;
    try {
      const fresh = await readRow(id, viewer.signedIn);
      if (!fresh) return;
      await addNames(fresh, viewer).catch(() => false);
      if (mine !== latest) return;
      painted = mine;
      paintIdentity(fresh, viewer);
      paintDetails(fresh);
      paintSuggestions(fresh, viewer);
      wireInvite(fresh, viewer);
    } catch { /* background refresh: keep what is on screen */ }
  };
  // The identification can change while the tab is in the background, from the
  // manage panel on this page, or when a suggestion is sent.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastRead > STALE_MS) void refresh();
  });
  window.addEventListener('rastrum:observation-updated', () => { void refresh(); });
  window.addEventListener('rastrum:suggestion-submitted', () => { void refresh(); });

  if (viewer.isOwner) await wireOwner(id, full ? row : (await readRow(id, true)) ?? row);
  else if (viewer.signedIn) {
    wireAskAi(row);
    if (params.get('suggest') === '1') openSuggestion(id);
  }
  if (params.has('suggest')) {
    params.delete('suggest');
    history.replaceState(history.state, '', `${location.pathname}?${params}${location.hash}`);
  }
}

// ── What was recorded ────────────────────────────────────────────────

function paintDetails(row: ObservationRow): void {
  const { observe } = pageText();
  const values: Record<string, string> = {
    region: row.state_province ?? '',
    habitat: row.habitat ? labelFor(observe, 'habitat_options', row.habitat) : '',
    weather: row.weather ? labelFor(observe, 'weather_options', row.weather) : '',
    establishment: row.establishment_means ? labelFor(observe, 'establishment_means_options', row.establishment_means) : '',
  };
  for (const [key, value] of Object.entries(values)) {
    setText(key, value);
    show(`detail-${key}`, !!value);
  }
  show('obs-details', Object.values(values).some(Boolean));
  show('sensitive', locationNote(row) === 'coarser');
  show('approximate', locationNote(row) === 'approximate');
  document.querySelector('[data-range-extension-pill]')?.classList.toggle('hidden', row.is_range_extension !== true);
}

async function paintMedia(row: ObservationRow): Promise<void> {
  // #1221: photos of graphic / dead-organism observations stay hidden (not
  // even downloaded) for everyone but the observer until revealed.
  const blur = shouldBlur(row, await getSensitiveViewer());
  const reason = row.content_sensitive ? 'graphic' : 'dead';
  const alt = names(row, pageLang())?.title ?? '';
  const early = earlyRead();
  const list = photos(row).map((m) => ({
    id: m.id, url: m.url, thumbnail_url: m.thumbnail_url, caption: alt || null,
    ...(early?.heroSrc && early.hero?.id === m.id ? { hero_url: early.heroSrc } : {}),
    ...(blur ? { sensitive: reason } : {}),
  }));
  window.dispatchEvent(new CustomEvent('rastrum:photos-ready', { detail: { photos: list, galleryId: 'obs-detail' } }));

  const sounds = audio(row);
  if (list.length === 0 && sounds.length > 0) {
    document.querySelector('[data-gallery-id="obs-detail"]')?.classList.add('hidden');
  }
  if (sounds.length > 0) await mountAudio(row, sounds, list.length === 0);
}

// The player itself is built by AudioPlayer.astro's script, which listens for
// `rastrum:audio-players-ready`; here we only emit the mount points.
async function mountAudio(row: ObservationRow, sounds: MediaRow[], expand: boolean): Promise<void> {
  const host = el('obs-audio-players');
  if (!host) return;
  host.classList.remove('hidden');
  host.innerHTML = sounds.map((s, i) => `<div class="rastrum-audio-player-mount" data-audio-url="${escapeHtml(s.url)}" data-mime-type="${escapeHtml(s.mime_type ?? 'audio/mpeg')}" data-obs-id="obs-detail-audio-${i}" data-lang="${pageLang()}" data-auto-expand="${expand}"></div>`).join('');
  document.dispatchEvent(new CustomEvent('rastrum:audio-players-ready'));

  const { data, error } = await getSupabase()
    .from('identifications')
    .select('source, scientific_name, confidence, raw_response')
    .eq('observation_id', row.id)
    .eq('is_primary', true)
    .maybeSingle();
  // The players work without it; only the identification trace is missing.
  if (error) logLoadFailure('audio identification', error);
  if (!data) return;
  const ident = data as { source: string; scientific_name: string; confidence: number; raw_response: unknown };

  try {
    const { fromIdentificationRow } = await import('../cascade-trace');
    const trace = fromIdentificationRow(ident);
    if (trace) {
      const win = window as unknown as { __rastrumCascadeTrace?: Record<string, unknown> };
      win.__rastrumCascadeTrace = { ...win.__rastrumCascadeTrace, 'obs-cascade': trace };
      document.dispatchEvent(new CustomEvent('rastrum:cascade-trace-ready', { detail: { traceId: 'obs-cascade' } }));
    }
  } catch (err) {
    console.warn('[rastrum] cascade-trace hydration failed', err);
  }

  if (ident.source !== 'birdnet_lite') return;
  const raw = ident.raw_response as { segments?: Array<{ endSec: number }>; durationSec?: number } | null;
  const segments = raw?.segments;
  if (!segments?.length) return;
  // Known limitation (v1): the BirdNET identification is stored once per
  // observation, not per audio file, so every player shows the same segments.
  sounds.forEach((_, i) => {
    document.dispatchEvent(new CustomEvent('rastrum:audio-birdnet-ready', {
      detail: { obsId: `obs-detail-audio-${i}`, segments, durationSec: raw?.durationSec ?? segments[segments.length - 1].endSec },
    }));
  });
}

async function paintPlace(row: ObservationRow, viewer: Viewer): Promise<void> {
  // `location_public` is the public-safe point; the precise one is only
  // readable by its owner, through an RPC. It is stashed on the row for the
  // manage panel.
  let point = parseLocationToGeoJSON(row.location_public) as Point | null;
  let precise = false;
  if (viewer.isOwner) {
    let rpc: { data: unknown; error: unknown };
    try {
      rpc = await getSupabase().rpc('get_own_observation_locations', { p_observation_ids: [row.id] });
    } catch (err) {
      rpc = { data: null, error: err };
    }
    if (rpc.error) logLoadFailure('exact location', rpc.error);
    const loc = ownerLocation(point, rpc);
    point = loc.shown;
    precise = loc.precise;
    const stash = row as unknown as Record<string, unknown>;
    stash.location = loc.editable;
    stash.location_unavailable = loc.unavailable;
  }
  if (!point) {
    show('obs-map-block', viewer.isOwner);
    return;
  }
  const [lng, lat] = point.coordinates;
  window.dispatchEvent(new CustomEvent('rastrum:mappicker-set', { detail: { id: 'obs-detail', coords: { lat, lng } } }));
  const coords = document.querySelector('[data-obs-coords]');
  if (coords) {
    const rough = isObscured(row) && !precise;
    const value = coordinatesText(lat, lng, rough);
    coords.textContent = rough ? pageText().text.approximate.replace('{coords}', value) : value;
  }
  const place = namedPlace(row);
  const chip = el<HTMLAnchorElement>('obs-place-chip');
  if (place && chip) {
    chip.href = `${pageLang() === 'es' ? '/es/explorar/lugares/' : '/en/explore/places/'}?slug=${encodeURIComponent(place.slug)}`;
    const label = chip.querySelector('span');
    if (label) label.textContent = place.name;
    chip.classList.remove('hidden');
  }
}

/** Only some species have a page, so ask before offering the link. */
async function linkSpecies(row: ObservationRow): Promise<void> {
  const path = speciesPath(row, pageLang());
  const link = el<HTMLAnchorElement>('obs-species-link');
  if (!path || !link) return;
  try {
    if (!(await fetch(path, { method: 'HEAD' })).ok) return;
  } catch { return; }
  link.href = path;
  link.classList.remove('hidden');
}

// ── Taking part ──────────────────────────────────────────────────────

function openSuggestion(id: string, prefill?: string): void {
  const open = (window as unknown as { __rastrumOpenSuggestId?: (id: string, name: string | null) => void }).__rastrumOpenSuggestId;
  open?.(id, el('observer')?.textContent ?? null);
  const input = el<HTMLInputElement>('sid-name');
  if (open && input && prefill) input.value = prefill;
}

function wireInvite(row: ObservationRow, viewer: Viewer): void {
  const kind = invite(status(row), viewer);
  show('obs-invite', !!kind);
  show('ci-owner-note', viewer.isOwner);
  if (!kind) return;
  const lang = pageLang();
  const { text } = pageText();
  const observe = lang === 'es' ? '/es/observar/' : '/en/observe/';
  setText('obs-invite-title', text[`invite_${kind}_title`]);
  setText('obs-invite-body', text[`invite_${kind}_body`]);

  const [record, suggest] = [el<HTMLAnchorElement>('obs-invite-observe'), el<HTMLAnchorElement>('obs-invite-suggest')];
  if (!record || !suggest) return;
  record.href = observe;
  record.textContent = kind === 'guest' ? text.invite_upload : text.invite_record;
  suggest.href = viewer.signedIn ? '#' : signInPath(row.id, lang, true);
  suggest.onclick = viewer.signedIn ? (e) => { e.preventDefault(); openSuggestion(row.id); } : null;
  // The first button is the one we ask for.
  const recordFirst = kind === 'guest' || kind === 'observe';
  record.dataset.rank = recordFirst ? 'primary' : 'secondary';
  suggest.dataset.rank = recordFirst ? 'secondary' : 'primary';
}

function paintSuggestions(row: ObservationRow, viewer: Viewer): void {
  const { text } = pageText();
  const list = suggestions(row, viewer.signedIn);
  show('community-ids-empty', list.length === 0);
  const host = el('ci-list');
  if (host) {
    host.innerHTML = list.map((s) => {
      const facts = [
        s.by ?? text.anonymous,
        s.confidence === null ? '' : `${Math.round(s.confidence * 100)}%`,
        s.support > 1 ? text.support.replace('{n}', String(s.support)) : '',
      ].filter(Boolean).join(' · ');
      const grade = s.researchGrade
        ? `<span class="inline-flex items-center rounded-full bg-emerald-100 dark:bg-emerald-900/30 px-1.5 py-0.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300">${escapeHtml(text.status_research)}</span>` : '';
      return `<li class="flex items-baseline gap-2 flex-wrap py-1.5 border-b border-zinc-100 dark:border-zinc-800/60 last:border-b-0"><span class="italic font-medium text-emerald-700 dark:text-emerald-400">${escapeHtml(s.scientificName ?? text.no_name)}</span>${grade}<span class="text-xs text-zinc-600 dark:text-zinc-300">${escapeHtml(facts)}</span></li>`;
    }).join('');
  }
  // Votes given before a material edit may no longer apply.
  document.querySelector('[data-edited-badge]')?.classList.toggle('hidden', !row.last_material_edit_at || list.length === 0);
}

function wireSocial(row: ObservationRow, viewer: Viewer): void {
  const lang = pageLang();
  const { text } = pageText();
  const signIn = signInPath(row.id, lang);

  if (viewer.signedIn && !viewer.isOwner && row.observer_id) {
    const follow = document.querySelector<HTMLElement>('#follow-mount .rastrum-follow-btn');
    if (follow) {
      follow.dataset.targetId = row.observer_id;
      show('follow-mount');
      document.dispatchEvent(new CustomEvent('rastrum:follow-ready'));
    }
  }
  const reactions = document.querySelector<HTMLElement>('#reactions-mount .rastrum-reactions');
  if (reactions) {
    reactions.dataset.reactionTargetId = row.id;
    document.dispatchEvent(new CustomEvent('rastrum:reactions-ready'));
  }
  const comments = document.querySelector<HTMLElement>('#social-mount .rastrum-comments');
  if (comments) {
    comments.dataset.observationId = row.id;
    comments.querySelector('.comments-signin a')?.setAttribute('href', signIn);
    show('social-mount');
    document.dispatchEvent(new CustomEvent('rastrum:comments-ready'));
    // A link to the comments (an inbox notice) lands on them once they show.
    if (location.hash === '#comments') comments.scrollIntoView();
  }
  const ask = el<HTMLAnchorElement>('ask-rastrum-link');
  if (ask && viewer.signedIn) {
    ask.href = `/${lang}/chat/?attach=observation:${encodeURIComponent(row.id)}`;
    ask.classList.remove('hidden');
  }
  const report = el('obs-report-btn');
  if (report && !viewer.isOwner) {
    report.classList.remove('hidden');
    report.addEventListener('click', () => {
      const dialog = el('rastrum-report-dialog');
      if (!dialog) return;
      dialog.dataset.target = 'observation';
      dialog.dataset.targetId = row.id;
      dialog.dataset.targetLabel = names(row, lang)?.title ?? text.title_unidentified;
      dialog.classList.remove('hidden');
    });
  }
}

/** Previewers that run scripts (Notion, Discord desktop) get this observation's
 *  card. The rest see the static one until og.rastrum.org is live. The
 *  canonical link stays put: that one is for search engines. */
function wireSharePreview(row: ObservationRow): void {
  const base = getSupabaseUrl();
  if (!base) return;
  const set = (selector: string, value: string) => document.querySelector(selector)?.setAttribute('content', value);
  const image = `${base}/functions/v1/share-card?obs_id=${encodeURIComponent(row.id)}&format=svg`;
  set('meta[property="og:image"]', image);
  set('meta[name="twitter:image"]', image);
  set('meta[property="og:title"]', document.title);
  set('meta[name="twitter:title"]', document.title);
  set('meta[property="og:url"]', `${location.origin}${sharePath(row.id)}`);
}

// ── The viewer's own AI (signed in) ──────────────────────────────────

function wireAskAi(row: ObservationRow): void {
  const btn = el<HTMLButtonElement>('ci-ask-ai-btn');
  if (!btn) return;
  const { text } = pageText();
  btn.classList.remove('hidden');
  let last: { scientific_name: string; confidence: number; source: string } | null = null;

  const flash = (message: string) => {
    btn.textContent = message;
    setTimeout(() => { btn.textContent = text.ask_ai_btn; }, 3000);
  };

  btn.addEventListener('click', async () => {
    // #1221: a hidden sensitive photo is not loaded; ask the viewer to reveal
    // it rather than reporting that there is no photo.
    const hidden = document.querySelector<HTMLButtonElement>('[data-photo-hero-blur]:not(.hidden) [data-sensitive-reveal]');
    if (hidden) {
      flash(el('rastrum-sensitive-dialog')?.dataset.labelRevealFirst ?? '');
      hidden.focus();
      return;
    }
    const hero = document.querySelector<HTMLImageElement>('[data-photo-hero] img');
    // Broken only when the browser finished loading and got nothing; an image
    // still on its way may yet succeed.
    if (!hero?.src || (hero.complete && hero.naturalWidth === 0)) return flash(text.ask_ai_no_photo);

    btn.disabled = true;
    btn.textContent = text.ask_ai_running;
    show('ci-ai-result', false);
    try {
      const blob = await (await fetch(hero.dataset.fullSrc || hero.src)).blob();
      const [{ bootstrapIdentifiers, runCascade }, { listConfiguredPluginIds, getAllKeysForPlugin }, { buildCascadeOptions }] = await Promise.all([
        import('../identifiers'), import('../byo-keys'), import('../identify-options'),
      ]);
      bootstrapIdentifiers();
      const byo_keys: Record<string, string> = {};
      for (const plugin of listConfiguredPluginIds()) {
        for (const [k, v] of Object.entries(getAllKeysForPlugin(plugin))) byo_keys[`${plugin}.${k}`] = v;
      }
      const options = await buildCascadeOptions({ mediaKind: 'photo', evidenceType: row.evidence_type ?? undefined });
      const { best } = await runCascade(
        { media: { kind: 'blob', blob, mime: blob.type || 'image/jpeg' }, mediaKind: 'photo', byo_keys },
        { media: 'photo', ...options },
      );
      if (best) {
        last = { scientific_name: best.scientific_name, confidence: best.confidence, source: best.source };
        setText('ci-ai-result-text', best.scientific_name);
        setText('ci-ai-result-meta', `${Math.round(best.confidence * 100)}% · ${pageText().sources[best.source] ?? best.source}`);
        show('ci-ai-result');
        btn.textContent = text.ask_ai_btn;
      } else {
        flash(text.ask_ai_no_result);
      }
    } catch {
      flash(text.ask_ai_failed);
    } finally {
      btn.disabled = false;
    }
  });
  el('ci-ai-submit-btn')?.addEventListener('click', () => { if (last) openSuggestion(row.id, last.scientific_name); });
}

// ── The owner's tools ────────────────────────────────────────────────

async function wireOwner(id: string, row: ObservationRow): Promise<void> {
  const editLocation = el<HTMLButtonElement>('obs-edit-location-btn');
  if (editLocation) {
    editLocation.classList.remove('hidden');
    editLocation.disabled = false;
    editLocation.removeAttribute('aria-disabled');
    editLocation.addEventListener('click', () => {
      const tab = el('m-tab-location');
      tab?.click();
      tab?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }
  const { wireManagePanelDetails, wireManagePanelLocation, wireManagePanelPhotos } = await import('../manage-panel');
  const fields = row as unknown as Record<string, unknown>;
  const primary = primaryIdentification(row);
  await wireManagePanelDetails(id, fields, primary
    ? { scientific_name: primary.scientific_name ?? undefined, is_primary: primary.is_primary === true } : undefined);
  await wireManagePanelLocation(id, fields);
  await wireManagePanelPhotos(id);
  if (row.observer_id) {
    const { wireBestShot } = await import('./best-shot');
    await wireBestShot(row, row.observer_id);
  }
}
