import { startAuthentication,startRegistration } from '@simplewebauthn/browser';
import { fromBase64url, sign } from '../../../packages/sync/signature.mjs';
import { deviceFor,saved,save,operations,db } from './local.mjs';

export async function api(plane,path,{ method='GET',body }={}) {
  const response = await fetch((plane === 'staff' ? '/api/v1' : '/papi/v1') + path,{
    method,credentials:'same-origin',cache:'no-store',
    ...(body === undefined ? {} : { headers:{ 'content-type':'application/json' },body:JSON.stringify(body) }),
    signal:AbortSignal.timeout(9000),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error),{ status:response.status });
  return result;
}

export async function login(plane,link,invite) {
  const device = await deviceFor(plane);
  const challenge = await api(plane,'/auth/passkey/options',{ method:'POST',body:{ link,invite } });
  const start = challenge.mode === 'registration' ? startRegistration : startAuthentication;
  const response = await start({ optionsJSON:challenge.options });
  const account = await api(plane,'/auth/passkey/verify',{ method:'POST',body:{
    attempt:challenge.attempt,response,invite,device:device.id,publicKey:device.publicKey,
    deviceProof:await sign(device.key,challenge.options.challenge),
    label:/Android|iPhone|Mobile/.test(navigator.userAgent) ? 'Телефон' : 'Рачунар',
  } });
  await save('account:' + plane,account);
  if (plane === 'staff') await renewGrant(account);
  return account;
}

export async function renewGrant(account) {
  const device = await deviceFor('staff');
  const grant = await api('staff','/devices',{ method:'POST',body:{ device:account.device,publicKey:device.publicKey } });
  await save('grant:' + account.device,grant);
  await save('grantRenewed:' + account.device,Date.now());
}
export async function sync(account) {
  const device = account.device;
  const pending = (await operations(device)).filter(row => row.status === 'pending').slice(0,25);
  if (pending.length) {
    const lines = pending.map(({ status,assignment,reason,skippedAbsences,absenceNames, ...op }) => op);
    const { results } = await api('staff','/sync/push',{ method:'POST',body:{ operations:lines } });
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
  const snapshot = await api('staff','/sync/pull' + (previous?.cursor ? '?since=' + encodeURIComponent(previous.cursor) : ''));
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
