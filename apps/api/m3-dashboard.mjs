const queries = {
  lessons:`select * from app.dashboard_missing_lessons($1,$2,$3,$4,$5)`,
  grades:`
    with tally as materialized (
      select * from app.dashboard_grade_tally($1,$2,$3,least($4::date,$5::date),$6)
    ), minimum as materialized (
      select a.class_id,a.subject_id,a.group_id,c.label,s.name as subject,
        coalesce(case when adoption.version_id is not null then
          (app.grade_requirement(a.school_id,c.school_year_id,c.program_id,c.grade_level,s.id)->>'minimum')::int end,
          case when sch.level<>'primary' and legacy.entries->>rule.key ~ '^[1-9][0-9]?$'
            then (legacy.entries->>rule.key)::int end,(defaults.entries->>rule.key)::int) as required
      from teaching_assignments a join classes c on c.id=a.class_id
      join subjects s on s.id=a.subject_id join schools sch on sch.id=a.school_id
      left join app.school_codebooks adoption on (adoption.school_id,adoption.year_id)=(a.school_id,c.school_year_id)
      left join curriculum_items i on (i.school_id,i.program_id,i.grade_level,i.subject_id)
        =(a.school_id,c.program_id,c.grade_level,s.id)
      left join codebook_versions legacy on legacy.id=i.codebook_version_id
      join codebook_versions defaults on defaults.codebook='grade_minimum' and defaults.version='1'
      cross join lateral (select case when i.weekly_hours=1 then 'minimum_grades_one_hour'
        else 'minimum_grades_per_term' end as key) rule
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
  const args=[scope.school,scope.year];
  const tiles=Object.entries(queries).map(([key,statement])=>{
    const params=values(key);
    const offset=args.length-2;
    const bound=statement.replace(/\$(\d+)/gu,(_,index)=>'$'+(Number(index)>2?Number(index)+offset:index));
    args.push(...params.slice(2));
    return `(select count(${key==='grades'?'distinct pupil':'*'})::int from (${bound}) items) as ${key}`;
  });
  return (await client.query('select '+tiles.join(','),args)).rows[0];
}
