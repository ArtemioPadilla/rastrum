import { renderCard } from './card';
import { COPY, formatDate, pickLang, type Lang } from './copy';
import { lookupObservation, UUID_RE, type CardData, type LookupResult } from './observation';
import { stripTrailingSlashes } from './url';

export interface ShareEnv {
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  SITE_URL?: string;
}

// Link-preview fetchers. Anything else is treated as a person and
// redirected; an unknown bot then just sees the SPA, which is harmless.
const CRAWLER_RE =
  /facebookexternalhit|facebot|meta-externalagent|twitterbot|whatsapp|linkedinbot|slackbot|slack-imgproxy|telegrambot|discordbot|pinterest|redditbot|applebot|googlebot|google-inspectiontool|bingbot|duckduckbot|yandex|embedly|skypeuripreview|vkshare|mastodon|bluesky|cardyb|iframely|outbrain|quora link preview|tumblr|bitlybot|nuzzel|w3c_validator|signal|viber|line\/|kakaotalk|snapchat|zoominfobot|opengraph/i;

export function isCrawler(userAgent: string | null): boolean {
  return !!userAgent && CRAWLER_RE.test(userAgent);
}

export function escapeHtml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&#39;', '"': '&quot;' })[c]!,
  );
}

function siteUrl(env: ShareEnv): string {
  return stripTrailingSlashes(env.SITE_URL || 'https://rastrum.org');
}

export function sharePageUrl(env: ShareEnv, id: string): string {
  return `${siteUrl(env)}/share/obs/?id=${encodeURIComponent(id)}`;
}

const ROUTE_RE = /^\/o\/([^/]+?)(\.png)?\/?$/;

export function matchShareRoute(pathname: string): { id: string; png: boolean } | null {
  const m = ROUTE_RE.exec(pathname);
  if (!m || !UUID_RE.test(m[1])) return null;
  return { id: m[1].toLowerCase(), png: !!m[2] };
}

export async function handleShare(
  request: Request,
  env: ShareEnv,
  route: { id: string; png: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const lang = pickLang(url, request.headers.get('accept-language'));

  if (route.png) return handleImage(env, route.id, lang, fetchImpl);

  if (!isCrawler(request.headers.get('user-agent'))) {
    return new Response(null, {
      status: 302,
      headers: {
        location: sharePageUrl(env, route.id),
        'cache-control': 'public, max-age=300',
        vary: 'User-Agent',
      },
    });
  }

  const result = await lookupObservation(
    env.SUPABASE_URL,
    env.SUPABASE_PUBLISHABLE_KEY,
    route.id,
    fetchImpl,
  );
  const imageUrl = `${url.origin}/o/${route.id}.png?lang=${lang}`;
  const selfUrl = `${url.origin}/o/${route.id}${lang === 'en' ? '?lang=en' : ''}`;
  const html = renderHtml(env, route.id, result, lang, imageUrl, selfUrl);
  return new Response(html, {
    status: result.kind === 'found' ? 200 : result.kind === 'missing' ? 404 : 503,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': result.kind === 'error' ? 'no-store' : 'public, max-age=300',
      vary: 'User-Agent, Accept-Language',
      'x-content-type-options': 'nosniff',
    },
  });
}

export function renderHtml(
  env: ShareEnv,
  id: string,
  result: LookupResult,
  lang: Lang,
  imageUrl: string,
  selfUrl: string,
): string {
  const c = COPY[lang];
  const data: CardData | null = result.kind === 'found' ? result.data : null;
  const title = data ? `${data.scientificName ?? c.unidentified} — Rastrum` : c.siteTitle;
  const description = data ? c.description(data, formatDate(data.observedAt, lang)) : c.siteDescription;
  const page = sharePageUrl(env, id);
  const e = escapeHtml;
  // og:url is this Worker URL, not the SPA: Facebook re-scrapes og:url as
  // the canonical page, and the SPA carries no per-observation meta.
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)}</title>
<meta name="description" content="${e(description)}">
<meta name="robots" content="noindex">
<link rel="canonical" href="${e(page)}">
<meta property="og:site_name" content="Rastrum">
<meta property="og:type" content="article">
<meta property="og:locale" content="${lang === 'es' ? 'es_MX' : 'en_US'}">
<meta property="og:title" content="${e(title)}">
<meta property="og:description" content="${e(description)}">
<meta property="og:url" content="${e(selfUrl)}">
<meta property="og:image" content="${e(imageUrl)}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${e(title)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${e(title)}">
<meta name="twitter:description" content="${e(description)}">
<meta name="twitter:image" content="${e(imageUrl)}">
</head>
<body>
<p><a href="${e(page)}">${e(c.open)}</a></p>
</body>
</html>
`;
}

interface CacheLike {
  match(req: Request): Promise<Response | undefined>;
  put(req: Request, res: Response): Promise<void>;
}

function edgeCache(): CacheLike | null {
  const c = (globalThis as { caches?: { default?: CacheLike } }).caches;
  return c?.default ?? null;
}

async function handleImage(
  env: ShareEnv,
  id: string,
  lang: Lang,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const cache = edgeCache();
  const cacheKey = new Request(`https://og-card.internal/o/${id}.png?lang=${lang}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }
  const result = await lookupObservation(
    env.SUPABASE_URL,
    env.SUPABASE_PUBLISHABLE_KEY,
    id,
    fetchImpl,
  );
  const png = await renderCard(result.kind === 'found' ? result.data : null, lang);
  // Always a 200 image: a preview with the generic card beats a broken one.
  // Errors are cached briefly so a Supabase blip heals by itself.
  const maxAge = result.kind === 'error' ? 60 : 3600;
  const res = new Response(png, {
    headers: {
      'content-type': 'image/png',
      'cache-control': `public, max-age=${maxAge}`,
      'x-content-type-options': 'nosniff',
    },
  });
  if (cache && result.kind !== 'error') await cache.put(cacheKey, res.clone());
  return res;
}
