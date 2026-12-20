// Build-time generation of /openapi.json and /llms.txt (audit 2026-12-19 R7).
//
// Routes are read from the `api` Edge Function source, not hand-listed: a
// route added to or removed from supabase/functions/api/index.ts without a
// matching entry in API_DOCS below fails the build, so the published spec
// can only describe what exists.

export interface ApiRoute {
  method: 'GET' | 'POST';
  path: string;
  scope: string;
}

export const API_BASE = 'https://reppvlqejgoqvitturxp.supabase.co/functions/v1/api';
export const MCP_URL = 'https://reppvlqejgoqvitturxp.supabase.co/functions/v1/mcp';
const SITE = 'https://rastrum.org';

/** `if (req.method === 'POST' && path === 'observe') { … verifyToken(token, 'observe' …` */
export function extractApiRoutes(source: string): ApiRoute[] {
  const routes: ApiRoute[] = [];
  const re = /req\.method === '(GET|POST)' && path === '([a-z0-9-]+)'\)\s*\{[\s\S]*?verifyToken\(token, '([a-z]+)'/g;
  for (const m of source.matchAll(re)) {
    routes.push({ method: m[1] as ApiRoute['method'], path: m[2], scope: m[3] });
  }
  return routes;
}

/**
 * MCP tool names, scopes and descriptions from supabase/functions/mcp/index.ts.
 * Throws when the count of parsed tools differs from the count of `handler`s
 * in the TOOLS array, so a tool the pattern cannot read is never dropped silently.
 */
export function extractMcpTools(source: string): { name: string; scope: string; description: string }[] {
  const start = source.indexOf('const TOOLS: Tool[] = [');
  const end = source.indexOf('\n];', start);
  if (start < 0 || end < 0) throw new Error('[agent-discovery] TOOLS array not found in mcp/index.ts');
  const block = source.slice(start, end);
  const str = String.raw`'((?:[^'\\]|\\.)*)'`;
  const re = new RegExp(String.raw`\{\s*name: '([a-z_]+)',\s*description:\s*((?:${str}\s*\+?\s*)+),\s*scope: '([a-z]+)'`, 'g');
  const out: { name: string; scope: string; description: string }[] = [];
  for (const m of block.matchAll(re)) {
    const description = [...m[2].matchAll(new RegExp(str, 'g'))].map((p) => p[1].replace(/\\(.)/g, '$1')).join('');
    out.push({ name: m[1], scope: m[m.length - 1], description });
  }
  const handlers = (block.match(/\bhandler\(/g) ?? []).length;
  if (out.length !== handlers) {
    throw new Error(`[agent-discovery] parsed ${out.length} MCP tools but TOOLS has ${handlers} handlers`);
  }
  return out;
}

type Json = Record<string, unknown>;

interface RouteDoc {
  summary: string;
  description?: string;
  parameters?: Json[];
  requestBody?: Json;
  responses: Json;
}

const err = (description: string): Json => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});

const COMMON_ERRORS: Json = {
  '401': err('Missing or invalid `rst_` token, or the token lacks the scope.'),
  '500': err('Server error.'),
};

const API_DOCS: Record<string, RouteDoc> = {
  'POST observe': {
    summary: 'Submit an observation',
    description:
      'Creates an observation owned by the token holder. Optionally attaches a human identification ' +
      '(`scientific_name`) and a primary photo (`photo_url`, e.g. the `public_url` from /upload-url). ' +
      'If those attachments fail, the observation is still created and the 201 carries `warnings`.',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: {
              lat: { type: 'number' },
              lng: { type: 'number' },
              observed_at: { type: 'string', format: 'date-time', description: 'Defaults to now.' },
              scientific_name: { type: 'string' },
              notes: { type: 'string' },
              habitat: { type: 'string' },
              evidence_type: { type: 'string', default: 'direct_sighting' },
              photo_url: { type: 'string', format: 'uri' },
              camera_station_id: { type: 'string', format: 'uuid' },
              project_slug: { type: 'string', description: 'With `station_key`, resolves a camera station.' },
              station_key: { type: 'string' },
            },
          },
        },
      },
    },
    responses: {
      '201': {
        description: 'Observation created.',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                observed_at: { type: 'string', format: 'date-time' },
                created_at: { type: 'string', format: 'date-time' },
                camera_station_id: { type: ['string', 'null'] },
                warnings: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      '400': err('Invalid JSON body, or `lat`/`lng` missing.'),
      ...COMMON_ERRORS,
    },
  },
  'POST identify': {
    summary: 'Identify the species in a photo',
    description:
      'Runs the identification cascade on a public image URL and returns the winning candidate. ' +
      'Pass `include_trace=true` for the per-provider attempts.',
    parameters: [
      { name: 'include_trace', in: 'query', schema: { type: 'boolean', default: false } },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['image_url'],
            properties: {
              image_url: { type: 'string', format: 'uri' },
              lat: { type: 'number' },
              lng: { type: 'number' },
              user_hint: { type: 'string', description: "Free-text hint such as 'this is a moth'." },
              observation_id: { type: 'string' },
            },
          },
        },
      },
    },
    responses: {
      '200': { description: 'Identification result.', content: { 'application/json': { schema: { type: 'object' } } } },
      '400': err('`image_url` missing.'),
      ...COMMON_ERRORS,
    },
  },
  'POST upload-url': {
    summary: 'Get a presigned photo upload URL',
    description: 'Returns a presigned PUT URL valid for 5 minutes, and the public URL the photo will have.',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              ext: { type: 'string', enum: ['jpg', 'jpeg', 'png', 'heic', 'webp'], default: 'jpg' },
              content_type: { type: 'string' },
            },
          },
        },
      },
    },
    responses: {
      '201': {
        description: 'Presigned URL issued.',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                upload_url: { type: 'string', format: 'uri' },
                public_url: { type: 'string', format: 'uri' },
                content_type: { type: 'string' },
              },
            },
          },
        },
      },
      '400': err('Invalid JSON body or unsupported `ext`.'),
      ...COMMON_ERRORS,
    },
  },
  'GET observations': {
    summary: "List the token holder's observations",
    parameters: [
      { name: 'limit', in: 'query', schema: { type: 'integer', default: 20, maximum: 100 } },
      { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
      { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Only observations on or after this time.' },
    ],
    responses: {
      '200': {
        description: 'Observations, newest first, with media and identifications.',
        content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } },
      },
      ...COMMON_ERRORS,
    },
  },
  'GET export': {
    summary: "Export the token holder's observations as Darwin Core CSV",
    parameters: [
      { name: 'format', in: 'query', schema: { type: 'string', enum: ['darwin_core'], default: 'darwin_core' } },
    ],
    responses: {
      '200': { description: 'Darwin Core CSV.', content: { 'text/csv': { schema: { type: 'string' } } } },
      '400': err('Unsupported `format`.'),
      ...COMMON_ERRORS,
    },
  },
};

function assertDocsMatch(routes: ApiRoute[]): void {
  const inCode = new Set(routes.map((r) => `${r.method} ${r.path}`));
  const undocumented = [...inCode].filter((k) => !API_DOCS[k]);
  const stale = Object.keys(API_DOCS).filter((k) => !inCode.has(k));
  if (routes.length === 0 || undocumented.length || stale.length) {
    throw new Error(
      `[agent-discovery] api routes and API_DOCS disagree. In code, undocumented: ${undocumented.join(', ') || 'none'}; ` +
      `documented, not in code: ${stale.join(', ') || 'none'}; routes found: ${routes.length}`,
    );
  }
}

export function buildOpenApi(apiSource: string, version: string): Json {
  const routes = extractApiRoutes(apiSource);
  assertDocsMatch(routes);
  const paths: Record<string, Record<string, Json>> = {};
  for (const r of routes) {
    const doc = API_DOCS[`${r.method} ${r.path}`];
    paths[`/${r.path}`] ??= {};
    paths[`/${r.path}`][r.method.toLowerCase()] = {
      operationId: `${r.method.toLowerCase()}_${r.path.replace(/-/g, '_')}`,
      summary: doc.summary,
      ...(doc.description ? { description: doc.description } : {}),
      security: [{ rstToken: [r.scope] }],
      'x-required-scope': r.scope,
      ...(doc.parameters ? { parameters: doc.parameters } : {}),
      ...(doc.requestBody ? { requestBody: doc.requestBody } : {}),
      responses: doc.responses,
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Rastrum REST API',
      version,
      description:
        'Personal-token API for the Rastrum biodiversity platform. Every call needs ' +
        '`Authorization: Bearer rst_…`; tokens and their scopes (observe, identify, export) are issued at ' +
        `${SITE}/en/profile/tokens/. Generated at build from the api Edge Function source.`,
      license: { name: 'MIT (code)', url: 'https://github.com/ArtemioPadilla/rastrum/blob/main/LICENSE' },
    },
    externalDocs: { url: `${SITE}/llms.txt` },
    servers: [{ url: API_BASE }],
    components: {
      securitySchemes: {
        rstToken: { type: 'http', scheme: 'bearer', description: 'Personal API token, prefix `rst_`.' },
      },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] },
      },
    },
    paths,
  };
}

export function buildLlmsTxt(apiSource: string, mcpSource: string, speciesCount: number): string {
  const routes = extractApiRoutes(apiSource);
  assertDocsMatch(routes);
  const tools = extractMcpTools(mcpSource);
  if (tools.length === 0) throw new Error('[agent-discovery] no MCP tools found in mcp/index.ts');
  const apiLines = routes.map(
    (r) => `- \`${r.method} ${API_BASE}/${r.path}\` (scope \`${r.scope}\`): ${API_DOCS[`${r.method} ${r.path}`].summary}`,
  );
  const toolLines = tools.map((t) => `- \`${t.name}\` (scope \`${t.scope}\`): ${t.description}`);
  return `# Rastrum

> Open-source biodiversity observation platform for Latin America. People record observations (photo, audio, video) of wild species, an AI cascade suggests an identification, and the community validates it. Bilingual (English and Spanish), offline-first PWA.

Code is MIT-licensed; each observation carries the licence its observer chose (CC BY, CC BY-NC or CC0). Observations can be exported as Darwin Core. Rastrum does not publish to GBIF automatically.

## Programmatic access

- [OpenAPI description](${SITE}/openapi.json): REST API, generated from the Edge Function source at build time.
- [MCP server docs](${SITE}/en/docs/mcp/): Model Context Protocol server at \`${MCP_URL}\` (JSON-RPC over HTTP).
- Auth for both: \`Authorization: Bearer rst_…\`. Tokens and scopes are issued by a signed-in user at ${SITE}/en/profile/tokens/.

### REST endpoints

${apiLines.join('\n')}

### MCP tools

${toolLines.join('\n')}

## Species pages

- [Species recorded in Mexico](${SITE}/en/species/): static pages for the ${speciesCount} species with the most GBIF occurrence records in Mexico (Spanish at ${SITE}/es/especies/), built from a dated GBIF snapshot (CC BY 4.0), with classification, GBIF occurrence counts and Taxon JSON-LD.

## Feeds

- [Latest observations (Atom)](${SITE}/en/feed/observations.xml): the 50 most recent public observations, rebuilt with the site; never includes coordinates (Spanish at ${SITE}/es/feed/observaciones.xml).
- [Species pages (Atom)](${SITE}/en/feed/species.xml): species pages from the GBIF snapshot (Spanish at ${SITE}/es/feed/especies.xml).

## Docs

- [Documentation](${SITE}/en/docs/): user and developer docs (Spanish at ${SITE}/es/docs/).
- [Architecture](${SITE}/en/docs/architecture/): how the PWA, Supabase backend, R2 media storage and identification cascade fit together.
- [FAQ](${SITE}/en/faq/)
- [Privacy](${SITE}/en/privacy/): sensitive-species coordinates are obscured in public data.
- [Source code](https://github.com/ArtemioPadilla/rastrum)
`;
}
