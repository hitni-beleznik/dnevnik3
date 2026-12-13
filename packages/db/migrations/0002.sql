begin;
revoke select on pg_catalog.pg_stat_activity from public;
revoke execute on function pg_catalog.pg_stat_get_activity(integer), pg_catalog.pg_stat_get_backend_activity(integer) from public;
grant select on pg_catalog.pg_stat_activity to pg_read_all_stats;
grant execute on function pg_catalog.pg_stat_get_activity(integer), pg_catalog.pg_stat_get_backend_activity(integer) to pg_read_all_stats;
alter role api_staff set log_parameter_max_length = 0;
alter role api_parent set log_parameter_max_length = 0;
alter role svc_auth set log_parameter_max_length = 0;
alter role svc_sync set log_parameter_max_length = 0;
alter role svc_jobs set log_parameter_max_length = 0;

set local role migrator;
create table app.verified_addresses (
  user_id uuid primary key references users,
  email text not null unique check (email = lower(btrim(email))),
  verified_at timestamptz not null default now()
);
create table app.passkey_setups (
  token_hash bytea primary key check (octet_length(token_hash) = 32),
  user_id uuid not null references users,
  expires_at timestamptz not null,
  used_at timestamptz
);
grant select on app.verified_addresses to svc_auth;
grant select on app.passkey_setups to svc_auth;
grant update (used_at) on app.passkey_setups to svc_auth;

create function app.guardian_invite_account(p_hash bytea) returns uuid
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select v.user_id from guardians g join app.verified_addresses v on v.email=g.invite_email
  where g.invite_token_hash=p_hash and g.invite_expires_at>statement_timestamp()
    and g.accepted_at is null and g.access_enabled
$$;
revoke all on function app.guardian_invite_account(bytea) from public;
grant execute on function app.guardian_invite_account(bytea) to svc_auth;

create function app.queue_recent_guardian_notifications(p_guardian uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  link guardians%rowtype;
begin
  select * into link from guardians where id=p_guardian and user_id=app.current_user()
    and access_enabled and accepted_at is not null;
  if not found or not app.has_role(link.school_id,'guardian') then
    raise insufficient_privilege;
  end if;
  insert into notifications(school_id,user_id,student_id,kind,dedupe_key)
  select link.school_id,link.user_id,link.student_id,entry.kind,entry.kind||':'||entry.school_year_id||':'||entry.id
  from (
    select 'grade' as kind,school_year_id,id from grades where school_id=link.school_id
      and student_id=link.student_id and deleted_at is null and created_at > now()-interval '7 days'
    union all
    select 'absence',school_year_id,id from absences where school_id=link.school_id
      and student_id=link.student_id and deleted_at is null and created_at > now()-interval '7 days'
  ) entry on conflict (user_id,dedupe_key) do nothing;
end $$;
revoke all on function app.queue_recent_guardian_notifications(uuid) from public;
grant execute on function app.queue_recent_guardian_notifications(uuid) to svc_auth;

create policy parent_preferences on notification_prefs for all to api_parent
  using (user_id=app.current_user()) with check (user_id=app.current_user());
create policy parent_subscriptions on push_subscriptions for all to api_parent
  using (user_id=app.current_user()) with check (user_id=app.current_user());
grant select on notification_prefs,push_subscriptions to api_parent;
grant insert (user_id,email_mode,push_enabled) on notification_prefs to api_parent;
grant insert (user_id,endpoint,p256dh,auth) on push_subscriptions to api_parent;
grant update (email_mode,push_enabled) on notification_prefs to api_parent;
grant update (p256dh,auth) on push_subscriptions to api_parent;

alter table notifications drop constraint notifications_kind_check;
alter table notifications add check(kind in (
  'grade','absence','absence_decided','test_scheduled','final_grade','message','class_teacher_changed',
  'transfer_guardian_disabled','login_alert'));
alter table student_transfers add column expired_at timestamptz
  check (expired_at is null or (accepted_at is null and closed_at is null));

create function app.expire_transfers() returns void
language sql security definer set search_path = pg_catalog, public, app, pg_temp as $$
  update student_transfers set expired_at=statement_timestamp()
  where accepted_at is null and closed_at is null and expired_at is null
    and created_at <= statement_timestamp()-interval '720 hours'
$$;
revoke all on function app.expire_transfers() from public;
grant execute on function app.expire_transfers() to svc_jobs;

create function app.warn_disabled_transfer_guardian() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if old.accepted_at is null and new.accepted_at is not null and exists (
    select from guardians where school_id=new.school_id and student_id=new.student_id and not access_enabled
  ) then
    insert into notifications(school_id,user_id,student_id,kind,dedupe_key)
    values(new.destination_school_id,new.accepted_by,new.student_id,'transfer_guardian_disabled','transfer:'||new.id)
    on conflict (user_id,dedupe_key) do nothing;
  end if;
  return null;
end $$;
create trigger warn_disabled_transfer_guardian after update of accepted_at on student_transfers
for each row execute function app.warn_disabled_transfer_guardian();

create table app.checked_signatures (
  school_year_id uuid not null,
  op_id uuid not null,
  checked_at timestamptz not null default now(),
  primary key (school_year_id,op_id)
);
grant select,insert on app.checked_signatures to svc_jobs;

-- Re-check status is enforced by the archive entry point, including direct owner calls.
alter function app.detach_year_partitions(uuid) rename to detach_year_partitions_unchecked;
create function app.detach_year_partitions(p_year uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if exists (
    select from app.sync_signature_queue q where q.school_year_id=p_year and not exists (
      select from app.checked_signatures v where (v.school_year_id,v.op_id)=(q.school_year_id,q.op_id)
    )
  ) then raise check_violation using message='Missing independent sync signature verification'; end if;
  perform app.detach_year_partitions_unchecked(p_year);
end $$;
revoke all on function app.detach_year_partitions(uuid) from public;
commit;

begin;
set local role migrator;
create function app.standby_current() returns boolean language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select pg_is_in_recovery() and exists (
    select from pg_stat_wal_receiver where status='streaming'
      and last_msg_receipt_time > clock_timestamp()-interval '15 seconds'
      and latest_end_lsn <= pg_last_wal_replay_lsn()
  )
$$;
revoke all on function app.standby_current() from public;
grant execute on function app.standby_current() to api_parent;
commit;

begin;
set local role migrator;
create function app.deliverable_push() returns table (
  id uuid, kind text, endpoint text, p256dh text, auth text
) language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select n.id,n.kind,s.endpoint,s.p256dh,s.auth
  from notifications n join push_subscriptions s using(user_id)
  left join notification_prefs p using(user_id)
  where n.pushed_at is null and n.created_at>now()-interval '7 days'
    and coalesce(p.push_enabled,true)
    and (n.kind not in ('grade','absence') or exists (
      select from guardians g join memberships m using(school_id,user_id)
      where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
        and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian'
    ))
  order by n.created_at,n.id,s.id
$$;
revoke all on function app.deliverable_push() from public;
grant execute on function app.deliverable_push() to svc_jobs;
create table app.push_deliveries (
  notification_id uuid not null references notifications on delete cascade,
  endpoint_hash bytea not null,
  primary key(notification_id,endpoint_hash)
);
grant select,insert on app.push_deliveries to svc_jobs;

create function app.queue_login_alert(p_session uuid) returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  insert into notifications(school_id,user_id,kind,dedupe_key)
  select distinct school_id,user_id,'login_alert','login:'||p_session from memberships
  where user_id=app.current_user() and school_id is not null and active and role not in ('guardian','student')
    and app.request_context()->>4=p_session::text
  on conflict (user_id,dedupe_key) do nothing
$$;
revoke all on function app.queue_login_alert(uuid) from public;
grant execute on function app.queue_login_alert(uuid) to svc_auth;
commit;

begin;
set local role migrator;
create function app.issue_passkey_setup(p_user uuid,p_hash bytea) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not exists (
    select from memberships m where m.user_id=p_user and m.active and
      m.role in ('teacher','class_teacher','coordinator','secretary','pedagogue','director')
      and app.has_role(m.school_id,'coordinator')
  ) then raise insufficient_privilege using message='Only the school coordinator can issue this setup'; end if;
  insert into app.passkey_setups(token_hash,user_id,expires_at) values(p_hash,p_user,now()+interval '72 hours');
end $$;
revoke all on function app.issue_passkey_setup(uuid,bytea) from public;
grant execute on function app.issue_passkey_setup(uuid,bytea) to api_staff;
grant execute on function app.standby_current() to svc_auth;
commit;

begin;
set local role migrator;
create table app.request_key_rotation (
  singleton boolean primary key default true check(singleton),
  rotated_at timestamptz not null default now()
);
insert into app.request_key_rotation default values;
create function app.rotate_request_signing_key(p_force boolean default false) returns boolean
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  update app.request_key_rotation set rotated_at=statement_timestamp()
  where singleton and (p_force or rotated_at < statement_timestamp()-interval '30 days');
  if not found then return false; end if;
  update app.request_signing_key set key=gen_random_bytes(32);
  return true;
end $$;
revoke all on function app.rotate_request_signing_key(boolean) from public;
commit;

begin;
set local role migrator;
create function app.initialize_device_sync(p_device uuid,p_session uuid,p_token text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  checked sessions%rowtype := app.authenticated_sync_session(p_session,p_token);
begin
  if checked.device_id is distinct from p_device then raise invalid_authorization_specification; end if;
  insert into app.device_state(device_id,last_online_sync_at) values(p_device,clock_timestamp())
  on conflict(device_id) do nothing;
end $$;
revoke all on function app.initialize_device_sync(uuid,uuid,text) from public;
grant execute on function app.initialize_device_sync(uuid,uuid,text) to svc_sync;
commit;
