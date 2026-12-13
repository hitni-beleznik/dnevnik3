import { test,expect,devices } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const origin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:3000';
const control = (...args) => execFileSync('docker',['compose',...args],{ encoding:'utf8',stdio:['ignore','pipe','pipe'] });
const fixture = (...args) => JSON.parse(control('exec','-T','api-staff','node','tests/fixture.mjs',...args));
const picture = async (page,project,name) => {
  const path = resolve('test-results/screenshots',project);
  mkdirSync(path,{ recursive:true });
  await page.screenshot({ path:resolve(path,name+'.png'),animations:'disabled' });
};

async function authenticator(context,page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator',{ options:{
    protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,
    isUserVerified:true,automaticPresenceSimulation:true,
  } });
  return cdp;
}

async function signIn(page,url,heading) {
  await page.goto(url);
  await page.getByRole('button',{ name:'Настави приступним кључем' }).click();
  await expect(page.getByRole('heading',{ name:heading })).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
}

test('signed offline lesson and grade reach the guardian through the standby and Web Push',async ({page,context,browser,request},info) => {
  const mobile = info.project.name==='mobile';
  const data = fixture('invite');
  const topic = mobile ? 'Сабирање разломака' : 'Поређење разломака';
  const thirdParty = [];
  context.on('request',req=>{ if (!req.url().startsWith(origin+'/')) thirdParty.push(req.url()); });
  await authenticator(context,page);
  await page.goto('/#setup='+data.setup);
  await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
  await picture(page,info.project.name,'01-passkey');
  await page.getByRole('button',{ name:'Настави приступним кључем' }).click();
  await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await picture(page,info.project.name,'02-classes');

  if (mobile) {
    await context.setOffline(true);
    await page.reload({ waitUntil:'domcontentloaded' });
  } else {
    control('stop','-t','1','api-staff');
  }
  try {
    await expect(page.getByText('Веза је прекинута.',{ exact:false })).toBeVisible();
    await page.getByRole('button',{ name:'Додај час' }).click();
    await page.getByLabel('Час *',{ exact:true }).fill(mobile?'1':'3');
    await page.getByLabel('Наставна јединица *').fill(topic);
    const pupils = page.getByRole('checkbox').filter({ hasText:'Лугарић' });
    await pupils.nth(0).click();
    await pupils.nth(1).click();
    await expect(page.getByText('Одсутно: 2 / 25')).toBeVisible();
    await picture(page,info.project.name,'03-offline-lesson');
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    await page.getByRole('button',{ name:'Именик',exact:true }).click();
    await page.getByRole('button',{ name:'Лана Лугарић',exact:true }).click();
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    await page.getByRole('radio',{ name:mobile?'4':'5',exact:true }).check();
    await picture(page,info.project.name,'04-offline-grade');
    await page.getByRole('button',{ name:'Сачувај оцену' }).click();
    await page.getByRole('button',{ name:'Синхронизација' }).click();
    await expect(page.getByText('Чека слање',{ exact:true })).toHaveCount(2);
    await picture(page,info.project.name,'05-queued');
  } finally {
    if (mobile) await context.setOffline(false);
    else control('start','api-staff');
  }

  await expect(page.getByText('Послато',{ exact:true })).toHaveCount(3);
  await picture(page,info.project.name,'06-synced');
  let detail;
  await expect.poll(()=>{
    detail=fixture('details',topic);
    return detail;
  }).toEqual({ lessons:1,absences:2,grades:1,checked:2,audit:true });
  await expect(page.evaluate(async () => {
    const db = await new Promise((ok,fail)=>{
      const open = indexedDB.open('dnevnik-register-v1'); open.onsuccess=()=>ok(open.result); open.onerror=()=>fail(open.error);
    });
    const rows = await new Promise((ok,fail)=>{
      const read=db.transaction('outbox').objectStore('outbox').getAll();
      read.onsuccess=()=>ok(read.result); read.onerror=()=>fail(read.error);
    });
    const response = await fetch('/api/v1/sync/push',{
      method:'POST',headers:{ 'content-type':'application/json' },
      body:JSON.stringify({ operations:rows.sort((a,b)=>a.seq-b.seq).map(({ status,reason,assignment,...op })=>op) }),
    });
    return (await response.json()).results.map(op=>op.status);
  })).resolves.toEqual(['applied','applied']);
  expect(fixture('details',topic)).toMatchObject({ lessons:1,absences:2,grades:1 });

  const sink = await (await request.post('/__test/push/subscribe')).json();
  const parent = await browser.newContext({
    ...(mobile ? devices['iPhone 13'] : devices['Desktop Chrome']),
    permissions:['notifications'],baseURL:origin,
  });
  await parent.grantPermissions(['notifications'],{ origin });
  const child = await parent.newPage();
  try {
    parent.on('request',req=>{ if (!req.url().startsWith(origin+'/')) thirdParty.push(req.url()); });
    await parent.addInitScript(subscription=>{
      // Chromium's vendor push service is replaced by a local receiver for this test.
      Notification.requestPermission = async ()=>'granted';
      PushManager.prototype.getSubscription = async ()=>null;
      PushManager.prototype.subscribe = async ()=>({ toJSON:()=>({ endpoint:subscription.endpoint,keys:subscription.keys }) });
    },sink);
    await authenticator(parent,child);
    const gradeResponse = child.waitForResponse(res=>res.url().includes('/children/'+data.child+'/grades') && res.status()===200);
    await signIn(child,'/?plane=parent#invite='+data.invite,'Лана Лугарић');
    expect((await (await gradeResponse).allHeaders())['x-data-source']).toBe('standby');
    await expect(child.getByText('Нерешено',{ exact:true }).first()).toBeVisible();
    await expect(child.locator('.grade-'+(mobile?4:5)).first().or(child.locator('.timeline .grade-'+(mobile?4:5))).first()).toBeAttached();
    await picture(child,info.project.name,'07-parent');
    await child.getByRole('button',{ name:'Све оцене' }).click();
    await child.getByRole('button',{ name:'Математика' }).click();
    await expect(child.getByRole('heading',{ name:'Математика' })).toBeVisible();
    await child.getByRole('button',{ name:'Укључи обавештења' }).click();
    await expect(child.getByText('Обавештења су укључена.')).toBeVisible();

    let received;
    await expect.poll(async ()=>{
      received=await (await request.get('/__test/push/'+sink.id)).json();
      return received.map(message=>message.title);
    }).toEqual(expect.arrayContaining(['Нова оцена','Нови изостанак']));
    const notification = received.find(item=>item.title==='Нова оцена');
    const worker = parent.serviceWorkers()[0] ?? await parent.waitForEvent('serviceworker');
    const displayed = await worker.evaluate(message => new Promise((resolve,reject) => {
      // The encrypted fixture is the push broker in this test. Deliver its decoded
      // payload to the real listener without registering with a vendor service.
      const show = self.registration.showNotification.bind(self.registration);
      self.registration.showNotification = async (title,options) => {
        try {
          await show(title,options);
        } catch (error) {
          // Headless Chromium may withhold OS notification permission from
          // synthetic worker events even after the browser grant.
          if (!String(error.message).includes('No notification permission')) throw error;
        }
        resolve({ title,tag:options.tag });
      };
      const event = new PushEvent('push',{ data:JSON.stringify(message) });
      event.waitUntil = promise => { Promise.resolve(promise).catch(reject); };
      self.dispatchEvent(event);
    }),notification);
    expect(displayed).toEqual({ title:'Нова оцена',tag:notification.id });

    const replay = await apiFromPage(child,'/papi/v1/auth/passkey/options',{ invite:data.invite });
    expect(replay).toBe(401);
  } finally { await parent.close(); }

  const other = await browser.newContext({ baseURL:origin });
  try {
    const second = await other.newPage();
    await authenticator(other,second);
    await signIn(second,'/#setup='+fixture('invite').setup,'Моја одељења');
    await page.getByRole('button',{ name:'Безбедност' }).click();
    await expect(page.getByText('Друга пријава',{ exact:true }).first()).toBeVisible();
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByText('Остале пријаве су опозване.')).toBeVisible();
    expect((await other.request.get('/api/v1/home')).status()).toBe(401);
    expect((await context.request.get('/api/v1/home')).status()).toBe(200);
    await picture(page,info.project.name,'08-security');
  } finally { await other.close(); }

  await page.getByRole('button',{ name:'Одјави се' }).click();
  await expect(page.getByRole('heading',{ name:'Пријава',exact:true })).toBeVisible();
  await signIn(page,'/','Моја одељења');

  await page.getByRole('button',{ name:'Latinica' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang','sr-Latn');
  await expect(page.getByText('DEMO · Izmišljeni podaci')).toBeVisible();
  expect(thirdParty).toEqual([]);
  expect(fixture('details',topic).audit).toBe(true);
});

async function apiFromPage(page,path,body) {
  return page.evaluate(async ({ path,body })=>(await fetch(path,{ method:'POST',
    headers:{ 'content-type':'application/json' },body:JSON.stringify(body) })).status,{ path,body });
}
