begin;
set local role migrator;

grant execute on function app.standby_current(bigint) to svc_auth;

create function app.request_device() returns uuid
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select (app.request_context()->>5)::uuid
$$;
revoke all on function app.request_device() from public;
grant execute on function app.current_user(),app.request_device() to api_staff,api_parent,svc_auth;

create function app.sync_rate_identity(p_session uuid,p_token text)
returns table(user_id uuid,device_id uuid)
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  return query select s.user_id,s.device_id from app.authenticated_session(p_session,p_token,'staff') s;
exception when invalid_authorization_specification then
  return;
end $$;
revoke all on function app.sync_rate_identity(uuid,text) from public;
grant execute on function app.sync_rate_identity(uuid,text) to svc_sync;
commit;
