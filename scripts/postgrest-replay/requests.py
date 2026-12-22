"""Distinct /rest/v1 requests, for scripts/postgrest-replay/replay.mjs.

  requests.py e2e <playwright-results-dir> <out.json>
      from the traces of a `playwright test --trace on` run
  requests.py functions <record-log.jsonl> <out.json>
      from the log record-function-requests.ts writes during `deno test`

Kept: method, path, query, Accept/Prefer, whether the caller was signed in
(e2e) or which key a function used, and RPC argument names. Never bodies or
argument values. See docs/runbooks/postgrest-replay.md.
"""
import json, sys, zipfile, glob, urllib.parse
mode, src, dst = sys.argv[1], sys.argv[2], sys.argv[3]
seen = {}
if mode == 'functions':
    for line in open(src):
        r = json.loads(line)
        k = (r['method'], r['path'], r['query'], r['accept'], r['prefer'], r['role'])
        seen.setdefault(k, set()).add(r['file'])
    out = [dict(method=k[0], path=k[1], query=k[2], accept=k[3], prefer=k[4], role=k[5], specs=sorted(v), signed_in=k[5] == 'user-token', **{'as': {'service_role': ['service_role'], 'user-token': ['service_role', 'authenticated']}.get(k[5], ['anon'])}) for k, v in seen.items()]
    json.dump(out, open(dst, 'w'), indent=1)
    print(len(out), 'distinct')
    sys.exit(0)
root = src
for z in glob.glob(f'{root}/**/trace.zip', recursive=True):
    spec = z.split('/')[-2]
    with zipfile.ZipFile(z) as zf:
        for name in zf.namelist():
            if not name.endswith('.network'): continue
            for line in zf.read(name).decode('utf-8', 'replace').splitlines():
                try: ev = json.loads(line)
                except Exception: continue
                req = (ev.get('snapshot') or {}).get('request')
                if not req: continue
                u = urllib.parse.urlsplit(req['url'])
                if not u.hostname or not u.hostname.endswith('.supabase.co') or not u.path.startswith('/rest/v1/'): continue
                h = {x['name'].lower(): x['value'] for x in req.get('headers', [])}
                auth = h.get('authorization', '')
                signed_in = auth.startswith('Bearer ') and 'sb_publishable' not in auth and auth != 'Bearer ' + h.get('apikey', '#')
                args = ''
                if req['method'] == 'POST' and u.path.startswith('/rest/v1/rpc/'):
                    pd = req.get('postData') or {}
                    try:
                        raw = pd.get('text') or (zf.read(pd['_file']).decode() if pd.get('_file') else '{}')
                        args = ','.join(sorted(json.loads(raw or '{}').keys())) or '-'
                    except Exception: args = '?'
                key = (req['method'], u.path[len('/rest/v1'):], u.query + ('#args=' + args if args else ''), 'object' if 'vnd.pgrst.object' in h.get('accept', '') else '', h.get('prefer', ''), signed_in)
                seen.setdefault(key, set()).add(spec)
out = [dict(method=k[0], path=k[1], query=k[2], accept=k[3], prefer=k[4], signed_in=k[5], specs=sorted(v)) for k, v in seen.items()]
json.dump(out, open(dst, 'w'), indent=1)
from collections import Counter
print(len(out), 'distinct;', Counter(o['method'] for o in out))
