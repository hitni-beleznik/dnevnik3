begin;
set local role migrator;

create function app.has_regional_office() returns boolean language sql stable security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select exists (select from memberships where user_id=app.current_user() and role='region' and active)
$$;
create policy regional_school_read on schools for select to api_staff using (app.can_inspect_school(id));
create policy regional_class_read on classes for select to api_staff using (app.can_inspect_school(school_id));
create policy regional_year_read on school_years for select to api_staff using (app.has_regional_office());
drop policy staff_read on inspection_remarks;
create policy inspection_school_read on inspection_remarks for select to api_staff
  using (app.has_role(school_id,'director','coordinator','pedagogue'));
alter table inspection_remarks add foreign key (school_id,class_id) references classes(school_id,id);
create table inspection_replies (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  remark_id uuid not null references inspection_remarks(id),
  author_id uuid not null default app.current_user() references users(id),
  body text not null check(length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index on inspection_replies(remark_id,created_at);
alter table inspection_replies enable row level security;
create policy inspection_reply_read on inspection_replies for select to api_staff using (
  exists (select from inspection_remarks r where r.id=remark_id and r.school_id=inspection_replies.school_id));
create policy inspection_reply_insert on inspection_replies for insert to api_staff with check (
  app.has_role(school_id,'director','coordinator','pedagogue') and author_id=app.current_user()
  and exists (select from inspection_remarks r where r.id=remark_id and r.school_id=inspection_replies.school_id));
grant select,insert(school_id,remark_id,body) on inspection_replies to api_staff;

create table support_notes (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  student_id uuid not null references students(id),
  author_id uuid not null default app.current_user() references users(id),
  flagged boolean not null,
  body text not null check(length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index on support_notes(school_id,student_id,created_at desc);
alter table support_notes enable row level security;
create policy support_read on support_notes for select to api_staff using (app.has_role(school_id,'pedagogue'));
create policy support_write on support_notes for insert to api_staff with check (
  app.has_role(school_id,'pedagogue') and author_id=app.current_user() and exists (
    select from app.readable_pupils() p where (p.school_id,p.student_id)=(support_notes.school_id,support_notes.student_id)));
grant select,insert(school_id,student_id,flagged,body) on support_notes to api_staff;

-- Log the occurrence and actor without copying confidential text into a school stream.
create function app.audit_support_note() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare
  year uuid := (select id from school_years where is_current);
  context jsonb := app.request_context();
begin
  insert into app.audit_pending(stream_kind,stream_id,school_id,school_year_id,actor_id,session_id,device_id,
    operation_id,table_name,row_id,action,payload,payload_hash)
  values ('staff',new.school_id,new.school_id,year,new.author_id,(context->>4)::uuid,(context->>5)::uuid,
    (context->>6)::uuid,'support_notes',new.id,'insert',null,sha256(convert_to('support note','UTF8')));
  return null;
end $$;
create trigger audit_support after insert on support_notes for each row execute function app.audit_support_note();
create trigger audit_inspection_reply after insert on inspection_replies for each row execute function app.write_audit('inspection_replies');

-- School setup is serialized to make natural-key matching and confirmation atomic.
create function app.lock_school_setup(p_school uuid) returns void language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'coordinator') then raise insufficient_privilege; end if;
  perform from schools where id=p_school for no key update;
end $$;

create function app.create_school_teacher(p_school uuid,p_first text,p_last text,p_email text) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare account uuid;
begin
  perform app.lock_school_setup(p_school);
  if length(btrim(p_first)) not between 1 and 80 or length(btrim(p_last)) not between 1 and 80
    or length(p_email)>200 or p_email<>lower(p_email) or p_email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    or exists(select from app.verified_addresses where email=p_email) then raise check_violation; end if;
  insert into users(first_name,last_name) values(p_first,p_last) returning id into account;
  insert into memberships(school_id,user_id,role) values(p_school,account,'teacher');
  insert into app.verified_addresses(user_id,email) values(account,p_email);
  return account;
end $$;

create function app.school_directory(p_school uuid)
returns table(id uuid,first_name text,last_name text,roles member_role[],email text)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select u.id,u.first_name,u.last_name,array_agg(m.role order by m.role),
    case when app.has_role(p_school,'coordinator') then a.email end
  from memberships m join users u on u.id=m.user_id left join app.verified_addresses a on a.user_id=u.id
  where m.school_id=p_school and m.active and app.has_role(p_school,'director','coordinator','secretary')
    and m.role in ('teacher','class_teacher','pedagogue','secretary','coordinator','director')
  group by u.id,a.email
$$;

alter table class_group_members add column starts_on date,add column ends_on date,
  add check (ends_on is null or starts_on is null or ends_on>=starts_on);
grant insert(starts_on,ends_on),update(starts_on,ends_on) on class_group_members to api_staff;
create function app.check_group_dates() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if new.starts_on>new.ends_on then raise check_violation using message='Group membership ends before its start'; end if;
  if (new.starts_on is not null or new.ends_on is not null) and not exists (
    select from class_groups g join enrollments e on (e.class_id,e.school_id)=(g.class_id,g.school_id)
    where (g.id,g.school_id,e.student_id)=(new.group_id,new.school_id,new.student_id)
      and daterange(e.enrolled_on,e.left_on,'[]') @> daterange(coalesce(new.starts_on,e.enrolled_on),coalesce(new.ends_on,e.left_on),'[]')
  ) then raise check_violation using message='Group dates must stay inside enrollment'; end if;
  return new;
end $$;
create trigger group_member_dates before insert or update on class_group_members for each row execute function app.check_group_dates();

create function app.check_lesson_calendar() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if new.deleted_at is null and (tg_op='INSERT' or new.lesson_date is distinct from old.lesson_date)
    and (select kind from calendar_days d where d.school_year_id=new.school_year_id and d.day=new.lesson_date
      and (d.school_id=new.school_id or d.school_id is null) order by (d.school_id is not null) desc limit 1)='holiday'
  then raise check_violation using message='The calendar marks this date as a holiday'; end if;
  return new;
end $$;
create trigger lesson_calendar before insert or update of lesson_date on lessons for each row execute function app.check_lesson_calendar();

create function app.check_calendar_day() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if new.school_id is not null and (not exists (
    select from school_years y where y.id=new.school_year_id and y.locked_at is null
      and new.day between y.starts_on and y.ends_on)
    or (new.kind='saturday_as' and extract(isodow from new.day)<>6))
  then raise check_violation using message='Calendar override is outside the school year or is not a Saturday'; end if;
  return new;
end $$;
create trigger check_calendar_day before insert or update on calendar_days for each row execute function app.check_calendar_day();

create function app.has_confirmed_class_teacher_health_access(p_class uuid,p_teacher uuid) returns boolean
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select exists (select from app.class_health_confirmations c where (c.class_id,c.teacher_id)=(p_class,p_teacher)
    and app.is_school_admin(c.school_id))
$$;
revoke all on function app.has_confirmed_class_teacher_health_access(uuid,uuid) from public;
grant execute on function app.has_confirmed_class_teacher_health_access(uuid,uuid) to api_staff;

revoke all on function app.has_regional_office(),app.audit_support_note(),app.lock_school_setup(uuid),
  app.create_school_teacher(uuid,text,text,text),app.school_directory(uuid),app.check_group_dates(),
  app.check_lesson_calendar(),app.check_calendar_day() from public;
grant execute on function app.has_regional_office(),app.lock_school_setup(uuid),
  app.create_school_teacher(uuid,text,text,text),app.school_directory(uuid) to api_staff;
commit;
