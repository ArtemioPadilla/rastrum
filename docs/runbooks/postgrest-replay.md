# Checking queries against a real PostgREST (by hand)

The contract check in CI (`scripts/check-client-schema-contract.mjs`,
db-validate's `contracts` job) reads every supabase-js call statically and
checks tables, columns, embeds, RPC arguments and grants against the applied
schema. Since 2026-12-22 it also reads `.or()` filters: each branch's column must
exist, and a cast (`col::text.ilike…`) or a malformed branch fails, as PostgREST
answers both with 400 `PGRST100`. The parts of an `.or()` it cannot read
statically (a column or operator built at run time, or an `.or()` on a query
kept in a variable) are counted per file in
`infra/client-schema-contract-or-baseline.json`, which may only go down
(`tests/unit/client-schema-contract-or.test.ts`).

What the static check cannot see is how a real PostgREST answers. The scripts
in `scripts/postgrest-replay/` do that, by hand, outside CI: a PostgREST image
in CI would be a new external piece, which is the owner's decision.

## What it does

1. Collect requests, without bodies or values:
   - **Browser:** run the e2e suite with traces on, then
     `requests.py e2e` reads every trace's network log and keeps method, path,
     query, Accept/Prefer, signed-in or not, and RPC argument names.
   - **Edge Functions:** run the Deno tests with the
     `record-function-requests.ts` preload, which logs every `/rest/v1` request
     a function sends to its test stand-in (method, path, query, the role of
     the key used, the test file, RPC argument names), then `requests.py functions`.
2. `replay.mjs` sends every read and RPC call to a PostgREST in front of a local
   database with the schema applied: browser requests as `anon` and as
   `authenticated`, function requests as `service_role` (and as
   `authenticated` when the function used a person's token). Writes are not
   replayed. Made-up ids in test fixtures are swapped for valid uuids so a
   value error does not hide the shape of the query. RPCs are called with
   `null` for each argument: only "no such function" or an ambiguous
   overload counts.
3. `from-source.mjs` covers what the e2e does not reach: for each table or RPC
   name in `src/` missing from the browser list, it builds the read call from
   the source with postgrest-js and placeholder values typed from the
   database, and sends it as both roles.

Each answer is sorted: `ok`, `parse` (PGRST100), `unknown-relationship`
(PGRST200), `ambiguous-embed` (PGRST201), `unknown-relation`,
`unknown-column`, `unknown-function-or-operator` (PGRST202), `ambiguous-function`
(PGRST203), `permission` (42501). An empty result is `ok`.

## Running it

Needs Docker, Deno 2 and the e2e build (with `PUBLIC_SUPABASE_URL`,
`PUBLIC_SUPABASE_ANON_KEY` and `PUBLIC_VAPID_PUBLIC_KEY` set, as `e2e.yml` sets
them).

```bash
# Database with the schema, as db-validate applies it
docker run -d --name pg -p 5436:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=rastrum_test postgis/postgis:17-3.4
export DATABASE_URL=postgres://postgres:postgres@localhost:5436/rastrum_test
for f in scripts/sql/ci-supabase-stub.sql scripts/sql/ci-default-privileges.sql docs/specs/infra/supabase-schema.sql; do
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$f" > /dev/null
done
psql "$DATABASE_URL" -c "CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD 'authpass'; GRANT anon, authenticated, service_role TO authenticator;"

# PostgREST in front of it (any local secret: it only signs the replay's tokens)
export PGRST_JWT_SECRET=$(openssl rand -hex 32)
docker run -d --name rest --network host \
  -e PGRST_DB_URI=postgres://authenticator:authpass@localhost:5436/rastrum_test \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET \
  -e PGRST_DB_EXTRA_SEARCH_PATH=public,extensions -e PGRST_SERVER_PORT=3010 \
  postgrest/postgrest:v12.2.12

# Browser requests (traces go to test-results/ unless the config says otherwise)
npx playwright test --project=chromium --trace on
python3 scripts/postgrest-replay/requests.py e2e test-results /tmp/e2e.json
node scripts/postgrest-replay/replay.mjs /tmp/e2e.json /tmp/e2e-res.json

# Edge Function requests
RECORD_REST_LOG=/tmp/rest.jsonl deno test --no-check --config supabase/functions/deno.json --no-lock \
  --allow-env --allow-read --allow-write=/tmp/rest.jsonl --allow-net=localhost,127.0.0.1,0.0.0.0 \
  --preload scripts/postgrest-replay/record-function-requests.ts supabase/functions/
python3 scripts/postgrest-replay/requests.py functions /tmp/rest.jsonl /tmp/fn.json
node scripts/postgrest-replay/replay.mjs /tmp/fn.json /tmp/fn-res.json

# Names in src/ the e2e never reaches
psql "$DATABASE_URL" -At -c "select json_agg(json_build_object('t',table_name,'c',column_name,'udt',udt_name)) from information_schema.columns where table_schema='public'" > /tmp/columns.json
node scripts/postgrest-replay/from-source.mjs /tmp/e2e.json /tmp/columns.json /tmp/src-res.json
```

Each script prints a tally. To read the refusals:

```bash
python3 -c "import json; [print(x.get('as'), x['kind'], x['path'] if 'path' in x else x['file'], x.get('message')) for x in json.load(open('/tmp/e2e-res.json')) if x['kind'] not in ('ok','ok-result','ran')]"
```

## Reading the result

- A refusal as `anon` for something only signed-in pages call is expected:
  check the caller before treating it as a bug.
- `vault.*` relations do not exist in the local database (Supabase's vault is
  not part of the CI stub); RPCs that use them show `unknown-relation`.
- A function that raises on `null` arguments shows `ran` or `permission` with
  its own message: the call reached it, which is all this checks.
- The CI stub's `auth.uid()` reads the legacy `request.jwt.claim.sub`, which
  PostgREST 12 does not set, so functions that need a signed-in user may
  answer "auth required". That is the stub, not the call.
- Coverage is what the e2e and the Deno tests exercise, plus the source pass:
  `or()` expressions are not rebuilt by `from-source.mjs`; the contract check
  reads those instead.

The first run (2026-12-22, PostgREST 12.2.12 and 13.0.4, same answers) found
one real refusal, the audit-log search's cast inside `or=()`, fixed by moving
the search into an RPC. That case is now a test of the contract check.
