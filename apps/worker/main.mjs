import { assertRuntimeMode } from '../../packages/domain/test-switches.mjs';
import { documentTasks } from './documents.mjs';
import { importTasks } from './imports.mjs';
import { mailTasks } from './mail.mjs';
import { makeWorkerUtils, run, Logger } from 'graphile-worker';
import { createClient } from 'redis';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { p256 } from '@noble/curves/nist.js';
import webpush from 'web-push';
import { pool,transaction } from '../api/db.mjs';
import { approvedPushEndpoint } from '../api/parent.mjs';

const db = pool(process.env.JOBS_DB, 4);
const importDb = pool(process.env.IMPORT_DB,1);
const queueDb = pool(process.env.QUEUE_DB,1);
assertRuntimeMode();

const redis = createClient({ url:process.env.REDIS_URL });
redis.on('error', () => console.error('worker_valkey_error'));
await redis.connect();
const publicDemo = process.env.D3_PUBLIC_DEMO === '1';
if (!publicDemo) {
  await redis.set('push:vapid',JSON.stringify(webpush.generateVAPIDKeys()),{ NX:true });
  const vapid = JSON.parse(await redis.get('push:vapid'));
  webpush.setVapidDetails('mailto:register@example.invalid',vapid.publicKey,vapid.privateKey);
}

const anchorPath = '/attestations/signing-key.pem';
try {
  const keys = generateKeyPairSync('ed25519');
  await writeFile(anchorPath,keys.privateKey.export({ format:'pem',type:'pkcs8' }),{ flag:'wx',mode:0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
const anchorKey = createPrivateKey(await readFile(anchorPath));
const anchorPublic = createPublicKey(anchorKey);
const anchorKeyId = createHash('sha256').update(anchorPublic.export({ format:'der',type:'spki' })).digest('hex');
try {
  await writeFile('/attestations/public.pem',anchorPublic.export({ format:'pem',type:'spki' }),{ flag:'wx' });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}

function boundedJob(work) {
  return () => transaction(db,async client => {
    await client.query("set local lock_timeout = '3s'");
    return work(client);
  });
}

async function signatures(client) {
  const { rows } = await client.query(`
    select q.* from app.sync_signature_queue q where not exists (
      select from app.checked_signatures c where (c.school_year_id,c.op_id)=(q.school_year_id,q.op_id)
    ) order by q.received_at limit 250`);
  for (const row of rows) {
    const args = [row.school_year_id,row.op_id];
    const { rows: [material] } = await client.query('select * from app.sync_signature_material($1,$2)',args);
    let valid = false;
    try {
      const pub = createPublicKey({ key:material.public_key,format:'der',type:'spki' }).export({ format:'jwk' });
      const point = Buffer.concat([Buffer.of(4),Buffer.from(pub.x,'base64url'),Buffer.from(pub.y,'base64url')]);
      valid = p256.verify(material.signature,material.signed_digest,point,{ prehash:false,format:'der',lowS:false });
    } catch {
      // Malformed key or signature is treated as an invalid receipt.
    }
    if (!valid) {
      console.error(JSON.stringify({ event:'receipt_signature_failed',id:row.op_id }));
      continue;
    }
    await client.query('insert into app.checked_signatures(school_year_id,op_id) values($1,$2) on conflict do nothing',args);
  }
}

async function anchors() {
  const { rows } = await db.query(`
    select t.* from app.audit_tips t where not exists (
      select from audit_anchors a where (a.stream_kind,a.stream_id,a.audit_id,a.hash)=(t.stream_kind,t.stream_id,t.audit_id,t.hash)
        and a.published_at>now()-interval '12 hours'
    )`);
  for (const tip of rows) {
    const published = new Date();
    const fields = [tip.stream_kind,tip.stream_id,tip.school_year_id,tip.audit_id,tip.hash.toString('hex'),published.toISOString()];
    const body = Buffer.from(JSON.stringify(fields));
    const signature = sign(null,body,anchorKey);
    const path = '/attestations/' + randomUUID() + '.json';
    await writeFile(path,JSON.stringify({ version:1,fields,key:anchorKeyId,signature:signature.toString('base64url') })+'\n',{ flag:'wx' });
    const check = JSON.parse(await readFile(path,'utf8'));
    if (!verify(null,Buffer.from(JSON.stringify(check.fields)),anchorPublic,Buffer.from(check.signature,'base64url'))) {
      throw new Error('audit_attestation_invalid');
    }
    await db.query(`
      insert into audit_anchors(school_id,school_year_id,stream_kind,stream_id,audit_id,hash,
        signature,signing_key_id,published_at,publication_uri) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [tip.school_id,tip.school_year_id,tip.stream_kind,tip.stream_id,tip.audit_id,tip.hash,
        signature,anchorKeyId,published,'file://' + path]);
  }
}

async function notifications() {
  const { rows } = await db.query(`
    select d.* from app.deliverable_push() d where not exists (
      select from app.push_deliveries p where p.notification_id=d.id and p.endpoint_hash=sha256(convert_to(d.endpoint,'UTF8'))
    ) limit 100`);
  for (const row of rows) {
    if (!approvedPushEndpoint(row.endpoint)) continue;
    let terminal = false;
    try {
      const request = webpush.generateRequestDetails(
        { endpoint:row.endpoint,keys:{ p256dh:row.p256dh,auth:row.auth } },
        JSON.stringify({ id:row.id,type:row.kind }),
        { TTL:300,topic:row.id.replaceAll('-','') });
      const response = await fetch(request.endpoint, {
        method:request.method,headers:request.headers,body:request.body,
        redirect:'error',signal:AbortSignal.timeout(5000),
      });
      terminal = response.ok || [404,410].includes(response.status);
      await response.body?.cancel();
      if (!terminal) console.warn(JSON.stringify({ event:'push_delivery_failed',status:response.status }));
    } catch (error) {
      console.warn(JSON.stringify({ event:'push_delivery_failed',code:error.cause?.code ?? error.name }));
    }
    if (terminal) {
      await db.query(`insert into app.push_deliveries(notification_id,endpoint_hash)
        values($1,sha256(convert_to($2,'UTF8'))) on conflict do nothing`,[row.id,row.endpoint]);
    }
  }
}

async function deadLetter(connection,key,task,attempts) {
  const result = await connection.query(`insert into jobs.jobs_dead_letter(key,task,attempts) values($1,$2,$3)
    on conflict do nothing`,[key,task,attempts]);
  if (result.rowCount) console.error(JSON.stringify({ event:'jobs_dead_letter',task,attempts }));
}
const tasks = {
  signatures:boundedJob(signatures),anchors,...(publicDemo?{}:{notifications}),expire:() => db.query('select app.expire_transfers()'),
  oversight:boundedJob(client => client.query('select app.refresh_oversight()')),
  imports:importTasks(db,importDb),
  documents:documentTasks(db),
  mail:mailTasks(db,deadLetter),
};
// This service owns the entire Graphile queue. The direct connection keeps the
// lease through transactions. If the primary goes away, exit before another
// process can acquire the lease and recover the queued jobs.
const leaseDb = pool(process.env.QUEUE_DB,1);
const lease = await leaseDb.connect();
lease.on('error', () => process.exit(1));
const { rows:[owner] } = await lease.query(
  "select pg_try_advisory_lock(hashtextextended('dnevnik3-worker',0)) as acquired");
if (!owner.acquired) throw new Error('worker_already_running');

const utils = await makeWorkerUtils({ connectionString:process.env.QUEUE_DB,maxPoolSize:1 });
try {
  await utils.migrate();
  const { rows } = await lease.query(
    'select distinct locked_by from graphile_worker.jobs where locked_by is not null');
  if (rows.length) await utils.forceUnlockWorkers(rows.map(row => row.locked_by));
} finally {
  await utils.release();
}

const runner = await run({
  connectionString:process.env.QUEUE_DB,maxPoolSize:4,concurrency:2,pollInterval:1000,
  logger:new Logger(() => (level) => {
    if (level === 'error') console.error('graphile_worker_error');
  }),
  taskList:tasks,
});
let scheduling = false;
async function enqueue() {
  if (scheduling) return;
  scheduling = true;
  try {
    const { rows } = await queueDb.query(`
      select id,task_identifier,attempts from graphile_worker.jobs
      where attempts>=max_attempts and locked_at is null and key=any($1)`,[Object.keys(tasks)]);
    for (const job of rows) {
      await deadLetter(db,'worker:'+job.id,job.task_identifier,job.attempts);
      await queueDb.query('select graphile_worker.complete_jobs($1::bigint[])',[[job.id]]);
    }
    await Promise.all(Object.keys(tasks).filter(task=>task!=='imports').map(task =>
      runner.addJob(task,{}, { jobKey:task,jobKeyMode:'unsafe_dedupe',maxAttempts:3 })));
  } finally { scheduling = false; }
}
await enqueue();
const ticker = setInterval(() => enqueue().catch(() => console.error('job_enqueue_failed')),3000);
const importTicker=setInterval(()=>runner.addJob('imports',{},{
  jobKey:'imports',jobKeyMode:'unsafe_dedupe',maxAttempts:3,
}).catch(()=>console.error('import_enqueue_failed')),500);
try { await runner.promise; } finally {
  clearInterval(importTicker);
  clearInterval(ticker);
  lease.release(true);
  await leaseDb.end();
  await redis.quit();
  await Promise.all([db.end(),queueDb.end(),importDb.end()]);
}
