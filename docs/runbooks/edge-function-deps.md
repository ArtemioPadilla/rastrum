# Edge Function dependencies

Every Edge Function imports its packages by name (`zod`,
`@supabase/supabase-js`, `@std/assert`, …). The names and exact versions
live in one file, [`supabase/functions/deno.json`](../../supabase/functions/deno.json);
the hash of every module behind them lives in
[`supabase/functions/deno.lock`](../../supabase/functions/deno.lock).
Source files never import by URL: `tests/unit/edge-function-deps.test.ts`
fails on any import that is neither relative nor a name in `deno.json`.

## What the deploy does with them

`deploy-functions.yml` runs `supabase functions deploy` (CLI 2.122.1), which
bundles each function in Docker with the edge-runtime image
(`edge-runtime bundle --entrypoint …`). Checked by running that image's
bundle command on every function:

- The bundler finds `supabase/functions/deno.json` above the function by
  itself (the CLI passes no `--import-map`), resolves the names through it
  and stores the map in the bundle.
- It checks every module whose URL is in `deno.lock` against the locked
  hash and fails the bundle on a mismatch.
- It does **not** follow the lock's `redirects`: a package that esm.sh
  serves with version ranges for its own dependencies (the AWS SDK used by
  `get-upload-url`, `delete-observation` and `api`; supabase-js's
  `node-fetch`) still gets the newest matching version at deploy time, as
  before. CI tests against the locked versions.
- A module missing from the lock is fetched without a check; CI's frozen
  check is what keeps the lock complete.

Without Docker the CLI would bundle on Supabase's servers instead, so the
Deploy step stops when `docker info` fails. A change to `deno.json` or
`deno.lock` redeploys every function.

## CI

The `verify` job (required) runs, with Deno 2.9.9:

- `scripts/functions-deps.sh check`: `deno cache --frozen` over every
  function and test file. Fails if an import or `deno.json` changed without
  updating the lock, or if a locked module changed upstream.
- `scripts/functions-deps.sh boot`: imports each function's `index.ts` in its
  own process (server calls stubbed, no network permission) and fails if one
  does not load or never starts a server.

The Deno 1 contract tests (`npm run test:functions`) read `deno.json` but not
the lock (Deno 1 gets different esm.sh builds).

## Changing a version

1. Edit the URL in `supabase/functions/deno.json`.
2. `scripts/functions-deps.sh lock` (Deno 2.9), then `check` and `boot`.
3. `npm run test:functions`, `npm run test`.
4. Commit `deno.json` and `deno.lock` together, one package per commit, with
   the reason. Merging redeploys every function.

If `check` fails on a PR that changed no dependency, a locked module changed
upstream: find which with `deno cache --frozen` output, and regenerate the
lock in its own PR only after reading what changed.
