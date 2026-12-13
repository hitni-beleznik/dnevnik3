begin;
set local role migrator;

-- Council finals remain immutable. A closed exam contributes its own final with provenance.
alter table exam_periods add column recording_format text check(length(recording_format)<=160);
alter table exam_results add column points numeric(5,2) check(points between 0 and 100);
create table app.exam_entries (
  school_id uuid not null,
  period_id uuid not null,
  student_id uuid not null,
  class_id uuid not null references classes(id),
  subject_id uuid not null references subjects(id),
  primary key(period_id,student_id,subject_id),
  foreign key(school_id,period_id,student_id) references exam_registrations(school_id,period_id,student_id)
);
alter table app.exam_entries enable row level security;
create policy exam_entries_read on app.exam_entries for select to api_staff using (
  app.is_registrar(school_id) or app.is_class_teacher(class_id) or app.teaches_pupil(class_id,subject_id,student_id)
);
grant select on app.exam_entries to api_staff;
alter policy exam_result_insert on exam_results with check (
  app.has_role(school_id,'director') or (app.is_staff(school_id) and exists (
    select from exam_commission_members m where (m.school_id,m.period_id,m.user_id)=
      (exam_results.school_id,exam_results.period_id,app.current_user()) and m.duty in ('chair','examiner')))
);

create function app.save_exam(p_school uuid,p_year uuid,p_period uuid,p_action text,p_data jsonb)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  period exam_periods%rowtype;
  pupil uuid := (p_data->>'student')::uuid;
  exam_subject uuid := (p_data->>'subject')::uuid;
  person uuid := (p_data->>'user')::uuid;
  class uuid;
  result_grade smallint := (p_data->>'grade')::smallint;
  result_points numeric := (p_data->>'points')::numeric;
  success boolean := (p_data->>'passed')::boolean;
  role_duty text := p_data->>'duty';
  start_date date := (p_data->>'starts')::date;
  end_date date := (p_data->>'ends')::date;
  exam_kind text := p_data->>'kind';
  exam_term text := p_data->>'term';
begin
  if not app.has_role(p_school,'secretary','director') then raise insufficient_privilege; end if;
  perform app.require_writable_year(p_year);
  if p_action='create' then
    if not exists(select from school_years where id=p_year and start_date>=starts_on and
      end_date<=case when exam_kind in ('makeup','class')
        then greatest(ends_on,(date_trunc('year',term2_starts_on)+interval '8 months -1 day')::date)
        else ends_on end)
      or start_date>end_date or (exam_kind='makeup' and (exam_term='other' or
        extract(month from start_date)<>case when exam_term='june' then 6 else 8 end
        or date_trunc('month',start_date)<>date_trunc('month',end_date))) then raise check_violation; end if;
    insert into exam_periods(id,school_id,school_year_id,kind,term,starts_on,ends_on,recording_format)
      values(p_period,p_school,p_year,exam_kind,exam_term,start_date,end_date,p_data->>'format')
      on conflict(id) do nothing;
    if not exists(select from exam_periods p where (p.id,p.school_id,p.school_year_id,p.kind,p.term,p.starts_on,p.ends_on)
      =(p_period,p_school,p_year,exam_kind,exam_term,start_date,end_date)
      and p.recording_format is not distinct from (p_data->>'format')) then raise check_violation; end if;
    return;
  end if;
  select * into period from exam_periods where (id,school_id,school_year_id)=(p_period,p_school,p_year) for update;
  if not found then raise insufficient_privilege; end if;
  if p_action='commission' and period.status='planned' then
    if not exists(select from memberships where (school_id,user_id)=(p_school,person) and active
      and role in ('teacher','class_teacher','director')) then raise check_violation; end if;
    if role_duty='chair' and exists(select from exam_commission_members where period_id=p_period and
      exam_commission_members.duty='chair' and user_id<>person) then raise check_violation; end if;
    insert into exam_commission_members(school_id,period_id,user_id,duty) values(p_school,p_period,person,role_duty)
      on conflict(period_id,user_id) do update set duty=excluded.duty;
    return;
  end if;
  if p_action='open' then
    if period.status='open' then return; end if;
    if period.status<>'planned' or not exists(select from exam_commission_members where period_id=p_period and
      exam_commission_members.duty='chair') or (select count(*) from exam_commission_members where period_id=p_period)<3 then
      raise check_violation;
    end if;
    update exam_periods set status='open' where id=p_period;
    return;
  end if;
  if p_action='cancel' then
    if period.status='cancelled' then return; end if;
    if exists(select from exam_results where period_id=p_period) then raise check_violation; end if;
    update exam_periods set status='cancelled' where id=p_period;
    return;
  end if;
  if p_action='register' and period.status='open' then
    select c.class_id into class from app.exam_candidates(p_school,p_year,p_period) c
      where (c.student_id,c.subject_id)=(pupil,exam_subject);
    if not found then raise check_violation; end if;
    insert into exam_registrations(school_id,period_id,student_id) values(p_school,p_period,pupil) on conflict do nothing;
    insert into app.exam_entries(school_id,period_id,student_id,class_id,subject_id)
      values(p_school,p_period,pupil,class,exam_subject) on conflict do nothing;
    return;
  end if;
  if p_action='result' and period.status in ('open','closed') then
    if exists(select from exam_results r where (r.period_id,r.student_id,r.subject_id)=(p_period,pupil,exam_subject)
      and r.grade is not distinct from result_grade and r.points is not distinct from result_points and r.passed=success) then return; end if;
    if period.status<>'open' or
      (period.kind in ('makeup','class') and (result_grade is null or result_points is not null or success is distinct from (result_grade>1))) or
      (period.kind in ('final','matura') and (result_points is null or result_grade is not null)) or
      not exists(select from app.exam_entries where (period_id,student_id,subject_id)=(p_period,pupil,exam_subject)) then
      raise check_violation;
    end if;
    insert into exam_results(school_id,period_id,student_id,subject_id,grade,points,passed)
      values(p_school,p_period,pupil,exam_subject,result_grade,result_points,success);
    return;
  end if;
  if p_action='close' then
    if period.status='closed' then return; end if;
    if period.status<>'open' or not exists(select from app.exam_entries where period_id=p_period)
      or exists(select from app.exam_entries e where e.period_id=p_period and not exists(
        select from exam_results r where (r.period_id,r.student_id,r.subject_id)=(e.period_id,e.student_id,e.subject_id)
      )) then raise check_violation; end if;
    update exam_periods set status='closed' where id=p_period;
    return;
  end if;
  raise check_violation;
end $$;

create view app.exam_finals with (security_invoker=true) as
select distinct on (e.class_id,e.student_id,e.subject_id)
  r.id,e.school_id,e.class_id,e.student_id,e.subject_id,'2'::term_no as term,
  r.grade as final_value,r.created_at as confirmed_at
from app.exam_entries e join exam_results r using(school_id,period_id,student_id,subject_id)
join exam_periods p on p.id=e.period_id
where p.status='closed' and p.kind in ('makeup','class') and r.grade is not null
order by e.class_id,e.student_id,e.subject_id,p.ends_on desc,r.created_at desc,r.id;

create view app.effective_finals with (security_invoker=true) as
select coalesce(x.id,f.id) as id,coalesce(x.school_id,f.school_id) as school_id,
  coalesce(x.class_id,f.class_id) as class_id,coalesce(x.student_id,f.student_id) as student_id,
  coalesce(x.subject_id,f.subject_id) as subject_id,coalesce(x.term,f.term) as term,
  coalesce(x.final_value,f.final_value) as final_value,
  case when x.id is null then f.final_descriptive end as final_descriptive,
  coalesce(x.confirmed_at,f.confirmed_at) as confirmed_at
from (select * from final_grades where required_council_status='closed') f
full join app.exam_finals x using(school_id,class_id,student_id,subject_id,term);

create function app.exam_candidates(p_school uuid,p_year uuid,p_period uuid)
returns table (student_id uuid,first_name text,last_name text,class_id uuid,class_label text,subject_id uuid,subject text)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select distinct s.id,s.first_name,s.last_name,c.id,c.label,sub.id,sub.name
  from exam_periods p join classes c using(school_id,school_year_id)
  join enrollments e on (e.school_id,e.class_id)=(c.school_id,c.id)
  join students s on (s.school_id,s.id)=(e.school_id,e.student_id)
  join schools sch on sch.id=p.school_id
  join teaching_assignments a on a.class_id=c.id join subjects sub on sub.id=a.subject_id
  left join app.effective_finals effective on (effective.student_id,effective.class_id,effective.subject_id,effective.term)
    =(s.id,c.id,sub.id,'2')
  left join final_grades f on (f.student_id,f.class_id,f.subject_id,f.term)=(s.id,c.id,sub.id,'2')
    and f.required_council_status='closed'
  where (p.school_id,p.school_year_id,p.id)=(p_school,p_year,p_period) and app.is_registrar(p_school)
    and e.status in ('active','completed') and e.enrolled_on<=p.ends_on
    and (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=s.id))
    and case p.kind
      when 'makeup' then effective.final_value=1
        and (sch.level<>'primary' or c.grade_level=8 or (c.grade_level between 4 and 7 and p.term='august'))
        and (select count(*) from app.effective_finals marks where (marks.class_id,marks.student_id,marks.term)=(c.id,s.id,'2')
          and marks.final_value=1)<=2
      when 'class' then sub.graded_numerically and (sch.level<>'primary' or c.grade_level>1) and f.id is null
      when 'final' then sch.level='primary' and c.grade_level=8
      when 'matura' then sch.level<>'primary'
    end
    and not exists(select from app.exam_entries en join exam_results r
       on (r.period_id,r.student_id,r.subject_id)=(en.period_id,en.student_id,en.subject_id)
      join exam_periods earlier on earlier.id=en.period_id
      where (en.student_id,en.class_id,en.subject_id)=(s.id,c.id,sub.id)
        and earlier.status='closed' and earlier.kind in ('makeup','class') and r.passed
        and p.kind in ('makeup','class'));
$$;

create or replace function app.ready_council(p_council uuid,p_finals uuid[],p_pupils uuid[])
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  council class_council_sessions%rowtype;
  effective_on date;
begin
  select * into council from class_council_sessions where id=p_council;
  if not found or not (app.is_class_teacher(council.class_id) or app.has_role(council.school_id,'director')) then
    raise insufficient_privilege using message='Council unavailable';
  end if;
  perform app.lock_class_term(council.class_id,council.term);
  select least(council.held_on,case when council.term='1' then y.term2_starts_on-1 else y.ends_on end)
    into effective_on from classes c join school_years y on y.id=c.school_year_id where c.id=council.class_id;
  if council.status<>'open' or exists(select from class_council_sessions c where c.class_id=council.class_id
      and c.term=council.term and c.status='closed') then
    raise check_violation using message='Term already closed';
  end if;
  if exists(select from enrollments where class_id=council.class_id and enrolled_on<=effective_on
      and (left_on is null or left_on>=effective_on) and not student_id=any(p_pupils)) then
    raise check_violation using message='Behaviour grade missing';
  end if;
  if exists(
    select from enrollments e join teaching_assignments a on a.class_id=e.class_id
    where e.class_id=council.class_id and e.enrolled_on<=effective_on and (e.left_on is null or e.left_on>=effective_on)
      and (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=e.student_id))
      and not exists(select from final_grades f where (f.class_id,f.student_id,f.subject_id,f.term)=
        (council.class_id,e.student_id,a.subject_id,council.term) and f.id=any(p_finals))
      and not exists(select from app.exam_finals f where (f.class_id,f.student_id,f.subject_id,f.term)=
        (council.class_id,e.student_id,a.subject_id,council.term))
  ) then raise check_violation using message='Final proposal missing'; end if;
  if exists(select from absences a join lessons l on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)
      join school_years y on y.id=l.school_year_id
      where l.class_id=council.class_id and a.deleted_at is null and l.deleted_at is null and a.status='unresolved'
        and council.term=case when l.lesson_date<y.term2_starts_on then '1'::term_no else '2'::term_no end) then
    raise check_violation using message='Unresolved absences';
  end if;
end $$;

create function app.parent_effective_finals()
returns setof app.effective_finals language sql stable security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select f.* from app.parent_pupils() p join app.effective_finals f using (school_id,student_id)
$$;
grant execute on function app.parent_effective_finals() to api_parent;
create or replace view parent_final_grades with (security_barrier=true) as
select * from app.parent_effective_finals();

create trigger audit_exam_periods after insert or update on exam_periods
  for each row execute function app.write_audit('exam_periods');
create trigger audit_exam_commission after insert or update on exam_commission_members
  for each row execute function app.write_audit('exam_commission_members');
create trigger audit_exam_entries after insert on app.exam_entries
  for each row execute function app.write_audit('exam_entries');
grant select on app.exam_finals,app.effective_finals to api_staff;
grant execute on function app.exam_candidates(uuid,uuid,uuid),app.save_exam(uuid,uuid,uuid,text,jsonb) to api_staff;

commit;
