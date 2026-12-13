begin;
set local role migrator;

insert into programs(code,name,level,duration) values ('OSN','Основна школа','primary',8)
on conflict (code) do nothing;
insert into programs(code,name,level,duration)
select distinct on (p.code) p.code,p.name,p.level,p.duration from app.year_codebooks b
cross join lateral jsonb_to_recordset(b.entries->'profiles') p(code text,name text,level school_level,duration smallint)
order by p.code,b.published_at desc,b.id on conflict (code) do nothing;
alter table subjects add column codebook_code text;
grant select(codebook_code),insert(codebook_code),update(codebook_code) on subjects to api_staff;

create function app.class_program(p_school uuid,p_year uuid,p_grade smallint,p_profile text)
returns uuid language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare result uuid;
declare school_kind school_level;
begin
  if not (app.has_role(p_school,'coordinator','director','secretary')
    or session_user not in ('api_staff','api_parent','svc_sync','svc_auth','svc_jobs')) then
    raise insufficient_privilege;
  end if;
  select level into school_kind from schools where id=p_school;
  select p.id into result from programs p
  where p.code=coalesce(p_profile,case when school_kind='primary' then 'OSN' end)
    and p.level=school_kind and (p_profile is not null or p_grade<=p.duration)
    and (p_profile is null or p_profile='OSN' or exists(
      select from app.school_codebooks a join app.year_codebooks b on b.id=a.version_id
      cross join lateral jsonb_to_recordset(b.entries->'profiles') c(code text,duration smallint,level school_level)
      where (a.school_id,a.year_id,c.code,c.level)=(p_school,p_year,p.code,school_kind) and p_grade<=c.duration
    ));
  if p_profile is not null and result is null then raise check_violation using message='codebook_profile_unavailable'; end if;
  return result;
end $$;
grant execute on function app.class_program(uuid,uuid,smallint,text) to api_staff;

create function app.default_primary_program() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if new.program_id is null and exists(select from schools where id=new.school_id and level='primary') then
    select id into new.program_id from programs where code='OSN';
  end if;
  return new;
end $$;
create trigger default_primary_program before insert on classes
for each row execute function app.default_primary_program();

update classes c set program_id=(select id from programs where code='OSN')
where c.program_id is null and exists(select from schools where id=c.school_id and level='primary');

create or replace function app.publish_year_codebook(p_year uuid,p_version text,p_entries jsonb) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare result uuid;
begin
  if not app.has_role(null,'ministry') then raise insufficient_privilege; end if;
  select id into result from app.year_codebooks where (year_id,version,entries)=(p_year,p_version,p_entries);
  if found then return result; end if;
  if not exists(select from school_years where id=p_year and starts_on>current_date and locked_at is null for share) then
    raise check_violation using message=case when exists(select from school_years where id=p_year)
      then 'codebook_year_begun' else 'codebook_wrong_year' end;
  end if;
  insert into app.year_codebooks(year_id,version,entries,published_by)
  values(p_year,p_version,p_entries,app.current_user()) on conflict (year_id,version) do nothing returning id into result;
  if result is null then
    select id into result from app.year_codebooks where (year_id,version,entries)=(p_year,p_version,p_entries);
  end if;
  if result is null then raise check_violation using message='codebook_label_taken'; end if;
  insert into programs(code,name,level,duration)
  select p.code,p.name,p.level,p.duration from jsonb_to_recordset(p_entries->'profiles')
    p(code text,name text,level school_level,duration smallint)
  on conflict (code) do nothing;
  return result;
end $$;

create or replace function app.adopt_year_codebook(p_school uuid,p_year uuid,p_version uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare previous uuid;
declare starts date;
declare event jsonb;
declare context jsonb:=app.request_context();
begin
  if not app.has_role(p_school,'coordinator','director') then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(hashtextextended('codebook:'||p_school||':'||p_year,0));
  select starts_on into starts from school_years where id=p_year for share;
  if not exists(select from app.year_codebooks where (year_id,id)=(p_year,p_version)) then
    raise check_violation using message='codebook_wrong_year';
  end if;
  select version_id into previous from app.school_codebooks where (school_id,year_id)=(p_school,p_year);
  if previous=p_version then return p_version; end if;
  if previous is not null and starts<=current_date then
    raise check_violation using message='codebook_year_begun';
  end if;
  insert into app.school_codebooks(school_id,year_id,version_id,adopted_by)
  values(p_school,p_year,p_version,app.current_user())
  on conflict (school_id,year_id) do update set version_id=excluded.version_id,
    adopted_by=excluded.adopted_by,adopted_at=statement_timestamp();
  event:=jsonb_build_object('event','codebook_adopted','year',p_year,'previous',previous,'version',p_version);
  insert into app.audit_pending(stream_kind,stream_id,school_id,school_year_id,actor_id,session_id,device_id,
    table_name,row_id,action,payload,payload_hash)
  values('staff',p_school,p_school,null,app.current_user(),(context->>4)::uuid,(context->>5)::uuid,
    'school_codebooks',p_version,case when previous is null then 'insert' else 'update' end,
    event,sha256(convert_to(event::text,'UTF8')));
  return p_version;
end $$;

create function app.grade_requirement_data(p_school uuid,p_year uuid,p_program uuid,p_grade smallint,p_subject uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select jsonb_build_object('minimum',coalesce(current_rule.minimum,case when current_rule.hours is not null then defaults.value end,legacy.value,defaults.value),
    'verify',sch.level<>'primary' and current_rule.hours is null and legacy.value is null)
  from schools sch join subjects s on (s.id,s.school_id)=(p_subject,p_school)
  left join programs p on p.id=p_program
  left join app.school_codebooks adoption on (adoption.school_id,adoption.year_id)=(p_school,p_year)
  left join app.year_codebooks snapshot on snapshot.id=adoption.version_id
  left join lateral (
    select (row->>'minimumGrades')::int as minimum,(row->>'weeklyHours')::numeric as hours from jsonb_array_elements(snapshot.entries->'curricula') row
    join lateral (select subject from jsonb_array_elements(snapshot.entries->'subjects') subject
      where subject->>'code'=row->>'subject' and (subject->>'code'=s.codebook_code or s.codebook_code is null
        and (subject->>'name'=s.name or subject->>'code'=s.short_name))) subject on true
    where (row->>'grade')::int=p_grade and row->>'profile'=coalesce(
      case when p.code is distinct from 'OSN' then p.code end,
      (select profile->>'code' from jsonb_array_elements(snapshot.entries->'profiles') profile
       where profile->>'code'='OSN' and profile->>'level'='primary' and sch.level='primary'),
      (select min(profile->>'code') from jsonb_array_elements(snapshot.entries->'profiles') profile
       where profile->>'level'='primary' and p_grade<=(profile->>'duration')::smallint
       having count(*)=1 and sch.level='primary'),
      p.code)
    limit 1
  ) current_rule on true
  left join curriculum_items i on (i.school_id,i.program_id,i.grade_level,i.subject_id)=(p_school,p_program,p_grade,p_subject)
  left join codebook_versions cb on cb.id=i.codebook_version_id
  left join codebook_versions d on d.codebook='grade_minimum' and d.version='1'
  cross join lateral (select case when coalesce(current_rule.hours,i.weekly_hours)=1 then 'minimum_grades_one_hour' else 'minimum_grades_per_term' end as key) k
  cross join lateral (select case when sch.level<>'primary' and cb.entries->>k.key ~ '^[1-9][0-9]?$'
    then (cb.entries->>k.key)::int end as value) legacy
  cross join lateral (select (d.entries->>k.key)::int as value) defaults
  where sch.id=p_school
$$;

create or replace function app.grade_requirement(p_school uuid,p_year uuid,p_program uuid,p_grade smallint,p_subject uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select app.grade_requirement_data(p_school,p_year,p_program,p_grade,p_subject)
  where app.is_staff(p_school) or app.can_inspect_school(p_school) or app.has_role(null,'ministry')
    or session_user not in ('api_staff','api_parent','svc_sync','svc_auth','svc_jobs')
$$;
commit;
