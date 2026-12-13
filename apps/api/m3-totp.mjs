import { createHmac,randomBytes,randomUUID,timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { uuid } from '../../packages/domain/write.mjs';
import { seal,unseal } from '../../packages/domain/deployment.mjs';
import { body,noInput } from './routes.mjs';
import { Failure,hash,randomToken,token } from './request.mjs';
import { deviceKey } from './auth.mjs';
import { transaction } from './db.mjs';

const otp = z.string().regex(/^\d{6}$/);
const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const denied = () => new Failure(401,'sign_in_failed');

function encode(bytes) {
  let bits=0,buffer=0,output='';
  for (const byte of bytes) {
    buffer=(buffer<<8)|byte;
    bits+=8;
    while (bits>=5) {
      bits-=5;
      output+=base32[(buffer>>>bits)&31];
    }
  }
  if (bits) output+=base32[(buffer<<(5-bits))&31];
  return output;
}

function check(code,key) {
  const step=Math.floor(Date.now()/30000);
  const number=Buffer.alloc(8);
  let valid=false;
  for (const offset of [-1,0,1]) {
    number.writeBigUInt64BE(BigInt(step+offset));
    const digest=createHmac('sha1',key).update(number).digest();
    const pin=String((digest.readUInt32BE(digest[19]&15)&0x7fffffff)%1000000).padStart(6,'0');
    valid=timingSafeEqual(Buffer.from(pin),Buffer.from(code))||valid;
  }
  return valid;
}

async function enrollmentAccount(client,session) {
  const {rows:[account]}=await client.query(`
    select user_id from sessions where id=$1 and revoked_at is null and expires_at>now() and not shared and created_at>now()-interval '5 minutes'
      and exists(select from memberships where user_id=sessions.user_id and school_id is not null and active
        and role in ('teacher','class_teacher','pedagogue','secretary','coordinator','director'))
      and exists(select from webauthn_credentials where user_id=sessions.user_id and revoked_at is null)`,[session]);
  if (!account) throw new Failure(403,'fresh_passkey_required');
  return account.user_id;
}

export function totpRoutes(app,prefix,{plane,security,db,redis}) {
  if (plane!=='staff') return;
  const credentialWrite={credential:true,write:true};
  app.get(prefix+'/me/totp',noInput,request=>security.run(request,async client=>{
    const {rows:[row]}=await client.query(`select exists(select from totp_secrets where user_id=app.current_user()
      and enabled_at is not null and fallback_hash is not null and revoked_at is null) as enabled`);
    return row;
  },{credential:true}));
  app.post(prefix+'/me/totp/prepare',body(z.strictObject({})),request=>security.run(request,async (client,[session])=>{
    await enrollmentAccount(client,session);
    const secret=randomBytes(20);
    const fallback=randomToken();
    await redis.set('totp-enroll:'+session,JSON.stringify({seed:seal(secret.toString('hex')),hash:hash(fallback).toString('hex')}),{EX:300});
    return {seed:encode(secret),fallback};
  },credentialWrite));
  app.post(prefix+'/me/totp/confirm',body(z.strictObject({code:otp})),request=>security.run(request,async (client,[session])=>{
    const user=await enrollmentAccount(client,session);
    await security.rate('totp:enroll',user,5);
    const raw=await redis.getDel('totp-enroll:'+session);
    if (!raw) throw denied();
    const pending=JSON.parse(raw);
    if (!check(request.body.code,Buffer.from(unseal(pending.seed),'hex'))) throw denied();
    await client.query('select app.lock_account($1)',[user]);
    await enrollmentAccount(client,session);
    await client.query('update totp_secrets set revoked_at=now() where user_id=$1 and revoked_at is null',[user]);
    await client.query('insert into totp_secrets(user_id,secret_ciphertext,enabled_at,fallback_hash) values($1,$2,now(),$3)',
      [user,Buffer.from(pending.seed),Buffer.from(pending.hash,'hex')]);
    return {enabled:true};
  },credentialWrite));
  app.post(prefix+'/auth/totp',body(z.strictObject({fallback:token,code:otp,device:uuid,
    publicKey:z.base64url().max(200)})),async (request,reply)=>{
    const {fallback,code,device,publicKey}=request.body;
    await security.publicRate(request,'totp',fallback,5);
    const digest=hash(fallback);
    const key=Buffer.from(publicKey,'base64url');
    deviceKey(key);
    const session=randomUUID(),secret=randomToken(),lifetime=7200;
    const expiresAt=new Date(Date.now()+(lifetime-30)*1000);
    const user=await transaction(db.auth,async client=>{
      const {rows:[account]}=await client.query('select user_id from totp_secrets where fallback_hash=$1 and revoked_at is null',[digest]);
      if (!account) throw denied();
      const user=account.user_id;
      await client.query('select app.lock_account($1)',[user]);
      const {rows:[row]}=await client.query(`select id,secret_ciphertext from totp_secrets
        where user_id=$1 and fallback_hash=$2 and enabled_at is not null and revoked_at is null for update`,[user,digest]);
      const {rowCount}=await client.query(`select id from memberships where user_id=$1 and school_id is not null and active
        and role in ('teacher','class_teacher','pedagogue','secretary','coordinator','director') limit 1`,[user]);
      if (!row || !rowCount || !check(code,Buffer.from(unseal(row.secret_ciphertext.toString()),'hex'))) throw denied();
      await client.query('select app.open_device_session($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [user,device,key,'Резервна пријава',session,hash(secret),'staff',expiresAt,hash(request.ip)]);
      await client.query("select app.begin_credential_request($1,$2,'staff')",[session,secret]);
      await client.query('update sessions set shared=true where id=$1',[session]);
      await client.query('update totp_secrets set revoked_at=now() where id=$1',[row.id]);
      await client.query("insert into login_events(user_id,device_id,method,status,ip_hash) values($1,$2,'totp','success',$3)",
        [user,device,hash(request.ip)]);
      await client.query('select app.queue_login_alert($1)',[session]);
      return user;
    });
    await redis.multi().set('shared:'+session,'1',{EX:lifetime}).set('active:'+session,'1',{EX:600}).exec();
    security.setCookie(reply,session,secret,lifetime-30);
    return {user,session,device,shared:true,newDevice:true,expiresAt};
  });
}
