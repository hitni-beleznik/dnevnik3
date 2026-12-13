#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
backup="base-$(date -u +%Y%m%dT%H%M%SZ)-$$"
docker compose exec -T -u postgres pg-primary bash -s -- "$backup" <<'BACKUP'
set -euo pipefail
umask 077
backup=$1
mkdir -p /backups/wal
staging=$(mktemp -d /backups/.base.XXXXXX)
trap 'rm -rf -- "$staging"' EXIT
pg_basebackup -U postgres -D "$staging" -X stream --checkpoint=fast
pg_verifybackup "$staging" >&2
segment=$(psql -XAt -U postgres -c 'select pg_walfile_name(pg_current_wal_insert_lsn())')
psql -XAt -U postgres -c 'select pg_switch_wal()' >/dev/null
for ((attempt=0;attempt<45;attempt++)); do
  if [[ -s /backups/wal/$segment ]]; then break; fi
  if (( attempt == 44 )); then echo 'WAL archive did not receive the backup segment' >&2; exit 1; fi
  sleep 1
done
mv -T -- "$staging" "/backups/$backup"
printf '%s\n' "$backup"
BACKUP
