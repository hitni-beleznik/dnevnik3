begin;
set local role migrator;

-- Apply already-recorded cancellations to their legacy duplicates.
with invalidated as (
  update public_documents d set status='cancelled'
  from app.document_artifacts copy join app.document_artifacts original on original.id=copy.duplicate_of
  where d.id=copy.id and d.status='issued' and original.cancelled_at is not null
  returning d.id,original.cancelled_at,original.cancelled_by,original.cancel_reason
)
update app.document_artifacts a
set cancelled_at=i.cancelled_at,cancelled_by=i.cancelled_by,cancel_reason=i.cancel_reason
from invalidated i where a.id=i.id;

-- Preserve existing numbers and snapshots. Rebuild saved PDFs with the current template.
update app.document_artifacts set pdf=null,render_attempts=0,next_attempt=statement_timestamp();

create table app.document_batches (
  id uuid primary key,
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  class_id uuid not null references classes(id),
  form_type form_kind not null,
  term term_no,
  script text not null,
  issued int not null check(issued>=0)
);

create function app.issue_class_documents(p_school uuid,p_year uuid,p_class uuid,p_batch uuid,
  p_form form_kind,p_term term_no,p_script text,p_demo boolean)
returns int language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  pupil uuid;
  document_id uuid;
  issued_count int:=0;
  replay app.document_batches%rowtype;
begin
  if not app.has_role(p_school,'secretary') or not exists(
    select from classes where (school_id,school_year_id,id)=(p_school,p_year,p_class)) then raise insufficient_privilege; end if;
  if p_form='diploma' or p_term is null and p_form in ('report_card','certificate') then raise check_violation; end if;
  if p_form='attestation' then p_term:=null; end if;
  perform pg_advisory_xact_lock(hashtextextended('document-batch:'||p_batch,0));
  select * into replay from app.document_batches where id=p_batch;
  if found then
    if (replay.school_id,replay.school_year_id,replay.class_id,replay.form_type,replay.term,replay.script)
      is distinct from (p_school,p_year,p_class,p_form,p_term,p_script) then raise check_violation; end if;
    return replay.issued;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('document-series:'||p_school||':'||p_year||':'||p_form,0));
  for pupil in select distinct e.student_id from enrollments e
    where (e.school_id,e.class_id)=(p_school,p_class) and (
      e.status='active' or e.status='completed' and p_form<>'attestation'
    ) and (p_form='attestation' or not exists(
      select from public_documents d join document_serials n on n.id=d.document_serial_id
      join app.document_artifacts a on a.id=d.id
      where (d.school_id,n.school_year_id,d.student_id,n.form_type)=(p_school,p_year,e.student_id,p_form)
        and a.content->>'term'=p_term::text and d.status='issued' and a.duplicate_of is null
    )) order by e.student_id
  loop
    -- Set the version and variant on the stable per-pupil document ID.
    document_id:=overlay(overlay(md5(p_batch::text||':'||pupil::text) placing '8' from 13 for 1)
      placing '8' from 17 for 1)::uuid;
    perform app.issue_document(p_school,p_year,pupil,p_form,p_term,document_id,p_script,p_demo,null);
    issued_count:=issued_count+1;
  end loop;
  insert into app.document_batches values(p_batch,p_school,p_year,p_class,p_form,p_term,p_script,issued_count);
  return issued_count;
end $$;
grant execute on function app.issue_class_documents(uuid,uuid,uuid,uuid,form_kind,term_no,text,boolean) to api_staff;

commit;
