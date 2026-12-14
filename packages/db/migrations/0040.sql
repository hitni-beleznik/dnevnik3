begin;
set local role migrator;

-- A NULL class denotes a school-wide change. A NULL day denotes a
-- configuration change; a dated change only rereads that day's source rows.
alter table app.oversight_dirty add column class_id uuid, add column day date,
  add column source text, add column rescan boolean not null default false;
create table app.oversight_clock (
  singleton boolean primary key default true check(singleton),
  day date not null
);
insert into app.oversight_clock(day) values(current_date);
alter table app.oversight_clock enable row level security;
create table app.oversight_class_days (
  year_id uuid not null references school_years on delete cascade,
  class_id uuid not null references classes on delete cascade,
  day date not null,
  logged bigint not null,
  unjustified bigint not null,
  absent uuid[],
  grades jsonb not null,
  primary key(year_id,class_id,day)
);
create table app.oversight_classes (
  year_id uuid not null references school_years on delete cascade,
  school_id uuid not null references schools on delete cascade,
  class_id uuid not null references classes on delete cascade,
  term term_no not null,
  logged bigint not null, planned bigint not null, unjustified bigint not null,
  closed bigint not null, open_remarks bigint not null,
  pupils uuid[], low uuid[], absent uuid[],
  primary key(year_id,school_id,term,class_id)
);
create table app.oversight_people (
  year_id uuid not null references school_years on delete cascade,
  region_id uuid not null references regions on delete cascade,
  term term_no not null,
  metric text not null,
  pupil uuid not null,
  schools int not null check(schools>=0),
  primary key(year_id,region_id,term,metric,pupil)
);
alter table app.oversight_class_days enable row level security;
alter table app.oversight_classes enable row level security;
alter table app.oversight_people enable row level security;

-- Rebuild the derived state on upgrade. Retain one publication snapshot
-- per school and term, so daily refreshes do not retain old pupil lists.
truncate app.school_oversight_daily, app.region_oversight, app.oversight_dirty, app.oversight_region_dirty;
alter table app.school_oversight_daily drop constraint school_oversight_daily_pkey,
  drop constraint school_oversight_daily_school_id_fkey,
  add primary key(year_id,term,school_id),
  add column region_id uuid not null references regions on delete cascade,
  add column refreshed_at timestamptz not null;
alter table app.region_oversight add column refreshed_at timestamptz not null default now();
create index oversight_school_region on app.school_oversight_daily(region_id,year_id,term,refreshed_at);

create index oversight_zero_references on app.oversight_people(year_id,region_id,term) where schools=0;
create index oversight_grade_days on grades(class_id,graded_on) where deleted_at is null;
create index oversight_absence_days on absences(lesson_id) where deleted_at is null and status='unjustified';

create or replace function app.mark_oversight_dirty() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare source text;
declare query text;
begin
  if tg_table_name='schools' and tg_op='UPDATE' then
    -- Source classes are visible even when the worker is still publishing
    -- their first snapshot. Queue the new region in that case as well.
    insert into app.oversight_dirty(school_id,year_id,rescan)
      select changed.id,y.year_id,(prior.corrected_grade_counts is distinct from changed.corrected_grade_counts)
      from removed prior join added changed using(id)
      cross join lateral (
        select school_year_id as year_id from classes where school_id=changed.id
        union
        select year_id from app.school_oversight_daily where school_id=changed.id
      ) y
      where (prior.region_id,prior.level,prior.corrected_grade_counts)
        is distinct from (changed.region_id,changed.level,changed.corrected_grade_counts);
    return null;
  elsif tg_table_name='schools' and tg_op='DELETE' then
    insert into app.oversight_dirty(school_id,year_id)
      select prior.id,y.year_id from removed prior cross join lateral (
        select year_id from app.oversight_dirty where school_id=prior.id
        union select year_id from app.school_oversight_daily where school_id=prior.id
      ) y;
    return null;
  end if;
  foreach source in array (case tg_op when 'INSERT' then array['added'] when 'DELETE' then array['removed']
    else array['added','removed'] end)
  loop
    query := case tg_table_name
      when 'grades' then 'select school_id,school_year_id,class_id,graded_on from '||source||
        ' union all select g.school_id,g.school_year_id,g.class_id,g.graded_on from '||source||
        ' t join grades g on (g.school_year_id,g.id)=(t.school_year_id,t.corrects_grade_id)'
      when 'lessons' then 'select school_id,school_year_id,class_id,lesson_date from '||source
      when 'absences' then 'select l.school_id,l.school_year_id,l.class_id,l.lesson_date from '||source||
        ' t join lessons l on (l.school_year_id,l.id)=(t.school_year_id,t.lesson_id)'
      else case tg_argv[0]
        when 'year' then 'select school_id,school_year_id,'||
          case when tg_table_name='classes' then 'id' else 'null::uuid' end||',null::date from '||source
        when 'adoption' then 'select school_id,year_id,null::uuid,null::date from '||source
        when 'class' then 'select t.school_id,c.school_year_id,c.id,null::date from '||source||' t join classes c on c.id=t.class_id'
        when 'period' then 'select t.school_id,p.school_year_id,null::uuid,null::date from '||source||' t join exam_periods p on p.id=t.period_id'
        when 'reply' then 'select t.school_id,c.school_year_id,c.id,null::date from '||source||' t join inspection_remarks r on r.id=t.remark_id join classes c on c.id=r.class_id'
        when 'group' then 'select t.school_id,c.school_year_id,c.id,null::date from '||source||' t join class_groups g on g.id=t.group_id join classes c on c.id=g.class_id'
        when 'school' then 'select t.id,c.school_year_id,null::uuid,null::date from '||source||' t join classes c on c.school_id=t.id'
        when 'calendar' then 'select s.id,t.school_year_id,null::uuid,t.day from '||source||' t join schools s on t.school_id is null or s.id=t.school_id'
        when 'subject' then 'select t.school_id,c.school_year_id,null::uuid,null::date from '||source||' t join classes c on c.school_id=t.school_id'
      end
    end;
    execute 'insert into app.oversight_dirty(school_id,year_id,class_id,day,source) select distinct q.*,$1 from ('||query||') q'
      using tg_table_name;
  end loop;
  return null;
end $$;

-- The old region is stored on the published school row and is removed by
-- the same transaction that adds the school's contribution to its new region.
drop trigger oversight_move_region on schools;
drop function app.mark_previous_oversight_region();
drop table app.oversight_region_dirty;

-- An ordinary edit refreshes either marks or attendance for its date. The
-- other contribution to the cached class day stays intact.
create function app.refresh_oversight_days(p_school uuid,p_year uuid,p_class uuid,p_days date[],p_facts text default null)
returns void language plpgsql set search_path=pg_catalog,public,app,pg_temp set plan_cache_mode=force_custom_plan as $$
begin
  if p_facts is null then
    delete from app.oversight_class_days where (year_id,class_id)=(p_year,p_class);
  end if;
  insert into app.oversight_class_days as cached
  with hours as materialized (
    select id,lesson_date,is_block from lessons
    where (school_id,school_year_id,class_id)=(p_school,p_year,p_class)
      and deleted_at is null and p_facts is distinct from 'grades' and (p_days is null or lesson_date=any(p_days))
  ), logged as (
    select lesson_date as day,sum(1+is_block::int) as n from hours group by 1
  ), absent as (
    select l.lesson_date as day,count(*) as n,array_agg(distinct a.student_id) as ids
    from hours l join absences a on (a.school_year_id,a.lesson_id)=(p_year,l.id)
    where a.school_id=p_school and a.deleted_at is null and a.status='unjustified'
    group by 1
  ), grade_counts as (
    select graded_on as day,student_id,subject_id,count(*) as n from grades g
    where (g.school_id,g.school_year_id,g.class_id)=(p_school,p_year,p_class)
      and g.deleted_at is null and p_facts is distinct from 'attendance' and (p_days is null or graded_on=any(p_days))
      and ((select corrected_grade_counts from schools where id=p_school)
        or not exists(select from grades n where n.school_year_id=p_year and n.corrects_grade_id=g.id and n.deleted_at is null))
    group by 1,2,3
  ), grade_days as (
    select day,jsonb_agg(jsonb_build_array(student_id,subject_id,n)) as counts from grade_counts group by day
  )
  select p_year,p_class,day,coalesce(l.n,0),coalesce(a.n,0),a.ids,coalesce(g.counts,'[]')
  from logged l full join absent a using(day) full join grade_days g using(day)
    full join unnest(p_days) affected(day) using(day)
  on conflict(year_id,class_id,day) do update set
    logged=case when p_facts='grades' then cached.logged else excluded.logged end,
    unjustified=case when p_facts='grades' then cached.unjustified else excluded.unjustified end,
    absent=case when p_facts='grades' then cached.absent else excluded.absent end,
    grades=case when p_facts='attendance' then cached.grades else excluded.grades end;
end $$;

create function app.calculate_class_oversight(p_school uuid,p_year uuid,p_class uuid,p_term term_no)
returns setof app.oversight_classes language plpgsql stable
set search_path=pg_catalog,public,app,pg_temp set plan_cache_mode=force_custom_plan as $$
begin
  return query
  with bounds as (
    select case p_term when '1' then starts_on else term2_starts_on end as start_day,
      case p_term when '1' then term2_starts_on-1 else ends_on end as end_day
    from school_years where id=p_year
  ), scope as materialized (
    select s.* from schools s where s.id=p_school
  ), units as materialized (
    select c.* from classes c join scope s on s.id=c.school_id where c.school_year_id=p_year and c.id=p_class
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
  ), days as materialized (
    select d.* from app.oversight_class_days d cross join bounds b
    where (d.year_id,d.class_id)=(p_year,p_class) and d.day between b.start_day and least(b.end_day,current_date)
  ), lesson_totals as (
    select p_school as school_id,sum(logged)::bigint as n,sum(unjustified)::bigint as unjustified from days
  ), grade_tallies as (
    select p_class as class_id,(g->>1)::uuid as subject_id,(g->>0)::uuid as student_id,sum((g->>2)::bigint) as n
    from days cross join lateral jsonb_array_elements(grades) g group by 2,3
  ), minimums as materialized (
    select a.class_id,a.subject_id,a.group_id,
      (app.grade_requirement_data(a.school_id,p_year,c.program_id,c.grade_level,s.id)->>'minimum')::int as required
    from teaching_assignments a join units c on c.id=a.class_id join subjects s on s.id=a.subject_id
    join scope sch on sch.id=a.school_id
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
    select school_id,array_agg(student_id order by student_id) as ids,
      array_agg(student_id order by student_id) filter(where needs_grades) as low_ids from pupil_status group by school_id
  ), absence_totals as (
    select p_school as school_id,array_agg(distinct pupil order by pupil) as ids
    from days cross join lateral unnest(absent) pupil
  ), term_progress as (
    select c.school_id,count(*) as n,count(cs.id) as done from units c
    left join lateral (select id from class_council_sessions cs where cs.class_id=c.id
      and cs.term=p_term and cs.status='closed' limit 1) cs on true group by c.school_id
  ), remarks as (
    select r.school_id,count(*) as n from inspection_remarks r join units c on c.id=r.class_id
    cross join bounds b where r.created_at::date between b.start_day and b.end_day
      and not exists(select from inspection_replies reply where reply.remark_id=r.id)
    group by r.school_id
  )
  select p_year,p_school,p_class,p_term,coalesce(l.n,0),coalesce(pl.n,0)+coalesce(adjust.n,0),
    coalesce(l.unjustified,0),coalesce(t.done,0),coalesce(r.n,0),pop.ids,pop.low_ids,a.ids
  from units c left join population pop using(school_id) left join lesson_totals l using(school_id)
  left join planned_base pl using(school_id) left join planned_adjustments adjust using(school_id)
  left join absence_totals a using(school_id) left join term_progress t using(school_id) left join remarks r using(school_id);
end $$;

create function app.oversight_school_snapshot(p_school uuid,p_year uuid,p_term term_no)
returns app.school_oversight_daily language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  with part as materialized (
    select * from app.oversight_classes where (year_id,school_id,term)=(p_year,p_school,p_term)
  ), counts as (
    select sum(logged)::bigint logged,sum(planned)::bigint planned,sum(unjustified)::bigint unjustified,
      sum(closed)::bigint closed,count(*) classes,sum(open_remarks)::bigint open_remarks from part
  ), roster as (
    select array(select distinct pupil from part cross join lateral unnest(pupils) pupil order by pupil) pupils,
      array(select distinct pupil from part cross join lateral unnest(low) pupil order by pupil) low,
      array(select distinct pupil from part cross join lateral unnest(absent) pupil order by pupil) absent
  ), exams as (
    select count(*) n,array_agg(distinct e.student_id order by e.student_id) ids
    from exam_periods p join app.exam_entries e on e.period_id=p.id
    join school_years y on y.id=p.school_year_id
    where (p.school_id,p.school_year_id)=(p_school,p_year) and p.status in ('planned','open')
      and (case when p.starts_on<y.term2_starts_on then '1' else '2' end)=p_term::text
      and p.starts_on between y.starts_on and y.ends_on
      and not exists(select from exam_results r where (r.period_id,r.student_id,r.subject_id)=(e.period_id,e.student_id,e.subject_id))
  )
  select p_school,p_year,p_term,current_date,cardinality(r.pupils)::bigint,coalesce(c.logged,0),coalesce(c.planned,0),
    cardinality(r.low)::bigint,coalesce(c.unjustified,0),coalesce(c.closed,0),c.classes,e.n,coalesce(c.open_remarks,0),
    r.pupils,r.low,r.absent,e.ids,s.region_id,statement_timestamp()
  from schools s cross join counts c cross join roster r cross join exams e where s.id=p_school
$$;

-- Only changed memberships touch the regional distinct counters. Updating the
-- reference counts also handles a pupil present at two schools in the term.
create function app.apply_oversight_delta(before_row app.school_oversight_daily,after_row app.school_oversight_daily)
returns void language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare target app.school_oversight_daily;
declare totals jsonb;
declare updated timestamptz;
begin
  target:=case when after_row.school_id is null then before_row else after_row end;
  with membership_changes as (
    select * from (values
      ('pupils',before_row.pupil_ids,after_row.pupil_ids),('under_minimum',before_row.low_ids,after_row.low_ids),
      ('absence_pupils',before_row.absence_ids,after_row.absence_ids),('exam_pupils',before_row.exam_ids,after_row.exam_ids)
    ) m(metric,previous,current_ids)
    where previous is distinct from current_ids
  ), changes as (
    select metric,pupil,1 as delta from membership_changes cross join lateral unnest(current_ids) pupil
    union all
    select metric,pupil,-1 from membership_changes cross join lateral unnest(previous) pupil
  ), net as (
    select metric,pupil,sum(delta)::int delta from changes group by 1,2 having sum(delta)<>0
  ), adjusted as (
    insert into app.oversight_people as p
    select target.year_id,target.region_id,target.term,n.metric,n.pupil,coalesce(old.schools,0)+n.delta
    from net n left join lateral (
      select p.schools from app.oversight_people p
      where (p.year_id,p.region_id,p.term,p.metric,p.pupil)=(target.year_id,target.region_id,target.term,n.metric,n.pupil)
      limit 1
    ) old on true
    on conflict (year_id,region_id,term,metric,pupil) do update set schools=excluded.schools
    returning metric,pupil,schools
  ), distinct_delta as (
    select a.metric,sum(case when a.schools=0 then -1 when a.schools=n.delta then 1 else 0 end) as delta
    from adjusted a join net n using(metric,pupil) group by a.metric
  )
  select coalesce(jsonb_object_agg(metric,delta),'{}') into totals from distinct_delta;

  delete from app.oversight_people where (year_id,region_id,term)=(target.year_id,target.region_id,target.term) and schools=0;
  totals:=totals||jsonb_build_object(
    'logged',coalesce(after_row.logged,0)-coalesce(before_row.logged,0),
    'planned',coalesce(after_row.planned,0)-coalesce(before_row.planned,0),
    'unjustified',coalesce(after_row.unjustified,0)-coalesce(before_row.unjustified,0),
    'closed',coalesce(after_row.closed,0)-coalesce(before_row.closed,0),
    'classes',coalesce(after_row.classes,0)-coalesce(before_row.classes,0),
    'pending_exams',coalesce(after_row.pending_exams,0)-coalesce(before_row.pending_exams,0),
    'open_remarks',coalesce(after_row.open_remarks,0)-coalesce(before_row.open_remarks,0));
  select min(refreshed_at) into updated from app.school_oversight_daily
    where (region_id,year_id,term)=(target.region_id,target.year_id,target.term) and classes>0;
  insert into app.region_oversight as r (region_id,year_id,term,metrics,refreshed_at)
  values(target.region_id,target.year_id,target.term,totals,coalesce(updated,statement_timestamp()))
  on conflict (year_id,term,region_id) do update set refreshed_at=excluded.refreshed_at,
    metrics=(select jsonb_object_agg(k,coalesce((r.metrics->>k)::bigint,0)+coalesce((totals->>k)::bigint,0))
      from jsonb_object_keys(r.metrics||totals) k);
end $$;

create or replace function app.refresh_oversight(p_limit int default 24) returns integer
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
declare scope record;
declare part record;
declare half term_no;
declare previous app.school_oversight_daily;
declare next_row app.school_oversight_daily;
declare changed int:=0;
declare terms term_no[];
begin
  if not pg_try_advisory_xact_lock(hashtextextended('oversight-refresh',0)) then return 0; end if;
  -- The date sweep is independent of ordinary class-day invalidations.
  update app.oversight_clock set day=current_date where day<>current_date;
  if found then
    insert into app.oversight_dirty(school_id,year_id,day)
      select c.school_id,c.school_year_id,current_date from classes c join school_years y on y.id=c.school_year_id
      where current_date between y.starts_on and y.ends_on
        and not exists(select from app.school_oversight_daily d where (d.year_id,d.term,d.school_id,d.day)=
          (y.id,case when current_date<y.term2_starts_on then '1'::term_no else '2'::term_no end,c.school_id,current_date))
      group by c.school_id,c.school_year_id;
  end if;

  -- Both the scope and the acknowledged revisions come from one snapshot.
  -- Writes committed during processing are left for the next refresh.
  for scope in
    select school_id,year_id,array_agg(revision) revisions,bool_or(day is null) full_term,
      array_agg(distinct day) filter(where day is not null) days
    from app.oversight_dirty group by school_id,year_id order by min(revision) limit p_limit
  loop
    if not exists(select from schools where id=scope.school_id)
      or not exists(select from school_years where id=scope.year_id) then
      for previous in delete from app.school_oversight_daily
        where (school_id,year_id)=(scope.school_id,scope.year_id) returning * loop
        perform app.apply_oversight_delta(previous,null);
      end loop;
      delete from app.oversight_dirty where revision=any(scope.revisions);
      continue;
    end if;
    select case when scope.full_term or not exists(select from app.school_oversight_daily
      where (year_id,school_id)=(scope.year_id,scope.school_id)) then array['1','2']::term_no[]
      else array(select distinct case when d<y.term2_starts_on then '1'::term_no else '2'::term_no end
        from unnest(scope.days) d) end into terms
    from school_years y where y.id=scope.year_id;

    -- Drop the contribution of classes moved out of this scope.
    delete from app.oversight_classes m where (m.year_id,m.school_id)=(scope.year_id,scope.school_id)
      and not exists(select from classes c where (c.id,c.school_id,c.school_year_id)=(m.class_id,m.school_id,m.year_id));
    for part in
      select c.id,
        not exists(select from app.oversight_classes k
          where (k.year_id,k.school_id,k.term,k.class_id)=(scope.year_id,scope.school_id,'1',c.id)) as initial,
        bool_or(q.rescan) as rebuild,
        array_agg(distinct q.day) filter(where q.source='grades') as grade_days,
        array_agg(distinct q.day) filter(where q.source in ('lessons','absences')) as attendance_days
      from app.oversight_dirty q join classes c on (c.school_id,c.school_year_id)=(q.school_id,q.year_id)
        and (q.class_id is null or c.id=q.class_id)
      where q.revision=any(scope.revisions) group by c.id
    loop
      if part.initial or part.rebuild then
        perform app.refresh_oversight_days(scope.school_id,scope.year_id,part.id,null);
      else
        if part.grade_days is not null then
          perform app.refresh_oversight_days(scope.school_id,scope.year_id,part.id,part.grade_days,'grades');
        end if;
        if part.attendance_days is not null then
          perform app.refresh_oversight_days(scope.school_id,scope.year_id,part.id,part.attendance_days,'attendance');
        end if;
      end if;
      foreach half in array terms loop
        delete from app.oversight_classes where (year_id,school_id,term,class_id)=(scope.year_id,scope.school_id,half,part.id);
        insert into app.oversight_classes select * from app.calculate_class_oversight(scope.school_id,scope.year_id,part.id,half);
      end loop;
    end loop;

    foreach half in array terms loop
      select * into previous from app.school_oversight_daily where (year_id,term,school_id)=(scope.year_id,half,scope.school_id);
      next_row:=app.oversight_school_snapshot(scope.school_id,scope.year_id,half);
      delete from app.school_oversight_daily where (year_id,term,school_id)=(scope.year_id,half,scope.school_id);
      insert into app.school_oversight_daily select next_row.*;
      if previous.region_id<>next_row.region_id then
        perform app.apply_oversight_delta(previous,null);
        previous:=null;
      end if;
      perform app.apply_oversight_delta(previous,next_row);
    end loop;
    delete from app.oversight_dirty where revision=any(scope.revisions);
    changed:=changed+1;
  end loop;
  return changed;
end $$;

insert into app.oversight_dirty(school_id,year_id) select distinct school_id,school_year_id from classes;

revoke all on function app.refresh_oversight_days(uuid,uuid,uuid,date[],text),
  app.calculate_class_oversight(uuid,uuid,uuid,term_no),app.oversight_school_snapshot(uuid,uuid,term_no),
  app.apply_oversight_delta(app.school_oversight_daily,app.school_oversight_daily) from public;
commit;
