/**
 * /functions/v1/export-dwca — Darwin Core Archive (DwC-A) ZIP export.
 *
 * Builds a GBIF-IPT-ready ZIP containing:
 *   • meta.xml      — DwC text guide field mapping
 *   • eml.xml       — EML 2.1.1 dataset metadata (title, creator, license)
 *   • occurrence.txt — Tab-separated DwC core
 *   • multimedia.txt — Audubon Core extension (when ?include_multimedia=1)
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
 *   ?license=CC0-1.0|CC-BY-4.0|… — dataset license, and the fallback for a record
 *                                  with no license of its own (default CC0-1.0)
 *   ?include_multimedia=1          — include multimedia extension
 *
 * Records: every synced, not hidden observation with a primary
 * identification (research grade only unless ?quality=all), read in pages.
 * Each record carries its own license (the observation's, else its
 * observer's default, else ?license=). Coordinates are always the public
 * point (location_public): an obscured observation exports its grid-cell
 * centre with coordinateUncertaintyInMeters, dataGeneralizations and
 * informationWithheld; a `full` one exports none. A failed query is a 500,
 * never an empty archive. Row rules: ./occurrence.ts.
 *
 * See docs/gbif-ipt.md for operator deployment notes.
 */
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import JSZip from 'https://esm.sh/jszip@3.10.1';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { publicCoordinates, rowLicense, licenseUrl, type ObscureLevel } from './occurrence.ts';
import { readPoint } from '../_shared/geo.ts';

// Inline the pure builders. Edge Functions can't import from `src/lib/*`
// directly (the Deno runtime has its own module resolution and the project
// doesn't ship a `--bundle` step today), so we duplicate the small set of
// pure XML/TSV builders needed at request time; keep them in sync with
// src/lib/dwca.ts. The coordinate and license rules for each record live in
// ./occurrence.ts and are tested in tests/unit/export-dwca-occurrence.test.ts.


interface ObservationRow {
  id: string;
  observed_at: string;
  accuracy_m: number | null;
  obscure_level: ObscureLevel;
  state_province: string | null;
  habitat: string | null;
  location_public: unknown;
  license: string | null;
  establishment_means: string | null;
  primary_taxon_id: string | null;
  observer_id: string;
  taxa: { kingdom: string | null; family: string | null; scientific_name: string | null } | null;
  identifications: Array<{
    scientific_name: string;
    confidence: number | null;
    source: string;
    is_primary: boolean;
    is_research_grade: boolean;
  }>;
  users: { display_name: string | null; username: string | null; observer_license: string | null } | null;
}

interface MediaRow {
  id: string;
  observation_id: string;
  url: string;
  mime_type: string | null;
  media_type: 'photo' | 'audio' | 'video';
  created_at: string;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function escapeTsv(v: unknown): string {
  if (v == null) return '';
  // Tabs / newlines / CR are forbidden in tab-separated DwC text files.
  return String(v).replace(/[\t\n\r]/g, ' ');
}

const OCCURRENCE_COLUMNS = [
  'occurrenceID','basisOfRecord','eventDate',
  'decimalLatitude','decimalLongitude','geodeticDatum','coordinateUncertaintyInMeters',
  'scientificName','taxonRank','kingdom',
  'identificationQualifier','identifiedBy','occurrenceStatus',
  'license','rightsHolder','stateProvince','habitat','establishmentMeans',
  'informationWithheld','dataGeneralizations',
] as const;

const OCCURRENCE_TERMS: Record<typeof OCCURRENCE_COLUMNS[number], string> = {
  occurrenceID:                  'http://rs.tdwg.org/dwc/terms/occurrenceID',
  basisOfRecord:                 'http://rs.tdwg.org/dwc/terms/basisOfRecord',
  eventDate:                     'http://rs.tdwg.org/dwc/terms/eventDate',
  decimalLatitude:               'http://rs.tdwg.org/dwc/terms/decimalLatitude',
  decimalLongitude:              'http://rs.tdwg.org/dwc/terms/decimalLongitude',
  geodeticDatum:                 'http://rs.tdwg.org/dwc/terms/geodeticDatum',
  coordinateUncertaintyInMeters: 'http://rs.tdwg.org/dwc/terms/coordinateUncertaintyInMeters',
  scientificName:                'http://rs.tdwg.org/dwc/terms/scientificName',
  taxonRank:                     'http://rs.tdwg.org/dwc/terms/taxonRank',
  kingdom:                       'http://rs.tdwg.org/dwc/terms/kingdom',
  identificationQualifier:       'http://rs.tdwg.org/dwc/terms/identificationQualifier',
  identifiedBy:                  'http://rs.tdwg.org/dwc/terms/identifiedBy',
  occurrenceStatus:              'http://rs.tdwg.org/dwc/terms/occurrenceStatus',
  license:                       'http://purl.org/dc/terms/license',
  rightsHolder:                  'http://purl.org/dc/terms/rightsHolder',
  stateProvince:                 'http://rs.tdwg.org/dwc/terms/stateProvince',
  habitat:                       'http://rs.tdwg.org/dwc/terms/habitat',
  establishmentMeans:            'http://rs.tdwg.org/dwc/terms/establishmentMeans',
  informationWithheld:           'http://rs.tdwg.org/dwc/terms/informationWithheld',
  dataGeneralizations:           'http://rs.tdwg.org/dwc/terms/dataGeneralizations',
};

const MULTIMEDIA_COLUMNS = ['coreId','identifier','type','format','license','rightsHolder','created'] as const;
const MULTIMEDIA_TERMS: Record<Exclude<typeof MULTIMEDIA_COLUMNS[number], 'coreId'>, string> = {
  identifier:   'http://purl.org/dc/terms/identifier',
  type:         'http://purl.org/dc/terms/type',
  format:       'http://purl.org/dc/terms/format',
  license:      'http://purl.org/dc/terms/license',
  rightsHolder: 'http://purl.org/dc/terms/rightsHolder',
  created:      'http://purl.org/dc/terms/created',
};

function buildMetaXml(includeMultimedia: boolean): string {
  const occFields = OCCURRENCE_COLUMNS.map((c, i) =>
    i === 0 ? `    <id index="0"/>` : `    <field index="${i}" term="${OCCURRENCE_TERMS[c]}"/>`
  ).join('\n');

  const multimedia = includeMultimedia ? `
  <extension encoding="UTF-8" fieldsTerminatedBy="\\t" linesTerminatedBy="\\n"
             fieldsEnclosedBy="" ignoreHeaderLines="1"
             rowType="http://rs.gbif.org/terms/1.0/Multimedia">
    <files><location>multimedia.txt</location></files>
    <coreid index="0"/>
${MULTIMEDIA_COLUMNS.slice(1).map((c, i) => `    <field index="${i + 1}" term="${MULTIMEDIA_TERMS[c as keyof typeof MULTIMEDIA_TERMS]}"/>`).join('\n')}
  </extension>` : '';

  return `<?xml version="1.0" encoding="utf-8"?>
<archive xmlns="http://rs.tdwg.org/dwc/text/" metadata="eml.xml">
  <core encoding="UTF-8" fieldsTerminatedBy="\\t" linesTerminatedBy="\\n"
        fieldsEnclosedBy="" ignoreHeaderLines="1"
        rowType="http://rs.tdwg.org/dwc/terms/Occurrence">
    <files><location>occurrence.txt</location></files>
${occFields}
  </core>${multimedia}
</archive>
`;
}

function licenseLabel(license: string): string {
  switch (license) {
    case 'CC0-1.0': case 'CC0':       return 'Creative Commons CC0 1.0 Universal Public Domain Dedication';
    case 'CC-BY-4.0': case 'CC BY 4.0':     return 'Creative Commons Attribution 4.0 International';
    case 'CC-BY-NC-4.0': case 'CC BY-NC 4.0': return 'Creative Commons Attribution-NonCommercial 4.0 International';
    default: return license;
  }
}

function buildEmlXml(opts: {
  packageId: string;
  title: string;
  abstract: string;
  license: string;
  bbox?: [number, number, number, number];
  temporalRange?: { start: string; end: string };
}): string {
  const pubDate = new Date().toISOString().slice(0, 10);
  const geo = opts.bbox ? `
      <geographicCoverage>
        <geographicDescription>Bounding box ${opts.bbox.join(',')}</geographicDescription>
        <boundingCoordinates>
          <westBoundingCoordinate>${opts.bbox[0]}</westBoundingCoordinate>
          <eastBoundingCoordinate>${opts.bbox[2]}</eastBoundingCoordinate>
          <northBoundingCoordinate>${opts.bbox[3]}</northBoundingCoordinate>
          <southBoundingCoordinate>${opts.bbox[1]}</southBoundingCoordinate>
        </boundingCoordinates>
      </geographicCoverage>` : '';
  const temporal = opts.temporalRange ? `
      <temporalCoverage>
        <rangeOfDates>
          <beginDate><calendarDate>${escapeXml(opts.temporalRange.start.slice(0, 10))}</calendarDate></beginDate>
          <endDate><calendarDate>${escapeXml(opts.temporalRange.end.slice(0, 10))}</calendarDate></endDate>
        </rangeOfDates>
      </temporalCoverage>` : '';
  const coverage = (geo || temporal) ? `\n    <coverage>${geo}${temporal}\n    </coverage>` : '';

  return `<?xml version="1.0" encoding="utf-8"?>
<eml:eml xmlns:eml="https://eml.ecoinformatics.org/eml-2.1.1"
         xmlns:dc="http://purl.org/dc/terms/"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="https://eml.ecoinformatics.org/eml-2.1.1 https://rs.gbif.org/schema/eml-gbif-profile/1.2/eml.xsd"
         packageId="${escapeXml(opts.packageId)}" system="rastrum"
         scope="system" xml:lang="en">
  <dataset>
    <title xml:lang="en">${escapeXml(opts.title)}</title>
    <creator>
      <organizationName>Rastrum</organizationName>
      <individualName><surName>Rastrum Operator</surName></individualName>
      <electronicMailAddress>data@rastrum.org</electronicMailAddress>
    </creator>
    <pubDate>${pubDate}</pubDate>
    <language>en</language>
    <abstract><para>${escapeXml(opts.abstract)}</para></abstract>
    <intellectualRights>
      <para>This dataset is licensed under <ulink url="${escapeXml(licenseUrl(opts.license))}"><citetitle>${escapeXml(licenseLabel(opts.license))}</citetitle></ulink>.</para>
    </intellectualRights>${coverage}
    <contact>
      <organizationName>Rastrum</organizationName>
      <individualName><surName>Rastrum Operator</surName></individualName>
      <electronicMailAddress>data@rastrum.org</electronicMailAddress>
    </contact>
  </dataset>
</eml:eml>
`;
}

function buildOccurrenceTsv(rows: Record<typeof OCCURRENCE_COLUMNS[number], unknown>[]): string {
  const header = OCCURRENCE_COLUMNS.join('\t');
  const lines = rows.map(r => OCCURRENCE_COLUMNS.map(c => escapeTsv(r[c])).join('\t'));
  return [header, ...lines].join('\n') + '\n';
}

function buildMultimediaTsv(rows: Record<typeof MULTIMEDIA_COLUMNS[number], unknown>[]): string {
  const header = MULTIMEDIA_COLUMNS.join('\t');
  const lines = rows.map(r => MULTIMEDIA_COLUMNS.map(c => escapeTsv(r[c])).join('\t'));
  return [header, ...lines].join('\n') + '\n';
}

function formatIdentifiedBy(source: string | null): string {
  switch (source) {
    case 'plantnet':     return 'PlantNet AI v2';
    case 'claude_haiku': return 'Rastrum AI (Claude Haiku 4.5)';
    case 'claude_sonnet':return 'Rastrum AI (Claude Sonnet)';
    case 'onnx_offline': return 'Rastrum AI (on-device)';
    case 'human':        return 'Observer';
    default:             return 'Unknown';
  }
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
  const license = url.searchParams.get('license') ?? 'CC0-1.0';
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
  const observations: ObservationRow[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = db.from('observations').select(`
      id, observed_at, accuracy_m, obscure_level, state_province, habitat, establishment_means,
      location_public, license, primary_taxon_id, observer_id,
      taxa:primary_taxon_id(kingdom, family, scientific_name),
      identifications!inner(scientific_name, confidence, source, is_primary, is_research_grade),
      users:observer_id(display_name, username, observer_license)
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
    const page = (data ?? []) as unknown as ObservationRow[];
    observations.push(...page);
    if (page.length < PAGE) break;
  }

  // bbox filter on the public point (what the archive publishes).
  const inBbox = (lat: number, lng: number) =>
    !bbox || (lng >= bbox[0] && lat >= bbox[1] && lng <= bbox[2] && lat <= bbox[3]);

  const dwcRows: Record<typeof OCCURRENCE_COLUMNS[number], unknown>[] = [];
  const occurrenceIds: string[] = [];
  const licenseById = new Map<string, string>();

  for (const o of observations) {
    if (bbox) {
      const pt = readPoint(o.location_public);
      if (!pt || !inBbox(pt.lat, pt.lng)) continue;
    }
    const coords = publicCoordinates(o.location_public, o.obscure_level, o.accuracy_m);
    const id0 = o.identifications.find(i => i.is_primary) ?? o.identifications[0];
    const qualifier = id0?.confidence != null && id0.confidence < 0.7 ? 'cf.' : '';
    const recordLicense = licenseUrl(rowLicense(o.license, o.users?.observer_license, license));
    licenseById.set(o.id, recordLicense);

    dwcRows.push({
      occurrenceID: o.id,
      basisOfRecord: 'HumanObservation',
      eventDate: o.observed_at,
      decimalLatitude: coords.decimalLatitude,
      decimalLongitude: coords.decimalLongitude,
      geodeticDatum: coords.decimalLatitude === '' ? '' : 'WGS84',
      coordinateUncertaintyInMeters: coords.coordinateUncertaintyInMeters,
      scientificName: id0?.scientific_name ?? o.taxa?.scientific_name ?? '',
      taxonRank: 'species',
      kingdom: o.taxa?.kingdom ?? '',
      identificationQualifier: qualifier,
      identifiedBy: formatIdentifiedBy(id0?.source ?? null),
      occurrenceStatus: 'present',
      license: recordLicense,
      rightsHolder: o.users?.display_name || o.users?.username || '',
      stateProvince: o.state_province ?? '',
      habitat: o.habitat?.replace(/_/g, ' ') ?? '',
      establishmentMeans: o.establishment_means ?? 'wild',
      informationWithheld: coords.informationWithheld,
      dataGeneralizations: coords.dataGeneralizations,
    });
    occurrenceIds.push(o.id);
  }

  // Multimedia (optional), under each record's own license.
  const multimediaRows: Record<typeof MULTIMEDIA_COLUMNS[number], unknown>[] = [];
  if (includeMultimedia && occurrenceIds.length > 0) {
    const CHUNK = 200;
    for (let i = 0; i < occurrenceIds.length; i += CHUNK) {
      const { data: media, error: mediaErr } = await db
        .from('media_files')
        .select('id, observation_id, url, mime_type, media_type, created_at')
        .in('observation_id', occurrenceIds.slice(i, i + CHUNK))
        .eq('metadata_redacted', false)
        .is('deleted_at', null);
      if (mediaErr) {
        console.error('[export-dwca] media query failed:', mediaErr.message);
        return fail('media');
      }
      for (const m of (media ?? []) as MediaRow[]) {
        multimediaRows.push({
          coreId: m.observation_id,
          identifier: m.url,
          type: m.media_type === 'photo' ? 'StillImage' : m.media_type === 'audio' ? 'Sound' : 'MovingImage',
          format: m.mime_type ?? '',
          license: licenseById.get(m.observation_id) ?? licenseUrl(license),
          rightsHolder: '',
          created: m.created_at,
        });
      }
    }
  }

  // Compose the archive.
  const dateStamp = new Date().toISOString().slice(0, 10);
  const packageId = crypto.randomUUID();
  const eml = buildEmlXml({
    packageId,
    title: `Rastrum biodiversity observations (${dateStamp})`,
    abstract: 'Citizen-science biodiversity observations collected via the Rastrum PWA. Each record was identified by either a human observer, an AI vision model (PlantNet, Claude), or both, with sensitive-species locations obscured per the publisher\'s data policy. License applies to the entire dataset; per-record license metadata is provided in the license/rightsHolder columns.',
    license,
    bbox,
    temporalRange: since && until ? { start: since, end: until } : undefined,
  });
  const meta = buildMetaXml(multimediaRows.length > 0);
  const occurrenceTsv = buildOccurrenceTsv(dwcRows);

  const zip = new JSZip();
  zip.file('meta.xml', meta);
  zip.file('eml.xml', eml);
  zip.file('occurrence.txt', occurrenceTsv);
  if (multimediaRows.length > 0) {
    zip.file('multimedia.txt', buildMultimediaTsv(multimediaRows));
  }

  const zipBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });

  // #806 — insert per-export audit log row(s).
  // For user-JWT exports: one row for the authenticated user.
  // For service-role exports: one row per unique observer in the archive.
  try {
    const fileSizeBytes = zipBytes.byteLength;
    if (userId) {
      // Single-user export
      await db.from('dwc_export_log').insert({
        user_id: userId,
        observation_count: dwcRows.length,
        file_size_bytes: fileSizeBytes,
        format: 'dwca',
        triggered_by: 'user',
      });
    } else if (isServiceRole && observations.length > 0) {
      // Full-corpus export: collect unique observer_ids and insert one row each.
      const observerSet = new Set<string>(observations.map(o => o.observer_id));
      // Approximate per-observer count (total records / unique observers).
      const avgCount = Math.ceil(dwcRows.length / observerSet.size);
      const logRows = Array.from(observerSet).map(oid => ({
        user_id: oid,
        observation_count: avgCount,
        file_size_bytes: fileSizeBytes,
        format: 'dwca',
        triggered_by: 'api',
      }));
      // Insert in batches to avoid hitting PostgREST body-size limits.
      const BATCH = 100;
      for (let i = 0; i < logRows.length; i += BATCH) {
        await db.from('dwc_export_log').insert(logRows.slice(i, i + BATCH));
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
      'X-Rastrum-Records': String(dwcRows.length),
      'X-Rastrum-Multimedia': String(multimediaRows.length),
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
