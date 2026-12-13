#!/usr/bin/env bash
set -euo pipefail
function sql() { psql -X -v ON_ERROR_STOP=1 -U postgres "$@"; }
sql -f /project/packages/db/migrations/0001/schema.sql
sql -f /project/packages/db/migrations/0002.sql
sql -f /project/packages/db/migrations/0003.sql
sql -f /project/packages/db/migrations/0004.sql
sql -f /project/packages/db/migrations/0005.sql
sql -f /project/packages/db/migrations/0006.sql
sql -f /project/packages/db/migrations/0007.sql
sql -f /project/packages/db/migrations/0008.sql
sql -f /project/packages/db/migrations/0009.sql
sql -f /project/packages/db/migrations/0010.sql
sql -f /project/packages/db/migrations/0011.sql
sql -f /project/packages/db/migrations/0012.sql
sql -f /project/packages/db/migrations/0013.sql
sql -f /project/packages/db/migrations/0014.sql
sql -f /project/packages/db/migrations/0015.sql
sql -f /project/packages/db/migrations/0016.sql
sql -f /project/packages/db/migrations/0017.sql
sql -f /project/packages/db/migrations/0018.sql
sql -f /project/packages/db/migrations/0019.sql
sql -f /project/packages/db/migrations/0020.sql
sql -f /project/packages/db/migrations/0021.sql
sql -f /project/packages/db/migrations/0022.sql
sql -f /project/packages/db/migrations/0023.sql
sql -f /project/packages/db/migrations/0024.sql
sql -f /project/seed/demo.sql
sql <<'SQL'
alter role api_staff password 'demo-staff';
alter role api_parent password 'demo-parent';
alter role svc_auth password 'demo-auth';
alter role svc_sync password 'demo-sync';
alter role svc_jobs password 'demo-jobs';
create role demo_replication login replication password 'demo-replication';
create role queue_worker login password 'demo-queue';
grant create on database postgres to queue_worker;
grant execute on function pg_advisory_lock(bigint), pg_advisory_unlock(bigint), pg_try_advisory_lock(bigint) to queue_worker;
create role request_watchdog login password 'demo-watchdog';
grant pg_read_all_stats, pg_signal_backend to request_watchdog;
grant usage on schema app to request_watchdog;
grant execute on function app.rotate_request_signing_key(boolean) to request_watchdog;
grant execute on function pg_terminate_backend(integer,bigint) to request_watchdog;
alter role request_watchdog set statement_timeout='5s';
SQL
printf '%s\n' 'host replication demo_replication all scram-sha-256' >> "$PGDATA/pg_hba.conf"
