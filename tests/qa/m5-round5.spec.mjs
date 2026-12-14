import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { test,expect,compose,one,seedTeacher,acceptedGuardian } from './support/qa.mjs';
import { apiSession,call } from './support/m2.mjs';
import { office,scopeOf,seedRole } from './support/m3.mjs';

const standby = command => compose('exec','-T','pg-standby','psql','-XAt','-U','postgres','-c',command);

test('TC-71 a parent sees their message while standby replay is paused',async ({ request }) => {
  const school = seedTeacher();
  const student = school.students[0].id;
  const guardian = acceptedGuardian(student);
  const parent = apiSession(guardian.parent,'parent');
  const opened = await call(request,parent,'POST','/message-threads',{student,school:school.school,recipient:school.teacher});
  expect(opened.status).toBe(200);
  const thread=opened.body.id;
  const read = () => call(request,parent,'GET','/message-threads/'+thread);
  await expect.poll(async () => (await read()).headers['x-data-source']).toBe('standby');

  standby('select pg_wal_replay_pause()');
  try {
    await expect.poll(() => standby('select pg_get_wal_replay_pause_state()').trim()).toBe('paused');
    const text='Пробна порука после уписа';
    expect((await call(request,parent,'POST','/messages',{thread,text})).status).toBe(200);
    const result=await read();
    expect(result.status).toBe(200);
    expect(result.headers['x-data-source']).toBe('primary');
    expect(result.body).toEqual([expect.objectContaining({body:text,own:true})]);
  } finally {
    standby('select pg_wal_replay_resume()');
  }
  await expect.poll(async () => (await read()).headers['x-data-source']).toBe('standby');
});

test('BUG-107 the oversight job recovers within a minute of losing the primary',async () => {
  test.skip(process.env.QA_PRIMARY_FAULT !== '1','Run separately on a disposable recovery stack');
  compose('stop','worker');
  const { school } = seedTeacher();
  const blocker=spawn('docker',['compose','exec','-T','pg-primary','psql','-X','-v','ON_ERROR_STOP=1','-U','postgres',
    '-c','begin; lock app.oversight_dirty in access exclusive mode; select pg_sleep(60)'],{stdio:'ignore'});
  try {
    await expect.poll(() => one("select exists(select from pg_locks where relation='app.oversight_dirty'::regclass and mode='AccessExclusiveLock' and granted) as locked").locked).toBe(true);
    compose('start','worker');
    await expect.poll(() => one(`select exists(select from graphile_worker.jobs
      where task_identifier='oversight' and locked_by is not null)
      and exists(select from pg_stat_activity where usename='svc_jobs' and wait_event_type='Lock'
        and query like '%refresh_oversight%') as running`).running,{intervals:[100]}).toBe(true);
    compose('kill','-s','SIGKILL','pg-primary');
    const started=Date.now();
    compose('start','pg-primary');
    await expect.poll(() => {
      try {
        return one(`select not exists(select from app.oversight_dirty where school_id=$1)
          and not exists(select from graphile_worker.jobs where task_identifier='oversight'
            and locked_at < now()-interval '10 seconds') as recovered`,[school]).recovered;
      } catch {
        return false;
      }
    },{timeout:Math.max(1,60000-(Date.now()-started))}).toBe(true);
  } finally {
    blocker.kill();
    compose('start','pg-primary','worker');
  }
});

test('bulk register exports and PDF batches share the database slots',async ({ request }) => {
  const exportSchool=seedTeacher({ pupils:[] });
  const pdfSchool=seedTeacher({ pupils:[] });
  const exported=office(request,seedRole(exportSchool.school,'secretary'),scopeOf(exportSchool));
  const documents=office(request,seedRole(pdfSchool.school,'secretary'),scopeOf(pdfSchool));
  const issue=()=>documents.post('documents/issue/class',{
    class:pdfSchool.classId,id:randomUUID(),form:'attestation',script:'cyrl',
  });
  const label='qa-bulk-export-'+randomUUID();
  const holder=spawn('docker',['compose','exec','-T','-e','PGAPPNAME='+label,'pg-primary',
    'psql','-X','-v','ON_ERROR_STOP=1','-U','postgres','-c',
    "begin; select pg_advisory_xact_lock(hashtextextended('dnevnik3-heavy-export-slot:'||slot,0)) from generate_series(1,2) slot; select pg_sleep(30)"],
    {stdio:'ignore'});

  try {
    await expect.poll(()=>one(`select exists(select from pg_stat_activity
      where application_name=$1 and wait_event='PgSleep') as held`,[label]).held).toBe(true);
    for (const result of await Promise.all([exported.get('jisp'),exported.get('jisp',{view:'archive-file'}),issue()])) {
      expect(result.status).toBe(503);
      expect(result.body.error).toBe('bulk_export_busy');
      expect(result.headers['retry-after']).toBe('1');
    }
  } finally {
    one('select pg_cancel_backend(pid) from pg_stat_activity where application_name=$1',[label]);
    holder.kill();
  }
  await expect.poll(()=>one(`select pg_try_advisory_xact_lock(
    hashtextextended('dnevnik3-heavy-export-slot:1',0)) as available`).available).toBe(true);
  expect((await exported.get('jisp')).status).toBe(200);
  expect((await issue()).status).toBe(200);
});
