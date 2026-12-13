begin;
set local role migrator;

-- Imported records retain their provenance. The snapshot is protected by the
-- same school scope as the live register and cannot overwrite live entries.
create table app.jisp_imports (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  source_school uuid not null,
  digest text not null check(digest~'^[0-9a-f]{64}$'),
  imported_by uuid not null references users(id),
  imported_at timestamptz not null default now(),
  unique(school_id,school_year_id)
);
create table app.jisp_import_files (
  import_id uuid primary key references app.jisp_imports(id),
  lines text not null
);
alter table app.jisp_imports enable row level security;
alter table app.jisp_import_files enable row level security;
create trigger audit_jisp_import after insert on app.jisp_imports
  for each row execute function app.write_audit('jisp_imports');

create function app.jisp_target(p_school uuid,p_year uuid,p_digest text,p_year_label text)
returns text language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  if not exists(select from school_years where id=p_year and label=p_year_label) then return 'year_mismatch'; end if;
  if exists(select from app.jisp_imports where (school_id,school_year_id,digest)=(p_school,p_year,p_digest)) then
    return 'already_imported';
  end if;
  if exists(select from app.jisp_imports where (school_id,school_year_id)=(p_school,p_year)) or
    exists(select from enrollments e join classes c on c.id=e.class_id where (e.school_id,c.school_year_id)=(p_school,p_year)) or
    exists(select from public_documents d join document_serials n on n.id=d.document_serial_id
      where (d.school_id,n.school_year_id)=(p_school,p_year)) then
    return 'target_not_empty';
  end if;
  return 'ready';
end $$;

create function app.jisp_import(p_school uuid,p_year uuid,p_digest text,p_year_label text,p_source uuid,p_lines text)
returns text language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare outcome text;
declare imported uuid;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(hashtextextended('jisp:'||p_school||':'||p_year,0));
  -- Serialize the empty-register check with ordinary intake operations.
  perform 1 from schools where id=p_school for update;
  outcome:=app.jisp_target(p_school,p_year,p_digest,p_year_label);
  if outcome<>'ready' then return outcome; end if;
  insert into app.jisp_imports(school_id,school_year_id,source_school,digest,imported_by)
  values(p_school,p_year,p_source,p_digest,app.current_user()) returning id into imported;
  insert into app.jisp_import_files values(imported,p_lines);
  return 'imported';
end $$;

create function app.jisp_register(p_school uuid,p_year uuid)
returns table (year text,source uuid,archived text,records jsonb)
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  return query
  select y.label,coalesce(i.source_school,p_school),file.lines,
    case when file.lines is null then (
      with roster as materialized (
        select e.*,c.label,c.grade_level,s.first_name,s.last_name,job.job
        from enrollments e join classes c on c.id=e.class_id join students s on s.id=e.student_id
        left join student_identifiers job on job.student_id=e.student_id
        where (e.school_id,c.school_year_id)=(p_school,p_year)
      ), entries as (
        select 1 as kind,student_id::text as sorting,jsonb_build_object('type','pupil','id',student_id,
          'firstName',first_name,'lastName',last_name,'job',job) as item
        from (select distinct on (student_id) student_id,first_name,last_name,job from roster order by student_id) pupils
        union all
        select 2,r.id::text,jsonb_build_object('type','enrolment','pupil',r.student_id,'class',r.label,
          'grade',r.grade_level,'from',r.enrolled_on,'to',r.left_on,'roll',r.roll_no,'status',r.status,'reason',r.reason)
        from roster r
        union all
        select 3,f.id::text,jsonb_build_object('type','final','pupil',f.student_id,'class',c.label,'subject',s.name,
          'term',f.term,'value',f.final_value,'description',f.final_descriptive,'confirmedAt',f.confirmed_at)
        from app.effective_finals f join classes c on c.id=f.class_id join subjects s on s.id=f.subject_id
        where (f.school_id,c.school_year_id)=(p_school,p_year)
        union all
        select 4,d.id::text,jsonb_build_object('type','document','id',d.id,'pupil',d.student_id,
          'form',n.form_type,'serial',n.serial_no::text,'issuedAt',d.issued_at,'status',d.status,
          'duplicateOf',a.duplicate_of,'cancels',d.cancels_id)
        from public_documents d join document_serials n on n.id=d.document_serial_id
        left join app.document_artifacts a on a.id=d.id
        where (d.school_id,n.school_year_id)=(p_school,p_year)
      )
      select coalesce(jsonb_agg(item order by kind,sorting),'[]') from entries
    ) end
  from school_years y left join app.jisp_imports i on (i.school_id,i.school_year_id)=(p_school,y.id)
  left join app.jisp_import_files file on file.import_id=i.id where y.id=p_year;
end $$;

grant execute on function app.jisp_register(uuid,uuid),app.jisp_target(uuid,uuid,text,text),
  app.jisp_import(uuid,uuid,text,text,uuid,text) to api_staff;
commit;
