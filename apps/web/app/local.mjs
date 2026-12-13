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

export async function forgetAccount(plane,session) {
  await db.transaction('rw',db.state,async () => {
    const key = 'account:' + plane;
    if ((await saved(key))?.session === session) await db.state.delete(key);
  });
}

export async function newDevice() {
  const pair = await crypto.subtle.generateKey({ name:'ECDSA',namedCurve:'P-256' },false,['sign','verify']);
  return {
    id:crypto.randomUUID(),key:pair.privateKey,
    publicKey:base64url(await crypto.subtle.exportKey('spki',pair.publicKey)),
  };
}

export async function deviceFor(plane,user) {
  const key = plane === 'staff' ? 'key:staff:' + user : 'key:parent';
  const prior = await saved(key);
  if (prior) return prior;
  const device = await newDevice();
  return db.transaction('rw',db.state,async () => {
    const current = await saved(key);
    if (current) return current;
    if (plane === 'staff') {
      const legacy = await saved('key:staff');
      if (legacy) {
        const account = await saved('account:staff');
        const grant = await saved('grant:' + legacy.id);
        const owner = grant ? JSON.parse(grant.grant).user : account?.device === legacy.id ? account.user : undefined;
        if (owner === user) {
          await save(key,legacy);
          await db.state.delete('key:staff');
          return legacy;
        }
      }
    }
    await save(key,device);
    return device;
  });
}

export async function grantValid(bundle, device, user, now = Date.now()) {
  if (!bundle || !device) return false;
  const claim = JSON.parse(bundle.grant);
  if (claim.device !== device.id || claim.user !== user || claim.expires <= now || (claim.issued && now < claim.issued - 60000)) return false;
  const key = await crypto.subtle.importKey('spki',fromBase64url(bundle.publicKey),
    { name:'ECDSA',namedCurve:'P-256' },false,['verify']);
  return crypto.subtle.verify({ name:'ECDSA',hash:'SHA-256' },key,fromBase64url(bundle.signature),
    new TextEncoder().encode(bundle.grant));
}

export async function queue(account,assignment,payload,absenceNames) {
  const device = await deviceFor('staff',account.user);
  const grant = await saved('grant:' + device.id);
  const now = Date.now() + (grant?.clockOffset ?? 0);
  if (device.id !== account.device || !await grantValid(grant,device,account.user,now)) {
    throw new Error('offline_grant_expired');
  }
  return db.transaction('rw',db.state,db.outbox,async () => {
    const seq = (await saved('seq:' + device.id) ?? 0) + 1;
    const op = {
      id:v7(),school:assignment.school,year:assignment.year,device:device.id,seq,
      time:Math.floor(now/1000),payload:writePayload.parse(payload),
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
