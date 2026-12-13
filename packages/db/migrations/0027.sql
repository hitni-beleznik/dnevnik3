begin;
set local role migrator;

alter table exam_periods add column cancel_reason text;
create table app.exam_confirmations (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  result_id uuid not null references exam_results(id),
  user_id uuid not null references users(id),
  unique(result_id,user_id)
);
create table app.exam_change_requests (
  id uuid primary key,
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  period_id uuid not null references exam_periods(id),
  action text not null check(action in ('request_correction','request_cancel')),
  details jsonb not null,
  requested_by uuid not null references users(id),
  created_at timestamptz not null default now(),
  result_id uuid references exam_results(id),
  result_version timestamptz,
  approved_at timestamptz,
  approved_by uuid references users(id),
  check(approved_by is distinct from requested_by),
  check((approved_at is null)=(approved_by is null))
);
create trigger audit_exam_confirmations after insert or delete on app.exam_confirmations
  for each row execute function app.write_audit('exam_confirmations');
create trigger audit_exam_changes after insert or update on app.exam_change_requests
  for each row execute function app.write_audit('exam_change_requests');
drop trigger audit_exam_commission on exam_commission_members;
create trigger audit_exam_commission after insert or update or delete on exam_commission_members
  for each row execute function app.write_audit('exam_commission_members');

revoke insert(id,school_id,school_year_id,kind,term,starts_on,ends_on,status) on exam_periods from api_staff;
revoke insert(id,school_id,period_id,user_id,duty) on exam_commission_members from api_staff;
revoke insert(school_id,period_id,student_id) on exam_registrations from api_staff;
revoke insert(id,school_id,period_id,student_id,subject_id,grade,passed) on exam_results from api_staff;
revoke update(kind,term,starts_on,ends_on,status) on exam_periods from api_staff;
revoke update(duty) on exam_commission_members from api_staff;
revoke delete on exam_periods,exam_commission_members,exam_registrations from register_delete;

create function app.exam_member(p_school uuid,p_period uuid default null) returns boolean
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select app.has_role(p_school,'teacher','class_teacher','director') and not app.has_role(p_school,'secretary') and exists(
    select from exam_commission_members m where (m.school_id,m.user_id)=(p_school,app.current_user())
      and (p_period is null or m.period_id=p_period)
  )
$$;
grant execute on function app.exam_member(uuid,uuid) to api_staff;

create index exam_commission_by_member on exam_commission_members(user_id,school_id);
create function app.my_exam_schools() returns setof uuid
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select distinct school_id from exam_commission_members
  where user_id=app.current_user() and app.exam_member(school_id,null)
$$;
grant execute on function app.my_exam_schools() to api_staff;

create function app.validate_exam_result(p_kind text,p_grade smallint,p_points numeric,p_passed boolean) returns void
language plpgsql immutable set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if p_passed is null or
    (p_kind in ('makeup','class') and (p_grade is null or p_grade not between 1 and 5 or p_points is not null or p_passed<>(p_grade>1))) or
    (p_kind in ('final','matura') and (p_grade is not null or p_points is null or p_points not between 0 and 100 or p_points<>round(p_points,2)))
  then raise check_violation; end if;
end $$;

create function app.notify_exam_families(p_period uuid,p_change uuid,p_student uuid) returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  insert into notifications(school_id,user_id,student_id,kind,payload,dedupe_key)
  select distinct e.school_id,g.user_id,e.student_id,'final_grade',jsonb_build_object('exam_period',p_period),
    'exam:'||p_change||':'||e.student_id
  from app.exam_entries e join guardians g using(school_id,student_id)
  join memberships m using(school_id,user_id)
  where e.period_id=p_period and (p_student is null or e.student_id=p_student)
    and g.accepted_at is not null and g.access_enabled and m.active and m.role='guardian'
  on conflict (user_id,dedupe_key) do nothing
$$;

-- Only the exam procedures can update results or progress the period.
create or replace function app.check_exam_period() returns trigger
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if new.status is distinct from old.status and
     (old.status,new.status) not in (('planned','open'),('planned','cancelled'),('open','closed'),('open','cancelled'),('closed','cancelled')) then
    raise check_violation;
  end if;
  return new;
end $$;

create or replace function app.check_exam_result() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not exists(select from exam_periods p where (p.id,p.school_id)=(new.period_id,new.school_id)
    and (p.status='open' or tg_op='UPDATE' and p.status='closed') for share) then
    raise check_violation;
  end if;
  return new;
end $$;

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
      and not council.decisions @> jsonb_build_array(jsonb_build_object('unrated',true,'student_id',e.student_id,'subject_id',a.subject_id))
  ) then raise check_violation using message='Final proposal missing'; end if;
  if exists(select from absences a join lessons l on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)
      join school_years y on y.id=l.school_year_id
      where l.class_id=council.class_id and a.deleted_at is null and l.deleted_at is null and a.status='unresolved'
        and council.term=case when l.lesson_date<y.term2_starts_on then '1'::term_no else '2'::term_no end) then
    raise check_violation using message='Unresolved absences';
  end if;
end $$;

create function app.submit_council_close(p_school uuid,p_year uuid,p_council uuid,p_minutes text,
  p_finals jsonb,p_behaviour jsonb,p_unrated jsonb) returns void language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare council class_council_sessions%rowtype;
begin
  select r.* into council from class_council_sessions r join classes c on c.id=r.class_id
    where r.id=p_council and r.school_id=p_school and c.school_year_id=p_year;
  if not found or not (app.is_class_teacher(council.class_id) or app.has_role(council.school_id,'director')) then
    raise insufficient_privilege using message='Council unavailable';
  end if;
  perform app.lock_class_term(council.class_id,council.term);
  if p_minutes is not null then
    update class_council_sessions set minutes=p_minutes where id=p_council and status='open';
    if not found then raise check_violation using message='Term already closed'; end if;
  end if;
  if p_unrated<>'[]'::jsonb then
    if council.term<>'2' or exists (
      select from jsonb_to_recordset(p_unrated) u(student_id uuid,subject_id uuid)
      where not exists(
        select from enrollments e join classes c on c.id=e.class_id join schools sch on sch.id=c.school_id
        join school_years y on y.id=c.school_year_id join teaching_assignments a on a.class_id=c.id
        join subjects sub on sub.id=a.subject_id
        where (e.class_id,e.student_id,a.subject_id)=(council.class_id,u.student_id,u.subject_id)
          and least(council.held_on,y.ends_on) between e.enrolled_on and coalesce(e.left_on,'infinity')
          and sub.graded_numerically and (sch.level<>'primary' or c.grade_level>1)
          and (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=e.student_id))
      ) or exists(select from jsonb_to_recordset(p_finals) supplied(proposal_id uuid) join final_grades f on f.id=supplied.proposal_id
        where (f.student_id,f.subject_id)=(u.student_id,u.subject_id))
    ) then raise check_violation; end if;
  end if;
  update class_council_sessions set decisions=
    coalesce((select jsonb_agg(d) from jsonb_array_elements(decisions) d where not d @> '{"unrated":true}'),'[]') ||
    coalesce((select jsonb_agg(u||'{"unrated":true}') from jsonb_array_elements(p_unrated) u),'[]')
    where id=p_council and status='open';
  perform app.close_council(p_council,p_finals,p_behaviour);
end $$;

grant execute on function app.submit_council_close(uuid,uuid,uuid,text,jsonb,jsonb,jsonb) to api_staff;

create or replace view app.exam_finals with (security_invoker=true) as
select distinct on (e.class_id,e.student_id,e.subject_id)
  r.id,e.school_id,e.class_id,e.student_id,e.subject_id,'2'::term_no as term,
  r.grade as final_value,r.created_at as confirmed_at
from app.exam_entries e join exam_results r using(school_id,period_id,student_id,subject_id)
join exam_periods p on p.id=e.period_id
join class_council_sessions cc on (cc.class_id,cc.term,cc.status)=(e.class_id,'2','closed')
left join final_grades f on (f.council_session_id,f.student_id,f.subject_id)=(cc.id,e.student_id,e.subject_id)
where p.status='closed' and r.grade is not null and cc.held_on<=p.ends_on and r.created_at>=cc.closed_at
  and (p.kind='makeup' and f.final_value=1
    or p.kind='class' and f.id is null and cc.decisions @> jsonb_build_array(
      jsonb_build_object('unrated',true,'student_id',e.student_id,'subject_id',e.subject_id)))
order by e.class_id,e.student_id,e.subject_id,p.ends_on desc,r.created_at desc,r.id;

create or replace view app.effective_finals with (security_invoker=true) as
select coalesce(x.id,f.id) as id,coalesce(x.school_id,f.school_id) as school_id,
  coalesce(x.class_id,f.class_id) as class_id,coalesce(x.student_id,f.student_id) as student_id,
  coalesce(x.subject_id,f.subject_id) as subject_id,coalesce(x.term,f.term) as term,
  coalesce(x.final_value,f.final_value) as final_value,
  case when x.id is null then f.final_descriptive end as final_descriptive,
  coalesce(x.confirmed_at,f.confirmed_at) as confirmed_at
from (select * from final_grades where required_council_status='closed') f
full join app.exam_finals x using(school_id,class_id,student_id,subject_id,term);

create or replace function app.exam_candidates(p_school uuid,p_year uuid,p_period uuid)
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
  left join class_council_sessions cc on (cc.class_id,cc.term,cc.status)=(c.id,'2','closed')
  left join final_grades f on (f.student_id,f.class_id,f.subject_id,f.term)=(s.id,c.id,sub.id,'2')
    and f.required_council_status='closed'
  where (p.school_id,p.school_year_id,p.id)=(p_school,p_year,p_period) and app.is_registrar(p_school)
    and e.status in ('active','completed') and e.enrolled_on<=p.ends_on
    and (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=s.id))
    and case p.kind
      when 'makeup' then f.final_value=1 and effective.final_value=1 and cc.held_on<=p.ends_on
        and (sch.level<>'primary' or c.grade_level=8 or (c.grade_level between 4 and 7 and p.term='august'))
        and (select count(*) from app.effective_finals marks where (marks.class_id,marks.student_id,marks.term)=(c.id,s.id,'2')
          and marks.final_value=1)<=2
      when 'class' then sub.graded_numerically and (sch.level<>'primary' or c.grade_level>1) and f.id is null
        and cc.held_on<=p.ends_on and cc.decisions @> jsonb_build_array(
          jsonb_build_object('unrated',true,'student_id',s.id,'subject_id',sub.id))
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

create or replace function app.save_exam(p_school uuid,p_year uuid,p_period uuid,p_action text,p_data jsonb)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp set timezone='Europe/Belgrade' as $$
declare
  period exam_periods%rowtype;
  previous exam_results%rowtype;
  correction app.exam_change_requests%rowtype;
  actor uuid := app.current_user();
  request_id uuid := (p_data->>'request')::uuid;
  reason text := nullif(btrim(p_data->>'reason'),'');
  office boolean := app.has_role(p_school,'secretary','director');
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
  if p_action not in ('result','confirm','close','approve_change') and not office then raise insufficient_privilege; end if;
  if not exists(select from school_years where id=p_year and is_current and locked_at is null) then raise insufficient_privilege; end if;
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
  if p_action in ('result','confirm','approve_change') and not app.exam_member(p_school,p_period) then
    raise insufficient_privilege;
  end if;
  if p_action='close' and not exists(select from exam_commission_members m
    where m.period_id=p_period and m.user_id=actor and m.duty='chair' and app.exam_member(p_school,p_period)) then
    raise insufficient_privilege;
  end if;
  if p_action in ('result','confirm','close') and current_date<period.starts_on then raise check_violation; end if;
  if p_action='remove_commission' and period.status='planned' then
    delete from exam_commission_members where period_id=p_period and user_id=person;
    return;
  end if;
  if p_action='commission' and period.status='planned' then
    if not exists(select from memberships where (school_id,user_id)=(p_school,person) and active
      and role in ('teacher','class_teacher','director')) or exists(select from memberships
      where (school_id,user_id,role)=(p_school,person,'secretary') and active) then raise check_violation; end if;
    if role_duty='chair' and exists(select from exam_commission_members where period_id=p_period and
      exam_commission_members.duty='chair' and user_id<>person) then raise check_violation; end if;
    insert into exam_commission_members(school_id,period_id,user_id,duty) values(p_school,p_period,person,role_duty)
      on conflict(period_id,user_id) do update set duty=excluded.duty;
    return;
  end if;
  if p_action='open' then
    if period.status='open' then return; end if;
    if period.status<>'planned' or not exists(select from exam_commission_members where period_id=p_period and
      exam_commission_members.duty='chair') or not exists(select from exam_commission_members where period_id=p_period and duty='examiner') or (select count(*) from exam_commission_members where period_id=p_period)<3 then
      raise check_violation;
    end if;
    update exam_periods set status='open' where id=p_period;
    return;
  end if;
  if p_action='cancel' then
    if reason is null then raise check_violation; end if;
    if period.status='cancelled' and period.cancel_reason=reason then return; end if;
    if period.status not in ('planned','open') then raise check_violation; end if;
    update exam_periods set status='cancelled',cancel_reason=reason where id=p_period;
    return;
  end if;
  if p_action in ('request_correction','request_cancel') then
    if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
    if reason is null or request_id is null then raise check_violation; end if;
    if exists(select from app.exam_change_requests where (id,period_id,requested_by,action,details)=
      (request_id,p_period,actor,p_action,p_data)) then return; end if;
    if p_action='request_cancel' and period.status<>'closed' then raise check_violation; end if;
    if p_action='request_correction' then
      select * into previous from exam_results where (period_id,student_id,subject_id)=(p_period,pupil,exam_subject);
      if not found or period.status not in ('open','closed') then raise check_violation; end if;
      perform app.validate_exam_result(period.kind,result_grade,result_points,success);
    end if;
    insert into app.exam_change_requests(id,school_id,school_year_id,period_id,action,details,requested_by,result_id,result_version)
      values(request_id,p_school,p_year,p_period,p_action,p_data,actor,previous.id,previous.updated_at);
    return;
  end if;
  if p_action='approve_change' then
    select * into correction from app.exam_change_requests where (id,period_id)=(request_id,p_period) for update;
    if not found or correction.requested_by=actor or not exists(select from memberships
      where (school_id,user_id,role)=(p_school,correction.requested_by,'director') and active) then
      raise insufficient_privilege;
    end if;
    if correction.approved_at is not null then return; end if;
    if correction.created_at<=statement_timestamp()-interval '7 days' or period.status not in ('open','closed') then
      raise check_violation;
    end if;
    update app.exam_change_requests set approved_by=actor,approved_at=statement_timestamp() where id=request_id;
    if correction.action='request_cancel' then
      update exam_periods set status='cancelled',cancel_reason=correction.details->>'reason' where id=p_period;
      perform app.notify_exam_families(p_period,request_id,null);
    else
      update exam_results set grade=(correction.details->>'grade')::smallint,
        points=(correction.details->>'points')::numeric,passed=(correction.details->>'passed')::boolean
        where id=correction.result_id and updated_at=correction.result_version;
      if not found then raise check_violation; end if;
      if period.status='open' then delete from app.exam_confirmations where result_id=correction.result_id; end if;
      perform app.notify_exam_families(p_period,request_id,(correction.details->>'student')::uuid);
    end if;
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
      not exists(select from app.exam_entries where (period_id,student_id,subject_id)=(p_period,pupil,exam_subject)) then
      raise check_violation;
    end if;
    perform app.validate_exam_result(period.kind,result_grade,result_points,success);
    insert into exam_results(school_id,period_id,student_id,subject_id,grade,points,passed)
      values(p_school,p_period,pupil,exam_subject,result_grade,result_points,success);
    return;
  end if;
  if p_action='confirm' then
    select * into previous from exam_results where (period_id,student_id,subject_id)=(p_period,pupil,exam_subject);
    if not found or previous.updated_at is distinct from (p_data->>'version')::timestamptz then raise check_violation; end if;
    if exists(select from app.exam_confirmations where (result_id,user_id)=(previous.id,actor)) then return; end if;
    if period.status<>'open' then raise check_violation; end if;
    insert into app.exam_confirmations(school_id,school_year_id,result_id,user_id) values(p_school,p_year,previous.id,actor);
    return;
  end if;
  if p_action='close' then
    if period.status='closed' then return; end if;
    if period.status<>'open' or not exists(select from app.exam_entries where period_id=p_period)
      or exists(select from app.exam_entries e where e.period_id=p_period and not exists(
        select from exam_results r where (r.period_id,r.student_id,r.subject_id)=(e.period_id,e.student_id,e.subject_id)
          and (select count(distinct vote.user_id) from app.exam_confirmations vote join memberships m on m.user_id=vote.user_id
            where vote.result_id=r.id and m.school_id=p_school and m.active and m.role in ('teacher','class_teacher','director'))>=2
      )) then raise check_violation; end if;
    update exam_periods set status='closed' where id=p_period;
    perform app.notify_exam_families(p_period,p_period,null);
    return;
  end if;
  raise check_violation;
end $$;


create function app.exam_workspace(p_school uuid,p_year uuid,p_period uuid,p_search text,p_page int) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  office boolean:=app.has_role(p_school,'secretary','director');
  periods jsonb;
  selected exam_periods%rowtype;
  candidates jsonb;
  entries jsonb;
  commission jsonb;
  staff jsonb;
  changes jsonb;
  actor uuid:=app.current_user();
  member boolean:=app.exam_member(p_school,p_period);
begin
  if not (office or member) then raise insufficient_privilege; end if;
  select coalesce(jsonb_agg(to_jsonb(p) order by p.starts_on desc,p.id),'[]') into periods
  from exam_periods p where (p.school_id,p.school_year_id)=(p_school,p_year) and (office or app.exam_member(p_school,p.id));
  if p_period is null then return jsonb_build_object('periods',periods,'manage',office); end if;
  select * into selected from exam_periods where (id,school_id,school_year_id)=(p_period,p_school,p_year);
  if not found then return null; end if;
  select coalesce(jsonb_agg(to_jsonb(m) order by m.duty,m.last_name,m.user_id),'[]') into commission from (
    select cm.user_id,cm.duty,u.first_name,u.last_name from exam_commission_members cm
    join users u on u.id=cm.user_id where cm.period_id=p_period
  ) m;
  select coalesce(jsonb_agg(to_jsonb(person) order by person.last_name,person.first_name,person.id),'[]') into staff
  from (
    select id,first_name,last_name from app.school_directory(p_school)
    where office and selected.status='planned' and roles && array['teacher','class_teacher','director']::member_role[]
      and not ('secretary'=any(roles))
  ) person;
  select coalesce(jsonb_agg(to_jsonb(i) order by i.class_label,i.last_name,i.student_id,i.subject),'[]') into entries from (
    select e.student_id,e.subject_id,c.label as class_label,sub.name as subject,s.first_name,s.last_name,r.grade,r.points,r.passed,
      r.updated_at::text as version,(select count(*)::int from app.exam_confirmations v where v.result_id=r.id) as confirmations,
      exists(select from app.exam_confirmations v where v.result_id=r.id and v.user_id=actor) as confirmed
    from app.exam_entries e join classes c on c.id=e.class_id join subjects sub on sub.id=e.subject_id
    join students s on s.id=e.student_id
    left join exam_results r on (r.period_id,r.student_id,r.subject_id)=(e.period_id,e.student_id,e.subject_id)
    where e.period_id=p_period
  ) i;
  select coalesce(jsonb_agg(to_jsonb(i) order by i.last_name,i.first_name,i.subject,i.student_id,i.subject_id),'[]') into candidates from (
    select c.* from app.exam_candidates(p_school,p_year,p_period) c
    where office and selected.status='open'
      and strpos(app.room_key(concat_ws(' ',c.first_name,c.last_name,c.class_label,c.subject)),app.room_key(p_search))>0
      and not exists(select from app.exam_entries e where (e.period_id,e.student_id,e.subject_id)=(p_period,c.student_id,c.subject_id))
    order by c.last_name,c.first_name,c.subject,c.student_id,c.subject_id offset (p_page::bigint*50) limit 51
  ) i;
  select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'action',r.action,'details',r.details,
    'canApprove',member and r.requested_by<>actor) order by r.created_at),'[]') into changes
  from app.exam_change_requests r where r.period_id=p_period and r.approved_at is null
    and r.created_at>statement_timestamp()-interval '7 days';
  return jsonb_build_object('periods',periods,'selected',to_jsonb(selected),'entries',entries,'staff',staff,
    'manage',office,'member',member,'director',app.has_role(p_school,'director'),'changes',changes,
    'chair',member and exists(select from exam_commission_members where period_id=p_period and user_id=actor and duty='chair'),
    'commission',commission,'candidates',candidates-50,'more',jsonb_array_length(candidates)>50);
end $$;
grant execute on function app.exam_workspace(uuid,uuid,uuid,text,int) to api_staff;

create function app.pupil_final_history(p_student uuid,p_school uuid default null)
returns table (school_id uuid,class_id uuid,student_id uuid,subject_id uuid,term term_no,
  subject text,council_value text,effective_value text,exam boolean)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  with council as (
    select f.school_id,f.class_id,f.student_id,f.subject_id,f.term,coalesce(f.final_value::text,f.final_descriptive) as value
    from final_grades f where f.required_council_status='closed' and f.student_id=p_student
    union all
    select c.school_id,c.class_id,d.student_id,d.subject_id,c.term,'Неоцењен'
    from class_council_sessions c
    cross join lateral jsonb_to_recordset(c.decisions) d(unrated boolean,student_id uuid,subject_id uuid)
    where c.status='closed' and d.unrated and d.student_id=p_student
  )
  select c.school_id,c.class_id,c.student_id,c.subject_id,c.term,s.name,c.value,
    coalesce(e.final_value::text,c.value),e.id is not null
  from council c join subjects s on s.id=c.subject_id
  left join app.exam_finals e on (e.school_id,e.class_id,e.student_id,e.subject_id,e.term)=(c.school_id,c.class_id,c.student_id,c.subject_id,c.term)
  where (p_school is null and c.school_id in(select p.school_id from app.parent_pupils() p where p.student_id=p_student)
    and app.request_context()->>2='api_parent')
    or (p_school is not null and app.request_context()->>2='api_staff' and app.is_registrar(p_school) and (
      c.school_id=p_school or exists(select from students p where (p.school_id,p.id)=(p_school,p_student))))
  order by c.term,s.name,c.class_id
$$;
grant execute on function app.pupil_final_history(uuid,uuid) to api_parent,api_staff;
commit;
