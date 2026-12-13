begin;
set local role migrator;
grant delete on push_subscriptions to api_staff,api_parent;

create or replace function app.prevent_unrevocation() returns trigger language plpgsql
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    -- A direct UPDATE by svc_auth still fails. Only its trusted recovery
    -- function runs as migrator and can restore the original device key.
    if tg_table_name='devices' and session_user='svc_auth' and current_user='migrator'
       and new.revoked_at is null then
      return new;
    end if;
    raise check_violation using message='A revocation timestamp is immutable';
  end if;
  return new;
end $$;

-- The auth service calls this only after validating registration and consuming
-- a staff setup link for this owner. Retain the signing key and sync sequence.
create function app.restore_setup_device(p_user uuid,p_device uuid,p_key bytea,p_session uuid,p_expiry timestamptz)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  perform app.set_request_context(p_user,p_session,p_device,null,'svc_auth',p_expiry);
  update devices set revoked_at=null
  where id=p_device and user_id=p_user and public_key=p_key and revoked_at is not null;
  if not found then raise invalid_authorization_specification; end if;
  update sessions set revoked_at=now() where device_id=p_device and revoked_at is null;
end $$;
revoke all on function app.restore_setup_device(uuid,uuid,bytea,uuid,timestamptz) from public;
grant execute on function app.restore_setup_device(uuid,uuid,bytea,uuid,timestamptz) to svc_auth;

alter table sync_envelopes add column skipped_absences uuid[]
  check (skipped_absences is null or status='applied');

create function app.finish_sync_operation(p_year uuid,p_operation uuid,p_status text,p_reason text,p_skipped uuid[])
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  perform app.finish_sync_operation(p_year,p_operation,p_status,p_reason);
  if p_skipped is not null then
    update sync_envelopes set skipped_absences=p_skipped
    where school_year_id=p_year and op_id=p_operation and received_xid=pg_current_xact_id_if_assigned();
  end if;
end $$;
revoke all on function app.finish_sync_operation(uuid,uuid,text,text,uuid[]) from public;
grant execute on function app.finish_sync_operation(uuid,uuid,text,text,uuid[]) to svc_sync;
commit;
