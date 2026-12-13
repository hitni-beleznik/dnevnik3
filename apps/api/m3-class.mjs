import { z } from 'zod';
import { date,uuid } from '../../packages/domain/write.mjs';
import { body,params,noInput } from './routes.mjs';
import { Failure } from './request.mjs';

export function classOfficeRoutes(app,prefix,{security}) {
  const path=prefix+'/class-office';
  async function lead(client,id) {
    const {rows:[row]}=await client.query(`select id,school_id from classes where id=$1 and app.is_class_teacher(id)`,[id]);
    if (!row) throw new Failure(403,'class_teacher_required');
    return row;
  }
  app.get(path+'/:id',params(['id']),req=>security.run(req,async client=>{
    await lead(client,req.params.id);
    const args=[req.params.id];
    const {rows:minutes}=await client.query(`select id,kind,held_on,body from minutes where class_id=$1 and kind in ('parent_meeting','project')
      order by held_on desc,id`,args);
    const {rows:movement}=await client.query(`select e.id,s.first_name,s.last_name,e.enrolled_on,e.left_on,e.status,e.reason
      from enrollments e join students s on s.id=e.student_id where e.class_id=$1
      order by e.enrolled_on desc,s.last_name,s.first_name`,args);
    return {minutes,movement};
  }));
  function write(route,schema,handler) {
    app.post(path+route,body(z.strictObject(schema)),req=>security.run(req,client=>handler(client,req.body),{write:true}));
  }
  write('/minutes',{class:uuid,id:uuid,kind:z.enum(['parent_meeting','project']),date,note:z.string().trim().min(1).max(4000)},
    async (client,input)=>{
      const scope=await lead(client,input.class);
      const {rows:[result]}=await client.query(`insert into minutes(id,school_id,class_id,kind,held_on,body,author_id)
        select $1,$2,c.id,$4,$5,$6,app.current_user() from classes c join school_years y on y.id=c.school_year_id
        where c.id=$3 and $5::date between y.starts_on and y.ends_on
        on conflict(id) do nothing returning id`,[input.id,scope.school_id,scope.id,input.kind,input.date,input.note]);
      if (result) return result;
      const {rows:[existing]}=await client.query(`select id from minutes where (class_id,id,kind,held_on,body,author_id)=
        ($1,$2,$3,$4,$5,app.current_user())`,[scope.id,input.id,input.kind,input.date,input.note]);
      if (!existing) throw new Failure(409,'register_rule');
      return existing;
    });
  write('/monitors',{class:uuid,pupils:z.array(uuid).max(2).refine(values=>new Set(values).size===values.length)},async (client,input)=>{
    const scope=await lead(client,input.class);
    await client.query(`insert into class_monitor_overrides(school_id,class_id,pupils) values($1,$2,$3)
      on conflict(class_id) do update set pupils=excluded.pupils where class_monitor_overrides.pupils is distinct from excluded.pupils`,
    [scope.school_id,scope.id,input.pupils]);
    return {saved:true};
  });
  app.get(path+'/consultations',noInput,req=>security.run(req,async client=>{
    return (await client.query(`select s.id,s.name,c.availability from schools s
      left join staff_consultations c on c.school_id=s.id and c.user_id=app.current_user()
      where app.has_role(s.id,'teacher','class_teacher') order by s.name`)).rows;
  }));
  write('/consultations',{school:uuid,availability:z.string().trim().min(1).max(200)},async (client,input)=>{
    await client.query(`insert into staff_consultations(school_id,availability) values($1,$2)
      on conflict(school_id,user_id) do update set availability=excluded.availability
      where staff_consultations.availability is distinct from excluded.availability`,[input.school,input.availability]);
    return {saved:true};
  });
  app.get(path+'/previous/:id',params(['id'],z.strictObject({date})),req=>security.run(req,async client=>{
    const args=[req.params.id,req.query.date];
    const {rows:[{allowed}]}=await client.query('select app.owns_assignment($1) as allowed',args.slice(0,1));
    if (!allowed) throw new Failure(404,'assignment_unavailable');
    const {rows:[previous]}=await client.query(`select topic,lesson_date from lessons where assignment_id=$1
      and lesson_date<$2 and deleted_at is null order by lesson_date desc,period_no desc limit 1`,args);
    return previous??null;
  }));
}
