import { z } from 'zod';
import { date,uuid } from '../../packages/domain/write.mjs';
import { body,query } from './routes.mjs';
import { Failure,hash,randomToken } from './request.mjs';
import { seal } from '../../packages/domain/deployment.mjs';
import { schoolScope } from './m3-school.mjs';

const place = {school:uuid,year:uuid};
const leadership = ['director','coordinator'];
const types = ['lessons','grades','absences','change_requests','subjects','classes','staff_members','class_groups',
  'teaching_assignments','timetable_versions','calendar_days','inspection_remarks','inspection_replies','support_notes','session_rollbacks'];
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
        u.first_name,u.last_name from audit_log l left join users u on u.id=l.actor_id
      where l.school_id=$1 and l.school_year_id=$2 and ($3::uuid is null or l.session_id=$3)
        and ($4::uuid is null or l.actor_id=$4) and ($5::text is null or l.table_name=$5)
        and ($6::date is null or l.at>=($6::date::timestamp at time zone 'Europe/Belgrade'))
        and ($7::date is null or l.at<(($7::date+1)::timestamp at time zone 'Europe/Belgrade'))
        and ($8::uuid is null or coalesce(l.payload->1->>'class_id',l.payload->0->>'class_id',
          case when l.table_name='classes' then l.row_id::text end)=$8::text)
        and ($9::bigint is null or l.id<$9)
      order by l.id desc limit 101`,
    [filters.school,filters.year,filters.session,filters.actor,filters.type,filters.from,filters.to,filters.class,filters.before]);
    const {rows:[status]}=await client.query(`select app.verify_school_audit($1,$2,'staff') as staff,
      app.verify_school_audit($1,$2,'parent') as parent`,[filters.school,filters.year]);
    const {rows:rollbacks}=await client.query(`select id,session_id,requested_at,approved_at,operation_count,
      requested_by=app.current_user() as own from app.session_rollbacks
      where school_id=$1 and school_year_id=$2 order by requested_at desc limit 100`,[filters.school,filters.year]);
    const cursor=rows.length>100?rows[99].id:null;
    return {rows:rows.slice(0,100).map(row=>({...row,payload:redact(row.payload)})),status,rollbacks,cursor};
  }));
  function write(path,roles,shape,handler) {
    app.post(base+path,body(z.strictObject({...place,...shape})),req=>security.run(req,async client=>{
      await schoolScope(client,req.body,roles);
      return handler(client,req.body);
    },{write:true}));
  }
  write('/rollback',['director'],{ session:uuid,reason:z.string().trim().min(1).max(2000) },async (client,input)=>
    (await client.query('select app.request_session_rollback($1,$2,$3,$4) as id',[input.school,input.year,input.session,input.reason])).rows[0]);
  write('/rollback/approve',['coordinator'],{ request:uuid },async (client,input)=>
    (await client.query('select app.approve_session_rollback($1,$2,$3) as changes',[input.school,input.year,input.request])).rows[0]);
  write('/access',['coordinator'],{ user:uuid,action:z.enum(['recovery','hardware']) },async (client,input)=>{
    if (!(await client.query('select id from app.school_directory($1) where id=$2',[input.school,input.user])).rowCount)
      throw new Failure(404,'record_unavailable');
    const secret=randomToken();
    if (input.action==='hardware') await client.query('select app.issue_hardware_setup($1,$2,$3,$4)',
      [input.school,input.user,hash(secret),seal(secret)]);
    else await client.query('select app.issue_passkey_setup($1,$2,$3,true)',[input.user,hash(secret),seal(secret)]);
    return {queued:true};
  });
}
