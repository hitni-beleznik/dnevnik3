import { createServer } from 'node:http';
import { createHash,randomBytes,sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const key=readFileSync('/qa/private.pem');
const origin=process.env.PUBLIC_ORIGIN;
const issuer=origin+'/__test/eid';
const client='dnevnikt3-test';
const redirect=origin+'/?eid=1';
const pending=new Map();
const random=()=>randomBytes(32).toString('hex');
const digest=text=>createHash('sha256').update(text).digest('base64url');
const json=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const stop=res=>res.writeHead(400).end();
createServer(async (req,res)=>{
  const url=new URL(req.url,origin);
  if (req.method==='GET'&&url.pathname==='/__test/eid/authorize') {
    const query=url.searchParams;
    if (query.get('redirect_uri')!==redirect||query.get('client_id')!==client||
        query.get('code_challenge_method')!=='S256'||query.get('response_type')!=='code') return stop(res);
    const subject=req.headers.cookie?.match(/\bd3-eid-mock=([a-f0-9]{64})\b/u)?.[1]??random();
    const code=random();
    pending.set(code,{subject,nonce:query.get('nonce'),challenge:query.get('code_challenge')});
    setTimeout(()=>pending.delete(code),300000).unref();
    const callback=new URL(redirect);
    callback.searchParams.set('state',query.get('state'));
    callback.searchParams.set('code',code);
    return res.writeHead(302,{location:callback.href,'set-cookie':'d3-eid-mock='+subject+'; Path=/; HttpOnly; SameSite=Lax'}).end();
  }
  if (req.method==='POST'&&url.pathname==='/token') {
    let input='';
    for await (const chunk of req) {
      input+=chunk;
      if (input.length>8000) return stop(res);
    }
    const form=new URLSearchParams(input),code=form.get('code'),flow=pending.get(code);
    pending.delete(code);
    if (!flow||form.get('client_id')!==client||form.get('redirect_uri')!==redirect||
        form.get('grant_type')!=='authorization_code'||digest(form.get('code_verifier')??'')!==flow.challenge) return stop(res);
    const now=Math.floor(Date.now()/1000);
    const message=json({alg:'RS256',typ:'JWT'})+'.'+json({iss:issuer,sub:flow.subject,aud:client,
      nonce:flow.nonce,iat:now,exp:now+60});
    const id_token=message+'.'+sign('RSA-SHA256',Buffer.from(message),key).toString('base64url');
    return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id_token}));
  }
  res.writeHead(404).end();
}).listen(8080,'0.0.0.0');
