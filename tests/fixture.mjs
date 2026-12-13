import { generateKeyPairSync,randomUUID } from 'node:crypto';
import * as pgp from '../apps/api/node_modules/openpgp/dist/node/openpgp.mjs';
import pg from '../apps/api/node_modules/pg/lib/index.js';
import { hash,randomToken } from '../apps/api/request.mjs';

const db = new pg.Client({ connectionString:'postgres://postgres:local-demo-admin@pg-primary/postgres' });
const id = value => '60000000-0000-4000-8000-' + String(value).padStart(12,'0');
const school = id(2);
const year = id(3);
const teacher = id(4);
const child = id(176);

async function seedInvite(student = child) {
  const parent = randomUUID();
  const address = parent + '@example.invalid';
  const invite = randomToken();
  const setup = randomToken();
  await db.query('insert into users(id,first_name,last_name) values($1,$2,$3)',[parent,'Тања','Искрић']);
  await db.query('insert into app.verified_addresses(user_id,email) values($1,$2)',[parent,address]);
  await db.query(`insert into guardians(school_id,student_id,invite_email,invited_at,invite_token_hash,invite_expires_at)
    values($1,$2,$3,now(),$4,now()+interval '72 hours')`,[school,student,address,hash(invite)]);
  await db.query(`insert into app.passkey_setups(token_hash,user_id,expires_at) values($1,$2,now()+interval '72 hours')`,
    [hash(setup),teacher]);
  return { setup,invite,parent,child:student,school,year,teacher };
}

async function makeSession(user,plane,activeMembership = true) {
  const device = randomUUID();
  const session = randomUUID();
  const token = randomToken();
  const keys = generateKeyPairSync('ec',{ namedCurve:'prime256v1' });
  await db.query('insert into devices(id,user_id,public_key,label) values($1,$2,$3,$4)',
    [device,user,keys.publicKey.export({ format:'der',type:'spki' }),'Тест уређај']);
  await db.query('insert into sessions(id,user_id,device_id,plane,token_hash,expires_at) values($1,$2,$3,$4,$5,$6)',
    [session,user,device,plane,hash(token),new Date(Date.now()+3600000)]);
  if (plane==='staff' && activeMembership) await db.query('insert into app.device_state(device_id,last_online_sync_at) values($1,now())',[device]);
  return { cookie:'__Host-razrednik-' + plane + '=' + session + '.' + token,device,session,token,
    privateKey:keys.privateKey.export({ format:'pem',type:'pkcs8' }) };
}

async function seedIntegration(student = child) {
  const links = await seedInvite(student);
  await db.query(`insert into memberships(school_id,user_id,role) values($1,$2,'guardian')`,[school,links.parent]);
  await db.query(`update guardians set user_id=$1,accepted_at=now(),invite_token_hash=null,invite_expires_at=null where invite_token_hash=$2`,
    [links.parent,hash(links.invite)]);
  return { ...links, staff:await makeSession(teacher,'staff'), parentSession:await makeSession(links.parent,'parent'),
    coordinator:await makeSession(id(6),'staff'), otherStaff:await makeSession(id(7),'staff'),
    scopeMismatch:await makeSession(links.parent,'staff',false), assignment:id(30), classId:id(14), secondChild:id(177) };
}

async function details(topic) {
  const { rows:[row] } = await db.query(`
    select
      (select count(*)::int from lessons where school_year_id=$1 and topic=$2) as lessons,
      (select count(*)::int from absences a join lessons l on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)
        where l.school_year_id=$1 and l.topic=$2) as absences,
      (select count(*)::int from grades g join sync_envelopes grade
        on (g.school_year_id,g.id)=(grade.school_year_id,grade.op_id)
        join sync_envelopes lesson on lesson.device_id=grade.device_id and lesson.client_seq+1=grade.client_seq
        where g.school_year_id=$1 and lesson.payload->>'topic'=$2) as grades,
      (select count(*)::int from app.checked_signatures c join sync_envelopes s using(school_year_id,op_id)
        where c.school_year_id=$1 and (s.payload->>'topic'=$2 or exists (
          select from sync_envelopes prev where prev.device_id=s.device_id and prev.client_seq+1=s.client_seq
            and prev.payload->>'topic'=$2
        ))) as checked,
      app.verify_audit_chain($3,$1,'staff') as audit`,[year,topic,school]);
  return row;
}

await db.connect();
try {
  const [action,value] = process.argv.slice(2);
  if (action === 'invite' || action === 'integration') {
    await db.query('begin');
    const result = await (action==='invite' ? seedInvite() : seedIntegration());
    await db.query('commit');
    console.log(JSON.stringify(result));
  } else if (action === 'coordinator-session') {
    console.log(JSON.stringify(await makeSession(id(6),'staff')));
  } else if (action === 'message-scope') {
    console.log(JSON.stringify(await seedIntegration(id(178))));
  } else if (action === 'details') {
    console.log(JSON.stringify(await details(value)));
  } else if (action === 'health-key') {
    const { publicKey } = await pgp.generateKey({
      type:'rsa',rsaBits:2048,userIDs:[{ name:'Synthetic school key' }],format:'binary',
    });
    const key = randomUUID();
    await db.query('insert into app.health_keys(school_id,key_id,public_key) values($1,$2,$3)',
      [school,key,Buffer.from(publicKey)]);
    console.log(JSON.stringify({ key }));
  } else if (action === 'health-ciphertext') {
    const { rows:[row] } = await db.query(`
      select key_id,octet_length(health_reason_ciphertext) as bytes
      from justification_requests where absence_id=$1`,[value]);
    console.log(JSON.stringify(row));
  } else if (action === 'recovery-fixture') {
    const user = randomUUID();
    await db.query("insert into users(id,first_name,last_name) values($1,'Петар','Пробни')",[user]);
    await db.query("insert into app.verified_addresses(user_id,email) values($1,$2)",[user,user+'@example.invalid']);
    await db.query("insert into memberships(school_id,user_id,role) values($1,$2,'teacher')",[school,user]);
    await db.query('insert into webauthn_credentials(user_id,credential_id,public_key) values($1,$2,$3)',
      [user,hash(user),hash(user)]);
    console.log(JSON.stringify({ user,...await makeSession(user,'staff') }));
  } else if (action === 'security-state') {
    const { rows:[row] } = await db.query(`
      select
        (select count(*)::int from sessions where user_id=$1 and revoked_at is null) as live_sessions,
        (select count(*)::int from webauthn_credentials where user_id=$1 and revoked_at is null) as live_passkeys,
        (select count(*)::int from app.security_incidents where user_id=$1 and kind='recovery') as recoveries,
        (select count(*)::int from app.security_incidents where user_id=$1 and kind='incident') as incidents,
        (select count(*)::int from audit_log where table_name='security_incidents' and payload->1->>'user_id'=$1::text) as audit,
        (select count(*)::int from notifications n join app.security_incidents i on n.dedupe_key='incident:'||i.id
          where i.user_id=$1 and n.user_id=any($2::uuid[])) as recipients`,[value,[id(6),id(8)]]);
    console.log(JSON.stringify(row));
  } else if (action === 'mail-quota') {
    await db.query('begin');
    await db.query(`insert into jobs.mail_quota values($1,now(),10000)
      on conflict(school_id) do update set count=excluded.count,started_at=excluded.started_at`,[school]);
    const { rows:[other] } = await db.query("insert into schools(region_id,name) values($1,'Друга демо школа') returning id",[id(1)]);
    await db.query(`insert into jobs.mail_outbox(school_id,recipient,kind,dedupe,attempts) values
      ($1,'held@example.invalid','login','verify-held',0),
      ($2,'separate@example.invalid','login','verify-other',0),
      ($2,'invalid','login','verify-failure',2)`,[school,other.id]);
    await db.query('commit');
    console.log('{}');
  } else if (action === 'mail-state') {
    const { rows:[row] } = await db.query(`
      select
        (select attempts=0 and sent_at is null from jobs.mail_outbox where dedupe='verify-held') as held,
        (select sent_at is not null from jobs.mail_outbox where dedupe='verify-other') as sent,
        (select count(*)::int from jobs.jobs_dead_letter where task='mail' and attempts=3) as dead`);
    console.log(JSON.stringify(row));
  } else if (action === 'digest') {
    await db.query(`insert into notifications(school_id,user_id,student_id,kind,dedupe_key,created_at)
      values($1,$2,$3,'grade','verify-digest',now()-interval '1 day')`,[school,value,child]);
    console.log('{}');
  } else if (action === 'parent-data') {
    const { rows:[thread] } = await db.query(
      'insert into message_threads(school_id,student_id,staff_user_id,parent_user_id) values($1,$2,$3,$4) returning id',
      [school,child,teacher,value]);
    await db.query("insert into messages(school_id,thread_id,sender_id,body) values($1,$2,$3,'Синтетичка порука')",
      [school,thread.id,value]);
    await db.query("insert into push_subscriptions(user_id,endpoint,p256dh,auth) values($1,'https://fcm.googleapis.com/synthetic','p','a')",[value]);
    console.log('{}');
  } else if (action === 'parent-state') {
    const { rows:[row] } = await db.query(`
      select (select count(*)::int from guardians where user_id=$1) as guardians,
        (select count(*)::int from devices where user_id=$1) as devices,
        (select count(*)::int from sessions where user_id=$1) as sessions,
        (select count(*)::int from push_subscriptions where user_id=$1) as push,
        (select count(*)::int from messages where sender_id=$1) as messages,
        (select count(*)::int from students where id=$2) as pupils`,[value,child]);
    console.log(JSON.stringify(row));
  } else if (action === 'receipt-note') {
    const { rows:[row] } = await db.query("select payload->>'note' as note from sync_envelopes where op_id=$1",[value]);
    console.log(JSON.stringify(row));
  } else if (action === 'write-load') {
    for (let i=0;i<100;i++) {
      await db.query('update app.request_key_rotation set rotated_at=rotated_at');
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  } else if (action === 'revoke') {
    await db.query('update sessions set revoked_at=now() where id=$1 and revoked_at is null',[value]);
  } else {
    throw new Error('Unsupported fixture action');
  }
} finally { await db.end(); }
