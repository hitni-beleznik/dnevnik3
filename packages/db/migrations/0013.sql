begin;
set local role migrator;

create policy coordinator_audit on audit_log for select to api_staff
  using (app.has_role(school_id,'coordinator'));
create index on audit_log(school_id,school_year_id,session_id,id desc) where session_id is not null;

create function app.verify_school_audit(p_school uuid,p_year uuid,p_stream text) returns boolean
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select case when app.is_school_admin(p_school) and p_stream in ('staff','parent')
    then app.verify_audit_chain(p_school,p_year,p_stream) else false end
$$;

create table app.session_rollbacks (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  session_id uuid not null references sessions(id),
  requested_by uuid not null references users(id),
  reason text not null check(length(btrim(reason)) between 1 and 2000),
  requested_at timestamptz not null default now(),
  approved_by uuid references users(id),
  approved_at timestamptz,
  operation_count int,
  unique(school_id,school_year_id,session_id),
  check(approved_by is distinct from requested_by),
  check(num_nonnulls(approved_by,approved_at,operation_count) in (0,3))
);
alter table app.session_rollbacks enable row level security;
create policy rollbacks_read on app.session_rollbacks for select to api_staff using (app.is_school_admin(school_id));
grant select on app.session_rollbacks to api_staff;
create trigger audit_session_rollback after insert or update on app.session_rollbacks
for each row execute function app.write_audit('session_rollbacks');

create function app.request_session_rollback(p_school uuid,p_year uuid,p_session uuid,p_reason text) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare request_id uuid;
begin
  if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
  if not exists (select from sessions s where s.id=p_session and s.plane='staff' and s.revoked_at is not null)
    or not exists(select from audit_log a where (a.school_id,a.school_year_id,a.session_id)=
      (p_school,p_year,p_session) and a.stream_kind='staff') then raise check_violation; end if;
  insert into app.session_rollbacks(school_id,school_year_id,session_id,requested_by,reason)
    values(p_school,p_year,p_session,app.current_user(),p_reason)
    on conflict(school_id,school_year_id,session_id) do nothing returning id into request_id;
  if request_id is null then
    select id into request_id from app.session_rollbacks where (school_id,school_year_id,session_id)=(p_school,p_year,p_session);
  end if;
  return request_id;
end $$;

-- Only the approval procedure can create this transaction-local, row-specific exception.
create table app.rollback_register_step (
  xid xid8 primary key,
  school_id uuid not null,
  school_year_id uuid not null,
  record_type text not null,
  record_id uuid not null,
  actor uuid not null
);
alter table app.rollback_register_step enable row level security;

create function app.is_rollback_step(p_school uuid,p_year uuid,p_type text,p_id uuid) returns boolean
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select exists (select from app.rollback_register_step r where
    (r.xid,r.school_id,r.school_year_id,r.record_type,r.record_id,r.actor)=
    (pg_current_xact_id_if_assigned(),p_school,p_year,p_type,p_id,app.current_user()))
$$;

do $$
declare definition text;
begin
  select pg_get_functiondef('app.consume_register_change()'::regprocedure) into definition;
  if strpos(definition,'if app.current_user() is null or')=0 then raise exception 'Expected migration source was not found'; end if;
  execute replace(definition,'if app.current_user() is null or',
    'if app.current_user() is null or app.is_rollback_step(old.school_id,old.school_year_id,tg_argv[0],old.id) or');
end $$;

create function app.approve_session_rollback(p_school uuid,p_year uuid,p_request uuid) returns int
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp set timezone='UTC' set datestyle='ISO, YMD' as $$
declare
  request app.session_rollbacks%rowtype;
  entry audit_log%rowtype;
  current_row jsonb;
  applied int := 0;
  record_type text;
  previous lessons%rowtype;
begin
  if not app.has_role(p_school,'coordinator') then raise insufficient_privilege; end if;
  select * into request from app.session_rollbacks where (school_id,school_year_id,id)=(p_school,p_year,p_request) for update;
  if not found or request.requested_by=app.current_user() then raise insufficient_privilege; end if;
  if request.approved_at is not null then return request.operation_count; end if;
  if not app.verify_audit_chain(p_school,p_year,'staff') then raise check_violation using message='Audit verification required'; end if;
  for entry in select * from audit_log where (school_id,school_year_id,session_id)=(p_school,p_year,request.session_id)
    and stream_kind='staff' order by id desc
  loop
    record_type:=case entry.table_name when 'lessons' then 'lesson' when 'grades' then 'grade' when 'absences' then 'absence' end;
    if record_type is null or entry.payload is null or not (
      entry.action='insert' or (record_type='lesson' and entry.action='update' and
        (entry.payload->0)-array['topic','monitors','updated_at']=(entry.payload->1)-array['topic','monitors','updated_at']))
    then raise check_violation using message='Session has records that need manual correction'; end if;
    execute format('select to_jsonb(t) from public.%I t where (school_id,school_year_id,id)=($1,$2,$3) for update',entry.table_name)
      into current_row using p_school,p_year,entry.row_id;
    if current_row-'updated_at' is distinct from (entry.payload->1)-'updated_at' then
      raise check_violation using message='A later change conflicts with this session rollback';
    end if;
    if record_type='lesson' and entry.action='insert' and exists(
      select from absences a where (a.school_id,a.school_year_id,a.lesson_id)=(p_school,p_year,entry.row_id) and a.deleted_at is null)
    then raise check_violation using message='An unrelated absence still uses this lesson'; end if;
    if record_type='grade' and entry.action='insert' and exists(
      select from grades g where (g.school_id,g.school_year_id,g.corrects_grade_id)=(p_school,p_year,entry.row_id) and g.deleted_at is null)
    then raise check_violation using message='An unrelated correction still uses this grade'; end if;
    insert into app.rollback_register_step values(pg_current_xact_id(),p_school,p_year,record_type,entry.row_id,app.current_user());
    if entry.action='insert' then
      execute format('update public.%I set deleted_at=statement_timestamp(),deleted_by=app.current_user()%s
        where (school_id,school_year_id,id)=($1,$2,$3)',entry.table_name,
        case when record_type='grade' then ',delete_reason=''Враћање промена из пријаве''' else '' end)
        using p_school,p_year,entry.row_id;
    else
      previous := jsonb_populate_record(null::lessons,entry.payload->0);
      update lessons set topic=previous.topic,monitors=previous.monitors
        where (school_id,school_year_id,id)=(p_school,p_year,entry.row_id);
    end if;
    delete from app.rollback_register_step where xid=pg_current_xact_id();
    applied:=applied+1;
  end loop;
  if applied=0 then raise check_violation; end if;
  update app.session_rollbacks set approved_by=app.current_user(),approved_at=statement_timestamp(),operation_count=applied where id=p_request;
  return applied;
end $$;

-- Hardware setup adds a credential without resetting existing credentials.
alter table app.passkey_setups add column hardware boolean not null default false;
create function app.issue_hardware_setup(p_school uuid,p_user uuid,p_hash bytea,p_secret text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare address text;
begin
  if not app.has_role(p_school,'coordinator') or p_user=app.current_user() or not exists (
    select from memberships where school_id=p_school and user_id=p_user and active and role in ('teacher','class_teacher')
  ) then raise insufficient_privilege; end if;
  perform app.lock_account(p_user);
  select email into address from app.verified_addresses where user_id=p_user;
  if not found then raise check_violation; end if;
  update app.passkey_setups set used_at=now() where user_id=p_user and hardware and used_at is null;
  insert into app.passkey_setups(token_hash,user_id,expires_at,hardware)
    values(p_hash,p_user,now()+interval '72 hours',true);
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe,secret)
    values(p_school,address,'setup','setup:'||encode(p_hash,'hex'),p_secret);
end $$;

revoke all on function app.verify_school_audit(uuid,uuid,text),app.request_session_rollback(uuid,uuid,uuid,text),
  app.approve_session_rollback(uuid,uuid,uuid),app.is_rollback_step(uuid,uuid,text,uuid),
  app.issue_hardware_setup(uuid,uuid,bytea,text) from public;
grant execute on function app.verify_school_audit(uuid,uuid,text),app.request_session_rollback(uuid,uuid,uuid,text),
  app.approve_session_rollback(uuid,uuid,uuid),app.issue_hardware_setup(uuid,uuid,bytea,text) to api_staff;
commit;
