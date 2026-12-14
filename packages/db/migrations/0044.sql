begin;
set local role migrator;

create function app.public_demo_session_available(p_address bytea) returns boolean
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('public-demo-session:'||encode(p_address,'hex'),0));
  return (select count(*)<3 from sessions
    where ip_hash=p_address and revoked_at is null and expires_at>statement_timestamp());
end
$$;
revoke all on function app.public_demo_session_available(bytea) from public;
grant execute on function app.public_demo_session_available(bytea) to svc_auth;

alter table app.demo_document_requests add column address_hash bytea;
drop function app.issue_public_demo_document(uuid,uuid,uuid,form_kind,term_no,uuid,text,uuid);

create function app.issue_public_demo_document(p_school uuid,p_year uuid,p_student uuid,p_form form_kind,
  p_term term_no,p_id uuid,p_script text,p_duplicate uuid,p_address bytea) returns uuid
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
      or count(*) filter(where r.address_hash=p_address)>=10
  ) then
    raise check_violation using message='demo_document_queue_full';
  end if;
  issued:=app.issue_document(p_school,p_year,p_student,p_form,p_term,p_id,p_script,true,p_duplicate);
  insert into app.demo_document_requests(id,session_id,address_hash) values(issued,actor_session,p_address) on conflict do nothing;
  return issued;
end
$$;

revoke all on function app.issue_public_demo_document(uuid,uuid,uuid,form_kind,term_no,uuid,text,uuid,bytea) from public;
grant execute on function app.issue_public_demo_document(uuid,uuid,uuid,form_kind,term_no,uuid,text,uuid,bytea) to api_staff;

-- Choose secondary cells before filtering the list, so an export or filter
-- cannot expose a cell withheld in the unfiltered answer.
create or replace function app.regional_disclosure(p_region uuid,p_year uuid,p_term term_no)
returns table(id uuid,name text,level school_level,city text,pupils bigint,key text,
  published bigint,unpaired boolean)
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  with cells as (
    select s.id,s.name,s.level,s.city,coalesce(d.pupils,0) as pupils,m.key,m.value,
      app.oversight_hidden(m.key,m.value,m.support,coalesce(d.pupils,0)) as hidden
    from schools s left join app.school_oversight_daily d
      on (d.year_id,d.term,d.school_id)=(p_year,p_term,s.id)
    cross join lateral app.oversight_metrics(jsonb_build_object(
      'pupils',d.pupils,'under_minimum',d.under_minimum,'logged',d.logged,'planned',d.planned,
      'closed',d.closed,'classes',d.classes,'open_remarks',d.open_remarks,'unjustified',d.unjustified,
      'pending_exams',d.pending_exams,'absence_pupils',cardinality(d.absence_ids),'exam_pupils',cardinality(d.exam_ids))) m
    where s.region_id=p_region
  ), ranked as (
    select *, count(*) filter(where hidden) over(partition by key)=1
        and (key in ('pupils','unjustified','pending_exams') or
          (key='under_minimum' and bool_or(value between 1 and 4) over(partition by key))) as needs_partner,
      count(*) filter(where not hidden and pupils>=5 and value>0) over(partition by key) as candidates,
      row_number() over(partition by key order by (hidden or pupils<5 or value=0),pupils,id) as secondary_rank
    from cells
  )
  select id,name,level,city,pupils,key,
    case when hidden or (needs_partner and candidates>0 and secondary_rank=1) then null
      when key in ('logged','planned') then value
      else app.oversight_round(key,value) end,
    needs_partner and candidates=0
  from ranked
$$;

commit;
