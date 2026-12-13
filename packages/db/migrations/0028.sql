begin;
set local role migrator;

alter table curriculum_items add column display_order int check(display_order>0);
alter table document_serials alter column serial_no drop identity;
alter table document_serials drop constraint document_serials_form_type_school_year_id_serial_no_key;
alter table document_serials add unique(school_id,school_year_id,form_type,serial_no);
create table app.document_counters (
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  form_type form_kind not null,
  last_number bigint not null check(last_number>0),
  primary key(school_id,school_year_id,form_type)
);
insert into app.document_counters
select school_id,school_year_id,form_type,max(serial_no) from document_serials group by 1,2,3;

create or replace function app.document_input(p_school uuid,p_year uuid,p_student uuid,p_form form_kind,p_term term_no)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  input jsonb;
  pupil_class uuid;
begin
  if not app.has_role(p_school,'secretary','director') then raise insufficient_privilege; end if;
  select c.id,jsonb_build_object('name',concat_ws(' ',s.first_name,s.last_name),'school',sch.name,'city',sch.city,
    'classLabel',c.label,'year',y.label,'term',case when p_form in ('report_card','certificate') then p_term end,'form',p_form,'job',i.job,'enrolledOn',e.enrolled_on)
    into pupil_class,input
  from enrollments e join students s on s.id=e.student_id
  join schools sch on sch.id=e.school_id join classes c on c.id=e.class_id join school_years y on y.id=c.school_year_id
  left join student_identifiers i on i.student_id=e.student_id
  where (e.school_id,c.school_year_id,e.student_id)=(p_school,p_year,p_student)
    and (p_form<>'attestation' or e.status='active') and (p_form<>'diploma' or sch.level<>'primary')
    and (p_form<>'certificate' or p_term='2')
  order by e.enrolled_on desc limit 1;
  if input is null then raise check_violation; end if;
  if p_form in ('report_card','certificate') then
    if not exists(select from class_council_sessions where class_id=pupil_class and term=p_term and status='closed') then
      raise check_violation;
    end if;
    input:=input||jsonb_build_object('grades',(select jsonb_agg(jsonb_build_object('subject',sub.name,
      'grade',coalesce(f.final_value::text,f.final_descriptive)) order by ci.display_order nulls last,sub.name,sub.id)
      from app.effective_finals f join subjects sub on sub.id=f.subject_id
      join classes c on c.id=f.class_id
      left join curriculum_items ci on (ci.program_id,ci.grade_level,ci.subject_id)=(c.program_id,c.grade_level,sub.id)
      where (f.school_id,f.class_id,f.student_id,f.term)=(p_school,pupil_class,p_student,p_term)));
    if input->'grades'='null'::jsonb then raise check_violation; end if;
    if p_form='certificate' then
      input:=input||jsonb_build_object('pendingGrades',exists(
        select from app.pupil_final_history(p_student,p_school) h
        where (h.school_id,h.class_id,h.term)=(p_school,pupil_class,p_term) and h.effective_value in ('1','Неоцењен')
      ) or exists(select from app.exam_entries e join exam_periods p on p.id=e.period_id
        where (e.school_id,e.class_id,e.student_id)=(p_school,pupil_class,p_student)
          and p.status='open' and p.kind in ('makeup','class')));
    end if;
  end if;
  return input;
end $$;

create or replace function app.issue_document(p_school uuid,p_year uuid,p_student uuid,p_form form_kind,p_term term_no,
  p_id uuid,p_script text,p_demo boolean,p_duplicate uuid)
returns uuid language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  snapshot jsonb;
  serial uuid;
  prior uuid;
  number bigint;
  existing app.document_artifacts%rowtype;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  if p_form='diploma' then raise check_violation; end if;
  if p_form in ('attestation','diploma') then p_term:=null; end if;
  if p_form in ('report_card','certificate') and p_term is null then raise check_violation; end if;
  perform pg_advisory_xact_lock(hashtextextended('document-series:'||p_school||':'||p_year||':'||p_form,0));
  perform pg_advisory_xact_lock(hashtextextended('document-id:'||p_id,0));
  perform pg_advisory_xact_lock(hashtextextended('document:'||p_school||':'||p_year||':'||p_student||':'||p_form||':'||coalesce(p_term::text,''),0));
  select a.* into existing from app.document_artifacts a
    join public_documents d on d.id=a.id join document_serials n on n.id=d.document_serial_id
    where (a.id,a.school_id,n.school_year_id,d.student_id,n.form_type)=(p_id,p_school,p_year,p_student,p_form)
    and (p_form='attestation' or a.content->>'term'=p_term::text) and a.duplicate_of is not distinct from p_duplicate and a.script=p_script;
  if found then return existing.id; end if;
  if p_duplicate is not null then
    select a.content into snapshot from app.document_artifacts a join public_documents d on d.id=a.id
    join document_serials n on n.id=d.document_serial_id
    where (d.id,d.school_id,n.school_year_id,d.student_id,n.form_type)=(p_duplicate,p_school,p_year,p_student,p_form)
      and (p_form='attestation' or a.content->>'term'=p_term::text) and d.status='issued' and a.duplicate_of is null for share of d;
    if not found then raise check_violation; end if;
  else
    select d.id into prior from public_documents d join document_serials n on n.id=d.document_serial_id
    join app.document_artifacts a on a.id=d.id
    where (d.school_id,n.school_year_id,d.student_id,n.form_type)=(p_school,p_year,p_student,p_form)
      and (p_form='attestation' or a.content->>'term'=p_term::text) and d.status='issued' and a.duplicate_of is null;
    if found and p_form<>'attestation' then raise check_violation; end if;
    snapshot:=app.document_input(p_school,p_year,p_student,p_form,p_term);
  end if;
  if exists(select from public_documents where id=p_id) then raise check_violation; end if;
  insert into app.document_counters(school_id,school_year_id,form_type,last_number) values(p_school,p_year,p_form,1)
  on conflict(school_id,school_year_id,form_type) do update set last_number=app.document_counters.last_number+1
  returning last_number into number;
  insert into document_serials(school_id,school_year_id,form_type,serial_no)
    values(p_school,p_year,p_form,number) returning id into serial;
  insert into public_documents(id,school_id,document_serial_id,student_id)
    values(p_id,p_school,serial,p_student);
  insert into app.document_artifacts(id,school_id,content,script,demo,duplicate_of)
    values(p_id,p_school,snapshot,p_script,p_demo,p_duplicate);
  return p_id;
end $$;

create or replace function app.cancel_document(p_school uuid,p_year uuid,p_id uuid,p_reason text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare artifact app.document_artifacts%rowtype;
begin
  if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
  if length(btrim(p_reason)) not between 1 and 2000 then raise check_violation; end if;
  select a.* into artifact from app.document_artifacts a join public_documents d on a.id=d.id
    join document_serials n on n.id=d.document_serial_id
    where (a.id,a.school_id,n.school_year_id)=(p_id,p_school,p_year) for update of a,d;
  if not found then raise insufficient_privilege; end if;
  if artifact.cancelled_at is not null and artifact.cancel_reason=p_reason then return; end if;
  if artifact.cancelled_at is not null then raise check_violation; end if;
  with cancelled as (
    update public_documents d set status='cancelled'
    where d.status='issued' and (d.id=p_id or d.id in (
      select id from app.document_artifacts where duplicate_of=p_id))
    returning d.id
  )
  update app.document_artifacts a set cancel_reason=p_reason,cancelled_by=app.current_user(),
    cancelled_at=statement_timestamp(),pdf=null,render_attempts=0,next_attempt=now() from cancelled c where a.id=c.id;
end $$;

create function app.retry_document(p_school uuid,p_year uuid,p_id uuid) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'secretary','director') then raise insufficient_privilege; end if;
  update app.document_artifacts a set render_attempts=0,next_attempt=statement_timestamp()
  from public_documents d join document_serials n on n.id=d.document_serial_id
  where (a.id,a.school_id,n.school_year_id)=(p_id,p_school,p_year) and d.id=a.id
    and a.pdf is null and a.render_attempts>=3;
  if not found then raise check_violation; end if;
end $$;
grant execute on function app.retry_document(uuid,uuid,uuid) to api_staff;

commit;
