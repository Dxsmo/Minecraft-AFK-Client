#!/usr/bin/env bash
# Restores a nightly backup (afk-backup-*.tar.gz) or a backup-stack.sh archive.
# Usage: bash scripts/restore-backup.sh <backup-file>
#
# On a new Raspberry Pi, bring back the settings first:
#   tar -xzf <backup-file> -O stack.env > .env
set -euo pipefail
backup="${1:?Usage: bash scripts/restore-backup.sh <backup-file>}"
[ -f "$backup" ] || { echo "Backup not found: $backup" >&2; exit 1; }
backup="$(cd "$(dirname "$backup")" && pwd)/$(basename "$backup")"
cd "$(dirname "${BASH_SOURCE[0]}")/.."
gzip -t "$backup"
tar -tzf "$backup" | grep -Eq '^(\./)?afk\.db$' || { echo "This file does not contain an AFK database." >&2; exit 1; }
docker compose stop backend
# The previous database is kept as afk.db.before-restore.
docker compose run --rm --no-deps -T --entrypoint sh backend -c '
  set -e; cd /app/data
  if [ -f afk.db ]; then mv -f afk.db afk.db.before-restore; fi
  rm -f afk.db-wal afk.db-shm
  tar -xzf - --exclude=stack.env' < "$backup"
docker compose up -d --no-build backend
echo "Restored $(basename "$backup")"
