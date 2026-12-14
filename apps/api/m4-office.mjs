import { demoRateAddress } from './public-demo.mjs';
import { demoBuild as demo } from '../../packages/domain/build-mode.mjs';
import { z } from 'zod';
import { date,uuid } from '../../packages/domain/write.mjs';
import { body,query } from './routes.mjs';
import { Failure,hash } from './request.mjs';
import { schoolScope } from './m3-school.mjs';

const place = { school:uuid,year:uuid };
const registrar = ['secretary','coordinator','director'];
const examOffice = ['secretary','director'];
const personName = max => z.string().refine(value=>value.isWellFormed()&&!/[\p{Cc}\u202A-\u202E\u2066-\u2069]/u.test(value)).pipe(z.string().trim().min(1).max(max));
const text = max => z.string().trim().min(1).max(max).refine(value=>value.isWellFormed()&&!value.includes(String.fromCharCode(0)));
const document = { student:uuid,form:z.enum(['report_card','certificate','attestation','diploma']),term:z.enum(['1','2']).optional() };
const missing = () => new Failure(404,'record_unavailable');
const rows = async (client,statement,values) => (await client.query(statement,values)).rows;
const first = async (...args) => (await rows(...args))[0];
const done = async (...args) => { await rows(...args); return { saved:true }; };
const pupilList = (client,[school,year],search='') =>
  rows(client,'select * from app.register_pupils($1,$2,$3)',[school,year,search]);

const examResult = {
  student:uuid,subject:uuid,grade:z.number().int().min(1).max(5).optional(),
  points:z.number().min(0).max(100).optional(),passed:z.boolean(),
};
const exam = { ...place,period:uuid };
const examCommand = z.discriminatedUnion('action',[
  z.strictObject({...exam,action:z.literal('create'),kind:z.enum(['makeup','class','final','matura']),
    term:z.enum(['june','august','other']),starts:date,ends:date,format:text(160).optional()}),
  z.strictObject({...exam,action:z.literal('commission'),user:uuid,duty:z.enum(['chair','member','examiner'])}),
  z.strictObject({...exam,action:z.literal('remove_commission'),user:uuid}),
  z.strictObject({...exam,action:z.literal('register'),student:uuid,subject:uuid}),
  z.strictObject({...exam,action:z.literal('result'),...examResult}),
  z.strictObject({...exam,action:z.literal('confirm'),student:uuid,subject:uuid,
    version:z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}(?::\d{2})?$/)}),
  z.strictObject({...exam,action:z.literal('request_correction'),request:uuid,reason:text(300),...examResult}),
  z.strictObject({...exam,action:z.literal('request_cancel'),request:uuid,reason:text(300)}),
  z.strictObject({...exam,action:z.literal('approve_change'),request:uuid}),
  z.strictObject({...exam,action:z.literal('cancel'),reason:text(300)}),
  z.strictObject({...exam,action:z.enum(['open','close'])}),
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
      return handler(client,[req.body.school,req.body.year],req.body,req);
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
    const finals=await rows(client,'select * from app.pupil_final_history($1,$2)',[student,school]);
    return {history,marks,details,finals};
  });
  read('/register/destinations',['secretary'],{
    destination:uuid.optional(),search:z.string().trim().max(120).default(''),
    page:z.coerce.number().int().min(0).max(10000).default(0),
  },async (client,args,{destination,search,page})=>{
    if (destination) return rows(client,'select * from app.transfer_destinations($1,$2,$3)',[...args,destination]);
    const schools=await rows(client,'select * from app.search_transfer_schools($1,$2,$3)',[args[0],search,page]);
    return {schools:schools.slice(0,25),more:schools.length>25};
  });
  command('/register/enrol',['secretary'],{
    id:uuid,class:uuid,job:z.string().trim().regex(/^[A-Z0-9]{16}$/),first:personName(120),last:personName(120),date,
    roll:z.number().int().min(1).max(999).optional(),birth:date.optional(),address:text(300).optional(),
  },(client,args,input)=>first(client,'select app.enrol_pupil($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as id',
    [...args,input.id,input.class,input.job,input.first,input.last,input.date,input.roll,input.birth,input.address]));
  command('/register/leave',['secretary'],{student:uuid,date,status:z.enum(['left','completed']),reason:text(300)},
    (client,args,input)=>done(client,'select app.leave_school($1,$2,$3,$4,$5,$6)',
      [...args,input.student,input.date,input.status,input.reason]));
  command('/register/transfer',['secretary'],{student:uuid,class:uuid.optional(),destination:uuid.optional(),date},
    (client,args,input)=>{
      if (Boolean(input.destination)===Boolean(input.class)) throw new Failure(400,'invalid_input');
      const sql=input.destination?'select app.propose_school_transfer($1,$2,$3,$4,$5) as id':
        'select app.register_transfer($1,$2,$3,$4,$5) as id';
      return first(client,sql,[...args,input.student,input.destination??input.class,input.date]);
    });
  command('/register/transfer/decision',['secretary'],{transfer:uuid,action:z.enum(['accept','rejected','withdrawn']),class:uuid.optional()},
    async (client,args,{transfer,action,class:room})=>{
      try { return await done(client,'select app.decide_register_transfer($1,$2,$3,$4,$5)',[...args,transfer,action,room??null]); }
      catch (error) {
        if (error.code==='P0002') throw missing();
        throw error;
      }
    });

  app.get(base+'/exams',query(z.strictObject({...place,period:uuid.optional(),
    search:z.string().trim().max(120).default(''),page:z.coerce.number().int().min(0).max(10000).default(0),
  })),req=>security.run(req,async client=>{
    const {school,year,period,search,page}=req.query;
    const {workspace}=await first(client,'select app.exam_workspace($1,$2,$3,$4,$5) as workspace',
      [school,year,period??null,search,page]);
    if (!workspace) throw missing();
    return workspace;
  }));
  app.post(base+'/exams',body(examCommand),req=>security.run(req,async client=>{
    const {school,year,period,action,...data}=req.body;
    if (action==='create' && ['final','matura'].includes(data.kind) && !data.format) throw new Failure(400,'invalid_input');
    return done(client,'select app.save_exam($1,$2,$3,$4,$5)',[school,year,period,action,data]);
  },{write:true}));

  read('/documents',examOffice,{search:z.string().trim().max(120).default('')},async (client,args,{search})=>({
    pupils:(await pupilList(client,args,search)).filter((row,index,list)=>list.findIndex(item=>item.id===row.id)===index),
    classes:await rows(client,'select id,label from classes where (school_id,school_year_id)=($1,$2) order by grade_level,label',args),
    importedDocuments:await rows(client,'select * from app.jisp_documents($1,$2)',args),
    documents:await rows(client,`select d.id,d.student_id,d.status,d.issued_at,n.form_type,n.serial_no,
      a.content->>'name' as name,a.content->>'term' as term,a.duplicate_of,
      original_serial.serial_no as original_number,a.cancel_reason,a.cancelled_at,
      concat_ws(' ',u.first_name,u.last_name) as issuer,a.pdf is not null as ready,a.render_attempts>=3 as failed
      from public_documents d join document_serials n on n.id=d.document_serial_id
      join app.document_artifacts a on a.id=d.id left join users u on u.id=d.issued_by
      left join public_documents original on original.id=a.duplicate_of
      left join document_serials original_serial on original_serial.id=original.document_serial_id
      where (d.school_id,n.school_year_id)=($1,$2) order by d.issued_at desc,d.id limit 100`,args),
  }));
  read('/documents/preview',examOffice,document,async (client,args,input)=>{
    if (['certificate','report_card'].includes(input.form) && !input.term) throw new Failure(400,'invalid_input');
    const row=await first(client,'select app.document_input($1,$2,$3,$4,$5) as content',
      [...args,input.student,input.form,input.term]);
    return { ...row,demo };
  });
  command('/documents/issue',['secretary'],{...document,id:uuid,script:z.enum(['cyrl','latn']),duplicate:uuid.optional()},
    (client,args,input,req)=>{
      const values=[...args,input.student,input.form,input.term,input.id,input.script];
      if (process.env.D3_PUBLIC_DEMO==='1') return first(client,
        'select app.issue_public_demo_document($1,$2,$3,$4,$5,$6,$7,$8,$9) as id',[...values,input.duplicate??null,hash(demoRateAddress(req.ip))]);
      return first(client,'select app.issue_document($1,$2,$3,$4,$5,$6,$7,$8,$9) as id',
        [...values,demo,input.duplicate??null]);
    });
  command('/documents/issue/class',['secretary'],{
    class:uuid,id:uuid,form:z.enum(['report_card','certificate','attestation']),term:document.term,script:z.enum(['cyrl','latn']),
  },(client,args,input)=>first(client,'select app.issue_class_documents($1,$2,$3,$4,$5,$6,$7,$8) as issued',
    [...args,input.class,input.id,input.form,input.term,input.script,demo]));
  command('/documents/cancel',['director'],{id:uuid,reason:text(2000)},
    (client,args,input)=>done(client,'select app.cancel_document($1,$2,$3,$4)',[...args,input.id,input.reason]));
  command('/documents/retry',examOffice,{id:uuid},
    (client,args,{id})=>done(client,'select app.retry_document($1,$2,$3)',[...args,id]));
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
