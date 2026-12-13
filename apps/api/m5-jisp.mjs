import { createHash,createPrivateKey,createPublicKey,generateKeyPairSync,sign,verify } from 'node:crypto';
import { z } from 'zod';
import { uuid } from '../../packages/domain/write.mjs';
import { body,query } from './routes.mjs';
import { Failure } from './request.mjs';
import { jispBodyLimit } from '../../packages/domain/headers.mjs';

const text=max=>z.string().min(1).max(max).refine(value=>value.isWellFormed()&&!value.includes('\0'));
const nullable=value=>value.nullable();
const time=z.iso.datetime({offset:true});
const form=z.enum(['report_card','certificate','diploma','attestation']);
export const jispRecord=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('pupil'),id:uuid,firstName:text(120),lastName:text(120),job:text(64)}),
  z.strictObject({type:z.literal('enrolment'),pupil:uuid,class:text(120),grade:z.number().int().min(1).max(8),
    from:z.iso.date(),to:nullable(z.iso.date()),roll:nullable(z.number().int().positive().max(32767)),
    status:z.enum(['active','left','completed']),reason:z.enum(['new','transfer','repeat'])}),
  z.strictObject({type:z.literal('final'),pupil:uuid,class:text(120),subject:text(120),term:z.enum(['1','2']),
    value:nullable(z.number().int().min(1).max(5)),description:nullable(text(2000)),confirmedAt:time}),
  z.strictObject({type:z.literal('document'),id:uuid,pupil:uuid,form,serial:z.string().regex(/^[1-9][0-9]{0,18}$/u),
    issuedAt:time,status:z.enum(['issued','cancelled']),duplicateOf:nullable(uuid),cancels:nullable(uuid)}),
]);
const manifest=z.strictObject({format:z.literal('dnevnik-jisp'),version:z.number().int(),source:uuid,year:text(40),
  files:z.tuple([z.strictObject({name:z.literal('register.jsonl'),sha256:z.string().regex(/^[a-f0-9]{64}$/u)})])});
export const jispBundle=z.strictObject({manifest,signature:z.string().regex(/^[A-Za-z0-9_-]{86}$/u),lines:z.string().max(jispBodyLimit)});
const scope=z.strictObject({school:uuid,year:uuid});
const sha=value=>createHash('sha256').update(value,'utf8').digest('hex');
const signedBytes=m=>Buffer.from(JSON.stringify([m.format,m.version,m.source,m.year,m.files.map(f=>[f.name,f.sha256])]),'utf8');

function keys(env) {
  function load(value,parse) {
    if (!value) return null;
    const key=parse(Buffer.from(value,'base64'));
    if (key.asymmetricKeyType!=='ed25519') throw new Error('jisp_ed25519_required');
    return key;
  }
  if (env.D3_JISP_TEST_KEYS==='1'&&env.DEMO_TEST_PUSH==='1') {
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
    if (r.type==='pupil') {
      if (pupils.has(r.id)||pupils.has(r.job)) errors.push({row,code:'duplicate_pupil'});
      pupils.set(r.id,r); pupils.set(r.job,r);
    } else if (r.type==='document') {
      const serial=JSON.stringify([r.form,r.serial]);
      if (documents.has(r.id)||serials.has(serial)) errors.push({row,code:'duplicate_document'});
      documents.set(r.id,r); serials.add(serial);
    } else if (r.type==='enrolment') {
      const existing=enrolments.get(r.pupil)??[];
      if ((r.to&&r.to<r.from)||existing.some(e=>r.from<=(e.to??'9999-12-31')&&e.from<=(r.to??'9999-12-31')))
        errors.push({row,code:'invalid_enrolment_period'});
      enrolments.set(r.pupil,[...existing,r]);
    } else {
      const key=JSON.stringify([r.pupil,r.class,r.subject,r.term]);
      if (finals.has(key)||(r.value===null)===(r.description===null)) errors.push({row,code:'invalid_final'});
      finals.add(key);
    }
  }
  for (const {row,r} of parsed) {
    if (r.type==='pupil') continue;
    if (pupils.get(r.pupil)?.id!==r.pupil || (r.type==='final'&&!enrolments.get(r.pupil)?.some(e=>e.class===r.class)))
      errors.push({row,code:'missing_reference'});
    if (r.type==='document'&&[r.duplicateOf,r.cancels].some(ref=>ref&&(ref===r.id||documents.get(ref)?.pupil!==r.pupil)))
      errors.push({row,code:'missing_reference'});
  }
  return {count:raw.length,errors:errors.slice(0,200)};
}

export function jispRoutes(app,prefix,{security}) {
  const signing=keys(process.env);
  const base=prefix+'/school-office/jisp';
  const secretary=async (client,school)=>{
    if (!(await client.query("select app.has_role($1,'secretary') as allowed",[school])).rows[0].allowed)
      throw new Failure(403,'permission_denied');
  };
  app.get(base,query(scope.extend({view:z.literal('archive').optional()})),(req,reply)=>security.run(req,async client=>{
    const {school,year,view}=req.query;
    await secretary(client,school);
    const {rows:[result]}=await client.query('select * from app.jisp_register($1,$2)',[school,year]);
    if (!result) throw new Failure(404,'record_unavailable');
    if (view==='archive') return {source:result.archived?result.source:null,year:result.year,
      records:result.archived?.trimEnd().split('\n').filter(Boolean).map(line=>JSON.parse(line))??[]};
    if (!signing.privateKey) throw new Failure(409,'jisp_signing_unavailable');
    const lines=result.archived??result.records.map(row=>JSON.stringify(row)+'\n').join('');
    if (inspect(lines).errors.length) throw new Failure(409,'jisp_invalid_register');
    const manifest={format:'dnevnik-jisp',version:1,source:result.source,year:result.year,
      files:[{name:'register.jsonl',sha256:sha(lines)}]};
    const signature=sign(null,signedBytes(manifest),signing.privateKey).toString('base64url');
    if (Buffer.byteLength(JSON.stringify({manifest,signature,lines}),'utf8')>jispBodyLimit-512) throw new Failure(413,'jisp_too_large');
    reply.header('content-disposition','attachment; filename="dnevnik-jisp-v1.json"');
    return {manifest,signature,lines};
  }));
  app.post(base,{...body(scope.extend({bundle:jispBundle,dryRun:z.boolean()})),bodyLimit:jispBodyLimit},req=>security.run(req,async client=>{
    const {school,year,bundle:{manifest,signature,lines},dryRun}=req.body;
    await secretary(client,school);
    if (manifest.version!==1) throw new Failure(400,'jisp_version');
    const checksum=sha(lines);
    if (!signing.trusted.some(key=>verify(null,signedBytes(manifest),key,Buffer.from(signature,'base64url'))) ||
        checksum!==manifest.files[0].sha256) throw new Failure(400,'jisp_signature');
    const result=inspect(lines);
    if (result.errors.length) return {...result,outcome:'invalid_rows'};
    // Include source and year in replay identity, even when two files are empty.
    const digest=sha(signedBytes(manifest));
    const statement=dryRun?'select app.jisp_target($1,$2,$3,$4) as outcome':'select app.jisp_import($1,$2,$3,$4,$5,$6) as outcome';
    const values=[school,year,digest,manifest.year,...(dryRun?[]:[manifest.source,lines])];
    const {rows:[status]}=await client.query(statement,values);
    return {...result,...status};
  },{write:!req.body.dryRun}));
}
