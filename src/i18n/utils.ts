import en from './en.json';
import es from './es.json';
import zap from './zap.json';

const translations: Record<string, typeof en> = { en, es };

// ---------------------------------------------------------------------------
// Partial / overlay locales (e.g. indigenous languages).
//
// These cover only a subset of the i18n surface (right now: just the
// OnboardingTour as proof-of-concept for the landing's promise of indigenous
// language support). Anything not present in the overlay falls back to the
// declared `fallback_locale` (es for zap).
//
// IMPORTANT: This is intentionally NOT added to `translations` above so the
// strict bilingual contract for components that read `t(lang).foo.bar`
// continues to work (Astro frontmatter has type guarantees against the
// full en.json shape). Overlay locales are surfaced only via the runtime
// helpers below — `getLocalizedString()` and `getPartialLocaleMeta()`.
// ---------------------------------------------------------------------------

interface PartialLocaleMeta {
  code: string;
  name_en: string;
  name_es: string;
  name_native: string;
  iso_639_3: string;
  variant?: string;
  coverage: string;
  fallback_locale: 'en' | 'es';
  review_status: string;
  notes?: string;
}

interface PartialLocale {
  __locale_meta: PartialLocaleMeta;
  _review?: { needs_native_speaker_check?: string[] };
  [key: string]: unknown;
}

const partialLocales: Record<string, PartialLocale> = {
  zap: zap as unknown as PartialLocale,
};

export const partialLocaleCodes = ['zap'] as const;
export type PartialLocaleCode = (typeof partialLocaleCodes)[number];

export function getLangFromUrl(url: URL) {
  const [, base, lang] = url.pathname.split('/');
  if (lang && lang in translations) return lang;
  if (base && base in translations) return base;
  return 'en';
}

export function t(lang: string) {
  return translations[lang] || translations['en'];
}

/**
 * Resolve a single dot-path string with overlay fallback semantics.
 *
 * Lookup order for a partial locale (e.g. 'zap'):
 *   1. The partial locale's own JSON (zap.json).
 *   2. The partial locale's declared fallback_locale (es).
 *   3. en.json (final safety net).
 *
 * For built-in full locales ('en' | 'es'), this is just a path lookup
 * with an en.json fallback if the key is missing.
 *
 * @example
 *   getLocalizedString('onboarding.steps.welcome.title', 'zap')
 *   // → 'Padiuxh Rastrum'
 *
 *   getLocalizedString('header.signIn', 'zap')
 *   // → falls back to es.json
 */
export function getLocalizedString(path: string, lang: string): string {
  const segs = path.split('.');
  const tryTree = (root: unknown): string | undefined => {
    let cur: unknown = root;
    for (const seg of segs) {
      if (cur && typeof cur === 'object' && seg in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[seg];
      } else {
        return undefined;
      }
    }
    return typeof cur === 'string' ? cur : undefined;
  };

  const partial = partialLocales[lang];
  if (partial) {
    const hit = tryTree(partial);
    if (hit !== undefined) return hit;
    const fallbackLang = partial.__locale_meta.fallback_locale;
    const fallbackHit = tryTree(translations[fallbackLang]);
    if (fallbackHit !== undefined) return fallbackHit;
    return tryTree(translations.en) ?? path;
  }

  const direct = tryTree(translations[lang]);
  if (direct !== undefined) return direct;
  return tryTree(translations.en) ?? path;
}

/**
 * Return the partial-locale metadata (or null when `lang` isn't a registered
 * overlay locale). Consumed by UIs that surface review status / fallback hints.
 */
export function getPartialLocaleMeta(lang: string): PartialLocaleMeta | null {
  return partialLocales[lang]?.__locale_meta ?? null;
}

export function getLocalizedPath(lang: string, path: string) {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  return `${base}/${lang}${path}`;
}

export const locales = ['en', 'es'] as const;
export type Locale = (typeof locales)[number];

export const routes: Record<string, Record<Locale, string>> = {
  home: { en: '', es: '' },
  identify: { en: '/observe', es: '/observar' },   // consolidated: identify → observe (issue #273)
  // Legacy /identify pages are redirect stubs; listed after `identify` so
  // links built from routes.identify still point at /observe.
  identifyLegacy: { en: '/identify', es: '/identificar' },
  explore: { en: '/explore', es: '/explorar' },
  exploreMap: { en: '/explore/map', es: '/explorar/mapa' },
  exploreRecent: { en: '/explore/recent', es: '/explorar/recientes' },
  exploreWatchlist: { en: '/explore/watchlist', es: '/explorar/seguimiento' },
  exploreSpecies: { en: '/explore/species', es: '/explorar/especies' },
  explorePlaces:  { en: '/explore/places',  es: '/explorar/lugares' },
  explorePlacesCompare: { en: '/explore/places/compare', es: '/explorar/lugares/comparar' },
  exploreSpeciesDetail: { en: '/explore/species', es: '/explorar/especies' },
  exploreTrails:    { en: '/explore/trails', es: '/explorar/senderos' },
  explorePits:      { en: '/explore/pits',   es: '/explorar/pits' },
  fieldGuide:       { en: '/explore/trails/field-guide', es: '/explorar/senderos/guia-de-campo' },
  exploreValidate: { en: '/explore/validate', es: '/explorar/validar' },
  observe: { en: '/observe', es: '/observar' },
  observeClassic: { en: '/observe/classic', es: '/observar/clasico' },
  // Static GBIF species pages: /en/species/<slug>/ ↔ /es/especies/<slug>/
  // (dynamic children resolve through the prefix fallback in getAlternateUrl).
  species: { en: '/species', es: '/especies' },
  metrics: { en: '/metrics', es: '/metricas' },
  docsSurprises: { en: '/docs/surprises', es: '/docs/sorpresas' },
  about: { en: '/about', es: '/acerca' },
  docs: { en: '/docs', es: '/docs' },
  signIn: { en: '/sign-in', es: '/ingresar' },
  profile: { en: '/profile', es: '/perfil' },
  profileEdit: { en: '/profile/edit', es: '/perfil/editar' },
  profileExport: { en: '/profile/export', es: '/perfil/exportar' },
  profileObservations: { en: '/profile/observations', es: '/perfil/observaciones' },
  profileObservationsLocal: { en: '/profile/observations/local', es: '/perfil/observaciones/local' },
  profileWrapped:      { en: '/profile/wrapped',      es: '/perfil/wrapped' },
  profileLists:        { en: '/profile/lists',        es: '/perfil/listas' },
  profileImpact:       { en: '/profile/impact',       es: '/perfil/impacto' },
  profileExpertApply: { en: '/profile/expert-apply', es: '/perfil/aplicar-experto' },
  profileTokens:      { en: '/profile/tokens',       es: '/perfil/tokens' },
  profileValidate:    { en: '/profile/validate',     es: '/perfil/validar' },
  profileAdminExperts: { en: '/profile/admin/experts', es: '/perfil/admin/expertos' },
  profileUser: { en: '/profile/u', es: '/perfil/u' },
  profileImport: { en: '/profile/import', es: '/perfil/importar' },
  profileImportCameraTrap: {
    en: '/profile/import/camera-trap',
    es: '/perfil/importar/camara-trampa',
  },
  dex: { en: '/profile/dex', es: '/perfil/dex' },
  profileSettings: { en: '/profile/settings', es: '/perfil/ajustes' },
  profileNotifications: { en: '/profile/notifications', es: '/perfil/notificaciones' },
  // Email footer link (supabase/functions/_shared/unsubscribe-token.ts UNSUBSCRIBE_PATHS).
  unsubscribe: { en: '/unsubscribe', es: '/cancelar-suscripcion' },
  profileSettingsProfile: { en: '/profile/settings/profile', es: '/perfil/ajustes/profile' },
  profileSettingsPreferences: { en: '/profile/settings/preferences', es: '/perfil/ajustes/preferences' },
  profileSettingsData: { en: '/profile/settings/data', es: '/perfil/ajustes/data' },
  profileSettingsDeveloper: { en: '/profile/settings/developer', es: '/perfil/ajustes/developer' },
  profileSettingsPrivacy: { en: '/profile/settings/privacy', es: '/perfil/ajustes/privacy' },
  sponsoring:   { en: '/profile/sponsoring',    es: '/perfil/patrocinios' },
  sponsoredBy:  { en: '/profile/sponsored-by',  es: '/perfil/patrocinado-por' },
  publicProfile: { en: '/u', es: '/u' },
  chat: { en: '/chat', es: '/chat' },
  // Community discovery (M28)
  community:           { en: '/community',           es: '/comunidad' },
  communityObservers:  { en: '/community/observers', es: '/comunidad/observadores' },
  communityMap:        { en: '/community/map',        es: '/comunidad/mapa' },
  leaderboard:         { en: '/community/leaderboard', es: '/comunidad/tabla-de-lideres' },
  communityDonate:     { en: '/community/donate',      es: '/comunidad/donar' },
  // Personalized discover feed (#865)
  discover:            { en: '/discover',               es: '/descubrir' },
  privacy: { en: '/privacy', es: '/privacidad' },
  terms: { en: '/terms', es: '/terminos' },
  faq: { en: '/faq', es: '/preguntas-frecuentes' },
  // Console (admin / moderator / expert privileged surface)
  console:                  { en: '/console',                  es: '/consola' },
  consoleUsers:             { en: '/console/users',            es: '/consola/usuarios' },
  consoleCredentials:       { en: '/console/credentials',      es: '/consola/credenciales' },
  consoleExperts:           { en: '/console/experts',          es: '/consola/expertos' },
  consoleExpertApplications: { en: '/console/expert-applications', es: '/consola/aplicaciones-expertas' },
  consoleObservations:      { en: '/console/observations',     es: '/consola/observaciones' },
  consoleApi:               { en: '/console/api',              es: '/consola/api' },
  consoleSync:              { en: '/console/sync',             es: '/consola/sync' },
  consoleCron:              { en: '/console/cron',             es: '/consola/cron' },
  consoleBadges:            { en: '/console/badges',           es: '/consola/insignias' },
  consoleTaxa:              { en: '/console/taxa',             es: '/consola/taxa' },
  consoleKarma:             { en: '/console/karma',            es: '/consola/karma' },
  consoleFlags:             { en: '/console/flags',            es: '/consola/banderas' },
  consoleAudit:             { en: '/console/audit',            es: '/consola/auditoria' },
  consoleAnomalies:         { en: '/console/anomalies',        es: '/consola/anomalias' },
  consoleForensics:         { en: '/console/forensics',        es: '/consola/forenses' },
  consoleHealth:            { en: '/console/health',           es: '/consola/salud' },
  consoleErrors:            { en: '/console/errors',           es: '/consola/errores' },
  consoleFeatureFlags:      { en: '/console/features',         es: '/consola/caracteristicas' },
  consoleProposals:         { en: '/console/proposals',        es: '/consola/propuestas' },
  consoleWebhooks:          { en: '/console/webhooks',         es: '/consola/webhooks' },
  consoleBioblitz:          { en: '/console/bioblitz',         es: '/consola/bioblitz' },
  consoleIdentifications:   { en: '/console/identifications',  es: '/consola/identificaciones' },
  consoleNotifications:     { en: '/console/notifications',    es: '/consola/notificaciones' },
  consoleMedia:             { en: '/console/media',            es: '/consola/medios' },
  consoleFollows:           { en: '/console/follows',          es: '/consola/seguimientos' },
  consoleWatchlists:        { en: '/console/watchlists',       es: '/consola/listas-vigilancia' },
  consoleProjects:          { en: '/console/projects',         es: '/consola/proyectos-admin' },
  consoleTaxonChanges:      { en: '/console/taxon-changes',    es: '/consola/cambios-taxon' },
  consoleFeedback:          { en: '/console/feedback',         es: '/consola/retroalimentacion' },
  consoleModFlagQueue:      { en: '/console/flag-queue',       es: '/consola/cola-banderas' },
  consoleModComments:       { en: '/console/comments',         es: '/consola/comentarios' },
  consoleModBans:           { en: '/console/bans',             es: '/consola/suspensiones' },
  consoleModDisputes:       { en: '/console/disputes',         es: '/consola/disputas' },
  consoleModAppeals:        { en: '/console/appeals',          es: '/consola/apelaciones' },
  consoleExpertValidation:  { en: '/console/validation',       es: '/consola/validacion' },
  consoleExpertOverrides:   { en: '/console/overrides',        es: '/consola/correcciones' },
  consoleExpertExpertise:   { en: '/console/expertise',        es: '/consola/experiencia' },
  consoleExpertTaxonNotes:  { en: '/console/taxon-notes',      es: '/consola/notas-taxon' },
  profileAppeal: { en: '/profile/appeal', es: '/perfil/apelar' },
  // Social graph (M26)
  inbox:            { en: '/inbox',     es: '/bandeja' },
  profileFollowers: { en: '/profile/u/followers', es: '/perfil/u/seguidores' },
  profileFollowing: { en: '/profile/u/following', es: '/perfil/u/siguiendo' },
  profileUserLists: { en: '/profile/u/lists',     es: '/perfil/u/listas' },
  // Projects (M29)
  projects:     { en: '/projects',     es: '/proyectos' },
  projectNew:   { en: '/projects/new', es: '/proyectos/nuevo' },
  projectDetail: { en: '/projects/detail', es: '/proyectos/detail' },
};

export const docPages = [
  'vision', 'features', 'roadmap', 'tasks', 'market',
  'architecture', 'indigenous', 'funding', 'contribute',
  'faq', 'privacy', 'terms', 'console', 'sponsorships', 'mcp',
  'changelog', 'community', 'camera-stations', 'sponsor-pools',
  'obs-detail', 'status', 'algorithms', 'surprises',
] as const;

export type DocPage = (typeof docPages)[number];

/**
 * Per-locale slug overrides for doc pages where the ES URL slug differs
 * from the EN slug. Add entries here when a non-English locale needs its
 * own slug for SEO / cultural-fit reasons (#813).
 */
const docPageSlugOverrides: Partial<Record<string, Partial<Record<string, string>>>> = {
  surprises: { es: 'sorpresas' },
};

export function getDocPath(lang: string, page?: string) {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  if (!page) return `${base}/${lang}/docs/`;
  const slug = docPageSlugOverrides[page]?.[lang] ?? page;
  return `${base}/${lang}/docs/${slug}/`;
}

export function getAlternateLocale(lang: string): Locale {
  return lang === 'es' ? 'en' : 'es';
}

// ---------------------------------------------------------------------------
// Route tree — single source for nav labels + parent relationships.
// Consumed by the chrome (mega-menu, mobile drawer), and from PR 3 onward by
// breadcrumbs and (PR 4) the search index.
// ---------------------------------------------------------------------------

export interface RouteNode {
  /** Human-readable labels per locale. Falls back to the route key. */
  labels: Record<Locale, string>;
  /** Optional parent route key — used by breadcrumbs (PR 3) and IA grouping. */
  parent?: string;
}

export const routeTree: Record<string, RouteNode> = {
  home:        { labels: { en: 'Home',         es: 'Inicio' } },
  identify:    { labels: { en: 'Identify',     es: 'Identificar' } },
  identifyLegacy: { labels: { en: 'Identify',  es: 'Identificar' } },
  observeClassic: { labels: { en: 'Classic',   es: 'Clásico' },      parent: 'observe' },
  species:     { labels: { en: 'Species',      es: 'Especies' } },
  metrics:     { labels: { en: 'Metrics',      es: 'Métricas' } },
  docsSurprises: { labels: { en: 'Surprises',  es: 'Sorpresas' },    parent: 'docs' },
  observe:     { labels: { en: 'Observe',      es: 'Observar' } },
  explore:     { labels: { en: 'Explore',      es: 'Explorar' } },
  exploreMap:        { labels: { en: 'Map',       es: 'Mapa' },         parent: 'explore' },
  exploreRecent:     { labels: { en: 'Recent',    es: 'Recientes' },    parent: 'explore' },
  exploreWatchlist:  { labels: { en: 'Watchlist', es: 'Seguimiento' },  parent: 'explore' },
  exploreSpecies:    { labels: { en: 'Species',   es: 'Especies' },     parent: 'explore' },
  exploreSpeciesDetail: { labels: { en: 'Species profile', es: 'Perfil de especie' }, parent: 'exploreSpecies' },
  explorePlaces:     { labels: { en: 'Places',    es: 'Lugares' },      parent: 'explore' },
  explorePlacesCompare: { labels: { en: 'Compare', es: 'Comparar' },  parent: 'explorePlaces' },
  exploreTrails:     { labels: { en: 'Trails',    es: 'Senderos' },     parent: 'explore' },
  explorePits:       { labels: { en: 'PIT',       es: 'PIT' },          parent: 'explore' },
  fieldGuide:        { labels: { en: 'Field guide', es: 'Guía de campo' }, parent: 'exploreTrails' },
  exploreValidate:   { labels: { en: 'Validate',  es: 'Validar' },      parent: 'explore' },
  chat:        { labels: { en: 'Chat',          es: 'Chat' } },
  // Community discovery (M28)
  community:          { labels: { en: 'Community',  es: 'Comunidad' } },
  communityObservers: { labels: { en: 'Observers',  es: 'Observadores' }, parent: 'community' },
  communityMap:       { labels: { en: 'Map',         es: 'Mapa' },             parent: 'community' },
  leaderboard:        { labels: { en: 'Leaderboard', es: 'Tabla de líderes' }, parent: 'community' },
  communityDonate:    { labels: { en: 'Donate',      es: 'Donar' },            parent: 'community' },
  // Personalized discover feed (#865)
  discover:    { labels: { en: 'Discover',      es: 'Descubrir' } },
  about:       { labels: { en: 'About',         es: 'Acerca' } },
  docs:        { labels: { en: 'Docs',          es: 'Docs' } },
  signIn:      { labels: { en: 'Sign in',       es: 'Ingresar' } },
  profile:     { labels: { en: 'Profile',       es: 'Perfil' } },
  profileEdit:               { labels: { en: 'Edit profile',     es: 'Editar perfil' },     parent: 'profile' },
  profileExport:             { labels: { en: 'Export',           es: 'Exportar' },          parent: 'profile' },
  profileObservations:       { labels: { en: 'My observations',  es: 'Mis observaciones' }, parent: 'profile' },
  profileObservationsLocal:  { labels: { en: 'On this device',   es: 'En este dispositivo' }, parent: 'profileObservations' },
  profileWrapped:            { labels: { en: 'Wrapped',          es: 'Resumen' },           parent: 'profile' },
  profileLists:              { labels: { en: 'My lists',         es: 'Mis listas' },        parent: 'profile' },
  profileImpact:             { labels: { en: 'My impact',         es: 'Mi impacto' },        parent: 'profile' },
  profileExpertApply:        { labels: { en: 'Apply expert',     es: 'Aplicar experto' },   parent: 'profile' },
  profileTokens:             { labels: { en: 'API tokens',       es: 'Tokens API' },        parent: 'profile' },
  profileValidate:           { labels: { en: 'My validations',   es: 'Mis validaciones' },  parent: 'profile' },
  profileAdminExperts:       { labels: { en: 'Admin: experts',   es: 'Admin: expertos' },   parent: 'profile' },
  profileUser:               { labels: { en: 'Public profile',   es: 'Perfil público' },    parent: 'profile' },
  profileImport:             { labels: { en: 'Import',           es: 'Importar' },          parent: 'profile' },
  profileImportCameraTrap:   { labels: { en: 'Camera trap',      es: 'Cámara trampa' },     parent: 'profileImport' },
  dex:                       { labels: { en: 'Pokédex',          es: 'Pokédex' },           parent: 'profile' },
  profileSettings:           { labels: { en: 'Settings',         es: 'Ajustes' },           parent: 'profile' },
  profileNotifications:      { labels: { en: 'Notifications',    es: 'Notificaciones' },    parent: 'profile' },
  unsubscribe:               { labels: { en: 'Unsubscribe',      es: 'Cancelar suscripción' } },
  profileSettingsProfile:    { labels: { en: 'Profile',          es: 'Perfil' },            parent: 'profileSettings' },
  profileSettingsPreferences:{ labels: { en: 'Preferences',      es: 'Preferencias' },      parent: 'profileSettings' },
  profileSettingsData:       { labels: { en: 'Data',             es: 'Datos' },             parent: 'profileSettings' },
  profileSettingsDeveloper:  { labels: { en: 'Developer',        es: 'Desarrollador' },     parent: 'profileSettings' },
  profileSettingsPrivacy:    { labels: { en: 'Privacy',          es: 'Privacidad' },        parent: 'profileSettings' },
  sponsoring:                { labels: { en: 'Sponsoring',       es: 'Patrocinios' },       parent: 'profile' },
  sponsoredBy:               { labels: { en: 'Sponsored by',     es: 'Patrocinado por' },   parent: 'profile' },
  profileAppeal:             { labels: { en: 'Appeal suspension', es: 'Apelar suspensión' }, parent: 'profile' },
  publicProfile:             { labels: { en: 'Public profile',   es: 'Perfil público' } },
  privacy:     { labels: { en: 'Privacy',       es: 'Privacidad' } },
  terms:       { labels: { en: 'Terms',         es: 'Términos' } },
  faq:         { labels: { en: 'FAQ',           es: 'Preguntas frecuentes' } },
  // Console
  console:                 { labels: { en: 'Console',          es: 'Consola' } },
  consoleUsers:            { labels: { en: 'Users',            es: 'Usuarios' },          parent: 'console' },
  consoleCredentials:      { labels: { en: 'Credentials',      es: 'Credenciales' },      parent: 'console' },
  consoleExperts:          { labels: { en: 'Experts',          es: 'Expertos' },          parent: 'console' },
  consoleExpertApplications: { labels: { en: 'Expert applications', es: 'Aplicaciones expertas' }, parent: 'console' },
  consoleObservations:     { labels: { en: 'Observations',     es: 'Observaciones' },     parent: 'console' },
  consoleApi:              { labels: { en: 'API',              es: 'API' },               parent: 'console' },
  consoleSync:             { labels: { en: 'Sync',             es: 'Sync' },              parent: 'console' },
  consoleCron:             { labels: { en: 'Cron',             es: 'Cron' },              parent: 'console' },
  consoleBadges:           { labels: { en: 'Badges',           es: 'Insignias' },         parent: 'console' },
  consoleTaxa:             { labels: { en: 'Taxa',             es: 'Taxa' },              parent: 'console' },
  consoleKarma:            { labels: { en: 'Karma',            es: 'Karma' },             parent: 'console' },
  consoleFlags:            { labels: { en: 'Flags',            es: 'Banderas' },          parent: 'console' },
  consoleAudit:            { labels: { en: 'Audit',            es: 'Auditoría' },         parent: 'console' },
  consoleAnomalies:        { labels: { en: 'Anomalies',        es: 'Anomalías' },         parent: 'console' },
  consoleForensics:        { labels: { en: 'Forensics',        es: 'Forenses' },          parent: 'console' },
  consoleHealth:           { labels: { en: 'Health',           es: 'Salud' },             parent: 'console' },
  consoleErrors:           { labels: { en: 'Errors',           es: 'Errores' },           parent: 'console' },
  consoleFeatureFlags:     { labels: { en: 'Features',         es: 'Características' },   parent: 'console' },
  consoleProposals:        { labels: { en: 'Proposals',        es: 'Propuestas' },        parent: 'console' },
  consoleWebhooks:         { labels: { en: 'Webhooks',         es: 'Webhooks' },          parent: 'console' },
  consoleBioblitz:         { labels: { en: 'Bioblitz',         es: 'Bioblitz' },          parent: 'console' },
  consoleIdentifications:  { labels: { en: 'Identifications',  es: 'Identificaciones' },  parent: 'console' },
  consoleNotifications:    { labels: { en: 'Notifications',    es: 'Notificaciones' },    parent: 'console' },
  consoleMedia:            { labels: { en: 'Media',            es: 'Medios' },            parent: 'console' },
  consoleFollows:          { labels: { en: 'Follows',          es: 'Seguimientos' },      parent: 'console' },
  consoleWatchlists:       { labels: { en: 'Watchlists',       es: 'Listas de vigilancia' }, parent: 'console' },
  consoleProjects:         { labels: { en: 'Projects',         es: 'Proyectos' },         parent: 'console' },
  consoleTaxonChanges:     { labels: { en: 'Taxon changes',    es: 'Cambios de taxón' },  parent: 'console' },
  consoleFeedback:         { labels: { en: 'Feedback',         es: 'Retroalimentación' }, parent: 'console' },
  consoleModFlagQueue:     { labels: { en: 'Flag queue',       es: 'Cola de banderas' },  parent: 'console' },
  consoleModComments:      { labels: { en: 'Comments',         es: 'Comentarios' },       parent: 'console' },
  consoleModBans:          { labels: { en: 'Bans',             es: 'Suspensiones' },      parent: 'console' },
  consoleModDisputes:      { labels: { en: 'Disputes',         es: 'Disputas' },          parent: 'console' },
  consoleModAppeals:       { labels: { en: 'Appeals',          es: 'Apelaciones' },       parent: 'console' },
  consoleExpertValidation: { labels: { en: 'Validation',       es: 'Validación' },        parent: 'console' },
  consoleExpertOverrides:  { labels: { en: 'Overrides',        es: 'Correcciones' },      parent: 'console' },
  consoleExpertExpertise:  { labels: { en: 'Expertise',        es: 'Experiencia' },       parent: 'console' },
  consoleExpertTaxonNotes: { labels: { en: 'Taxon notes',      es: 'Notas de taxón' },    parent: 'console' },
  // Projects (M29)
  projects:          { labels: { en: 'Projects', es: 'Proyectos' } },
  projectDetail:     { labels: { en: 'Project',  es: 'Proyecto' }, parent: 'projects' },
  projectNew:        { labels: { en: 'New project', es: 'Nuevo proyecto' }, parent: 'projects' },
  // Social graph (M26)
  inbox:             { labels: { en: 'Inbox',     es: 'Bandeja' } },
  profileFollowers:  { labels: { en: 'Followers', es: 'Seguidores' }, parent: 'profileUser' },
  profileFollowing:  { labels: { en: 'Following', es: 'Siguiendo' },  parent: 'profileUser' },
  profileUserLists:  { labels: { en: 'Lists', es: 'Listas' },  parent: 'profileUser' },
};

export function getRouteLabel(key: string, lang: string): string {
  const node = routeTree[key];
  if (!node) return key;
  const locale: Locale = lang === 'es' ? 'es' : 'en';
  return node.labels[locale];
}

export function getRouteParent(key: string): string | undefined {
  return routeTree[key]?.parent;
}

/**
 * Per-page meta descriptions for doc pages. Consumed by DocLayout when no
 * explicit description prop is passed. Keep 120-160 chars, keyword-rich.
 */
export const docPageMeta = {
  vision: {
    en: "Why Rastrum exists: making every living thing identifiable by anyone, anywhere — even offline, even in indigenous languages, even for tracks and scat.",
    es: "Por qué existe Rastrum: hacer cada ser vivo identificable por cualquier persona, en cualquier lugar — sin conexión, en lenguas indígenas, hasta huellas y excrementos.",
  },
  features: {
    en: "What Rastrum does today: photo + audio + video identification, multi-modal cascade (PlantNet → Claude → on-device), offline-first PWA, Darwin Core export.",
    es: "Lo que Rastrum hace hoy: identificación con foto, audio y video, cascade multi-modal (PlantNet → Claude → en dispositivo), PWA sin conexión, export Darwin Core.",
  },
  roadmap: {
    en: "What's next on Rastrum's roadmap. v1.0 shipped — chrome revamp, parallel cascade. v1.1+: account hub, command palette, onboarding tour, species pages.",
    es: "Qué sigue en la hoja de ruta de Rastrum. v1.0 listo — renovación de chrome, cascade paralelo. v1.1+: hub de cuenta, paleta de comandos, tour, páginas de especies.",
  },
  tasks: {
    en: "Current implementation tasks across all roadmap items. Live status from docs/tasks.json — see what's in progress, what's done, what's deferred.",
    es: "Tareas actuales de implementación en cada ítem de hoja de ruta. Estado en vivo desde docs/tasks.json — ve qué está en curso, listo o diferido.",
  },
  market: {
    en: "How Rastrum compares to iNaturalist, Pl@ntNet, and Merlin Bird ID. Positioning, differentiators, and target Latin American biodiversity research community.",
    es: "Cómo se compara Rastrum con iNaturalist, Pl@ntNet y Merlin Bird ID. Posicionamiento, diferenciadores y la comunidad latinoamericana de investigación en biodiversidad.",
  },
  architecture: {
    en: "How Rastrum's identifier cascade, offline outbox, R2 media storage, and Darwin Core pipeline fit together. Block diagram, data flows, decisions.",
    es: "Cómo se integran el cascade de identificadores, outbox offline, almacén de medios R2 y pipeline Darwin Core de Rastrum. Diagrama de bloques, flujos, decisiones.",
  },
  indigenous: {
    en: "Indigenous-language commitments in Rastrum: Zapoteco, Mixteco, Náhuatl, Maya, Tsotsil/Tseltal. Built with CARE principles and community consent.",
    es: "Compromiso de Rastrum con lenguas indígenas: Zapoteco, Mixteco, Náhuatl, Maya, Tsotsil/Tseltal. Construido con principios CARE y consentimiento comunitario.",
  },
  funding: {
    en: "How Rastrum is funded today (zero-cost, BYO-key model) and how to support development. Grant outreach, GitHub Sponsors, operator-paid project keys.",
    es: "Cómo se financia Rastrum hoy (modelo zero-cost con tus propias keys) y cómo apoyar su desarrollo. Subvenciones, GitHub Sponsors, claves de proyecto pagadas por el operador.",
  },
  contribute: {
    en: "How to contribute to Rastrum: code (PRs welcome), translations, indigenous-language partnerships, observation data, and bug reports via the in-app reporter.",
    es: "Cómo contribuir a Rastrum: código (PRs bienvenidos), traducciones, alianzas con lenguas indígenas, datos de observación, y reportes de bugs desde la app.",
  },
  faq: {
    en: "Frequently asked questions about Rastrum: identification accuracy, privacy, sensitive species, offline mode, BYO API keys, and how to contribute.",
    es: "Preguntas frecuentes sobre Rastrum: precisión de identificación, privacidad, especies sensibles, modo sin conexión, claves API propias y cómo contribuir.",
  },
  privacy: {
    en: "Rastrum's privacy policy. What we collect, how we store it, and what we never log — your API keys, your queries, your precise location.",
    es: "Política de privacidad de Rastrum. Qué recopilamos, cómo lo almacenamos, y qué nunca registramos — tus claves API, consultas, ubicación precisa.",
  },
  terms: {
    en: "Rastrum's terms of service. Open-source under MIT (code) and AGPL-3.0 (server). Per-observation Creative Commons licensing — BY, BY-NC, or CC0.",
    es: "Términos de servicio de Rastrum. Open-source bajo MIT (código) y AGPL-3.0 (servidor). Licencias Creative Commons por observación — BY, BY-NC o CC0.",
  },
  console: {
    en: "Privileged-actions surface for admin, moderator, and expert roles. Role model, audit log, and per-action runbooks.",
    es: "Superficie de acciones privilegiadas para roles de admin, moderador y experto. Modelo de roles, auditoría y runbooks por acción.",
  },
  sponsorships: {
    en: "Share your Anthropic credential with friends, capped per month and audited. How sponsorship works for sponsors and beneficiaries.",
    es: "Comparte tu credencial Anthropic con amigos, con límite mensual y auditoría. Cómo funcionan los patrocinios para sponsors y beneficiarios.",
  },
  mcp: {
    en: "Connect AI agents to Rastrum via the Model Context Protocol. Setup guide for Claude Desktop, Cursor, OpenClaw, and the Claude Code CLI.",
    es: "Conecta agentes de IA a Rastrum mediante el Model Context Protocol. Guía de configuración para Claude Desktop, Cursor, OpenClaw y Claude Code CLI.",
  },
  changelog: {
    en: "Version history and significant changes in Rastrum. What shipped per version, with PR links and summaries.",
    es: "Historial de versiones y cambios significativos en Rastrum. Lo que se entregó por versión, con enlaces a PRs y resúmenes.",
  },
  community: {
    en: "Community discovery: find observers, experts, and naturalists. Filter by country, taxon, activity, and nearby — with privacy-first centroid gating.",
    es: "Descubrimiento de comunidad: encuentra observadores, expertos y naturalistas. Filtra por país, taxón, actividad y cercanía — con centroide protegido.",
  },
  'camera-stations': {
    en: "Camera-trap station management: active periods, trap-night computation, RAI and detection-rate indices for biodiversity monitoring projects.",
    es: "Gestión de estaciones de cámara trampa: periodos activos, cálculo de noches-trampa, índices RAI y tasa de detección para proyectos de monitoreo.",
  },
  'sponsor-pools': {
    en: "Multi-provider vision and platform sponsor pools. Anthropic, Vertex, OpenAI backends with per-sponsor model pinning and community credit distribution.",
    es: "Visión multi-proveedor y pools de patrocinio de plataforma. Backends Anthropic, Vertex, OpenAI con modelo por sponsor y distribución de créditos comunitarios.",
  },
  'obs-detail': {
    en: "Observation detail page: photo gallery, interactive map, community identifications, owner management tools, and public sharing with OG cards.",
    es: "Página de detalle de observación: galería de fotos, mapa interactivo, identificaciones comunitarias, herramientas de gestión y compartir público con tarjetas OG.",
  },
  status: {
    en: "Public triage SLA dashboard: open issues, median time-to-first-comment over the last 30 days, and recent resolution count.",
    es: "Tablero público de SLA de triage: issues abiertas, tiempo medio a primer comentario en los últimos 30 días y resoluciones recientes.",
  },
  algorithms: {
    en: "Every ranked surface in Rastrum, with the inputs it uses, the time window, and the settings that change its behavior.",
    es: "Cada superficie ordenada en Rastrum, con las entradas que usa, la ventana de tiempo y los ajustes que cambian su comportamiento.",
  },
  surprises: {
    en: "Field surprises: a transparent, opt-in catalog of variable rewards. 3 fixed kinds, 1-per-day cap, full disclosure of how each fires.",
    es: "Sorpresas de campo: catálogo transparente y opt-in de recompensas variables. 3 tipos fijos, 1 por día como máximo, reglas públicas.",
  },
} as const satisfies Record<DocPage, { en: string; es: string }>;

/**
 * Given a pathname like '/en/observe/' and a target locale like 'es',
 * returns the equivalent path in that locale: '/es/observar/'.
 * Falls back to a locale-prefix swap when no route key matches.
 */
export function getAlternateUrl(currentPath: string, targetLang: 'en' | 'es'): string {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  const pathWithoutBase = currentPath.replace(base, '') || '/';
  const segments = pathWithoutBase.split('/').filter(Boolean);
  const currentLang = segments[0];

  // An observation: /share/obs/ is the neutral address and the Spanish page.
  if (segments[0] === 'share' && segments[1] === 'obs') {
    return `${base}/share/obs/${targetLang === 'en' ? 'en/' : ''}`;
  }

  // Locale-less paths (e.g. /auth/callback/): alternate is itself.
  if (currentLang !== 'en' && currentLang !== 'es') {
    const trailing = pathWithoutBase.endsWith('/') ? '' : '/';
    return `${base}${pathWithoutBase}${trailing}`;
  }

  // Locale-prefixed paths — existing route-key swap logic continues here
  const currentSlug = '/' + (segments.slice(1).join('/') || '');
  const matchedKey = Object.keys(routes).find(key => {
    const slug = routes[key][currentLang as Locale] || '';
    return slug === currentSlug || (currentSlug === '/' && slug === '');
  });
  if (matchedKey) return `${base}/${targetLang}${routes[matchedKey][targetLang] || ''}/`;

  // Dynamic children of a mapped route (/en/species/<slug>/,
  // /en/profile/settings/<tab>/): translate the longest mapped prefix and
  // keep the tail.
  let prefixKey: string | undefined;
  for (const key of Object.keys(routes)) {
    const slug = routes[key][currentLang as Locale] || '';
    if (slug && currentSlug.startsWith(slug + '/')
        && slug.length > (prefixKey ? routes[prefixKey][currentLang as Locale].length : 0)) {
      prefixKey = key;
    }
  }
  if (prefixKey) {
    const tail = currentSlug.slice(routes[prefixKey][currentLang as Locale].length);
    return `${base}/${targetLang}${routes[prefixKey][targetLang]}${tail}/`;
  }
  return `${base}/${targetLang}${currentSlug}/`;
}
