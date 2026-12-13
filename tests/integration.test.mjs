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

test('session UUID and credentials from another session cannot authenticate', async () => {
  assert.equal((await call('/api/v1/home',{ cookie:'__Host-razrednik-staff='+data.staff.session+'.'+data.otherStaff.token })).status,401);
  assert.equal((await call('/api/v1/home',{ cookie:'__Host-razrednik-staff='+data.staff.session })).status,401);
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
  const valid = operation(data.staff,7,grade());
  const batch = await push(data.staff,invalid,valid);
  assert.equal(batch.status,200,JSON.stringify(batch.body));
  assert.deepEqual(batch.body.results.map(op=>op.status),['rejected','applied']);
  assert.deepEqual((await push(data.staff,invalid,valid)).body,batch.body);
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

test('parent requests stay available during primary writes within the replay budget', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const writer = promisify(execFile)('docker',['compose','exec','-T','api-staff','node','tests/fixture.mjs','write-load']);
  try {
    for (let i=0;i<80;i++) {
      const result = await call('/papi/v1/children',data.parentSession);
      assert.equal(result.status,200,JSON.stringify(result.body));
      assert.equal(result.source,'standby');
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  } finally { await writer; }
});
