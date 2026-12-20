import { handleShare, matchShareRoute } from './share';

export interface Env {
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  SITE_URL?: string;
  BUILD_SHA?: string;
}

const SERVICE = 'rastrum-og-card';

export async function handleFetch(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  const url = new URL(request.url);

  if (url.pathname === '/health') {
    const body = { service: SERVICE, build_sha: env.BUILD_SHA ?? null };
    return new Response(JSON.stringify(body, null, 2), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  const route = matchShareRoute(url.pathname);
  if (route) return handleShare(request, env, route, fetchImpl);

  if (url.pathname === '/' || url.pathname === '') {
    return Response.redirect(`${(env.SITE_URL || 'https://rastrum.org').replace(/\/+$/, '')}/`, 302);
  }
  return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleFetch(request, env);
  },
};
