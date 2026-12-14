import { appendFileSync } from 'node:fs';
import { before,test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { v7 } from 'uuid';
import { signatureMessage } from '../packages/sync/signature.mjs';

const origin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:3000';
const fixture = (...args) => execFileSync('docker',['compose','exec','-T','api-staff','node','tests/fixture.mjs',...args],{ encoding:'utf8' });
let data;
let first;
const date = new Intl.DateTimeFormat('sv-SE',{ timeZone:'Europe/Belgrade' }).format(new Date());
const lesson = overrides => ({ type:'lesson',assignment:data.assignment,date,period:10,block:false,
  topic:'Integration test',absences:[data.child,data.secondChild],...overrides });
const grade = overrides => ({ type:'grade',assignment:data.assignment,student:data.child,
  date,kind:'oral',value:3,...overrides });
function operation(session,seq,payload) {
  const op = { id:v7(),school:data.school,year:data.year,device:session.device,seq,time:Math.floor(Date.now()/1000),payload };
  return { ...op,signature:sign('sha256',Buffer.from(signatureMessage(op)),{ key:session.privateKey,dsaEncoding:'ieee-p1363' }).toString('base64url') };
}

async function call(path,subject,method='GET',body) {
  const res = await fetch(origin+path,{
    method,headers:{ origin,cookie:subject?.cookie ?? '',...(body ? { 'content-type':'application/json' } : {}) },
    ...(body ? { body:JSON.stringify(body) } : {}),
  });
  return { status:res.status,body:await res.json(),source:res.headers.get('x-data-source') };
}
const push = (session,...operations) => call('/api/v1/sync/push',session,'POST',{ operations });

before(async () => {
  data = JSON.parse(fixture('integration'));
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,
    [data.setup,data.invite,...Object.values(data).map(entry=>entry?.token).filter(Boolean)].join('\n')+'\n');
  for (let tries=0; tries<20; tries++) {
    if ((await call('/papi/v1/children',data.parentSession)).status===200) return;
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  assert.fail('parent session failed to replay on standby');
});

test('roles and routes enforce independent plane sessions and RLS scope', async () => {
  for (const [path,actor,expected] of [
    ['/api/v1/home',null,401],['/api/v1/home','staff',200],['/api/v1/home','coordinator',200],
    ['/api/v1/home','scopeMismatch',403],['/api/v1/home','parentSession',401],
    ['/api/v1/classes/'+data.classId+'/roster','staff',200],
    ['/api/v1/classes/'+data.classId+'/roster','otherStaff',404],
    ['/api/v1/students/'+data.child+'/card','otherStaff',404],
    ['/papi/v1/children','parentSession',200],['/papi/v1/children','staff',401],
    ['/papi/v1/children/'+data.secondChild+'/grades','parentSession',404],
  ]) assert.equal((await call(path,data[actor])).status,expected,path + ' / ' + actor);
  const twoPlanes = { cookie:data.parentSession.cookie+'; '+data.staff.cookie };
  assert.equal((await call('/papi/v1/sync/push',twoPlanes,'POST',{})).status,404);
});

test('M2 class routes validate input and isolate assigned teachers, class teachers, and parents', async () => {
  const root = '/api/v1/classes/'+data.classId;
  for (const [part,owner,other] of [
    ['/lessons?monday='+date,200,404],['/tests',200,404],['/report?term=1',200,404],
    ['/term?term=1',200,404],['/absence-queue',200,404],
  ]) {
    for (const [actor,expected] of [['staff',owner],['otherStaff',other],['parentSession',401]]) {
      const result = await call(root+part,data[actor]);
      assert.equal(result.status,expected,JSON.stringify({ part,actor,body:result.body }));
    }
  }
  assert.equal((await call(root+'/term?term=3',data.staff)).status,400);
  assert.equal((await call(root+'/lessons?monday=invalid',data.staff)).status,400);
  assert.equal((await call('/api/v1/assignments/'+data.assignment+'/homework',data.staff)).status,200);
  assert.equal((await call('/api/v1/assignments/'+data.assignment+'/homework',data.otherStaff)).status,404);
  assert.deepEqual((await call('/api/v1/discipline',data.otherStaff)).body,{ cases:[],steps:[],work:[] });
  assert.deepEqual((await call('/api/v1/change-requests',data.otherStaff)).body,[]);
  for (const part of ['schoolwork','justifications']) {
    const allowed = await call('/papi/v1/children/'+data.child+'/'+part,data.parentSession);
    assert.equal(allowed.status,200,JSON.stringify(allowed.body));
    assert.ok(['standby','primary'].includes(allowed.source));
    assert.equal((await call('/papi/v1/children/'+data.secondChild+'/'+part,data.parentSession)).status,404);
    assert.equal((await call('/papi/v1/children/'+data.child+'/'+part,data.staff)).status,401);
  }
});

test('M2 messaging and preferences authorize both planes independently', async () => {
  const data = JSON.parse(fixture('message-scope'));
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,
    [data.setup,data.invite,...Object.values(data).map(entry=>entry?.token).filter(Boolean)].join('\n')+'\n');
  const staffPath = '/api/v1/students/'+data.child+'/messages';
  const parentPath = '/papi/v1/students/'+data.child+'/messages';
  const staffContacts = await call(staffPath,data.staff);
  assert.equal(staffContacts.status,200,JSON.stringify(staffContacts.body));
  assert.ok(staffContacts.body.contacts.some(row=>row.recipient===data.parent));
  const foreignTeacher=await call(staffPath,data.otherStaff);
  assert.equal(foreignTeacher.status,404);
  assert.deepEqual(foreignTeacher.body,{error:'student_unavailable'});
  let parentContacts;
  for (let attempt=0;attempt<15;attempt++) {
    parentContacts = await call(parentPath,data.parentSession);
    if (parentContacts.status===200) break;
    await new Promise(resolve=>setTimeout(resolve,200));
  }
  assert.equal(parentContacts.status,200,JSON.stringify(parentContacts.body));
  assert.ok(parentContacts.body.contacts.some(row=>row.recipient===data.teacher));
  const foreignParent=await call(parentPath.replace(data.child,data.secondChild),data.parentSession);
  assert.equal(foreignParent.status,404);
  assert.deepEqual(foreignParent.body,{error:'student_unavailable'});
  const denied = await call('/api/v1/message-threads',data.otherStaff,'POST',{
    student:data.child,school:data.school,recipient:data.parent,
  });
  assert.equal(denied.status,403);
  const thread = await call('/api/v1/message-threads',data.staff,'POST',{
    student:data.child,school:data.school,recipient:data.parent,
  });
  assert.equal(thread.status,200,JSON.stringify(thread.body));
  assert.equal((await call('/api/v1/message-threads/'+thread.body.id,data.otherStaff)).status,404);
  assert.equal((await call('/api/v1/messages',data.otherStaff,'POST',{ thread:thread.body.id,text:'Синтетичка порука' })).status,404);
  assert.equal((await call('/api/v1/messages',data.staff,'POST',{ thread:thread.body.id,text:'Синтетичка порука' })).status,200);
  assert.equal((await call('/api/v1/messages',data.staff,'POST',{ thread:thread.body.id,text:'  ' })).status,400);
  const preferred = await call('/api/v1/me/preferences',data.staff);
  assert.equal(preferred.status,200);
  assert.equal((await call('/api/v1/me/locale',data.staff,'POST',{ locale:'sr-Latn' })).status,200);
  assert.equal((await call('/api/v1/me/locale',data.parentSession,'POST',{ locale:'sr-Latn' })).status,401);
  assert.equal((await call('/api/v1/me/quiet-hours',data.staff,'POST',{ start:'22:00',end:'06:00' })).status,200);
  assert.equal((await call('/api/v1/me/quiet-hours',data.staff,'POST',{ start:'22:00',end:null })).status,400);
  assert.equal((await call('/api/v1/me/activity',data.staff,'POST',{})).status,200);
  assert.equal((await call('/api/v1/me/activity',null,'POST',{})).status,401);
  assert.equal((await call('/api/v1/me/locale',data.staff,'POST',{ locale:'sr-Cyrl' })).status,200);
  assert.equal((await call('/api/v1/me/quiet-hours',data.staff,'POST',{ start:null,end:null })).status,200);
});

test('session UUID and credentials from another session cannot authenticate', async () => {
  assert.equal((await call('/api/v1/home',{ cookie:'__Host-dnevnik3-staff='+data.staff.session+'.'+data.otherStaff.token })).status,401);
  assert.equal((await call('/api/v1/home',{ cookie:'__Host-dnevnik3-staff='+data.staff.session })).status,401);
});

test('ECDSA is verified before ingest and a gap in the sequence is refused', async () => {
  const op = operation(data.staff,2,lesson());
  assert.equal((await push(data.staff,{ ...op,payload:{ ...op.payload,topic:'Altered' } })).status,401);
  assert.equal((await push(data.staff,op)).status,409);
});

test('signed lesson route is idempotent on terminal replay and inserts just two absences', async () => {
  first = operation(data.staff,1,lesson());
  const a = await call('/api/v1/lessons',data.staff,'POST',first);
  assert.equal(a.status,200,JSON.stringify(a.body));
  assert.equal(a.body.results[0].status,'applied');
  assert.deepEqual((await push(data.staff,first)).body,a.body);
  const { lessons,absences } = JSON.parse(fixture('details','Integration test'));
  assert.deepEqual({ lessons,absences },{ lessons:1,absences:2 });
});

test('a saved rejection and slot conflict do not block later operations', async () => {
  const result = await push(data.staff,operation(data.staff,2,grade({ value:8 })),
    operation(data.staff,3,lesson({ topic:'Duplicate topic' })),operation(data.staff,4,grade()));
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.deepEqual(result.body.results.map(op=>op.status),['rejected','conflict','applied']);
  const direct = await call('/api/v1/grades',data.staff,'POST',operation(data.staff,5,grade({ value:5 })));
  assert.equal(direct.body.results?.[0]?.status,'applied',JSON.stringify(direct.body));
});

test('parent grade and absence routes read the standby', async () => {
  const limit = Date.now()+10000;
  while (Date.now()<limit) {
    const grades = await call('/papi/v1/children/'+data.child+'/grades',data.parentSession);
    const absences = await call('/papi/v1/children/'+data.child+'/absences',data.parentSession);
    if (grades.body.length>=2 && absences.body.length) {
      assert.equal(grades.source,'standby');
      assert.equal(absences.source,'standby');
      assert.equal(absences.body.length,1);
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  assert.fail('standby never exposed grade and absence');
});

test('a signed non-JSONB operation advances the queue with a stable rejection', async () => {
  const invalid = operation(data.staff,6,grade({ note:'Белешка' + String.fromCharCode(0) }));
  const valid = operation(data.staff,7,grade({ note:'Провера' + String.fromCharCode(7) }));
  const batch = await push(data.staff,invalid,valid);
  assert.equal(batch.status,200,JSON.stringify(batch.body));
  assert.deepEqual(batch.body.results.map(op=>op.status),['rejected','applied']);
  assert.deepEqual((await push(data.staff,invalid,valid)).body,batch.body);
  assert.deepEqual(JSON.parse(fixture('receipt-note',valid.id)),{ note:'Провера' });
});

test('revocation stops even a replay of a previously accepted receipt', async () => {
  fixture('revoke',data.staff.session);
  assert.equal((await push(data.staff,first)).status,401);
  assert.equal((await call('/api/v1/home',data.staff)).status,401);
});

test('parent health details reach the database as recipient-key ciphertext', async () => {
  const { key } = JSON.parse(fixture('health-key'));
  const { body:[absence] } = await call('/papi/v1/children/'+data.child+'/absences',data.parentSession);
  const input = { school:data.school,year:data.year,absence:absence.id,reason:'medical',healthDetail:'Синтетички разлог' };
  const submission = await call('/papi/v1/justifications',data.parentSession,'POST',input);
  assert.equal(submission.status,200,JSON.stringify(submission.body));
  const result = JSON.parse(fixture('health-ciphertext',absence.id));
  assert.equal(result.key_id,key);
  assert.ok(result.bytes>40 && result.bytes<=16384);
});

test('same-role parent connections cannot access SQL activity text', () => {
  const args = ['compose','exec','-T','-e','PGPASSWORD=demo-parent','pg-primary',
    'psql','-X','-v','ON_ERROR_STOP=1','-h','pg-standby','-U','api_parent','-d','postgres','-c'];
  for (const sql of ['select query from pg_stat_activity','select query from pg_stat_get_activity(null)',
    'select pg_stat_get_backend_activity(pg_backend_pid())']) {
    assert.throws(()=>execFileSync('docker',[...args,sql],{ stdio:'pipe' }),error=>{
      assert.match(error.stderr.toString(),/permission denied/);
      return true;
    });
  }
});

test('parent requests stay available during replica catch-up after primary writes', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const writer = promisify(execFile)('docker',['compose','exec','-T','api-staff','node','tests/fixture.mjs','write-load']);
  try {
    for (let i=0;i<80;i++) {
      const result = await call('/papi/v1/children',data.parentSession);
      assert.equal(result.status,200,JSON.stringify(result.body));
      assert.ok(['standby','primary'].includes(result.source));
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  } finally { await writer; }
});

test('operations are internal and security headers cover both public planes', async () => {
  for (const path of ['/healthz','/readyz','/metrics','/staff/metrics','/parent/readyz','/papi/v1/metrics']) {
    assert.equal((await fetch(origin+path)).status,404,path);
  }
  for (const path of ['/','/api/v1/home','/papi/v1/children']) {
    const { headers } = await fetch(origin+path);
    assert.equal(headers.get('x-content-type-options'),'nosniff');
    assert.match(headers.get('content-security-policy'),/frame-ancestors 'none'/);
    assert.equal(headers.get('cross-origin-opener-policy'),'same-origin');
    assert.equal(headers.get('cross-origin-resource-policy'),'same-origin');
    assert.equal(headers.get('referrer-policy'),'no-referrer');
    assert.ok(headers.has('strict-transport-security'));
    assert.ok(headers.has('permissions-policy'));
  }
  assert.equal((await call('/api/v1/auth/passkey/options',null,'POST',{ link:'wrong' })).status,400);
  assert.equal((await call('/papi/v1/children/not-a-uuid/grades',data.parentSession)).status,400);
});

test('only a coordinator can issue lost-device recovery; recovery revokes sessions and passkeys', async () => {
  const account = JSON.parse(fixture('recovery-fixture'));
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,account.token+'\n');
  const input = { user:account.user,recover:true };
  assert.equal((await call('/api/v1/auth/passkey/setup-links',data.otherStaff,'POST',input)).status,403);
  const issued = await call('/api/v1/auth/passkey/setup-links',data.coordinator,'POST',input);
  assert.equal(issued.status,200,JSON.stringify(issued.body));
  assert.equal((await call('/api/v1/home',account)).status,401);
  assert.deepEqual(JSON.parse(fixture('security-state',account.user)),
    { live_sessions:0,live_passkeys:0,recoveries:1,incidents:0,audit:1,recipients:2 });
  assert.equal((await call('/api/v1/auth/passkey/options',null,'POST',{ link:issued.body.setup })).body.mode,'registration');
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,issued.body.setup+'\n');
});

async function until(read,expected) {
  const end = Date.now()+15000;
  let actual;
  while (Date.now()<end) {
    actual = await read();
    if (JSON.stringify(actual)===JSON.stringify(expected)) return;
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  assert.deepEqual(actual,expected);
}

test('SMTP delivers setup, recovery, guardian invitation and daily digest templates', async () => {
  const email = 'zapoziv@example.invalid';
  const invitation = await call('/api/v1/guardian-invites',data.coordinator,'POST',
    { school:data.school,student:data.secondChild,email });
  assert.equal(invitation.status,200,JSON.stringify(invitation.body));
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,invitation.body.invite+'\n');
  const prefs = await call('/papi/v1/notification-prefs',data.parentSession,'PUT',{ email_mode:'daily',push_enabled:true });
  assert.equal(prefs.status,200,JSON.stringify(prefs.body));
  fixture('digest',data.parent);
  const subjects = ['Позив за родитеље','Подесите приступ','Опоравак приступа','Дневни преглед']
    .map(subject=>'Дневник3 · '+subject);
  await until(async () => {
    const res = await fetch('http://localhost:'+(process.env.MAILPIT_PORT ?? '8025')+'/api/v1/messages');
    const { messages } = await res.json();
    return subjects.filter(subject=>messages.some(message=>message.Subject===subject));
  },subjects);
});

test('parent self-removal deletes accessible account data while preserving the pupil record', async () => {
  fixture('parent-data',data.parent);
  const result = await call('/papi/v1/me/account',data.parentSession,'DELETE');
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.deepEqual(JSON.parse(fixture('parent-state',data.parent)),
    { guardians:0,devices:0,sessions:0,push:0,messages:0,pupils:1 });
  for (let i=0;i<20;i++) {
    if ((await call('/papi/v1/children',data.parentSession)).status===401) return;
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  assert.fail('parent removal never reached the standby');
});

test('a parent who reports a suspicious login can only return through a fresh school invitation', async () => {
  const parent = JSON.parse(fixture('integration'));
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,
    [parent.setup,parent.invite,...Object.values(parent).map(entry=>entry?.token).filter(Boolean)].join('\n')+'\n');
  assert.equal((await call('/papi/v1/me/security-incident',parent.parentSession,'POST',{})).status,200);
  const replacement = await call('/api/v1/guardian-invites',data.coordinator,'POST',
    { school:parent.school,student:parent.child,email:parent.parent+'@example.invalid' });
  assert.equal(replacement.status,200,JSON.stringify(replacement.body));
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,replacement.body.invite+'\n');
  const challenge = await call('/papi/v1/auth/passkey/options',null,'POST',{ invite:replacement.body.invite });
  assert.equal(challenge.body.mode,'registration');
});

test('mail quota holds one school without blocking another, and a final SMTP failure is dead-lettered', async () => {
  fixture('mail-quota');
  await until(()=>JSON.parse(fixture('mail-state')),{ held:true,sent:true,dead:1 });
  const metrics = execFileSync('docker',['compose','exec','-T','api-staff','node','-e',
    "fetch('http://localhost:8080/metrics').then(r=>r.text()).then(console.log)"],{ encoding:'utf8' });
  assert.match(metrics,/dnevnik3_jobs_dead_letter_total\{task="mail"\} 1/);
});
