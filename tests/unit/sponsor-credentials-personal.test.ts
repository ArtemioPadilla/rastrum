import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildCredentialChain, tryCredentialChain } from '../../supabase/functions/identify/credential-chain';

// #655 — `setCredentialPersonal` client wrapper hits the SECURITY
// DEFINER `set_credential_personal` RPC. The RPC enforces
// owner_user_id = auth.uid() server-side; the wrapper just
// forwards the bool. These tests pin the call shape so a
// rename of the SQL signature breaks loudly.

const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
const rpcResults: Array<{ data: unknown; error: { message: string } | null }> = [];

vi.mock('../../src/lib/supabase', () => ({
  getSupabase: () => ({
    auth: {
      getSession: () => Promise.resolve({ data: { session: { access_token: 'fake-token' } } }),
    },
    rpc: (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      const next = rpcResults.shift() ?? { data: null, error: null };
      return Promise.resolve(next);
    },
  }),
}));

beforeEach(() => {
  rpcCalls.length = 0;
  rpcResults.length = 0;
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })) as unknown as typeof fetch;
});

describe('setCredentialPersonal', () => {
  it('calls set_credential_personal RPC with credential id + flag', async () => {
    const { setCredentialPersonal } = await import('../../src/lib/sponsorships');
    rpcResults.push({ data: null, error: null });
    await setCredentialPersonal('cred-uuid-1', true);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].fn).toBe('set_credential_personal');
    expect(rpcCalls[0].args).toEqual({
      p_credential_id: 'cred-uuid-1',
      p_use_personally: true,
    });
  });

  it('forwards the disabled state too', async () => {
    const { setCredentialPersonal } = await import('../../src/lib/sponsorships');
    rpcResults.push({ data: null, error: null });
    await setCredentialPersonal('cred-uuid-2', false);
    expect(rpcCalls[0].args).toEqual({
      p_credential_id: 'cred-uuid-2',
      p_use_personally: false,
    });
  });

  it('throws when the RPC returns an error', async () => {
    const { setCredentialPersonal } = await import('../../src/lib/sponsorships');
    rpcResults.push({ data: null, error: { message: 'credential not found or not owned by caller' } });
    await expect(setCredentialPersonal('foreign-cred', true))
      .rejects.toThrow(/not owned by caller/);
  });
});

// #655 — the order the identify Edge Function tries Claude credentials in,
// from its own module.
type Cred = { secret: string; source: 'personal' | 'byo' | 'sponsorship' | 'pool' };
class Unauthorized extends Error {}

function chainOf(opts: { personal?: string; byo?: string; sponsorship?: string; pool?: string }, calls: string[] = []) {
  return buildCredentialChain<Cred>({
    personal: opts.personal ? { secret: opts.personal, source: 'personal' } : null,
    byo: () => { calls.push('byo'); return opts.byo ? { secret: opts.byo, source: 'byo' } : null; },
    sponsorship: async () => { calls.push('sponsorship'); return opts.sponsorship ? { secret: opts.sponsorship, source: 'sponsorship' } : null; },
    pool: async () => { calls.push('pool'); return opts.pool ? { secret: opts.pool, source: 'pool' } : null; },
  });
}
const accept = async (c: Cred) => `ok:${c.secret}`;
const isUnauthorized = (e: unknown) => e instanceof Unauthorized;

describe('identify credential chain (#655)', () => {
  it('a personal credential beats BYO, sponsorship and pool, and the later suppliers never run', async () => {
    const calls: string[] = [];
    const out = await tryCredentialChain(chainOf({ personal: 'p', byo: 'b', sponsorship: 's', pool: 'x' }, calls), accept, isUnauthorized, () => {});
    expect(out.winner?.source).toBe('personal');
    expect(out.result).toBe('ok:p');
    expect(calls).toEqual([]);
  });

  it('then BYO, then sponsorship, then the pool, each only when everything before gave nothing', async () => {
    const calls: string[] = [];
    expect((await tryCredentialChain(chainOf({ byo: 'b', sponsorship: 's' }, calls), accept, isUnauthorized, () => {})).winner?.source).toBe('byo');
    expect(calls).toEqual(['byo']);
    calls.length = 0;
    expect((await tryCredentialChain(chainOf({ sponsorship: 's', pool: 'x' }, calls), accept, isUnauthorized, () => {})).winner?.source).toBe('sponsorship');
    expect(calls).toEqual(['byo', 'sponsorship']);
    calls.length = 0;
    expect((await tryCredentialChain(chainOf({ pool: 'x' }, calls), accept, isUnauthorized, () => {})).winner?.source).toBe('pool');
    expect(calls).toEqual(['byo', 'sponsorship', 'pool']);
  });

  it('returns nulls when nothing is available', async () => {
    expect(await tryCredentialChain(chainOf({}), accept, isUnauthorized, () => {})).toEqual({ result: null, winner: null });
  });

  it('a credential refused as unauthorized moves on to the next and is reported', async () => {
    const refused: string[] = [];
    const out = await tryCredentialChain(
      chainOf({ personal: 'p', byo: 'b', pool: 'x' }),
      async (c) => { if (c.source !== 'pool') throw new Unauthorized(); return `ok:${c.secret}`; },
      isUnauthorized,
      (c) => refused.push(c.source),
    );
    expect(out.winner?.source).toBe('pool');
    expect(refused).toEqual(['personal', 'byo']);
  });

  it('any other error stops the walk', async () => {
    const calls: string[] = [];
    await expect(tryCredentialChain(
      chainOf({ personal: 'p', pool: 'x' }, calls),
      async () => { throw new Error('model overloaded'); },
      isUnauthorized,
      () => {},
    )).rejects.toThrow('model overloaded');
    expect(calls).toEqual([]);
  });

  it('identify builds its chain and its fallback from this module', () => {
    const src = readFileSync('supabase/functions/identify/index.ts', 'utf-8');
    expect(src).toContain('const credChain = buildCredentialChain<CredentialWithMeta>({');
    expect(src).toMatch(/personal: personalCred,\s+byo: byoSupplier,\s+sponsorship: sponsorshipSupplier,\s+pool: poolSupplier,/);
    expect(src).toContain('return tryCredentialChain(');
    expect(src).toContain('(err) => err instanceof CredentialUnauthorizedError,');
  });
});
