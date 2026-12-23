/**
 * Every notification kind the database allows, and every kind a trigger,
 * SQL function or Edge Function writes, has a sentence in English and
 * Spanish and a place to lead to. Before this, `comment` and the ban and
 * appeal kinds showed as an empty row with only the time.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';
import {
  KNOWN_KINDS, VIEW_KEYS, notificationActorId, notificationView, type NotificationLike,
} from '../../src/lib/notification-view';
import { ROOT, functionWrites, lastCheckValues, sqlNotificationKinds } from './helpers/notification-writers';

const LABELS = {
  en: (en as unknown as { socialgraph: { inbox: Record<string, string> } }).socialgraph.inbox,
  es: (es as unknown as { socialgraph: { inbox: Record<string, string> } }).socialgraph.inbox,
};

const OBS = '00000000-0000-4000-8000-0000000000aa';
const ACTOR = '00000000-0000-4000-8000-0000000000bb';

/** A payload as its writer sends it (see the writer named in each comment). */
const SAMPLE: Record<string, Record<string, unknown>> = {
  follow: { actor_id: ACTOR, tier: 'follower', status: 'accepted' },          // notify_follow trigger
  follow_accepted: { actor_id: ACTOR, tier: 'follower' },                     // notify_follow trigger
  reaction: { actor_id: ACTOR, target_type: 'observation', target_id: OBS, kind: 'fave' }, // notify_reaction
  comment: { comment_id: 'c1', observation_id: OBS, commenter_id: ACTOR },    // notify_comment trigger
  mention: { actor_id: ACTOR, observation_id: OBS },
  identification: { observation_id: OBS },
  badge: { badge_key: 'first_obs' },
  digest: {},
  vertex_token_expiring: { credential_id: 'x' },
  ban_received: { ban_id: 'b1', expires_at: null, reason: 'spam', appealable: true }, // admin user.ban
  ban_lifted: { ban_id: 'b1', revoke_reason: 'appeal accepted' },             // admin appeal.accept / user.unban
  appeal_rejected: { ban_id: 'b1', appeal_id: 'a1', reviewer_note: 'still spam' }, // admin appeal.reject
  expert_id_lottery_win: { pool: 12 },                                        // weekly-expert-lottery
  ops_watch_stale: { job: 'ops-heartbeat', last_ok_at: '2026-12-01T00:00:00Z' },
  project_owner: { project_id: 'p1', slug: 'reserva' },                       // delete_account
};

const allowed = lastCheckValues('notifications_kind_check', 'kind');
const written = new Map([...functionWrites('notifications', 'kind'), ...sqlNotificationKinds()]);

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
}

describe('notification kinds: read from the schema and the writers', () => {
  it('finds the kinds (sanity)', () => {
    expect(allowed.has('comment')).toBe(true);
    expect(written.has('comment')).toBe(true);
    expect(written.has('ban_received')).toBe(true);
    expect(written.has('appeal_rejected')).toBe(true);
  });

  it('the inbox knows every kind the CHECK allows and every kind anything writes', () => {
    const known = new Set<string>(KNOWN_KINDS);
    const missing = [...new Set([...allowed, ...written.keys()])].filter((k) => !known.has(k));
    expect(missing, 'add the kind to src/lib/notification-view.ts with a sentence and a link').toEqual([]);
  });
});

describe.each(['en', 'es'] as const)('every kind has a sentence and a link (%s)', (lang) => {
  const labels = LABELS[lang];

  it.each([...KNOWN_KINDS])('%s', (kind) => {
    const n: NotificationLike = { kind, payload: SAMPLE[kind] ?? {} };
    const v = notificationView(n, lang, 'someone');
    const text = labels[v.key];
    expect(text, `socialgraph.inbox.${v.key}`).toBeTruthy();
    expect(v.href, `${kind} leads nowhere`).toBeTruthy();
    // The sentence takes exactly the values the view fills in.
    const wanted = [...Object.keys(v.vars), ...(v.namesActor ? ['actor'] : [])].sort();
    expect(placeholders(text)).toEqual(wanted);
    if (v.namesActor) expect(notificationActorId(n)).toBe(ACTOR);
  });

  it('every sentence key the view can return exists', () => {
    expect(VIEW_KEYS.filter((k) => !labels[k])).toEqual([]);
  });

  it('a kind it does not know gets a plain sentence, never an empty row', () => {
    const v = notificationView({ kind: 'something_new', payload: { x: 1 } }, lang);
    expect(v.key).toBe('kind_unknown');
    expect(labels.kind_unknown.length).toBeGreaterThan(5);
  });
});

describe('where the rows lead', () => {
  it('a comment opens the observation at its comments, its author named by commenter_id', () => {
    const n = { kind: 'comment', payload: SAMPLE.comment };
    expect(notificationView(n, 'es').href).toBe(`/share/obs/?id=${OBS}#comments`);
    expect(notificationActorId(n)).toBe(ACTOR);
    expect(notificationView({ kind: 'comment', payload: { ...SAMPLE.comment, is_reply: true } }, 'en').key).toBe('kind_comment_reply');
  });

  it('a suspension shows its reason and opens the appeal page, in both languages', () => {
    const v = notificationView({ kind: 'ban_received', payload: SAMPLE.ban_received }, 'en');
    expect(v).toMatchObject({ key: 'kind_ban_received', vars: { reason: 'spam' }, href: '/en/profile/appeal/' });
    expect(notificationView({ kind: 'ban_received', payload: SAMPLE.ban_received }, 'es').href).toBe('/es/perfil/apelar/');
    expect(notificationView({ kind: 'ban_received', payload: { ban_id: 'b1' } }, 'en').key).toBe('kind_ban_received_no_reason');
    expect(notificationView({ kind: 'appeal_rejected', payload: SAMPLE.appeal_rejected }, 'es'))
      .toMatchObject({ vars: { note: 'still spam' }, href: '/es/perfil/apelar/' });
  });

  it('the appeal page the links name exists in both languages', () => {
    for (const page of ['src/pages/en/profile/appeal/index.astro', 'src/pages/es/perfil/apelar/index.astro']) {
      expect(readFileSync(join(ROOT, page), 'utf8')).toMatch(/AppealView/);
    }
  });

  it('the observation page has the #comments anchor the links use', () => {
    expect(readFileSync(join(ROOT, 'src/components/Comments.astro'), 'utf8')).toMatch(/id="comments"/);
  });
});

describe('the inbox uses the view, and names come from member_profiles', () => {
  const view = readFileSync(join(ROOT, 'src/components/InboxView.astro'), 'utf8');

  it('renders through notificationView and passes every key', () => {
    expect(view).toMatch(/notificationView\(/);
    expect(view).toMatch(/VIEW_KEYS\.map/);
  });

  it('reads no name from users directly', () => {
    expect(view).not.toMatch(/from\('users'\)/);
    expect(view).toMatch(/memberProfiles\(/);
  });
});
