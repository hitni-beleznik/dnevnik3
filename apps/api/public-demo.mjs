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
const blocked = /^\/(?:auth|me|devices|push-key|push-subscriptions|guardian-invites|students\/photo|school-office\/(?:jisp|setup|hardware-requests|access|rollback))(?:\/|$)/;
const oversightWrite = /^\/oversight(?:\/|$)/;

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

export function publicDemoRoutes(app,prefix,{plane,db,security}) {
  const role = plane === 'staff'
    ? z.enum(['teacher','class_teacher','director','secretary','region','ministry'])
    : z.literal('parent');
  const login = prefix + '/auth/demo';
  const sessions = prefix + '/me/sessions';

  app.addHook('onRequest',async request => {
    const route = request.routeOptions.url ?? request.url.split('?')[0];
    if (!route.startsWith(prefix + '/')) return;
    const path = route.slice(prefix.length);
    const write = mutations.has(request.method);
    if (write) await security.rate('public-demo-write',request.ip,120);
    if (route === login && request.method === 'POST') return;
    if (route === sessions && request.method === 'DELETE') return;
    // Allow locale reads for the normal register views, but never update a shared identity.
    if (path === '/me/preferences' && !write) return;
    if (blocked.test(path) || (write && oversightWrite.test(path))) throw new Failure(403,'demo_restricted');
  });

  app.addHook('preValidation',async request => {
    const route = request.routeOptions.url;
    if (!route?.startsWith(prefix + '/') || !mutations.has(request.method)) return;
    if (route === sessions && request.body?.mode !== 'self') throw new Failure(403,'demo_restricted');
    if (route === prefix + '/school-office/register/transfer/decision' ||
        (route === prefix + '/school-office/register/transfer' && request.body?.destination)) {
      throw new Failure(403,'demo_restricted');
    }
    checkWrite(request.body);
  });

  app.post(login,body(z.strictObject({role,device:uuid,publicKey:z.base64url().max(200)})),async (request,reply) => {
    await security.rate('public-demo-login',request.ip,30);
    const input = request.body;
    const key = Buffer.from(input.publicKey,'base64url');
    deviceKey(key);
    const session = randomUUID();
    const secret = 'demo-' + randomToken();
    const expiresAt = new Date(Date.now() + duration * 1000);
    const user = await transaction(db.auth,async client => {
      // This resolver is installed exclusively by the synthetic public seed.
      const {rows:[account]} = await client.query('select app.public_demo_account($1,$2) as id',[plane,input.role]);
      if (!account.id) throw new Failure(400,'invalid_input');
      await client.query('select app.open_device_session($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [account.id,input.device,key,'DEMO',session,hash(secret),plane,expiresAt,hash(request.ip)]);
      return account.id;
    });
    try {
      if (plane === 'staff') {
        await db.sync.query('select app.initialize_device_sync($1,$2,$3)',[input.device,session,secret]);
      } else {
        // The parent plane reads credentials and data from its standby.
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
