#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
scratch=$(mktemp -d .schema-test.XXXXXX)
container=''
standby=''
network=''
lock_load=''
cleanup() {
    if [[ -n $standby ]]; then
        docker rm --force --volumes "$standby" >/dev/null 2>&1 || true
    fi
    if [[ -n $container ]]; then
        docker rm --force --volumes "$container" >/dev/null 2>&1 || true
    fi
    if [[ -n $network ]]; then
        docker network rm "$network" >/dev/null 2>&1 || true
    fi
    if [[ -n $lock_load ]]; then
        wait "$lock_load" 2>/dev/null || true
    fi
    gpgconf --homedir "$PWD/$scratch" --kill gpg-agent
    rm -rf -- "$scratch"
}
trap cleanup EXIT
image=dnevnik3-schema-test:17
docker build --quiet -f ../../packages/db/Dockerfile -t "$image" ../.. >/dev/null
network=$(docker network create ${D3_SCHEMA_SUBNET:+--subnet="$D3_SCHEMA_SUBNET"} --internal "schema-test-${scratch##*.}")
max_connections=100
if [[ ${1:-} == --benchmark ]]; then
    max_connections=224
fi
container=$(docker run --rm --detach --network "$network" --network-alias primary \
    --env POSTGRES_HOST_AUTH_METHOD=trust "$image" postgres -c shared_preload_libraries=request-identity -c "max_connections=$max_connections")

for ((attempt = 0; attempt < 60; attempt++)); do
    if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
        break
    fi
    if (( attempt == 59 )); then
        docker logs "$container" >&2
        exit 1
    fi
    sleep 1
done

run_sql() {
    local login=$1
    shift
    docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -d postgres -U "$login" "$@"
}

run_sql postgres -f - < schema.sql
if [[ ${1:-} == --benchmark ]]; then
    run_sql postgres -f - < schema-benchmark.sql
    # The clients each hold 105 granted locks plus their virtual transaction lock.
    # Run the same SELECT on a real login before and after the load is in place.
    run_sql postgres -c "alter role api_staff set track_functions = 'all'"
    read_lessons() {
        run_sql api_staff -At <<'SQL'
begin read only;
select app.begin_request('10000000-0000-0000-0000-000000000034',repeat('4',64));
select count(*) from lessons \gset
\echo Lessons :count
select $plan$explain (analyze, timing off, summary on) select * from lessons$plan$
from generate_series(1,5) \gexec
commit;
SQL
    }
    run_sql postgres -c 'select pg_stat_reset()' >/dev/null
    for open_transactions in 0 200; do
        if (( open_transactions )); then
            docker exec -i "$container" sh -c 'cat >/tmp/schema-lock-load.sql' <<'SQL'
begin;
select pg_advisory_xact_lock(pg_backend_pid(), i) from generate_series(1,105) i;
select pg_sleep(60);
rollback;
SQL
            docker exec "$container" pgbench -n -h 127.0.0.1 -U postgres -c 200 -j 4 -t 1 \
                -f /tmp/schema-lock-load.sql postgres >"$scratch/pgbench.log" 2>&1 &
            lock_load=$!
            for ((attempt = 0; attempt < 100; attempt++)); do
                held=$(run_sql postgres -Atc "select count(*) from pg_stat_activity where application_name='pgbench'
                    and wait_event='PgSleep'")
                if [[ $held == 200 ]]; then break; fi
                sleep 0.1
            done
            if [[ $held != 200 ]]; then
                cat "$scratch/pgbench.log" >&2
                exit 1
            fi
        fi
        locks=$(run_sql postgres -Atc 'select count(*) from pg_locks')
        echo "R1 lessons with $open_transactions open transactions and $locks lock entries"
        read_lessons | tee "$scratch/lessons-$open_transactions"
    done
    calls=$(run_sql postgres -Atc "select calls from pg_stat_user_functions where funcid='app.current_user()'::regprocedure")
    echo "R1 identity calls across 12 lessons statements: $calls"
    python3 - "$calls" "$scratch" <<'PYTHON'
from pathlib import Path
from statistics import median
import re
import sys

calls, scratch = int(sys.argv[1]), Path(sys.argv[2])
timings = []
for transactions in (0, 200):
    result = (scratch / f"lessons-{transactions}").read_text()
    assert "Lessons 302\n" in result
    timings.append(median(float(ms) for ms in re.findall(r"Execution Time: ([0-9.]+) ms", result)))
idle, loaded = timings
print(f"R1 lesson median: {idle:.3f} ms idle, {loaded:.3f} ms loaded")
assert calls == 12, f"Expected one identity check per lessons statement, got {calls} across 12"
assert loaded <= max(idle * 2, idle + 1), "Lesson latency grew under lock load"
PYTHON
    exit
fi

gpg_test() {
    gpg --homedir "$PWD/$scratch" --quiet --batch --pinentry-mode loopback --passphrase '' "$@"
}
generate_test_key() {
    local email=$1
    local fingerprint
    gpg_test --quick-generate-key "Synthetic schema test <$email>" rsa2048 sign 0 >/dev/null
    fingerprint=$(gpg_test --with-colons --list-keys "$email" | awk -F: '$1=="fpr" && !seen++ {print $10}')
    gpg_test --quick-add-key "$fingerprint" rsa2048 encr 0 >/dev/null
    printf '%s\n' "$fingerprint"
}
test_key=$(generate_test_key "schema-test@example.invalid")
rotated_test_key=$(generate_test_key "schema-rotation-test@example.invalid")
encrypt_fixture() {
    local recipient=$1
    local plaintext=$2
    printf '%s' "$plaintext" | gpg_test --trust-model always --cipher-algo AES256 \
        --recipient "$recipient" --encrypt
}
encrypt_fixture "$test_key" 'Sensitive test detail' > "$scratch/health.pgp"
encrypt_fixture "$rotated_test_key" 'Second synthetic health detail' > "$scratch/health-rotated.pgp"
[[ $(gpg_test --decrypt "$scratch/health.pgp") == 'Sensitive test detail' ]]
[[ $(gpg_test --decrypt "$scratch/health-rotated.pgp") == 'Second synthetic health detail' ]]
run_sql postgres \
    -v test_public_key="$(gpg_test --export "$test_key" | xxd -p -c 100000)" \
    -v test_ciphertext="$(xxd -p -c 100000 "$scratch/health.pgp")" \
    -v test_rotated_public_key="$(gpg_test --export "$rotated_test_key" | xxd -p -c 100000)" \
    -v test_rotated_ciphertext="$(xxd -p -c 100000 "$scratch/health-rotated.pgp")" \
    -f - < schema-test.sql

# Bootstrap from a physical base backup, then require a fresh commit to arrive via WAL streaming.
run_sql postgres -c 'create role schema_test_replica login replication'
docker exec "$container" bash -ec 'printf "\nhost replication schema_test_replica samenet trust\n" >> "$PGDATA/pg_hba.conf"'
run_sql postgres -c 'select pg_reload_conf()' >/dev/null
standby=$(docker run --detach --network "$network" --entrypoint bash "$image" -ec '
    gosu postgres pg_basebackup -h primary -D "$PGDATA" -U schema_test_replica -R -X stream --checkpoint=fast
    chmod 700 "$PGDATA"
    exec gosu postgres postgres -c shared_preload_libraries=request-identity -c hot_standby=on
')

run_standby_sql() {
    local login=$1
    shift
    docker exec -i "$standby" psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -d postgres -U "$login" "$@"
}
for ((attempt = 0; attempt < 60; attempt++)); do
    if [[ $(run_standby_sql postgres -Atc "select status from pg_stat_wal_receiver" 2>/dev/null || true) == streaming ]]; then
        break
    fi
    if (( attempt == 59 )); then
        docker logs "$standby" >&2
        exit 1
    fi
    sleep 1
done
read_lsn=$(run_sql postgres -At <<'SQL' | tail -n 1
update users set first_name='Replicated pupil' where id=test.u(19);
update students set first_name='Replicated pupil' where id=test.u(40);
select pg_current_wal_insert_lsn();
SQL
)
for ((attempt = 0; attempt < 60; attempt++)); do
    if [[ $(run_standby_sql postgres -Atc "select pg_last_wal_replay_lsn()>='$read_lsn'") == t ]]; then
        break
    fi
    if (( attempt == 59 )); then
        echo 'Standby did not replay the post-backup fixture commit' >&2
        exit 1
    fi
    sleep 1
done
replica_read=$(run_standby_sql api_parent -At <<'SQL' | tail -n 1
begin read only;
select app.begin_request(test.u(2018),repeat('18',32));
select pg_is_in_recovery() and pg_current_xact_id_if_assigned() is null
  and app.current_user()=test.u(18)
  and (select array_agg(id) from parent_students where first_name='Replicated pupil')=array[test.u(40)]
  and not exists (select from parent_students where id=test.u(42))
  and exists (select from parent_subject_summary where student_id=test.u(40));
commit;
SQL
)
replica_staff=$(run_standby_sql api_staff -At <<'SQL' | tail -n 1
begin read only;
select app.begin_request(test.u(2010),repeat('10',32));
select pg_is_in_recovery() and pg_current_xact_id_if_assigned() is null
  and app.current_user()=test.u(10) and exists(select from lessons where id=test.u(70))
  and not exists(select from lessons where school_id=test.u(3));
commit;
SQL
)
# One -c argument sends one simple-query message, even across COMMIT and BEGIN.
same_message_replay=$(run_standby_sql api_parent -Atc "
begin read only;
select app.begin_request(test.u(2018),repeat('18',32));
select set_config('test.saved_context',current_setting('app.request_context'),false),
       set_config('test.saved_mac',current_setting('app.request_mac'),false);
commit;
begin read only;
select set_config('app.request_context',current_setting('test.saved_context'),true),
       set_config('app.request_mac',current_setting('test.saved_mac'),true);
select app.current_user() is null and not exists (select from parent_students);
commit;" | tail -n 1)
run_sql postgres -v replica_read="$replica_read" -v replica_staff="$replica_staff" \
    -v same_message_replay="$same_message_replay" <<'SQL'
select test.check_test('N2 a real parent login authenticates and reads current authorized data on the streaming standby',
  :'replica_read'::boolean);
select test.check_test('R1 a real teacher login reads authorized lessons with no xid on the standby',
  :'replica_staff'::boolean);
select test.check_test('R1 a captured context cannot replay in the next transaction of the same simple-query message',
  :'same_message_replay'::boolean);
SQL

# Hold an open transaction by leaving its stdin open. Wait on observed server
# state, so scheduler delays never make concurrent requests silently sequential.
wait_for_connection() {
    local application=$1
    local condition=$2
    local outcome
    for ((attempt = 0; attempt < 100; attempt++)); do
        outcome=$(run_sql postgres -Atc "select exists (select from pg_stat_activity
            where application_name='$application' and $condition)")
        if [[ $outcome == t ]]; then
            return
        fi
        sleep 0.1
    done
    echo "Expected connection state did not occur for $application" >&2
    return 1
}

# Acceptance must see a source grade committed while it waits on the pupil.
# The fixture previously locked this year to check archival write protection.
run_sql postgres -c 'update school_years set locked_at=null where id=test.u(4)'
transfer_race=$(run_sql api_staff -At <<'SQL' | tail -n 1
begin;
select app.begin_request(test.u(2013),repeat('13',32));
select app.propose_student_transfer(test.u(2630),test.u(111),current_date);
commit;
SQL
)
mkfifo "$scratch/transfer-grade.fifo"
run_sql api_staff < "$scratch/transfer-grade.fifo" >"$scratch/transfer-grade.out" 2>&1 &
transfer_grade_writer=$!
exec 3>"$scratch/transfer-grade.fifo"
cat >&3 <<'SQL'
set application_name='schema-transfer-grade';
begin;
select app.begin_request(test.u(2010),repeat('10',32));
insert into grades(school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(2),test.u(4),test.u(2630),test.u(110),test.u(50),test.u(10),4,'oral',current_date);
SQL
if ! wait_for_connection schema-transfer-grade "state='idle in transaction'"; then
    cat "$scratch/transfer-grade.out" >&2
    exit 1
fi
run_sql api_staff -v proposal="$transfer_race" >"$scratch/transfer-accept.out" 2>&1 <<'SQL' &
set application_name='schema-transfer-accept';
begin;
select app.begin_request(test.u(2024),repeat('24',32));
select test.reject('R3 acceptance waits for and refuses a concurrent source grade','23514',format(
  'select app.accept_student_transfer(%L)',:'proposal'));
commit;
SQL
transfer_acceptor=$!
wait_for_connection schema-transfer-accept "wait_event_type='Lock'"
printf 'commit;\n\\q\n' >&3
exec 3>&-
if ! wait "$transfer_grade_writer"; then
    cat "$scratch/transfer-grade.out" >&2
    exit 1
fi
if ! wait "$transfer_acceptor"; then
    cat "$scratch/transfer-accept.out" >&2
    exit 1
fi
awk '/NOTICE:.*(PASS|FAIL)/' "$scratch/transfer-accept.out"
run_sql postgres -c 'update school_years set locked_at=now() where id=test.u(4)'

# Hold a parent head for the same school/year as the staff writer.
run_sql postgres -c 'update school_years set is_current=true where id=test.u(5)'
mkfifo "$scratch/parent.fifo"
run_sql api_parent < "$scratch/parent.fifo" >"$scratch/parent.out" 2>&1 &
parent_writer=$!
exec 3>"$scratch/parent.fifo"
cat >&3 <<'SQL'
set application_name='schema-parent-a';
begin;
select app.begin_request(test.u(2018),repeat('18',32));
insert into messages(school_id,thread_id,body) values(test.u(2),test.u(94),'Parent early flush');
set constraints all immediate;
SQL
wait_for_connection schema-parent-a "state='idle in transaction'"
run_sql api_staff <<'SQL'
begin;
set local lock_timeout='2s';
select app.begin_request(test.u(2010),repeat('10',32));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(234),test.u(2),test.u(5),test.u(144),test.u(112),test.u(50),test.u(10),5,'oral',test.day('2027-09-10'));
-- Remove the fixture from the summary while retaining its chained evidence.
update grades set deleted_at=now(),deleted_by=test.u(10) where id=test.u(234);
commit;
select test.check_test('N1 staff commits while the same school and year parent head is held',true);
SQL

parent_pid=$(run_sql postgres -Atc "select pid from pg_stat_activity where application_name='schema-parent-a'")
run_sql api_parent -v target="$parent_pid" <<'SQL'
select test.reject('N1 a separate parent login cannot cancel the held parent backend','42501',
  format('select pg_cancel_backend(%s)',:'target'));
select test.reject('N1 a separate parent login cannot terminate the held parent backend','42501',
  format('select pg_terminate_backend(%s)',:'target'));
SQL

# Rotate the key while an already authenticated backend waits in the transaction.
run_sql postgres -c 'update app.request_signing_key set key=gen_random_bytes(32)'
cat >&3 <<'SQL'
select test.check_test('m5 rotation invalidates a context signed with the previous key',
  app.current_user() is null);
select app.begin_request(test.u(2018),repeat('18',32));
select test.check_test('m5 a fresh authentication works with the rotated key',
  app.current_user()=test.u(18));
commit;
\q
SQL
exec 3>&-
if ! wait "$parent_writer"; then
    cat "$scratch/parent.out" >&2
    exit 1
fi
awk '/NOTICE:.*(PASS|FAIL)/' "$scratch/parent.out"

# Exercise the watchdog signal path with a zero age threshold for the fixture.
mkfifo "$scratch/watchdog.fifo"
run_sql api_parent < "$scratch/watchdog.fifo" >"$scratch/watchdog.out" 2>&1 &
held_connection=$!
exec 3>"$scratch/watchdog.fifo"
cat >&3 <<'SQL'
set application_name='schema-watchdog-a';
set statement_timeout=0;
set idle_in_transaction_session_timeout=0;
begin;
select 1;
SQL
wait_for_connection schema-watchdog-a "state='idle in transaction'"
run_sql postgres <<'SQL'
create role schema_test_watchdog login;
grant pg_read_all_stats,pg_signal_backend to schema_test_watchdog;
grant execute on function pg_terminate_backend(integer,bigint) to schema_test_watchdog;
grant usage on schema test to schema_test_watchdog;
SQL
run_sql schema_test_watchdog <<'SQL'
select test.check_test('N1 watchdog can terminate an idle API transaction with timeout overrides',
  (select pg_terminate_backend(pid,2000) from pg_stat_activity
   where application_name='schema-watchdog-a' and backend_type='client backend'
     and usename='api_parent' and state='idle in transaction' and state_change<clock_timestamp()));
SQL
(printf 'select 1;\n' >&3) || true
exec 3>&-
if wait "$held_connection"; then
    echo 'Watchdog target connection unexpectedly survived' >&2
    exit 1
fi

mkfifo "$scratch/audit.fifo"
run_sql api_staff < "$scratch/audit.fifo" &
audit_writer=$!
exec 3>"$scratch/audit.fifo"
cat >&3 <<'SQL'
set application_name='schema-audit-a';
begin;
select app.begin_request(test.u(2010),repeat('10',32));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(230),test.u(2),test.u(5),test.u(144),test.u(112),test.u(50),test.u(10),5,'oral',test.day('2027-09-10'));
SQL
wait_for_connection schema-audit-a "state='idle in transaction'"
run_sql api_staff <<'SQL'
begin;
select app.begin_request(test.u(2022),repeat('22',32));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(231),test.u(2),test.u(5),test.u(144),test.u(112),test.u(51),test.u(22),4,'oral',test.day('2027-09-10'));
commit;
SQL
run_sql api_staff >"$scratch/summary.out" 2>&1 <<'SQL' &
set application_name='schema-audit-c';
begin;
select app.begin_request(test.u(2010),repeat('10',32));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(233),test.u(2),test.u(5),test.u(144),test.u(112),test.u(50),test.u(10),4,'oral',test.day('2027-09-10'));
commit;
SQL
summary_writer=$!
wait_for_connection schema-audit-c "wait_event_type='Lock'"
printf 'commit;\n\\q\n' >&3
exec 3>&-
wait "$audit_writer"
if ! wait "$summary_writer"; then
    cat "$scratch/summary.out" >&2
    exit 1
fi

mkfifo "$scratch/sync.fifo"
run_sql svc_sync < "$scratch/sync.fifo" >"$scratch/sync.out" 2>&1 &
sync_writer=$!
exec 3>"$scratch/sync.fifo"
cat >&3 <<'SQL'
set application_name='schema-sync-a';
begin;
select op_id from app.ingest_sync_envelope(test.u(2),test.u(5),test.u(232),test.u(95),3,
  decode('01','hex'),'{"type":"fixture"}','2027-09-10T12:00:00Z',test.u(2095),repeat('95',32));
-- A failing domain mutation rolls back to the savepoint without losing the receipt.
savepoint domain_change;
select app.begin_sync_operation(test.u(5),test.u(232),test.u(2095),repeat('95',32));
set local role api_staff;
\set ON_ERROR_STOP off
insert into grades(school_year_id,school_id,class_id,student_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(5),test.u(2),test.u(112),test.u(144),test.u(50),test.u(10),6,'oral',test.day('2027-09-10'));
\set domain_sqlstate :SQLSTATE
\set ON_ERROR_STOP on
rollback to domain_change;
select test.check_test('Sync records a terminal rejection after a failed domain savepoint',:'domain_sqlstate'='23514');
select app.finish_sync_operation(test.u(5),test.u(232),'rejected','Grade outside range');
SQL
wait_for_connection schema-sync-a "state='idle in transaction'"
run_sql svc_sync >"$scratch/replay.out" 2>&1 <<'SQL' &
set application_name='schema-sync-b';
begin;
select test.check_test('Concurrent replay returns the committed terminal outcome',status='rejected')
from app.ingest_sync_envelope(test.u(2),test.u(5),test.u(232),test.u(95),3,
  decode('01','hex'),'{"type":"fixture"}','2027-09-10T12:00:00Z',test.u(2095),repeat('95',32));
commit;
SQL
sync_replay=$!
wait_for_connection schema-sync-b "wait_event_type='Lock'"
run_sql svc_auth <<'SQL'
begin;
set local lock_timeout='2s';
insert into login_events(user_id,method,status) values(test.u(20),'passkey','success');
select test.check_test('B5 auth can commit while a different school sync transaction is held',true);
commit;
SQL
printf 'commit;\n\\q\n' >&3
exec 3>&-
if ! wait "$sync_writer"; then
    cat "$scratch/sync.out" >&2
    exit 1
fi
awk '/NOTICE:.*(PASS|FAIL)/' "$scratch/sync.out"
if ! wait "$sync_replay"; then
    cat "$scratch/replay.out" >&2
    exit 1
fi
cat "$scratch/replay.out"

run_sql postgres <<'SQL'
select test.check_test('Concurrent replay preserves one receipt and one sequence increment',
  (select count(*)=1 from sync_envelopes where op_id=test.u(232) and status='rejected')
  and (select last_client_seq=3 from app.device_state where device_id=test.u(95)));
SQL

# Verify revocation between ingestion and operation start using separate service logins.
run_sql svc_auth <<'SQL'
insert into sessions(id,user_id,device_id,plane,token_hash,expires_at)
values(test.u(2096),test.u(10),test.u(95),'staff',sha256(convert_to(repeat('96',32),'UTF8')),
  now()+interval '1 hour');
SQL
mkfifo "$scratch/revoke.fifo"
run_sql svc_sync < "$scratch/revoke.fifo" >"$scratch/revoke.out" 2>&1 &
revoked_sync=$!
exec 3>"$scratch/revoke.fifo"
cat >&3 <<'SQL'
set application_name='schema-revoked-sync';
begin;
select op_id from app.ingest_sync_envelope(test.u(2),test.u(5),test.u(235),test.u(95),4,
  decode('01','hex'),'{}',now(),test.u(2096),repeat('96',32));
SQL
wait_for_connection schema-revoked-sync "state='idle in transaction'"
run_sql svc_auth -c 'update sessions set revoked_at=clock_timestamp() where id=test.u(2096)'
cat >&3 <<'SQL'
select test.reject('N3 session revocation committed after ingestion stops the sync operation','28000',$q$
  select app.begin_sync_operation(test.u(5),test.u(235),test.u(2096),repeat('96',32))$q$);
select app.finish_sync_operation(test.u(5),test.u(235),'rejected','Session revoked');
commit;
\q
SQL
exec 3>&-
if ! wait "$revoked_sync"; then
    cat "$scratch/revoke.out" >&2
    exit 1
fi
awk '/NOTICE:.*(PASS|FAIL)/' "$scratch/revoke.out"

# Sign a canonical fixture message outside PostgreSQL and re-verify only stored material.
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -out "$scratch/signing.pem"
openssl pkey -in "$scratch/signing.pem" -pubout -outform DER -out "$scratch/public.der"
run_sql svc_auth -v public_key="$(xxd -p -c 100000 "$scratch/public.der")" <<'SQL'
select app.open_device_session(test.u(10),test.u(236),decode(:'public_key','hex'),null,
  test.u(237),sha256(convert_to(repeat('37',32),'UTF8')),'staff',now()+interval '1 hour');
SQL
canonical=$(run_sql svc_sync -Atc "select encode(app.sync_signature_message(
    test.u(2),test.u(5),test.u(238),test.u(236),1,'2027-09-10T12:00:00Z','{\"type\":\"signature fixture\"}'),'hex')")
printf '%s' "$canonical" | xxd -r -p > "$scratch/signable"
openssl dgst -sha256 -sign "$scratch/signing.pem" -out "$scratch/signature.der" "$scratch/signable"
run_sql svc_sync -v signature="$(xxd -p -c 100000 "$scratch/signature.der")" <<'SQL'
begin;
select op_id from app.ingest_sync_envelope(test.u(2),test.u(5),test.u(238),test.u(236),1,
  decode(:'signature','hex'),'{"type":"signature fixture"}','2027-09-10T12:00:00Z',test.u(237),repeat('37',32));
select app.finish_sync_operation(test.u(5),test.u(238),'applied');
select op_id from app.ingest_sync_envelope(test.u(2),test.u(5),test.u(239),test.u(236),2,
  decode(:'signature','hex'),'{"type":"altered fixture"}','2027-09-10T12:00:00Z',test.u(237),repeat('37',32));
select app.finish_sync_operation(test.u(5),test.u(239),'rejected','Fixture mismatch');
commit;
SQL

check_stored_signature() {
    local op=$1
    local digest signature key
    IFS='|' read -r digest signature key < <(run_sql svc_jobs -Atc "select
      encode(m.signed_digest,'hex'),encode(m.signature,'hex'),encode(m.public_key,'hex')
      from app.sync_signature_queue q cross join lateral app.sync_signature_material(q.school_year_id,q.op_id) m
      where q.school_year_id=test.u(5) and q.op_id=test.u($op)")
    [[ ${#digest} -eq 64 && -n $signature && -n $key ]] || return 2
    printf '%s' "$digest" | xxd -r -p > "$scratch/stored-digest"
    printf '%s' "$signature" | xxd -r -p > "$scratch/stored-signature"
    printf '%s' "$key" | xxd -r -p > "$scratch/stored-key"
    openssl pkeyutl -verify -pubin -inkey "$scratch/stored-key" -keyform DER \
        -sigfile "$scratch/stored-signature" -in "$scratch/stored-digest" -pkeyopt digest:sha256
}
verified=false
mismatch=false
if check_stored_signature 238 >"$scratch/verified.out" 2>&1; then
    verified=true
fi
if check_stored_signature 239 >"$scratch/mismatch.out" 2>&1; then
    mismatch=false
elif [[ $? == 1 ]]; then
    mismatch=true
fi
run_sql postgres -v verified="$verified" -v mismatch="$mismatch" <<'SQL'
select test.check_test('First device registration records the session created by the auth service',
  exists(select from audit_log where table_name='devices' and row_id=test.u(236)
    and actor_id=test.u(10) and session_id=test.u(237) and device_id=test.u(236)));
select test.check_test('N3 jobs verify a valid stored ECDSA signature and flag altered signed content',
  :'verified'::boolean and :'mismatch'::boolean);
SQL

run_sql svc_jobs <<'SQL'
insert into audit_anchors(school_id,school_year_id,stream_kind,stream_id,audit_id,hash,signature,
  signing_key_id,published_at,publication_uri)
select school_id,school_year_id,stream_kind,stream_id,audit_id,hash,decode('01','hex'),
  'test key',clock_timestamp()-interval '1 second','fixture:published-before-recording'
from app.audit_tips where school_id=test.u(2) and school_year_id=test.u(5) and stream_kind='staff';
select test.check_test('m1 jobs can record a previously published matching anchor',
  app.verify_audit_chain(test.u(2),test.u(5)));
SQL

run_sql postgres <<'SQL'
select test.publish_tips();
select test.check_test('N1 parent and staff writes independently verify for the same school and year',
  app.verify_audit_chain(test.u(2),test.u(5),'parent')
  and app.verify_audit_chain(test.u(2),test.u(5),'staff')
  and exists (select from audit_log where stream_kind='parent' and school_id=test.u(2)
    and school_year_id=test.u(5) and table_name='messages'));
select test.check_test('m2 user credential stream has an independently verifiable tip',
  app.verify_audit_chain(test.u(10),null,'user'));
select test.check_test('Concurrent writers commit and verify in the same school-year chain',
  (select count(*)=3 from audit_log where school_year_id=test.u(5)
    and school_id=test.u(2) and row_id in (test.u(230),test.u(231),test.u(233)))
  and app.verify_audit_chain(test.u(2),test.u(5)));
select test.check_test('Concurrent grades for the same pupil and subject both reach the aggregate',
  (select grade_count=2 and average=4.50 from student_subject_summary
    where school_year_id=test.u(5) and student_id=test.u(144) and subject_id=test.u(50)));
select test.reject('Archive refuses a writable year','23514',$q$
  select app.detach_year_partitions(test.u(5))$q$);
select app.detach_year_partitions(test.u(4));
select test.check_test('M11 archival detaches all seven year leaves with existing request references',
  (select count(*)=0 from pg_inherits i join pg_class c on c.oid=i.inhrelid
    where right(c.relname,34)='_y00000000000000000000000000000004')
  and exists (select from change_requests_y00000000000000000000000000000004 where id=test.u(192))
  and exists (select from justification_requests_y00000000000000000000000000000004 where absence_id=test.u(71)));
select test.check_test('B4/M11 later year verifies independently after prior partition detach',
  app.verify_audit_chain(test.u(2),test.u(5)));
select test.check_test('B4/M11 detached archive itself verifies for an unmodified school',
  app.verify_audit_chain(test.u(3),test.u(4)));
select count(*) as total,count(*) filter (where passed) as passed,
  count(*) filter (where not passed) as failed from test.results;
do $$begin
  if exists(select from test.results where not passed) then raise exception 'Schema acceptance tests failed'; end if;
end$$;
SQL
