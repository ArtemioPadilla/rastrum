/**
 * The order identify tries Claude credentials in, and the walk through them.
 * No imports, so vitest and Deno both load the real code.
 *
 * Order: the caller's personal credential, then their BYO key, then a
 * personal sponsorship, then the platform pool. Later suppliers run only when
 * every earlier one gave nothing or was refused with 401: the pool supplier
 * takes a pool slot when it is called.
 */

export type CredSupplier<T> =
  | { kind: 'resolved'; value: T | null }
  | { kind: 'sync'; fn: () => T | null }
  | { kind: 'async'; fn: () => Promise<T | null> };

export function buildCredentialChain<T>(s: {
  personal: T | null;
  byo: () => T | null;
  sponsorship: () => Promise<T | null>;
  pool: () => Promise<T | null>;
}): CredSupplier<T>[] {
  return [
    { kind: 'resolved', value: s.personal },
    { kind: 'sync', fn: s.byo },
    { kind: 'async', fn: s.sponsorship },
    { kind: 'async', fn: s.pool },
  ];
}

/**
 * Try each supplier in order. A credential refused as unauthorized moves on
 * to the next; any other error is thrown. Returns the first result and the
 * credential that produced it, or nulls when none did.
 */
export async function tryCredentialChain<T, R>(
  chain: readonly CredSupplier<T>[],
  attempt: (cred: T) => Promise<R>,
  isUnauthorized: (err: unknown) => boolean,
  onUnauthorized: (cred: T) => void,
): Promise<{ result: R | null; winner: T | null }> {
  for (const supplier of chain) {
    const cred = supplier.kind === 'resolved'
      ? supplier.value
      : supplier.kind === 'sync'
        ? supplier.fn()
        : await supplier.fn();
    if (!cred) continue;
    try {
      return { result: await attempt(cred), winner: cred };
    } catch (err) {
      if (isUnauthorized(err)) {
        onUnauthorized(cred);
        continue;
      }
      throw err;
    }
  }
  return { result: null, winner: null };
}
