import { isIP } from 'node:net';
import { demoAllowed } from './demo-policy.mjs';
import { demoText } from '../../packages/domain/demo-text.mjs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { deviceKey } from './auth.mjs';
import { transaction } from './db.mjs';
import { Failure,hash,randomToken } from './request.mjs';
import { body } from './routes.mjs';
import { uuid } from '../../packages/domain/write.mjs';

const duration = 3600;
const maxText = 2000;
const demoSchool = '60000000-0000-4000-8000-000000000002';
const mutations = new Set(['POST','PUT','PATCH','DELETE']);
const freeText = {
  '/class-office/minutes':['note'],
  '/justifications':['healthDetail'],
  '/messages':['text'],
  '/school-office/exams':['format','reason'],
  '/school-office/inspection':['note'],
  '/school-office/inspection/reply':['note'],
  '/students/notes':['notes'],
};

function checkWrite(value,depth=0) {
  if (depth > 20 || (typeof value === 'string' && value.length > maxText)) {
    throw new Failure(400,'invalid_input');
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key,item] of Object.entries(value)) {
    if (key.length > maxText) throw new Failure(400,'invalid_input');
    if (key === 'school' && typeof item === 'string' && item.toLowerCase() !== demoSchool) {
      throw new Failure(403,'demo_restricted');
    }
    checkWrite(item,depth+1);
  }
}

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

export function publicDemoRoutes(app,prefix,{plane,db,security}) {
  const role = plane === 'staff'
    ? z.enum(['teacher','class_teacher','director','secretary','region','ministry'])
    : z.literal('parent');
  const login = prefix + '/auth/demo';
  const sessions = prefix + '/me/sessions';

  app.addHook('onRequest',async request => {
    const route = request.routeOptions.url ?? request.url.split('?')[0];
    if (!route.startsWith(prefix + '/')) return;
    const address = demoRateAddress(request.ip);
    if (mutations.has(request.method)) {
      await security.rate('public-demo-write',address,120,60,'demo');
      await security.rate('public-demo-write','all',600,60,'demo');
    } else {
      await security.rate('public-demo-read',address,120,60,'demo');
    }
    if (!demoAllowed.has(request.method+' '+route.slice(prefix.length))) throw new Failure(403,'demo_restricted');
  });

  app.addHook('preValidation',async request => {
    const route = request.routeOptions.url;
    if (!route?.startsWith(prefix + '/') || !mutations.has(request.method)) return;
    if (route === sessions && request.body?.mode !== 'self') throw new Failure(403,'demo_restricted');
    checkWrite(request.body);
  });

  app.addHook('preHandler',async request => {
    const route = request.routeOptions.url;
    if (!route?.startsWith(prefix+'/') || !mutations.has(request.method)) return;
    if (route === prefix + '/sync/push' && request.body.operations.length > 1) {
      await security.rate('public-demo-write','all',600,60,'demo',request.body.operations.length-1);
    }
    for (const field of freeText[route.slice(prefix.length)] ?? []) {
      if (typeof request.body?.[field] === 'string' && request.body[field].trim()) {
        request.body[field]=demoText(request.headers['x-dnevnik3-script']);
      }
    }
  });

  app.post(login,body(z.strictObject({role,device:uuid,publicKey:z.base64url().max(200)})),async (request,reply) => {
    await security.rate('public-demo-login',demoRateAddress(request.ip),30);
    const input = request.body;
    const key = Buffer.from(input.publicKey,'base64url');
    deviceKey(key);
    const session = randomUUID();
    const secret = 'demo-' + randomToken();
    const expiresAt = new Date(Date.now() + duration * 1000);
    const source = hash(demoRateAddress(request.ip));
    const user = await transaction(db.auth,async client => {
      const {rows:[limit]} = await client.query('select app.public_demo_session_available($1) as available',[source]);
      if (!limit.available) throw new Failure(429,'rate_limited');
      // This resolver is installed exclusively by the synthetic public seed.
      const {rows:[account]} = await client.query('select app.public_demo_account($1,$2) as id',[plane,input.role]);
      if (!account.id) throw new Failure(400,'invalid_input');
      await client.query('select app.open_device_session($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [account.id,input.device,key,'DEMO',session,hash(secret),plane,expiresAt,source]);
      return account.id;
    });
    try {
      if (plane === 'staff') {
        await db.sync.query('select app.initialize_device_sync($1,$2,$3)',[input.device,session,secret]);
      } else {
        // Let the new demo session reach the standby before the first read.
        for (let attempt=0;;attempt++) {
          const {rowCount} = await db.authStandby.query('select id from sessions where id=$1',[session]);
          if (rowCount) break;
          if (attempt === 19) throw new Failure(503,'standby_not_current');
          await new Promise(resolve=>setTimeout(resolve,100));
        }
      }
    } catch (error) {
      await db.auth.query('update sessions set revoked_at=now() where id=$1',[session]);
      throw error;
    }
    security.setCookie(reply,session,secret,duration);
    return {user,session,device:input.device,expiresAt,demo:true,shared:true};
  });
}
