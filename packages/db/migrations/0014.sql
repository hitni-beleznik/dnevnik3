begin;
set local role migrator;

create table class_monitor_overrides (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  class_id uuid not null unique,
  pupils uuid[] not null check(cardinality(pupils)<=2),
  foreign key(school_id,class_id) references classes(school_id,id)
);
alter table class_monitor_overrides enable row level security;
create policy monitor_read on class_monitor_overrides for select to api_staff using (app.is_staff(school_id));
create policy monitor_write on class_monitor_overrides for all to api_staff using (app.is_class_teacher(class_id)) with check (
  app.is_class_teacher(class_id) and not exists (
    select from unnest(pupils) pupil where not exists(
      select from enrollments e where e.student_id=pupil and e.school_id=class_monitor_overrides.school_id
        and e.class_id=class_monitor_overrides.class_id and e.status='active'))
);
grant select,insert(school_id,class_id,pupils),update(pupils) on class_monitor_overrides to api_staff;
create trigger audit_monitor_override after insert or update on class_monitor_overrides for each row execute function app.write_audit('class_monitor_overrides');

create table staff_consultations (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  user_id uuid not null default app.current_user() references users(id),
  availability text not null check(length(btrim(availability)) between 1 and 200),
  unique (school_id,user_id)
);
alter table staff_consultations enable row level security;
create policy consultation_staff on staff_consultations for select to api_staff using (app.is_staff(school_id));
create policy consultation_write on staff_consultations for all to api_staff using (
  user_id=app.current_user() and app.has_role(school_id,'teacher','class_teacher')
);
grant select,insert(school_id,availability),update(availability) on staff_consultations to api_staff;
create trigger audit_consultation after insert or update on staff_consultations for each row execute function app.write_audit('staff_consultations');

create view parent_consultations with (security_barrier=true) as
select distinct p.student_id,o.availability,u.first_name,u.last_name
from app.parent_pupils() p join enrollments e on (e.school_id,e.student_id)=(p.school_id,p.student_id)
join teaching_assignments a on a.class_id=e.class_id join staff_consultations o on (o.school_id,o.user_id)=(a.school_id,a.teacher_id)
join users u on u.id=o.user_id
where e.status='active' and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
  and (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=p.student_id
    and current_date between coalesce(g.starts_on,'-infinity') and coalesce(g.ends_on,'infinity')));
grant select on parent_consultations to api_parent;

create table child_notification_prefs (
  user_id uuid not null default app.current_user() references users(id),
  student_id uuid not null references students(id),
  kind text not null check(kind in ('grade','absence','message','test_scheduled','final_grade','term_results_revising')),
  push_enabled boolean not null,
  digest_enabled boolean not null,
  primary key(user_id,student_id,kind)
);
alter table child_notification_prefs enable row level security;
create policy child_prefs on child_notification_prefs for all to api_parent using (
  user_id=app.current_user() and student_id in (select student_id from app.parent_pupils())
);
grant select,insert(student_id,kind,push_enabled,digest_enabled),update(push_enabled,digest_enabled) on child_notification_prefs to api_parent;

do $$
declare definition text;
begin
  select pg_get_functiondef('app.deliverable_push()'::regprocedure) into definition;
  if strpos(definition,'and coalesce(p.push_enabled,true)')=0 then raise exception 'Expected migration source was not found'; end if;
  execute replace(definition,'and coalesce(p.push_enabled,true)',
    'and coalesce(p.push_enabled,true) and coalesce((select c.push_enabled from child_notification_prefs c
      where (c.user_id,c.student_id,c.kind)=(n.user_id,n.student_id,n.kind)),true)');
  select pg_get_functiondef('app.queue_daily_digest()'::regprocedure) into definition;
  if strpos(definition,'and p.email_mode=''daily''')=0 then raise exception 'Expected migration source was not found'; end if;
  execute replace(definition,'and p.email_mode=''daily''',
    'and p.email_mode=''daily'' and coalesce((select c.digest_enabled from child_notification_prefs c
      where (c.user_id,c.student_id,c.kind)=(n.user_id,n.student_id,n.kind)),true)');
end $$;

alter table change_requests drop constraint change_requests_status_check;
alter table change_requests add check(status in ('pending','forwarded','approved','rejected','applied','expired'));
create or replace function app.change_request_transition() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if new.status='expired' and old.status in ('pending','forwarded')
    and old.created_at<=statement_timestamp()-interval '7 days' then
    return new;
  elsif old.status in ('pending','forwarded') and old.created_at<=statement_timestamp()-interval '7 days' then
    raise check_violation using message='Change request has expired';
  elsif new.status in ('approved','rejected') and old.status in ('pending','forwarded') then
    new.decided_at:=statement_timestamp();
  elsif (old.status,new.status) not in (('pending','forwarded'),('approved','applied')) then
    raise check_violation using message='Invalid change request transition';
  end if;
  return new;
end $$;

create function app.expire_change_request(p_school uuid,p_year uuid,p_id uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.is_school_admin(p_school) then raise insufficient_privilege; end if;
  update change_requests set status='expired' where (school_id,school_year_id,id)=(p_school,p_year,p_id)
    and status in ('pending','forwarded') and created_at<=statement_timestamp()-interval '7 days';
  return found or exists(select from change_requests where (school_id,school_year_id,id)=(p_school,p_year,p_id) and status='expired');
end $$;
revoke all on function app.expire_change_request(uuid,uuid,uuid) from public;
grant execute on function app.expire_change_request(uuid,uuid,uuid) to api_staff;

-- Apply dated group membership in established pupil visibility and dated register validation.
do $$
declare
  target regprocedure;
  definition text;
begin
  select pg_get_functiondef('app.check_register_row()'::regprocedure) into definition;
  if strpos(definition,'and g.student_id=new.student_id')=0 then raise exception 'Expected migration source was not found'; end if;
  execute replace(definition,'and g.student_id=new.student_id',
    'and g.student_id=new.student_id and lesson_row.lesson_date between coalesce(g.starts_on,''-infinity'') and coalesce(g.ends_on,''infinity'')');
  for target in select oid from pg_proc where pronamespace='app'::regnamespace and proname in
    ('readable_pupils','teaches_pupil','my_group_members')
  loop
    select pg_get_functiondef(target) into definition;
    if definition like '%class_group_members%' then
      if strpos(definition,'g.group_id=t.group_id')=0 then raise exception 'Expected migration source was not found'; end if;
      execute replace(definition,'g.group_id=t.group_id',
        'g.group_id=t.group_id and current_date between coalesce(g.starts_on,''-infinity'') and coalesce(g.ends_on,''infinity'')');
    end if;
  end loop;
end $$;

commit;
