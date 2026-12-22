import type { UserRole } from './types';
import { routes } from '../i18n/utils';
import { isHidden, type Feature } from './hidden-features';

// `researcher` is intentionally omitted from CONSOLE_TABS and rolePillsFor.
// It is a data-access role (RLS gate for precise GPS coords on obscured
// observations) — not a console role. It surfaces only as a chip in the
// Users / Credentials tabs (PR2), never as its own pill or tab set.

export interface ConsoleTab {
  id: string;
  role: UserRole;
  routeKey: keyof typeof routes;
  i18nKey: string;
  icon: string;
  phase: 1 | 2 | 3 | 4;
  stub?: boolean;
  /** A tab that belongs to a feature in src/lib/hidden-features.ts. */
  feature?: Feature;
  /**
   * Why the tab is off the sidebar. It keeps its page, its role check and
   * its URL, and is listed under "More pages" in the console's ? overlay
   * for the same role. Delete the reason to list it again.
   */
  hidden?: string;
}

/** In the sidebar: not hidden and not part of a hidden feature. Its page works by URL either way. */
export function isListed(tab: ConsoleTab): boolean {
  return !tab.hidden && (!tab.feature || !isHidden(tab.feature));
}

export const CONSOLE_TABS: ConsoleTab[] = [
  // Admin (28 — 21 base + 7 entity browsers from PR16)
  { id: 'overview',       role: 'admin',     routeKey: 'console',                 i18nKey: 'console.overview',     icon: 'gauge',       phase: 1 },
  { id: 'users',          role: 'admin',     routeKey: 'consoleUsers',            i18nKey: 'console.users',        icon: 'users',       phase: 2 },
  { id: 'credentials',    role: 'admin',     routeKey: 'consoleCredentials',      i18nKey: 'console.credentials',  icon: 'shield-check',phase: 2, hidden: 'rare: researcher grants; Users grants roles too' },
  { id: 'experts',        role: 'admin',     routeKey: 'consoleExperts',          i18nKey: 'console.experts',      icon: 'award',       phase: 1 },
  { id: 'expert-applications', role: 'admin', routeKey: 'consoleExpertApplications', i18nKey: 'console.expertApplications', icon: 'user-check', phase: 1, hidden: 'same queue as Experts, which reviews through the admin function' },
  { id: 'observations',   role: 'admin',     routeKey: 'consoleObservations',     i18nKey: 'console.observations', icon: 'leaf',        phase: 4 },
  { id: 'api',            role: 'admin',     routeKey: 'consoleApi',              i18nKey: 'console.api',          icon: 'plug',        phase: 3, hidden: 'identifier quotas; Overview alerts on the PlantNet quota and links here' },
  { id: 'sync',           role: 'admin',     routeKey: 'consoleSync',             i18nKey: 'console.sync',         icon: 'refresh',     phase: 3, hidden: 'client sync failures; Overview alerts on them and links here' },
  { id: 'cron',           role: 'admin',     routeKey: 'consoleCron',             i18nKey: 'console.cron',         icon: 'clock',       phase: 3 },
  { id: 'badges',         role: 'admin',     routeKey: 'consoleBadges',           i18nKey: 'console.badges',       icon: 'star',        phase: 4, hidden: 'badge catalogue, rarely edited' },
  { id: 'taxa',           role: 'admin',     routeKey: 'consoleTaxa',             i18nKey: 'console.taxa',         icon: 'tree',        phase: 4, hidden: 'taxon flags, rarely edited' },
  { id: 'karma',          role: 'admin',     routeKey: 'consoleKarma',            i18nKey: 'console.karma',        icon: 'sparkles',    phase: 4, hidden: 'karma rules, rarely edited' },
  { id: 'flags',          role: 'admin',     routeKey: 'consoleFlags',            i18nKey: 'console.flags',        icon: 'flag',        phase: 1 },
  { id: 'audit',          role: 'admin',     routeKey: 'consoleAudit',            i18nKey: 'console.audit',        icon: 'scroll',      phase: 1 },
  { id: 'anomalies',      role: 'admin',     routeKey: 'consoleAnomalies',        i18nKey: 'console.anomalies',    icon: 'alert',       phase: 1 },
  { id: 'forensics',      role: 'admin',     routeKey: 'consoleForensics',        i18nKey: 'console.forensics',    icon: 'search',      phase: 1, hidden: 'per-person exports, for an investigation' },
  { id: 'health',         role: 'admin',     routeKey: 'consoleHealth',           i18nKey: 'console.health',       icon: 'heart-pulse', phase: 1 },
  { id: 'errors',         role: 'admin',     routeKey: 'consoleErrors',           i18nKey: 'console.errors',       icon: 'alert-triangle', phase: 1 },
  { id: 'features',       role: 'admin',     routeKey: 'consoleFeatureFlags',     i18nKey: 'console.features',     icon: 'toggle',      phase: 4 },
  { id: 'proposals',      role: 'admin',     routeKey: 'consoleProposals',        i18nKey: 'console.proposals',    icon: 'gavel',       phase: 1, hidden: 'two-person approvals, unused while that rule is off' },
  { id: 'webhooks',       role: 'admin',     routeKey: 'consoleWebhooks',         i18nKey: 'console.webhooks',     icon: 'plug',        phase: 1, hidden: 'outbound webhooks, set up once; a failing or auto-disabled one shows only here' },
  { id: 'bioblitz',       role: 'admin',     routeKey: 'consoleBioblitz',         i18nKey: 'console.bioblitz',     icon: 'calendar',    phase: 4, feature: 'bioblitz' },
  // Entity browsers (PR16) — admin observability over the 6 entities
  // that previously required an SQL drop to inspect. Read-only; every
  // action button on these tabs deep-links to the existing tab that owns
  // the entity. Performance: server-side paginated, indexed hot-path.
  { id: 'identifications',role: 'admin',     routeKey: 'consoleIdentifications',  i18nKey: 'console.identifications', icon: 'check-circle', phase: 1, hidden: 'raw entity browser' },
  { id: 'notifications',  role: 'admin',     routeKey: 'consoleNotifications',    i18nKey: 'console.notifications',   icon: 'bell',         phase: 1, hidden: 'raw entity browser' },
  { id: 'media',          role: 'admin',     routeKey: 'consoleMedia',            i18nKey: 'console.media',           icon: 'image',        phase: 1, hidden: 'raw entity browser' },
  { id: 'follows',        role: 'admin',     routeKey: 'consoleFollows',          i18nKey: 'console.follows',         icon: 'users',        phase: 1, hidden: 'raw entity browser' },
  { id: 'watchlists',     role: 'admin',     routeKey: 'consoleWatchlists',       i18nKey: 'console.watchlists',      icon: 'eye',          phase: 1, hidden: 'raw entity browser' },
  { id: 'projects',       role: 'admin',     routeKey: 'consoleProjects',         i18nKey: 'console.projects',        icon: 'map',          phase: 1, hidden: 'raw entity browser' },
  { id: 'taxon-changes',  role: 'admin',     routeKey: 'consoleTaxonChanges',     i18nKey: 'console.taxonChanges',    icon: 'history',      phase: 1, hidden: 'raw entity browser' },
  { id: 'feedback',       role: 'admin',     routeKey: 'consoleFeedback',         i18nKey: 'console.feedback',        icon: 'message-circle', phase: 1, hidden: 'in-app feedback, read occasionally' },
  // Moderator (5)
  { id: 'mod-overview',   role: 'moderator', routeKey: 'console',                 i18nKey: 'console.modOverview',   icon: 'gauge',      phase: 3 },
  { id: 'mod-flag-queue', role: 'moderator', routeKey: 'consoleModFlagQueue',     i18nKey: 'console.modFlagQueue',  icon: 'flag',       phase: 3 },
  { id: 'mod-comments',   role: 'moderator', routeKey: 'consoleModComments',      i18nKey: 'console.modComments',   icon: 'message',    phase: 3 },
  { id: 'mod-bans',       role: 'moderator', routeKey: 'consoleModBans',          i18nKey: 'console.modBans',       icon: 'user-x',     phase: 4 },
  { id: 'mod-appeals',    role: 'moderator', routeKey: 'consoleModAppeals',       i18nKey: 'console.modAppeals',    icon: 'gavel',      phase: 4 },
  { id: 'mod-disputes',   role: 'moderator', routeKey: 'consoleModDisputes',      i18nKey: 'console.modDisputes',   icon: 'scale',      phase: 4, hidden: 'empty: no licence disputes' },
  // Expert (5)
  { id: 'exp-overview',   role: 'expert',    routeKey: 'console',                 i18nKey: 'console.expOverview',   icon: 'gauge',      phase: 2 },
  { id: 'exp-validation', role: 'expert',    routeKey: 'consoleExpertValidation', i18nKey: 'console.expValidation', icon: 'check-circle', phase: 2 },
  { id: 'exp-expertise',  role: 'expert',    routeKey: 'consoleExpertExpertise',  i18nKey: 'console.expExpertise',  icon: 'badge-check', phase: 2 },
  { id: 'exp-overrides',  role: 'expert',    routeKey: 'consoleExpertOverrides',  i18nKey: 'console.expOverrides',  icon: 'edit',       phase: 4 },
  { id: 'exp-taxon-notes',role: 'expert',    routeKey: 'consoleExpertTaxonNotes', i18nKey: 'console.expTaxonNotes', icon: 'sticky-note',phase: 4, hidden: 'empty: no taxon notes' },
];

export function tabsForRoles(activeRole: UserRole, allRoles: Set<UserRole>): ConsoleTab[] {
  if (!allRoles.has(activeRole)) return [];
  return CONSOLE_TABS.filter(t => t.role === activeRole);
}

const PILL_ORDER: UserRole[] = ['admin', 'moderator', 'expert'];

export function rolePillsFor(allRoles: Set<UserRole>): UserRole[] {
  return PILL_ORDER.filter(r => allRoles.has(r));
}
