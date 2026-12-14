import { test,expect,devices } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { appendFileSync,mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const origin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:3000';
const parentOrigin = process.env.PARENT_ORIGIN || origin;
const mailpit = 'http://localhost:' + (process.env.MAILPIT_PORT ?? '8025');
const control = (...args) => execFileSync('docker',['compose',...args],{ encoding:'utf8',stdio:['ignore','pipe','pipe'] });
const fixture = (...args) => JSON.parse(control('exec','-T','api-staff','node','tests/fixture.mjs',...args));
const picture = async (page,project,name) => {
  const path = resolve(process.env.VERIFY_OUTPUT??'test-results','screenshots',project);
  mkdirSync(path,{ recursive:true });
  await page.screenshot({ path:resolve(path,name+'.png'),animations:'disabled' });
};

async function fakePush(context,subscription,host) {
  await context.grantPermissions(['notifications'],{ origin:host });
  await context.addInitScript(subscription=>{
    // Use the encrypted Compose test sink in place of a vendor push service.
    Notification.requestPermission = async ()=>'granted';
    PushManager.prototype.getSubscription = async ()=>null;
    PushManager.prototype.subscribe = async ()=>({ toJSON:()=>({ endpoint:subscription.endpoint,keys:subscription.keys }) });
  },subscription);
}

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
  await page.getByRole('button',{ name:'Пријави ме' }).click();
  await expect(page.getByRole('heading',{ name:heading })).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
}

test('signed offline lesson and grade reach the guardian through the standby and Web Push',async ({page,context,browser,request},info) => {
  const mobile = info.project.name==='mobile';
  const data = fixture('invite');
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,data.setup+'\n'+data.invite+'\n');
  const topic = mobile ? 'Сабирање разломака' : 'Поређење разломака';
  const thirdParty = [];
  context.on('request',req=>{ if (![origin,parentOrigin].some(host=>req.url().startsWith(host+'/'))) thirdParty.push(req.url()); });
  const staffSink = await (await request.post('/__test/push/subscribe')).json();
  await fakePush(context,staffSink,origin);
  await authenticator(context,page);
  await page.goto('/#setup='+data.setup);
  await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
  await picture(page,info.project.name,'01-passkey');
  await page.getByRole('button',{ name:'Пријави ме' }).click();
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
    await expect(page.getByText(mobile?'Нема везе.':'Сервер тренутно не ради.',{ exact:false })).toBeVisible();
    await page.getByRole('button',{ name:'Упиши час' }).click();
    const dateField = page.locator('.date-field');
    await expect(dateField).toHaveAttribute('lang','sr');
    await expect(dateField.locator(mobile ? '.date-mobile > span' : '.date-desktop')).toHaveText(/\d{2}\.\d{2}\.\d{4}\./);
    if (!mobile) {
      await dateField.getByRole('button',{ name:/Датум/ }).click();
      await expect(dateField.locator('.calendar-days small').first()).toHaveText('По');
      await dateField.getByRole('button',{ name:'Следећи месец' }).click();
      await dateField.getByRole('button',{ name:'Данас' }).click();
      await expect(dateField.locator('.calendar')).toHaveCount(0);
    }
    await page.getByLabel('Час *',{ exact:true }).fill(mobile?'1':'3');
    await page.getByLabel('Наставна јединица *').fill(topic);
    const pupils = page.getByRole('checkbox').filter({ hasText:'Лугарић' });
    await pupils.nth(0).click();
    await pupils.nth(0).press('ArrowRight');
    await expect(pupils.nth(1)).toBeFocused();
    await page.keyboard.press('Space');
    await expect(page.getByText('Одсутно: 2 / 25')).toBeVisible();
    await picture(page,info.project.name,'03-offline-lesson');
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    await page.getByRole('button',{ name:'Именик',exact:true }).click();
    await page.getByRole('button',{ name:'Лана Лугарић',exact:true }).click();
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    await page.getByRole('radio',{ name:mobile?'4':'5',exact:true }).check();
    await picture(page,info.project.name,'04-offline-grade');
    await page.getByRole('button',{ name:'Сачувај оцену' }).click();
    await page.getByRole('button',{ name:/^Синхронизација/ }).click();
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
      body:JSON.stringify({ operations:rows.sort((a,b)=>a.seq-b.seq).map(({ id,school,year,device,seq,time,payload,signature })=>({ id,school,year,device,seq,time,payload,signature })) }),
    });
    return (await response.json()).results.map(op=>op.status);
  })).resolves.toEqual(['applied','applied']);
  expect(fixture('details',topic)).toMatchObject({ lessons:1,absences:2,grades:1 });

  const sink = await (await request.post('/__test/push/subscribe')).json();
  const parent = await browser.newContext({
    ...(mobile ? devices['iPhone 13'] : devices['Desktop Chrome']),
    permissions:['notifications'],baseURL:parentOrigin,
  });
  await parent.grantPermissions(['notifications'],{ origin:parentOrigin });
  const child = await parent.newPage();
  try {
    parent.on('request',req=>{ if (![origin,parentOrigin].some(host=>req.url().startsWith(host+'/'))) thirdParty.push(req.url()); });
    await fakePush(parent,sink,parentOrigin);
    await authenticator(parent,child);
    const gradeResponse = child.waitForResponse(res=>res.url().includes('/children/'+data.child+'/grades') && res.status()===200);
    await signIn(child,'/?plane=parent#invite='+data.invite,'Лана Лугарић');
    const response=await gradeResponse;
    expect(['primary','standby']).toContain(response.headers()['x-data-source']);
    await expect.poll(()=>child.evaluate(async url=>
      (await fetch(url,{cache:'no-store'})).headers.get('x-data-source'),response.url())).toBe('standby');
    expect((await parent.cookies()).find(cookie=>cookie.name==='__Host-dnevnik3-parent')).toMatchObject({
      domain:new URL(parentOrigin).hostname,path:'/',secure:true,httpOnly:true,sameSite:'Strict',
    });
    if (parentOrigin !== origin) {
      expect((await request.get(origin+'/papi/v1/children')).status()).toBe(404);
      expect(await child.evaluate(async ()=>(await fetch('/api/v1/home')).status)).toBe(404);
    }
    await expect(child.getByText('Нерешено',{ exact:true })).toHaveCount(1);
    expect(await (await gradeResponse).json()).toHaveLength(1);
    await expect(child.locator('.grade-'+(mobile?4:5)+':visible')).toHaveCount(1);
    await picture(child,info.project.name,'07-parent');
    await child.getByRole('button',{ name:'Све оцене' }).click();
    await child.getByRole('button',{ name:'Математика' }).click();
    await expect(child.getByRole('heading',{ name:'Математика' })).toBeVisible();
    await child.getByRole('button',{ name:'Укључи обавештења' }).click();
    await expect(child.getByText('Обавештења су укључена.')).toBeVisible();

    let received;
    await expect.poll(async ()=>{
      received=await (await request.get('/__test/push/'+sink.id)).json();
      return received.map(message=>message.type);
    }).toEqual(expect.arrayContaining(['grade','absence']));
    const notification = received.find(item=>item.type==='grade');
    expect(Object.keys(notification).sort()).toEqual(['id','type']);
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

  await page.getByRole('button',{ name:'Безбедност' }).click();
  await page.getByRole('button',{ name:'Укључи обавештења о пријави' }).click();
  await expect(page.getByText('Обавештења су укључена.')).toBeVisible();

  const other = await browser.newContext({ baseURL:origin });
  try {
    const second = await other.newPage();
    await authenticator(other,second);
    const secondSetup = fixture('invite').setup;
    if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,secondSetup+'\n');
    await signIn(second,'/#setup='+secondSetup,'Моја одељења');
    await page.getByRole('button',{ name:'Назад' }).click();
    await page.getByRole('button',{ name:'Безбедност' }).click();
    await expect.poll(async () => {
      const alerts = await (await request.get('/__test/push/'+staffSink.id)).json();
      return alerts.some(item => item.type==='login_alert' && Object.keys(item).length===2);
    }).toBe(true);
    await expect(page.getByText('Друга пријава',{ exact:true })).toBeVisible();
    await picture(page,info.project.name,'08-security');
    const cookies = await context.cookies();
    expect(cookies.find(cookie=>cookie.name==='__Host-dnevnik3-staff')).toMatchObject({
      path:'/',secure:true,httpOnly:true,sameSite:'Strict',
    });
    page.once('dialog',dialog=>dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByText('Све пријаве су опозване.',{ exact:false })).toBeVisible();
    expect((await other.request.get('/api/v1/home')).status()).toBe(401);
    expect((await context.request.get('/api/v1/home')).status()).toBe(401);
    expect(fixture('security-state',data.teacher)).toEqual({
      live_sessions:0,live_passkeys:0,recoveries:0,incidents:1,audit:1,recipients:2,
    });
    await page.getByRole('button',{ name:'Пријави ме' }).click();
    await expect(page.getByText('Пријава није успела.',{ exact:false })).toBeVisible();
  } finally { await other.close(); }

  const inbox = await browser.newPage({ viewport:{ width:1365,height:900 } });
  try {
    const subject = 'Дневник3 · Пријава је пријављена као сумњива';
    await expect.poll(async () => {
      const response = await request.get(mailpit+'/api/v1/messages');
      return (await response.json()).messages.map(mail=>mail.Subject);
    }).toEqual(expect.arrayContaining([subject,'Дневник3 · Нова пријава на ваш налог']));
    await inbox.goto(mailpit);
    await inbox.getByText(subject,{ exact:true }).click();
    await expect(inbox.getByText('nastavnik@example.invalid',{ exact:false }).first()).toBeVisible();
    await picture(inbox,info.project.name,'09-mailpit');
  } finally { await inbox.close(); }

  const coordinator = fixture('coordinator-session');
  const recovery = await request.post('/api/v1/auth/passkey/setup-links',{
    headers:{ origin,cookie:coordinator.cookie },data:{ user:data.teacher,recover:true },
  });
  expect(recovery.status()).toBe(200);
  const { setup } = await recovery.json();
  if (process.env.VERIFY_REDACTION_FILE) appendFileSync(process.env.VERIFY_REDACTION_FILE,coordinator.token+'\n'+setup+'\n');
  await page.goto('/#setup='+setup);
  await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
  await page.getByRole('button',{ name:'Пријави ме' }).click();
  await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();

  await page.getByRole('button',{ name:'Latinica' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang','sr-Latn');
  await expect(page.getByRole('button',{ name:'Dnevnik3',exact:true })).toBeVisible();
  await expect(page.getByText('DEMO · Izmišljeni podaci')).toBeVisible();
  expect(thirdParty).toEqual([]);
  await expect.poll(()=>fixture('details',topic).audit).toBe(true);
});

async function apiFromPage(page,path,body) {
  return page.evaluate(async ({ path,body })=>(await fetch(path,{ method:'POST',
    headers:{ 'content-type':'application/json' },body:JSON.stringify(body) })).status,{ path,body });
}
