import type { APIRoute } from 'astro';
import apiSource from '../../supabase/functions/api/index.ts?raw';
import mcpSource from '../../supabase/functions/mcp/index.ts?raw';
import { buildLlmsTxt } from '../../scripts/lib/agent-discovery';
import { snapshot } from '../data/species';

export const prerender = true;

export const GET: APIRoute = () =>
  new Response(buildLlmsTxt(apiSource, mcpSource, snapshot.species.length), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
