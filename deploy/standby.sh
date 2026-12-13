#!/usr/bin/env bash
set -euo pipefail
if [[ ! -s "$PGDATA/PG_VERSION" ]]; then
  chown postgres:postgres "$PGDATA"
  export PGPASSWORD=demo-replication
  gosu postgres pg_basebackup -h pg-primary -U demo_replication -D "$PGDATA" -X stream -R
  unset PGPASSWORD
  # The use of a password file keeps the credential out of primary_conninfo.
  printf '%s\n' 'pg-primary:5432:replication:demo_replication:demo-replication' > "$PGDATA/replication.pass"
  chown postgres:postgres "$PGDATA/replication.pass"
  chmod 600 "$PGDATA/replication.pass"
  sed -i '/^primary_conninfo/d' "$PGDATA/postgresql.auto.conf"
  printf "primary_conninfo = 'host=pg-primary port=5432 user=demo_replication passfile=%s/replication.pass'\n" "$PGDATA" >> "$PGDATA/postgresql.auto.conf"
fi
exec docker-entrypoint.sh "$@"
