begin;
set local role migrator;

-- Keep rendered bytes and the original snapshot outside the audited event payload.
create table app.document_artifacts (
  id uuid primary key references public_documents(id),
  school_id uuid not null references schools(id),
  content jsonb not null,
  script text not null check(script in ('cyrl','latn')),
  demo boolean not null,
  duplicate_of uuid references public_documents(id),
  cancel_reason text,
  cancelled_by uuid references users(id),
  cancelled_at timestamptz,
  pdf bytea check(octet_length(pdf)<=4194304),
  render_attempts smallint not null default 0,
  next_attempt timestamptz not null default now(),
  check(num_nonnulls(cancel_reason,cancelled_by,cancelled_at) in (0,3))
);
alter table app.document_artifacts enable row level security;
create policy document_office_read on app.document_artifacts for select to api_staff
  using(app.has_role(school_id,'director','secretary'));
grant select on app.document_artifacts to api_staff;
-- Issue and cancel only through the procedures so the log and artifact agree.
revoke insert(id,school_id,school_year_id,form_type) on document_serials from api_staff;
revoke insert(id,school_id,document_serial_id,student_id,cancels_id),update(status) on public_documents from api_staff;

create function app.document_input(p_school uuid,p_year uuid,p_student uuid,p_form form_kind,p_term term_no)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  input jsonb;
  pupil_class uuid;
begin
  if not app.has_role(p_school,'secretary','director') then raise insufficient_privilege; end if;
  select c.id,jsonb_build_object('name',concat_ws(' ',s.first_name,s.last_name),'school',sch.name,'city',sch.city,
    'classLabel',c.label,'year',y.label,'term',p_term,'form',p_form,'job',i.job,'enrolledOn',e.enrolled_on)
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
      'grade',coalesce(f.final_value::text,f.final_descriptive)) order by sub.name)
      from app.effective_finals f join subjects sub on sub.id=f.subject_id
      where (f.school_id,f.class_id,f.student_id,f.term)=(p_school,pupil_class,p_student,p_term)));
    if input->'grades'='null'::jsonb then raise check_violation; end if;
  end if;
  return input;
end $$;

create function app.issue_document(p_school uuid,p_year uuid,p_student uuid,p_form form_kind,p_term term_no,
  p_id uuid,p_script text,p_demo boolean,p_duplicate uuid)
returns uuid language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  snapshot jsonb;
  serial uuid;
  prior uuid;
  existing app.document_artifacts%rowtype;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(hashtextextended('document:'||p_school||':'||p_year||':'||p_student||':'||p_form||':'||p_term,0));
  select a.* into existing from app.document_artifacts a
    join public_documents d on d.id=a.id join document_serials n on n.id=d.document_serial_id
    where (a.id,a.school_id,n.school_year_id,d.student_id,n.form_type)=(p_id,p_school,p_year,p_student,p_form)
    and a.content->>'term'=p_term::text and a.duplicate_of is not distinct from p_duplicate and a.script=p_script;
  if found then return existing.id; end if;
  if p_duplicate is not null then
    select a.content into snapshot from app.document_artifacts a join public_documents d on d.id=a.id
    join document_serials n on n.id=d.document_serial_id
    where (d.id,d.school_id,n.school_year_id,d.student_id,n.form_type)=(p_duplicate,p_school,p_year,p_student,p_form)
      and a.content->>'term'=p_term::text and d.status='issued' and a.duplicate_of is null for share of d;
    if not found then raise check_violation; end if;
  else
    select d.id into prior from public_documents d join document_serials n on n.id=d.document_serial_id
    join app.document_artifacts a on a.id=d.id
    where (d.school_id,n.school_year_id,d.student_id,n.form_type)=(p_school,p_year,p_student,p_form)
      and a.content->>'term'=p_term::text and d.status='issued' and a.duplicate_of is null;
    if found then raise check_violation; end if;
    snapshot:=app.document_input(p_school,p_year,p_student,p_form,p_term);
  end if;
  insert into document_serials(school_id,school_year_id,form_type) values(p_school,p_year,p_form) returning id into serial;
  insert into public_documents(id,school_id,document_serial_id,student_id)
    values(p_id,p_school,serial,p_student);
  insert into app.document_artifacts(id,school_id,content,script,demo,duplicate_of)
    values(p_id,p_school,snapshot,p_script,p_demo,p_duplicate);
  return p_id;
end $$;

create function app.cancel_document(p_school uuid,p_year uuid,p_id uuid,p_reason text) returns void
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
  update public_documents set status='cancelled' where id=p_id;
  update app.document_artifacts set cancel_reason=p_reason,cancelled_by=app.current_user(),
    cancelled_at=statement_timestamp(),pdf=null,render_attempts=0,next_attempt=now() where id=p_id;
end $$;

create view app.document_render_queue as
select a.id,a.content,a.script,a.demo,a.duplicate_of,a.cancel_reason,a.cancelled_at::text as cancelled_at,n.serial_no,
  d.issued_at,concat_ws(' ',u.first_name,u.last_name) as issuer,a.next_attempt
from app.document_artifacts a join public_documents d on d.id=a.id
join document_serials n on n.id=d.document_serial_id join users u on u.id=d.issued_by
where a.pdf is null and a.render_attempts<3 and a.next_attempt<=now();
grant select on app.document_render_queue to svc_jobs;

create function app.save_document_pdf(p_id uuid,p_cancelled timestamptz,p_pdf bytea) returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  update app.document_artifacts set pdf=p_pdf,render_attempts=render_attempts+1,
    next_attempt=statement_timestamp()+interval '10 seconds'
  where id=p_id and pdf is null and render_attempts<3 and cancelled_at is not distinct from p_cancelled
$$;
grant execute on function app.save_document_pdf(uuid,timestamptz,bytea) to svc_jobs;
grant execute on function app.document_input(uuid,uuid,uuid,form_kind,term_no),
  app.issue_document(uuid,uuid,uuid,form_kind,term_no,uuid,text,boolean,uuid),
  app.cancel_document(uuid,uuid,uuid,text) to api_staff;

commit;
