/**
 * Runs the real public/sw.js in a node:vm context with fake Cache Storage,
 * clients, registration and network, so tests exercise the shipped
 * service worker instead of a copy of it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const SW_SOURCE = readFileSync(join(__dirname, '../../public/sw.js'), 'utf8');

type Listener = (event: unknown) => void;

function keyOf(req: Request | string): string {
  return typeof req === 'string' ? new URL(req, 'https://rastrum.org/').href : req.url;
}

export class FakeCache {
  readonly store = new Map<string, Response>();
  async match(req: Request | string): Promise<Response | undefined> {
    return this.store.get(keyOf(req))?.clone();
  }
  async put(req: Request | string, res: Response): Promise<void> {
    this.store.set(keyOf(req), res.clone());
  }
  async delete(req: Request | string): Promise<boolean> {
    return this.store.delete(keyOf(req));
  }
  async keys(): Promise<Request[]> {
    return [...this.store.keys()].map((u) => new Request(u));
  }
}

export class FakeCacheStorage {
  readonly buckets = new Map<string, FakeCache>();
  async open(name: string): Promise<FakeCache> {
    let c = this.buckets.get(name);
    if (!c) { c = new FakeCache(); this.buckets.set(name, c); }
    return c;
  }
  async match(req: Request | string): Promise<Response | undefined> {
    for (const c of this.buckets.values()) {
      const hit = await c.match(req);
      if (hit) return hit;
    }
    return undefined;
  }
  async keys(): Promise<string[]> { return [...this.buckets.keys()]; }
  async delete(name: string): Promise<boolean> { return this.buckets.delete(name); }
  clear(): void { this.buckets.clear(); }
}

export interface FakeClient {
  url: string;
  messages: unknown[];
  postMessage(msg: unknown): void;
}

export function fakeClient(url = 'https://rastrum.org/es/'): FakeClient {
  const messages: unknown[] = [];
  return { url, messages, postMessage: (m: unknown) => { messages.push(m); } };
}

export interface ShownNotification { title: string; options: Record<string, unknown> }

export interface SwHarness {
  caches: FakeCacheStorage;
  clients: FakeClient[];
  notifications: ShownNotification[];
  /** Requests that reached the network. */
  networkRequests: Request[];
  /** Replace to change what the network answers. */
  network: (req: Request) => Promise<Response>;
  /** Dispatches a fetch event; undefined when the worker did not respond. */
  fetch(req: Request): Promise<Response | undefined>;
  message(data: unknown): void;
  push(data?: unknown): Promise<void>;
  /** Reads a top-level binding of sw.js, e.g. `pmtilesBufferMemo`. */
  read<T>(expr: string): T;
  /** Waits for queued postMessage broadcasts to land. */
  settle(): Promise<void>;
}

export function loadServiceWorker(origin = 'https://rastrum.org'): SwHarness {
  const listeners = new Map<string, Listener[]>();
  const caches = new FakeCacheStorage();
  const clients: FakeClient[] = [];
  const notifications: ShownNotification[] = [];
  const networkRequests: Request[] = [];

  const harness = {
    caches,
    clients,
    notifications,
    networkRequests,
    network: async () => new Response('network', { status: 599 }),
  } as unknown as SwHarness;

  const sandbox: Record<string, unknown> = {
    console, URL, Request, Response, Headers, File, performance,
    setTimeout, clearTimeout, Promise,
    location: new URL(origin + '/'),
    caches,
    fetch: (input: Request | string) => {
      const req = typeof input === 'string' ? new Request(input) : input;
      networkRequests.push(req);
      return harness.network(req);
    },
    addEventListener: (type: string, fn: Listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    skipWaiting: async () => {},
    clients: {
      matchAll: async () => clients,
      claim: async () => {},
    },
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => {
        notifications.push({ title, options });
      },
    },
  };
  // Read through so vi.setSystemTime reaches the worker.
  Object.defineProperty(sandbox, 'Date', { get: () => globalThis.Date });
  const ctx = vm.createContext(sandbox);
  sandbox.self = ctx;
  vm.runInContext(SW_SOURCE, ctx, { filename: 'public/sw.js' });

  const emit = (type: string, event: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };

  harness.fetch = async (request: Request) => {
    let responded: Promise<Response> | undefined;
    emit('fetch', {
      request,
      respondWith: (p: Response | Promise<Response>) => { responded = Promise.resolve(p); },
      waitUntil: () => {},
    });
    return responded;
  };
  harness.message = (data: unknown) => emit('message', { data });
  harness.push = async (data?: unknown) => {
    const waits: Promise<unknown>[] = [];
    emit('push', {
      data: data === undefined ? null : { json: () => data },
      waitUntil: (p: Promise<unknown>) => { waits.push(p); },
    });
    await Promise.all(waits);
  };
  harness.read = <T>(expr: string) => vm.runInContext(expr, ctx) as T;
  harness.settle = () => new Promise((r) => setTimeout(r, 0));
  return harness;
}
