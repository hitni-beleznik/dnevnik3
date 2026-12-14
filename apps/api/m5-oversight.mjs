import { demoBuild } from '../../packages/domain/build-mode.mjs';
import { z } from 'zod';
import { uuid } from '../../packages/domain/write.mjs';
import { body,noInput,params,query } from './routes.mjs';
import { Failure } from './request.mjs';
import { translate } from '../../packages/domain/serbian.mjs';
import { codebook } from '../../packages/domain/codebook.mjs';

const level=z.enum(['primary','secondary','other']);
const period=z.strictObject({year:uuid,term:z.enum(['1','2'])});
const filters=period.extend({level:level.optional(),city:z.string().min(1).max(160).optional(),format:z.enum(['csv']).optional(),script:z.enum(['cyrl','latn']).optional()});
const metrics=['pupils','logged','planned','under_minimum','unjustified','closed','classes','pending_exams','open_remarks'];
const schoolMetrics=['name','level','city',...metrics];
const headers=['Школа','Врста школе','Општина','Ученици','Уписани часови','Планирани часови',
  'Ученици са премало оцена','Неоправдани изостанци','Закључена одељења','Одељења',
  'Испити на чекању','Примедбе без одговора'];
const disclosure='Бројеви ученика, изостанака и испита заокружени на 5 ради заштите приватности';
const sensitive=new Set(['pupils','under_minimum','unjustified','pending_exams']);
const levels={primary:'Основна',secondary:'Средња',other:'Друга'};

function csvCell(value) {
  const raw=String(value??'');
  const safe=/^[\s\uFEFF]*[=+@-]|^[\t\r\n]/u.test(raw) ? "'"+raw : raw;
  return '"'+safe.replaceAll('"','""')+'"';
}

export function oversightRoutes(app,prefix,{security}) {
  const base=prefix+'/oversight';
  const get=(path,schema,work)=>app.get(base+path,schema,(req,reply)=>security.run(req,client=>work(client,req,reply)));
  get('',noInput,async client=>(await client.query('select app.oversight_context() as context')).rows[0].context);
  const audit = client => demoBuild
    ? client.query("select set_config('app.audit_oversight','on',true)") : undefined;
  get('/region/:region',params(['region'],filters),async (client,req,reply)=>{
    await audit(client);
    const {region}=req.params;
    const {year,term,level,city,format,script}=req.query;
    const {rows:[result]}=await client.query(
      'select app.regional_overview($1,$2,$3,$4,$5) as schools,app.regional_oversight_tiles($1,$2,$3) as tiles',
      [region,year,term,level,city]);
    if (format==='csv') {
      const t=script==='latn'?translate:value=>value;
      const lines=[[...headers,disclosure].map(value=>csvCell(t(value))).join(','),...result.schools.map(row=>
        schoolMetrics.map(key=>csvCell(key==='level'?t(levels[row.level]):row.structural_zero&&row[key]===0&&sensitive.has(key)?'—':row[key]===null&&metrics.includes(key)?t('скривено'):
          typeof row[key]==='string'?t(row[key]):row[key])).concat(csvCell('')).join(','))];
      return reply.type('text/csv; charset=utf-8').header('content-disposition','attachment; filename="dnevnik-region.csv"')
        .send('\uFEFF'+lines.join('\r\n'));
    }
    const { schools,tiles }=result;
    return {schools,...tiles};
  });
  get('/region/:region/school/:school',params(['region','school'],period),async (client,req)=>{
    const {region,school}=req.params;
    const {year,term}=req.query;
    const {rows}=await client.query('select * from app.regional_inspections($1,$2,$3,$4)',[region,year,term,school]);
    return {remarks:rows};
  });
  get('/national',query(period),async (client,req)=>{
    await audit(client);
    return (await client.query('select app.national_overview($1,$2) as overview',[req.query.year,req.query.term])).rows[0].overview;
  });
  get('/calendar',query(z.strictObject({year:uuid})),async (client,{query:{year}})=>{
    if (!(await client.query("select app.has_role(null,'ministry') as allowed")).rows[0].allowed)
      throw new Failure(403,'permission_denied');
    return (await client.query('select day,kind,follows_weekday from calendar_days where school_id is null and school_year_id=$1 order by day',[year])).rows;
  });
  get('/codebooks',query(z.strictObject({year:uuid,school:uuid.optional()})),async (client,{query:{year,school}})=>{
    const {rows:[access]}=await client.query("select app.has_role(null,'ministry') or app.has_role($1,'coordinator','director') as allowed",[school]);
    if (!access.allowed) throw new Failure(403,'permission_denied');
    const {rows:versions}=await client.query(`select id,version,entries,published_at
      from app.year_codebooks where year_id=$1 order by published_at desc,id`,[year]);
    const {rows:[adopted]}=await client.query('select version_id from app.school_codebooks where (school_id,year_id)=($1,$2)',[school,year]);
    const {rows:[period]}=await client.query('select starts_on>current_date as future from school_years where id=$1',[year]);
    return {versions,adopted:adopted?.version_id??null,future:period?.future??false};
  });
  app.post(base+'/codebooks',body(z.strictObject({year:uuid,version:z.string().trim().min(1).max(40),entries:codebook})),
    req=>security.run(req,async client=>(await client.query('select app.publish_year_codebook($1,$2,$3) as id',
      [req.body.year,req.body.version,req.body.entries])).rows[0],{write:true}));
  app.post(base+'/codebooks/adopt',body(z.strictObject({year:uuid,school:uuid,version:uuid})),
    req=>security.run(req,async client=>(await client.query('select app.adopt_year_codebook($1,$2,$3) as id',
      [req.body.school,req.body.year,req.body.version])).rows[0],{write:true}));
}
