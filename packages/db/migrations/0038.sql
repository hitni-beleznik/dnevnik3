begin;
set local role migrator;

alter table notifications drop constraint notifications_kind_check;
alter table notifications add check(kind in (
  'grade','absence','absence_decided','test_scheduled','final_grade','message','class_teacher_changed',
  'transfer_guardian_disabled','login_alert','security_incident','term_results_revising','eid_linked'));
alter table jobs.mail_outbox drop constraint mail_outbox_kind_check;
alter table jobs.mail_outbox add check(kind in ('invite','setup','login','incident','recovery','digest','eid_linked'));

alter table app.eid_links add column source_session uuid references sessions(id);
-- Recover the originating session for links created before this migration.
update app.eid_links l set source_session=(
  select a.session_id from audit_log a where a.table_name='eid_links' and a.actor_id=l.user_id
    and a.payload->>'event'='eid_linked' order by a.id desc limit 1);
delete from app.eid_links l using sessions s where s.id=l.source_session and s.revoked_at is not null;

create or replace function app.link_eid(p_session uuid,p_identity bytea) returns void language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare actor uuid:=app.current_user();
declare previous app.eid_links%rowtype;
declare event jsonb;
declare notice_id uuid:=gen_random_uuid();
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
  insert into app.eid_links(user_id,identity_hash,source_session) values(actor,p_identity,p_session)
  on conflict (user_id) do update set identity_hash=excluded.identity_hash,linked_at=excluded.linked_at,source_session=excluded.source_session;
  event:=jsonb_build_object('event','eid_linked');
  insert into app.audit_pending(stream_kind,stream_id,actor_id,session_id,device_id,table_name,row_id,action,payload,payload_hash)
  values('user',actor,actor,p_session,(context->>5)::uuid,'eid_links',actor,'insert',event,sha256(convert_to(event::text,'UTF8')));
  -- A separate event is necessary when this session already had a login alert.
  with schools_for_actor as (
    select distinct school_id from memberships where user_id=actor and school_id is not null
      and active and role not in ('guardian','student')
  ), push_alert as (
    insert into notifications(school_id,user_id,kind,dedupe_key)
    select school_id,actor,'eid_linked','eid-link:'||notice_id||':'||school_id from schools_for_actor
    on conflict do nothing
  )
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
  select m.school_id,v.email,'eid_linked','eid-link:'||notice_id||':'||m.school_id
  from schools_for_actor m join app.verified_addresses v on v.user_id=actor on conflict do nothing;
end $$;

create or replace function app.deliverable_push(p_clock timestamptz) returns table (
  id uuid, kind text, endpoint text, p256dh text, auth text
) language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select n.id,n.kind,s.endpoint,s.p256dh,s.auth
  from notifications n join push_subscriptions s using(user_id)
  left join notification_prefs p using(user_id)
  where n.pushed_at is null and n.created_at>now()-interval '7 days'
    and coalesce(p.push_enabled,true)
    and coalesce((select c.push_enabled from child_notification_prefs c
      where (c.user_id,c.student_id,c.kind)=(n.user_id,n.student_id,n.kind)),true)
    and (n.kind in ('login_alert','eid_linked','security_incident') or app.outside_quiet_hours(p.quiet_start,p.quiet_end,p_clock))
    and (n.kind<>'message' or exists (select from message_threads t where t.student_id=n.student_id
      and t.school_id=n.school_id and (t.staff_user_id=n.user_id and exists(select from memberships m where (m.school_id,m.user_id)=(n.school_id,n.user_id) and m.role in ('teacher','class_teacher') and m.active)
        or t.parent_user_id=n.user_id and exists(select from guardians g join memberships m using(school_id,user_id)
          where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
            and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian'))))
    and (n.kind not in ('grade','absence','term_results_revising') or exists (
      select from guardians g join memberships m using(school_id,user_id)
      where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
        and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian'
    ))
  order by n.created_at,n.id,s.id
$$;
create function app.account_eid() returns timestamptz language sql stable security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select l.linked_at from app.eid_links l where l.user_id=app.current_user()
    and app.eid_account(l.identity_hash)=l.user_id
$$;

create function app.unlink_account_eid() returns void language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare context jsonb:=app.request_context();
declare actor uuid:=app.current_user();
declare event jsonb:='{"event":"eid_unlinked"}';
begin
  if actor is null then raise insufficient_privilege; end if;
  perform app.lock_account(actor);
  if exists(select from sessions where id=(context->>4)::uuid and shared) then raise insufficient_privilege; end if;
  delete from app.eid_links where user_id=actor;
  if not found then return; end if;
  insert into app.audit_pending(stream_kind,stream_id,actor_id,session_id,device_id,table_name,row_id,action,payload,payload_hash)
  values('user',actor,actor,(context->>4)::uuid,(context->>5)::uuid,'eid_links',actor,'delete',event,sha256(convert_to(event::text,'UTF8')));
end $$;

create function app.unlink_eid_on_revocation() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  delete from app.eid_links where source_session=new.id;
  return null;
end $$;
create trigger unlink_eid_on_revocation after update of revoked_at on sessions for each row
when (old.revoked_at is null and new.revoked_at is not null) execute function app.unlink_eid_on_revocation();

alter table devices add column eid_provider text;
create unique index eid_device_per_provider on devices(user_id,eid_provider) where eid_provider is not null;
-- Old eID device rows are retained for audit references. Reuse the most recent row.
update devices d set eid_provider='oidc' where d.id in (
  select distinct on (user_id) id from devices
  where label='еИД пријава' and exists(select from login_events e where e.device_id=devices.id and e.method='eid')
  order by user_id,created_at desc,id
);

create function app.open_eid_session(p_user uuid,p_device uuid,p_key bytea,p_session uuid,
  p_token_hash bytea,p_expires timestamptz,p_ip bytea,p_provider text)
returns table (device uuid,sequence bigint,fresh boolean)
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  perform app.lock_account(p_user);
  select d.id into device from devices d
    where d.user_id=p_user and d.eid_provider in (p_provider,'oidc')
    order by (d.eid_provider=p_provider) desc limit 1 for update;
  fresh:=device is null;
  device:=coalesce(device,p_device);
  perform app.set_request_context(p_user,p_session,device,null,'svc_auth',p_expires);
  if fresh then
    insert into devices(id,user_id,public_key,label,eid_provider) values(device,p_user,p_key,'еИД пријава',p_provider);
  else
    update sessions set revoked_at=now() where device_id=device and revoked_at is null;
    update devices set public_key=p_key,revoked_at=null,eid_provider=p_provider where id=device;
  end if;
  insert into sessions(id,user_id,device_id,plane,token_hash,expires_at,ip_hash,shared)
    values(p_session,p_user,device,'staff',p_token_hash,p_expires,p_ip,true);
  select last_client_seq into sequence from app.device_state where device_id=device;
  sequence:=coalesce(sequence,0);
  return next;
end $$;

grant execute on function app.account_eid(),app.unlink_account_eid(),
  app.open_eid_session(uuid,uuid,bytea,uuid,bytea,timestamptz,bytea,text) to svc_auth;
commit;
