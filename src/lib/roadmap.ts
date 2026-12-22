/**
 * What the roadmap and tasks pages derive from docs/progress.json, so
 * both say the same thing: a phase is shipped when all its items are done.
 */
export type PhaseTone = 'shipped' | 'partial' | 'active' | 'planned';

export interface ToneItem {
  done: boolean;
  blocked: boolean;
}

/** All done → shipped; some done and the rest blocked → partial; some done → active; none → planned. */
export function phaseTone(items: ToneItem[]): PhaseTone {
  const done = items.filter(i => i.done).length;
  if (items.length > 0 && done === items.length) return 'shipped';
  if (done === 0) return 'planned';
  return items.every(i => i.done || i.blocked) ? 'partial' : 'active';
}

export const SUBTASK_STATUSES = ['done', 'in_progress', 'blocked', 'planned', 'on_hold'] as const;
export type SubtaskStatus = (typeof SUBTASK_STATUSES)[number];
