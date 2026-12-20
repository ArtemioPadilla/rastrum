/**
 * Record that an `rst_*` API token was used, without delaying the response.
 *
 * api and mcp used to write
 *   supabase.from('user_api_tokens').update({ last_used_at }).eq('id', id);
 * with no await and no .then. PostgREST builders are lazy: the request is
 * only sent when the builder is awaited or .then'd, so last_used_at never
 * changed and the tokens page always showed "never used".
 *
 * Here the builder is started at once and the promise is handed to
 * EdgeRuntime.waitUntil (Supabase Edge) so the runtime keeps it alive past
 * the response. A failed update is a `warn` row in function_errors; it
 * never fails the request.
 */
import { recordFunctionError, type ErrorSinkClient } from './error-reporter.ts';

/** The slice of supabase-js used here; lets tests pass a fake. */
export interface TokenUsageClient {
  from(table: string): {
    update(values: Record<string, unknown>): {
      eq(col: string, v: string): PromiseLike<{ error: { message: string } | null }>;
    };
  };
}

interface EdgeRuntimeLike {
  waitUntil(p: Promise<unknown>): void;
}

export function touchTokenLastUsed(
  db: TokenUsageClient,
  tokenId: string,
  functionName: string,
  opts: { now?: Date; sink?: ErrorSinkClient | null } = {},
): Promise<void> {
  const done = (async () => {
    try {
      const { error } = await db.from('user_api_tokens')
        .update({ last_used_at: (opts.now ?? new Date()).toISOString() })
        .eq('id', tokenId);
      if (!error) return;
    } catch {
      // fall through to the report
    }
    await recordFunctionError(functionName, 'token_last_used_update_failed', {
      severity: 'warn',
      client: opts.sink,
    });
  })();
  const runtime = (globalThis as { EdgeRuntime?: EdgeRuntimeLike }).EdgeRuntime;
  try {
    runtime?.waitUntil(done);
  } catch {
    // Not fatal: the promise is already running.
  }
  return done;
}
