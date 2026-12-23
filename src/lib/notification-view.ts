/**
 * What the inbox shows for a notification: which sentence (an i18n key
 * under socialgraph.inbox), what goes into it, who the actor is and where
 * the row leads. Pure, so every kind the database can write is tested
 * against it (tests/unit/notification-kinds-view.test.ts). A kind this
 * file does not know still gets a sentence (kind_unknown), never an empty
 * row.
 */

export type Lang = 'en' | 'es';

export interface NotificationLike {
  kind: string;
  payload: Record<string, unknown> | null;
}

export interface NotificationView {
  /** Key under socialgraph.inbox. */
  key: string;
  /** Filled into {{reason}} / {{note}}: text a moderator wrote, shown escaped. */
  vars: Record<string, string>;
  /** Where the row leads; null when there is nowhere to go. */
  href: string | null;
  /** Whether the sentence names the actor ({{actor}}). */
  namesActor: boolean;
}

/** Every kind the inbox has its own sentence for. */
export const KNOWN_KINDS = [
  'follow', 'follow_accepted', 'reaction', 'comment', 'mention',
  'identification', 'badge', 'digest', 'vertex_token_expiring',
  'ban_received', 'ban_lifted', 'appeal_rejected',
  'expert_id_lottery_win', 'ops_watch_stale', 'project_owner',
] as const;

function str(p: Record<string, unknown>, k: string): string {
  const v = p[k];
  return typeof v === 'string' ? v.trim() : '';
}

/** The member a notification is about: who followed, reacted or commented. */
export function notificationActorId(n: NotificationLike): string | null {
  const p = n.payload ?? {};
  return str(p, 'actor_id') || str(p, 'commenter_id') || null;
}

const profile = (lang: Lang) => (lang === 'es' ? '/es/perfil/' : '/en/profile/');
const appeal = (lang: Lang) => (lang === 'es' ? '/es/perfil/apelar/' : '/en/profile/appeal/');
const observation = (id: string, hash = '') => `/share/obs/?id=${encodeURIComponent(id)}${hash}`;

export function notificationView(n: NotificationLike, lang: Lang, actorUsername: string | null = null): NotificationView {
  const p = n.payload ?? {};
  const obsId = str(p, 'observation_id') || (str(p, 'target_type') === 'observation' ? str(p, 'target_id') : '');
  const actorProfile = actorUsername
    ? `${profile(lang)}u/?username=${encodeURIComponent(actorUsername)}`
    : null;
  const view = (key: string, href: string | null, namesActor = false, vars: Record<string, string> = {}): NotificationView =>
    ({ key, href, namesActor, vars });

  switch (n.kind) {
    case 'follow':
      // A pending follow is a request, not a new follower.
      return view(p.status === 'pending' ? 'kind_follow_request' : 'kind_follow', actorProfile, true);
    case 'follow_accepted':
      return view('kind_follow_accepted', actorProfile, true);
    case 'reaction':
      return view('kind_reaction', obsId ? observation(obsId) : null, true);
    case 'comment':
      return view(p.is_reply === true ? 'kind_comment_reply' : 'kind_comment',
        obsId ? observation(obsId, '#comments') : null, true);
    case 'mention':
      return view('kind_mention', obsId ? observation(obsId, '#comments') : null, true);
    case 'identification':
      return view('kind_identification', obsId ? observation(obsId) : null);
    case 'badge':
      return view('kind_badge', profile(lang));
    case 'digest':
      return view('kind_digest', profile(lang));
    case 'vertex_token_expiring':
      return view('kind_vertex_token_expiring', lang === 'es' ? '/es/perfil/patrocinios/' : '/en/profile/sponsoring/');
    case 'ban_received': {
      const reason = str(p, 'reason');
      return view(reason ? 'kind_ban_received' : 'kind_ban_received_no_reason', appeal(lang), false, reason ? { reason } : {});
    }
    case 'ban_lifted':
      return view('kind_ban_lifted', profile(lang));
    case 'appeal_rejected': {
      const note = str(p, 'reviewer_note');
      return view(note ? 'kind_appeal_rejected' : 'kind_appeal_rejected_no_note', appeal(lang), false, note ? { note } : {});
    }
    case 'expert_id_lottery_win': {
      const pool = p.pool;
      const counted = typeof pool === 'number' && Number.isInteger(pool) && pool > 0;
      return view(counted ? 'kind_validator_thanks' : 'kind_validator_thanks_no_count', profile(lang), false,
        counted ? { n: String(pool) } : {});
    }
    case 'ops_watch_stale':
      return view('kind_ops_watch_stale', 'https://github.com/ArtemioPadilla/rastrum/actions/workflows/ops-heartbeat.yml');
    case 'project_owner': {
      const slug = str(p, 'slug');
      return view('kind_project_owner',
        slug ? `/${lang === 'es' ? 'es/proyectos' : 'en/projects'}/detail/?slug=${encodeURIComponent(slug)}` : null);
    }
    default:
      return view('kind_unknown', null);
  }
}

/** Every sentence key notificationView can return. */
export const VIEW_KEYS = [
  'kind_follow', 'kind_follow_request', 'kind_follow_accepted', 'kind_reaction',
  'kind_comment', 'kind_comment_reply', 'kind_mention', 'kind_identification',
  'kind_badge', 'kind_digest', 'kind_vertex_token_expiring',
  'kind_ban_received', 'kind_ban_received_no_reason', 'kind_ban_lifted',
  'kind_appeal_rejected', 'kind_appeal_rejected_no_note',
  'kind_validator_thanks', 'kind_validator_thanks_no_count',
  'kind_ops_watch_stale', 'kind_project_owner', 'kind_unknown',
] as const;
