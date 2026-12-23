/**
 * Client side of "Delete my account": calls the delete-account Edge Function
 * with the person's own session (never an id), and says what its answer
 * means. docs/runbooks/account-deletion.md.
 */
export type DeleteMode = 'delete' | 'anonymous';

/** What the page shows for an answer: a key of settings.data.delete_*. */
export type DeleteOutcome =
  | 'done' | 'probably_done' | 'reauth' | 'mismatch' | 'no_username' | 'last_admin' | 'rate_limited'
  | 'failed' | 'unknown';

/**
 * `afterUnknown`: the previous try had no readable answer. If it went
 * through, the session is no longer accepted (the account is gone), so a
 * refused session then most likely means it is done.
 */
export function outcomeFor(
  status: number,
  body: { status?: string; error?: string } | null,
  afterUnknown = false,
): DeleteOutcome {
  if (status === 200 && body?.status === 'deleted') return 'done';
  switch (body?.error) {
    // No profile and nothing left to remove: a deletion already finished.
    case 'nothing_to_delete': return 'done';
    case 'unauthorized': if (afterUnknown) return 'probably_done'; return 'failed';
    case 'reauth_required': return 'reauth';
    case 'username_mismatch': return 'mismatch';
    case 'username_missing': return 'no_username';
    case 'last_admin': return 'last_admin';
    case 'rate_limited': return 'rate_limited';
    // Refused before anything changed.
    case 'delete_failed': case 'invalid_mode': case 'username_required':
    case 'profile_read_failed': case 'rate_limit_unavailable': case 'not_configured':
    case 'method_not_allowed':
      return 'failed';
    // The database step was done earlier; trying again finishes the rest.
    case 'queue_read_failed': return 'unknown';
    default:
      // The gateway's own refusal of an expired session.
      if (status === 401) return 'reauth';
      // No answer we can read (a timeout, a gateway error): it may have gone
      // through, and trying again finishes it.
      return 'unknown';
  }
}

export async function requestAccountDeletion(
  fnBase: string,
  accessToken: string,
  mode: DeleteMode,
  username: string,
  doFetch: typeof fetch = fetch,
  afterUnknown = false,
): Promise<DeleteOutcome> {
  try {
    const res = await doFetch(`${fnBase}/functions/v1/delete-account`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode, username }),
    });
    const body = await res.json().catch(() => null) as { status?: string; error?: string } | null;
    return outcomeFor(res.status, body, afterUnknown);
  } catch {
    return 'unknown';
  }
}

/** After deletion nothing of the person stays in this browser: their
 *  rastrum.* settings and keys, and the offline outbox database. */
export function clearLocalData(storage: Storage | undefined = globalThis.localStorage): void {
  if (!storage) return;
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && (k.startsWith('rastrum') || k.startsWith('sb-'))) keys.push(k);
  }
  for (const k of keys) storage.removeItem(k);
}
