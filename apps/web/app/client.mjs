import { startAuthentication,startRegistration } from '@simplewebauthn/browser';
import { v7 } from 'uuid';
import { payload as writePayload,uuid } from '../../../packages/domain/write.mjs';
import { fromBase64url, sign,signatureMessage } from '../../../packages/sync/signature.mjs';
import { deviceFor,newDevice,saved,save,operations,db } from './local.mjs';

let staffSession;
const sharedDevices = new WeakMap();
export function bindStaffSession(session) { staffSession = session; }

export async function api(plane,path,{ method='GET',body,session=staffSession }={}) {
  const headers = {};
  if (document.documentElement.lang==='sr-Latn') headers['x-dnevnik3-script']='latn';
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (plane === 'staff' && session) headers['x-dnevnik3-session'] = session;
  const response = await fetch((plane === 'staff' ? '/api/v1' : '/papi/v1') + path,{
    method,credentials:'same-origin',cache:'no-store',headers,
    ...(body === undefined ? {} : { body:JSON.stringify(body) }),
    signal:AbortSignal.timeout(path.startsWith('/school-office/jisp')?60000:9000),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error),{ status:response.status,data:result });
  return result;
}

export async function demoLogin(plane,role) {
  const device = await newDevice();
  const account = await api(plane,'/auth/demo',{method:'POST',session:null,
    body:{role,device:device.id,publicKey:device.publicKey}});
  sharedDevices.set(account,{device,seq:0,pending:null});
  return account;
}

export async function login(plane,link,invite,shared = false) {
  const challenge = await api(plane,'/auth/passkey/options',{ method:'POST',body:{ link,invite,shared } });
  shared ||= challenge.hardware ?? false;
  const start = challenge.mode === 'registration' ? startRegistration : startAuthentication;
  const response = await start({ optionsJSON:challenge.options });
  const handle = challenge.mode === 'registration' ? challenge.options.user.id : response.response.userHandle;
  const user = plane === 'staff' ? uuid.parse(new TextDecoder().decode(fromBase64url(handle))) : undefined;
  const device = shared ? await newDevice() : await deviceFor(plane,user);
  const account = await api(plane,'/auth/passkey/verify',{ method:'POST',body:{
    attempt:challenge.attempt,response,invite,device:device.id,publicKey:device.publicKey,
    deviceProof:await sign(device.key,challenge.options.challenge),
    label:/Android|iPhone|Mobile/.test(navigator.userAgent) ? 'Телефон' : 'Рачунар',
  } });
  if (account.shared) {
    sharedDevices.set(account,{ device,seq:0,pending:null });
    if (plane === 'staff') await api(plane,'/devices',{ method:'POST',session:account.session,
      body:{ device:account.device,publicKey:device.publicKey } });
  } else {
    if (plane === 'staff') await renewGrant(account);
    await save('account:' + plane,account);
    navigator.serviceWorker?.register('/sw.js').catch(() => {});
  }
  return account;
}

export async function startEid(mode) {
  const {url}=await api('staff','/auth/eid/start',{method:'POST',body:{mode}});
  location.assign(url);
}

export async function finishEid(code,state) {
  const device=await newDevice();
  const account=await api('staff','/auth/eid/finish',{method:'POST',body:{
    code,state,device:device.id,publicKey:device.publicKey,proof:await sign(device.key,state),
  }});
  if (account.linked) return account;
  device.id=account.device;
  sharedDevices.set(account,{device,seq:account.sequence,pending:null});
  await api('staff','/devices',{method:'POST',session:account.session,body:{device:device.id,publicKey:device.publicKey}});
  return account;
}

export async function renewGrant(account) {
  const device = await deviceFor('staff',account.user);
  const grant = await api('staff','/devices',{
    method:'POST',session:account.session,body:{ device:account.device,publicKey:device.publicKey },
  });
  const { issued } = JSON.parse(grant.grant);
  await save('grant:' + account.device,{ ...grant,clockOffset:typeof issued === 'number' ? issued - Date.now() : 0 });
  await save('grantRenewed:' + account.device,Date.now());
}
export async function sharedWrite(account,assignment,input) {
  const state = sharedDevices.get(account);
  if (!state || state.busy) throw new Error('shared_busy');
  const push = async operation => (await api('staff','/sync/push',{ method:'POST',session:account.session,
    body:{ operations:[operation] } })).results[0];
  state.busy = true;
  try {
    if (state.pending) {
      const previous = state.pending;
      const result = await push(previous);
      state.pending = null;
      state.seq = previous.seq;
      if (JSON.stringify(previous.payload) === JSON.stringify(writePayload.parse(input))) return result;
    }
    const op = { id:v7(),school:assignment.school,year:assignment.year,device:state.device.id,
      seq:state.seq+1,time:Math.floor(Date.now()/1000),payload:writePayload.parse(input) };
    op.signature = await sign(state.device.key,signatureMessage(op));
    state.pending = op;
    const result = await push(op);
    state.pending = null;
    state.seq = op.seq;
    return result;
  } finally { state.busy = false; }
}

export async function sync(account) {
  if (account.shared) return api('staff','/sync/pull',{ session:account.session });

  const device = account.device;
  const pending = (await operations(device)).filter(row => row.status === 'pending').slice(0,25);
  if (pending.length) {
    const lines = pending.map(({ id,school,year,device,seq,time,payload,signature }) =>
      ({ id,school,year,device,seq,time,payload,signature }));
    const { results } = await api('staff','/sync/push',{ method:'POST',session:account.session,body:{ operations:lines } });
    await db.transaction('rw',db.outbox,async () => {
      for (const result of results) {
        const row = await db.outbox.get(result.id);
        if (row?.status === 'pending') await db.outbox.update(result.id,{ status:result.status,reason:result.reason,skippedAbsences:result.skippedAbsences });
      }
    });
  }
  const last = await saved('grantRenewed:' + device);
  if (Date.now() - (last ?? 0) > 86400000) await renewGrant(account);
  const previous = await saved('snapshot:' + account.user);
  const snapshot = await api('staff','/sync/pull' + (previous?.cursor ? '?since=' + encodeURIComponent(previous.cursor) : ''),{ session:account.session });
  if (snapshot.user !== account.user) throw Object.assign(new Error('session_required'),{ status:401 });
  if (snapshot.unchanged) return previous;
  await save('snapshot:' + account.user,snapshot);
  return snapshot;
}

export async function subscribeToPush(plane) {
  if (!('serviceWorker' in navigator) || !('Notification' in window)) throw new Error('push_unavailable');
  if (await Notification.requestPermission() !== 'granted') return false;
  const { publicKey } = await api(plane,'/push-key');
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription() ||
    await registration.pushManager.subscribe({ userVisibleOnly:true,applicationServerKey:fromBase64url(publicKey) });
  await api(plane,'/push-subscriptions',{ method:'POST',body:subscription.toJSON() });
  return true;
}

export async function currentPush(plane) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return false;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return false;
  const { subscribed } = await api(plane,'/push-subscriptions/status',{
    method:'POST',body:{ endpoint:subscription.toJSON().endpoint },
  });
  return subscribed;
}

export async function disablePush(plane) {
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  await api(plane,'/push-subscriptions',{ method:'DELETE',body:{ endpoint:subscription.toJSON().endpoint } });
  await subscription.unsubscribe();
}

export async function fallbackLogin(fallback,code) {
  const device=await newDevice();
  const account=await api('staff','/auth/totp',{method:'POST',body:{fallback,code,device:device.id,publicKey:device.publicKey}});
  sharedDevices.set(account,{device,seq:0,pending:null});
  await api('staff','/devices',{method:'POST',session:account.session,body:{device:device.id,publicKey:device.publicKey}});
  return account;
}

export async function unlinkEid() {
  const {attempt,options}=await api('staff','/auth/eid/unlink-options',{method:'POST',body:{}});
  const response=await startAuthentication({optionsJSON:options});
  return api('staff','/auth/eid/link',{method:'DELETE',body:{attempt,response}});
}
