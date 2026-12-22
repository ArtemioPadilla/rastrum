/**
 * Resend daily send budget (S11).
 *
 * Resend's free tier allows 100 emails a day; past that, sends fail. The
 * weekly digest fans out to every inactive user in a timezone bucket, so a
 * growing user base would silently start dropping mail (and sponsor
 * threshold / report emails with it). Nothing counted sends.
 *
 * Counting reuses `public.api_usage` (PK date+provider), the table the
 * PlantNet monitor already fills, with provider='resend': no schema change,
 * and the Console's API quotas tab shows it. The counter is a read-then-
 * upsert, so two concurrent senders can lose an increment: it is an early
 * warning, not an enforcement gate. Sending behaviour is unchanged; the
 * budget check only writes a `warn` row before a batch would go over.
 *
 *   RESEND_DAILY_LIMIT  (default 100)  daily budget, UTC day
 */
import { recordFunctionError, type ErrorSinkClient } from './error-reporter.ts';
import { sendEmail, type EmailMessage, type EmailResult } from './email.ts';
import { readEnv } from './model-config.ts';

export const RESEND_PROVIDER = 'resend';
const DEFAULT_DAILY_LIMIT = 100;

/** The slice of supabase-js used here; lets tests pass a fake. */
export interface UsageClient {
  from(table: string): {
    select(cols: string): {
      eq(col: string, v: string): {
        eq(col: string, v: string): {
          maybeSingle(): PromiseLike<{ data: { used?: number | null } | null; error: { message: string } | null }>;
        };
      };
    };
    upsert(row: Record<string, unknown>, opts: { onConflict: string }): PromiseLike<{ error: { message: string } | null }>;
  };
}

export function resendDailyLimit(): number {
  const n = Number(readEnv('RESEND_DAILY_LIMIT'));
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_DAILY_LIMIT;
}

export function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Pure: would sending `planned` more today go over `limit`? */
export function exceedsBudget(sentToday: number, planned: number, limit: number): boolean {
  return planned > 0 && sentToday + planned > limit;
}

/** Sends counted so far today, or null when the counter can't be read. */
export async function readResendSentToday(db: UsageClient, now: Date = new Date()): Promise<number | null> {
  try {
    const { data, error } = await db.from('api_usage')
      .select('used')
      .eq('date', utcDay(now))
      .eq('provider', RESEND_PROVIDER)
      .maybeSingle();
    if (error) return null;
    return Number(data?.used ?? 0) || 0;
  } catch {
    return null;
  }
}

export interface BudgetCheck {
  sentToday: number | null;
  limit: number;
  wouldExceed: boolean;
}

/**
 * Call before sending `planned` emails. Writes a `warn` row
 * (code=resend_daily_budget_exceeded) when the batch would go over today's
 * budget, and an `error` row when the counter can't be read. Never throws,
 * never blocks the send.
 */
export async function checkResendBudget(
  db: UsageClient,
  functionName: string,
  planned: number,
  opts: { now?: Date; sink?: ErrorSinkClient | null } = {},
): Promise<BudgetCheck> {
  const limit = resendDailyLimit();
  const sentToday = await readResendSentToday(db, opts.now);
  if (sentToday === null) {
    await recordFunctionError(functionName, 'resend_usage_read_failed', {
      severity: 'error',
      client: opts.sink,
    });
    return { sentToday, limit, wouldExceed: false };
  }
  const wouldExceed = exceedsBudget(sentToday, planned, limit);
  if (wouldExceed) {
    await recordFunctionError(functionName, 'resend_daily_budget_exceeded', {
      severity: 'warn',
      context: { sent_today: sentToday, planned, limit },
      client: opts.sink,
    });
  }
  return { sentToday, limit, wouldExceed };
}

/** Add `count` successful sends to today's counter. Never throws. */
export async function recordResendSends(
  db: UsageClient,
  functionName: string,
  count: number,
  opts: { now?: Date; sink?: ErrorSinkClient | null } = {},
): Promise<boolean> {
  if (!(count > 0)) return true;
  const limit = resendDailyLimit();
  const current = await readResendSentToday(db, opts.now);
  if (current === null) {
    // Writing `count` alone would overwrite the day's real total with a
    // smaller number and hide the budget; skip the write and say so.
    await recordFunctionError(functionName, 'resend_usage_read_failed', {
      severity: 'error',
      context: { unrecorded_sends: count },
      client: opts.sink,
    });
    return false;
  }
  const used = current + count;
  try {
    const { error } = await db.from('api_usage').upsert(
      {
        date: utcDay(opts.now),
        provider: RESEND_PROVIDER,
        used,
        quota: limit,
        remaining: Math.max(0, limit - used),
      },
      { onConflict: 'date,provider' },
    );
    if (!error) return true;
  } catch {
    // fall through to the report below
  }
  await recordFunctionError(functionName, 'resend_usage_write_failed', {
    severity: 'error',
    client: opts.sink,
  });
  return false;
}

/** `resend_429: {...body}` → `resend_429`; keeps the provider body out of
 *  function_errors. */
export function emailErrorCode(error: string | undefined): string {
  if (!error) return 'unknown';
  const m = error.match(/^(resend_\d{3}|network|no_api_key)/);
  return m ? m[1] : 'unknown';
}

/**
 * sendEmail() for one-off messages: checks the budget first, counts a
 * successful send, and records a failed one (status code only). A skipped
 * send (no RESEND_API_KEY) is neither counted nor reported, as before.
 */
export async function sendCountedEmail(
  db: UsageClient,
  functionName: string,
  msg: EmailMessage,
  opts: { now?: Date; sink?: ErrorSinkClient | null; send?: typeof sendEmail } = {},
): Promise<EmailResult> {
  await checkResendBudget(db, functionName, 1, opts);
  const result = await (opts.send ?? sendEmail)(msg);
  if (result.ok) {
    await recordResendSends(db, functionName, 1, opts);
  } else if (!result.skipped) {
    await recordFunctionError(functionName, 'email_send_failed', {
      severity: 'error',
      context: { reason: emailErrorCode(result.error) },
      client: opts.sink,
    });
  }
  return result;
}
