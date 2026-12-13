import { z } from 'zod';
import { date,uuid } from '../../packages/domain/write.mjs';
import { body,query } from './routes.mjs';
import { Failure,hash,randomToken } from './request.mjs';
import { seal } from '../../packages/domain/deployment.mjs';
import { schoolScope } from './m3-school.mjs';

const place = {school:uuid,year:uuid};
const leadership = ['director','coordinator'];
const types = ['lessons','grades','absences','change_requests','subjects','classes','staff_members','class_groups',
  'teaching_assignments','timetable_versions','calendar_days','inspection_remarks','inspection_replies','support_notes','session_rollbacks','enrollments','students','guardians','timetable_drafts','calendar_proposals'];
const visibleFields = new Set(['value','status','action','period_no','lesson_date','graded_on','shift','grade_level',
  'label','kind','day','follows_weekday','weekday','room','workload','starts_on','ends_on','week','operation_count',
  'created_at','deleted_at','approved_at','version','graded_numerically','short_name','is_block']);
const redact = data => data?.map(value=>value && Object.fromEntries(Object.entries(value).filter(([field])=>visibleFields.has(field))));

export function schoolSecurityRoutes(app,prefix,{security}) {
  const base=prefix+'/school-office';
  app.get(base+'/audit',query(z.strictObject({...place,session:uuid.optional(),actor:uuid.optional(),class:uuid.optional(),
    type:z.enum(types).optional(),from:date.optional(),to:date.optional(),before:z.string().regex(/^[1-9][0-9]{0,17}$/).optional()})),
  req=>security.run(req,async client=>{
    const filters=req.query;
    await schoolScope(client,filters,leadership);
    if (filters.from && filters.to && filters.to<filters.from) throw new Failure(400,'invalid_input');
    const { rows }=await client.query(`
      select l.id,l.at,l.actor_id,l.device_id,l.session_id,l.table_name,l.action,l.payload,l.stream_kind,
        u.first_name,u.last_name,c.label as class_label,sub.name as subject,
        concat_ws(' ',p.first_name,p.last_name) as pupil
      from audit_log l left join users u on u.id=l.actor_id
      left join lateral (select coalesce(nullif(l.payload->1,'null'),l.payload->0) as data) item on true
      left join lessons lesson on l.table_name='absences' and (lesson.school_id,lesson.school_year_id,lesson.id)=
        (l.school_id,l.school_year_id,(item.data->>'lesson_id')::uuid)
      left join teaching_assignments a on (a.school_id,a.id)=(l.school_id,
        coalesce((item.data->>'assignment_id')::uuid,lesson.assignment_id))
      left join classes c on (c.school_id,c.school_year_id,c.id)=(l.school_id,l.school_year_id,
        coalesce((item.data->>'class_id')::uuid,a.class_id,case when l.table_name='classes' then l.row_id end))
      left join subjects sub on (sub.school_id,sub.id)=(l.school_id,coalesce((item.data->>'subject_id')::uuid,a.subject_id))
      left join students p on (p.school_id,p.id)=(l.school_id,(item.data->>'student_id')::uuid)
      where l.school_id=$1 and l.school_year_id=$2 and ($3::uuid is null or l.session_id=$3)
        and ($4::uuid is null or l.actor_id=$4) and ($5::text is null or l.table_name=$5)
        and ($6::date is null or l.at>=($6::date::timestamp at time zone 'Europe/Belgrade'))
        and ($7::date is null or l.at<(($7::date+1)::timestamp at time zone 'Europe/Belgrade'))
        and ($8::uuid is null or c.id=$8)
        and ($9::bigint is null or l.id<$9)
      order by l.id desc limit 101`,
    [filters.school,filters.year,filters.session,filters.actor,filters.type,filters.from,filters.to,filters.class,filters.before]);
    const {rows:[status]}=await client.query(`select app.verify_school_audit($1,$2,'staff') as staff,
      app.verify_school_audit($1,$2,'parent') as parent`,[filters.school,filters.year]);
    const {rows:rollbacks}=await client.query(`select id,session_id,requested_at,approved_at,operation_count,
      reason,requested_by=app.current_user() as own from app.session_rollbacks
      where school_id=$1 and school_year_id=$2 order by requested_at desc limit 100`,[filters.school,filters.year]);
    const cursor=rows.length>100?rows[99].id:null;
    const {rows:classes}=await client.query('select id,label from classes where school_id=$1 and school_year_id=$2 order by label',
      [filters.school,filters.year]);
    const {rows:people}=await client.query('select id,first_name,last_name from app.school_directory($1) order by last_name,first_name',
      [filters.school]);
    return {classes,people,rows:rows.slice(0,100).map(row=>({...row,payload:redact(row.payload)})),status,rollbacks,cursor};
  }));
  function write(path,roles,shape,handler) {
    app.post(base+path,body(z.strictObject({...place,...shape})),req=>security.run(req,async client=>{
      await schoolScope(client,req.body,roles);
      return handler(client,req.body);
    },{write:true}));
  }
  app.get(base+'/rollback/plan',query(z.strictObject({...place,request:uuid})),req=>security.run(req,async client=>{
    const {school,year,request}=req.query;
    await schoolScope(client,req.query,leadership);
    const {rows:[{items}]}=await client.query('select app.rollback_plan($1,$2,$3) as items',[school,year,request]);
    return items.map(item=>({...item,payload:redact(item.payload)}));
  }));
  write('/rollback',['director'],{ session:uuid,reason:z.string().trim().min(1).max(2000),reported:z.boolean().default(false) },async (client,input)=>
    (await client.query('select app.request_reported_rollback($1,$2,$3,$4,$5) as id',
      [input.school,input.year,input.session,input.reason,input.reported])).rows[0]);
  write('/rollback/approve',['coordinator'],{request:uuid,items:z.array(z.string().regex(/^[1-9][0-9]{0,17}$/)).min(1).max(5000).optional()},
    async (client,input)=>(await client.query('select app.approve_session_rollback($1,$2,$3,$4) as changes',
      [input.school,input.year,input.request,input.items])).rows[0]);
  app.get(base+'/hardware-requests',query(z.strictObject(place)),req=>security.run(req,async client=>{
    const {school,year}=req.query;
    await schoolScope(client,req.query,['director']);
    return (await client.query(`select id,user_id,app.current_user() not in (user_id,requested_by) as can_approve
      from app.hardware_requests where (school_id,school_year_id)=($1,$2) and approved_at is null`,[school,year])).rows;
  }));
  write('/hardware-requests',['director'],{user:uuid},async (client,input)=>
    (await client.query('select app.request_hardware_setup($1,$2,$3) as id',[input.school,input.year,input.user])).rows[0]);
  write('/hardware-requests/approve',['director'],{request:uuid},async (client,input)=>{
    const secret=randomToken();
    await client.query('select app.approve_hardware_setup($1,$2,$3,$4,$5)',
      [input.school,input.year,input.request,hash(secret),seal(secret)]);
    return {queued:true};
  });
  write('/access',['coordinator'],{ user:uuid,action:z.enum(['recovery','hardware','first_setup','print_setup']) },async (client,input)=>{
    if (!(await client.query('select id from app.school_directory($1) where id=$2',[input.school,input.user])).rowCount)
      throw new Failure(404,'record_unavailable');
    const secret=randomToken();
    if (input.action==='hardware') await client.query('select app.issue_hardware_setup($1,$2,$3,$4)',
      [input.school,input.user,hash(secret),seal(secret)]);
    else if (input.action==='recovery') {
      await client.query('select app.issue_passkey_setup($1,$2,$3,true)',[input.user,hash(secret),seal(secret)]);
    } else {
      const print=input.action==='print_setup';
      const {rows:[{issued}]}=await client.query('select app.first_staff_setup($1,$2,$3,$4,true) as issued',
        [input.school,input.user,hash(secret),print?null:seal(secret)]);
      if (!issued) throw new Failure(409,'first_setup_unavailable');
      if (print) return {link:new URL('/#setup='+secret,process.env.PUBLIC_ORIGIN).href};
    }
    return {queued:true};
  });
}
