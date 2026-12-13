import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { payload } from '../packages/domain/write.mjs';

test('a bulk grade submission is one validated frame with unique pupils', () => {
  const operation = { type:'bulk_grades',assignment:randomUUID(),test:randomUUID(),
    entries:[{ student:randomUUID(),value:4 },{ student:randomUUID(),value:5 }] };
  assert.deepEqual(payload.parse(operation),operation);
  assert.equal(payload.safeParse({ ...operation,entries:[operation.entries[0],operation.entries[0]] }).success,false);
  assert.equal(payload.safeParse({ ...operation,entries:[{ ...operation.entries[0],value:6 }] }).success,false);
  assert.equal(payload.safeParse({ ...operation,entries:[] }).success,false);
});

test('a rotating shift is recorded in the signed lesson frame', () => {
  const operation = { type:'lesson',assignment:randomUUID(),date:'2026-12-10',topic:'Разломци',
    period:1,block:false,absences:[],shift:'afternoon' };
  assert.deepEqual(payload.parse(operation),operation);
});

test('offline shell precache retries an interrupted service-worker installation', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const worker = await readFile(new URL('../apps/web/public/sw-template.js',import.meta.url),'utf8');
  const listeners = new Map();
  let attempts = 0;
  let active = false;
  runInNewContext(worker,{
    CACHE:'test',ASSETS:['/'],setTimeout:queueMicrotask,
    self:{
      addEventListener:(name,handler)=>listeners.set(name,handler),
      skipWaiting:async()=>{ active=true; },
    },
    caches:{ open:async()=>({ addAll:async()=>{
      if (++attempts===1) throw new TypeError('Network changed');
    } }) },
  });
  let installation;
  listeners.get('install')({ waitUntil:promise=>{ installation=promise; } });
  await installation;
  assert.equal(attempts,2);
  assert.equal(active,true);
});
