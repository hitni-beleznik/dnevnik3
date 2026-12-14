import { createPublicKey,randomUUID,verify } from 'node:crypto';
import { z } from 'zod';
import { generateAuthenticationOptions,verifyAuthenticationResponse } from '@simplewebauthn/server';
import { uuid } from '../../packages/domain/write.mjs';
import { rawToDer } from '../../packages/sync/signature.mjs';
import { deviceKey } from './auth.mjs';
import { transaction } from './db.mjs';
import { Failure,hash,randomToken,token } from './request.mjs';
import { body,noInput } from './routes.mjs';

const denied=()=>new Failure(401,'sign_in_failed');
const cookieName='__Host-dnevnik3-eid';
const ttl=300;
const claims=z.object({iss:z.string(),sub:z.string().min(1).max(255),aud:z.union([z.string(),z.array(z.string())]),
  azp:z.string().optional(),exp:z.number().int(),iat:z.number().int(),nbf:z.number().int().optional(),nonce:token});
const finish=z.strictObject({state:token,code:z.string().min(1).max(2048),device:uuid,
  publicKey:z.base64url().max(200),proof:z.base64url().length(86)});

function endpoint(value,test) {
  const url=new URL(value);
  if ((url.protocol!=='https:'&&!test)||url.username||url.password||url.hash) throw new Error('eid_endpoint_invalid');
  return url.href;
}

export function oidcProvider(env,origin) {
  const test=env.DEMO_TEST_EID==='1'&&env.DEMO_TEST_PUSH==='1';
  const client=env.D3_EID_CLIENT_ID;
  if (!client) throw new Error('eid_client_id_required');
  const issuer=endpoint(env.D3_EID_ISSUER,test).replace(/\/$/u,'');
  const auth=endpoint(env.D3_EID_AUTHORIZE,test);
  const exchange=endpoint(env.D3_EID_TOKEN,test);
  const redirect=new URL('/?eid=1',origin).href;
  const key=createPublicKey(Buffer.from(env.D3_EID_PUBLIC_KEY,'base64'));
  if (key.asymmetricKeyType!=='rsa'||key.asymmetricKeyDetails.modulusLength<2048) throw new Error('eid_rsa_key_required');
  return {
    id:'oidc:'+hash(issuer).toString('hex'),
    authorization({state,verifier,nonce}) {
      const url=new URL(auth);
      const params={client_id:client,redirect_uri:redirect,response_type:'code',scope:'openid',
        state,nonce,code_challenge:hash(verifier).toString('base64url'),code_challenge_method:'S256',prompt:'login'};
      for (const [k,v] of Object.entries(params)) url.searchParams.set(k,v);
      return url.href;
    },
    async identity(code,{verifier,nonce}) {
      try {
        const form=new URLSearchParams({grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:redirect,client_id:client});
        if (env.D3_EID_CLIENT_SECRET) form.set('client_secret',env.D3_EID_CLIENT_SECRET);
        const response=await fetch(exchange,{method:'POST',body:form,redirect:'error',signal:AbortSignal.timeout(6000)});
        if (!response.ok) throw denied();
        const {id_token}=await response.json();
        if (typeof id_token!=='string'||id_token.length>12000) throw denied();
        const parts=id_token.split('.');
        if (parts.length!==3||!parts.every(part=>/^[A-Za-z0-9_-]+$/u.test(part))) throw denied();
        const [header,payload,signature]=parts;
        const parse=part=>JSON.parse(Buffer.from(part,'base64url'));
        const jose=parse(header);
        if (jose.alg!=='RS256'||jose.crit!==undefined||
          !verify('RSA-SHA256',Buffer.from(header+'.'+payload),key,Buffer.from(signature,'base64url'))) throw denied();
        const identity=claims.parse(parse(payload));
        const audience=[identity.aud].flat();
        const now=Math.floor(Date.now()/1000);
        if (identity.iss!==issuer||identity.nonce!==nonce||!audience.includes(client)||
          ((audience.length!==1||identity.azp!==undefined)&&identity.azp!==client)||
          identity.exp<=now||identity.iat>now+30||identity.iat<now-ttl||
          (identity.nbf??0)>now) throw denied();
        return hash(JSON.stringify(['oidc',issuer,identity.sub]));
      } catch { throw denied(); }
    },
  };
}

// A dedicated TLS listener must verify the configured qualified CA and apply
// certificate policy and revocation checks before calling this adapter.
export function qualifiedCertificateProvider(validateCertificate) {
  return {
    async identity(socket) {
      if (!socket?.encrypted||!socket.authorized) throw denied();
      const certificate=socket.getPeerX509Certificate();
      const subject=certificate&&await validateCertificate(certificate);
      if (typeof subject!=='string'||!subject) throw denied();
      return hash(JSON.stringify(['qualified-certificate',subject]));
    },
  };
}

export function eidRoutes(app,prefix,{security,origin,redis,db}) {
  const enabled=process.env.D3_EID_ENABLED==='1';
  const base=prefix+'/auth/eid';
  app.get(base,noInput,async ()=>({enabled}));
  app.get(base+'/link',noInput,req=>security.run(req,async client=>
    (await client.query('select app.account_eid() as linked_at')).rows[0],{credential:true}));
  if (!enabled) return;
  const rpID=new URL(origin).hostname;
  async function requirePasskey(client,session) {
    if (!(await client.query('select app.eid_passkey_session($1) as allowed',[session])).rows[0].allowed)
      throw new Failure(403,'passkey_required');
  }
  app.post(base+'/unlink-options',body(z.strictObject({}).default({})),req=>security.run(req,async (client,[session])=>{
    await requirePasskey(client,session);
    const attempt=randomToken();
    const options=await generateAuthenticationOptions({rpID,userVerification:'required'});
    await redis.set('eid-unlink:'+session+':'+attempt,options.challenge,{EX:180});
    return {attempt,options};
  },{credential:true}));
  const unlink=z.strictObject({attempt:token,response:z.object({id:z.base64url().max(2048)}).passthrough()});
  app.delete(base+'/link',body(unlink.partial().default({})),req=>security.run(req,async (client,[session])=>{
    await requirePasskey(client,session);
    const input=unlink.safeParse(req.body);
    if (!input.success) throw new Failure(403,'passkey_required');
    const {attempt,response}=input.data;
    const challenge=await redis.getDel('eid-unlink:'+session+':'+attempt);
    if (!challenge) throw denied();
    await client.query('select app.lock_account(app.current_user())');
    const {rows:[key]}=await client.query(`select id,public_key,sign_count from webauthn_credentials
      where credential_id=$1 and user_id=app.current_user() and revoked_at is null for update`,
      [Buffer.from(response.id,'base64url')]);
    if (!key) throw denied();
    const assertion=await verifyAuthenticationResponse({
      response,expectedChallenge:challenge,expectedOrigin:origin,expectedRPID:rpID,requireUserVerification:true,
      credential:{id:response.id,publicKey:new Uint8Array(key.public_key),counter:Number(key.sign_count)},
    }).catch(()=>{throw denied();});
    if (!assertion.verified) throw denied();
    await client.query('update webauthn_credentials set sign_count=$1 where id=$2',
      [assertion.authenticationInfo.newCounter,key.id]);
    await client.query('select app.unlink_account_eid()');
    return {linked_at:null};
  },{credential:true,write:true}));
  const provider=oidcProvider(process.env,origin);
  const credential={credential:true,write:true};

  app.post(base+'/start',body(z.strictObject({mode:z.enum(['link','login'])})),async (req,reply)=>{
    const {mode}=req.body;
    await security.publicRate(req,'eid_start',null,20);
    const session=mode==='link'?await security.run(req,async (client,[session])=>{
      await requirePasskey(client,session);
      return session;
    },{credential:true}):null;
    const state=randomToken(),verifier=randomToken(),nonce=randomToken(),browser=randomToken();
    await redis.set('eid:'+state,JSON.stringify({verifier,nonce,session,browser:hash(browser).toString('hex')}),{EX:ttl});
    reply.header('set-cookie',cookieName+'='+browser+'; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age='+ttl);
    return {url:provider.authorization({state,verifier,nonce})};
  });
  app.post(base+'/finish',body(finish),async (req,reply)=>{
    const {state,code,device,publicKey,proof}=req.body;
    await security.publicRate(req,'eid_finish',state,5);
    const browser=req.headers.cookie?.split(';').map(part=>part.trim()).find(part=>part.startsWith(cookieName+'='))?.slice(cookieName.length+1);
    if (!token.safeParse(browser).success) throw denied();
    const browserHash=hash(browser).toString('hex');
    const flow=JSON.parse(await redis.eval(
      "local r=redis.call('GET',KEYS[1]); if r and cjson.decode(r).browser==ARGV[1] then redis.call('DEL',KEYS[1]); return r end",
      {keys:['eid:'+state],arguments:[browserHash]}));
    if (!flow) throw denied();
    const key=Buffer.from(publicKey,'base64url');
    const recordFailure=()=>db.auth.query("insert into login_events(method,status,ip_hash) values('eid','failure',$1)",[hash(req.ip)]);
    let identity;
    try {
      if (!verify('sha256',Buffer.from(state),deviceKey(key),rawToDer(Buffer.from(proof,'base64url')))) throw denied();
      identity=await provider.identity(code,flow);
    } catch {
      if (!flow.session) await recordFailure();
      throw denied();
    }
    if (flow.session) return security.run(req,async (client,[session])=>{
      if (session!==flow.session) throw denied();
      await client.query('select app.link_eid($1,$2)',[session,identity]);
      return {linked:true};
    },credential);

    const session=randomUUID(),secret=randomToken(),lifetime=7200;
    const expiresAt=new Date(Date.now()+(lifetime-30)*1000);
    const result=await transaction(db.auth,async client=>{
      const {rows:[account]}=await client.query('select app.eid_account($1) as id',[identity]);
      if (!account.id) return;
      await client.query('select app.lock_account($1)',[account.id]);
      if ((await client.query('select app.eid_account($1) as id',[identity])).rows[0].id!==account.id) return;
      const {rows:[login]}=await client.query('select * from app.open_eid_session($1,$2,$3,$4,$5,$6,$7,$8)',
        [account.id,device,key,session,hash(secret),expiresAt,hash(req.ip),provider.id]);
      await client.query("select app.begin_credential_request($1,$2,'staff')",[session,secret]);
      await client.query("insert into login_events(user_id,device_id,method,status,ip_hash) values($1,$2,'eid','success',$3)",
        [account.id,login.device,hash(req.ip)]);
      await client.query('select app.queue_login_alert($1)',[session]);
      return {user:account.id,device:login.device,sequence:Number(login.sequence),newDevice:login.fresh};
    });
    if (!result) {
      await recordFailure();
      throw denied();
    }
    await redis.multi().set('shared:'+session,'1',{EX:lifetime}).set('active:'+session,'1',{EX:600}).exec();
    security.setCookie(reply,session,secret,lifetime-30);
    return {...result,session,shared:true,expiresAt};
  });
}
