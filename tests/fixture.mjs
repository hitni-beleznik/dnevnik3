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

async function seedInvite() {
  const parent = randomUUID();
  const address = parent + '@example.invalid';
  const invite = randomToken();
  const setup = randomToken();
  await db.query('insert into users(id,first_name,last_name) values($1,$2,$3)',[parent,'Тања','Искрић']);
  await db.query('insert into app.verified_addresses(user_id,email) values($1,$2)',[parent,address]);
  await db.query(`insert into guardians(school_id,student_id,invite_email,invited_at,invite_token_hash,invite_expires_at)
    values($1,$2,$3,now(),$4,now()+interval '72 hours')`,[school,child,address,hash(invite)]);
  await db.query(`insert into app.passkey_setups(token_hash,user_id,expires_at) values($1,$2,now()+interval '72 hours')`,
    [hash(setup),teacher]);
  return { setup,invite,parent,child,school,year };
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

async function seedIntegration() {
  const links = await seedInvite();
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
