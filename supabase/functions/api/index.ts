/**
 * /functions/v1/api/* — REST API authenticated via personal API tokens (rst_xxxx).
 *
 * POST /api/observe       → submit observation (scope: observe)
 * POST /api/identify      → photo ID cascade (scope: identify)
 * POST /api/upload-url    → presigned R2 PUT URL for batch CLI (scope: observe)
 * GET  /api/observations  → list own observations (scope: observe)
 * GET  /api/export        → export Darwin Core CSV (scope: export)
 *
 * See docs/specs/modules/14-user-api-tokens.md
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { r2Client } from '../_shared/r2-client.ts';
import { touchTokenLastUsed } from '../_shared/token-usage.ts';
import { lookupTaxonId } from '../_shared/taxon-lookup.ts';
import { requestedLevelFor } from '../_shared/location-precision.ts';
import { allowedContentType, checkSize } from '../_shared/upload-rules.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** The user_api_tokens columns verifyToken reads. */
interface TokenRow {
  id: string;
  user_id: string;
  scopes: string[] | null;
  expires_at: string | null;
}

async function verifyToken(
  token: string,
  requiredScope: string,
  supabase: SupabaseClient
): Promise<{ user_id: string; scopes: string[] } | null> {
  const hash = await sha256(token);

  const { data, error } = await supabase
    .from('user_api_tokens')
    .select('id, user_id, scopes, expires_at')
    .eq('token_hash', hash)
    .is('revoked_at', null)
    .maybeSingle<TokenRow>();

  if (error || !data) return null;
  if (data.expires_at && new Date(data.expires_at) < new Date()) return null;
  if (!Array.isArray(data.scopes) || !data.scopes.includes(requiredScope)) return null;

  // Not awaited: the response does not wait on it (see _shared/token-usage.ts).
  void touchTokenLastUsed(supabase, String(data.id), 'api');

  return { user_id: data.user_id, scopes: data.scopes };
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  );

  const token = req.headers.get('Authorization')?.replace('Bearer ', '');
  if (!token?.startsWith('rst_')) {
    return json({ error: 'Missing or invalid API token. Use: Authorization: Bearer rst_...' }, 401);
  }

  const url = new URL(req.url);
  const path = url.pathname.split('/api/')[1] ?? '';

  // ── POST /api/observe ────────────────────────────────────────────────────
  if (req.method === 'POST' && path === 'observe') {
    const auth = await verifyToken(token, 'observe', supabase);
    if (!auth) return json({ error: 'Unauthorized or insufficient scope' }, 401);

    const body = await req.json().catch(() => null);
    if (!body) return json({ error: 'Invalid JSON body' }, 400);

    const { lat, lng, observed_at, notes, photo_url, habitat, evidence_type = 'direct_sighting',
            camera_station_id, project_slug } = body;
    if (lat == null || lng == null) return json({ error: 'lat and lng are required' }, 400);
    // Public precision: 'approx' (about 1 km) or 'exact'; unset = the observer's profile default.
    const precision = requestedLevelFor(body.location_precision);
    if (precision.error) return json({ error: precision.error }, 400);

    // M31 v1.1 (#156): resolve a camera station explicitly by UUID,
    // or by (project_slug, station_key) — the second form is what the
    // CLI uses so the importer doesn't need to know the UUIDs ahead
    // of time. RLS gates the lookup; if the caller can't see the
    // station, we silently drop the assignment instead of leaking the
    // existence of a private station.
    let resolvedStationId: string | null = null;
    // A station id that is not a uuid matches no station (as before).
    if (typeof camera_station_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(camera_station_id)) {
      const { data: stationRow, error: stationErr } = await supabase
        .from('camera_stations')
        .select('id')
        .eq('id', camera_station_id)
        .maybeSingle();
      // A failed lookup is not "no such station": the observation would lose it.
      if (stationErr) return json({ error: 'station_lookup_failed' }, 500);
      resolvedStationId = (stationRow as { id?: string } | null)?.id ?? null;
    } else if (typeof project_slug === 'string' && typeof body.station_key === 'string') {
      const { data: stationRow, error: stationErr } = await supabase
        .from('camera_stations')
        .select('id, project_id, projects!inner(slug)')
        .eq('station_key', body.station_key)
        .eq('projects.slug', project_slug)
        .maybeSingle();
      if (stationErr) return json({ error: 'station_lookup_failed' }, 500);
      resolvedStationId = (stationRow as { id?: string } | null)?.id ?? null;
    }

    // observations table has no scientific_name — insert bare observation,
    // then create an identification row if a name was supplied. The
    // taxon goes in with the row so its location level applies from the
    // first write; if the lookup fails, nothing is written.
    let primaryTaxonId: string | null;
    try {
      primaryTaxonId = await lookupTaxonId(supabase, body.scientific_name);
    } catch (e) {
      return json({ error: (e as Error).message }, 503);
    }
    const { data: obs, error: obsErr } = await supabase
      .from('observations')
      .insert({
        observer_id: auth.user_id,
        // PostGIS geography: SRID=4326;POINT(lng lat)
        location: `SRID=4326;POINT(${lng} ${lat})`,
        observed_at: observed_at ?? new Date().toISOString(),
        notes,
        habitat,
        evidence_type,
        camera_station_id: resolvedStationId,
        app_version: 'api/v1',
        sync_status: 'synced',
        ...(precision.level ? { obscure_level_requested: precision.level } : {}),
        ...(primaryTaxonId ? { primary_taxon_id: primaryTaxonId } : {}),
      })
      .select('id, observed_at, created_at, camera_station_id')
      .single();

    if (obsErr) return json({ error: obsErr.message }, 500);

    // The observation row is already committed at this point, so failures
    // attaching the identification / photo are surfaced as warnings on the
    // 201 (failing the whole request would strand a half-created record).
    const warnings: string[] = [];

    // Attach identification if scientific_name provided
    if (body.scientific_name && obs?.id) {
      // identifications has no identifier column: the identifier is the
      // observation's observer (the token's user, set above).
      const { error: idErr } = await supabase.from('identifications').insert({
        observation_id: obs.id,
        scientific_name: body.scientific_name,
        source: 'human',
        confidence: 1.0,
      });
      if (idErr) {
        console.warn('[api] identification insert failed', idErr.message);
        warnings.push(`identification not saved: ${idErr.message}`);
      }
    }

    // Attach photo if provided
    if (photo_url && obs?.id) {
      const { error: mediaErr } = await supabase.from('media_files').insert({
        observation_id: obs.id,
        url: photo_url,
        media_type: 'photo',
        is_primary: true,
      });
      if (mediaErr) {
        console.warn('[api] media insert failed', mediaErr.message);
        warnings.push(`photo not attached: ${mediaErr.message}`);
      }
    }

    return json(warnings.length > 0 ? { ...obs, warnings } : obs, 201);
  }

  // ── POST /api/identify ───────────────────────────────────────────────────
  if (req.method === 'POST' && path === 'identify') {
    const auth = await verifyToken(token, 'identify', supabase);
    if (!auth) return json({ error: 'Unauthorized or insufficient scope' }, 401);

    const body = await req.json().catch(() => null);
    if (!body?.image_url) return json({ error: 'image_url is required' }, 400);

    const identifyRes = await fetch(
      `${Deno.env.get('SUPABASE_URL')}/functions/v1/identify`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          image_url: body.image_url,
          observation_id: body.observation_id ?? 'cascade-only',
          location: body.lat != null ? { lat: body.lat, lng: body.lng } : undefined,
          user_hint: body.user_hint,
          // identify writes onto observation_id only if this token's user
          // owns it (identify/write-auth.ts).
          actor_user_id: auth.user_id,
        }),
      }
    );

    const result = await identifyRes.json();
    // #591: opt-in cascade_attempts. Default response stays small (winner
    // only); pass ?include_trace=true for the full per-provider trace.
    const includeTrace = url.searchParams.get('include_trace') === 'true';
    if (!includeTrace && result && typeof result === 'object') {
      delete (result as Record<string, unknown>).cascade_attempts;
    }
    return json(result, identifyRes.status);
  }

  // ── POST /api/upload-url ──────────────────────────────────────────────────
  // Issues a 5-minute presigned R2 PUT URL for the batch CLI (issue #110).
  // The mobile UI uses /functions/v1/get-upload-url with a Supabase JWT;
  // the CLI uses an `rst_` token, which that endpoint doesn't accept,
  // so this is the token-friendly twin.
  if (req.method === 'POST' && path === 'upload-url') {
    const auth = await verifyToken(token, 'observe', supabase);
    if (!auth) return json({ error: 'Unauthorized or insufficient scope' }, 401);

    const body = await req.json().catch(() => null);
    if (!body) return json({ error: 'Invalid JSON body' }, 400);
    const ext = String(body.ext ?? 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!['jpg','jpeg','png','heic','webp'].includes(ext)) {
      return json({ error: 'ext must be jpg|jpeg|png|heic|webp' }, 400);
    }
    const contentType = String(body.content_type ?? `image/${ext === 'jpg' ? 'jpeg' : ext}`);
    // Photos only on this route (ext above), signed with the size when the
    // client sends one (see _shared/upload-rules.ts).
    const baseType = allowedContentType('observation', contentType);
    if (!baseType || !baseType.startsWith('image/')) {
      return json({ error: 'content_type must be an image type (image/jpeg, image/png, image/heic, image/webp)' }, 415);
    }
    const sized = checkSize('observation', baseType, body.size);
    if (!sized.ok) {
      return json({ error: sized.reason === 'too_large' ? 'file too large' : 'size must be a positive integer (bytes)' }, sized.reason === 'too_large' ? 413 : 400);
    }
    const accountId = Deno.env.get('CF_ACCOUNT_ID');
    const bucket    = Deno.env.get('R2_BUCKET_NAME');
    const accessKey = Deno.env.get('R2_ACCESS_KEY_ID');
    const secretKey = Deno.env.get('R2_SECRET_ACCESS_KEY');
    const publicUrl = Deno.env.get('R2_PUBLIC_URL');
    if (!accountId || !bucket || !accessKey || !secretKey || !publicUrl) {
      return json({ error: 'R2 not configured' }, 500);
    }
    // observations/<observer-uuid>/<random>.<ext> — the same prefix
    // get-upload-url uses, so RLS / cleanup tooling sees one shape.
    const blobId = crypto.randomUUID();
    const key = `observations/${auth.user_id}/${blobId}.${ext}`;
    const s3 = r2Client(`https://${accountId}.r2.cloudflarestorage.com`, { accessKeyId: accessKey, secretAccessKey: secretKey });
    const command = new PutObjectCommand({
      Bucket: bucket, Key: key, ContentType: contentType,
      ...(sized.size !== null ? { ContentLength: sized.size } : {}),
    });
    // content-type (and content-length when sized) are signed: the PUT must send them.
    const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 300, signableHeaders: new Set(['content-type']) });
    const publicHref = `${publicUrl.replace(/\/$/, '')}/${key}`;
    return json({ key, upload_url: uploadUrl, public_url: publicHref, content_type: contentType }, 201);
  }

  // ── GET /api/observations ────────────────────────────────────────────────
  if (req.method === 'GET' && path === 'observations') {
    const auth = await verifyToken(token, 'observe', supabase);
    if (!auth) return json({ error: 'Unauthorized or insufficient scope' }, 401);

    const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '20'), 100);
    const offset = parseInt(url.searchParams.get('offset') ?? '0');
    const from = url.searchParams.get('from');

    let q = supabase
      .from('observations')
      .select(`
        id, observed_at, notes, habitat, evidence_type, created_at,
        media_files(url, is_primary),
        identifications(scientific_name, confidence, source)
      `)
      .eq('observer_id', auth.user_id)
      .order('observed_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (from) q = q.gte('observed_at', from);

    const { data, error } = await q;
    if (error) return json({ error: error.message }, 500);
    return json(data ?? []);
  }

  // ── GET /api/export ──────────────────────────────────────────────────────
  if (req.method === 'GET' && path === 'export') {
    const auth = await verifyToken(token, 'export', supabase);
    if (!auth) return json({ error: 'Unauthorized or insufficient scope' }, 401);

    const format = url.searchParams.get('format') ?? 'darwin_core';

    const { data, error } = await supabase
      .from('observations')
      .select(`
        id, observed_at, notes, habitat, location,
        identifications(scientific_name, confidence, source)
      `)
      .eq('observer_id', auth.user_id)
      .order('observed_at', { ascending: false });

    if (error) return json({ error: error.message }, 500);

    if (format === 'darwin_core') {
      const header = [
        'occurrenceID', 'scientificName', 'eventDate',
        'decimalLatitude', 'decimalLongitude',
        'habitat', 'occurrenceRemarks', 'basisOfRecord', 'identificationSource',
      ].join(',');

      const rows = (data ?? []).map(row => {
        // PostGIS geography → lat/lng
        const match = (row.location as string)
          ?.match(/POINT\(([^ ]+)\s+([^)]+)\)/);
        const lng = match ? match[1] : '';
        const lat = match ? match[2] : '';
        // Primary identification (highest confidence)
        const ids = Array.isArray(row.identifications) ? row.identifications : [];
        const primary = ids.sort((a: {confidence: number}, b: {confidence: number}) =>
          (b.confidence ?? 0) - (a.confidence ?? 0))[0];
        return [
          row.id,
          `"${(primary?.scientific_name ?? '').replace(/"/g, '""')}"`,
          row.observed_at,
          lat,
          lng,
          row.habitat ?? '',
          `"${(row.notes ?? '').replace(/"/g, '""')}"`,
          'HumanObservation',
          primary?.source ?? '',
        ].join(',');
      });

      const csv = [header, ...rows].join('\n');
      return new Response(csv, {
        headers: {
          ...corsHeaders,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="rastrum-observations-dwc.csv"',
        },
      });
    }

    return json({ error: `Unsupported format: ${format}` }, 400);
  }

  return json({ error: 'Not found' }, 404);
  } catch (e) {
    console.error('[api] unhandled error', e);
    return json({ error: 'internal_error', detail: (e as Error).message }, 500);
  }
}

Deno.serve(withErrorReporting('api', handler));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
