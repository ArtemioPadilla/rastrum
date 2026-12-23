#!/usr/bin/env bash
# Tools for scripts/backup-db.sh on a GitHub runner: Postgres 17 clients (a
# pg_dump older than the server refuses to run), age and rclone.
set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y -qq postgresql-common age rclone > /dev/null
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y > /dev/null
sudo apt-get install -y -qq postgresql-client-17 > /dev/null
echo /usr/lib/postgresql/17/bin >> "$GITHUB_PATH"
/usr/lib/postgresql/17/bin/pg_dump --version
age --version
rclone version | head -1
