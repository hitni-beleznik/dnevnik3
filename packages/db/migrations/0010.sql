begin;
set local role migrator;

alter table sessions add column shared boolean not null default false;
grant select (shared),update (shared) on sessions to svc_auth;

drop index one_bulk_grade_per_test_pupil;
create unique index one_bulk_grade_per_test_pupil on grades(school_year_id,written_test_id,student_id)
  where written_test_id is not null and deleted_at is null;

insert into codebook_versions(codebook,version,published_on,entries) values
  ('assessment_rules','pending-rulebook-review',date '2026-12-13',
   '{"count_short_checks":true,"descriptive_primary_behaviour_grades":[1]}');

create function app.assessment_rules() returns jsonb language sql stable security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select entries from codebook_versions where codebook='assessment_rules'
  order by published_on desc,created_at desc,id desc limit 1
$$;

-- A school entry overrides the national entry for the same day. Closing
-- requires an explicitly published teaching day in the relevant term.
create function app.term_dates(p_class uuid,p_term term_no)
returns table (starts_on date,last_school_day date,opens_on date,closes_on date,next_starts_on date)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select bounds.start_on,calendar.last_day,calendar.last_day-14,calendar.last_day+30,bounds.next_on
  from classes c join school_years y on y.id=c.school_year_id
  cross join lateral (
    select case when p_term='1' then y.starts_on else y.term2_starts_on end as start_on,
      case when p_term='1' then y.term2_starts_on-1 else y.ends_on end as end_on,
      case when p_term='1' then y.term2_starts_on else coalesce(
        (select min(n.starts_on) from school_years n where n.starts_on>y.ends_on),y.ends_on+1) end as next_on
  ) bounds
  cross join lateral (
    select max(day) filter(where kind in ('school','saturday_as')) as last_day
    from (
      select distinct on (d.day) d.day,d.kind from calendar_days d
      where d.school_year_id=y.id and (d.school_id=c.school_id or d.school_id is null)
        and d.day between bounds.start_on and bounds.end_on
      order by d.day,d.school_id nulls last
    ) days
  ) calendar
  where c.id=p_class and (app.is_staff(c.school_id) or session_user not in ('api_staff','api_parent','svc_sync','svc_auth'))
$$;

create function app.require_council_window(p_class uuid,p_term term_no,p_held date)
returns void language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare dates record;
declare today date := (statement_timestamp() at time zone 'Europe/Belgrade')::date;
begin
  select * into dates from app.term_dates(p_class,p_term);
  if dates.last_school_day is null then raise check_violation using message='council_calendar_missing'; end if;
  if today not between greatest(dates.starts_on,dates.opens_on) and dates.closes_on
      or p_held not between greatest(dates.starts_on,dates.opens_on) and least(today,dates.closes_on) then
    raise check_violation using message=format('council_window:%s:%s',
      to_char(greatest(dates.starts_on,dates.opens_on),'YYYY-MM-DD'),to_char(dates.closes_on,'YYYY-MM-DD'));
  end if;
end $$;

create table council_reopen_requests (
  id uuid primary key,
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  council_id uuid not null references class_council_sessions(id),
  closed_at timestamptz not null,
  requested_by uuid not null references users(id),
  reason text not null check(length(btrim(reason)) between 1 and 2000),
  requested_at timestamptz not null default statement_timestamp(),
  approved_by uuid references users(id),
  approved_at timestamptz,
  check (approved_by is distinct from requested_by),
  check ((approved_at is null)=(approved_by is null)),
  unique(council_id,closed_at)
);
alter table council_reopen_requests enable row level security;
create policy reopen_admin_read on council_reopen_requests for select to api_staff
  using (app.is_school_admin(school_id));
grant select on council_reopen_requests to api_staff;
create trigger audit_council_reopen after insert or update on council_reopen_requests
  for each row execute function app.write_audit('council_reopen_requests');
create trigger a_sync_scope before insert or update on council_reopen_requests
  for each row when (session_user='svc_sync' and current_setting('role')='api_staff')
  execute function app.enforce_sync_scope('school_id');

alter table notifications drop constraint notifications_kind_check;
alter table notifications add check(kind in (
  'grade','absence','absence_decided','test_scheduled','final_grade','message','class_teacher_changed',
  'transfer_guardian_disabled','login_alert','security_incident','term_results_revising'));

create function app.require_reopen_deadline(p_class uuid,p_term term_no) returns void
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare deadline date;
begin
  select next_starts_on into strict deadline from app.term_dates(p_class,p_term);
  if (statement_timestamp() at time zone 'Europe/Belgrade')::date>=deadline then
    raise check_violation using message='council_reopen_until:'||to_char(deadline-1,'YYYY-MM-DD');
  end if;
end $$;

create function app.request_council_reopen(p_id uuid,p_school uuid,p_year uuid,p_council uuid,p_reason text)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare council class_council_sessions%rowtype;
begin
  if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
  select s.* into strict council from class_council_sessions s join classes c on c.id=s.class_id
    where s.id=p_council and s.school_id=p_school and c.school_year_id=p_year;
  perform app.lock_class_term(council.class_id,council.term);
  select * into council from class_council_sessions where id=p_council for update;
  if council.status<>'closed' then raise check_violation using message='A closed council is required'; end if;
  perform app.require_writable_year(p_year);
  perform app.require_reopen_deadline(council.class_id,council.term);
  insert into council_reopen_requests(id,school_id,school_year_id,council_id,closed_at,requested_by,reason)
  values(p_id,p_school,p_year,p_council,council.closed_at,app.current_user(),btrim(p_reason));
exception when no_data_found then raise insufficient_privilege;
end $$;

create function app.approve_council_reopen(p_school uuid,p_year uuid,p_request uuid)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare request council_reopen_requests%rowtype;
declare council class_council_sessions%rowtype;
declare actor uuid := app.current_user();
begin
  if not app.has_role(p_school,'coordinator') then raise insufficient_privilege; end if;
  select * into strict request from council_reopen_requests
    where (id,school_id,school_year_id)=(p_request,p_school,p_year);
  if request.requested_by=actor then raise insufficient_privilege; end if;
  select * into council from class_council_sessions where id=request.council_id;
  perform app.lock_class_term(council.class_id,council.term);
  select * into council from class_council_sessions where id=request.council_id for update;
  if council.closed_at is distinct from request.closed_at or council.status<>'closed' then
    raise check_violation using message='The requested closure is no longer current';
  end if;
  perform app.require_writable_year(p_year);
  perform app.require_reopen_deadline(council.class_id,council.term);
  update council_reopen_requests set approved_by=actor,approved_at=statement_timestamp()
    where id=p_request and approved_at is null;
  if not found then raise check_violation using message='The request was already approved'; end if;

  insert into notifications(school_id,user_id,student_id,kind,payload,dedupe_key)
  select p_school,g.user_id,g.student_id,'term_results_revising',jsonb_build_object('council',council.id),
    'reopen:'||p_request||':'||g.student_id
  from guardians g join memberships m using(school_id,user_id)
  where g.school_id=p_school and g.accepted_at is not null and g.access_enabled and m.active and m.role='guardian'
    and (exists(select from final_grades f where f.council_session_id=council.id and f.student_id=g.student_id)
      or exists(select from behaviour_grades b where b.council_session_id=council.id and b.student_id=g.student_id))
  on conflict (user_id,dedupe_key) do nothing;

  -- Deferred foreign keys allow the state and results to change together.
  update class_council_sessions set status='open',closed_by=null,closed_at=null where id=council.id;
  update final_grades set final_value=null,final_descriptive=null,council_session_id=null,confirmed_by=null,confirmed_at=null
    where council_session_id=council.id;
  delete from behaviour_grades where council_session_id=council.id;
exception when no_data_found then raise insufficient_privilege;
end $$;

-- Tie the exceptional state transition to the approval in this same statement.
create function app.approving_reopen(p_council uuid,p_closed_at timestamptz default null)
returns boolean language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select exists(select from council_reopen_requests r where r.council_id=p_council
    and (p_closed_at is null or r.closed_at=p_closed_at)
    and r.approved_by=app.current_user() and r.approved_at=statement_timestamp())
$$;

create or replace function app.check_council_state() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if tg_table_name='class_council_sessions' then
    if tg_op='INSERT' and new.status='open' and new.decisions @> '[{"managed":true}]' then
      perform app.require_council_window(new.class_id,new.term,new.held_on);
    end if;
    if tg_op='DELETE' then
      perform app.require_writable_year((select school_year_id from classes where id=old.class_id));
    else
      perform app.require_writable_year((select school_year_id from classes where id=new.class_id));
    end if;
    if (tg_op='INSERT' and new.status<>'open')
       or (tg_op='DELETE' and old.status='closed')
       or (tg_op='UPDATE' and old.status='closed' and not (new.status='open' and app.approving_reopen(old.id,old.closed_at))) then
      raise check_violation using message = 'Council must start open and is immutable after closure';
    end if;
    if tg_op='DELETE' then return old; end if;
    if tg_op='UPDATE' and old.status='open' and new.status='closed' then
      perform app.require_council_window(new.class_id,new.term,new.held_on);
    end if;
  else
    if tg_table_name='final_grades' then
      if tg_op='UPDATE' and old.confirmed_at is not null and new.confirmed_at is null
          and app.approving_reopen(old.council_session_id) then return new; end if;
      if (tg_op<>'INSERT' and old.confirmed_at is not null)
        or (tg_op='INSERT' and new.confirmed_at is not null) then
        raise check_violation using message = 'Only an existing proposal can be finalized, once';
      end if;
      if tg_op='DELETE' then return old; end if;
      if tg_op='UPDATE' and (new.proposed_by,new.proposed_at,new.proposed_value,new.proposed_descriptive)
        is distinct from (old.proposed_by,old.proposed_at,old.proposed_value,old.proposed_descriptive)
        and (old.proposed_by is distinct from app.current_user() or new.proposed_by is distinct from old.proposed_by
          or old.confirmed_at is not null or new.confirmed_at is not null
          or not app.teaches_pupil(old.class_id,old.subject_id,old.student_id)) then
        raise check_violation using message = 'The teacher proposal is immutable';
      end if;
    elsif tg_op='DELETE' and app.approving_reopen(old.council_session_id) then
      return old;
    elsif tg_op<>'INSERT' then
      raise check_violation using message = 'A recorded behaviour grade is immutable';
    end if;
    perform app.require_writable_year((select school_year_id from classes where id=new.class_id));
    if new.council_session_id is not null and not exists (
      select from class_council_sessions c where c.id=new.council_session_id
        and (c.school_id,c.class_id,c.term)=(new.school_id,new.class_id,new.term)
        and c.status='open' for share
    ) then raise foreign_key_violation using message = 'Finals and behaviour grades must be staged in an open council'; end if;
  end if;
  return new;
end $$;

create or replace function app.check_behaviour_row() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare
  effective_on date;
  requires_description boolean;
begin
  perform from students where id=new.student_id for share;
  select least(cs.held_on,case when cs.term='1' then y.term2_starts_on-1 else y.ends_on end),
    s.level='primary' and coalesce(app.assessment_rules()->'descriptive_primary_behaviour_grades','[1]') @> to_jsonb(c.grade_level)
  into effective_on,requires_description
  from class_council_sessions cs join classes c on c.id=cs.class_id
  join schools s on s.id=c.school_id join school_years y on y.id=c.school_year_id
  where cs.id=new.council_session_id;
  if not found or not exists(select from enrollments e where (e.class_id,e.student_id)=(new.class_id,new.student_id)
    and effective_on between e.enrolled_on and coalesce(e.left_on,'infinity')) then
    raise check_violation using message='Behaviour grade requires enrolment in the council class';
  end if;
  if requires_description is distinct from (new.descriptive is not null) then
    raise check_violation using message='Behaviour grade mode does not match the school level';
  end if;
  return new;
end $$;

create or replace function app.close_council(p_council uuid,p_finals jsonb,p_behaviour jsonb default '[]')
returns void language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  council class_council_sessions%rowtype;
  entry record;
  actor uuid := app.current_user();
begin
  perform app.require_writable_year((select c.school_year_id from classes c
    join class_council_sessions council_row on council_row.class_id=c.id where council_row.id=p_council));
  select * into council from class_council_sessions where id=p_council;
  perform app.lock_class_term(council.class_id,council.term);
  select * into council from class_council_sessions where id=p_council for update;
  if not found or council.status<>'open' or
    not (app.is_class_teacher(council.class_id) or app.has_role(council.school_id,'director')) then
    raise insufficient_privilege using message = 'An authorized staff member must close an open council';
  end if;
  perform app.require_council_window(council.class_id,council.term,council.held_on);
  if council.decisions @> '[{"managed":true}]' then
    if nullif(btrim(council.minutes),'') is null then raise check_violation using message='Minutes required'; end if;
    perform app.ready_council(council.id,
      array(select proposal_id from jsonb_to_recordset(p_finals) e(proposal_id uuid)),
      array(select student_id from jsonb_to_recordset(p_behaviour) e(student_id uuid)));
  end if;
  for entry in select * from jsonb_to_recordset(p_finals) as e(proposal_id uuid,value smallint,descriptive text)
    order by proposal_id loop
    if num_nonnulls(entry.value,entry.descriptive)<>1 then
      raise check_violation using message = 'Each final requires one grade value';
    end if;
    update final_grades set final_value=entry.value,final_descriptive=entry.descriptive,
      council_session_id=p_council,confirmed_by=actor,confirmed_at=statement_timestamp()
    where id=entry.proposal_id and (school_id,class_id,term)=(council.school_id,council.class_id,council.term)
      and confirmed_at is null;
    if not found then raise check_violation using message = 'A final requires an unused teacher proposal for this council'; end if;
  end loop;
  insert into behaviour_grades(school_id,student_id,class_id,term,value,descriptive,note,decided_by,council_session_id)
  select council.school_id,e.student_id,council.class_id,council.term,e.value,e.descriptive,e.note,actor,p_council
  from jsonb_to_recordset(p_behaviour) as e(student_id uuid,value smallint,descriptive text,note text)
  where exists(select from enrollments n join classes c on c.id=n.class_id join school_years y on y.id=c.school_year_id
    where n.student_id=e.student_id and n.class_id=council.class_id
      and least(council.held_on,case when council.term='1' then y.term2_starts_on-1 else y.ends_on end)
        between n.enrolled_on and coalesce(n.left_on,'infinity'));
  if (select count(*) from behaviour_grades where council_session_id=p_council)<>jsonb_array_length(p_behaviour) then
    raise check_violation using message = 'Behaviour grades require pupils enrolled in the council class';
  end if;
  update class_council_sessions set status='closed',closed_by=actor,closed_at=statement_timestamp()
  where id=p_council;
end $$;

create or replace function app.passkey_display_name(p_user uuid,p_invite bytea) returns text
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select concat_ws(' · ',coalesce(nullif(btrim(concat_ws(' ',nullif(btrim(u.first_name),''),nullif(btrim(u.last_name),''))),''),
    case when p_invite is not null then 'Родитељ'
      when exists(select from memberships m where m.user_id=u.id and m.active and m.role='student') then 'Ученик'
      else 'Запослени у школи' end),
    (select s.name from schools s where s.id=coalesce(
      (select g.school_id from guardians g where g.invite_token_hash=p_invite limit 1),
      (select m.school_id from memberships m where m.user_id=u.id and m.active and m.school_id is not null
        order by m.school_id limit 1))))
  from users u where u.id=p_user
$$;

create function app.submit_council_close(p_school uuid,p_year uuid,p_council uuid,p_minutes text,
  p_finals jsonb,p_behaviour jsonb) returns void language plpgsql security definer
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
  perform app.close_council(p_council,p_finals,p_behaviour);
end $$;

create policy own_proposal_update on final_grades for update to api_staff
  using (proposed_by=app.current_user() and confirmed_at is null and app.teaches_pupil(class_id,subject_id,student_id))
  with check (proposed_by=app.current_user() and confirmed_at is null and app.teaches_pupil(class_id,subject_id,student_id));
grant update (proposed_value,proposed_descriptive,proposed_at) on final_grades to api_staff;

create function app.register_row_term(p_table text,p_row jsonb)
returns table(class_id uuid,term term_no) language sql stable
set search_path=pg_catalog,public,app,pg_temp as $$
  select c.id,coalesce((p_row->>'term')::term_no,case
    when coalesce(l.lesson_date,(coalesce(p_row->>'lesson_date',p_row->>'graded_on',p_row->>'happened_on',
      p_row->>'test_date',p_row->>'given_on'))::date)<y.term2_starts_on then '1'::term_no else '2'::term_no end)
  from (select 1) base
  left join lessons l on p_table='absences' and (l.school_year_id,l.id)=
    ((p_row->>'school_year_id')::uuid,(p_row->>'lesson_id')::uuid)
  left join teaching_assignments a on p_table='homework' and a.id=(p_row->>'assignment_id')::uuid
  join classes c on c.id=coalesce(l.class_id,a.class_id,(p_row->>'class_id')::uuid)
  join school_years y on y.id=c.school_year_id
$$;

create or replace function app.freeze_managed_term() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare scope record;
begin
  for scope in
    select * from app.register_row_term(tg_argv[0],case when tg_op<>'INSERT' then to_jsonb(old) end)
    union
    select * from app.register_row_term(tg_argv[0],case when tg_op<>'DELETE' then to_jsonb(new) end)
    order by 1,2
  loop
    perform app.lock_class_term(scope.class_id,scope.term);
    if exists(select from class_council_sessions c where c.class_id=scope.class_id and c.term=scope.term
      and c.status='closed') then
      raise check_violation using message='Council already closed this term';
    end if;
  end loop;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;

-- Keep the existing non-unique lookup index. The unique index was the second
-- index created on these columns, and the calendar trigger now enforces the rule.
drop index written_tests_class_id_test_date_idx1;
create or replace function app.written_tests_limit() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare week_start date := date_trunc('week',new.test_date::timestamp)::date;
declare count_quizzes boolean := coalesce((app.assessment_rules()->>'count_short_checks')::boolean,true);
declare same_day integer;
declare in_week integer;
begin
  if not exists(select from classes c join school_years y on y.id=c.school_year_id
    where c.id=new.class_id and new.test_date between y.starts_on and y.ends_on) then
    raise check_violation using message='Test date must be in the school year';
  end if;
  if tg_op='UPDATE' and (new.test_date,new.kind) is distinct from (old.test_date,old.kind)
      and exists (select from grades g where g.written_test_id=old.id) then
    raise check_violation using message='A graded test keeps its date and kind';
  end if;
  if not count_quizzes and new.kind='quiz' then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('written:'||new.class_id||':'||week_start,0));
  select count(*) filter(where w.test_date=new.test_date),count(*) into same_day,in_week
    from written_tests w where w.class_id=new.class_id and w.id<>new.id
      and w.test_date>=week_start and w.test_date<week_start+7 and (count_quizzes or w.kind<>'quiz');
  if same_day>0 then raise unique_violation using message='Class already has a written test that day'; end if;
  if in_week>=3 then raise check_violation using message='Class already has three written tests that week'; end if;
  return new;
end $$;

create function app.lock_absence_decision(p_school uuid,p_year uuid,p_absence uuid)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.can_justify(p_school,p_year,p_absence,false) then raise insufficient_privilege; end if;
  perform from absences where (school_id,school_year_id,id)=(p_school,p_year,p_absence)
    and status='unresolved' and deleted_at is null for update;
  if not found then raise check_violation using message='Only an unresolved absence can be decided'; end if;
end $$;

create function app.lock_justification_absence() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if app.request_role()='api_parent' and not app.can_justify(new.school_id,new.school_year_id,new.absence_id,true) then
    raise insufficient_privilege using message='Absence unavailable for justification';
  end if;
  perform from absences where (school_id,school_year_id,id)=(new.school_id,new.school_year_id,new.absence_id)
    and status='unresolved' and deleted_at is null for update;
  if not found then raise insufficient_privilege using message='Absence unavailable for justification'; end if;
  return new;
end $$;
create trigger a_justify_absence_lock before insert on justification_requests
  for each row execute function app.lock_justification_absence();

create view parent_revising_terms with (security_barrier=true) as
select distinct n.student_id,c.term
from notifications n join class_council_sessions c on c.id=(n.payload->>'council')::uuid
where n.kind='term_results_revising' and n.user_id=app.current_user() and c.status='open'
  and (n.school_id,n.student_id) in (select school_id,student_id from app.parent_pupils());
grant select on parent_revising_terms to api_parent;

revoke all on function app.submit_council_close(uuid,uuid,uuid,text,jsonb,jsonb),app.assessment_rules(),app.term_dates(uuid,term_no),app.require_council_window(uuid,term_no,date),
  app.require_reopen_deadline(uuid,term_no),app.request_council_reopen(uuid,uuid,uuid,uuid,text),
  app.approve_council_reopen(uuid,uuid,uuid),app.approving_reopen(uuid,timestamptz),
  app.register_row_term(text,jsonb),app.lock_absence_decision(uuid,uuid,uuid),app.lock_justification_absence() from public;
grant execute on function app.submit_council_close(uuid,uuid,uuid,text,jsonb,jsonb),app.assessment_rules(),app.term_dates(uuid,term_no),
  app.request_council_reopen(uuid,uuid,uuid,uuid,text),app.approve_council_reopen(uuid,uuid,uuid),
  app.lock_absence_decision(uuid,uuid,uuid) to api_staff;

create or replace function app.deliverable_push() returns table (
  id uuid, kind text, endpoint text, p256dh text, auth text
) language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select n.id,n.kind,s.endpoint,s.p256dh,s.auth
  from notifications n join push_subscriptions s using(user_id)
  left join notification_prefs p using(user_id)
  where n.pushed_at is null and n.created_at>now()-interval '7 days'
    and coalesce(p.push_enabled,true)
    and (n.kind in ('login_alert','security_incident') or app.outside_quiet_hours(p.quiet_start,p.quiet_end))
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

create or replace function app.queue_daily_digest() returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
  select distinct n.school_id,v.email,'digest',
    'digest:'||n.school_id||':'||n.user_id||':'||local.day
  from notifications n join notification_prefs p using(user_id)
  join app.verified_addresses v using(user_id)
  cross join lateral (select (now() at time zone 'Europe/Belgrade')::date as day) local
  where app.outside_quiet_hours(p.quiet_start,p.quiet_end) and p.email_mode='daily' and n.kind in ('grade','absence','message','term_results_revising')
    and (n.created_at at time zone 'Europe/Belgrade')::date=local.day-1
    and exists(select from guardians g join memberships m using(school_id,user_id)
      where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
        and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian')
  on conflict do nothing
$$;

commit;
