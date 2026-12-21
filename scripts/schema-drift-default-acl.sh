#!/usr/bin/env bash
# Checks production's default privileges (the output of
# scripts/sql/schema-default-acl.sql) before they are replayed on the fresh
# database: every line must be one ALTER DEFAULT PRIVILEGES statement of a
# fixed shape (known object types, privileges and roles). Anything else
# fails, so nothing but these statements can run on the fresh side.
#
# Usage: schema-drift-default-acl.sh <statements file>
# Prints the number of statements only.
set -euo pipefail
file="${1:?usage: schema-drift-default-acl.sh <statements file>}"

priv='(SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|MAINTAIN|EXECUTE|USAGE)'
type='(TABLES|SEQUENCES|FUNCTIONS|TYPES)'
role='(PUBLIC|anon|authenticated|service_role)'
grant="ALTER DEFAULT PRIVILEGES( IN SCHEMA public)? GRANT ${priv}(, ${priv})* ON ${type} TO ${role};"
revoke="ALTER DEFAULT PRIVILEGES REVOKE ALL ON ${type} FROM PUBLIC;"

n=$(grep -c . "$file" || true)
bad=$(grep -cvxE "(${grant})|(${revoke})" "$file" || true)
if [ "$bad" -gt 0 ]; then
  echo "::error::${bad} of ${n} default-privilege line(s) have an unexpected shape; refusing to replay them."
  exit 1
fi
if [ "$n" -eq 0 ]; then
  echo "::error::production returned no default privileges; refusing to guess them."
  exit 1
fi
echo "default privileges: ${n} statement(s)"
