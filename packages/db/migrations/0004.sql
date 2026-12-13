begin;
create schema jobs authorization migrator;
set local role migrator;
revoke all on schema jobs from public;
grant usage on schema jobs to svc_jobs;
create table jobs.mail_outbox (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools,
  recipient text,
  kind text not null check(kind in ('invite','setup','login','incident','recovery','digest')),
  dedupe text not null unique,
  secret text,
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  sent_at timestamptz
);
create index mail_pending on jobs.mail_outbox(available_at) where sent_at is null and attempts<3;
create table jobs.mail_quota (
  school_id uuid primary key references schools,
  started_at timestamptz not null,
  count int not null check(count>0)
);
create table jobs.jobs_dead_letter (
  key text primary key,
  task text not null,
  attempts int not null,
  failed_at timestamptz not null default now()
);
grant select,insert,update,delete on jobs.mail_outbox,jobs.mail_quota to svc_jobs;
grant select,insert on jobs.jobs_dead_letter to svc_jobs;

create function app.dead_letter_counts() returns table(task text,total bigint)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select d.task,count(*) from jobs.jobs_dead_letter d group by d.task
$$;
revoke all on function app.dead_letter_counts() from public;
grant execute on function app.dead_letter_counts() to api_staff;

create policy staff_subscriptions on push_subscriptions for all to api_staff
  using (user_id=app.current_user()) with check (user_id=app.current_user());
grant select on push_subscriptions to api_staff;
grant insert (user_id,endpoint,p256dh,auth) on push_subscriptions to api_staff;
grant update (p256dh,auth) on push_subscriptions to api_staff;

create table app.security_incidents (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools,
  user_id uuid not null references users,
  kind text not null check(kind in ('incident','recovery')),
  created_at timestamptz not null default now()
);
create trigger security_incident_audit after insert on app.security_incidents
for each row execute function app.write_audit('security_incidents');

create function app.lock_account(p_user uuid) returns void language sql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended(p_user::text,781))
$$;
revoke all on function app.lock_account(uuid) from public;
grant execute on function app.lock_account(uuid) to svc_auth;

create function app.reset_access(p_user uuid) returns void language sql
set search_path=pg_catalog,public,app,pg_temp as $$
  update app.passkey_setups set used_at=now() where user_id=p_user and used_at is null;
  update webauthn_credentials set revoked_at=now() where user_id=p_user and revoked_at is null;
  update totp_secrets set revoked_at=now() where user_id=p_user and revoked_at is null;
  update sessions set revoked_at=now() where user_id=p_user and revoked_at is null;
$$;
revoke all on function app.reset_access(uuid) from public;

alter table notifications drop constraint notifications_kind_check;
alter table notifications add check(kind in (
  'grade','absence','absence_decided','test_scheduled','final_grade','message','class_teacher_changed',
  'transfer_guardian_disabled','login_alert','security_incident'));

create function app.notify_security_incident(p_user uuid,p_kind text) returns void
language sql set search_path=pg_catalog,public,app,pg_temp as $$
  with incident as (
    insert into app.security_incidents(school_id,user_id,kind)
    select distinct school_id,p_user,p_kind from memberships
    where user_id=p_user and active and school_id is not null returning *
  ), notices as (
    insert into notifications(school_id,user_id,kind,dedupe_key)
    select distinct i.school_id,m.user_id,'security_incident','incident:'||i.id
    from incident i join memberships m using(school_id)
    where m.active and m.role in ('coordinator','director')
    on conflict do nothing
  )
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
  select i.school_id,v.email,p_kind,p_kind||':'||i.id
  from incident i join app.verified_addresses v on v.user_id=i.user_id
$$;
revoke all on function app.notify_security_incident(uuid,text) from public;

create function app.report_suspicious_login(p_session uuid,p_token text,p_plane text)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  actor uuid := (app.authenticated_session(p_session,p_token,p_plane)).user_id;
begin
  perform app.lock_account(actor);
  perform app.begin_credential_request(p_session,p_token,p_plane);
  perform app.reset_access(actor);
  if p_plane='parent' then
    update guardians set user_id=null,accepted_at=null,invite_token_hash=null,invite_expires_at=null
    where user_id=actor or (user_id is null and invite_email=
      (select email from app.verified_addresses where user_id=actor));
  end if;
  perform app.notify_security_incident(actor,'incident');
end $$;
revoke all on function app.report_suspicious_login(uuid,text,text) from public;
grant execute on function app.report_suspicious_login(uuid,text,text) to svc_auth;

drop function app.issue_passkey_setup(uuid,bytea);
create function app.issue_passkey_setup(p_user uuid,p_hash bytea,p_secret text,p_recover boolean)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  school uuid;
  address text;
begin
  select m.school_id into school from memberships m where m.user_id=p_user and m.active and
    m.role in ('teacher','class_teacher','coordinator','secretary','pedagogue','director')
    and app.has_role(m.school_id,'coordinator') order by m.school_id limit 1;
  if not found then raise insufficient_privilege; end if;
  perform app.lock_account(p_user);
  select email into address from app.verified_addresses where user_id=p_user;
  if not found then raise check_violation using message='Missing verified address'; end if;
  if p_recover or exists(select from webauthn_credentials where user_id=p_user and revoked_at is null) then
    perform app.reset_access(p_user);
    perform app.notify_security_incident(p_user,'recovery');
  else
    update app.passkey_setups set used_at=now() where user_id=p_user and used_at is null;
  end if;
  insert into app.passkey_setups(token_hash,user_id,expires_at) values(p_hash,p_user,now()+interval '72 hours');
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe,secret)
    values(school,address,'setup','setup:'||encode(p_hash,'hex'),p_secret);
end $$;
revoke all on function app.issue_passkey_setup(uuid,bytea,text,boolean) from public;
grant execute on function app.issue_passkey_setup(uuid,bytea,text,boolean) to api_staff;

create function app.queue_guardian_email(p_invite uuid,p_hash bytea,p_secret text) returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe,secret)
  select school_id,invite_email,'invite','invite:'||encode(p_hash,'hex'),p_secret from guardians
  where id=p_invite and invite_token_hash=p_hash and app.is_registrar(school_id)
$$;
revoke all on function app.queue_guardian_email(uuid,bytea,text) from public;
grant execute on function app.queue_guardian_email(uuid,bytea,text) to api_staff;

create or replace function app.queue_login_alert(p_session uuid) returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  with membership_schools as (
    select distinct school_id,user_id from memberships
    where user_id=app.current_user() and school_id is not null and active and role not in ('guardian','student')
      and app.request_context()->>4=p_session::text
  ), push_alert as (
    insert into notifications(school_id,user_id,kind,dedupe_key)
    select school_id,user_id,'login_alert','login:'||p_session||':'||school_id from membership_schools
    on conflict do nothing
  )
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
  select m.school_id,v.email,'login','login:'||p_session||':'||m.school_id
  from membership_schools m join app.verified_addresses v using(user_id)
  on conflict do nothing
$$;

create function app.queue_daily_digest() returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
  select distinct n.school_id,v.email,'digest',
    'digest:'||n.school_id||':'||n.user_id||':'||local.day
  from notifications n join notification_prefs p using(user_id)
  join app.verified_addresses v using(user_id)
  cross join lateral (select (now() at time zone 'Europe/Belgrade')::date as day) local
  where p.email_mode='daily' and n.kind in ('grade','absence','message')
    and (n.created_at at time zone 'Europe/Belgrade')::date=local.day-1
    and exists(select from guardians g join memberships m using(school_id,user_id)
      where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
        and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian')
  on conflict do nothing
$$;
revoke all on function app.queue_daily_digest() from public;
grant execute on function app.queue_daily_digest() to svc_jobs;

create view app.deliverable_mail_links as
select 'setup:'||encode(token_hash,'hex') as dedupe from app.passkey_setups where used_at is null and expires_at>now()
union all select 'invite:'||encode(invite_token_hash,'hex') from guardians
  where invite_expires_at>now() and invite_token_hash is not null and access_enabled;
grant select on app.deliverable_mail_links to svc_jobs;

-- Keep the opaque historical attribution and its original hash after deletion.
alter table audit_log drop constraint audit_log_session_id_fkey, drop constraint audit_log_device_id_fkey;
create function app.remove_parent_account(p_session uuid,p_token text) returns void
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
  delete from memberships where user_id=actor and role='guardian';
  delete from login_events where user_id=actor;
  delete from webauthn_credentials where user_id=actor;
  delete from totp_secrets where user_id=actor;
  delete from sessions where user_id=actor;
  delete from devices where user_id=actor;
  update users set first_name='Уклоњен',last_name='налог',phone=null where id=actor;
end $$;
revoke all on function app.remove_parent_account(uuid,text) from public;
grant execute on function app.remove_parent_account(uuid,text) to svc_auth;
commit;
