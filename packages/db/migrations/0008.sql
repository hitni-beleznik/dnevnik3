begin;
set local role migrator;

-- Existing tests and grades keep their IDs. New test entries retain their exact assignment/group.
alter table written_tests add column assignment_id uuid references teaching_assignments(id) on delete restrict;
alter table grades add column written_test_id uuid references written_tests(id) on delete restrict;
create unique index one_bulk_grade_per_test_pupil on grades(school_year_id,written_test_id,student_id)
  where written_test_id is not null;
grant insert (assignment_id) on written_tests to api_staff;

create function app.record_bulk_grades(p_school uuid,p_year uuid,p_assignment uuid,p_test uuid,p_entries jsonb)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  exam written_tests%rowtype;
  entry record;
  teaching teaching_assignments%rowtype;
begin
  select * into teaching from teaching_assignments where id=p_assignment and school_id=p_school
    and teacher_id=app.current_user() and app.owns_assignment(id);
  select * into exam from written_tests where id=p_test and teacher_id=app.current_user()
    and (school_id,class_id,subject_id)=(teaching.school_id,teaching.class_id,teaching.subject_id)
    and (assignment_id=p_assignment or assignment_id is null and teaching.group_id is null) for update;
  if not found or not exists(select from classes where id=teaching.class_id and school_year_id=p_year) then
    raise insufficient_privilege using message='Test unavailable';
  end if;
  if exam.test_date>(statement_timestamp() at time zone 'Europe/Belgrade')::date then
    raise check_violation using message='Test is still in the future';
  end if;
  for entry in select * from jsonb_to_recordset(p_entries) as rows(student uuid,value smallint) loop
    if not exists(select from enrollments e where (e.school_id,e.class_id,e.student_id)=(p_school,exam.class_id,entry.student)
      and e.enrolled_on<=exam.test_date and (e.left_on is null or e.left_on>=exam.test_date))
      or (teaching.group_id is not null and not exists(select from class_group_members g
        where g.group_id=teaching.group_id and g.student_id=entry.student)) then
      raise insufficient_privilege using message='Pupil is outside the test roster';
    end if;
    insert into grades(school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on,written_test_id)
    values(p_school,p_year,entry.student,exam.class_id,exam.subject_id,exam.teacher_id,entry.value,
      case exam.kind when 'written_assignment' then 'written'::grade_kind else 'test'::grade_kind end,exam.test_date,p_test);
  end loop;
end $$;

alter table descriptive_assessments
  add column outcomes text[] not null default '{}' check (
    array_position(outcomes,null) is null and cardinality(outcomes)<=4
      and outcomes <@ array['understands','applies','explains','works_independently']),
  add column state text not null default 'final' check(state in ('draft','final'));
grant insert (outcomes,state) on descriptive_assessments to api_staff;
grant update (outcomes,state,assessment,assessment_date) on descriptive_assessments to api_staff;
create policy descriptive_draft_update on descriptive_assessments for update to api_staff
  using (state='draft' and author_id=app.current_user() and app.teaches_pupil(class_id,subject_id,student_id))
  with check (author_id=app.current_user() and app.teaches_pupil(class_id,subject_id,student_id));

alter policy descriptive_read on descriptive_assessments using (
  (state='final' or author_id=app.current_user()) and (
    school_id in (select app.my_school_ids(array['pedagogue','coordinator','director']::member_role[]))
    or class_id in (select app.my_class_teacher_ids())
    or (class_id,subject_id) in (select a.class_id,a.subject_id from app.my_assignments() a where a.group_id is null)
    or (class_id,subject_id,student_id) in (select * from app.my_group_pupils())));

create function app.record_descriptive(p_school uuid,p_year uuid,p_op uuid,p_assignment uuid,p_student uuid,
  p_date date,p_term term_no,p_state text,p_note text,p_outcomes text[],p_draft uuid)
returns void language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare
  teaching teaching_assignments%rowtype;
begin
  select a.* into teaching from teaching_assignments a join classes c on c.id=a.class_id
    join school_years y on y.id=c.school_year_id
    where a.id=p_assignment and a.school_id=p_school and c.school_year_id=p_year and app.owns_assignment(a.id)
      and p_date between y.starts_on and y.ends_on
      and p_date<=(statement_timestamp() at time zone 'Europe/Belgrade')::date
      and p_term=case when p_date<y.term2_starts_on then '1'::term_no else '2'::term_no end;
  if not found then raise insufficient_privilege using message='Assessment scope unavailable'; end if;
  if p_draft is null then
    insert into descriptive_assessments(id,school_id,class_id,student_id,subject_id,author_id,term,assessment,assessment_date,outcomes,state)
    values(p_op,p_school,teaching.class_id,p_student,teaching.subject_id,app.current_user(),p_term,p_note,p_date,p_outcomes,p_state);
  else
    update descriptive_assessments set assessment=p_note,assessment_date=p_date,outcomes=p_outcomes,state=p_state
    where id=p_draft and (school_id,class_id,student_id,subject_id,term)=(p_school,teaching.class_id,p_student,teaching.subject_id,p_term);
    if not found then raise check_violation using message='Draft unavailable'; end if;
  end if;
  if p_state='final' then
    insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,descriptive,kind,graded_on)
    values(p_op,p_school,p_year,p_student,teaching.class_id,teaching.subject_id,app.current_user(),p_note,'other',p_date);
  end if;
end $$;

create or replace function app.decide_justification() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if old.status<>'pending' or new.status not in ('approved','rejected') then
    raise check_violation using message='A justification request can only be decided once';
  end if;
  if app.current_user() is not null then
    new.decided_by := app.current_user();
    new.decided_at := statement_timestamp();
  end if;
  update absences set status=case new.status when 'approved' then 'justified'::absence_status else 'unjustified'::absence_status end,
    decided_by=new.decided_by,decided_at=new.decided_at
    where (school_year_id,id)=(new.school_year_id,new.absence_id)
    and status='unresolved' and deleted_at is null;
  if not found then raise check_violation using message='Only an unresolved absence can be decided'; end if;
  return new;
end $$;

alter table behaviour_grades alter column value drop not null;
alter table behaviour_grades add column descriptive text;
alter table behaviour_grades add constraint one_behaviour_value check (
  num_nonnulls(value,descriptive)=1 and (descriptive is null or length(btrim(descriptive))>0));

-- Behaviour is a class assessment. It has no subject column.
create function app.check_behaviour_row() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare
  effective_on date;
  requires_description boolean;
begin
  perform from students where id=new.student_id for share;
  select least(cs.held_on,case when cs.term='1' then y.term2_starts_on-1 else y.ends_on end),
    c.grade_level=1 and s.level='primary'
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
drop trigger check_behaviour on behaviour_grades;
create trigger check_behaviour before insert or update on behaviour_grades
  for each row execute function app.check_behaviour_row();

create unique index one_managed_council_per_term on class_council_sessions(class_id,term)
  where decisions @> '[{"managed":true}]';
create function app.lock_class_term(p_class uuid,p_term term_no) returns void language sql
set search_path=pg_catalog,public,app,pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended('class-term:'||p_class||':'||p_term,0))
$$;

create function app.ready_council(p_council uuid,p_finals uuid[],p_pupils uuid[])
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
  ) then raise check_violation using message='Final proposal missing'; end if;
  if exists(select from absences a join lessons l on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)
      join school_years y on y.id=l.school_year_id
      where l.class_id=council.class_id and a.deleted_at is null and l.deleted_at is null and a.status='unresolved'
        and council.term=case when l.lesson_date<y.term2_starts_on then '1'::term_no else '2'::term_no end) then
    raise check_violation using message='Unresolved absences';
  end if;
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
  if council.decisions @> '[{"managed":true}]' then
    perform app.lock_class_term(council.class_id,council.term);
  end if;
  select * into council from class_council_sessions where id=p_council for update;
  if not found or council.status<>'open' or
    not (app.is_class_teacher(council.class_id) or app.has_role(council.school_id,'director')) then
    raise insufficient_privilege using message = 'An authorized staff member must close an open council';
  end if;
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
  join enrollments n on n.student_id=e.student_id and n.class_id=council.class_id;
  if (select count(*) from behaviour_grades where council_session_id=p_council)<>jsonb_array_length(p_behaviour) then
    raise check_violation using message = 'Behaviour grades require pupils enrolled in the council class';
  end if;
  update class_council_sessions set status='closed',closed_by=actor,closed_at=statement_timestamp()
  where id=p_council;
end $$;

create function app.freeze_managed_term() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare
  row_data jsonb := case when tg_op='DELETE' then to_jsonb(old) else to_jsonb(new) end;
  class_id_value uuid := (row_data->>'class_id')::uuid;
  term_value term_no := (row_data->>'term')::term_no;
  recorded_on date;
  before_on date;
  before_term term_no;
begin
  if tg_argv[0]='absences' then
    select l.class_id,l.lesson_date into class_id_value,recorded_on from lessons l
      where (l.school_year_id,l.id)=((row_data->>'school_year_id')::uuid,(row_data->>'lesson_id')::uuid);
  elsif tg_argv[0]='homework' then
    select class_id into class_id_value from teaching_assignments where id=(row_data->>'assignment_id')::uuid;
  end if;
  recorded_on := coalesce(recorded_on, (coalesce(row_data->>'lesson_date',row_data->>'graded_on',
    row_data->>'happened_on',row_data->>'test_date',row_data->>'given_on'))::date);
  if term_value is null then
    select case when recorded_on<y.term2_starts_on then '1'::term_no else '2'::term_no end into term_value
      from classes c join school_years y on y.id=c.school_year_id where c.id=class_id_value;
  end if;
  if tg_op='UPDATE' and tg_argv[0]='written_tests' and row_data->>'test_date' is distinct from to_jsonb(old)->>'test_date' then
    before_on := (to_jsonb(old)->>'test_date')::date;
    select case when before_on<y.term2_starts_on then '1'::term_no else '2'::term_no end into before_term
      from classes c join school_years y on y.id=c.school_year_id where c.id=class_id_value;
    perform app.lock_class_term(class_id_value,before_term);
  end if;
  perform app.lock_class_term(class_id_value,term_value);
  if exists(select from class_council_sessions c where c.class_id=class_id_value and c.term in (term_value,before_term)
    and c.status='closed' and c.decisions @> '[{"managed":true}]') then
    raise check_violation using message='Council already closed this term';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
do $$
declare tab text;
begin
  foreach tab in array array['grades','lessons','absences','descriptive_assessments','activities','homework','written_tests','final_grades'] loop
    execute format('create trigger a_term_freeze before insert or update or delete on %I
      for each row execute function app.freeze_managed_term(%L)',tab,tab);
  end loop;
end $$;

create function app.advance_disciplinary_case(p_school uuid,p_year uuid,p_case uuid,p_action text,p_note text,
  p_measure text,p_work text,p_hours numeric) returns void language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare current_case disciplinary_cases%rowtype;
declare step_kind text;
begin
  select d.* into current_case from disciplinary_cases d join classes c on c.id=d.class_id
    where (d.id,d.school_id,c.school_year_id)=(p_case,p_school,p_year)
    and (app.is_class_teacher(d.class_id) or app.has_role(d.school_id,'director')) for update of d;
  if not found then raise insufficient_privilege using message='Case unavailable'; end if;
  case p_action
  when 'discipline_hearing' then
    if current_case.status<>'open' or exists(select from disciplinary_steps where case_id=p_case and kind='hearing') then
      raise check_violation using message='The hearing is already recorded';
    end if;
    step_kind := 'hearing';
  when 'discipline_decision' then
    if not app.has_role(p_school,'director') then raise insufficient_privilege using message='Director required'; end if;
    if current_case.status<>'open' or not exists(select from disciplinary_steps where case_id=p_case and kind='hearing') then
      raise check_violation using message='A hearing must precede the decision';
    end if;
    update disciplinary_cases set status='decided',decision=p_note,measure=p_measure where id=p_case;
    if p_work is not null then
      insert into humanitarian_work(school_id,case_id,description,hours) values(p_school,p_case,p_work,p_hours);
    end if;
    step_kind := 'decision';
  when 'discipline_execution' then
    if current_case.status<>'decided' then raise check_violation using message='A decision must precede execution'; end if;
    update humanitarian_work set done_at=statement_timestamp() where case_id=p_case;
    update disciplinary_cases set status='closed',executed_at=statement_timestamp() where id=p_case;
    step_kind := 'execution';
  else raise check_violation using message='Unknown disciplinary action';
  end case;
  insert into disciplinary_steps(school_id,case_id,recorded_by,kind,happened_at,notes)
  values(p_school,p_case,app.current_user(),step_kind,statement_timestamp(),p_note);
end $$;

-- The log exposes attendance totals across subjects without exposing somebody else's absence rows.
create function app.lesson_absence_count(p_year uuid,p_lesson uuid) returns integer
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select count(a.id)::int
  from lessons l left join absences a on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id) and a.deleted_at is null
  where (l.school_year_id,l.id)=(p_year,p_lesson) and l.deleted_at is null
    and (app.teaches(l.class_id,null) or app.is_class_teacher(l.class_id) or app.has_role(l.school_id,'director'))
$$;

create view parent_behaviour with (security_barrier=true) as
select b.student_id,b.term,b.value,b.descriptive from app.parent_pupils() p
join behaviour_grades b using(school_id,student_id);
create view parent_schoolwork with (security_barrier=true) as
select p.student_id,w.id,s.name as subject,w.given_on as date,w.due_on,w.body as note,'homework'::text as type
from app.parent_pupils() p join enrollments e using(school_id,student_id)
join teaching_assignments a using(school_id,class_id) join homework w on w.assignment_id=a.id join subjects s on s.id=a.subject_id
where w.given_on between e.enrolled_on and coalesce(e.left_on,'infinity')
  and (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=e.student_id))
union all
select p.student_id,w.id,s.name,w.test_date,null,w.note,'test'
from app.parent_pupils() p join enrollments e using(school_id,student_id)
join written_tests w using(school_id,class_id) join subjects s on s.id=w.subject_id
left join teaching_assignments a on a.id=w.assignment_id
where w.test_date between e.enrolled_on and coalesce(e.left_on,'infinity')
  and (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=e.student_id));
create view parent_term_results with (security_barrier=true) as
select f.*,s.name as subject from parent_final_grades f join subjects s on s.id=f.subject_id;
grant select on parent_behaviour,parent_schoolwork,parent_term_results to api_parent;

revoke all on function app.lesson_absence_count(uuid,uuid),app.record_bulk_grades(uuid,uuid,uuid,uuid,jsonb),
  app.record_descriptive(uuid,uuid,uuid,uuid,uuid,date,term_no,text,text,text[],uuid),
  app.check_behaviour_row(),app.lock_class_term(uuid,term_no),app.ready_council(uuid,uuid[],uuid[]),app.freeze_managed_term(),
  app.advance_disciplinary_case(uuid,uuid,uuid,text,text,text,text,numeric) from public;
grant execute on function app.lesson_absence_count(uuid,uuid),app.record_bulk_grades(uuid,uuid,uuid,uuid,jsonb),
  app.record_descriptive(uuid,uuid,uuid,uuid,uuid,date,term_no,text,text,text[],uuid),
  app.advance_disciplinary_case(uuid,uuid,uuid,text,text,text,text,numeric) to api_staff;
commit;
