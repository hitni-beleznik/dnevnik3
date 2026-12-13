begin;
set local role migrator;

alter table jobs.mail_quota alter column count type numeric;
create function jobs.mail_debt(p_count numeric,p_since timestamptz,p_hourly int,p_now timestamptz)
returns numeric language sql immutable set search_path=pg_catalog as $$
  select greatest(0,p_count-greatest(0,extract(epoch from p_now-p_since))*p_hourly/3600)
$$;
revoke all on function jobs.mail_debt(numeric,timestamptz,int,timestamptz) from public;
grant execute on function jobs.mail_debt(numeric,timestamptz,int,timestamptz) to svc_jobs;

-- Keep the existing audit chain intact. Future guardian audit events contain
-- the row identifier and access state without the delivery address.
create or replace function app.write_audit() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp
set timezone = 'UTC' set datestyle = 'ISO, YMD' set bytea_output = 'hex' as $$
declare
  before_row jsonb;
  after_row jsonb;
  data_row jsonb;
  event_payload jsonb;
  event_hash bytea;
  school uuid;
  year uuid;
  stream text;
  scope uuid;
  context jsonb := app.request_context();
  private_fields constant text[] := array['class_teacher_notes','health_reason_ciphertext',
    'secret_ciphertext','token_hash','ip_hash','invite_token_hash','invite_email','credential_id','public_key'];
begin
  if tg_op <> 'INSERT' then before_row := to_jsonb(old); end if;
  if tg_op <> 'DELETE' then after_row := to_jsonb(new); end if;
  data_row := coalesce(after_row,before_row);
  if session_user='svc_auth' and tg_argv[0] in ('devices','webauthn_credentials','totp_secrets')
     and ((context->>3)::uuid is distinct from (data_row->>'user_id')::uuid or context->>4 is null) then
    raise invalid_authorization_specification using message = 'Credential changes require the account session';
  end if;
  school := (case when tg_argv[0]='schools' then data_row->>'id' else data_row->>'school_id' end)::uuid;
  if tg_argv[0] in ('users','devices','webauthn_credentials','totp_secrets')
      or (tg_argv[0]='memberships' and school is null) then
    stream := 'user';
    scope := (case when tg_argv[0]='users' then data_row->>'id' else data_row->>'user_id' end)::uuid;
    school := null;
  elsif school is not null then
    stream := case when context->>2='api_parent' then 'parent' else 'staff' end;
    scope := school;
    year := (data_row->>'school_year_id')::uuid;
    if year is null and data_row ? 'class_id' then
      select c.school_year_id into year from classes c where c.id=(data_row->>'class_id')::uuid;
    end if;
    if year is null then select y.id into year from school_years y where y.is_current; end if;
  else
    return null;
  end if;

  event_payload := jsonb_build_array(before_row-private_fields,after_row-private_fields);
  if tg_argv[0]='messages' then
    select hmac(convert_to(event_payload::text,'UTF8'),key,'sha256') into strict event_hash
    from app.audit_message_key;
    event_payload := null;
  else
    event_hash := sha256(convert_to(event_payload::text,'UTF8'));
  end if;
  insert into app.audit_pending (stream_kind,stream_id,school_id,school_year_id,
    actor_id,session_id,device_id,operation_id,table_name,row_id,action,payload,payload_hash)
  values (stream,scope,school,year,(context->>3)::uuid,(context->>4)::uuid,(context->>5)::uuid,
    (context->>6)::uuid,tg_argv[0],coalesce(data_row->>'id',data_row->>'student_id',data_row->>'user_id',data_row->>'class_id')::uuid,
    lower(tg_op),event_payload,event_hash);
  return null;
end $$;

create or replace function app.remove_parent_account(p_session uuid,p_token text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  actor uuid := (app.authenticated_session(p_session,p_token,'parent')).user_id;
begin
  perform app.lock_account(actor);
  perform app.begin_credential_request(p_session,p_token,'parent');
  if not exists(select from memberships where user_id=actor and role='guardian' and active)
    or exists(select from memberships where user_id=actor and role<>'guardian') then
    raise insufficient_privilege;
  end if;
  delete from jobs.mail_outbox where recipient=(select email from app.verified_addresses where user_id=actor);
  delete from push_subscriptions where user_id=actor;
  delete from notification_prefs where user_id=actor;
  delete from notifications where user_id=actor;
  delete from messages where sender_id=actor;
  update message_threads set closed_at=now() where parent_user_id=actor and closed_at is null;
  delete from guardians where user_id=actor or (user_id is null and invite_email=
    (select email from app.verified_addresses where user_id=actor));
  delete from app.verified_addresses where user_id=actor;
  delete from memberships where user_id=actor and role='guardian';
  delete from login_events where user_id=actor;
  delete from webauthn_credentials where user_id=actor;
  delete from totp_secrets where user_id=actor;
  delete from sessions where user_id=actor;
  delete from devices where user_id=actor;
  update users set first_name='Уклоњен',last_name='налог',phone=null where id=actor;
end $$;
delete from app.verified_addresses v using users u
where v.user_id=u.id and (u.first_name,u.last_name)=('Уклоњен','налог')
  and not exists(select from memberships m where m.user_id=u.id)
  and not exists(select from devices d where d.user_id=u.id);
commit;
