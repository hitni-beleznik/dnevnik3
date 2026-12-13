begin;
set local role migrator;

create function app.oversight_context() returns jsonb language sql stable security definer
set search_path=pg_catalog,public,app,pg_temp as $$
  select jsonb_build_object(
    'ministry',app.has_role(null,'ministry'),
    'regions',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'name',r.name) order by r.name)
      from regions r where app.can_read_region(r.id)),'[]'),
    'years',coalesce((select jsonb_agg(jsonb_build_object('id',y.id,'label',y.label,'current',y.is_current)
      order by y.starts_on desc) from school_years y
      where app.has_role(null,'ministry') or app.has_regional_office() or app.is_staff_anywhere()),'[]'))
$$;
grant execute on function app.oversight_context() to api_staff;

-- A private common query. Public entry points enforce the requested scope
-- and only return school or region totals, never the contributing rows.
create function app.oversight_counts(p_year uuid,p_term term_no,p_region uuid,p_level school_level,p_city text)
returns table (school uuid,region uuid,name text,level school_level,city text,
  pupils bigint,logged bigint,planned bigint,under_minimum bigint,unjustified bigint,
  closed bigint,classes bigint,pending_exams bigint,open_remarks bigint,absence_pupils bigint,exam_pupils bigint)
language plpgsql stable set search_path=pg_catalog,public,app,pg_temp
set plan_cache_mode=force_custom_plan set work_mem='24MB' as $$
#variable_conflict use_column
begin
  return query
  with bounds as (
    select case p_term when '1' then starts_on else term2_starts_on end as start_day,
      case p_term when '1' then term2_starts_on-1 else ends_on end as end_day
    from school_years where id=p_year
  ), scope as materialized (
    select s.* from schools s where (p_region is null or s.region_id=p_region)
      and (p_level is null or s.level=p_level) and (p_city is null or s.city=p_city)
  ), units as materialized (
    select c.* from classes c join scope s on s.id=c.school_id where c.school_year_id=p_year
  ), roster as (
    select e.class_id,e.school_id,e.student_id from units c join enrollments e on e.class_id=c.id
    cross join bounds b where e.enrolled_on<=b.end_day and coalesce(e.left_on,'infinity')>=b.start_day
  ), exceptions as materialized (
    select s.id as school_id,d.day,case when extract(isodow from d.day)<=5 then extract(isodow from d.day)::int end as regular,
      case when d.kind<>'holiday' then coalesce(d.follows_weekday,extract(isodow from d.day))::int end as actual
    from scope s
    join lateral (
      select distinct on (d.day) d.day,d.kind,d.follows_weekday
      from calendar_days d cross join bounds b
      where d.school_year_id=p_year and (d.school_id=s.id or d.school_id is null)
        and d.day between b.start_day and least(b.end_day,current_date)
      order by d.day,d.school_id nulls last
    ) d on true
    where (case when extract(isodow from d.day)<=5 then extract(isodow from d.day)::int end)
      is distinct from (case when d.kind<>'holiday' then coalesce(d.follows_weekday,extract(isodow from d.day))::int end)
  ), schedule as materialized (
    select c.school_id,t.weekday,greatest(b.start_day,t.valid_from) as starts,
      least(b.end_day,coalesce(t.valid_to,'infinity'),current_date) as ends
    from timetable_slots t join units c on c.id=t.class_id cross join bounds b
  ), planned_base as (
    select school_id,sum(greatest(0,1+(ends-first_day)/7)) as n
    from (
      select t.*,starts+mod(weekday-extract(isodow from starts)::int+7,7) as first_day
      from schedule t where weekday<=5
    ) first_slots where first_day<=ends group by school_id
  ), planned_adjustments as (
    select t.school_id,sum((e.actual is not distinct from t.weekday)::int
      -(e.regular is not distinct from t.weekday)::int) as n
    from schedule t join exceptions e on e.school_id=t.school_id and e.day between t.starts and t.ends
      and t.weekday in (e.regular,e.actual)
    group by t.school_id
  ), term_lessons as materialized (
    select l.id,l.school_id,l.is_block from lessons l join scope s on s.id=l.school_id cross join bounds b
    where l.school_year_id=p_year and l.deleted_at is null and l.lesson_date between b.start_day and least(b.end_day,current_date)
  ), lesson_totals as (
    select school_id,sum(1+is_block::int) as n from term_lessons group by school_id
  ), grade_tallies as (
    select g.class_id,g.subject_id,g.student_id,count(*) as n
    from grades g join scope s on s.id=g.school_id cross join bounds b
    where g.school_year_id=p_year and g.deleted_at is null and g.graded_on between b.start_day and least(b.end_day,current_date)
      and (s.corrected_grade_counts or not exists(select from grades n where n.school_year_id=p_year
        and n.corrects_grade_id=g.id and n.deleted_at is null))
    group by g.class_id,g.subject_id,g.student_id
  ), adopted_rules as materialized (
    select a.school_id,profile.code as profile,entry.grade,subject.name as subject,entry."minimumGrades" as minimum_grades
    from app.school_codebooks a join scope sch on sch.id=a.school_id join app.year_codebooks b on b.id=a.version_id
    cross join lateral jsonb_to_recordset(b.entries->'curricula')
      as entry(profile text,subject text,grade smallint,"minimumGrades" int)
    join lateral jsonb_to_recordset(b.entries->'subjects') as subject(code text,name text) on subject.code=entry.subject
    join programs profile on profile.code=entry.profile
    where a.year_id=p_year
  ), minimums as materialized (
    select distinct a.class_id,a.subject_id,a.group_id,
      coalesce(r.minimum_grades,case when sch.level<>'primary' and legacy.entries->>k.key ~ '^[1-9][0-9]?$'
        then (legacy.entries->>k.key)::int end,(defaults.entries->>k.key)::int) as required
    from teaching_assignments a join units c on c.id=a.class_id join subjects s on s.id=a.subject_id
    join scope sch on sch.id=a.school_id
    left join programs p on p.id=c.program_id
    left join adopted_rules r on (r.school_id,r.profile,r.grade,r.subject)=(a.school_id,p.code,c.grade_level,s.name)
    left join curriculum_items i on (i.school_id,i.program_id,i.grade_level,i.subject_id)=(a.school_id,c.program_id,c.grade_level,s.id)
    left join codebook_versions legacy on legacy.id=i.codebook_version_id
    join codebook_versions defaults on defaults.codebook='grade_minimum' and defaults.version='1'
    cross join lateral (select case when i.weekly_hours=1 then 'minimum_grades_one_hour' else 'minimum_grades_per_term' end as key) k
    where s.graded_numerically and (sch.level<>'primary' or c.grade_level<>1)
  ), pupil_status as (
    select r.school_id,r.student_id,bool_or(coalesce(g.n,0)<m.required) as needs_grades
    from roster r cross join bounds b
    left join minimums m on m.class_id=r.class_id
      and (m.group_id is null or exists(select from class_group_members gm
        where (gm.group_id,gm.student_id)=(m.group_id,r.student_id)
          and coalesce(gm.starts_on,'-infinity')<=b.end_day and coalesce(gm.ends_on,'infinity')>=b.start_day))
    left join grade_tallies g on (g.class_id,g.subject_id,g.student_id)=(r.class_id,m.subject_id,r.student_id)
    group by r.school_id,r.student_id
  ), population as (
    select school_id,count(*) as n,count(*) filter(where needs_grades) as low from pupil_status group by school_id
  ), absence_totals as (
    select l.school_id,count(*) as n,count(distinct a.student_id) as people
    from absences a join term_lessons l on l.id=a.lesson_id
    where a.school_year_id=p_year and a.deleted_at is null and a.status='unjustified'
    group by l.school_id
  ), term_progress as (
    select c.school_id,count(*) as n,count(cs.id) as done from units c
    left join lateral (select id from class_council_sessions cs where cs.class_id=c.id
      and cs.term=p_term and cs.status='closed' limit 1) cs on true group by c.school_id
  ), exams as (
    select p.school_id,count(*) as n,count(distinct e.student_id) as people
    from exam_periods p join scope s on s.id=p.school_id join app.exam_entries e on e.period_id=p.id
    cross join bounds b where p.school_year_id=p_year and p.status in ('planned','open')
      and p.starts_on between b.start_day and b.end_day
      and not exists(select from exam_results r where (r.period_id,r.student_id,r.subject_id)=(e.period_id,e.student_id,e.subject_id))
    group by p.school_id
  ), remarks as (
    select r.school_id,count(*) as n from inspection_remarks r join units c on c.id=r.class_id
    cross join bounds b where r.created_at::date between b.start_day and b.end_day
      and not exists(select from inspection_replies reply where reply.remark_id=r.id)
    group by r.school_id
  )
  select s.id,s.region_id,s.name,s.level,s.city,coalesce(pop.n,0),coalesce(l.n,0),coalesce(pl.n,0)+coalesce(adjust.n,0),
    coalesce(pop.low,0),coalesce(a.n,0),coalesce(t.done,0),coalesce(t.n,0),coalesce(e.n,0),coalesce(r.n,0),
    coalesce(a.people,0),coalesce(e.people,0)
  from scope s left join population pop on pop.school_id=s.id left join lesson_totals l on l.school_id=s.id
  left join planned_base pl on pl.school_id=s.id left join planned_adjustments adjust on adjust.school_id=s.id
  left join absence_totals a on a.school_id=s.id
  left join term_progress t on t.school_id=s.id left join exams e on e.school_id=s.id left join remarks r on r.school_id=s.id
  cross join bounds;
end $$;

create function app.regional_overview(p_region uuid,p_year uuid,p_term term_no,p_level school_level,p_city text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.can_read_region(p_region) then raise insufficient_privilege; end if;
  return (select coalesce(jsonb_agg(to_jsonb(c)-'school'-'region'-'absence_pupils'-'exam_pupils'
      || jsonb_build_object('id',c.school) order by c.name,c.school),'[]')
    from app.oversight_counts(p_year,p_term,p_region,p_level,p_city) c);
end $$;

create function app.regional_inspections(p_region uuid,p_year uuid,p_term term_no,p_school uuid)
returns table (id uuid,created_day date,replied boolean)
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.can_read_region(p_region)
    or not exists(select from schools s where (s.id,s.region_id)=(p_school,p_region)) then
    raise insufficient_privilege;
  end if;
  return query select r.id,r.created_at::date,exists(select from inspection_replies p where p.remark_id=r.id)
  from inspection_remarks r join classes c on c.id=r.class_id join school_years y on y.id=c.school_year_id
  where r.school_id=p_school and y.id=p_year and r.created_at::date between
    (case p_term when '1' then y.starts_on else y.term2_starts_on end) and
    (case p_term when '1' then y.term2_starts_on-1 else y.ends_on end)
  order by r.created_at desc,r.id;
end $$;

-- The national release has one partition (regions). For each measure, hide
-- its total whenever a regional cell is hidden. Region cells use the count
-- of contributing pupils for absences and exams, which can repeat per pupil.
create function app.national_overview(p_year uuid,p_term term_no) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.has_role(null,'ministry') then raise insufficient_privilege; end if;
  return (
    with counts as materialized (select * from app.oversight_counts(p_year,p_term,null,null,null)),
    cells as (
      select r.id,r.name,m.key,coalesce(sum(m.value),0) as value,
        -- A pupil can have enrolments in several schools after a transfer.
        -- At least one school must independently meet the support threshold.
        coalesce(max(m.support),0)<5 or coalesce(sum(m.value),0)<5 as hidden
      from regions r left join counts c on c.region=r.id
      cross join lateral (values
        ('pupils',c.pupils,c.pupils),('logged',c.logged,c.pupils),('planned',c.planned,c.pupils),
        ('under_minimum',c.under_minimum,c.under_minimum),('unjustified',c.unjustified,c.absence_pupils),
        ('closed',c.closed,c.pupils),('classes',c.classes,c.pupils),
        ('pending_exams',c.pending_exams,c.exam_pupils),('open_remarks',c.open_remarks,c.pupils)
      ) m(key,value,support)
      group by r.id,r.name,m.key
    ), per_region as (
      select id,name,jsonb_object_agg(key,case when not hidden then value end) as metrics from cells group by id,name
    ), national as (
      select key,case when not bool_or(hidden) then sum(value) end as value from cells group by key
    )
    select jsonb_build_object('regions',coalesce((select jsonb_agg(to_jsonb(r) order by name,id) from per_region r),'[]'),
      'total',coalesce((select jsonb_object_agg(key,value) from national),'{}'))
  );
end $$;

-- Prevent national releases through the legacy unsuppressed view.
revoke select on national_statistics from api_staff;
grant execute on function app.regional_overview(uuid,uuid,term_no,school_level,text),
  app.regional_inspections(uuid,uuid,term_no,uuid),app.national_overview(uuid,term_no) to api_staff;
commit;
