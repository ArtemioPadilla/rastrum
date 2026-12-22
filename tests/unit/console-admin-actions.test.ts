/**
 * The console and the admin dispatcher agree on what actions exist.
 *
 *   - every action the console sends (through adminClient or a callAdmin
 *     helper) is registered in supabase/functions/admin/handlers/index.ts;
 *   - every registered action has a console caller, or is listed below with
 *     the reason it has none;
 *   - WRITE_ACTIONS and the irreversible list name only registered actions,
 *     and the console's copy of the irreversible list matches the function's.
 *
 * An action with no handler fails at run time with "unknown action"; a
 * handler with no caller is a tool nobody can use. Both fail here instead.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

/** Registered, with no console caller on purpose. Remove an entry once a caller exists. */
const NO_CONSOLE_CALLER: Record<string, string> = {
  'pool.approve': 'pending platform pools have no console list yet (owner decision)',
  'user.merge': 'no console surface; the merge function needs repair first (owner decision)',
  'sensitive_read.user_audit': 'no console surface for a user\'s audit trail yet (owner decision)',
};

function dispatcherActions(): Set<string> {
  const src = read('supabase/functions/admin/handlers/index.ts');
  return new Set([...src.matchAll(/^\s+'([a-z_]+\.[a-z_]+)':\s*\w+/gm)].map((m) => m[1]));
}

/** adminClient method path (e.g. "observation.hide") -> the action it sends. */
function clientWrappers(): Map<string, string> {
  const src = read('src/lib/admin-client.ts');
  const body = src.slice(src.indexOf('export const adminClient = {'));
  const map = new Map<string, string>();
  let group: string | null = null;
  let method: string | null = null;
  for (const line of body.split('\n')) {
    const g = line.match(/^ {2}(\w+): \{\s*$/);
    if (g) { group = g[1]; continue; }
    if (/^ {2}\},?\s*$/.test(line)) { group = null; continue; }
    const top = line.match(/^ {2}(\w+): \(/);
    if (top) { group = null; method = top[1]; }
    const m = line.match(/^ {4}(\w+): \(/);
    if (m && group) method = `${group}.${m[1]}`;
    const call = line.match(/\bcall(?:<[^>]*>)?\('([a-z_]+\.[a-z_]+)'/);
    if (call && method) { map.set(method, call[1]); method = null; }
  }
  return map;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.(ts|astro)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(rel);
  }
  return out;
}

function consoleCallers(): Map<string, string[]> {
  const wrappers = clientWrappers();
  const callers = new Map<string, string[]>();
  const add = (action: string, file: string) => callers.set(action, [...(callers.get(action) ?? []), file]);
  for (const file of sourceFiles('src')) {
    if (file.endsWith('admin-client.ts')) continue;
    const src = read(file);
    for (const m of src.matchAll(/adminClient\.([\w.]+)\(/g)) {
      const action = wrappers.get(m[1]);
      if (!action) add(`<unknown adminClient.${m[1]}>`, relative(ROOT, join(ROOT, file)));
      else add(action, file);
    }
    for (const m of src.matchAll(/callAdmin\(\s*'([a-z_]+\.[a-z_]+)'/g)) add(m[1], file);
  }
  return callers;
}

describe('console and admin dispatcher actions', () => {
  const registered = dispatcherActions();
  const callers = consoleCallers();

  it('parses the inputs (sanity)', () => {
    expect(registered.size).toBeGreaterThanOrEqual(40);
    expect(clientWrappers().size).toBeGreaterThanOrEqual(35);
    expect(callers.size).toBeGreaterThanOrEqual(30);
  });

  it('every action the console sends is registered', () => {
    const missing = [...callers].filter(([a]) => !registered.has(a)).map(([a, f]) => `${a} (${f.join(', ')})`);
    expect(missing).toEqual([]);
  });

  it('every adminClient wrapper sends a registered action', () => {
    const bad = [...clientWrappers()].filter(([, a]) => !registered.has(a)).map(([m, a]) => `${m} -> ${a}`);
    expect(bad).toEqual([]);
  });

  it('every registered action has a console caller, or a stated reason not to', () => {
    const orphans = [...registered].filter((a) => !callers.has(a) && !(a in NO_CONSOLE_CALLER));
    expect(orphans).toEqual([]);
  });

  it('the no-caller list is current', () => {
    const stale = Object.keys(NO_CONSOLE_CALLER).filter((a) => !registered.has(a) || callers.has(a));
    expect(stale).toEqual([]);
  });

  it('WRITE_ACTIONS and the irreversible lists name registered actions, and the two irreversible lists agree', () => {
    const index = read('supabase/functions/admin/index.ts');
    const writes = index.slice(index.indexOf('const WRITE_ACTIONS'), index.indexOf(']);', index.indexOf('const WRITE_ACTIONS')));
    const writeActions = [...writes.matchAll(/'([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1]);
    expect(writeActions.filter((a) => !registered.has(a))).toEqual([]);

    const fn = read('supabase/functions/admin/_shared/irreversible.ts');
    const fnList = [...fn.slice(fn.indexOf('IRREVERSIBLE_OPS = [')).split('] as const')[0].matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
    const ui = read('src/components/ConsoleSlideOver.astro');
    const uiList = [...ui.slice(ui.indexOf('IRREVERSIBLE_ACTIONS = new Set([')).split(']);')[0].matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
    expect(fnList.length).toBeGreaterThan(0);
    expect([...uiList].sort()).toEqual([...fnList].sort());
    expect(fnList.filter((a) => !registered.has(a))).toEqual([]);
  });

  it('every handler that declares itself irreversible is gated, and every gated op can be proposed and approved', () => {
    const fn = read('supabase/functions/admin/_shared/irreversible.ts');
    const gated = new Set([...fn.slice(fn.indexOf('IRREVERSIBLE_OPS = [')).split('] as const')[0].matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]));

    // action key -> the handler file it is registered from
    const index = read('supabase/functions/admin/handlers/index.ts');
    const fileOf = new Map([...index.matchAll(/import \{ (\w+) \} from '\.\/([\w-]+)\.ts'/g)].map((m) => [m[1], m[2]]));
    const declared = [...index.matchAll(/^\s+'([a-z_]+\.[a-z_]+)':\s*(\w+)/gm)]
      .filter(([, , v]) => /^\s*irreversible:\s*true\b/m.test(read(`supabase/functions/admin/handlers/${fileOf.get(v)}.ts`)))
      .map(([, action]) => action);
    expect(declared).toContain('user.merge');
    expect(declared.filter((a) => !gated.has(a))).toEqual([]);

    // proposal.create stores HANDLERS[action].op; proposal.approve maps it back.
    const create = read('supabase/functions/admin/handlers/proposal-create.ts');
    const approve = read('supabase/functions/admin/handlers/proposal-approve.ts');
    const pairs = (src: string, start: string) =>
      [...src.slice(src.indexOf(start)).split('};')[0].matchAll(/'?([a-z_.]+)'?:\s*'([a-z_.]+)'/g)].map((m): [string, string] => [m[1], m[2]]);
    const toOp = new Map(pairs(create, 'AUDIT_OP_BY_ACTION'));
    const toAction = new Map(pairs(approve, 'ACTION_BY_AUDIT_OP'));
    for (const action of gated) {
      const v = [...index.matchAll(new RegExp(`'${action.replace('.', '\\.')}':\\s*(\\w+)`, 'g'))][0]?.[1];
      const handlerOp = read(`supabase/functions/admin/handlers/${fileOf.get(v!)}.ts`).match(/^\s*op:\s*'([a-z_.]+)'/m)?.[1];
      expect(toOp.get(action), action).toBe(handlerOp);
      expect(toAction.get(handlerOp!), action).toBe(action);
    }
  });
});
