begin;
set local role migrator;

create function app.import_session() returns uuid language sql stable security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select (app.request_context()->>4)::uuid
$$;
revoke all on function app.import_session() from public;
grant execute on function app.import_session() to api_staff;

create function app.lock_import_submission() returns void language sql
security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended(app.import_session()::text,2881))
$$;
revoke all on function app.lock_import_submission() from public;
grant execute on function app.lock_import_submission() to api_staff;

create table app.csv_imports (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  session_id uuid not null references sessions(id),
  envelope text,
  fingerprint bytea not null,
  state text not null default 'queued' check (state in ('queued','running','done')),
  result jsonb,
  created_at timestamptz not null default now()
);
create unique index csv_import_retry on app.csv_imports(session_id,school_id,school_year_id,fingerprint) where state<>'done';
create index csv_import_pending on app.csv_imports(created_at) where state<>'done';
alter table app.csv_imports enable row level security;
create policy csv_import_staff on app.csv_imports for all to api_staff
  using (session_id=app.import_session() and app.has_role(school_id,'coordinator'))
  with check (session_id=app.import_session() and app.has_role(school_id,'coordinator'));
create policy csv_import_worker on app.csv_imports for all to svc_jobs using (true) with check (true);
grant select,insert,update on app.csv_imports to api_staff,svc_jobs;
grant delete on app.csv_imports to svc_jobs;

-- Keep identifying values on their existing restricted tables.
create function app.import_pupil_identity(p_school uuid,p_year uuid)
returns table(id uuid,class_id uuid,first_name text,last_name text,roll_no int,job text,birth_date date)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select s.id,e.class_id,s.first_name,s.last_name,e.roll_no,i.job,p.birth_date
  from enrollments e join classes c on (c.school_id,c.id)=(e.school_id,e.class_id)
  join students s on (s.school_id,s.id)=(e.school_id,e.student_id)
  left join student_identifiers i on i.student_id=s.id
  left join student_private p on (p.school_id,p.student_id)=(e.school_id,s.id)
  where e.school_id=p_school and c.school_year_id=p_year and e.status='active'
    and app.has_role(p_school,'coordinator')
$$;
create function app.import_pupil_identifiers(p_school uuid,p_rows jsonb) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'coordinator') then raise insufficient_privilege; end if;
  insert into student_identifiers(student_id,job)
    select r.id,r.job from jsonb_to_recordset(p_rows) r(id uuid,job text)
    join students s on (s.school_id,s.id)=(p_school,r.id) where r.job is not null;
end $$;

create or replace function app.create_school_teacher(p_school uuid,p_first text,p_last text,p_email text) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare account uuid;
begin
  if not app.has_role(p_school,'coordinator') then raise insufficient_privilege; end if;
  if length(btrim(p_first)) not between 1 and 80 or length(btrim(p_last)) not between 1 and 80
    or length(p_email)>200 or p_email<>lower(p_email) or p_email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    then raise check_violation; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_email,821));
  select user_id into account from app.verified_addresses where email=p_email;
  if account is null then
    insert into users(first_name,last_name) values(p_first,p_last) returning id into account;
    insert into app.verified_addresses(user_id,email) values(account,p_email);
  elsif not exists(select from memberships where user_id=account and active and role in ('teacher','class_teacher')) then
    raise check_violation;
  end if;
  insert into memberships(school_id,user_id,role) values(p_school,account,'teacher')
    on conflict do nothing;
  return account;
end $$;

revoke all on function app.import_pupil_identity(uuid,uuid),app.import_pupil_identifiers(uuid,jsonb) from public;
grant execute on function app.import_pupil_identity(uuid,uuid),app.import_pupil_identifiers(uuid,jsonb) to api_staff;
create function app.is_privileged_staff(p_user uuid) returns boolean language sql stable
set search_path=pg_catalog,public,app,pg_temp as $$
  select exists(select from memberships where user_id=p_user and active
    and role in ('coordinator','director','secretary','pedagogue','region','ministry'))
$$;

revoke all on function app.is_privileged_staff(uuid) from public;

create function app.first_staff_setup(p_school uuid,p_user uuid,p_hash bytea,p_secret text,p_replace boolean)
returns boolean language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare address text;
begin
  if not app.has_role(p_school,'coordinator') or not exists(select from memberships where active
    and (school_id,user_id)=(p_school,p_user) and role in ('teacher','class_teacher','coordinator','secretary','pedagogue','director'))
    then raise insufficient_privilege; end if;
  perform app.lock_account(p_user);
  if app.is_privileged_staff(p_user) or exists(select from webauthn_credentials where user_id=p_user) then return false; end if;
  select email into address from app.verified_addresses where user_id=p_user;
  if not found then return false; end if;
  if not p_replace and exists(select from app.passkey_setups where user_id=p_user and not hardware
    and used_at is null and expires_at>statement_timestamp()) then return false; end if;
  update app.passkey_setups set used_at=now() where user_id=p_user and not hardware and used_at is null;
  insert into app.passkey_setups(token_hash,user_id,expires_at) values(p_hash,p_user,now()+interval '72 hours');
  if p_secret is not null then
    insert into jobs.mail_outbox(school_id,recipient,kind,dedupe,secret)
      values(p_school,address,'setup','setup:'||encode(p_hash,'hex'),p_secret);
  end if;
  return true;
end $$;
revoke all on function app.first_staff_setup(uuid,uuid,bytea,text,boolean) from public;
grant execute on function app.first_staff_setup(uuid,uuid,bytea,text,boolean) to api_staff;

alter table guardians add column signup_first text,add column signup_last text;
create function app.set_imported_guardian_name(p_school uuid,p_invite uuid,p_hash bytea,p_first text,p_last text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  perform app.mark_imported_guardian(p_school,p_invite,p_hash);
  update guardians set signup_first=p_first,signup_last=p_last where (school_id,id)=(p_school,p_invite);
end $$;
revoke all on function app.set_imported_guardian_name(uuid,uuid,bytea,text,text) from public;
grant execute on function app.set_imported_guardian_name(uuid,uuid,bytea,text,text) to api_staff;

create or replace function app.claim_imported_guardian(p_hash bytea) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare address text;
declare account uuid;
declare given text;
declare family text;
begin
  select invite_email,signup_first,signup_last into address,given,family from guardians
    where invite_token_hash=p_hash and import_signup and invite_expires_at>statement_timestamp()
      and access_enabled and accepted_at is null and user_id is null for update;
  if not found then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended(address,821));
  select user_id into account from app.verified_addresses where email=address;
  if found then return account; end if;
  insert into users(first_name,last_name) values (coalesce(given,'Родитељ'),coalesce(family,'Старатељ')) returning id into account;
  insert into app.verified_addresses(user_id,email) values(account,address);
  return account;
end $$;
commit;
