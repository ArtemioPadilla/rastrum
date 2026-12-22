// Imports one Edge Function entry point the way the runtime would, with the
// server calls replaced, and exits 0 only if the module loaded and started a
// server. Run by scripts/functions-deps.sh boot, one process per function.
//
// usage: deno run --config supabase/functions/deno.json --frozen --no-check \
//          --allow-read --allow-env scripts/functions-boot-one.ts <function>

const fn = Deno.args[0];
if (!fn || !/^[a-z0-9-]+$/.test(fn)) {
  console.error('usage: functions-boot-one.ts <function-name>');
  Deno.exit(2);
}

// Placeholders for the variables the hosted runtime always sets; a function
// that reads one of them at load time must not fail here for want of it.
const RUNTIME_ENV: Record<string, string> = {
  SUPABASE_URL: 'http://127.0.0.1:9',
  SUPABASE_ANON_KEY: 'boot-check',
  SUPABASE_SERVICE_ROLE_KEY: 'boot-check',
  SUPABASE_DB_URL: 'postgresql://boot-check@127.0.0.1:9/postgres',
};
for (const [k, v] of Object.entries(RUNTIME_ENV)) {
  if (Deno.env.get(k) === undefined) Deno.env.set(k, v);
}

let started = 0;
const never = new Promise<never>(() => {});

// deno-lint-ignore no-explicit-any
const d = Deno as any;
d.serve = (...args: unknown[]) => {
  const handler = args.find((a) => typeof a === 'function')
    ?? (args[0] as { handler?: unknown } | undefined)?.handler;
  if (typeof handler === 'function') started++;
  return {
    finished: never,
    addr: { transport: 'tcp', hostname: '127.0.0.1', port: 0 },
    shutdown: () => Promise.resolve(),
    ref() {},
    unref() {},
  };
};
// std/http/server's serve() listens itself; hand it a listener that never
// accepts a connection.
d.listen = () => {
  started++;
  return {
    addr: { transport: 'tcp', hostname: '127.0.0.1', port: 0 },
    rid: -1,
    accept: () => never,
    close() {},
    ref() {},
    unref() {},
    [Symbol.asyncIterator]() {
      return { next: () => never };
    },
  };
};

const entry = new URL(`../supabase/functions/${fn}/index.ts`, import.meta.url);
try {
  await import(entry.href);
} catch (err) {
  console.error(`FAIL ${fn}: ${err instanceof Error ? err.name + ': ' + err.message.split('\n')[0] : 'load error'}`);
  Deno.exit(1);
}
if (started === 0) {
  console.error(`FAIL ${fn}: loaded but never started a server`);
  Deno.exit(1);
}
console.log(`ok   ${fn}`);
Deno.exit(0);
