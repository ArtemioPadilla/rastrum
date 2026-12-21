import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpcMock = vi.fn();
vi.mock('./supabase', () => ({ getSupabase: () => ({ rpc: rpcMock }) }));

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTool, listTools, toolDefinitions } from './chat-tools';

beforeEach(() => {
  rpcMock.mockReset();
});

describe('chat-tools', () => {
  it('exposes the registered tools', () => {
    const names = listTools().map(t => t.name).sort();
    expect(names).toEqual([
      'find_camera_stations',
      'find_location',
      'find_observations',
      'find_observers',
      'find_projects',
      'find_species',
    ]);
  });

  it('toolDefinitions is a JSON-shaped string for the system prompt', () => {
    const defs = toolDefinitions();
    expect(typeof defs).toBe('string');
    expect(defs).toContain('find_observations');
    expect(defs).toContain('find_species');
  });

  it('runTool: unknown name returns error', async () => {
    const r = await runTool({ name: 'unknown', args: {} });
    expect(r).toEqual({ error: 'unknown_tool' });
  });

  it('runTool: invalid args returns invalid_args', async () => {
    const r = await runTool({ name: 'find_observations', args: { p_filters: 'not an object' } });
    expect(r).toMatchObject({ error: 'invalid_args' });
  });

  it('runTool: dispatches a valid call and returns ok', async () => {
    rpcMock.mockResolvedValue({ data: [{ id: 'a' }], error: null });
    const r = await runTool({ name: 'find_species', args: { p_query: 'magnolia', p_limit: 5 } });
    expect(rpcMock).toHaveBeenCalledWith('chat_find_species', { p_query: 'magnolia', p_limit: 5 });
    expect(r).toEqual({ ok: true, data: [{ id: 'a' }] });
  });

  it('runTool: RPC error → bare {error: "network"}, never the database text', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: 'permission denied for function chat_find_species' } });
    const r = await runTool({ name: 'find_species', args: { p_query: 'x' } });
    expect(r).toEqual({ error: 'network' });
    expect(JSON.stringify(r)).not.toContain('permission');
  });

  it('runTool: thrown promise → bare {error: "offline"}', async () => {
    rpcMock.mockRejectedValue(new Error('Failed to fetch'));
    const r = await runTool({ name: 'find_species', args: { p_query: 'x' } });
    expect(r).toEqual({ error: 'offline' });
  });

  it('signed out: only find_location is offered', () => {
    expect(listTools({ signedIn: false }).map((t) => t.name)).toEqual(['find_location']);
    expect(JSON.parse(toolDefinitions({ signedIn: false })).map((t: { name: string }) => t.name)).toEqual(['find_location']);
    expect(listTools({ signedIn: true }).length).toBeGreaterThan(5);
  });

  it('signed out: a signed-in-only tool is refused without calling the database', async () => {
    rpcMock.mockClear();
    const r = await runTool({ name: 'find_species', args: { p_query: 'x' } }, { signedIn: false });
    expect(r).toEqual({ error: 'auth_required' });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('signed out: find_location still runs', async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });
    const r = await runTool({ name: 'find_location', args: { p_query: 'Oaxaca' } }, { signedIn: false });
    expect(r).toEqual({ ok: true, data: [] });
  });

  it('find_observations validates radius_km is a number', async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });
    const ok = await runTool({
      name: 'find_observations',
      args: { p_filters: { radius_km: 25 }, p_limit: 10 },
    });
    expect(ok).toMatchObject({ ok: true });

    const bad = await runTool({
      name: 'find_observations',
      args: { p_filters: { radius_km: 'far' } },
    });
    expect(bad).toMatchObject({ error: 'invalid_args' });
  });

  it("each tool's anon flag matches the schema: offered signed out only if anon may execute its RPC", () => {
    const schema = readFileSync(join(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');
    for (const t of listTools()) {
      const rpc = `chat_${t.name}`;
      expect(schema, rpc).toContain(`FUNCTION public.${rpc}(`);
      const anonGrant = new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${rpc}\\([^)]*\\)[^;]*\\banon\\b`).test(schema);
      expect(!!t.anon, rpc).toBe(anonGrant);
    }
  });
});
