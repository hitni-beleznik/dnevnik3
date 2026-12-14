import { isIP } from 'node:net';
import { createHash } from 'node:crypto';

export function demoRateAddress(address) {
  if (isIP(address)!==6) return address;
  const [host]=address.split('%');
  const [left,right]=host.split('::');
  const parse=part=>(part || '').split(':').filter(Boolean).flatMap(word=>{
    if (isIP(word)!==4) return [parseInt(word,16)];
    const [a,b,c,d]=word.split('.').map(Number);
    return [a*256+b,c*256+d];
  });
  const start=parse(left),end=parse(right);
  const words=right===undefined?start:[...start,...Array(8-start.length-end.length).fill(0),...end];
  if (words.slice(0,5).every(word=>word===0)&&words[5]===65535) {
    return [words[6]>>8,words[6]&255,words[7]>>8,words[7]&255].join('.');
  }
  return words.slice(0,4).join(':')+'/64';
}

// The quota and the mutations commit together. Failed requests and rolled
// back sync attempts never spend either counter.
export function chargeDemoWrites(client, request, count) {
  if (!count) return;
  const source = createHash('sha256').update(demoRateAddress(request.ip)).digest();
  return client.query('select app.charge_public_demo_writes($1,$2)',[source,count]);
}
