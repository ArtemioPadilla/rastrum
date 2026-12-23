/**
 * What every admin action accepts and rejects, through the same
 * `payloadSchema.safeParse` the dispatcher runs (index.ts). Pinned so a zod
 * upgrade (or a schema edit) cannot quietly change which console requests
 * pass. Payloads are shaped like the console sends them: ids from
 * crypto.randomUUID() or the database (RFC 4122 v4), dates from
 * Date#toISOString().
 */
import { assertEquals } from '@std/assert';
import { HANDLERS } from './handlers/index.ts';

const ID = '3f2b8c1e-9d4a-4c7b-8e2f-6a1d0b5c9e73';
const ID2 = crypto.randomUUID();
const ISO = '2026-12-22T18:30:00.000Z';

type Case = { ok: unknown[]; bad: unknown[]; out?: Array<[unknown, unknown]> };

const idOnly = (key: string): Case => ({
  ok: [{ [key]: ID }, { [key]: ID2 }, { [key]: ID.toUpperCase() }],
  bad: [{}, { [key]: 'not-a-uuid' }, { [key]: 123 }, { [key]: `${ID}x` }, null, 'x'],
  out: [[{ [key]: ID, extra: 1 }, { [key]: ID }]],
});

const CASES: Record<string, Case> = {
  'role.grant': {
    ok: [{ target_user_id: ID, role: 'expert' }, { target_user_id: ID, role: 'admin', expires_at: ISO }],
    bad: [
      { target_user_id: ID, role: 'owner' },
      { target_user_id: ID, role: 'expert', expires_at: '2026-12-22' },
      { target_user_id: ID, role: 'expert', expires_at: '2026-12-22T18:30:00+02:00' },
      { role: 'expert' },
    ],
  },
  'role.revoke': {
    ok: [{ target_user_id: ID, role: 'researcher' }],
    bad: [{ target_user_id: ID }, { target_user_id: 'x', role: 'moderator' }],
  },
  'sensitive_read.user_audit': {
    ok: [{ target_user_id: ID }, { target_user_id: ID, limit: 500 }],
    bad: [{ target_user_id: ID, limit: 0 }, { target_user_id: ID, limit: 501 }, { target_user_id: ID, limit: 1.5 }, { target_user_id: ID, limit: '10' }],
    out: [[{ target_user_id: ID }, { target_user_id: ID, limit: 100 }]],
  },
  'observation.hide': idOnly('observation_id'),
  'observation.unhide': idOnly('observation_id'),
  'observation.obscure': {
    ok: ['none', '1km', '0.1deg', '0.2deg', '5km', 'full'].map((obscure_level) => ({ observation_id: ID, obscure_level })),
    bad: [{ observation_id: ID, obscure_level: '2km' }, { observation_id: ID }],
  },
  'observation.license_override': {
    ok: ['CC BY 4.0', 'CC BY-NC 4.0', 'CC0'].map((license) => ({ observation_id: ID, license })),
    bad: [{ observation_id: ID, license: 'CC BY-SA 4.0' }, { observation_id: ID, license: 'cc0' }],
  },
  'report.triage': idOnly('report_id'),
  'report.resolve': idOnly('report_id'),
  'report.dismiss': idOnly('report_id'),
  'comment.hide': idOnly('comment_id'),
  'comment.unhide': idOnly('comment_id'),
  'comment.lock': idOnly('comment_id'),
  'comment.unlock': idOnly('comment_id'),
  'user.ban': {
    ok: [{ target_user_id: ID, duration_hours: 24 }, { target_user_id: ID, duration_hours: null }],
    bad: [
      { target_user_id: ID }, { target_user_id: ID, duration_hours: 0 }, { target_user_id: ID, duration_hours: -1 },
      { target_user_id: ID, duration_hours: 1.5 }, { target_user_id: ID, duration_hours: '24' },
    ],
  },
  'user.unban': {
    ok: [{ target_user_id: ID, ban_id: ID2 }],
    bad: [{ target_user_id: ID }, { target_user_id: ID, ban_id: 'b' }],
  },
  'badge.award_manual': {
    ok: [{ target_user_id: ID, badge_key: 'midnight_owl' }],
    bad: [{ target_user_id: ID, badge_key: '' }, { target_user_id: ID }],
  },
  'badge.revoke': {
    ok: [{ target_user_id: ID, badge_key: 'streak_7' }],
    bad: [{ target_user_id: ID, badge_key: '' }, { badge_key: 'streak_7' }],
  },
  'taxon.recompute_rarity': { ok: [{}, { anything: 1 }], bad: [null, 'x', 1], out: [[{ anything: 1 }, {}]] },
  'taxon.toggle_conservation': {
    ok: [
      { taxon_id: ID, flag: 'nom059_status', value: 'Pr' },
      { taxon_id: ID, flag: 'cites_appendix', value: null },
      { taxon_id: ID, flag: 'iucn_category', value: 'VU' },
    ],
    bad: [{ taxon_id: ID, flag: 'endemic', value: 'x' }, { taxon_id: ID, flag: 'iucn_category' }, { taxon_id: ID, flag: 'iucn_category', value: 3 }],
  },
  'feature_flag.toggle': {
    ok: [{ key: 'enforce_two_person_irreversible', value: true }, { key: 'x', value: false }],
    bad: [{ key: '', value: true }, { key: 'x', value: 'true' }, { key: 'x' }],
  },
  'appeal.accept': idOnly('appeal_id'),
  'appeal.reject': {
    ok: [{ appeal_id: ID }, { appeal_id: ID, reviewer_note: 'n'.repeat(500) }],
    bad: [{ appeal_id: ID, reviewer_note: 'n'.repeat(501) }, { reviewer_note: 'x' }],
  },
  'anomaly.acknowledge': {
    ok: [{ anomalyId: ID }, { anomalyId: ID, notes: 'n'.repeat(2000) }],
    bad: [{ anomalyId: ID, notes: 'n'.repeat(2001) }, { anomaly_id: ID }],
  },
  'audit.export': {
    ok: [{}, { from: ISO, to: ISO, actorId: ID, op: 'user_ban', limit: 10000 }, { limit: 1 }],
    bad: [{ from: '2026-12-22' }, { actorId: 'x' }, { limit: 0 }, { limit: 10001 }, { op: 5 }],
  },
  'proposal.create': {
    ok: [
      { targetOp: 'user.merge', targetType: 'user', targetId: ID, payload: { keep_user_id: ID, discard_user_id: ID2, confirmed_same_person: true }, reason: 'same person, verified' },
      { targetOp: 'x', targetType: 'y', targetId: 'z', payload: {}, reason: '12345' },
    ],
    bad: [
      { targetOp: 'x', targetType: 'y', targetId: 'z', payload: {}, reason: '1234' },
      { targetOp: 'x', targetType: 'y', targetId: 'z', payload: [], reason: '12345' },
      { targetOp: 'x', targetType: 'y', targetId: 'z', payload: 'p', reason: '12345' },
      { targetOp: 'x', targetType: 'y', targetId: 'z', reason: '12345' },
      { targetOp: '', targetType: 'y', targetId: 'z', payload: {}, reason: '12345' },
    ],
    out: [[
      { targetOp: 'x', targetType: 'y', targetId: 'z', payload: { a: 1, nested: { b: [1, 2] } }, reason: '12345' },
      { targetOp: 'x', targetType: 'y', targetId: 'z', payload: { a: 1, nested: { b: [1, 2] } }, reason: '12345' },
    ]],
  },
  'proposal.approve': {
    ok: [{ proposalId: ID }, { proposalId: ID, notes: 'ok' }],
    bad: [{ proposalId: 'p' }, { proposalId: ID, notes: 'n'.repeat(2001) }],
  },
  'proposal.reject': {
    ok: [{ proposalId: ID, reason: 'not enough evidence' }],
    bad: [{ proposalId: ID, reason: 'no' }, { proposalId: ID }],
  },
  'webhook.create': {
    ok: [{ url: 'https://hooks.example.org/rastrum', events: ['user_banned'] }, { url: 'https://example.org:8443/a?b=c', events: ['anomaly_created', 'role_granted', 'role_revoked', 'user_unbanned'] }],
    bad: [
      { url: 'http://hooks.example.org/x', events: ['user_banned'] },
      { url: 'not a url', events: ['user_banned'] },
      { url: 'https://hooks.example.org/x', events: [] },
      { url: 'https://hooks.example.org/x', events: ['user_deleted'] },
      { url: 'https://hooks.example.org/x' },
    ],
  },
  'webhook.update': {
    ok: [{ webhookId: ID }, { webhookId: ID, url: 'https://a.example.org/h', events: ['role_granted'], enabled: false }],
    bad: [{ webhookId: ID, url: 'http://a.example.org/h' }, { webhookId: ID, events: [] }, { webhookId: ID, enabled: 'no' }, { url: 'https://a.example.org' }],
  },
  'webhook.delete': idOnly('webhookId'),
  'webhook.test': idOnly('webhookId'),
  'webhook.replay_delivery': idOnly('deliveryId'),
  'health.recompute': { ok: [{}], bad: [null, []] },
  'error.acknowledge': {
    ok: [{ errorId: ID }, { errorId: ID, notes: 'seen' }],
    bad: [{ errorId: 'e' }, { errorId: ID, notes: 'n'.repeat(2001) }],
  },
  'error.acknowledge_bulk': {
    ok: [
      { filters: {} },
      { filters: { functionName: 'identify', code: 'http_5xx', from: ISO, to: ISO, actorId: ID }, notes: 'deploy noise' },
      { filters: { functionName: undefined, code: undefined, from: undefined, to: undefined, actorId: undefined } },
    ],
    bad: [{}, { filters: { from: '2026-12-22 10:00' } }, { filters: { functionName: 'f'.repeat(121) } }, { filters: { actorId: 'a' } }, { filters: null }],
  },
  'user.detail': {
    ok: [{ user_id: ID }, { email: 'ana.lopez+rastrum@example.org' }, { email: 'user@sub.example.com.mx' }, { user_id: ID, email: 'a@b.co' }],
    bad: [{}, { email: 'not-an-email' }, { user_id: 'u' }, { email: '' }],
  },
  'user.merge': {
    ok: [{ keep_user_id: ID, discard_user_id: ID2, confirmed_same_person: true }],
    bad: [{ keep_user_id: ID, discard_user_id: ID2, confirmed_same_person: false }, { keep_user_id: ID, discard_user_id: ID2 }, { keep_user_id: ID, discard_user_id: ID2, confirmed_same_person: 'true' }],
  },
  'expert_app.approve': idOnly('application_id'),
  'expert_app.reject': {
    ok: [{ application_id: ID, reviewer_note: 'needs references' }],
    bad: [{ application_id: ID, reviewer_note: '' }, { application_id: ID }],
  },
  'pool.approve': idOnly('pool_id'),
};

Deno.test('admin payload schemas: every action has cases', () => {
  assertEquals(Object.keys(CASES).sort(), Object.keys(HANDLERS).sort());
});

for (const [action, c] of Object.entries(CASES)) {
  Deno.test(`admin payload schema ${action}: accepts and rejects what it did`, () => {
    const schema = HANDLERS[action].payloadSchema;
    for (const p of c.ok) assertEquals(schema.safeParse(p).success, true, `${action} should accept ${JSON.stringify(p)}`);
    for (const p of c.bad) assertEquals(schema.safeParse(p).success, false, `${action} should reject ${JSON.stringify(p)}`);
    for (const [input, output] of c.out ?? []) {
      const r = schema.safeParse(input);
      assertEquals(r.success && r.data, output, `${action} output for ${JSON.stringify(input)}`);
    }
  });
}

Deno.test('admin payload schemas: a rejection names the field', () => {
  const r = HANDLERS['user.ban'].payloadSchema.safeParse({ target_user_id: 'x', duration_hours: 1 });
  assertEquals(r.success, false);
  if (!r.success) {
    assertEquals(r.error.issues.map((i) => i.path), [['target_user_id']]);
    assertEquals(typeof r.error.issues[0].message, 'string');
  }
});
