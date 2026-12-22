/**
 * /functions/v1/export-dwca — Darwin Core Archive (DwC-A) ZIP export.
 *
 * Builds a GBIF-IPT-ready ZIP containing:
 *   • meta.xml      — DwC text guide field mapping
 *   • eml.xml       — GBIF Metadata Profile 1.2 (EML 2.1.1) dataset metadata
 *   • occurrence.txt — Tab-separated DwC core
 *   • multimedia.txt — GBIF Multimedia extension (when ?include_multimedia=1)
 *
 * Auth modes:
 *   • Bearer <user JWT>            — exports the caller's own observations
 *   • Bearer <SERVICE_ROLE_KEY>    — full-corpus export (cron / IPT operator)
 *
 * Query params:
 *   ?since=2025-01-01              — eventDate ≥ this ISO date
 *   ?until=2026-04-25              — eventDate ≤ this ISO date
 *   ?bbox=west,south,east,north    — limit to bounding box
 *   ?quality=research_grade|all    — default research_grade
 *   ?license=CC0-1.0|CC-BY-4.0|CC-BY-NC-4.0 — the loosest dataset licence
 *                                  wanted (default CC0-1.0); the dataset gets the
 *                                  strictest of this and its records' licences
 *   ?include_multimedia=1          — include multimedia extension
 *
 * Records: every observation the site shows the public (synced, not
 * hidden, profile not private, and an obscured one only once it has its
 * public point; never a `full` one), with a primary identification
 * (research grade only unless ?quality=all), read in pages. Each record
 * carries its own licence URI (the observation's, else its observer's
 * default); people are named by username only. A failed query is a 500,
 * never an empty archive. Rules: ./archive.ts and ./occurrence.ts.
 *
 * See docs/gbif-ipt.md for operator deployment notes.
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import JSZip from 'jszip';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { licenceCode } from './occurrence.ts';
import { buildArchive, type SourceMedia, type SourceObservation } from './archive.ts';

// The archive itself (rows, meta.xml, eml.xml) is built by ./archive.ts, the
// same module the Vitest suite runs through src/lib/dwca.ts.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Expose-Headers': 'X-Rastrum-Records, X-Rastrum-Multimedia, X-Rastrum-License',
};

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'GET' && req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: corsHeaders });
  }

  const env = (k: string) => Deno.env.get(k);
  const SUPABASE_URL = env('SUPABASE_URL');
  const ANON_KEY = env('SUPABASE_ANON_KEY');
  const SERVICE_ROLE = env('SUPABASE_SERVICE_ROLE_KEY');
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_ROLE) {
    return new Response('Function not configured', { status: 500, headers: corsHeaders });
  }

  const auth = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!auth) return new Response('Missing Authorization', { status: 401, headers: corsHeaders });

  // Distinguish service-role bearer (full corpus) from user JWT (own rows).
  const isServiceRole = auth === SERVICE_ROLE;
  let userId: string | null = null;

  if (!isServiceRole) {
    const supa = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${auth}` } },
    });
    const { data: { user }, error } = await supa.auth.getUser();
    if (error || !user) return new Response('Invalid token', { status: 401, headers: corsHeaders });
    userId = user.id;
  }

  // Parse query params (GET and POST both accepted; POST body is ignored).
  const url = new URL(req.url);
  const since = url.searchParams.get('since');
  const until = url.searchParams.get('until');
  const bboxRaw = url.searchParams.get('bbox');
  const quality = url.searchParams.get('quality') ?? 'research_grade';
  const requestedLicence = licenceCode(url.searchParams.get('license') ?? 'CC0');
  if (!requestedLicence) {
    return new Response('Invalid license (expected CC0-1.0, CC-BY-4.0 or CC-BY-NC-4.0)', { status: 400, headers: corsHeaders });
  }
  const includeMultimedia = url.searchParams.get('include_multimedia') === '1';

  let bbox: [number, number, number, number] | undefined;
  if (bboxRaw) {
    const parts = bboxRaw.split(',').map(Number);
    if (parts.length !== 4 || parts.some(n => Number.isNaN(n))) {
      return new Response('Invalid bbox (expected west,south,east,north)', { status: 400, headers: corsHeaders });
    }
    bbox = parts as [number, number, number, number];
  }

  // Service role for the reads, so RLS cannot silently drop rows; what is
  // published is decided below, and only public points ever leave.
  const db = createClient(SUPABASE_URL, SERVICE_ROLE);
  const fail = (what: string) => new Response(JSON.stringify({ error: `${what} query failed` }), {
    status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

  // PostgREST caps a response at its max-rows setting, so read in pages.
  const PAGE = 1000;
  const observations: SourceObservation[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = db.from('observations').select(`
      id, observed_at, accuracy_m, obscure_level, location_public, sync_status, hidden,
      state_province, country_code, habitat, establishment_means, vital_status, life_stage,
      license, observer_id,
      taxa:primary_taxon_id(kingdom, scientific_name, taxon_rank),
      identifications!inner(scientific_name, confidence, source, is_primary, is_research_grade,
        validator:validated_by(username, profile_public, profile_privacy)),
      users:observer_id(username, profile_public, profile_privacy, observer_license)
    `)
      .eq('sync_status', 'synced')
      .eq('hidden', false)
      .eq('identifications.is_primary', true);
    if (userId) q = q.eq('observer_id', userId);
    if (since)  q = q.gte('observed_at', since);
    if (until)  q = q.lte('observed_at', until);
    if (quality === 'research_grade') q = q.eq('identifications.is_research_grade', true);
    const { data, error } = await q.order('id').range(from, from + PAGE - 1);
    if (error) {
      console.error('[export-dwca] observations query failed:', error.message);
      return fail('observations');
    }
    const page = (data ?? []) as unknown as SourceObservation[];
    observations.push(...page);
    if (page.length < PAGE) break;
  }

  // Media only for what can be published; the archive drops the rest.
  const media: SourceMedia[] = [];
  if (includeMultimedia && observations.length > 0) {
    const ids = observations.map((o) => o.id);
    const CHUNK = 200;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const { data, error: mediaErr } = await db
        .from('media_files')
        .select('observation_id, url, mime_type, media_type, created_at')
        .in('observation_id', ids.slice(i, i + CHUNK))
        .eq('metadata_redacted', false)
        .is('deleted_at', null);
      if (mediaErr) {
        console.error('[export-dwca] media query failed:', mediaErr.message);
        return fail('media');
      }
      media.push(...((data ?? []) as SourceMedia[]));
    }
  }

  const dateStamp = new Date().toISOString().slice(0, 10);
  const archive = buildArchive({
    observations,
    media,
    requestedLicence,
    packageId: crypto.randomUUID(),
    pubDate: dateStamp,
    bbox,
  });

  const zip = new JSZip();
  for (const f of archive.files) zip.file(f.name, f.content);
  const zipBytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });

  // #806 — per-export audit log: one row for the caller, or, for a
  // full-corpus export, one row per observer with their records in it.
  try {
    const fileSizeBytes = zipBytes.byteLength;
    if (userId) {
      const { error: logErr } = await db.from('dwc_export_log').insert({
        user_id: userId,
        observation_count: archive.records,
        file_size_bytes: fileSizeBytes,
        format: 'dwca',
        triggered_by: 'user',
      });
      if (logErr) console.error(`[export-dwca] dwc_export_log insert failed (${logErr.code ?? 'no code'})`);
    } else if (isServiceRole && archive.observers.size > 0) {
      const logRows = [...archive.observers].map(([oid, count]) => ({
        user_id: oid,
        observation_count: count,
        file_size_bytes: fileSizeBytes,
        format: 'dwca',
        triggered_by: 'api',
      }));
      const BATCH = 100;
      for (let i = 0; i < logRows.length; i += BATCH) {
        const { error: logErr } = await db.from('dwc_export_log').insert(logRows.slice(i, i + BATCH));
        if (logErr) console.error(`[export-dwca] dwc_export_log insert failed (${logErr.code ?? 'no code'})`);
      }
    }
  } catch (_logErr) {
    // Logging failure must never abort the export response.
    console.error('[export-dwca] dwc_export_log insert failed:', _logErr);
  }

  return new Response(zipBytes, {
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="rastrum-dwca-${dateStamp}.zip"`,
      'X-Rastrum-Records': String(archive.records),
      'X-Rastrum-Multimedia': String(archive.multimedia),
      'X-Rastrum-License': archive.datasetLicence,
    },
  });
}

serve(withErrorReporting('export-dwca', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
