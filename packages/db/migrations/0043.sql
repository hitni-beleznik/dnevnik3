begin;
set local role migrator;

create table app.demo_document_requests (
  id uuid primary key references app.document_artifacts(id) on delete cascade,
  session_id uuid not null
);
alter table app.demo_document_requests enable row level security;

create function app.issue_public_demo_document(p_school uuid,p_year uuid,p_student uuid,p_form form_kind,
  p_term term_no,p_id uuid,p_script text,p_duplicate uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  actor_session uuid:=app.import_session();
  issued uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('public-demo-document-queue',0));
  if not exists(select from app.demo_document_requests where id=p_id) and exists (
    select from app.demo_document_requests r join app.document_artifacts a using(id)
    where a.pdf is null and a.render_attempts<3
    having count(*)>=50 or count(*) filter(where r.session_id=actor_session)>=5
  ) then
    raise check_violation using message='demo_document_queue_full';
  end if;
  issued:=app.issue_document(p_school,p_year,p_student,p_form,p_term,p_id,p_script,true,p_duplicate);
  insert into app.demo_document_requests(id,session_id) values(issued,actor_session) on conflict do nothing;
  return issued;
end
$$;

revoke all on function app.issue_public_demo_document(uuid,uuid,uuid,form_kind,term_no,uuid,text,uuid) from public;
grant execute on function app.issue_public_demo_document(uuid,uuid,uuid,form_kind,term_no,uuid,text,uuid) to api_staff;
commit;
