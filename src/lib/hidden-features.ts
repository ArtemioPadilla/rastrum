/**
 * Features that stay in the code and the database but are taken out of the
 * product: no menu, drawer, home, profile, console, palette or docs-list
 * entry, and no new sign-ups; their pages still work for someone holding a
 * link, render noindex and stay out of the sitemap. What people already have
 * keeps working (an existing sponsorship stays viewable, pausable and
 * revocable; a person's own key keeps identifying for them).
 *
 * Bringing a feature back is deleting its line from HIDDEN.
 *
 * Only the UI is gated: the Edge Functions and RPCs behind these features
 * are unchanged and still accept a direct call.
 */
export type Feature = 'bioblitz' | 'sponsorPools' | 'thirdPartySponsorship';

export const HIDDEN: ReadonlySet<Feature> = new Set<Feature>([
  'bioblitz', // console Bioblitz tab
  'sponsorPools', // donating to / creating platform pools (/community/donate)
  'thirdPartySponsorship', // AI calls on another person's key: sponsoring others, requests
]);

export function isHidden(feature: Feature): boolean {
  return HIDDEN.has(feature);
}

/** Public pages that exist only for a feature, both languages (trailing slash). */
export const FEATURE_PAGES: Record<Feature, readonly string[]> = {
  bioblitz: [], // its console pages are noindex and out of the sitemap already
  sponsorPools: ['/en/community/donate/', '/es/comunidad/donar/', '/en/docs/sponsor-pools/', '/es/docs/sponsor-pools/'],
  thirdPartySponsorship: ['/en/docs/sponsorships/', '/es/docs/sponsorships/'],
};

/** Pages of the hidden features: noindex, and kept out of the sitemap. */
export function hiddenPages(): Set<string> {
  return new Set([...HIDDEN].flatMap((f) => FEATURE_PAGES[f]));
}

/** robots content for a page of `feature`: noindex while it is hidden. */
export function robotsFor(feature: Feature): string | undefined {
  return isHidden(feature) ? 'noindex,follow' : undefined;
}

/** Docs pages that belong to a feature, by docPages slug. */
const FEATURE_DOCS: Partial<Record<string, Feature>> = {
  'sponsor-pools': 'sponsorPools',
  sponsorships: 'thirdPartySponsorship',
};

/** Whether a docs page is listed in the docs menus and index. */
export function isDocListed(slug: string): boolean {
  const f = FEATURE_DOCS[slug];
  return !f || !isHidden(f);
}
