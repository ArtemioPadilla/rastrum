/**
 * /functions/v1/export-trail-pdf — Trail field guide HTML export (issue #195).
 *
 * Returns a print-ready HTML page styled as a field guide for a biodiversity trail.
 * The user opens the URL and prints to PDF from the browser (Ctrl/Cmd+P → Save as PDF).
 * No PDF library required — the HTML is styled with print-specific CSS.
 *
 * Route:  GET /functions/v1/export-trail-pdf?trail_id=<uuid>&lang=<en|es>
 *
 * Auth:
 *   - Public trails: no auth required
 *   - Private trails: Bearer JWT required (owner only)
 *
 * Response: text/html with print CSS
 *
 * The actual rendering is handled by the Astro page at
 * /[lang]/explore/trails/[slug]/field-guide.astro for in-app use.
 * This function provides a standalone URL for direct PDF generation
 * (e.g., sharable link, headless Chrome screenshot pipeline).
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { buildFieldGuideHtml } from './field-guide-html.ts';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
};

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: CORS_HEADERS });
  }

  const url = new URL(req.url);
  const trailId = url.searchParams.get('trail_id') ?? '';
  const lang = (url.searchParams.get('lang') ?? 'en') as 'en' | 'es';
  const isEs = lang === 'es';

  if (!trailId) {
    return new Response(
      JSON.stringify({ error: 'trail_id is required' }),
      { status: 400, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
    );
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const supabaseKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';

  // Honour Bearer token if provided
  const authHeader = req.headers.get('Authorization');
  const sb = createClient(supabaseUrl, supabaseKey, {
    global: authHeader ? { headers: { Authorization: authHeader } } : {},
  });

  // Fetch trail
  const { data: trail, error } = await sb
    .from('trails')
    .select('*')
    .eq('id', trailId)
    .single();

  if (error || !trail) {
    return new Response(
      JSON.stringify({ error: 'Trail not found or access denied' }),
      { status: 404, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
    );
  }

  // Fetch waypoint observations (best-effort — no hard dependency)
  const waypoints: Array<{ lat: number; lng: number; name?: string; obs_count?: number }> =
    Array.isArray(trail.waypoints) ? trail.waypoints : [];

  const html = buildFieldGuideHtml(trail, waypoints, isEs);

  return new Response(html, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

serve(withErrorReporting('export-trail-pdf', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
