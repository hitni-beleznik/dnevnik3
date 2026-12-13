const queries = {
  lessons:`
    with school_days as (
      select series_day::date as day,
        coalesce((select d.kind from calendar_days d where d.school_year_id=$2 and d.day=series_day::date
          and (d.school_id=$1 or d.school_id is null) order by (d.school_id is not null) desc limit 1),'school') as kind,
        coalesce((select d.follows_weekday from calendar_days d where d.school_year_id=$2 and d.day=series_day::date
          and (d.school_id=$1 or d.school_id is null) order by (d.school_id is not null) desc limit 1),extract(isodow from series_day)) as weekday
      from generate_series(greatest($3::date,$5::date-14),least($5::date-1,$4::date),'1 day') as series(series_day)
    )
    select c.label,s.name as subject,d.day,t.period_no
    from timetable_slots t join teaching_assignments a on a.id=t.assignment_id join classes c on c.id=t.class_id
    join subjects s on s.id=a.subject_id join school_days d on d.weekday=t.weekday and d.kind<>'holiday'
      and d.day between t.valid_from and coalesce(t.valid_to,$4)
    where t.school_id=$1 and c.school_year_id=$2 and not exists(
      select from lessons l where (l.school_year_id,l.school_id,l.assignment_id,l.lesson_date)=($2,$1,a.id,d.day)
        and l.deleted_at is null and (l.period_no=t.period_no or l.is_block and l.period_no+1=t.period_no)
        and l.shift is not distinct from t.shift)
    order by d.day desc,c.label,t.period_no`,
  grades:`
    with superseded as materialized (
      select distinct n.corrects_grade_id from grades n
      where not $6::boolean and n.school_id=$1 and n.school_year_id=$2
        and n.deleted_at is null and n.corrects_grade_id is not null
    ), tally as materialized (
      select g.class_id,g.subject_id,g.student_id,count(*)::int as total
      from grades g left join superseded n on n.corrects_grade_id=g.id
      where g.school_id=$1 and g.school_year_id=$2 and g.deleted_at is null and n.corrects_grade_id is null
        and g.graded_on between $3::date and least($4::date,$5::date)
      group by g.class_id,g.subject_id,g.student_id
    ), minimum as materialized (
      select a.class_id,a.subject_id,a.group_id,c.label,s.name as subject,
        coalesce(case when sch.level<>'primary' and settings.value ~ '^[1-9][0-9]?$' then settings.value::int end,
          case when curriculum.weekly_hours=1 then 2 else 4 end) as required
      from teaching_assignments a join classes c on c.id=a.class_id
      join subjects s on s.id=a.subject_id join schools sch on sch.id=a.school_id
      left join curriculum_items curriculum on (curriculum.school_id,curriculum.program_id,curriculum.grade_level,curriculum.subject_id)
        =(a.school_id,c.program_id,c.grade_level,s.id)
      left join codebook_versions cb on cb.id=curriculum.codebook_version_id
      left join lateral (select cb.entries->>case when curriculum.weekly_hours=1 then 'minimum_grades_one_hour'
        else 'minimum_grades_per_term' end as value) settings on true
      where a.school_id=$1 and c.school_year_id=$2 and s.graded_numerically and (sch.level<>'primary' or c.grade_level<>1)
    )
    select distinct m.label,m.subject,p.id as pupil,p.first_name,p.last_name,coalesce(t.total,0) as total,m.required
    from minimum m join enrollments e on e.class_id=m.class_id and e.school_id=$1
    join students p on p.id=e.student_id
    left join tally t on (t.class_id,t.subject_id,t.student_id)=(m.class_id,m.subject_id,e.student_id)
    where e.status='active' and $5::date between e.enrolled_on and coalesce(e.left_on,'infinity')
      and coalesce(t.total,0)<m.required
      and (m.group_id is null or exists(select from class_group_members g where (g.group_id,g.student_id)=(m.group_id,p.id)
        and $5::date between coalesce(g.starts_on,'-infinity') and coalesce(g.ends_on,'infinity')))
    order by m.label,m.subject,p.last_name,p.first_name,p.id`,
  absences:`
    select c.label,p.first_name,p.last_name,l.lesson_date as day,l.period_no
    from absences a join lessons l on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)
    join classes c on c.id=l.class_id join students p on p.id=a.student_id
    where a.school_id=$1 and a.school_year_id=$2 and a.status='unjustified' and a.deleted_at is null and l.deleted_at is null
    order by l.lesson_date desc,c.label,p.last_name,p.first_name,l.period_no`,
  requests:`
    select r.id,r.status,r.action,r.created_at,'change' as kind from change_requests r
      where r.school_id=$1 and r.school_year_id=$2 and r.status in ('pending','forwarded') and r.created_at>statement_timestamp()-interval '7 days'
    union all
    select r.id,'pending','reopen',r.requested_at,'council'
      from council_reopen_requests r join class_council_sessions c on c.id=r.council_id join classes cl on cl.id=c.class_id
      where cl.school_id=$1 and cl.school_year_id=$2 and r.approved_at is null and r.closed_at=c.closed_at
    order by created_at desc`,
};

export async function dashboard(client,scope,{metric}) {
  // These short, parameterized reads gain nothing from per-request JIT compilation.
  await client.query('set local jit=off');
  const { rows:[{today,corrected_grade_counts}] } = await client.query(`
    select (statement_timestamp() at time zone 'Europe/Belgrade')::date as today,corrected_grade_counts
    from schools where id=$1`,[scope.school]);
  const values = key => {
    const base = [scope.school,scope.year];
    if (key==='lessons') return [...base,scope.starts_on,scope.ends_on,today];
    if (key==='grades') return [...base,today<scope.term2_starts_on?scope.starts_on:scope.term2_starts_on,scope.ends_on,today,corrected_grade_counts];
    return base;
  };
  if (metric) return (await client.query('select * from ('+queries[metric]+') items limit 1000',values(metric))).rows;
  const counts = {};
  for (const [key,statement] of Object.entries(queries)) {
    const count = key==='grades'?'distinct pupil':'*';
    const { rows:[{total}] } = await client.query('select count('+count+')::int as total from ('+statement+') items',values(key));
    counts[key]=total;
  }
  return counts;
}
