begin;
set local role migrator;

create table app.year_codebooks (
  id uuid primary key default gen_random_uuid(),
  year_id uuid not null references school_years(id),
  version text not null,
  entries jsonb not null check(jsonb_typeof(entries)='object'),
  published_at timestamptz not null default statement_timestamp(),
  published_by uuid not null references users(id),
  unique (year_id,version),
  unique (year_id,id)
);
create table app.school_codebooks (
  school_id uuid not null references schools(id),
  year_id uuid not null,
  version_id uuid not null,
  adopted_at timestamptz not null default statement_timestamp(),
  adopted_by uuid not null references users(id),
  primary key (school_id,year_id),
  foreign key (year_id,version_id) references app.year_codebooks(year_id,id)
);
alter table app.year_codebooks enable row level security;
alter table app.school_codebooks enable row level security;
create policy codebook_library on app.year_codebooks for select to api_staff
  using (app.has_role(null,'ministry') or app.is_staff_anywhere());
create policy school_codebook_read on app.school_codebooks for select to api_staff
  using (app.is_staff(school_id));
create policy codebook_years on school_years for select to api_staff using (app.has_role(null,'ministry'));
create policy ministry_calendar on calendar_days for select to api_staff
  using (school_id is null and app.has_role(null,'ministry'));
grant select (id,year_id,version,entries,published_at) on app.year_codebooks to api_staff;
grant select (school_id,year_id,version_id,adopted_at) on app.school_codebooks to api_staff;

create function app.publish_year_codebook(p_year uuid,p_version text,p_entries jsonb) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare result uuid;
begin
  if not app.has_role(null,'ministry') then raise insufficient_privilege; end if;
  select id into result from app.year_codebooks where (year_id,version,entries)=(p_year,p_version,p_entries);
  if found then return result; end if;
  if not exists(select from school_years where id=p_year and starts_on>current_date and locked_at is null for share) then
    raise check_violation using message='codebook_future_year_required';
  end if;
  insert into app.year_codebooks(year_id,version,entries,published_by)
  values(p_year,p_version,p_entries,app.current_user()) on conflict (year_id,version) do nothing returning id into result;
  if result is null then
    select id into result from app.year_codebooks where (year_id,version,entries)=(p_year,p_version,p_entries);
  end if;
  if result is null then raise unique_violation; end if;
  return result;
end $$;

create function app.adopt_year_codebook(p_school uuid,p_year uuid,p_version uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare result uuid;
begin
  if not app.has_role(p_school,'coordinator','director') then raise insufficient_privilege; end if;
  select version_id into result from app.school_codebooks where (school_id,year_id)=(p_school,p_year);
  if result=p_version then return result; end if;
  if not exists(select from school_years where id=p_year and starts_on>current_date and locked_at is null for share) then
    raise check_violation using message='codebook_future_year_required';
  end if;
  insert into app.school_codebooks(school_id,year_id,version_id,adopted_by)
  values(p_school,p_year,p_version,app.current_user()) on conflict do nothing;
  select version_id into result from app.school_codebooks where (school_id,year_id)=(p_school,p_year);
  if result<>p_version then raise unique_violation; end if;
  return result;
end $$;

-- Existing schools use their legacy curriculum when no snapshot is adopted.
-- The primary default also lives in the codebook, including the one-hour rule.
insert into codebook_versions(codebook,version,published_on,entries) values
  ('grade_minimum','1',date '2026-01-01','{"minimum_grades_per_term":4,"minimum_grades_one_hour":2}');

create function app.grade_requirement(p_school uuid,p_year uuid,p_program uuid,p_grade smallint,p_subject uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select jsonb_build_object('minimum',coalesce(current_rule.minimum,legacy.value,defaults.value),
    'verify',sch.level<>'primary' and coalesce(current_rule.minimum,legacy.value) is null)
  from schools sch join subjects s on (s.id,s.school_id)=(p_subject,p_school)
  left join programs p on p.id=p_program
  left join app.school_codebooks adoption on (adoption.school_id,adoption.year_id)=(p_school,p_year)
  left join app.year_codebooks snapshot on snapshot.id=adoption.version_id
  left join lateral (
    select (row->>'minimumGrades')::int as minimum from jsonb_array_elements(snapshot.entries->'curricula') row
    join lateral (select subject from jsonb_array_elements(snapshot.entries->'subjects') subject
      where subject->>'code'=row->>'subject' and subject->>'name'=s.name) subject on true
    where row->>'profile'=p.code and (row->>'grade')::int=p_grade limit 1
  ) current_rule on true
  left join curriculum_items i on (i.school_id,i.program_id,i.grade_level,i.subject_id)=(p_school,p_program,p_grade,p_subject)
  left join codebook_versions cb on cb.id=i.codebook_version_id
  left join codebook_versions d on d.codebook='grade_minimum' and d.version='1'
  cross join lateral (select case when i.weekly_hours=1 then 'minimum_grades_one_hour' else 'minimum_grades_per_term' end as key) k
  cross join lateral (select case when sch.level<>'primary' and cb.entries->>k.key ~ '^[1-9][0-9]?$'
    then (cb.entries->>k.key)::int end as value) legacy
  cross join lateral (select (d.entries->>k.key)::int as value) defaults
  where sch.id=p_school and (app.is_staff(p_school) or app.can_inspect_school(p_school) or app.has_role(null,'ministry')
    or session_user not in ('api_staff','api_parent','svc_sync','svc_auth','svc_jobs'))
$$;
create function app.subject_codebook(p_school uuid,p_year uuid) returns jsonb
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select coalesce((select c.entries->'subjects' from app.school_codebooks a join app.year_codebooks c on c.id=a.version_id
    where (a.school_id,a.year_id)=(p_school,p_year)),
    (select entries from codebook_versions where codebook='subjects' order by published_on desc,version desc limit 1),'[]')
$$;
grant execute on function app.subject_codebook(uuid,uuid) to api_staff;

grant execute on function app.grade_requirement(uuid,uuid,uuid,smallint,uuid),
  app.publish_year_codebook(uuid,text,jsonb),app.adopt_year_codebook(uuid,uuid,uuid) to api_staff;
commit;
