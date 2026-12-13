import { body,noInput,params,query } from './routes.mjs';
import { seal } from '../../packages/domain/deployment.mjs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { uuid } from '../../packages/domain/write.mjs';
import { Failure, hash, randomToken } from './request.mjs';
import { decryptHealth } from './health.mjs';
import { m2StaffRoutes } from './m2-staff.mjs';
import { classOfficeRoutes } from './m3-class.mjs';
import { schoolRoutes } from './m3-school.mjs';
import { schoolSecurityRoutes } from './m3-security.mjs';

const assignmentsSql = `
  select a.id,a.school_id as school,c.school_year_id as year,a.class_id,
    y.label as year_label,c.label,a.subject_id,s.name as subject,sch.name as school_name,sch.level as school_level,c.shift,c.grade_level,cg.name as group_name,
    (c.grade_level<>1 or sch.level<>'primary') and s.graded_numerically as numeric_grades,
    y.starts_on,y.term2_starts_on,y.ends_on,
    coalesce((app.assessment_rules()->>'count_short_checks')::boolean,true) as count_short_checks,
    coalesce(case when sch.level<>'primary' and minimum.value ~ '^[1-9][0-9]?$' then minimum.value::int end,
      case when i.weekly_hours=1 then 2 else 4 end) as grade_minimum,
    sch.level<>'primary' and coalesce(minimum.value !~ '^[1-9][0-9]?$',true) as verify_minimum,
    c.class_teacher_id=app.current_user() as class_teacher,m.pupils as monitor_override
  from teaching_assignments a join classes c on c.id=a.class_id
  join schools sch on sch.id=a.school_id join subjects s on s.id=a.subject_id
  join school_years y on y.id=c.school_year_id and y.is_current
  left join class_groups cg on cg.id=a.group_id
  left join class_monitor_overrides m on m.class_id=c.id
  left join curriculum_items i on (i.program_id,i.grade_level,i.subject_id)=(c.program_id,c.grade_level,s.id)
  left join codebook_versions cb on cb.id=i.codebook_version_id
  left join lateral (select cb.entries->>case when i.weekly_hours=1 then 'minimum_grades_one_hour'
    else 'minimum_grades_per_term' end as value) minimum on true
  where a.teacher_id=app.current_user() order by c.grade_level,c.label,s.name`;

async function roster(client, id, assignment) {
  const { rows: [scope] } = await client.query(`
    select exists(select from classes c where c.id=$1 and
      (app.is_class_teacher(c.id) or exists(select from app.my_assignments() a where a.class_id=c.id))) as allowed`, [id]);
  if (!scope.allowed) throw new Failure(404,'class_unavailable');
  const { rows } = await client.query(`
    select s.id,s.first_name,s.last_name,e.roll_no,summary.average,summary.grade_count,
      (select count(*)::int from grades g join school_years y on y.id=g.school_year_id
        join schools sch on sch.id=g.school_id
        where (g.school_id,g.class_id,g.student_id,g.subject_id)=(e.school_id,e.class_id,s.id,a.subject_id)
          and g.deleted_at is null and (sch.corrected_grade_counts or not exists(select from grades newer
            where newer.school_year_id=g.school_year_id and newer.corrects_grade_id=g.id and newer.deleted_at is null))
          and (g.graded_on<y.term2_starts_on)=((statement_timestamp() at time zone 'Europe/Belgrade')::date<y.term2_starts_on)
      ) as term_grade_count,
      (select max(g.graded_on) from grades g where (g.school_id,g.class_id,g.student_id)=(e.school_id,e.class_id,s.id)
        and g.deleted_at is null and ($2::uuid is null or g.subject_id=a.subject_id)) as last_grade,
      (select count(*)::int from absences ab join lessons l
        on (l.school_year_id,l.id)=(ab.school_year_id,ab.lesson_id)
        where ab.student_id=s.id and l.class_id=e.class_id and ab.status='unresolved' and ab.deleted_at is null) as unresolved
    from enrollments e join students s on s.id=e.student_id
    left join teaching_assignments a on a.class_id=e.class_id and a.id=$2
    left join student_subject_summary summary on (summary.class_id,summary.student_id,summary.subject_id)=(e.class_id,s.id,a.subject_id)
    where e.class_id=$1 and e.status='active' and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
      and ($2::uuid is null or (a.teacher_id=app.current_user() and
        (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=s.id))))
    order by e.roll_no,s.last_name,s.first_name`, [id,assignment ?? null]);
  return rows;
}

export function staffRoutes(app, prefix, { security }) {
  const get = (path, schema,handler) => app.get(prefix + path, schema,req => security.run(req, client => handler(client,req)));
  m2StaffRoutes(app,prefix,{ security });
  classOfficeRoutes(app,prefix,{ security });
  schoolRoutes(app,prefix,{ security });
  schoolSecurityRoutes(app,prefix,{ security });
  get('/home',noInput, async client => (await client.query(assignmentsSql)).rows);
  get('/notifications',noInput, async client => (await client.query('select kind,created_at from notifications where user_id=app.current_user() order by created_at desc limit 30')).rows);
  get('/classes/:id/roster',params(['id'],z.strictObject({ assignment:uuid.optional() })),async (client,request)=>{
    await client.query('set local jit=off');
    return roster(client,request.params.id,request.query.assignment);
  });
  get('/sync/pull',query(z.strictObject({ since:z.string().max(80).optional() })), async (client, request) => {
    // Per-assignment roster queries are short even when a school has many grades.
    await client.query('set local jit=off');
    const { since } = z.object({ since:z.string().max(80).optional() }).parse(request.query);
    const { rows: assignments } = await client.query(assignmentsSql);
    const rosters = [];
    for (const assignment of assignments) {
      rosters.push({ assignment: assignment.id, pupils: await roster(client,assignment.class_id,assignment.id) });
    }
    const { rows: [identity] } = await client.query(`
      select app.current_user() as user,
        exists(select from app.my_school_ids(array['director','coordinator']::member_role[])) as admin,
        (app.has_regional_office() or exists(select from app.my_exam_schools()) or exists(select from app.my_school_ids(
          array['director','coordinator','pedagogue','secretary']::member_role[]))) as office`);
    const data = { assignments,rosters,...identity };
    const cursor = createHash('sha256').update(JSON.stringify(data)).digest('base64url');
    if (since === cursor) return { unchanged:true,cursor,user:identity.user };
    return { ...data,cursor,snapshot:true };
  });
  get('/students/:id/card',params(['id']), async (client, request) => {
    const id = uuid.parse(request.params.id);
    const { rows: [student] } = await client.query('select id,first_name,last_name from students where id=$1', [id]);
    if (!student) throw new Failure(404,'student_unavailable');
    const { rows: grades } = await client.query(`
      select g.id,g.value,g.kind,g.graded_on,g.descriptive,s.name as subject,g.subject_id,g.class_id,g.student_id,g.note,
        g.corrects_grade_id,g.created_at,g.deleted_at,g.delete_reason,g.teacher_id=app.current_user() as own,
        app.can_correct_grade(g.school_year_id,g.id) as can_correct,
        g.deleted_at is null and (g.teacher_id=app.current_user() and app.within_edit_window(g.school_id,g.created_at)
          or app.approved_change(g.school_id,g.school_year_id,'grade',g.id,'delete')) as can_delete
      from grades g join subjects s on s.id=g.subject_id where g.student_id=$1
      order by g.graded_on desc,g.created_at desc`,[id]);
    const { rows: absences } = await client.query(`
      select a.id,a.status,l.lesson_date,l.period_no from absences a join lessons l
      on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)
      where a.student_id=$1 and a.deleted_at is null and l.deleted_at is null order by l.lesson_date desc,l.period_no`,[id]);
    const { rows:activities } = await client.query(
      'select id,class_id,subject_id,kind,happened_on,note from activities where student_id=$1 order by happened_on desc',[id]);
    const { rows:assessments } = await client.query(`
      select id,class_id,subject_id,term,assessment,assessment_date,outcomes,state from descriptive_assessments
      where student_id=$1 and (state='final' or author_id=app.current_user()) order by assessment_date desc,updated_at desc`,[id]);
    return { ...student,grades,absences,activities,assessments };
  });

  app.post(prefix + '/auth/passkey/setup-links',body(z.strictObject({ user:uuid,recover:z.boolean().default(false) })), request => security.run(request, async client => {
    const { user,recover } = z.object({ user:uuid,recover:z.boolean().default(false) }).parse(request.body);
    const setup = randomToken();
    await client.query('select app.issue_passkey_setup($1,$2,$3,$4)', [user,hash(setup),seal(setup),recover]);
    return { setup };
  }, { write:true }));

  // Provisioners supply a verified account and deliver this response to the intended guardian.
  app.post(prefix + '/guardian-invites',body(z.strictObject({ school:uuid,student:uuid,email:z.email().max(200) })), request => security.run(request, async client => {
    const input = z.object({ school:uuid,student:uuid,email:z.email().max(200) }).parse(request.body);
    const invite = randomToken();
    const digest = hash(invite);
    const { rows:[{ id }] } = await client.query('select app.issue_guardian_invite($1,$2,$3,$4,$5) as id',
      [input.school,input.student,input.email,'parent',digest]);
    await client.query('select app.queue_guardian_email($1,$2,$3)',[id,digest,seal(invite)]);
    return { invite };
  }, { write: true }));

  get('/justifications/:year/:id/health/:key',params(['year','id','key']), async (client, request) => {
    const { year,id,key } = z.object({ year:uuid,id:uuid,key:uuid }).parse(request.params);
    const { rows: [{ ciphertext }] } = await client.query(
      'select app.justification_health_ciphertext($1,$2,$3) as ciphertext', [year,id,key]);
    if (!ciphertext) throw new Failure(404,'health_reason_unavailable');
    const privateKey = await readFile('/health-keys/' + key + '.asc', 'utf8')
      .catch(() => { throw new Failure(503,'health_key_unavailable'); });
    return { detail: await decryptHealth(ciphertext,privateKey) };
  });
}
