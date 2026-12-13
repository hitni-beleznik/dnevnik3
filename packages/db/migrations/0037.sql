begin;
set local role migrator;

alter table app.jisp_import_files add column bundle jsonb;
alter table app.jisp_imports add column materialized_at timestamptz;
alter table class_council_sessions add column jisp_import_id uuid references app.jisp_imports(id);
alter table final_grades add column jisp_import_id uuid references app.jisp_imports(id);

-- Imported documents have foreign serials. They never enter the local issuance workflow.
create table app.jisp_document_metadata (
  import_id uuid not null references app.jisp_imports(id),
  id uuid not null,
  student_id uuid not null references students(id),
  metadata jsonb not null,
  primary key(import_id,id)
);
alter table app.jisp_document_metadata enable row level security;

create or replace function app.check_council_state() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if tg_table_name='class_council_sessions' then
    if tg_op<>'INSERT' and old.jisp_import_id is not null then
      raise check_violation using message='Imported councils are historical records';
    end if;
    if tg_op<>'DELETE' and new.jisp_import_id is not null then
      if tg_op='INSERT' and new.status='closed' and exists(
        select from app.jisp_imports i join classes c on c.id=new.class_id
        where (i.id,i.school_id,i.school_year_id)=(new.jisp_import_id,c.school_id,c.school_year_id)
      ) then return new; end if;
      raise check_violation;
    end if;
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
      if tg_op<>'INSERT' and old.jisp_import_id is not null then
        raise check_violation using message='Imported finals are historical records';
      end if;
      if tg_op<>'DELETE' and new.jisp_import_id is not null then
        if tg_op='INSERT' and new.confirmed_at is not null and exists(
          select from class_council_sessions c where c.id=new.council_session_id and c.jisp_import_id=new.jisp_import_id
        ) then return new; end if;
        raise check_violation;
      end if;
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


-- Historical marks retain the issuing system's assessment mode and date.
-- Enrollment references were checked against the signed register before insertion.
drop trigger a_term_freeze on final_grades;
create trigger a_term_freeze_insert before insert on final_grades
  for each row when (new.jisp_import_id is null) execute function app.freeze_managed_term('final_grades');
create trigger a_term_freeze before update or delete on final_grades
  for each row execute function app.freeze_managed_term('final_grades');
drop trigger check_final on final_grades;
create trigger check_final before insert or update on final_grades
  for each row when (new.jisp_import_id is null) execute function app.check_register_row('final');

create function app.jisp_archive(p_school uuid,p_year uuid)
returns table (year text,source uuid,lines text,bundle jsonb)
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  return query select y.label,i.source_school,f.lines,f.bundle
  from school_years y left join app.jisp_imports i on (i.school_id,i.school_year_id)=(p_school,y.id)
  left join app.jisp_import_files f on f.import_id=i.id where y.id=p_year;
end $$;

create function app.jisp_live_register(p_school uuid,p_year uuid)
returns table (year text,records jsonb,blockers jsonb)
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  return query
  select y.label,records.items,records.blockers from school_years y cross join lateral (
      with roster as materialized (
        select e.*,c.label,c.grade_level,p.code as profile,s.first_name,s.last_name,job.job
        from enrollments e join classes c on c.id=e.class_id join students s on s.id=e.student_id
        left join programs p on p.id=c.program_id
        left join student_identifiers job on job.student_id=e.student_id
        where (e.school_id,c.school_year_id)=(p_school,p_year)
      ), entries as (
        select 0 as kind,c.id::text as sorting,jsonb_build_object('type','class','class',c.label,'grade',c.grade_level,'profile',p.code) as item
        from classes c left join programs p on p.id=c.program_id where (c.school_id,c.school_year_id)=(p_school,p_year) and not exists(select from roster r where r.class_id=c.id)
        union all
        select 1 as kind,student_id::text as sorting,jsonb_build_object('type','pupil','id',student_id,
          'firstName',first_name,'lastName',last_name,'job',job) as item
        from (select distinct on (student_id) student_id,first_name,last_name,job from roster order by student_id) pupils
        union all
        select 2,r.id::text,jsonb_build_object('type','enrolment','pupil',r.student_id,'class',r.label,
          'grade',r.grade_level,'profile',r.profile,'from',r.enrolled_on,'to',r.left_on,'roll',r.roll_no,'status',r.status,'reason',r.reason)
        from roster r
        union all
        select 3,f.id::text,jsonb_build_object('type','final','pupil',f.student_id,'class',c.label,'subject',s.name,'subjectCode',s.codebook_code,
          'term',f.term,'value',f.final_value,'description',f.final_descriptive,'confirmedAt',f.confirmed_at)
        from app.effective_finals f join classes c on c.id=f.class_id join subjects s on s.id=f.subject_id
        where (f.school_id,c.school_year_id)=(p_school,p_year)
        union all
        select 4,d.id::text,jsonb_build_object('type','document','id',d.id,'pupil',d.student_id,
          'form',n.form_type,'issuerSchool',p_school,'serial',n.serial_no::text,'issuedAt',d.issued_at,'status',d.status,
          'duplicateOf',a.duplicate_of,'cancels',d.cancels_id)
        from public_documents d join document_serials n on n.id=d.document_serial_id
        left join app.document_artifacts a on a.id=d.id
        where (d.school_id,n.school_year_id)=(p_school,p_year)
        union all
        select 4,d.id::text,jsonb_build_object('issuerSchool',imp.source_school)||d.metadata||jsonb_build_object('pupil',d.student_id)
        from app.jisp_document_metadata d join app.jisp_imports imp on imp.id=d.import_id
        where (imp.school_id,imp.school_year_id)=(p_school,p_year)
      )
      select (select coalesce(jsonb_agg(item order by kind,sorting),'[]') from entries) as items,
        (select coalesce(jsonb_agg(jsonb_build_object('id',student_id,'class',label,'roll',roll_no)
          order by label,roll_no,student_id),'[]') from roster where job is null) as blockers
    ) records where y.id=p_year;
end $$;


drop function app.jisp_register(uuid,uuid);
drop function app.jisp_import(uuid,uuid,text,text,uuid,text);

create or replace function app.jisp_target(p_school uuid,p_year uuid,p_digest text,p_year_label text)
returns text language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare previous app.jisp_imports%rowtype;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  if not exists(select from school_years where id=p_year and label=p_year_label) then return 'year_mismatch'; end if;
  select * into previous from app.jisp_imports where (school_id,school_year_id)=(p_school,p_year);
  if previous.digest=p_digest and previous.materialized_at is not null then return 'already_imported'; end if;
  if previous.digest<>p_digest or
    exists(select from enrollments e join classes c on c.id=e.class_id where (e.school_id,c.school_year_id)=(p_school,p_year)) or
    exists(select from public_documents d join document_serials n on n.id=d.document_serial_id
      where (d.school_id,n.school_year_id)=(p_school,p_year)) or
    exists(select from final_grades f join classes c on c.id=f.class_id
      where (f.school_id,c.school_year_id)=(p_school,p_year)) then
    return 'target_not_empty';
  end if;
  return 'ready';
end $$;

create function app.jisp_validate_rows(p_school uuid,p_year uuid,p_rows jsonb) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  return (
    with rows as materialized (
      select * from jsonb_to_recordset(p_rows) r(row integer,r jsonb)
    ), issues as (
      select row,'job_in_use' as code from rows where r->>'type'='pupil'
        and exists(select from student_identifiers where job=r->>'job')
      union all
      select row,'invalid_enrolment_period' from rows cross join school_years y
      where y.id=p_year and r->>'type'='enrolment' and (
        (r->>'from')::date not between y.starts_on and y.ends_on or
        (r->>'to')::date not between y.starts_on and y.ends_on or
        (r->>'status'='active') is distinct from (r->>'to' is null))
      union all
      select row,'class_conflict' from rows where r->>'type' in ('enrolment','class') and exists(
        select from classes c left join programs p on p.id=c.program_id
        where (c.school_id,c.school_year_id,c.label)=(p_school,p_year,r->>'class')
          and (c.grade_level<>(r->>'grade')::smallint or
            (p.code is not null and r->>'profile' is not null and p.code<>r->>'profile')))
      union all
      select row,'codebook_profile_unavailable' from rows where r->>'type' in ('enrolment','class')
        and r->>'profile' is not null and not exists(
          select from programs p join schools s on s.id=p_school and s.level=p.level
          where p.code=r->>'profile' and p.duration>=(r->>'grade')::smallint)
      union all
      select row,'unsupported_serial' from rows where r->>'type'='document'
        and (r->>'serial')::numeric>9223372036854775807
    )
    select coalesce(jsonb_agg(to_jsonb(i)),'[]') from (select * from issues order by row,code limit 200) i
  );
end $$;

create function app.jisp_write_register(p_school uuid,p_year uuid,p_digest text,p_year_label text,
  p_source uuid,p_lines text,p_bundle jsonb,p_rows jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
declare outcome text;
declare imported uuid;
declare errors jsonb;
declare pupil_map jsonb;
declare actor uuid:=app.current_user();
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(hashtextextended('jisp:'||p_school||':'||p_year,0));
  perform 1 from schools where id=p_school for update;
  outcome:=app.jisp_target(p_school,p_year,p_digest,p_year_label);
  if outcome<>'ready' then return jsonb_build_object('outcome',outcome); end if;

  -- Same JOB lock as ordinary enrolment. Sort locks before checking for collisions.
  perform pg_advisory_xact_lock(hashtextextended('enrol-job:'||job,0))
    from (select r->>'job' as job from jsonb_to_recordset(p_rows) t(r jsonb)
      where r->>'type'='pupil' order by r->>'job') pupils;
  errors:=app.jisp_validate_rows(p_school,p_year,p_rows);
  if jsonb_array_length(errors)>0 then return jsonb_build_object('outcome','invalid_rows','errors',errors); end if;
  insert into app.jisp_imports(school_id,school_year_id,source_school,digest,imported_by,materialized_at)
    values(p_school,p_year,p_source,p_digest,actor,statement_timestamp())
    on conflict (school_id,school_year_id) do update set materialized_at=excluded.materialized_at
    returning id into imported;
  insert into app.jisp_import_files(import_id,lines,bundle) values(imported,p_lines,p_bundle)
    on conflict(import_id) do update set bundle=excluded.bundle;

  insert into classes(school_id,school_year_id,label,grade_level,program_id)
    select distinct p_school,p_year,r->>'class',(r->>'grade')::smallint,p.id
    from jsonb_to_recordset(p_rows) t(r jsonb) left join programs p on p.code=r->>'profile'
    where r->>'type' in ('enrolment','class')
    on conflict (school_id,school_year_id,label) do update set program_id=excluded.program_id
    where classes.program_id is null and excluded.program_id is not null;
  select coalesce(jsonb_object_agg(r->>'id',gen_random_uuid()),'{}') into pupil_map
    from jsonb_to_recordset(p_rows) t(r jsonb) where r->>'type'='pupil';
  insert into students(id,school_id,first_name,last_name,program_id)
    select (pupil_map->>(r->>'id'))::uuid,p_school,r->>'firstName',r->>'lastName',null
    from jsonb_to_recordset(p_rows) t(r jsonb) where r->>'type'='pupil';
  insert into student_identifiers(student_id,job)
    select (pupil_map->>(r->>'id'))::uuid,r->>'job' from jsonb_to_recordset(p_rows) t(r jsonb) where r->>'type'='pupil';
  insert into enrollments(school_id,student_id,class_id,enrolled_on,left_on,roll_no,status,reason)
    select p_school,(pupil_map->>(r->>'pupil'))::uuid,c.id,(r->>'from')::date,(r->>'to')::date,
      (r->>'roll')::smallint,r->>'status',r->>'reason'
    from jsonb_to_recordset(p_rows) t(r jsonb) join classes c on (c.school_id,c.school_year_id,c.label)=(p_school,p_year,r->>'class')
    where r->>'type'='enrolment';

  update students s set program_id=c.program_id from (
    select distinct on (e.student_id) e.student_id,room.program_id from enrollments e join classes room on room.id=e.class_id
    where (e.school_id,room.school_year_id)=(p_school,p_year) order by e.student_id,e.enrolled_on desc
  ) c where c.student_id=s.id;

  insert into subjects(school_id,name,short_name,graded_numerically,codebook_code)
    select p_school,r->>'subject',r->>'subject',bool_or(r->>'value' is not null),max(r->>'subjectCode')
    from jsonb_to_recordset(p_rows) t(r jsonb) where r->>'type'='final' group by r->>'subject'
    on conflict (school_id,name) do update set codebook_code=coalesce(subjects.codebook_code,excluded.codebook_code);
  insert into class_council_sessions(school_id,class_id,term,held_on,status,closed_by,closed_at,jisp_import_id)
    select p_school,c.id,(r->>'term')::term_no,min((r->>'confirmedAt')::timestamptz at time zone 'Europe/Belgrade')::date,
      'closed',actor,min((r->>'confirmedAt')::timestamptz),imported
    from jsonb_to_recordset(p_rows) t(r jsonb) join classes c on (c.school_id,c.school_year_id,c.label)=(p_school,p_year,r->>'class')
    where r->>'type'='final' group by c.id,r->>'term';
  insert into final_grades(school_id,student_id,class_id,subject_id,term,council_session_id,
    proposed_value,proposed_descriptive,proposed_by,proposed_at,final_value,final_descriptive,confirmed_by,confirmed_at,jisp_import_id)
    select p_school,(pupil_map->>(r->>'pupil'))::uuid,c.id,s.id,cs.term,cs.id,
      (r->>'value')::smallint,r->>'description',actor,(r->>'confirmedAt')::timestamptz,
      (r->>'value')::smallint,r->>'description',actor,(r->>'confirmedAt')::timestamptz,imported
    from jsonb_to_recordset(p_rows) t(r jsonb) join classes c on (c.school_id,c.school_year_id,c.label)=(p_school,p_year,r->>'class')
    join class_council_sessions cs on (cs.class_id,cs.term,cs.jisp_import_id)=(c.id,(r->>'term')::term_no,imported)
    join subjects s on (s.school_id,s.name)=(p_school,r->>'subject') where r->>'type'='final';
  insert into app.jisp_document_metadata(import_id,id,student_id,metadata)
    select imported,(r->>'id')::uuid,(pupil_map->>(r->>'pupil'))::uuid,r
    from jsonb_to_recordset(p_rows) t(r jsonb) where r->>'type'='document';
  return jsonb_build_object('outcome','imported');
end $$;

create function app.audit_jisp_export(p_school uuid,p_year uuid,p_count integer,p_hash text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare event jsonb:=jsonb_build_object('year',p_year,'rows',p_count,'sha256',p_hash);
declare context jsonb:=app.request_context();
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  insert into app.audit_pending(stream_kind,stream_id,school_id,school_year_id,actor_id,session_id,device_id,
    table_name,action,payload,payload_hash)
  values('staff',p_school,p_school,
    case when to_regclass('public.audit_log_y'||replace(p_year::text,'-','')) is not null then p_year end,app.current_user(),(context->>4)::uuid,(context->>5)::uuid,
    'jisp_exports','insert',event,sha256(convert_to(event::text,'UTF8')));
end $$;

create function app.jisp_documents(p_school uuid,p_year uuid) returns table (
  id uuid,student_id uuid,name text,form_type text,serial_no text,issued_at timestamptz,status text
) language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select d.id,d.student_id,concat_ws(' ',s.first_name,s.last_name),d.metadata->>'form',d.metadata->>'serial',
    (d.metadata->>'issuedAt')::timestamptz,d.metadata->>'status'
  from app.jisp_document_metadata d join app.jisp_imports i on i.id=d.import_id
  join students s on s.id=d.student_id where (i.school_id,i.school_year_id)=(p_school,p_year)
    and (app.is_registrar(p_school) or app.has_role(p_school,'director','coordinator'))
  order by 6 desc,d.id limit 100
$$;
grant execute on function app.jisp_documents(uuid,uuid) to api_staff;

grant execute on function app.jisp_live_register(uuid,uuid),app.jisp_archive(uuid,uuid),
  app.jisp_validate_rows(uuid,uuid,jsonb),app.jisp_write_register(uuid,uuid,text,text,uuid,text,jsonb,jsonb),
  app.audit_jisp_export(uuid,uuid,integer,text) to api_staff;
commit;
