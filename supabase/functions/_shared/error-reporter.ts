/**
 * Edge Function error sink → public.function_errors (admin-only read;
 * service_role-only write). The ops heartbeat counts bursts there
 * (≥ 5 rows of one function+code in 6 h), so a row here is what turns a
 * failure into an alert.
 *
 * Three entry points:
 *   - reportFunctionError(): the original admin reporter, moved here
 *     unchanged (admin/_shared/error-reporter.ts re-exports it).
 *   - recordFunctionError(): severity-tagged, sanitized, creates its own
 *     service-role client from env when none is passed. Returns whether a
 *     row was written so callers and tests can verify the artefact.
 *   - withErrorReporting(): wraps a handler; a throw becomes a 500 plus an
 *     `unhandled_exception` row, and a 5xx response becomes an `http_5xx`
 *     row.
 *
 * Never put request bodies, keys or tokens in `context`: codes, names,
 * statuses and counts only. `error_message` is passed through
 * sanitizeErrorMessage() first.
 *
 * `function_errors` has no severity column, so severity lives in
 * `context.severity` ('error' | 'warn').
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export async function reportFunctionError(
  admin: SupabaseClient,
  functionName: string,
  code: string,
  actorId: string | null,
  context: Record<string, unknown>,
  err?: unknown,
): Promise<void> {
  try {
    const errorMessage =
      err instanceof Error ? err.message : err ? String(err) : null;
    const { error } = await admin.from('function_errors').insert({
      function_name: functionName,
      code,
      actor_id: actorId,
      context,
      error_message: errorMessage,
    });
    // Same as recordFunctionError: a broken sink is itself visible in the logs.
    if (error) console.warn(`[${functionName}] function_errors insert failed for code=${code}`);
  } catch (_) {
    // Never throw from the reporter.
  }
}

export type ErrorSeverity = 'error' | 'warn';

/** The slice of supabase-js the reporter uses; lets tests pass a fake. */
export interface ErrorSinkClient {
  from(table: string): {
    insert(row: Record<string, unknown>): PromiseLike<{ error: { message: string } | null }>;
  };
}

const MAX_MESSAGE_LEN = 300;

/**
 * Strip anything that could carry a secret out of an error message. Deno's
 * fetch errors embed the request URL (PlantNet passes `?api-key=` there),
 * so query strings go entirely; bearer tokens and known key prefixes are
 * masked as a second line of defence.
 */
export function sanitizeErrorMessage(err: unknown): string | null {
  if (err === null || err === undefined || err === '') return null;
  let msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  msg = msg
    .replace(/(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>)]*/gi, '$1?[redacted]')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(api[-_]?key|key|token|secret|password|apikey)=([^\s&"']+)/gi, '$1=[redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|rst_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z._-]+|re_[A-Za-z0-9_]{16,})/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted-jwt]');
  return msg.length > MAX_MESSAGE_LEN ? `${msg.slice(0, MAX_MESSAGE_LEN)}…` : msg;
}

let clientOverride: ErrorSinkClient | null | undefined;
let envClient: ErrorSinkClient | null = null;

/** Tests only: force the client recordFunctionError() falls back to.
 *  `null` simulates "no service-role env"; `undefined` restores env lookup. */
export function setErrorSinkClientForTests(client: ErrorSinkClient | null | undefined): void {
  clientOverride = client;
}

function sinkFromEnv(): ErrorSinkClient | null {
  if (clientOverride !== undefined) return clientOverride;
  if (envClient) return envClient;
  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return null;
  envClient = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } }) as unknown as ErrorSinkClient;
  return envClient;
}

export interface RecordOptions {
  severity?: ErrorSeverity;
  actorId?: string | null;
  /** Codes, names, statuses, counts. Never bodies, keys or tokens. */
  context?: Record<string, unknown>;
  err?: unknown;
  /** Defaults to a service-role client built from env. */
  client?: ErrorSinkClient | null;
}

/**
 * Write one function_errors row. Never throws. Returns true only when the
 * insert succeeded; a failed write is logged (code + function only) so a
 * broken sink is itself visible in the function logs.
 */
export async function recordFunctionError(
  functionName: string,
  code: string,
  opts: RecordOptions = {},
): Promise<boolean> {
  const severity = opts.severity ?? 'error';
  try {
    const client = opts.client ?? sinkFromEnv();
    if (!client) {
      console.warn(`[${functionName}] function_errors sink unavailable (no service-role env); dropped code=${code}`);
      return false;
    }
    const { error } = await client.from('function_errors').insert({
      function_name: functionName,
      code,
      actor_id: opts.actorId ?? null,
      context: { ...(opts.context ?? {}), severity },
      error_message: sanitizeErrorMessage(opts.err),
    });
    if (error) {
      console.warn(`[${functionName}] function_errors insert failed for code=${code}`);
      return false;
    }
    return true;
  } catch {
    console.warn(`[${functionName}] function_errors insert threw for code=${code}`);
    return false;
  }
}

export interface WrapOptions {
  /** Record a row for 5xx responses the handler returns itself. Default true.
   *  Off for handlers that already report their own 5xx (admin). */
  report5xx?: boolean;
  client?: ErrorSinkClient | null;
}

/**
 * Top-level catch for an Edge Function handler. A throw is recorded as
 * `unhandled_exception` and answered with a bare 500 (what the runtime
 * returned before, minus the stack); a 5xx the handler returns is passed
 * through unchanged and recorded as `http_5xx` with the status only.
 */
export function withErrorReporting(
  functionName: string,
  handler: (req: Request) => Response | Promise<Response>,
  opts: WrapOptions = {},
): (req: Request) => Promise<Response> {
  const report5xx = opts.report5xx ?? true;
  return async (req: Request): Promise<Response> => {
    let res: Response;
    try {
      res = await handler(req);
    } catch (err) {
      console.error(`[${functionName}] unhandled exception: ${sanitizeErrorMessage(err)}`);
      await recordFunctionError(functionName, 'unhandled_exception', {
        severity: 'error',
        context: { method: req.method },
        err,
        client: opts.client,
      });
      return new Response(JSON.stringify({ error: 'internal_error' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (report5xx && res.status >= 500) {
      await recordFunctionError(functionName, 'http_5xx', {
        severity: 'error',
        context: { method: req.method, status: res.status },
        client: opts.client,
      });
    }
    return res;
  };
}
