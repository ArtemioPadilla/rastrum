import type { APIRoute } from 'astro';
import apiSource from '../../supabase/functions/api/index.ts?raw';
import { buildOpenApi } from '../../scripts/lib/agent-discovery';
import pkg from '../../package.json';

export const prerender = true;

export const GET: APIRoute = () =>
  new Response(JSON.stringify(buildOpenApi(apiSource, pkg.version), null, 2) + '\n', {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
