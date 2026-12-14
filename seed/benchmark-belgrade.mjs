import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const prefix='60000000-0000-4000-8000-0000000';
const year=prefix+'00003';
const region=prefix+'20001';
const session=prefix+'29993';
const ministry=prefix+'29994';
const compact=process.env.D3_BELGRADE_COMPACT==='1';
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
      assert.equal(data.schools.length,compact?2:282);
      assert(data.schools.every(school=>school.under_minimum===school.pupils));
      assert(data.schools.reduce((sum,school)=>sum+school.logged,0)>(compact?1000:500000));
    } else {
      assert(data.total.pupils>=(compact?1490:193820));
      assert.equal(data.regions.find(row=>row.id===region).metrics.under_minimum,compact?1495:193820);
      assert(data.total.logged>(compact?1000:500000));
    }
  }
  console.log(`${label} HTTP first ${times[0].toFixed(1)} ms, warm ${times.slice(1).map(time=>time.toFixed(1)).join(', ')} ms`);
  const warm=times.slice(1).sort((a,b)=>a-b);
  const median=warm[Math.floor(warm.length/2)];
  const max=warm.at(-1);
  console.log(`${label} HTTP warm median ${median.toFixed(1)} ms, max ${max.toFixed(1)} ms`);
  assert(median<=500 && max<=1000,`${label} HTTP budget exceeded`);
}
