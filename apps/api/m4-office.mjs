import { z } from 'zod';
import { date,uuid } from '../../packages/domain/write.mjs';
import { body,query } from './routes.mjs';
import { Failure } from './request.mjs';
import { schoolScope } from './m3-school.mjs';

const place = { school:uuid,year:uuid };
const registrar = ['secretary','coordinator','director'];
const examOffice = ['secretary','director'];
const text = max => z.string().trim().min(1).max(max).refine(value=>value.isWellFormed()&&!value.includes(String.fromCharCode(0)));
const document = { student:uuid,form:z.enum(['report_card','certificate','attestation','diploma']),term:z.enum(['1','2']) };
const missing = () => new Failure(404,'record_unavailable');
const rows = async (client,statement,values) => (await client.query(statement,values)).rows;
const first = async (...args) => (await rows(...args))[0];
const done = async (...args) => { await rows(...args); return { saved:true }; };
const pupilList = (client,[school,year],search='') =>
  rows(client,'select * from app.register_pupils($1,$2,$3)',[school,year,search]);

const examCommand = z.discriminatedUnion('action',[
  z.strictObject({...place,period:uuid,action:z.literal('create'),kind:z.enum(['makeup','class','final','matura']),
    term:z.enum(['june','august','other']),starts:date,ends:date,format:text(160).optional()}),
  z.strictObject({...place,period:uuid,action:z.literal('commission'),user:uuid,duty:z.enum(['chair','member','examiner'])}),
  z.strictObject({...place,period:uuid,action:z.literal('register'),student:uuid,subject:uuid}),
  z.strictObject({...place,period:uuid,action:z.literal('result'),student:uuid,subject:uuid,
    grade:z.number().int().min(1).max(5).optional(),points:z.number().min(0).max(100).optional(),passed:z.boolean()}),
  z.strictObject({...place,period:uuid,action:z.enum(['open','close','cancel'])}),
]);

export function registerOfficeRoutes(app,prefix,{security}) {
  const base = prefix+'/school-office';
  function read(path,roles,shape,handler) {
    app.get(base+path,query(z.strictObject({...place,...shape})),(req,reply)=>security.run(req,async client=>{
      await schoolScope(client,req.query,roles,{historical:true});
      return handler(client,[req.query.school,req.query.year],req.query,reply);
    }));
  }
  function command(path,roles,shape,handler) {
    app.post(base+path,body(z.strictObject({...place,...shape})),req=>security.run(req,async client=>{
      await schoolScope(client,req.body,roles);
      return handler(client,[req.body.school,req.body.year],req.body);
    },{write:true}));
  }

  read('/register',registrar,{search:z.string().trim().max(120).default('')},async (client,args,input)=>({
    pupils:await pupilList(client,args,input.search),
    classes:await rows(client,'select id,label from classes where (school_id,school_year_id)=($1,$2) order by grade_level,label',args),
    transfers:await rows(client,'select * from app.transfer_inbox($1,$2)',args),
  }));
  read('/register/pupil',registrar,{student:uuid},async (client,[school,year],{student})=>{
    const history=await rows(client,'select * from app.enrolment_history($1,$2)',[school,student]);
    if (!history.length) throw missing();
    const marks=await rows(client,'select * from app.transferred_marks($1,$2,$3)',[school,year,student]);
    const details=await first(client,'select * from app.pupil_card_details($1) where exists(select from students where id=$1 and school_id=$2)',[student,school]);
    return {history,marks,details};
  });
  read('/register/destinations',['secretary'],{destination:uuid.optional()},(client,args,{destination})=>
    rows(client,'select * from app.transfer_destinations($1,$2,$3)',[...args,destination ?? null]));
  command('/register/enrol',['secretary'],{
    id:uuid,class:uuid,job:z.string().trim().regex(/^[A-Z0-9]{16}$/),first:text(120),last:text(120),date,
    roll:z.number().int().min(1).max(999).optional(),birth:date.optional(),address:text(300).optional(),
  },(client,args,input)=>first(client,'select app.enrol_pupil($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as id',
    [...args,input.id,input.class,input.job,input.first,input.last,input.date,input.roll,input.birth,input.address]));
  command('/register/leave',['secretary'],{student:uuid,date,status:z.enum(['left','completed']),reason:text(300)},
    (client,args,input)=>done(client,'select app.leave_school($1,$2,$3,$4,$5,$6)',
      [...args,input.student,input.date,input.status,input.reason]));
  command('/register/transfer',['secretary'],{student:uuid,class:uuid,date},
    (client,args,input)=>first(client,'select app.register_transfer($1,$2,$3,$4,$5) as id',
      [...args,input.student,input.class,input.date]));
  command('/register/transfer/decision',['secretary'],{ transfer:uuid,action:z.enum(['accept','rejected','withdrawn']) },
    async (client,args,{transfer,action})=>{
      try { return await done(client,'select app.decide_register_transfer($1,$2,$3,$4)',[...args,transfer,action]); }
      catch (error) {
        if (error.code==='P0002') throw missing();
        throw error;
      }
    });

  read('/exams',examOffice,{period:uuid.optional()},async (client,args,{period})=>{
    const periods=await rows(client,`select id,kind,term,starts_on,ends_on,status,recording_format
      from exam_periods where (school_id,school_year_id)=($1,$2) order by starts_on desc,id`,args);
    if (!period) return {periods};
    const selected=periods.find(item=>item.id===period);
    if (!selected) throw missing();
    const commission=await rows(client,`select m.user_id,m.duty,u.first_name,u.last_name from exam_commission_members m
      join users u on u.id=m.user_id where (m.school_id,m.period_id)=($1,$2) order by m.duty,u.last_name`,[args[0],period]);
    const staff=selected.status==='planned'?await rows(client,`select id,first_name,last_name from app.school_directory($1)
      where roles && array['teacher','class_teacher','director']::member_role[] order by last_name,first_name`,[args[0]]):[];
    const entries=await rows(client,`select e.student_id,e.subject_id,c.label as class_label,sub.name as subject,
      p.first_name,p.last_name,r.grade,r.points,r.passed
      from app.exam_entries e join classes c on c.id=e.class_id join subjects sub on sub.id=e.subject_id
      left join students p on p.id=e.student_id
      left join exam_results r on (r.school_id,r.period_id,r.student_id,r.subject_id)=(e.school_id,e.period_id,e.student_id,e.subject_id)
      where (e.school_id,e.period_id)=($1,$2) order by c.label,p.last_name,e.student_id,sub.name`,[args[0],period]);
    const candidates=selected.status==='open'?await rows(client,`select c.* from app.exam_candidates($1,$2,$3) c
      where not exists(select from app.exam_entries e where (e.period_id,e.student_id,e.subject_id)=($3,c.student_id,c.subject_id))
      order by c.last_name,c.first_name,c.subject limit 250`,[...args,period]):[];
    return {periods,selected,commission,staff,entries,candidates};
  });
  app.post(base+'/exams',body(examCommand),req=>security.run(req,async client=>{
    await schoolScope(client,req.body,examOffice);
    const {school,year,period,action,...data}=req.body;
    if (action==='create' && ['final','matura'].includes(data.kind) && !data.format) throw new Failure(400,'invalid_input');
    return done(client,'select app.save_exam($1,$2,$3,$4,$5)',[school,year,period,action,data]);
  },{write:true}));

  read('/documents',examOffice,{search:z.string().trim().max(120).default('')},async (client,args,{search})=>({
    pupils:await pupilList(client,args,search),
    documents:await rows(client,`select d.id,d.student_id,d.status,d.issued_at,n.form_type,n.serial_no,
      a.content->>'name' as name,a.content->>'term' as term,a.duplicate_of,a.cancel_reason,a.cancelled_at,
      concat_ws(' ',u.first_name,u.last_name) as issuer,a.pdf is not null as ready,a.render_attempts>=3 as failed
      from public_documents d join document_serials n on n.id=d.document_serial_id
      join app.document_artifacts a on a.id=d.id left join users u on u.id=d.issued_by
      where (d.school_id,n.school_year_id)=($1,$2) order by n.serial_no desc limit 100`,args),
  }));
  const demo=process.env.D3_DEMO_DOCUMENTS!=='0';
  read('/documents/preview',examOffice,document,async (client,args,input)=>{
    const row=await first(client,'select app.document_input($1,$2,$3,$4,$5) as content',
      [...args,input.student,input.form,input.term]);
    return { ...row,demo };
  });
  command('/documents/issue',['secretary'],{...document,id:uuid,script:z.enum(['cyrl','latn']),duplicate:uuid.optional()},
    (client,args,input)=>first(client,'select app.issue_document($1,$2,$3,$4,$5,$6,$7,$8,$9) as id',
      [...args,input.student,input.form,input.term,input.id,input.script,demo,input.duplicate ?? null]));
  command('/documents/cancel',['director'],{id:uuid,reason:text(2000)},
    (client,args,input)=>done(client,'select app.cancel_document($1,$2,$3,$4)',[...args,input.id,input.reason]));
  read('/documents/pdf',examOffice,{id:uuid},async (client,args,{id},reply)=>{
    const result=await first(client,`select a.pdf,n.serial_no,a.render_attempts from public_documents d
      join document_serials n on n.id=d.document_serial_id join app.document_artifacts a on a.id=d.id
      where (d.school_id,n.school_year_id,d.id)=($1,$2,$3)`,[...args,id]);
    if (!result) throw missing();
    if (!result.pdf) throw new Failure(409,result.render_attempts>=3?'document_render_failed':'document_pending');
    return reply.type('application/pdf').header('content-disposition','attachment; filename="dnevnik3-'+result.serial_no+'.pdf"').send(result.pdf);
  });

  read('/teacher-summary',['director'],{},(client,args)=>rows(client,`select u.id,u.first_name,u.last_name,
    count(distinct t.id)::int as assignments,count(distinct t.class_id)::int as classes,
    (select count(*)::int from lessons l where (l.school_id,l.school_year_id,l.teacher_id)=($1,$2,u.id)
      and l.deleted_at is null) as lessons
    from app.school_directory($1) u left join teaching_assignments t on t.teacher_id=u.id and t.school_id=$1
      and exists(select from classes c where c.id=t.class_id and c.school_year_id=$2)
    where u.roles && array['teacher','class_teacher']::member_role[]
    group by u.id,u.first_name,u.last_name order by u.last_name,u.first_name`,args));
}
