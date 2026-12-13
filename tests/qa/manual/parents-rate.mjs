// Reproduction for BUG-001 on the README demo stack (port 3000): N parent tabs polling at the app's own pace.
// Usage, from the repo root: node tests/qa/manual/parents-rate.mjs 7
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync,randomBytes,randomUUID } from 'node:crypto';
import http from 'node:http';
const N = Number(process.argv[2] ?? 7);
const psql = sql => execFileSync('docker',['compose','exec','-T','pg-primary','psql','-X','-At','-U','postgres','-v','ON_ERROR_STOP=1','-c',sql],{ encoding:'utf8' });
const sessions = [];
for (let i=0;i<N;i++) {
  const user=randomUUID(),device=randomUUID(),session=randomUUID(),secret=randomBytes(32).toString('hex');
  const key=generateKeyPairSync('ec',{ namedCurve:'prime256v1' }).publicKey.export({ format:'der',type:'spki' }).toString('hex');
  psql(`begin;
    insert into users(id,first_name,last_name) values('${user}','Родитељ','Пробни');
    insert into memberships(school_id,user_id,role) values('60000000-0000-4000-8000-000000000002','${user}','guardian');
    insert into devices(id,user_id,public_key,label) values('${device}','${user}',decode('${key}','hex'),'QA');
    insert into sessions(id,user_id,device_id,plane,token_hash,expires_at) values('${session}','${user}','${device}','parent',sha256(convert_to('${secret}','UTF8')),now()+interval '1 hour');
    commit;`);
  sessions.push('__Host-razrednik-parent='+session+'.'+secret);
}
const get = (path,cookie) => new Promise(resolve => {
  const req = http.request({ host:'127.0.0.1',port:3000,path,headers:{ host:'parent.localhost:3000',cookie } },res => { res.resume(); resolve(res.statusCode); });
  req.on('error',() => resolve(0)); req.end();
});
const counts = {};
const perTab = sessions.map(() => ({}));
const started = Date.now();
while (Date.now()-started < 62000) {
  await Promise.all(sessions.map(async (cookie,index) => {
    for (const path of ['/papi/v1/children','/papi/v1/children','/papi/v1/children']) {
      const code = await get(path,cookie);
      counts[code]=(counts[code]||0)+1; perTab[index][code]=(perTab[index][code]||0)+1;
    }
  }));
  await new Promise(r => setTimeout(r,3500));
}
console.log(N+' parent tabs, 62 s, 3 requests every 3.5 s each:',JSON.stringify(counts));
console.log('per tab:',JSON.stringify(perTab));
