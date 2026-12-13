import { z } from 'zod';
import { date,uuid } from '../../packages/domain/write.mjs';
import { body,query,noInput } from './routes.mjs';
import { Failure,hash } from './request.mjs';
import { seal } from '../../packages/domain/deployment.mjs';
import { importKinds,saveCalendar,saveMember,saveWorkload } from './m3-import.mjs';
import { dashboard } from './m3-dashboard.mjs';

const label = z.string().trim().min(1).max(80);
const note = z.string().trim().min(1).max(2000);
const place = { school:uuid,year:uuid };
const scopeInput = z.strictObject(place);
const withScope = shape => z.strictObject({ ...place,...shape });
const office = ['coordinator','director'];
const inspectors = [...office,'pedagogue','region'];
const denied = () => new Failure(403,'school_role_required');
const missing = () => new Failure(404,'record_unavailable');
const rows = async (client,statement,values) => (await client.query(statement,values)).rows;
const first = async (...args) => (await rows(...args))[0];

export async function schoolScope(client,{ school,year },roles,{historical=false}={}) {
  const match = await first(client,`
    select $1::uuid as school,y.id as year,y.starts_on,y.ends_on,y.term2_starts_on,
      app.has_role($1,'coordinator') as coordinator,app.has_role($1,'director') as director
    from school_years y where y.id=$2 and (y.is_current or $4) and (
      app.has_role($1,variadic $3::member_role[]) or
      ('region'=any($3) and app.has_regional_office() and app.can_inspect_school($1))
    )`,[school,year,roles,historical]);
  if (!match) throw denied();
  return match;
}

const classes = (client,[school,year]) => rows(client,`
  select id,label,grade_level,shift,class_teacher_id from classes
  where school_id=$1 and school_year_id=$2 order by grade_level,label`,[school,year]);

export function schoolRoutes(app,prefix,{ security }) {
  const base = prefix+'/school-office';
  const get = (path,roles,handler,filters=scopeInput) => app.get(base+path,query(filters),req=>security.run(req,async client=>{
    const scope = await schoolScope(client,req.query,roles);
    return handler(client,scope,req.query);
  }));
  const post = (path,roles,fields,handler) => app.post(base+path,body(withScope(fields)),req=>security.run(req,async client=>{
    const scope = await schoolScope(client,req.body,roles);
    return handler(client,scope,req.body);
  },{write:true}));

  app.get(base,noInput,req=>security.run(req,async client=>{
    const schools = await rows(client,`
      select s.id,s.name,s.level,app.has_role(s.id,'coordinator') as coordinator,
        app.has_role(s.id,'secretary') as secretary,app.has_role(s.id,'director') as director,
        app.has_role(s.id,'pedagogue') as pedagogue,s.id in (select app.my_exam_schools()) as commission,
        app.has_regional_office() and app.can_inspect_school(s.id) as region
      from schools s where app.has_role(s.id,'coordinator','director','pedagogue','secretary') or s.id in (select app.my_exam_schools())
        or app.has_regional_office() and app.can_inspect_school(s.id) order by s.name,s.id`);
    const years=await rows(client,'select id,label,starts_on,ends_on,is_current from school_years order by starts_on desc');
    return { schools,years,year:years.find(year=>year.is_current) };
  }));

  get('/setup',['coordinator'],async (client,{school,year})=>({
    classes:await classes(client,[school,year]),
    codebook:await rows(client,`select item->>'code' as code,item->>'name' as name from
      (select entries from codebook_versions where codebook='subjects' order by published_on desc,version desc limit 1) v,
      lateral jsonb_array_elements(case when jsonb_typeof(v.entries)='array' then v.entries else '[]' end) item`),
  }));
  app.post(base+'/setup',{...body(withScope({kind:z.enum(importKinds),csv:z.string().min(1).max(110000),
    confirm:z.boolean().default(false)})),handlerTimeout:5000},(req,reply)=>security.run(req,async (client,keys)=>{
    const { school,year,...input }=req.body;
    await schoolScope(client,req.body,['coordinator']);
    const fingerprint=hash(JSON.stringify(input));
    const args=[school,year,keys[0],fingerprint];
    await client.query('select app.lock_import_submission()');
    const duplicate=await first(client,`select id from app.csv_imports
      where (school_id,school_year_id,session_id,fingerprint)=($1,$2,$3,$4) and state<>'done'`,args);
    let id=duplicate?.id;
    if (!id) {
      const {pending}=await first(client,`select count(*)::int as pending from app.csv_imports
        where session_id=$1 and state<>'done'`,[keys[0]]);
      if (pending>=3) throw new Failure(429,'import_queue_full');
      ({id}=await first(client,`insert into app.csv_imports(school_id,school_year_id,session_id,fingerprint,envelope)
        values($1,$2,$3,$4,$5) returning id`,[...args,seal(JSON.stringify({keys,input}))]));
    }
    reply.code(202);
    return {id};
  },{write:true,budget:2000,isolated:true}));
  app.get(base+'/setup/result',{...query(withScope({id:uuid})),handlerTimeout:5000},req=>security.run(req,async client=>{
    const {school,year,id}=req.query;
    await schoolScope(client,req.query,['coordinator']);
    const job=await first(client,`select state,result from app.csv_imports where (school_id,school_year_id,id)=($1,$2,$3)`,[school,year,id]);
    if (!job) throw missing();
    return job;
  },{budget:2000,isolated:true}));

  get('/staff',[...office,'secretary'],async (client,{school,year,starts_on})=>({
    staff:await rows(client,`select d.id,d.first_name,d.last_name,d.roles::text[] as roles,m.workload from app.school_directory($1) d
      left join lateral (select workload from staff_members where school_id=$1 and user_id=d.id and starts_on<=$2
        and (ends_on is null or ends_on>=$2) order by starts_on desc limit 1) m on true
      order by d.last_name,d.first_name,d.id`,[school,starts_on]),
    classes:await rows(client,`select c.id,c.label,c.class_teacher_id,
      app.has_confirmed_class_teacher_health_access(c.id,c.class_teacher_id) as confirmed
      from classes c where c.school_id=$1 and c.school_year_id=$2 order by c.grade_level,c.label`,[school,year]),
  }));
  post('/staff',['coordinator'],{ user:uuid,workload:z.number().min(0).max(100) },async (client,{school,starts_on},{user,workload})=>{
    if (!(await first(client,'select id from app.school_directory($1) where id=$2',[school,user]))) throw missing();
    await saveWorkload(client,{school,user,workload,starts:starts_on});
    return {saved:true};
  });
  post('/class-teacher',office,{ class:uuid,user:uuid,confirm:z.boolean() },async (client,scope,input)=>{
    if (input.confirm?!scope.director:!scope.coordinator) throw denied();
    if (!(await first(client,'select id from classes where (id,school_id,school_year_id)=($1,$2,$3)',
      [input.class,scope.school,scope.year]))) throw missing();
    if (input.confirm) await client.query('select app.confirm_class_teacher_health_access($1,$2)',[input.class,input.user]);
    else {
      await client.query('select app.lock_school_setup($1)',[scope.school]);
      await client.query(`update memberships set active=true where school_id=$1 and user_id=$2 and role='class_teacher' and not active`,
        [scope.school,input.user]);
      await client.query(`insert into memberships(school_id,user_id,role)
        select $1,id,'class_teacher' from app.school_directory($1) where id=$2 and 'teacher'=any(roles)
          and not exists(select from memberships where school_id=$1 and user_id=$2 and role='class_teacher')`,[scope.school,input.user]);
      const result = await client.query(`
        update classes c set class_teacher_id=$4 where (id,school_id,school_year_id)=($1,$2,$3)
        and exists(select from app.school_directory($2) where id=$4 and 'class_teacher'=any(roles))`,
      [input.class,scope.school,scope.year,input.user]);
      if (!result.rowCount) throw missing();
    }
    return {saved:true};
  });

  get('/groups',office,async (client,{school,year})=>({
    classes:await classes(client,[school,year]),
    groups:await rows(client,`select g.id,g.class_id,g.name from class_groups g join classes c on c.id=g.class_id
      where g.school_id=$1 and c.school_year_id=$2 order by g.name`,[school,year]),
    members:await rows(client,`select m.group_id,m.student_id,m.starts_on,m.ends_on from class_group_members m
      join class_groups g on g.id=m.group_id join classes c on c.id=g.class_id where m.school_id=$1 and c.school_year_id=$2`,[school,year]),
    pupils:await rows(client,`select distinct e.class_id,s.id,s.first_name,s.last_name from enrollments e
      join students s on s.id=e.student_id join classes c on c.id=e.class_id
      where e.school_id=$1 and c.school_year_id=$2 and e.status='active' order by s.last_name,s.first_name`,[school,year]),
  }));
  post('/groups',['coordinator'],{ id:uuid.optional(),class:uuid,name:label },async (client,{school,year},input)=>{
    const args = [school,year,input.class,input.name];
    const found = input.id?await first(client,`update class_groups g set name=$4 from classes c
      where (g.school_id,c.school_year_id,g.class_id,g.id)=($1,$2,$3,$5) and c.id=g.class_id returning g.id`,[...args,input.id]):
      await first(client,`insert into class_groups(school_id,class_id,name)
        select school_id,id,$4 from classes where (school_id,school_year_id,id)=($1,$2,$3)
        on conflict(class_id,name) do update set name=excluded.name returning id`,args);
    if (!found) throw missing();
    return found;
  });
  post('/group-members',['coordinator'],{ group:uuid,student:uuid,from:date,to:date.optional() },async (client,{school,year},input)=>{
    if (!(await first(client,`select g.id from class_groups g join classes c on c.id=g.class_id
      where (g.school_id,c.school_year_id,g.id)=($1,$2,$3)`,[school,year,input.group]))) throw missing();
    await saveMember(client,{school,...input});
    return {saved:true};
  });

  get('/calendar',office,async (client,{school,year})=>rows(client,`
    select day,kind,follows_weekday,school_id is not null as local from calendar_days
    where school_year_id=$2 and (school_id is null or school_id=$1)
    order by day,(school_id is not null) desc`,[school,year]));
  get('/calendar/proposals',office,async (client,{school,year})=>
    rows(client,'select * from app.pending_calendar_days($1,$2)',[school,year]));
  post('/calendar',['coordinator'],{ date,kind:z.enum(['school','holiday','saturday_as']),weekday:z.number().int().min(1).max(5).optional() },
    async (client,scope,input)=>({action:await saveCalendar(client,{...scope,...input})}));
  post('/calendar/remove',['coordinator'],{ date },async (client,scope,input)=>({
    action:await saveCalendar(client,{...scope,...input}),
  }));
  post('/calendar/approve',['director'],{ id:uuid },async (client,{school,year},{id})=>{
    await client.query('select app.approve_calendar_day($1,$2,$3)',[school,year,id]);
    return {saved:true};
  });

  get('/timetable',office,async (client,{school,year})=>({
    version:(await first(client,'select app.timetable_version($1,$2) as version',[school,year])).version,
    slots:await rows(client,'select * from app.read_timetable($1,$2)',[school,year]),
    assignments:await rows(client,`
      select a.id,a.class_id,a.teacher_id,c.label,s.name as subject,s.short_name,u.first_name,u.last_name,g.name as group_name
      from teaching_assignments a join classes c on c.id=a.class_id join subjects s on s.id=a.subject_id join users u on u.id=a.teacher_id
      left join class_groups g on g.id=a.group_id
      where a.school_id=$1 and c.school_year_id=$2 order by c.grade_level,c.label,s.name,u.last_name`,[school,year]),
  }));
  post('/timetable',['coordinator'],{ id:uuid.optional(),assignment:uuid,weekday:z.number().int().min(1).max(6),
    period:z.number().int().min(0).max(12),shift:z.enum(['morning','afternoon']),room:label.optional(),from:date,to:date.optional() },
  async (client,{school,year},input)=>first(client,'select app.save_timetable_slot($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as changed',
    [school,year,input.id,input.assignment,input.weekday,input.period,input.shift,input.room,input.from,input.to]));
  post('/timetable/remove',['coordinator'],{ id:uuid },async (client,{school,year},input)=>
    first(client,'select app.remove_timetable_slot($1,$2,$3) as changed',[school,year,input.id]));
  post('/timetable/publish',['coordinator'],{},async (client,{school,year})=>
    first(client,'select app.publish_timetable($1,$2) as version',[school,year]));

  post('/expire-request',office,{ id:uuid },async (client,{school,year},{id})=>{
    const result=await first(client,'select app.expire_change_request($1,$2,$3) as expired',[school,year,id]);
    if (!result.expired) throw new Failure(409,'register_rule');
    return result;
  });

  get('/dashboard',['director'],dashboard,withScope({ metric:z.enum(['lessons','grades','absences','requests']).optional() }));
  get('/inspection',inspectors,async (client,{school,year})=>({
    classes:await classes(client,[school,year]),
    remarks:await rows(client,`select r.id,c.label,r.body,r.created_at,coalesce(
      (select jsonb_agg(jsonb_build_object('id',p.id,'body',p.body,'created_at',p.created_at) order by p.created_at,p.id)
        from inspection_replies p where p.remark_id=r.id),'[]') as replies
      from inspection_remarks r join classes c on c.id=r.class_id
      where r.school_id=$1 and c.school_year_id=$2 order by r.created_at desc,r.id`,[school,year]),
  }));
  post('/inspection',['region'],{ class:uuid,note },async (client,{school,year},input)=>{
    const found = await first(client,`insert into inspection_remarks(school_id,class_id,body)
      select school_id,id,$4 from classes where (school_id,school_year_id,id)=($1,$2,$3) returning id`,[school,year,input.class,input.note]);
    if (!found) throw missing();
    return found;
  });
  post('/inspection/reply',[...office,'pedagogue'],{ remark:uuid,note },async (client,{school,year},input)=>{
    const found = await first(client,`insert into inspection_replies(school_id,remark_id,body)
      select r.school_id,r.id,$4 from inspection_remarks r join classes c on c.id=r.class_id
      where (r.school_id,c.school_year_id,r.id)=($1,$2,$3) returning id`,[school,year,input.remark,input.note]);
    if (!found) throw missing();
    return found;
  });
  get('/support',['pedagogue'],async (client,{school,year})=>rows(client,`
    select distinct s.id,s.first_name,s.last_name,c.label,p.iop_level,n.flagged from enrollments e
    join classes c on c.id=e.class_id join students s on s.id=e.student_id
    left join student_private p on (p.school_id,p.student_id)=(e.school_id,e.student_id)
    left join lateral (select flagged from support_notes where (school_id,student_id)=($1,s.id) order by created_at desc,id desc limit 1) n on true
    where e.school_id=$1 and c.school_year_id=$2 and e.status='active'
    order by n.flagged desc nulls last,s.last_name,s.first_name`,[school,year]));
  get('/support/notes',['pedagogue'],async (client,{school},{student})=>rows(client,`
    select id,body,flagged,created_at from support_notes where (school_id,student_id)=($1,$2) order by created_at desc,id`,
  [school,student]),withScope({student:uuid}));
  post('/support',['pedagogue'],{student:uuid,flagged:z.boolean(),note},async (client,{school,year},input)=>{
    const found = await first(client,`insert into support_notes(school_id,student_id,flagged,body)
      select $1,$3,$4,$5 where exists(select from enrollments e join classes c on c.id=e.class_id
        where (e.school_id,c.school_year_id,e.student_id)=($1,$2,$3) and e.status='active') returning id`,
    [school,year,input.student,input.flagged,input.note]);
    if (!found) throw missing();
    return found;
  });
}
