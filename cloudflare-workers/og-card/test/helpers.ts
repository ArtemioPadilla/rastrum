import { vi } from 'vitest';

export const OBS_ID = '0b5c3d4e-1f2a-4b3c-8d9e-0123456789ab';

export interface Chunk {
  type: string;
  data: Uint8Array;
  crc: number;
}

export function readChunks(png: Uint8Array): Chunk[] {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Chunk[] = [];
  let o = 8;
  while (o < png.length) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    chunks.push({ type, data: png.subarray(o + 8, o + 8 + len), crc: dv.getUint32(o + 8 + len) });
    o += 12 + len;
  }
  return chunks;
}

export async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function supabaseRow(overrides: Record<string, unknown> = {}) {
  return {
    id: OBS_ID,
    observed_at: '2026-03-14T17:30:00Z',
    obscure_level: 'none',
    state_province: 'Oaxaca',
    identifications: [
      { scientific_name: 'Quercus rugosa', is_primary: false },
      { scientific_name: 'Ambystoma mexicanum', is_primary: true },
    ],
    users: { display_name: 'Ana Pérez', username: 'ana', profile_public: true },
    ...overrides,
  };
}

export function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init);
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

export class MemoryKV {
  store = new Map<string, string>();
  puts: Array<[string, string]> = [];
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.puts.push([key, value]);
    this.store.set(key, value);
  }
}
