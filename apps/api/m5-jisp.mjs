import { createHash,createPrivateKey,createPublicKey,generateKeyPairSync,sign,verify } from 'node:crypto';
import { z } from 'zod';
import { uuid } from '../../packages/domain/write.mjs';
import { body,query } from './routes.mjs';
import { Failure } from './request.mjs';
import { jispBodyLimit } from '../../packages/domain/headers.mjs';

const text=max=>z.string().min(1).max(max).refine(value=>value.isWellFormed()&&!value.includes('\0'));
const nullable=value=>value.nullable();
const time=z.iso.datetime({offset:true});
const profile=z.string().regex(/^[A-Z0-9_-]{1,24}$/u).nullish();
const form=z.enum(['report_card','certificate','diploma','attestation']);
export const jispRecord=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('class'),class:text(120),grade:z.number().int().min(1).max(8),profile}),
  z.strictObject({type:z.literal('pupil'),id:uuid,firstName:text(120),lastName:text(120),job:text(64)}),
  z.strictObject({type:z.literal('enrolment'),pupil:uuid,class:text(120),grade:z.number().int().min(1).max(8),profile,
    from:z.iso.date(),to:nullable(z.iso.date()),roll:nullable(z.number().int().positive().max(32767)),
    status:z.enum(['active','left','completed']),reason:z.enum(['new','transfer','repeat'])}),
  z.strictObject({type:z.literal('final'),pupil:uuid,class:text(120),subject:text(120),subjectCode:profile,term:z.enum(['1','2']),
    value:nullable(z.number().int().min(1).max(5)),description:nullable(text(2000)),confirmedAt:time}),
  z.strictObject({type:z.literal('document'),id:uuid,pupil:uuid,form,issuerSchool:uuid.optional(),serial:z.string().regex(/^[1-9][0-9]{0,18}$/u),
    issuedAt:time,status:z.enum(['issued','cancelled']),duplicateOf:nullable(uuid),cancels:nullable(uuid)}),
]);
const digestPattern=z.string().regex(/^[a-f0-9]{64}$/u);
const manifest=z.strictObject({format:z.literal('dnevnik-jisp'),version:z.number().int(),source:uuid,year:text(40),
  exportedAt:time.optional(),signerKeyId:digestPattern.optional(),rows:z.number().int().nonnegative().optional(),
  files:z.array(z.strictObject({name:z.string().regex(/^(register|class-[0-9]+|common)\.jsonl$/u),
    sha256:digestPattern,rows:z.number().int().nonnegative().optional()})).min(1).max(2000)});
const part=text(jispBodyLimit).or(z.literal(''));
export const jispBundle=z.strictObject({manifest,signature:z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
  lines:part.optional(),parts:z.array(part).min(1).max(2000).optional()})
  .refine(bundle=>(bundle.lines===undefined)!==(bundle.parts===undefined));
const scope=z.strictObject({school:uuid,year:uuid});
const sha=value=>createHash('sha256').update(value,'utf8').digest('hex');
const keyId=key=>sha(key.export({type:'spki',format:'der'}));
const payloadKey=m=>[m.format,m.version,m.source,m.year,m.files.map(f=>[f.name,f.sha256])];
const signedBytes=m=>Buffer.from(JSON.stringify(m.exportedAt===undefined && m.signerKeyId===undefined &&
  m.rows===undefined && m.files.every(f=>f.rows===undefined) ? payloadKey(m) :
  [...payloadKey(m),m.exportedAt,m.signerKeyId,m.rows,m.files.map(f=>f.rows)]),'utf8');

function keys(env) {
  function load(value,parse) {
    if (!value) return null;
    const key=parse(Buffer.from(value,'base64'));
    if (key.asymmetricKeyType!=='ed25519') throw new Error('jisp_ed25519_required');
    return key;
  }
  if (!env.D3_JISP_SIGNING_KEY&&env.D3_JISP_TEST_KEYS==='1'&&env.DEMO_TEST_PUSH==='1') {
    const {publicKey,privateKey}=generateKeyPairSync('ed25519');
    return {privateKey,trusted:[publicKey]};
  }
  const privateKey=load(env.D3_JISP_SIGNING_KEY,createPrivateKey);
  const trusted=(env.D3_JISP_TRUSTED_KEYS??'').split(',').filter(Boolean).map(value=>load(value,createPublicKey));
  if (privateKey) trusted.push(createPublicKey(privateKey));
  return {privateKey,trusted};
}

function inspect(lines) {
  const pupils=new Map(),documents=new Map(),enrolments=new Map(),finals=new Set(),serials=new Set();
  const classes=new Map(),rolls=new Set(),subjects=new Map();
  const parsed=[],errors=[];
  const raw=lines===''?[]:lines.split('\n');
  if (raw.at(-1)==='') raw.pop();
  if (lines!==''&&!lines.endsWith('\n')) errors.push({row:raw.length,code:'missing_line_feed'});
  for (const [index,line] of raw.entries()) {
    const row=index+1;
    let item;
    try { item=jispRecord.safeParse(JSON.parse(line)); } catch {}
    if (!item?.success) {errors.push({row,code:'invalid_row'});continue;}
    const r=item.data;
    parsed.push({row,r});
    if (r.type==='class'||r.type==='enrolment') {
      const definition=JSON.stringify([r.grade,r.profile??null]);
      if (classes.has(r.class)&&classes.get(r.class)!==definition) errors.push({row,code:'class_conflict'});
      classes.set(r.class,definition);
    }
    if (r.type==='class') continue;
    if (r.type==='pupil') {
      if (pupils.has(r.id)||pupils.has(r.job)) errors.push({row,code:'duplicate_pupil'});
      pupils.set(r.id,r); pupils.set(r.job,r);
    } else if (r.type==='document') {
      const serial=JSON.stringify([r.issuerSchool??null,r.form,r.serial]);
      if (documents.has(r.id)||serials.has(serial)) errors.push({row,code:'duplicate_document'});
      documents.set(r.id,r); serials.add(serial);
    } else if (r.type==='enrolment') {
      const key=JSON.stringify([r.class,r.roll]);
      if (r.status==='active'&&r.roll!==null) {
        if (rolls.has(key)) errors.push({row,code:'duplicate_roll'});
        rolls.add(key);
      }
      const existing=enrolments.get(r.pupil)??[];
      if ((r.to&&r.to<r.from)||existing.some(e=>r.from<=(e.to??'9999-12-31')&&e.from<=(r.to??'9999-12-31')))
        errors.push({row,code:'invalid_enrolment_period'});
      enrolments.set(r.pupil,[...existing,r]);
    } else {
      const key=JSON.stringify([r.pupil,r.class,r.subject,r.term]);
      if (subjects.has(r.subject)&&subjects.get(r.subject)!==(r.subjectCode??null)) errors.push({row,code:'subject_conflict'});
      subjects.set(r.subject,r.subjectCode??null);
      if (finals.has(key)||(r.value===null)===(r.description===null)||r.description!==null&&!r.description.trim()) errors.push({row,code:'invalid_final'});
      finals.add(key);
    }
  }
  for (const {row,r} of parsed) {
    if (r.type==='pupil') {
      if (!r.job.trim()) errors.push({row,code:'invalid_row'});
      if (!enrolments.has(r.id)) errors.push({row,code:'missing_reference'});
      continue;
    }
    if (r.type==='class') continue;
    if (pupils.get(r.pupil)?.id!==r.pupil || (r.type==='final'&&!enrolments.get(r.pupil)?.some(e=>e.class===r.class)))
      errors.push({row,code:'missing_reference'});
    if (r.type==='document'&&[r.duplicateOf,r.cancels].some(ref=>ref&&(ref===r.id||documents.get(ref)?.pupil!==r.pupil)))
      errors.push({row,code:'missing_reference'});
  }
  return {count:raw.length,errors:errors.slice(0,200),parsed};
}

function makeParts(records) {
  const format=rows=>rows.map(row=>JSON.stringify(row)+'\n').join('');
  const lines=format(records);
  if (Buffer.byteLength(lines)<4*1024*1024) return {names:['register.jsonl'],contents:[lines],split:false};
  const enrolments=Map.groupBy(records.filter(row=>row.type==='enrolment'),row=>row.pupil);
  const groups=Map.groupBy(records,row=>row.class??enrolments.get(row.pupil??row.id)?.[0].class??null);
  const names=[],contents=[];
  for (const [label,rows] of groups) {
    names.push(label===null?'common.jsonl':'class-'+(names.length+1)+'.jsonl');
    contents.push(format(rows));
  }
  return {names,contents,split:true};
}

export function jispRoutes(app,prefix,{security}) {
  const signing=keys(process.env);
  const base=prefix+'/school-office/jisp';
  const secretary=async (client,school)=>{
    if (!(await client.query("select app.has_role($1,'secretary') as allowed",[school])).rows[0].allowed)
      throw new Failure(403,'permission_denied');
  };
  app.get(base,query(scope.extend({view:z.enum(['archive','archive-file']).optional()})),(req,reply)=>security.run(req,async client=>{
    const {school,year,view}=req.query;
    await secretary(client,school);
    if (view) {
      const {rows:[result]}=await client.query('select * from app.jisp_archive($1,$2)',[school,year]);
      if (!result) throw new Failure(404,'record_unavailable');
      if (view==='archive-file') {
        if (!result.source) throw new Failure(404,'record_unavailable');
        reply.header('content-disposition','attachment; filename="dnevnik-jisp-arhiva.json"');
        return result.bundle??{source:result.source,year:result.year,lines:result.lines};
      }
      return {source:result.source,year:result.year,records:result.lines?.split('\n').filter(Boolean).map(JSON.parse)??[]};
    }
    const {rows:[result]}=await client.query('select * from app.jisp_live_register($1,$2)',[school,year]);
    if (!result) throw new Failure(404,'record_unavailable');
    if (!signing.privateKey) throw new Failure(409,'jisp_signing_unavailable');
    if (result.blockers.length) return reply.code(409).send({error:'jisp_invalid_register',pupils:result.blockers});
    const {names,contents,split}=makeParts(result.records);
    const lines=contents.join('');
    if (inspect(lines).errors.length) throw new Failure(409,'jisp_invalid_register');
    const manifest={format:'dnevnik-jisp',version:1,source:school,year:result.year,
      exportedAt:new Date().toISOString(),signerKeyId:keyId(createPublicKey(signing.privateKey)),rows:result.records.length,
      files:names.map((name,index)=>({name,sha256:sha(contents[index]),rows:contents[index].split('\n').length-1}))};
    const signature=sign(null,signedBytes(manifest),signing.privateKey).toString('base64url');
    const bundle={manifest,signature,...(split?{parts:contents}:{lines})};
    if (Buffer.byteLength(JSON.stringify(bundle))>jispBodyLimit-512) throw new Failure(413,'jisp_too_large');
    await client.query('select app.audit_jisp_export($1,$2,$3,$4)',[school,year,result.records.length,sha(JSON.stringify(bundle))]);
    reply.header('content-disposition','attachment; filename="dnevnik-jisp-v1.json"');
    return bundle;
  },{write:!req.query.view}));
  app.post(base,{...body(scope.extend({bundle:jispBundle,dryRun:z.boolean()})),bodyLimit:jispBodyLimit},req=>security.run(req,async client=>{
    const {school,year,bundle,dryRun}=req.body;
    const {manifest,signature}=bundle;
    await secretary(client,school);
    if (manifest.version!==1) throw new Failure(400,'jisp_version');
    const contents=bundle.parts??[bundle.lines];
    const valid=contents.length===manifest.files.length && contents.every((part,index)=>{
      const file=manifest.files[index];
      return sha(part)===file.sha256 && (file.rows===undefined || file.rows===part.split('\n').length-1);
    });
    const signatureBytes=Buffer.from(signature,'base64url');
    if (!valid || signatureBytes.toString('base64url')!==signature || !signing.trusted.some(key=>
      (!manifest.signerKeyId||keyId(key)===manifest.signerKeyId) && verify(null,signedBytes(manifest),key,signatureBytes)))
      throw new Failure(400,'jisp_signature');
    const lines=contents.join('');
    const {parsed,count,errors}=inspect(lines);
    if (manifest.rows!==undefined&&manifest.rows!==count) throw new Failure(400,'jisp_signature');
    if (errors.length) return {count,errors,outcome:'invalid_rows'};
    // Timestamp changes do not turn an otherwise identical export into a new import.
    const digest=sha(JSON.stringify(payloadKey(manifest)));
    const values=[school,year,digest,manifest.year];
    if (!dryRun) {
      const {rows:[{status}]}=await client.query('select app.jisp_write_register($1,$2,$3,$4,$5,$6,$7,$8) as status',
        [...values,manifest.source,lines,bundle,JSON.stringify(parsed)]);
      return {count,errors,...status};
    }
    const {rows:[{outcome}]}=await client.query('select app.jisp_target($1,$2,$3,$4) as outcome',values);
    if (outcome!=='ready') return {count,errors,outcome};
    const {rows:[{issues}]}=await client.query('select app.jisp_validate_rows($1,$2,$3) as issues',[school,year,JSON.stringify(parsed)]);
    return {count,errors:issues,outcome:issues.length?'invalid_rows':'ready'};
  },{write:!req.body.dryRun}));
}
