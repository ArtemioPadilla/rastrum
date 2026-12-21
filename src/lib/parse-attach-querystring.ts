import { ENTITY_KINDS, type EntityKind } from './chat-entities/types';

const KINDS: ReadonlySet<string> = new Set(ENTITY_KINDS);

export function parseAttachQuerystring(value: string | null): { kind: EntityKind; id: string } | null {
  if (!value) return null;
  const colon = value.indexOf(':');
  if (colon <= 0 || colon === value.length - 1) return null;
  const kind = value.slice(0, colon);
  const id = value.slice(colon + 1);
  if (!KINDS.has(kind)) return null;
  if (!id) return null;
  return { kind: kind as EntityKind, id };
}
