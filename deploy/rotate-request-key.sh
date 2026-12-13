#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

primary() { docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -At -U postgres "$@"; }
standby() { docker compose exec -T pg-standby psql -X -v ON_ERROR_STOP=1 -At -U postgres "$@"; }

primary -c 'select app.rotate_request_signing_key(true)' >/dev/null
target=$(primary -c 'select pg_current_wal_flush_lsn()')
for ((attempt=0; attempt<60; attempt++)); do
  if [[ $(standby -v "target=$target" <<'SQL'
select pg_last_wal_replay_lsn() >= :'target'::pg_lsn;
SQL
) == t ]]; then
    echo 'Standby replayed the request key rotation.'
    exit 0
  fi
  sleep 1
done
echo 'The standby did not replay the request key rotation in time.' >&2
exit 1
