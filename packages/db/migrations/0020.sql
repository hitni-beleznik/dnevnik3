begin;
set local role migrator;

create function app.room_key(p_room text) returns text language sql immutable strict
set search_path=pg_catalog,public,app,pg_temp as $$
  select btrim(regexp_replace(replace(replace(replace(replace(
    translate(lower(normalize(p_room,NFKC)),
      'абвгдђежзијклмнопрстћуфхцчш','abvgdđežzijklmnoprstćufhcčš'),
    'љ','lj'),'њ','nj'),'џ','dž'),chr(160),' '),'[[:space:]]+',' ','g'))
$$;
alter table timetable_slots drop constraint timetable_room_conflict;
alter table timetable_slots add constraint timetable_room_conflict exclude using gist (
  school_id with =,(app.room_key(room)) with =,weekday with =,period_no with =,
  (app.shift_range(shift,shift,'[]')) with &&,(daterange(valid_from,valid_to,'[]')) with &&
) where (room is not null);
do $$
declare constraint_name text;
begin
  select conname into strict constraint_name from pg_constraint where conrelid='app.timetable_drafts'::regclass
    and contype='x' and pg_get_constraintdef(oid) like '%lower(room)%';
  execute format('alter table app.timetable_drafts drop constraint %I',constraint_name);
end $$;
alter table app.timetable_drafts add constraint timetable_draft_room_conflict exclude using gist (
  school_id with =,(app.room_key(room)) with =,weekday with =,period_no with =,
  (app.shift_range(shift,shift,'[]')) with &&,(daterange(valid_from,valid_to,'[]')) with &&
) where (room is not null);
revoke all on function app.room_key(text) from public;

create or replace function app.publish_timetable(p_school uuid,p_year uuid) returns int
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  snapshot jsonb;
  last_version app.timetable_versions%rowtype;
begin
  perform app.lock_school_setup(p_school);
  if not exists (select from school_years where id=p_year and is_current) then raise check_violation; end if;
  perform app.ensure_timetable_draft(p_school,p_year);
  select * into strict last_version from app.timetable_versions where school_id=p_school and school_year_id=p_year
    order by version desc limit 1;
  select coalesce(jsonb_agg(to_jsonb(d) order by d.id),'[]') into snapshot
    from app.timetable_drafts d join classes c on c.id=d.class_id where d.school_id=p_school and c.school_year_id=p_year;
  if last_version.version=0 and snapshot='[]' then raise check_violation using message='timetable_empty'; end if;
  if last_version.version>0 and last_version.slots=snapshot then return last_version.version; end if;
  delete from timetable_slots t using classes c where t.class_id=c.id and t.school_id=p_school and c.school_year_id=p_year;
  insert into timetable_slots select (jsonb_populate_record(null::timetable_slots,slot)).*
    from jsonb_array_elements(snapshot) slot;
  insert into app.timetable_versions(school_id,school_year_id,version,slots,publisher)
    values(p_school,p_year,last_version.version+1,snapshot,app.current_user());
  return last_version.version+1;
end $$;

create table app.hardware_requests (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  user_id uuid not null references users(id),
  requested_by uuid not null references users(id),
  requested_at timestamptz not null default now(),
  approved_by uuid references users(id),
  approved_at timestamptz,
  check(requested_by<>user_id and approved_by<>user_id and approved_by<>requested_by)
);
alter table app.hardware_requests enable row level security;
create policy hardware_director_read on app.hardware_requests for select to api_staff using(app.has_role(school_id,'director'));
grant select on app.hardware_requests to api_staff;
create unique index hardware_pending on app.hardware_requests(school_id,school_year_id,user_id) where approved_at is null;
create trigger audit_hardware_request after insert or update on app.hardware_requests
  for each row execute function app.write_audit('hardware_requests');

create function app.queue_hardware_setup(p_school uuid,p_user uuid,p_hash bytea,p_secret text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare address text;
begin
  perform app.lock_account(p_user);
  select email into address from app.verified_addresses where user_id=p_user;
  if not found then raise check_violation; end if;
  update app.passkey_setups set used_at=now() where user_id=p_user and hardware and used_at is null;
  insert into app.passkey_setups(token_hash,user_id,expires_at,hardware)
    values(p_hash,p_user,now()+interval '72 hours',true);
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe,secret)
    values(p_school,address,'setup','setup:'||encode(p_hash,'hex'),p_secret);
end $$;

create or replace function app.issue_hardware_setup(p_school uuid,p_user uuid,p_hash bytea,p_secret text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'coordinator') or p_user=app.current_user() or app.is_privileged_staff(p_user)
    or not exists(select from memberships where school_id=p_school and user_id=p_user and active and role in ('teacher','class_teacher'))
  then raise insufficient_privilege; end if;
  perform app.queue_hardware_setup(p_school,p_user,p_hash,p_secret);
end $$;

create function app.request_hardware_setup(p_school uuid,p_year uuid,p_user uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare request_id uuid;
begin
  if not app.has_role(p_school,'director') or p_user=app.current_user() or not exists(
    select from memberships where school_id=p_school and user_id=p_user and active
      and role in ('director','coordinator','secretary','pedagogue')
  ) then raise insufficient_privilege; end if;
  insert into app.hardware_requests(school_id,school_year_id,user_id,requested_by)
    values(p_school,p_year,p_user,app.current_user())
  on conflict(school_id,school_year_id,user_id) where approved_at is null do nothing returning id into request_id;
  if request_id is null then select id into request_id from app.hardware_requests
    where (school_id,school_year_id,user_id)=(p_school,p_year,p_user) and approved_at is null;
  end if;
  return request_id;
end $$;

create function app.approve_hardware_setup(p_school uuid,p_year uuid,p_request uuid,p_hash bytea,p_secret text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare request app.hardware_requests%rowtype;
begin
  if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
  select * into request from app.hardware_requests where (school_id,school_year_id,id)=(p_school,p_year,p_request) for update;
  if not found or app.current_user() in (request.requested_by,request.user_id) or not exists(
    select from memberships where school_id=p_school and user_id=request.user_id and active
      and role in ('director','coordinator','secretary','pedagogue')
  ) then raise insufficient_privilege; end if;
  if request.approved_at is not null then return; end if;
  perform app.queue_hardware_setup(p_school,request.user_id,p_hash,p_secret);
  update app.hardware_requests set approved_by=app.current_user(),approved_at=statement_timestamp() where id=p_request;
end $$;
revoke all on function app.is_privileged_staff(uuid),app.queue_hardware_setup(uuid,uuid,bytea,text),
  app.request_hardware_setup(uuid,uuid,uuid),app.approve_hardware_setup(uuid,uuid,uuid,bytea,text) from public;
grant execute on function app.request_hardware_setup(uuid,uuid,uuid),app.approve_hardware_setup(uuid,uuid,uuid,bytea,text) to api_staff;

create or replace function app.issue_passkey_setup(p_user uuid,p_hash bytea,p_secret text,p_recover boolean)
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
  if p_recover then
    if not exists(select from webauthn_credentials where user_id=p_user)
      and not exists(select from sessions where user_id=p_user and plane='staff') then
      raise check_violation using message='recovery_requires_setup';
    end if;
    perform app.reset_access(p_user);
    perform app.notify_security_incident(p_user,'recovery');
  else
    if exists(select from webauthn_credentials where user_id=p_user) then raise insufficient_privilege; end if;
    update app.passkey_setups set used_at=now() where user_id=p_user and used_at is null;
  end if;
  insert into app.passkey_setups(token_hash,user_id,expires_at) values(p_hash,p_user,now()+interval '72 hours');
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe,secret)
    values(school,address,'setup','setup:'||encode(p_hash,'hex'),p_secret);
end $$;
-- Compare the two two-week sets once. A parameterized anti-join with an
-- OR on the period can otherwise rescan visible lessons for each slot.
create function app.dashboard_missing_lessons(p_school uuid,p_year uuid,p_start date,p_end date,p_today date)
returns table(label text,subject text,day date,period_no smallint)
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
  return query with days as materialized (
    select series_day::date as lesson_day,coalesce(calendar.follows_weekday,extract(isodow from series_day)) as weekday
    from generate_series(greatest(p_start,p_today-14),least(p_today-1,p_end),'1 day') as series(series_day)
    left join lateral (select d.kind,d.follows_weekday from calendar_days d
      where d.school_year_id=p_year and d.day=series_day::date and (d.school_id=p_school or d.school_id is null)
      order by d.school_id nulls last limit 1) calendar on true
    where calendar.kind is distinct from 'holiday'
  ), missing as (
    select t.assignment_id,d.lesson_day,t.period_no as period,t.shift
    from timetable_slots t join days d on d.weekday=t.weekday
      and d.lesson_day between t.valid_from and coalesce(t.valid_to,p_end) where t.school_id=p_school
    except
    select l.assignment_id,l.lesson_date,(l.period_no+occupied.extra)::smallint,l.shift
    from lessons l cross join lateral generate_series(0,l.is_block::int) occupied(extra)
    where (l.school_id,l.school_year_id)=(p_school,p_year) and l.deleted_at is null
      and l.lesson_date between greatest(p_start,p_today-14) and least(p_today-1,p_end)
  )
  select c.label,s.name,m.lesson_day,m.period from missing m
  join teaching_assignments a on a.id=m.assignment_id and a.school_id=p_school
  join classes c on c.id=a.class_id and (c.school_id,c.school_year_id)=(p_school,p_year)
  join subjects s on s.id=a.subject_id and s.school_id=p_school
  order by m.lesson_day desc,c.label,m.period;
end $$;
revoke all on function app.dashboard_missing_lessons(uuid,uuid,date,date,date) from public;
grant execute on function app.dashboard_missing_lessons(uuid,uuid,date,date,date) to api_staff;

-- This bounded aggregate checks the director once instead of performing a
-- school-role lookup for every grade created in the term.
create function app.dashboard_grade_tally(p_school uuid,p_year uuid,p_start date,p_end date,p_count_corrected boolean)
returns table(class_id uuid,subject_id uuid,student_id uuid,total int)
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
  return query with superseded as materialized (
    select distinct n.corrects_grade_id from grades n
    where not p_count_corrected and (n.school_id,n.school_year_id)=(p_school,p_year)
      and n.deleted_at is null and n.corrects_grade_id is not null
  )
  select g.class_id,g.subject_id,g.student_id,count(*)::int from grades g
    left join superseded n on n.corrects_grade_id=g.id
  where (g.school_id,g.school_year_id)=(p_school,p_year) and g.deleted_at is null
    and g.graded_on between p_start and p_end and n.corrects_grade_id is null
  group by g.class_id,g.subject_id,g.student_id;
end $$;
revoke all on function app.dashboard_grade_tally(uuid,uuid,date,date,boolean) from public;
grant execute on function app.dashboard_grade_tally(uuid,uuid,date,date,boolean) to api_staff;
commit;
