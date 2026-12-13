import { z } from 'zod';
import { date,uuid } from '../../packages/domain/write.mjs';
import { noInput,params } from './routes.mjs';
import { Failure } from './request.mjs';

const termQuery = z.strictObject({ term:z.enum(['1','2']) });

async function classScope(client,id,{ leadership = false } = {}) {
  const { rows:[scope] } = await client.query(`
    select c.id,c.school_id,c.school_year_id,c.grade_level,s.level,y.term2_starts_on,
      app.is_class_teacher(c.id) as class_teacher,app.has_role(c.school_id,'director') as director
    from classes c join schools s on s.id=c.school_id join school_years y on y.id=c.school_year_id
    where c.id=$1 and y.is_current and (app.is_class_teacher(c.id) or
      app.has_role(c.school_id,'director') or exists(select from app.my_assignments() a where a.class_id=c.id))`,[id]);
  if (!scope || (leadership && !scope.class_teacher && !scope.director)) throw new Failure(404,'class_unavailable');
  return scope;
}

export function m2StaffRoutes(app,prefix,{ security }) {
  const get = (path,schema,handler) => app.get(prefix+path,schema,req => security.run(req,client => handler(client,req)));
  get('/classes/:id/lessons',params(['id'],z.strictObject({ monday:date })),async (client,req) => {
    await classScope(client,req.params.id);
    return (await client.query(`
      select l.id,l.assignment_id,l.lesson_date,l.period_no,l.is_block,l.shift,l.topic,s.name as subject,
        u.first_name,u.last_name,cg.name as group_name,
        app.lesson_absence_count(l.school_year_id,l.id) as absent_count,
        not app.within_edit_window(l.school_id,l.created_at) as locked,
        l.teacher_id=app.current_user() as own,
        app.approved_change(l.school_id,l.school_year_id,'lesson',l.id,'correct') as correct_approved,
        app.approved_change(l.school_id,l.school_year_id,'lesson',l.id,'delete') as delete_approved
      from lessons l join teaching_assignments a on a.id=l.assignment_id join subjects s on s.id=a.subject_id
      left join users u on u.id=l.teacher_id left join class_groups cg on cg.id=l.group_id
      where l.class_id=$1 and l.deleted_at is null and l.lesson_date between $2::date and $2::date+6
      order by l.lesson_date,l.shift,l.period_no`,[req.params.id,req.query.monday])).rows;
  });

  get('/classes/:id/report',params(['id'],termQuery),async (client,req) => {
    const scope = await classScope(client,req.params.id);
    const { rows } = await client.query(`
      select s.name as subject,u.first_name,u.last_name,cg.name as group_name,
        count(l.id)::int as lessons,coalesce(sum(case when l.is_block then 2 else 1 end) filter(where l.id is not null),0)::int as periods
      from teaching_assignments a join subjects s on s.id=a.subject_id join users u on u.id=a.teacher_id
      join classes c on c.id=a.class_id join school_years y on y.id=c.school_year_id
      left join class_groups cg on cg.id=a.group_id
      left join lessons l on l.assignment_id=a.id and l.deleted_at is null
        and l.lesson_date between case when $2='1' then y.starts_on else y.term2_starts_on end
          and case when $2='1' then y.term2_starts_on-1 else y.ends_on end
      where a.class_id=$1 group by a.id,s.name,u.first_name,u.last_name,cg.name order by s.name,u.last_name`,[scope.id,req.query.term]);
    return rows;
  });

  get('/classes/:id/tests',params(['id']),async (client,req) => {
    await classScope(client,req.params.id);
    return (await client.query(`
      select w.id,w.assignment_id,w.test_date,w.kind,w.note,s.name as subject,w.teacher_id=app.current_user() as own,
        exists(select from grades g where g.written_test_id=w.id) as graded,
        case when w.teacher_id=app.current_user() then
          coalesce((select jsonb_agg(p order by p.roll_no,p.last_name,p.first_name) from (
            select distinct on (s.id) s.id,s.first_name,s.last_name,e.roll_no,
              coalesce(correction.value,g.value) as value
            from enrollments e join students s on s.id=e.student_id
            left join grades g on g.written_test_id=w.id and g.student_id=s.id and g.deleted_at is null
            left join lateral (select newer.value from grades newer where newer.school_year_id=g.school_year_id
              and newer.corrects_grade_id=g.id and newer.deleted_at is null limit 1) correction on true
            where e.class_id=w.class_id and w.test_date between e.enrolled_on and coalesce(e.left_on,'infinity')
              and (a.group_id is null or exists(select from class_group_members gm
                where gm.group_id=a.group_id and gm.student_id=s.id))
            order by s.id,e.enrolled_on desc
          ) p),'[]'::jsonb) end as roster
      from written_tests w join subjects s on s.id=w.subject_id
      left join teaching_assignments a on a.id=w.assignment_id where w.class_id=$1
      order by w.test_date`,[req.params.id])).rows;
  });

  get('/assignments/:id/homework',params(['id']),async (client,req) => {
    const { rows:[scope] } = await client.query('select app.owns_assignment($1) as allowed',[req.params.id]);
    if (!scope.allowed) throw new Failure(404,'assignment_unavailable');
    return (await client.query(`
      select h.id,h.given_on,h.due_on,h.body,not exists(
        select from class_council_sessions r join classes c on c.id=r.class_id
        join school_years y on y.id=c.school_year_id where r.class_id=a.class_id and r.status='closed'
          and r.term=case when h.given_on<y.term2_starts_on then '1'::term_no else '2'::term_no end
      ) as editable from homework h join teaching_assignments a on a.id=h.assignment_id
      where h.assignment_id=$1 order by h.given_on desc`,[req.params.id])).rows;
  });

  get('/classes/:id/absence-queue',params(['id']),async (client,req) => {
    const scope = await classScope(client,req.params.id);
    if (!scope.class_teacher) throw new Failure(403,'class_teacher_required');
    return (await client.query(`
      select a.id,a.school_id,a.school_year_id,a.status,l.lesson_date,l.period_no,
        s.first_name,s.last_name,j.id as request_id,j.reason,j.key_id
      from absences a join lessons l on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)
      join students s on s.id=a.student_id
      left join justification_requests j on (j.school_year_id,j.absence_id)=(a.school_year_id,a.id) and j.status='pending'
      where l.class_id=$1 and l.deleted_at is null and a.deleted_at is null
      order by (a.status='unresolved') desc,l.lesson_date desc,l.period_no,s.last_name,s.first_name`,[req.params.id])).rows;
  });

  get('/classes/:id/term',params(['id'],termQuery),async (client,req) => {
    const scope = await classScope(client,req.params.id);
    const args = [scope.id,req.query.term];
    const { rows:councils } = await client.query(`
      select id,held_on,status,minutes,
        coalesce((select jsonb_agg(d) from jsonb_array_elements(decisions) d where d @> '{"unrated":true}'),'[]') as unrated
      from class_council_sessions
      where class_id=$1 and term=$2 and decisions @> '[{"managed":true}]'`,args);
    const { rows:entries } = await client.query(`
      with proposals as (select * from final_grades where class_id=$1 and term=$2),
      exam_finals as (select * from app.exam_finals where class_id=$1 and term=$2)
      select coalesce(f.id,x.id) as id,coalesce(f.student_id,x.student_id) as student_id,
        coalesce(f.subject_id,x.subject_id) as subject_id,f.proposed_value,f.proposed_descriptive,
        coalesce(x.final_value,f.final_value) as final_value,f.final_value as council_value,f.final_descriptive,
        f.proposed_by=app.current_user() as own,x.id is not null as exam
      from proposals f full join exam_finals x using(school_id,class_id,student_id,subject_id,term)`,args);
    const { rows:[window] } = await client.query(`
      select case when opens_on is not null then greatest(starts_on,opens_on) end as opens_on,closes_on,next_starts_on,starts_on,
        (statement_timestamp() at time zone 'Europe/Belgrade')::date as today,
        coalesce((statement_timestamp() at time zone 'Europe/Belgrade')::date
          between greatest(starts_on,opens_on) and closes_on and last_school_day is not null,false) as can_close
      from app.term_dates($1,$2)`,args);
    if (!scope.class_teacher && !scope.director) return { council:councils[0],entries,window };
    const { rows:[{ descriptive }] } = await client.query(`
      select $1='primary' and coalesce(app.assessment_rules()->'descriptive_primary_behaviour_grades','[1]') @> to_jsonb($2::int)
        as descriptive`,[scope.level,scope.grade_level]);
    const { rows:pupils } = await client.query(`
      select distinct s.id,s.first_name,s.last_name,e.roll_no,b.value,b.descriptive,d.measure
      from classes c join school_years y on y.id=c.school_year_id
      join enrollments e on e.class_id=c.id join students s on s.id=e.student_id
      left join behaviour_grades b on b.class_id=c.id and b.student_id=s.id and b.term=$2
      left join lateral (select dc.measure from disciplinary_cases dc where dc.class_id=c.id and dc.student_id=s.id
          and dc.status in ('decided','closed') and (dc.opened_at at time zone 'Europe/Belgrade')::date
            between case when $2='1' then y.starts_on else y.term2_starts_on end
            and case when $2='1' then y.term2_starts_on-1 else y.ends_on end
          order by dc.opened_at desc limit 1) d on true
      where c.id=$1 and least(coalesce($3::date,current_date),case when $2='1' then y.term2_starts_on-1 else y.ends_on end)
        between e.enrolled_on and coalesce(e.left_on,'infinity') order by e.roll_no,s.last_name,s.first_name`,[...args,councils[0]?.held_on]);
    const { rows:subjects } = await client.query(`
      select distinct a.subject_id as id,s.name,s.graded_numerically
      from teaching_assignments a join subjects s on s.id=a.subject_id where a.class_id=$1 order by s.name`,[scope.id]);
    const { rows:expected } = await client.query(`
      select distinct e.student_id,a.subject_id
      from enrollments e join teaching_assignments a on a.class_id=e.class_id
      where e.class_id=$1 and e.student_id=any($2::uuid[]) and
        (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=e.student_id))`,
      [scope.id,pupils.map(pupil=>pupil.id)]);
    return { council:councils[0],entries,pupils,subjects,expected,window,descriptive,allowUnrated:scope.level!=='primary'||scope.grade_level>1 };
  });

  get('/discipline',noInput,async client => {
    const { rows:cases } = await client.query(`
      select d.id,d.school_id,c.school_year_id,d.class_id,d.offence_type,d.status,d.decision,d.measure,
        c.label,s.first_name,s.last_name,app.has_role(d.school_id,'director') as director,
        app.is_class_teacher(c.id) as class_teacher
      from disciplinary_cases d join classes c on c.id=d.class_id join students s on s.id=d.student_id
      join school_years y on y.id=c.school_year_id where y.is_current order by d.opened_at desc`);
    const args = [cases.map(item=>item.id)];
    const { rows:steps } = await client.query(
      'select id,case_id,kind,happened_at,notes from disciplinary_steps where case_id=any($1::uuid[]) order by happened_at',args);
    const { rows:work } = await client.query(
      'select id,case_id,description,hours,done_at from humanitarian_work where case_id=any($1::uuid[])',args);
    return { cases,steps,work };
  });

  get('/council-administration',noInput,async client => {
    const { rows:[{ allowed }] } = await client.query(
      "select exists(select from app.my_school_ids(array['director','coordinator']::member_role[])) as allowed");
    if (!allowed) throw new Failure(403,'school_admin_required');
    const { rows:[{ settings }] } = await client.query('select app.assessment_rules() as settings');
    const { rows:councils } = await client.query(`
      select r.id,r.school_id,c.school_year_id,c.label,r.term,r.status,d.next_starts_on-1 as deadline,
        request.id as request_id,request.reason,request.approved_at,
        r.status='closed' and request.id is null and app.has_role(c.school_id,'director')
          and (statement_timestamp() at time zone 'Europe/Belgrade')::date<d.next_starts_on as can_request,
        r.status='closed' and request.id is not null and request.approved_at is null
          and request.requested_by<>app.current_user() and app.has_role(c.school_id,'coordinator')
          and (statement_timestamp() at time zone 'Europe/Belgrade')::date<d.next_starts_on as can_approve
      from class_council_sessions r join classes c on c.id=r.class_id
      join school_years y on y.id=c.school_year_id
      cross join lateral app.term_dates(r.class_id,r.term) d
      left join lateral (select p.* from council_reopen_requests p where p.council_id=r.id
        and (p.closed_at=r.closed_at or r.status='open' and p.approved_at is not null)
        order by p.requested_at desc limit 1) request on true
      where app.is_school_admin(c.school_id) and (y.is_current or d.next_starts_on>(statement_timestamp() at time zone 'Europe/Belgrade')::date)
        and (r.status='closed' or request.id is not null)
      order by c.label,r.term,r.id`);
    return { settings,councils };
  });

  get('/change-requests',noInput,async client => (await client.query(`
    select r.id,r.school_id,r.school_year_id,r.grade_id,r.status,r.action,r.reason,r.created_at,
      coalesce(r.grade_id,r.lesson_id,r.absence_id) as record_id,
      case when r.grade_id is not null then 'grade' when r.lesson_id is not null then 'lesson' else 'absence' end as record_type,
      c.label as class_label,subject.name as subject,coalesce(g.graded_on,l.lesson_date) as day,
      concat_ws(' ',student.first_name,student.last_name) as pupil,
      concat_ws(' ',u.first_name,u.last_name) as requester,
      r.status in ('pending','forwarded') and r.created_at<=statement_timestamp()-interval '7 days' as can_expire,
      r.requested_by=app.current_user() as own,app.has_role(r.school_id,'coordinator') as coordinator,
      app.has_role(r.school_id,'director') as director
    from change_requests r
    left join users u on u.id=r.requested_by
    left join grades g on (g.school_id,g.school_year_id,g.id)=(r.school_id,r.school_year_id,r.grade_id)
    left join absences ab on (ab.school_id,ab.school_year_id,ab.id)=(r.school_id,r.school_year_id,r.absence_id)
    left join lessons l on (l.school_id,l.school_year_id,l.id)=(r.school_id,r.school_year_id,coalesce(r.lesson_id,ab.lesson_id))
    left join teaching_assignments a on (a.school_id,a.id)=(r.school_id,l.assignment_id)
    left join classes c on (c.school_id,c.id)=(r.school_id,coalesce(g.class_id,l.class_id))
    left join subjects subject on (subject.school_id,subject.id)=(r.school_id,coalesce(g.subject_id,a.subject_id))
    left join students student on (student.school_id,student.id)=(r.school_id,coalesce(g.student_id,ab.student_id))
    where r.status in ('pending','forwarded','approved','rejected','expired','applied') order by r.created_at desc limit 100`)).rows);
}
