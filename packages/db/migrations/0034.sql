begin;
set local role migrator;

alter table sessions add column passkey_authenticated boolean not null default false;
grant select(passkey_authenticated),update(passkey_authenticated) on sessions to svc_auth;

create table app.eid_links (
  user_id uuid primary key references users(id),
  identity_hash bytea not null unique check(octet_length(identity_hash)=32),
  linked_at timestamptz not null default statement_timestamp()
);
alter table app.eid_links enable row level security;

create function app.eid_passkey_session(p_session uuid) returns boolean language sql stable security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select exists(select from sessions s where s.id=p_session and s.user_id=app.current_user()
    and s.id=(app.request_context()->>4)::uuid and s.plane='staff' and s.passkey_authenticated and not s.shared
    and s.revoked_at is null and s.expires_at>statement_timestamp())
  and exists(select from memberships where user_id=app.current_user()
    and active and role in ('teacher','class_teacher','coordinator','secretary','pedagogue','director'))
$$;

create function app.link_eid(p_session uuid,p_identity bytea) returns void language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare actor uuid:=app.current_user();
declare previous app.eid_links%rowtype;
declare event jsonb;
declare context jsonb:=app.request_context();
begin
  if actor is null then raise insufficient_privilege; end if;
  perform app.lock_account(actor);
  if not app.eid_passkey_session(p_session)
    or not exists(select from webauthn_credentials where user_id=actor and revoked_at is null) then
    raise insufficient_privilege;
  end if;
  select * into previous from app.eid_links where user_id=actor;
  if found and exists(select from webauthn_credentials where user_id=actor
      and revoked_at is null and created_at<=previous.linked_at) then
    if previous.identity_hash=p_identity then return; end if;
    raise unique_violation;
  end if;
  insert into app.eid_links(user_id,identity_hash) values(actor,p_identity)
  on conflict (user_id) do update set identity_hash=excluded.identity_hash,linked_at=excluded.linked_at;
  event:=jsonb_build_object('event','eid_linked');
  insert into app.audit_pending(stream_kind,stream_id,actor_id,session_id,device_id,table_name,row_id,action,payload,payload_hash)
  values('user',actor,actor,p_session,(context->>5)::uuid,'eid_links',actor,'insert',event,sha256(convert_to(event::text,'UTF8')));
  -- A separate event is necessary when this session already had a login alert.
  with schools_for_actor as (
    select distinct school_id from memberships where user_id=actor and school_id is not null
      and active and role not in ('guardian','student')
  ), push_alert as (
    insert into notifications(school_id,user_id,kind,dedupe_key)
    select school_id,actor,'login_alert','eid-link:'||p_session||':'||school_id from schools_for_actor
    on conflict do nothing
  )
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
  select m.school_id,v.email,'login','eid-link:'||p_session||':'||m.school_id
  from schools_for_actor m join app.verified_addresses v on v.user_id=actor on conflict do nothing;
end $$;

create function app.eid_account(p_identity bytea) returns uuid language sql stable security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select l.user_id from app.eid_links l where l.identity_hash=p_identity
  and exists(select from webauthn_credentials w where w.user_id=l.user_id
    and w.revoked_at is null and w.created_at<=l.linked_at)
  and exists(select from memberships m where m.user_id=l.user_id
    and m.active and m.role in ('teacher','class_teacher','coordinator','secretary','pedagogue','director'))
$$;
grant execute on function app.eid_passkey_session(uuid),app.link_eid(uuid,bytea),app.eid_account(bytea) to svc_auth;
commit;
