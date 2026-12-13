begin;
set local role migrator;

-- A disconnected receiver or a paused replay always fails closed. The deployer
-- supplies the replay budget in bytes. An idle primary needs no heartbeat write.
create function app.standby_current(p_budget_bytes bigint) returns boolean
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select pg_is_in_recovery() and not pg_is_wal_replay_paused() and exists (
    select from pg_stat_wal_receiver where status='streaming'
      and last_msg_receipt_time > clock_timestamp()-interval '15 seconds'
      and pg_wal_lsn_diff(latest_end_lsn,pg_last_wal_replay_lsn()) <= p_budget_bytes
  )
$$;
revoke all on function app.standby_current(bigint) from public;
grant execute on function app.standby_current(bigint) to api_parent;
drop function app.standby_current();

-- Transformed or unrepresentable payloads keep the digest of the original
-- signature frame so the worker can still re-verify the ECDSA signature.
create table app.sync_frame_digests (
  school_year_id uuid not null,
  op_id uuid not null,
  digest bytea not null check(octet_length(digest)=32),
  primary key(school_year_id,op_id)
);
create function app.ingest_transformed_sync_frame(
  p_school uuid,p_year uuid,p_op uuid,p_device uuid,p_seq bigint,p_signature bytea,
  p_time timestamptz,p_session uuid,p_token text,p_digest bytea,p_payload jsonb,p_rejection text
) returns sync_envelopes language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare
  receipt sync_envelopes;
begin
  receipt := app.ingest_sync_envelope(p_school,p_year,p_op,p_device,p_seq,
    p_signature,p_payload,p_time,p_session,p_token);
  if receipt.status='received' then
    insert into app.sync_frame_digests values(p_year,p_op,p_digest);
    if p_rejection is not null then
      perform app.finish_sync_operation(p_year,p_op,'rejected',p_rejection);
      receipt.status := 'rejected';
      receipt.conflict_reason := p_rejection;
    end if;
  elsif not exists (
    select from app.sync_frame_digests f where (f.school_year_id,f.op_id,f.digest)=(p_year,p_op,p_digest)
  ) then
    raise unique_violation;
  end if;
  return receipt;
end $$;
revoke all on function app.ingest_transformed_sync_frame(uuid,uuid,uuid,uuid,bigint,bytea,timestamptz,uuid,text,bytea,jsonb,text) from public;
grant execute on function app.ingest_transformed_sync_frame(uuid,uuid,uuid,uuid,bigint,bytea,timestamptz,uuid,text,bytea,jsonb,text) to svc_sync;

create or replace function app.sync_signature_material(p_year uuid,p_operation uuid)
returns table (signed_digest bytea,signature bytea,public_key bytea)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select coalesce(f.digest,sha256(app.sync_signature_message(e.school_id,e.school_year_id,e.op_id,e.device_id,
    e.client_seq,e.client_time,e.payload))),e.signature,d.public_key
  from sync_envelopes e join devices d on d.id=e.device_id
  left join app.sync_frame_digests f using(school_year_id,op_id)
  where e.school_year_id=p_year and e.op_id=p_operation and e.status<>'received'
$$;
commit;
