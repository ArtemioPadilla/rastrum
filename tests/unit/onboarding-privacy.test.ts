/**
 * onboarding-privacy.ts: what the welcome tour's privacy step writes when
 * the person leaves it with Next. It only saves a choice the person makes
 * (or, for an account still on the database default, the recommendation);
 * it waits for what it needs instead of deciding on half-loaded state, and
 * ignores reads and saves from an earlier run of the tour.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Answer = { data: { profile_privacy: Record<string, string> | null } | null; error: null | { message: string } };
const pending: Array<(a: Answer) => void> = [];
let session: { user: { id: string } } | null = { user: { id: 'u1' } };

vi.mock('../../src/lib/supabase', () => ({
  getCachedSession: async () => session,
  getSupabase: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => new Promise<Answer>((r) => pending.push(r)) }) }) }),
  }),
}));

const PRIVATE = Object.fromEntries([
  'profile', 'real_name', 'bio', 'location', 'stats_counts', 'observation_map', 'calendar_heatmap',
  'taxonomic_donut', 'top_species', 'streak', 'badges', 'activity_feed', 'validation_rep', 'obs_list',
  'watchlist', 'goals', 'karma_total', 'expertise', 'pokedex',
].map((k) => [k, 'private']));

type Key = 'open_scientist' | 'researcher' | 'private_observer';

async function load() {
  const m = await import('../../src/lib/onboarding-privacy');
  const persist = vi.fn(async (_k: Key) => true);
  const done = vi.fn(async () => {});
  return { m, persist, done };
}

// Saves are queued: let any queued one run before checking that none did.
const settle = () => new Promise((r) => setTimeout(r, 20));

const answer = (i: number, a: Answer) => vi.waitFor(() => expect(pending.length).toBeGreaterThan(i)).then(() => pending[i](a));

describe('leavePrivacyStep without a pick', () => {
  beforeEach(() => { pending.length = 0; session = { user: { id: 'u1' } }; vi.resetModules(); });

  it('waits for the read: a new account gets the recommendation even when Next comes first', async () => {
    const { m, persist, done } = await load();
    const leaving = m.leavePrivacyStep(null, { error: '', done, persist });
    await answer(0, { data: { profile_privacy: null }, error: null });
    await leaving;
    expect(persist).toHaveBeenCalledWith('researcher');
  });

  it('never writes over a preset or a custom matrix, and still marks the tour done', async () => {
    for (const matrix of [PRIVATE, { ...PRIVATE, profile: 'public' }]) {
      vi.resetModules(); pending.length = 0;
      const { m, persist, done } = await load();
      const leaving = m.leavePrivacyStep(null, { error: '', done, persist });
      await answer(0, { data: { profile_privacy: matrix }, error: null });
      await leaving;
      await settle();
    expect(persist).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalled();
    }
  });

  it('writes nothing when the read fails, and reads again next time', async () => {
    const { m, persist, done } = await load();
    const first = m.readSavedPrivacy();
    await answer(0, { data: null, error: { message: 'boom' } });
    await first;
    const leaving = m.leavePrivacyStep(null, { error: '', done, persist });
    await answer(1, { data: null, error: { message: 'boom' } });
    await leaving;
    await settle();
    expect(persist).not.toHaveBeenCalled();
    expect(pending).toHaveLength(2);
  });

  it('a late read from before a replay is dropped', async () => {
    const { m, persist, done } = await load();
    const first = m.readSavedPrivacy();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    m.resetSavedPrivacy();
    const second = m.readSavedPrivacy();
    await answer(1, { data: { profile_privacy: PRIVATE }, error: null });
    await second;
    pending[0]({ data: { profile_privacy: null }, error: null }); // the stale "default" lands last
    await first;
    await m.leavePrivacyStep(null, { error: '', done, persist });
    await settle();
    expect(persist).not.toHaveBeenCalled();
  });
});

describe('leavePrivacyStep with a pick', () => {
  beforeEach(() => { pending.length = 0; session = { user: { id: 'u1' } }; vi.resetModules(); });

  it('a pick whose save worked is not sent again, even if Next comes while it is in flight', async () => {
    const { m, persist, done } = await load();
    let finish!: (ok: boolean) => void;
    m.pickPreset('private_observer', { error: '', done, persist: () => new Promise<boolean>((r) => { finish = r; }) });
    const leaving = m.leavePrivacyStep('private_observer', { error: '', done, persist });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    finish(true);
    await leaving;
    await settle();
    expect(persist).not.toHaveBeenCalled();
  });

  it('a pick whose save failed is sent again', async () => {
    const { m, persist, done } = await load();
    m.pickPreset('private_observer', { error: '', done, persist: async () => false });
    await m.leavePrivacyStep('private_observer', { error: '', done, persist });
    await vi.waitFor(() => expect(persist).toHaveBeenCalledWith('private_observer'));
  });

  it("a save from before a replay doesn't count for the new run", async () => {
    const { m, persist, done } = await load();
    m.pickPreset('private_observer', { error: '', done, persist: async () => true });
    m.resetSavedPrivacy();
    await m.leavePrivacyStep('private_observer', { error: '', done, persist });
    await vi.waitFor(() => expect(persist).toHaveBeenCalledWith('private_observer'));
  });

  it('a pick made while Next waits for the read wins over the recommendation', async () => {
    const { m, persist, done } = await load();
    const leaving = m.leavePrivacyStep(null, { error: '', done, persist });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    m.pickPreset('private_observer', { error: '', done, persist: async () => true });
    pending[0]({ data: { profile_privacy: null }, error: null });
    await leaving;
    await settle();
    expect(persist).not.toHaveBeenCalled();
  });
});
