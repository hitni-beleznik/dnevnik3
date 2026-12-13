import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const prefix='60000000-0000-4000-8000-0000000';
const year=prefix+'00003';
const region=prefix+'20001';
const session=prefix+'29993';
const ministry=prefix+'29994';
const tokens=[randomBytes(32).toString('hex'),randomBytes(32).toString('hex')];

execFileSync('docker',['compose','exec','-T','pg-primary','psql','-X','-v','ON_ERROR_STOP=1','-U','postgres'],{
  input:`update sessions set expires_at=now()+interval '15 minutes',token_hash=sha256(convert_to('${tokens[0]}','UTF8')) where id='${session}';
    update sessions set expires_at=now()+interval '15 minutes',token_hash=sha256(convert_to('${tokens[1]}','UTF8')) where id='${ministry}';`,
});

for (const [label,path,id,token] of [
  ['region','region/'+region,session,tokens[0]],
  ['Ministry','national',ministry,tokens[1]],
]) {
  const times=[];
  for (let attempt=0;attempt<8;attempt++) {
    const start=performance.now();
    const response=await fetch(process.env.PUBLIC_ORIGIN+'/api/v1/oversight/'+path+'?year='+year+'&term=1',{
      headers:{cookie:'__Host-dnevnik3-staff='+id+'.'+token},signal:AbortSignal.timeout(2500),
    });
    assert.equal(response.status,200);
    const data=await response.json();
    times.push(performance.now()-start);
    if (label==='region') {
      assert.equal(data.schools.length,282);
      assert(data.schools.reduce((sum,school)=>sum+school.logged,0)>500000);
    } else {
      assert(data.total.pupils>=193822);
      assert(data.total.logged>500000);
    }
  }
  console.log(`${label} HTTP first ${times[0].toFixed(1)} ms, warm ${times.slice(1).map(time=>time.toFixed(1)).join(', ')} ms`);
  assert(Math.max(...times)<500,`${label} HTTP request exceeded 500 ms`);
}
