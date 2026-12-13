// Helpers for the M2 QA specs (review round 1). API-level cases talk to the two planes
// directly with a session made in the database and operations signed by that session's
// device key, the same way the web client signs them.
import { createPrivateKey,generateKeyPairSync,randomBytes,randomUUID,sign as nodeSign } from 'node:crypto';
import { v7 } from 'uuid';
import { signatureMessage } from '../../../packages/sync/signature.mjs';
import { expect,origin,parentOrigin,sql,sqlMany,one,schoolOf,YEAR,compose,seedTeacher,today,shiftDate } from './qa.mjs';

const token = () => randomBytes(32).toString('hex');

/** A live session with the device key, for API calls and signed operations. */
export function apiSession(user,plane = 'staff') {
  const device = randomUUID();
  const session = randomUUID();
  const secret = token();
  const keys = generateKeyPairSync('ec',{ namedCurve:'prime256v1' });
  sqlMany([
    ["insert into devices(id,user_id,public_key,label) values($1,$2,decode($3,'hex'),'QA уређај')",
      [device,user,keys.publicKey.export({ format:'der',type:'spki' }).toString('hex')]],
    [`insert into sessions(id,user_id,device_id,plane,token_hash,expires_at)
      values($1,$2,$3,$4,sha256(convert_to($5,'UTF8')),now()+interval '1 hour')`,[session,user,device,plane,secret]],
    ...(plane === 'staff' ? [['insert into app.device_state(device_id,last_online_sync_at) values($1,now())',[device]]] : []),
  ]);
  return { user,plane,device,session,secret,seq:0,
    cookie:'__Host-razrednik-' + plane + '=' + session + '.' + secret,
    key:createPrivateKey(keys.privateKey.export({ format:'pem',type:'pkcs8' })) };
}

const base = plane => plane === 'staff' ? origin + '/api/v1' : parentOrigin + '/papi/v1';
const site = plane => plane === 'staff' ? origin : parentOrigin;

/** One API call as that session. Returns { status, body }. */
export async function call(request,who,method,path,body) {
  const response = await request.fetch(base(who.plane) + path,{
    method,failOnStatusCode:false,
    headers:{ cookie:who.cookie,origin:site(who.plane),...(body === undefined ? {} : { 'content-type':'application/json' }) },
    ...(body === undefined ? {} : { data:JSON.stringify(body) }),
  });
  let parsed;
  try { parsed = await response.json(); } catch { parsed = undefined; }
  return { status:response.status(),body:parsed,headers:response.headers() };
}

/** Builds and signs one operation envelope for this device (next sequence number). */
export function envelope(who,scope,payload,{ id = v7(),seq = who.seq + 1,time = Math.floor(Date.now()/1000) } = {}) {
  const op = { id,school:scope.school,year:scope.year ?? YEAR,device:who.device,seq,time,payload };
  op.signature = nodeSign('sha256',Buffer.from(signatureMessage(op)),{ key:who.key,dsaEncoding:'ieee-p1363' }).toString('base64url');
  return op;
}

/** Sends one signed operation through /sync/push. Returns { http, id, status, reason }. */
export async function push(request,who,scope,payload,options) {
  const op = envelope(who,scope,payload,options);
  const result = await call(request,who,'POST','/sync/push',{ operations:[op] });
  if (result.status === 200) who.seq = Math.max(who.seq,op.seq);
  const row = result.body?.results?.[0] ?? {};
  return { http:result.status,error:result.body?.error,op,id:op.id,status:row.status,reason:row.reason };
}

/** Expects the operation to be applied; shows the server's reason when it is not. */
export async function applied(request,who,scope,payload) {
  const result = await push(request,who,scope,payload);
  expect({ http:result.http,status:result.status,reason:result.reason ?? null,error:result.error ?? null },
    'operation ' + payload.type).toEqual({ http:200,status:'applied',reason:null,error:null });
  return result.id;
}

export const scopeOf = data => ({ school:data.school,year:YEAR });

/** Gives the seeded colleague (a plain teacher of the same school) a subject in this class. */
export function assignColleague(data,{ subject = data.serbian,teacher = data.colleague,classId = data.classId } = {}) {
  const assignment = randomUUID();
  sql('insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) values($1,$2,$3,$4,$5)',
    [assignment,data.school,classId,subject,teacher]);
  return assignment;
}

/** A written test straight in the schedule (as the migrator would see it after test_create). */
export function seedTest(data,{ date = today(),kind = 'test',note = 'Провера разломака',assignment = data.assignment,teacher = data.teacher,subject = data.math } = {}) {
  const id = randomUUID();
  sql(`insert into written_tests(id,school_id,class_id,subject_id,teacher_id,test_date,kind,note,assignment_id)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,data.school,data.classId,subject,teacher,date,kind,note,assignment]);
  return id;
}

/** An accepted guardian with a live parent session. */
export function guardianSession(student,{ name = ['Тања','Искрић'] } = {}) {
  const parent = randomUUID();
  const address = 'qa-roditelj-' + randomBytes(3).toString('hex') + '@example.invalid';
  sqlMany([
    ['insert into users(id,first_name,last_name) values($1,$2,$3)',[parent,...name]],
    ['insert into app.verified_addresses(user_id,email) values($1,$2)',[parent,address]],
    ["insert into memberships(school_id,user_id,role) values($1,$2,'guardian')",[schoolOf(student),parent]],
    [`insert into guardians(school_id,student_id,invite_email,invited_at,user_id,accepted_at)
      values($1,$2,$3,now(),$4,now())`,[schoolOf(student),student,address,parent]],
  ]);
  return { ...apiSession(parent,'parent'),parent,email:address };
}

/** Parent reads come from the standby; wait until it has replayed the session and the latest write. */
export async function parentGet(request,who,path,ready = result => result.status === 200) {
  let result;
  for (let attempt = 0;attempt < 40;attempt++) {
    result = await call(request,who,'GET',path);
    if (ready(result)) return result;
    await new Promise(resolve => setTimeout(resolve,150));
  }
  return result;
}

export const termOf = data => one(`select case when (now() at time zone 'Europe/Belgrade')::date<term2_starts_on then 1 else 2 end as term,
  starts_on::text as starts_on,term2_starts_on::text as term2,ends_on::text as ends_on from school_years where id=$1`,[YEAR]);

/** Proposals from the subject teacher for every pupil, then an open managed council. Returns ids. */
export async function proposeAll(request,who,data,{ term = 1,value = 4 } = {}) {
  const ids = [];
  for (const pupil of data.students) {
    ids.push(await applied(request,who,scopeOf(data),{ type:'proposal',assignment:data.assignment,student:pupil.id,term,value }));
  }
  return ids;
}

export const valkey = (...args) => compose('exec','-T','valkey','valkey-cli',...args).trim();

/** Everything this origin keeps in the browser: localStorage, sessionStorage, IndexedDB rows, caches. */
export const browserStorage = page => page.evaluate(async () => {
  const dump = { local:{ ...localStorage },session:{ ...sessionStorage },indexed:{},caches:[] };
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise((ok,fail) => { const open = indexedDB.open(name); open.onsuccess = () => ok(open.result); open.onerror = () => fail(open.error); });
    dump.indexed[name] = {};
    for (const store of db.objectStoreNames) {
      dump.indexed[name][store] = await new Promise((ok,fail) => {
        const read = db.transaction(store).objectStore(store).getAll();
        read.onsuccess = () => ok(JSON.stringify(read.result,(key,value) => value instanceof CryptoKey ? '[key]' : value)); read.onerror = () => fail(read.error);
      });
    }
    db.close();
  }
  for (const name of await caches.keys()) {
    const cache = await caches.open(name);
    dump.caches.push(...(await cache.keys()).map(entry => new URL(entry.url).pathname));
  }
  return dump;
});

export { seedTeacher,today,shiftDate };
