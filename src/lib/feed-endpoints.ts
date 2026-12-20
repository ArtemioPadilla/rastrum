// Shared bodies of the four prerendered /{en,es}/feed/*.xml endpoints.
import { t } from '../i18n/utils';
import { snapshot } from '../data/species';
import { buildObservationFeed, buildSpeciesFeed, type FeedLabels, type FeedLang } from './atom-feed';
import { latestPublicObservations } from './feed-source';

const HEADERS = { 'Content-Type': 'application/atom+xml; charset=utf-8' };

function labels(lang: FeedLang): FeedLabels {
  return t(lang).feeds as FeedLabels;
}

export async function observationFeedResponse(lang: FeedLang): Promise<Response> {
  const rows = await latestPublicObservations(
    import.meta.env.PUBLIC_SUPABASE_URL as string | undefined,
    import.meta.env.PUBLIC_SUPABASE_ANON_KEY as string | undefined,
  );
  return new Response(buildObservationFeed(rows, lang, labels(lang), new Date().toISOString()), { headers: HEADERS });
}

export function speciesFeedResponse(lang: FeedLang): Response {
  const body = buildSpeciesFeed(snapshot.species, snapshot.generatedAt, lang, labels(lang), new Date().toISOString());
  return new Response(body, { headers: HEADERS });
}
