# Edge Function dependencies

Every Edge Function imports its packages by name (`zod`,
`@supabase/supabase-js`, `@std/assert`, …). The names live in one file,
[`supabase/functions/deno.json`](../../supabase/functions/deno.json), and
map to one of two places:

- **npm packages** (supabase-js, zod, jszip, the AWS S3 client and
  presigner) map to local files in
  [`supabase/functions/_vendor/`](../../supabase/functions/_vendor/), built
  from exact versions whose npm integrity hashes are in
  `_vendor/package-lock.json`.
- **Deno std** (`@std/assert`, `@std/http/server`) stays on deno.land at an
  exact version, with its hashes in `supabase/functions/deno.lock`.

Source files never import by URL: `tests/unit/edge-function-deps.test.ts`
fails on any import that is neither relative nor a name in `deno.json`, and
on any esm.sh target.

## Why vendored, not esm.sh or npm:

- **esm.sh** rebuilds files behind exact-version URLs that it serves as
  `immutable` (2026-12-22: zod@3.23.8, jszip@3.10.1, @smithy/signature-v4
  and four more had new bytes at origin while Cloudflare edges still served
  the old ones). A lock on them failed CI and the deploy bundle at random.
- **npm: specifiers** work, but the deploy bundler packs whole packages:
  bundles grew ~10× (api 1.7 → 18.5 MB, near Supabase's 20 MB limit).
- **`_vendor/` files** are ordinary local modules: nothing is fetched for
  them at deploy, and they are smaller than either (api 0.74 MB) because
  each keeps only the names the functions import.

## How the files are built

`node scripts/build-functions-vendor.mjs` installs `_vendor/package.json`
from its lock (`npm ci`, in a temporary directory), bundles one ESM file per
entry with the rolldown pinned there (platform `browser`,
not minified, licence comments kept, only the names in `ENTRIES`), and
writes a small `.ts` wrapper per bare name. The wrapper re-exports from the
built file and carries `// @ts-types="npm:<pkg>@<version>"`, so `deno check`
sees the package's own types; the deploy bundler does not load types.

The AWS client and presigner are one file (`aws-s3.js`) so the presigner
works on the client's own internals. It is the SDK's browser build, so
requests go through `fetch` (an abort signal works), with one exception
listed in `OVERRIDES`: the browser XML parser needs `DOMParser`,
which Deno does not have, so the build uses the SDK's plain-JS parser in its
place. The build fails if any entry in `OVERRIDES` stops applying.

zod 4 (`zod.js`, used by the admin dispatcher's payload schemas) re-exports
all 60 message locales through `z.locales`; `OVERRIDES` keeps only English,
which is the default and the only one used, so `z.locales.xx` is undefined
for any other language. `admin/payload-schemas.test.ts` pins what every
admin action accepts and rejects.

Every S3 client comes from `_shared/r2-client.ts` (a unit test keeps it that
way). Since 3.729 the SDK adds a CRC32 checksum to requests by default,
which in a presigned PUT ends up in the URL and breaks the browser upload;
the helper sets `requestChecksumCalculation` and
`responseChecksumValidation` to `WHEN_REQUIRED`. DeleteObjects still
requires a checksum, and the SDK now sends CRC32 there; R2 rejected that in
January 2025 and its docs do not list it for DeleteObjects, so the helper
sends Content-MD5 for DeleteObjects as older versions did.
`_vendor/vendor.test.ts` pins the presigned PUT URLs and the DeleteObjects
body and headers.

## The locks

- `deno.lock` holds deno.land std only. `deno.json` enables it (frozen), so
  the deploy bundler checks every std module against it and fails the
  bundle on a mismatch.
- `deno.types.lock` holds std plus the npm packages `deno check` reads types
  from (hashes that do not change). The bundler never reads it: given a lock
  with npm entries, it downloads every one of them.

`scripts/functions-deps.sh lock` rewrites both; `check` verifies the types
lock frozen and that `deno.lock` is exactly its std part; `types-config`
writes the temporary config the `deno check` CI step uses.

## What the deploy does

`deploy-functions.yml` runs `supabase functions deploy` (CLI 2.122.1), which
bundles each function in Docker with the edge-runtime image. The bundler
finds `supabase/functions/deno.json` above the function by itself and
resolves the names through it. With only deno.land reachable, all 35
functions bundle, and a wrong std hash in `deno.lock` fails the bundle.
A change under `supabase/functions/_vendor/` or to `deno.json`/`deno.lock`
redeploys every function. Without Docker the CLI
would bundle on Supabase's servers instead, so the Deploy step stops.

## Retiring a function

To take a function out of service, delete its folder under
`supabase/functions/` and add its name, with a reason, to
[`infra/retired-functions.txt`](../../infra/retired-functions.txt). On the
next deploy, `deploy-functions.yml` ("Remove retired functions") deletes
every listed function the gateway still serves (`supabase functions delete
<name> --project-ref <ref> --yes`) and checks that it then answers 404; a
listed function already gone is skipped, so a run with nothing to delete
passes. A function missing from disk is never deleted unless it is on the
list. To bring one back, remove its line and deploy it.
`tests/unit/retired-functions.test.ts` runs the step against a fake CLI and
gateway and checks that no listed name has a folder.

## CI

The `verify` job (required) runs:

- `node scripts/build-functions-vendor.mjs --check`: rebuilds into a
  temporary directory and fails if any committed `_vendor` file differs.
- `scripts/functions-deps.sh check`: both locks current (frozen).
- `scripts/functions-deps.sh boot`: imports each function's `index.ts` in
  its own process (server calls stubbed, no network permission) and fails
  if one does not load or never starts a server.

CodeQL skips `supabase/functions/_vendor/` (third-party code).

## Changing a version

1. Edit the version in `supabase/functions/_vendor/package.json`, then
   `npm install --package-lock-only --ignore-scripts --before=<date>` in
   that directory, with a date at least a few days back: Deno refuses npm
   versions under 24 hours old for the types lock, and the transitive
   packages must be as old as the one you chose.
2. `node scripts/build-functions-vendor.mjs`, then
   `scripts/functions-deps.sh lock` (Deno 2.9, for the types lock).
3. `scripts/functions-deps.sh check` and `boot`, `npm run test:functions`,
   `npm run test`.
4. Commit `package.json`, `package-lock.json`, the rebuilt `_vendor` files
   and both locks together, one package per commit, with the reason.
   Dependabot opens no version PRs for this directory
   (`open-pull-requests-limit: 0`): they could never pass on their own.
   Security updates still open. The `vendor-advisories` job in
   `scheduled-scans.yml` runs `npm audit` weekly and fails on a high or
   critical advisory, which opens an `ops-alert` issue.
5. If `_vendor/vendor.test.ts` fails, the new version changed what the
   functions send: find out why before changing the pinned values.

A function that starts importing a new name from a vendored package: add it
to `ENTRIES` and `WRAPPERS` in the build script and rebuild (the boot check
fails until then).
