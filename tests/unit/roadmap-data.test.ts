/**
 * docs/progress.json and docs/tasks.json drive /docs/roadmap/ and
 * /docs/tasks/. Keep them honest and in step:
 *   - every roadmap item has a boolean `done`, both languages, and an entry
 *     in tasks.json in the same phase (and the other way round);
 *   - free text about an item lives in `note`/`note_es`, never in a
 *     `status` the pages could mistake for a state;
 *   - subtasks use the known states, carry both languages, and no item
 *     lists the same subtask twice;
 *   - an item marked done has at least one subtask done;
 *   - the "At a glance" table in docs/tasks.md matches the data.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { phaseTone, SUBTASK_STATUSES } from '../../src/lib/roadmap';

const ROOT = join(__dirname, '../..');
type ProgressItem = { id: string; label?: string; label_es?: string; done?: unknown; status?: unknown; blocked_by?: string };
type Phase = { name: string; items: ProgressItem[] };
type Subtask = { label_en?: string; label_es?: string; status?: string };
type TaskItem = { phase: string; title_en?: string; title_es?: string; subtasks: Subtask[] };

const progress = JSON.parse(readFileSync(join(ROOT, 'docs/progress.json'), 'utf8')) as { phases: Record<string, Phase> };
const tasks = JSON.parse(readFileSync(join(ROOT, 'docs/tasks.json'), 'utf8')) as { items: Record<string, TaskItem> };
const tasksMd = readFileSync(join(ROOT, 'docs/tasks.md'), 'utf8');

const items = Object.entries(progress.phases).flatMap(([phase, p]) => p.items.map((it) => ({ phase, it })));

describe('docs/progress.json items', () => {
  it('have a boolean done and labels in both languages', () => {
    const bad = items
      .filter(({ it }) => typeof it.done !== 'boolean' || !it.label?.trim() || !it.label_es?.trim())
      .map(({ it }) => it.id);
    expect(bad).toEqual([]);
  });

  it('keep free text in note, not in status', () => {
    expect(items.filter(({ it }) => 'status' in it).map(({ it }) => it.id)).toEqual([]);
  });

  it('each have a tasks.json entry in the same phase, and tasks.json has no others', () => {
    const missing = items.filter(({ phase, it }) => tasks.items[it.id]?.phase !== phase).map(({ it }) => it.id);
    expect(missing).toEqual([]);
    const ids = new Set(items.map(({ it }) => it.id));
    expect(Object.keys(tasks.items).filter((id) => !ids.has(id))).toEqual([]);
  });

  it('are not done while every subtask is still pending', () => {
    const bad = items
      .filter(({ it }) => it.done === true)
      .filter(({ it }) => {
        const subs = tasks.items[it.id]?.subtasks ?? [];
        return subs.length > 0 && !subs.some((s) => s.status === 'done');
      })
      .map(({ it }) => it.id);
    expect(bad).toEqual([]);
  });
});

describe('docs/tasks.json subtasks', () => {
  const all = Object.entries(tasks.items);

  it('use a known state and both languages', () => {
    const bad = all.flatMap(([id, t]) =>
      t.subtasks
        .filter((s) => !(SUBTASK_STATUSES as readonly string[]).includes(s.status ?? '') || !s.label_en?.trim() || !s.label_es?.trim())
        .map((s) => `${id}: ${s.label_en ?? '?'} (${s.status ?? 'no status'})`),
    );
    expect(bad).toEqual([]);
  });

  it('are not listed twice in one item', () => {
    const dup = all.flatMap(([id, t]) =>
      (['label_en', 'label_es'] as const).flatMap((lang) => {
        const labels = t.subtasks.map((s) => s[lang]);
        return labels.filter((l, i) => labels.indexOf(l) !== i).map((l) => `${id} (${lang}): ${l}`);
      }),
    );
    expect(dup).toEqual([]);
  });
});

describe('derived views', () => {
  it('phaseTone: shipped only when everything is done', () => {
    const d = { done: true, blocked: false };
    const open = { done: false, blocked: false };
    const blocked = { done: false, blocked: true };
    expect(phaseTone([d, d])).toBe('shipped');
    expect(phaseTone([d, open])).toBe('active');
    expect(phaseTone([d, blocked])).toBe('partial');
    expect(phaseTone([open, blocked])).toBe('planned');
    expect(phaseTone([])).toBe('planned');
  });

  it('docs/tasks.md "At a glance" counts match progress.json', () => {
    const want = Object.entries(progress.phases).map(([phase, p]) => {
      const done = p.items.filter((i) => i.done === true).length;
      return `${phase}: ${done} / ${p.items.length}`;
    });
    const got = [...tasksMd.matchAll(/^\| (v[\d.x]+) \| [^|]+ \| [^|]+ \| (\d+) \/ (\d+) \|$/gm)].map(
      (m) => `${m[1]}: ${m[2]} / ${m[3]}`,
    );
    expect(got).toEqual(want);
  });

  it('docs/tasks.md marks each item as the data does', () => {
    const done = new Map(items.map(({ it }) => [it.id, it.done === true]));
    const wrong = [...tasksMd.matchAll(/^- `([\w.-]+)` .*_\((✓ done|· planned|· in_progress|! blocked|‖ on hold)[^\n]*$/gm)]
      .filter((m) => done.has(m[1]) && done.get(m[1]) !== (m[2] === '✓ done'))
      .map((m) => `${m[1]}: tasks.md says "${m[2]}"`);
    expect(wrong).toEqual([]);
  });

  it('the tasks page lists every roadmap phase', () => {
    const view = readFileSync(join(ROOT, 'src/components/TasksView.astro'), 'utf8');
    expect(view).toContain('Object.keys(progressData.phases)');
  });
});
