begin;
set local role migrator;

-- Recompute changed schools only. Each daily row is a term-to-date snapshot.
create table app.oversight_dirty (
  school_id uuid not null,
  year_id uuid not null,
  revision bigint generated always as identity primary key
);
create index oversight_dirty_scope on app.oversight_dirty(school_id,year_id,revision);
create table app.school_oversight_daily (
  school_id uuid not null references schools(id) on delete cascade,
  year_id uuid not null references school_years(id) on delete cascade,
  term term_no not null,
  day date not null,
  pupils bigint not null,logged bigint not null,planned bigint not null,under_minimum bigint not null,
  unjustified bigint not null,closed bigint not null,classes bigint not null,pending_exams bigint not null,open_remarks bigint not null,
  pupil_ids uuid[],low_ids uuid[],absence_ids uuid[],exam_ids uuid[],
  primary key (year_id,term,school_id,day)
);
create table app.region_oversight (
  region_id uuid not null references regions(id) on delete cascade,
  year_id uuid not null references school_years(id) on delete cascade,
  term term_no not null,
  metrics jsonb not null,
  primary key (year_id,term,region_id)
);
create table app.oversight_region_dirty (
  region_id uuid not null,
  year_id uuid not null
);
alter table app.oversight_region_dirty enable row level security;
alter table app.oversight_dirty enable row level security;
alter table app.school_oversight_daily enable row level security;
alter table app.region_oversight enable row level security;

create index oversight_lessons on lessons(school_id,school_year_id,lesson_date) where deleted_at is null;
create index oversight_grades on grades(school_id,school_year_id,graded_on) where deleted_at is null;
create index oversight_absences on absences(school_id,school_year_id,lesson_id) where deleted_at is null and status='unjustified';

create function app.calculate_school_oversight(p_year uuid,p_term term_no,p_school uuid)
returns table (pupils bigint,logged bigint,planned bigint,under_minimum bigint,unjustified bigint,
  closed bigint,classes bigint,pending_exams bigint,open_remarks bigint,pupil_ids uuid[],low_ids uuid[],absence_ids uuid[],exam_ids uuid[])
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
    select s.* from schools s where s.id=p_school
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
    where l.school_id=p_school and l.school_year_id=p_year and l.deleted_at is null and l.lesson_date between b.start_day and least(b.end_day,current_date)
  ), lesson_totals as (
    select school_id,sum(1+is_block::int) as n from term_lessons group by school_id
  ), grade_tallies as (
    select g.class_id,g.subject_id,g.student_id,count(*) as n
    from grades g join scope s on s.id=g.school_id cross join bounds b
    where g.school_id=p_school and g.school_year_id=p_year and g.deleted_at is null and g.graded_on between b.start_day and least(b.end_day,current_date)
      and (s.corrected_grade_counts or not exists(select from grades n where n.school_year_id=p_year
        and n.corrects_grade_id=g.id and n.deleted_at is null))
    group by g.class_id,g.subject_id,g.student_id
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
    select school_id,count(*) as n,count(*) filter(where needs_grades) as low,array_agg(student_id) as ids,
      array_agg(student_id) filter(where needs_grades) as low_ids from pupil_status group by school_id
  ), absence_totals as (
    select l.school_id,count(*) as n,array_agg(distinct a.student_id) as ids
    from absences a join term_lessons l on l.id=a.lesson_id
    where a.school_id=p_school and a.school_year_id=p_year and a.deleted_at is null and a.status='unjustified'
    group by l.school_id
  ), term_progress as (
    select c.school_id,count(*) as n,count(cs.id) as done from units c
    left join lateral (select id from class_council_sessions cs where cs.class_id=c.id
      and cs.term=p_term and cs.status='closed' limit 1) cs on true group by c.school_id
  ), exams as (
    select p.school_id,count(*) as n,array_agg(distinct e.student_id) as ids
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
  select coalesce(pop.n,0),coalesce(l.n,0),coalesce(pl.n,0)+coalesce(adjust.n,0),
    coalesce(pop.low,0),coalesce(a.n,0),coalesce(t.done,0),coalesce(t.n,0),coalesce(e.n,0),coalesce(r.n,0),
    pop.ids,pop.low_ids,a.ids,e.ids
  from scope s left join population pop on pop.school_id=s.id left join lesson_totals l on l.school_id=s.id
  left join planned_base pl on pl.school_id=s.id left join planned_adjustments adjust on adjust.school_id=s.id
  left join absence_totals a on a.school_id=s.id
  left join term_progress t on t.school_id=s.id left join exams e on e.school_id=s.id left join remarks r on r.school_id=s.id
  cross join bounds;
end $$;


create function app.mark_oversight_dirty() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare source text;
declare query text;
begin
  foreach source in array (case tg_op when 'INSERT' then array['added'] when 'DELETE' then array['removed']
    else array['added','removed'] end)
  loop
    query := case tg_argv[0]
      when 'year' then 'select school_id,school_year_id from '||source
      when 'adoption' then 'select school_id,year_id from '||source
      when 'class' then 'select t.school_id,c.school_year_id from '||source||' t join classes c on c.id=t.class_id'
      when 'period' then 'select t.school_id,p.school_year_id from '||source||' t join exam_periods p on p.id=t.period_id'
      when 'reply' then 'select t.school_id,c.school_year_id from '||source||' t join inspection_remarks r on r.id=t.remark_id join classes c on c.id=r.class_id'
      when 'group' then 'select t.school_id,c.school_year_id from '||source||' t join class_groups g on g.id=t.group_id join classes c on c.id=g.class_id'
      when 'school' then 'select t.id,c.school_year_id from '||source||' t join classes c on c.school_id=t.id'
      when 'calendar' then 'select s.id,t.school_year_id from '||source||' t join schools s on t.school_id is null or s.id=t.school_id'
      when 'subject' then 'select t.school_id,c.school_year_id from '||source||' t join classes c on c.school_id=t.school_id'
    end;
    execute 'insert into app.oversight_dirty(school_id,year_id) select distinct * from ('||query||') q(school,year)';
  end loop;
  return null;
end $$;

do $$
declare item text[];
begin
  foreach item slice 1 in array array[
    ['classes','year'],['lessons','year'],['grades','year'],['absences','year'],['exam_periods','year'],
    ['enrollments','class'],['timetable_slots','class'],['teaching_assignments','class'],['class_council_sessions','class'],
    ['inspection_remarks','class'],['app.exam_entries','period'],['exam_results','period'],['inspection_replies','reply'],
    ['class_group_members','group'],['calendar_days','calendar'],['schools','school'],['subjects','subject'],
    ['app.school_codebooks','adoption'],['curriculum_items','subject']
  ] loop
    execute format('create trigger oversight_insert after insert on %s referencing new table as added
      for each statement execute function app.mark_oversight_dirty(%L)',item[1],item[2]);
    execute format('create trigger oversight_update after update on %s referencing old table as removed new table as added
      for each statement execute function app.mark_oversight_dirty(%L)',item[1],item[2]);
    execute format('create trigger oversight_delete after delete on %s referencing old table as removed
      for each statement execute function app.mark_oversight_dirty(%L)',item[1],item[2]);
  end loop;
end $$;

-- A move must also invalidate the old region. The school snapshots follow
-- their school's current region, while the Ministry cache is keyed by region.
create function app.mark_previous_oversight_region() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  insert into app.oversight_region_dirty
    select distinct previous.region_id,c.school_year_id
    from removed previous join added current_row using(id) join classes c on c.school_id=previous.id
    where previous.region_id<>current_row.region_id;
  return null;
end $$;
create trigger oversight_move_region after update on schools referencing old table as removed new table as added
  for each statement execute function app.mark_previous_oversight_region();

create function app.refresh_oversight(p_limit int default 24) returns integer
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
declare changed integer;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('oversight-refresh',0)) then return 0; end if;
  -- Timetable expectations advance with the calendar, including on days with no writes.
  insert into app.oversight_dirty(school_id,year_id)
    select c.school_id,c.school_year_id from classes c join school_years y on y.id=c.school_year_id
    where current_date between y.starts_on and y.ends_on
      and not exists(select from app.school_oversight_daily d where (d.year_id,d.term,d.school_id,d.day)=
        (y.id,case when current_date<y.term2_starts_on then '1'::term_no else '2'::term_no end,c.school_id,current_date))
      and not exists(select from app.oversight_dirty d where (d.school_id,d.year_id)=(c.school_id,c.school_year_id))
    group by c.school_id,c.school_year_id;
  -- Keep invalidations append-only so writers never wait on a worker
  -- snapshot. Updates committed during the scan remain in the queue.
  with batch as materialized (
    select school_id,year_id,max(revision) as revision from app.oversight_dirty
    group by school_id,year_id order by min(revision) limit p_limit
  ), work as (
    select b.* from batch b join schools s on s.id=b.school_id join school_years y on y.id=b.year_id
  ), acknowledged as (
    delete from app.oversight_dirty d using batch
    where (d.school_id,d.year_id)=(batch.school_id,batch.year_id) and d.revision<=batch.revision
  ), snapshots as (
    insert into app.school_oversight_daily
      select w.school_id,w.year_id,t.term,current_date,s.* from work w
      cross join (values('1'::term_no),('2'::term_no)) t(term)
      cross join lateral app.calculate_school_oversight(w.year_id,t.term,w.school_id) s
    on conflict (year_id,term,school_id,day) do update
      set (pupils,logged,planned,under_minimum,unjustified,closed,classes,pending_exams,open_remarks,pupil_ids,low_ids,absence_ids,exam_ids)=
        (excluded.pupils,excluded.logged,excluded.planned,excluded.under_minimum,excluded.unjustified,excluded.closed,excluded.classes,
        excluded.pending_exams,excluded.open_remarks,excluded.pupil_ids,excluded.low_ids,excluded.absence_ids,excluded.exam_ids)
    returning school_id,year_id
  ), queued as (
    insert into app.oversight_region_dirty
      select distinct s.region_id,d.year_id from snapshots d join schools s on s.id=d.school_id
  )
  select count(*) into changed from snapshots;
  if changed=0 and not exists(select from app.oversight_region_dirty) then return 0; end if;

  -- Expand identities once per batch in the worker, never on a request.
  -- Rebuild a region only when one of its school snapshots has changed.
  with invalidated as (
    delete from app.oversight_region_dirty returning *
  ), touched as (
    select distinct i.*,terms.term from invalidated i join regions r on r.id=i.region_id
    join school_years y on y.id=i.year_id cross join (values('1'::term_no),('2'::term_no)) terms(term)
  ), latest as materialized (
    select distinct on (d.year_id,d.term,d.school_id) d.*,s.region_id
    from app.school_oversight_daily d join schools s on s.id=d.school_id
    join touched t using(region_id,year_id,term)
    order by d.year_id,d.term,d.school_id,d.day desc
  ), counts as (
    select region_id,year_id,term,sum(logged) logged,sum(planned) planned,sum(unjustified) unjustified,
      sum(closed) closed,sum(classes) classes,sum(pending_exams) pending_exams,sum(open_remarks) open_remarks
    from latest group by 1,2,3
  ), people as (
    select region_id,year_id,term,count(distinct pupil) pupils,
      count(distinct pupil) filter(where low) under_minimum,
      count(distinct pupil) filter(where absent) absence_pupils,
      count(distinct pupil) filter(where exam) exam_pupils
    from latest cross join lateral (
      select unnest(pupil_ids) pupil,false low,false absent,false exam union all
      select unnest(low_ids),true,false,false union all
      select unnest(absence_ids),false,true,false union all
      select unnest(exam_ids),false,false,true
    ) person group by 1,2,3
  )
  insert into app.region_oversight
  select t.region_id,t.year_id,t.term,(coalesce(to_jsonb(c),'{}')||coalesce(to_jsonb(p),'{}'))-'region_id'-'year_id'-'term'
    || jsonb_build_object('pupils',coalesce(p.pupils,0),'under_minimum',coalesce(p.under_minimum,0),
      'absence_pupils',coalesce(p.absence_pupils,0),'exam_pupils',coalesce(p.exam_pupils,0))
  from touched t left join counts c using(region_id,year_id,term) left join people p using(region_id,year_id,term)
  on conflict (year_id,term,region_id) do update set metrics=excluded.metrics;
  return changed/2;
end $$;
grant execute on function app.refresh_oversight(integer) to svc_jobs;
insert into app.oversight_dirty(school_id,year_id) select distinct school_id,school_year_id from classes;

create function app.hide_pupil_cell(value bigint,support bigint,complement bigint default null)
returns boolean language sql immutable as $$
  select value>0 and (value<5 or support<5 or coalesce(complement between 1 and 4,false))
$$;

create or replace function app.regional_overview(p_region uuid,p_year uuid,p_term term_no,p_level school_level,p_city text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.can_read_region(p_region) then raise insufficient_privilege; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'level',s.level,'city',s.city,
      'logged',coalesce(d.logged,0),'planned',coalesce(d.planned,0),'closed',coalesce(d.closed,0),
      'classes',coalesce(d.classes,0),'open_remarks',coalesce(d.open_remarks,0),
      'pupils',case when not app.hide_pupil_cell(d.pupils,d.pupils) then d.pupils when d.pupils is null then 0 end,
      'under_minimum',case when not app.hide_pupil_cell(d.under_minimum,d.under_minimum,d.pupils-d.under_minimum)
        then d.under_minimum when d.under_minimum is null then 0 end,
      'unjustified',case when not app.hide_pupil_cell(d.unjustified,cardinality(d.absence_ids)::bigint)
        then d.unjustified when d.unjustified is null then 0 end,
      'pending_exams',case when not app.hide_pupil_cell(d.pending_exams,cardinality(d.exam_ids)::bigint)
        then d.pending_exams when d.pending_exams is null then 0 end) order by s.name,s.id),'[]')
    from schools s left join lateral (
      select * from app.school_oversight_daily d
      where (d.year_id,d.term,d.school_id)=(p_year,p_term,s.id) order by d.day desc limit 1
    ) d on true where s.region_id=p_region and (p_level is null or s.level=p_level) and (p_city is null or s.city=p_city));
end $$;

create or replace function app.national_overview(p_year uuid,p_term term_no) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.has_role(null,'ministry') then raise insufficient_privilege; end if;
  return (
    with cells as (
      select r.id,r.name,m.key,coalesce(m.value,0) as value,
        m.sensitive and coalesce(app.hide_pupil_cell(m.value,m.support,m.complement),false) as hidden,m.sensitive,exists(select from schools s where s.region_id=r.id) as inhabited
      from regions r left join app.region_oversight o on (o.region_id,o.year_id,o.term)=(r.id,p_year,p_term)
      left join lateral jsonb_to_record(o.metrics) as c(pupils bigint,logged bigint,planned bigint,under_minimum bigint,
        unjustified bigint,closed bigint,classes bigint,pending_exams bigint,open_remarks bigint,absence_pupils bigint,exam_pupils bigint) on true
      cross join lateral (values
        ('pupils',c.pupils,c.pupils,null,true),('logged',c.logged,null,null,false),('planned',c.planned,null,null,false),
        ('under_minimum',c.under_minimum,c.under_minimum,c.pupils-c.under_minimum,true),
        ('unjustified',c.unjustified,c.absence_pupils,null,true),('closed',c.closed,null,null,false),
        ('classes',c.classes,null,null,false),('pending_exams',c.pending_exams,c.exam_pupils,null,true),
        ('open_remarks',c.open_remarks,null,null,false)
      ) m(key,value,support,complement,sensitive)
      -- Null support designates non-pupil operational counts.
    ), ranked as (
      select *,count(*) filter(where hidden) over(partition by key) as hidden_count,
        row_number() over(partition by key order by (hidden or not inhabited),value=0,value,id) as secondary_rank
      from cells
    ), per_region as (
      select id,name,jsonb_object_agg(key,case when not hidden and not (hidden_count=1 and secondary_rank=1 and inhabited)
        then value end) as metrics from ranked group by id,name
    ), national as (
      select key,case when not sensitive or sum(value)=0 or sum(value)>=5 then sum(value) end as value
      from cells group by key,sensitive
    )
    select jsonb_build_object('regions',coalesce((select jsonb_agg(to_jsonb(r) order by name,id) from per_region r),'[]'),
      'total',coalesce((select jsonb_object_agg(key,value) from national),'{}'))
  );
end $$;

drop function app.oversight_counts(uuid,term_no,uuid,school_level,text);
commit;
