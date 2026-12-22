#!/usr/bin/env bash
# Print the live definition of public.<name> from a schema file on stdin:
# the LAST `CREATE [OR REPLACE] FUNCTION public.<name>(` in the file (earlier
# ones are superseded), through the statement's closing `;`, whatever the
# dollar-quote tag and whatever follows it (LANGUAGE, SET search_path, …).
#
#   git show <sha>:docs/specs/infra/supabase-schema.sql | scripts/schema-function-def.sh <name>
#   scripts/schema-function-def.sh --lines <name> < docs/specs/infra/supabase-schema.sql   # "start,end"
#   scripts/schema-function-def.sh --list < docs/specs/infra/supabase-schema.sql           # "<name> start,end" for every function
#
# Used by docs/runbooks/rollback.md; tested in tests/unit/schema-function-def.test.ts.
set -euo pipefail

mode=def
if [ "${1:-}" = "--lines" ]; then mode=lines; shift; fi
if [ "${1:-}" = "--list" ]; then mode=list; set -- "any"; fi
name=${1:?usage: schema-function-def.sh [--lines] <function name> | --list < schema.sql}
case "$name" in *[!a-z0-9_]*) echo "not a function name: $name" >&2; exit 2 ;; esac

fn=$name
if [ "$mode" = list ]; then fn='[a-z0-9_]+'; fi

out=$(awk -v fn="$fn" -v mode="$mode" '
  $0 ~ ("^CREATE (OR REPLACE )?FUNCTION public\\." fn "[ (]") {
    buf = ""; s = NR; on = 1; tag = ""; closed = 0
    f = $0; sub(/^CREATE (OR REPLACE )?FUNCTION public\./, "", f); sub(/[ (].*/, "", f)
  }
  on {
    buf = buf $0 "\n"
    line = $0
    while (!closed && match(line, /\$[A-Za-z_]*\$/)) {
      t = substr(line, RSTART, RLENGTH); line = substr(line, RSTART + RLENGTH)
      if (tag == "") tag = t; else if (t == tag) closed = 1
    }
    if (closed && $0 ~ /;[[:space:]]*$/) { on = 0; last = buf; range = s "," NR; ranges[f] = range }
  }
  END { if (mode == "list") { for (k in ranges) print k, ranges[k] }
        else if (mode == "lines") { if (range != "") print range } else printf "%s", last }')
if [ -z "$out" ]; then echo "no complete definition of public.$name found" >&2; exit 1; fi
printf '%s\n' "$out"
