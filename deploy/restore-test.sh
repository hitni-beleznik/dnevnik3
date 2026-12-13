#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
backup=${1:-}
[[ $backup =~ ^base-[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]] || { echo "Usage: $0 base-YYYYMMDDTHHMMSSZ-PID" >&2; exit 2; }
source_id=$(docker compose ps -q pg-primary)
source_volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/backups"}}{{.Name}}{{end}}{{end}}' "$source_id")
image=$(docker inspect -f '{{.Image}}' "$source_id")
scratch="razrednik-restore-$(date +%s)-$$"
trap 'docker rm -fv "$scratch" >/dev/null 2>&1 || true; docker volume rm "$scratch" >/dev/null 2>&1 || true' EXIT
docker volume create "$scratch" >/dev/null
docker run --rm --network none --mount "source=$source_volume,target=/backups,readonly" \
  --mount "source=$scratch,target=/var/lib/postgresql/data" --entrypoint bash "$image" -ceu '
  test -s "/backups/$1/PG_VERSION"
  pg_verifybackup "/backups/$1"
  cp -a "/backups/$1/." "$PGDATA/"
  install -o postgres -g postgres -m 0600 /dev/null "$PGDATA/recovery.signal"
  printf "%s\n" "restore_command = '\''cp /backups/wal/%f %p'\''" \
    "recovery_target = '\''immediate'\''" "recovery_target_action = '\''promote'\''" >> "$PGDATA/postgresql.auto.conf"
  chown -R postgres:postgres "$PGDATA"
  chmod 700 "$PGDATA"
' bash "$backup"
docker run -d --name "$scratch" --network none \
  --mount "source=$scratch,target=/var/lib/postgresql/data" \
  --mount "source=$source_volume,target=/backups,readonly" \
  "$image" postgres -c shared_preload_libraries=request-identity -c archive_mode=off -c listen_addresses= >/dev/null
for ((attempt=0;attempt<45;attempt++)); do
  if [[ $(docker exec "$scratch" psql -XAt -U postgres -c 'select not pg_is_in_recovery()' 2>/dev/null || true) == t ]]; then break; fi
  if (( attempt == 44 )); then docker logs "$scratch" >&2; exit 1; fi
  sleep 1
done
docker exec -i "$scratch" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL'
select app.rotate_request_signing_key(true);
do $$
begin
  if not exists(select from app.audit_tips) then raise exception 'Restore has no audit streams'; end if;
  if exists(select from app.audit_tips
    where app.verify_audit_chain(stream_id,school_year_id,stream_kind) is distinct from true) then
    raise exception 'Restored audit verification failed';
  end if;
end $$;
select count(*) as verified_audit_streams from app.audit_tips;
SQL
