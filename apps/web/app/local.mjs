import { payload as writePayload } from '../../../packages/domain/write.mjs';
import Dexie from 'dexie';
import { v7 } from 'uuid';
import { base64url,fromBase64url,sign,signatureMessage } from '../../../packages/sync/signature.mjs';

export const db = new Dexie('dnevnik-register-v1');
db.version(1).stores({ state:'key',outbox:'id,[device+seq],device' });

export async function saved(key) {
  return (await db.state.get(key))?.value;
}
export async function save(key,value) {
  await db.state.put({ key,value });
}

export async function deviceFor(plane) {
  const prior = await saved('key:' + plane);
  if (prior) return prior;
  const pair = await crypto.subtle.generateKey({ name:'ECDSA',namedCurve:'P-256' },false,['sign','verify']);
  const device = {
    id:crypto.randomUUID(),key:pair.privateKey,
    publicKey:base64url(await crypto.subtle.exportKey('spki',pair.publicKey)),
  };
  return db.transaction('rw',db.state,async () => {
    const current = await saved('key:' + plane);
    if (current) return current;
    await save('key:' + plane,device);
    return device;
  });
}

export async function grantValid(bundle, device, user) {
  if (!bundle || !device) return false;
  const claim = JSON.parse(bundle.grant);
  if (claim.device !== device.id || claim.user !== user || claim.expires <= Date.now()) return false;
  const key = await crypto.subtle.importKey('spki',fromBase64url(bundle.publicKey),
    { name:'ECDSA',namedCurve:'P-256' },false,['verify']);
  return crypto.subtle.verify({ name:'ECDSA',hash:'SHA-256' },key,fromBase64url(bundle.signature),
    new TextEncoder().encode(bundle.grant));
}

export async function queue(account,assignment,payload,absenceNames) {
  const device = await deviceFor('staff');
  if (!await grantValid(await saved('grant:' + device.id),device,account.user)) {
    throw new Error('offline_grant_expired');
  }
  return db.transaction('rw',db.state,db.outbox,async () => {
    const seq = (await saved('seq:' + device.id) ?? 0) + 1;
    const op = {
      id:v7(),school:assignment.school,year:assignment.year,device:device.id,seq,
      time:Math.floor(Date.now()/1000),payload:writePayload.parse(payload),
    };
    op.signature = await Dexie.waitFor(sign(device.key,signatureMessage(op)));
    await db.outbox.add({ ...op,status:'pending',assignment:assignment.id,absenceNames });
    await save('seq:' + device.id,seq);
    return op.id;
  });
}

export async function operations(device) {
  const rows = await db.outbox.where('device').equals(device).sortBy('seq');
  return rows.sort((a,b) => a.seq-b.seq);
}
