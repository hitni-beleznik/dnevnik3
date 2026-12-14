// F08 — Parent gets a notification (grade/absence saved -> rules -> push / e-mail digest).
import { test,expect,origin,parentOrigin,OFFLINE_NOISE,status,seedTeacher,seedGuardian,acceptedGuardian,makeSession,seedGrade,seedLesson,
  authenticator,parentSignIn,storedAccount,fakePush,mailFor,sql,one,scan,expectNoSideScroll,tabTo } from './support/qa.mjs';

const CHILD = 'Ђорђе Џајић';

async function family(context,page,request,{ push = true } = {}) {
  const data = seedTeacher();
  const child = data.students[0].id;
  const guardian = seedGuardian(child);
  const sink = push ? await fakePush(context,request,parentOrigin) : null;
  await authenticator(context,page);
  await parentSignIn(page,guardian.invite,CHILD);
  return { ...data,child,guardian,sink };
}
const enablePush = async page => {
  await page.getByRole('button',{ name:'Укључи обавештења' }).click();
  await expect(page.getByRole('status').filter({ hasText:'Обавештења су укључена.' })).toBeVisible();
};
const prefs = user => one('select email_mode,push_enabled from notification_prefs where user_id=$1',[user]);
const subscriptions = user => one('select count(*)::int as total from push_subscriptions where user_id=$1',[user]).total;

test.describe('F08 notifications',() => {
  test.use({ baseURL:parentOrigin });

  test('F08-H1 a new grade and a new absence reach the parent as push with no personal data',async ({ page,context,request,shot }) => {
    const data = await family(context,page,request);
    await enablePush(page);
    await shot(page,'f08-h1-push-on');
    await scan(page,'S16 parent home, notifications on');
    seedGrade({ student:data.child,classId:data.classId,teacher:data.teacher,value:5 });
    seedLesson({ ...data,period:3,absent:[data.child] });
    let received;
    await expect.poll(async () => {
      received = await data.sink.messages();
      return received.map(message => message.type).sort();
    },{ timeout:30000 }).toEqual(['absence','grade']);
    for (const message of received) {
      expect(Object.keys(message).sort()).toEqual(['id','type']);
      expect(message.id).toMatch(/^[0-9a-f-]{36}$/);
    }
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const shown = await worker.evaluate(message => new Promise((resolve,reject) => {
      const show = self.registration.showNotification.bind(self.registration);
      self.registration.showNotification = async (title,options) => {
        try { await show(title,options); }
        catch (error) { if (!String(error.message).includes('No notification permission')) throw error; }
        resolve({ title,body:options.body,tag:options.tag,path:options.data.path });
      };
      const event = new PushEvent('push',{ data:JSON.stringify(message) });
      event.waitUntil = promise => { Promise.resolve(promise).catch(reject); };
      self.dispatchEvent(event);
    }),received.find(message => message.type === 'grade'));
    expect(shown).toEqual({ title:'Нова оцена',body:'Отворите Дневник3 да бисте видели промене.',
      tag:received.find(message => message.type === 'grade').id,path:'/?plane=parent' });
    expect(shown.title + shown.body).not.toMatch(/Џајић|Ђорђе|Математика|5/);
  });

  test('F08-H2 daily e-mail digest can be switched on, survives a reload and sends a digest without pupil data',async ({ page,context,request }) => {
    const data = await family(context,page,request,{ push:false });
    const digest = page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' });
    await expect(digest).not.toBeChecked();
    await digest.click();
    await expect(digest).toBeChecked();
    expect(prefs(data.guardian.parent)).toEqual({ email_mode:'daily',push_enabled:true });
    await page.reload();
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).toBeChecked();
    sql(`insert into notifications(school_id,user_id,student_id,kind,dedupe_key,created_at)
      values($1,$2::uuid,$3,'grade','qa-digest-'||$2::text,now()-interval '1 day')`,[data.school,data.guardian.parent,data.child]);
    let mail;
    await expect.poll(async () => {
      mail = (await mailFor(request,data.guardian.email)).find(message => message.subject === 'Дневник3 · Дневни преглед');
      return Boolean(mail);
    },{ timeout:30000 }).toBe(true);
    expect(mail.text).toContain(parentOrigin + '/?plane=parent');
    expect(mail.text).not.toMatch(/Џајић|Ђорђе|оцена 5/);
    await page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' }).click();
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).not.toBeChecked();
    expect(prefs(data.guardian.parent).email_mode).toBe('off');
  });

  test('F08-E1 with nothing switched on, a new grade causes no push, no e-mail and no error',async ({ page,context,request }) => {
    const data = await family(context,page,request);
    expect(await page.evaluate(async () => (await fetch('/papi/v1/notification-prefs')).json())).toEqual({ email_mode:'off',push_enabled:true });
    seedGrade({ student:data.child,classId:data.classId,teacher:data.teacher,value:4 });
    await expect(page.getByLabel(/^Оцена 4, /).filter({ visible:true })).toHaveCount(1,{ timeout:20000 });
    await page.waitForTimeout(5000);
    expect(await data.sink.messages()).toEqual([]);
    expect(await mailFor(request,data.guardian.email)).toEqual([]);
    expect(subscriptions(data.guardian.parent)).toBe(0);
  });

  test('F08-E2 over-long or malformed subscription data is refused with 400, never 5xx',async ({ page,context,request,guard }) => {
    guard.allow(status(400),status(422));
    await family(context,page,request,{ push:false });
    const send = body => page.evaluate(async body => (await fetch('/papi/v1/push-subscriptions',{ method:'POST',
      headers:{ 'content-type':'application/json' },body:JSON.stringify(body) })).status,body);
    const keys = { p256dh:'B'.repeat(87),auth:'A'.repeat(22) };
    expect(await send({ endpoint:'https://fcm.googleapis.com/' + 'x'.repeat(2100),keys })).toBe(400);
    expect(await send({ endpoint:'https://fcm.googleapis.com/ok',keys:{ ...keys,auth:'кратко' } })).toBe(400);
    expect(await send({ endpoint:'not a url',keys })).toBe(400);
    expect(await send({})).toBe(400);
    expect(await page.evaluate(async () => (await fetch('/papi/v1/notification-prefs',{ method:'PUT',
      headers:{ 'content-type':'application/json' },body:JSON.stringify({ email_mode:'hourly'.repeat(500),push_enabled:true }) })).status)).toBe(400);
  });

  test('F08-E4 both guardians of a pupil are notified, each on their own device',async ({ page,context,browser,request,guard }) => {
    const data = await family(context,page,request);
    await enablePush(page);
    const second = seedGuardian(data.child,{ name:['Ненад','Џајић'] });
    const other = await browser.newContext({ baseURL:parentOrigin,locale:'sr-RS',timezoneId:'Europe/Belgrade' });
    guard.watchContext(other);
    try {
      const otherSink = await fakePush(other,request,parentOrigin);
      const father = await other.newPage();
      await authenticator(other,father);
      await parentSignIn(father,second.invite,CHILD);
      await enablePush(father);
      seedGrade({ student:data.child,classId:data.classId,teacher:data.teacher,value:3 });
      await expect.poll(async () => (await data.sink.messages()).map(message => message.type),{ timeout:30000 }).toEqual(['grade']);
      await expect.poll(async () => (await otherSink.messages()).map(message => message.type),{ timeout:30000 }).toEqual(['grade']);
      expect((await data.sink.messages())[0].id).not.toBe((await otherSink.messages())[0].id);
    } finally { await other.close(); }
  });

  test('F08-E5 double click on "Укључи обавештења" stores one subscription',async ({ page,context,request }) => {
    const data = await family(context,page,request);
    await page.getByRole('button',{ name:'Укључи обавештења' }).dblclick();
    await expect(page.getByRole('status').filter({ hasText:'Обавештења су укључена.' })).toBeVisible();
    await page.waitForTimeout(1000);
    expect(subscriptions(data.guardian.parent)).toBe(1);
    seedGrade({ student:data.child,classId:data.classId,teacher:data.teacher,value:2 });
    await expect.poll(async () => (await data.sink.messages()).length,{ timeout:30000 }).toBe(1);
    await page.waitForTimeout(4000);
    expect(await data.sink.messages()).toHaveLength(1);
  });

  test('F08-E7 after a reload the parent can see that push is on and can switch it off [BUG-015]',async ({ page,context,request }) => {
    const data = await family(context,page,request);
    await enablePush(page);
    await page.reload();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    const disable = page.getByRole('button',{ name:'Искључи обавештења' });
    await expect(disable).toBeVisible();
    await disable.click();
    await expect(page.getByRole('status')).toContainText('Обавештења су искључена.');
    await page.reload();
    await expect(page.getByRole('button',{ name:'Укључи обавештења' })).toBeVisible();
    expect(subscriptions(data.guardian.parent)).toBe(0);
  });

  test('F08-E8 slow network: the digest switch ends in the saved state',async ({ page,context,request }) => {
    const data = await family(context,page,request,{ push:false });
    await context.route('**/papi/v1/notification-prefs',async route => {
      if (route.request().method() === 'PUT') await new Promise(resolve => setTimeout(resolve,3000));
      await route.continue().catch(() => {});
    });
    await page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' }).click();
    await expect(page.getByRole('status')).toContainText('Чување подешавања е-поште…');
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).toBeDisabled();
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).toBeChecked({ timeout:15000 });
    expect(prefs(data.guardian.parent).email_mode).toBe('daily');
  });

  test('F08-E9 offline: the digest switch is not saved and says so',async ({ page,context,request,guard }) => {
    guard.allow(OFFLINE_NOISE);
    const data = await family(context,page,request,{ push:false });
    await context.setOffline(true);
    await page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Подешавање е-поште није сачувано.' })).toBeVisible({ timeout:15000 });
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).not.toBeChecked();
    await context.setOffline(false);
    expect(prefs(data.guardian.parent)).toBeUndefined();
  });

  test('F08-E10 revoked session: notification settings cannot be changed',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    const account = await storedAccount(page,'parent');
    sql('update sessions set revoked_at=now() where id=$1',[account.session]);
    await page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Подешавање е-поште није сачувано.' })
      .or(page.getByRole('heading',{ name:'Пријава' })).first()).toBeVisible({ timeout:30000 });
    expect(prefs(data.guardian.parent)).toBeUndefined();
    expect(subscriptions(data.guardian.parent)).toBe(0);
  });

  test('F08-E11 a grade of another family\'s child notifies nobody else',async ({ page,context,request }) => {
    const data = await family(context,page,request);
    await enablePush(page);
    const stranger = data.students[1].id;
    const strangerParent = acceptedGuardian(stranger);
    seedGrade({ student:stranger,classId:data.classId,teacher:data.teacher,value:1 });
    seedGrade({ student:data.child,classId:data.classId,teacher:data.teacher,value:5 });
    await expect.poll(async () => (await data.sink.messages()).length,{ timeout:30000 }).toBe(1);
    await page.waitForTimeout(4000);
    expect(await data.sink.messages()).toHaveLength(1);
    const mine = one("select count(*)::int as total from notifications where user_id=$1 and kind='grade'",[data.guardian.parent]).total;
    const theirs = one("select count(*)::int as total from notifications where user_id=$1 and kind='grade'",[strangerParent.parent]).total;
    expect([mine,theirs]).toEqual([1,1]);
    const visible = await page.evaluate(async () => (await (await fetch('/papi/v1/notifications')).json()).length);
    expect(visible).toBe(1);
  });

  test('F08-E12 the daily digest covers yesterday in Europe/Belgrade, up to midnight',async ({ request }) => {
    const data = seedTeacher();
    const late = acceptedGuardian(data.students[0].id,{ name:['Касна','Поноћић'] });
    const early = acceptedGuardian(data.students[1].id,{ name:['Рана','Поноћић'] });
    for (const [guardian,student,offset] of [[late,data.students[0].id,"-interval '30 seconds'"],[early,data.students[1].id,"+interval '1 second'"]]) {
      sql("insert into notification_prefs(user_id,email_mode,push_enabled) values($1,'daily',true)",[guardian.parent]);
      sql(`insert into notifications(school_id,user_id,student_id,kind,dedupe_key,created_at)
        values($1,$2::uuid,$3,'grade','qa-midnight-'||$2::text,
          (date_trunc('day',now() at time zone 'Europe/Belgrade') ${offset}) at time zone 'Europe/Belgrade')`,[data.school,guardian.parent,student]);
    }
    await expect.poll(async () => (await mailFor(request,late.email)).map(mail => mail.subject),{ timeout:30000 })
      .toEqual(['Дневник3 · Дневни преглед']);
    expect(await mailFor(request,early.email),'a notification from today waits for tomorrow\'s digest').toEqual([]);
  });

  test('F08-E13 the notification panel fits a 320 px wide phone',async ({ page,context,request,shot }) => {
    await family(context,page,request);
    await page.setViewportSize({ width:320,height:640 });
    await enablePush(page);
    await expectNoSideScroll(page);
    const button = await page.getByRole('button',{ name:'Искључи обавештења' }).boundingBox();
    expect(button.x + button.width).toBeLessThanOrEqual(320);
    await shot(page,'f08-e13-panel-320');
  });

  test('F08-E14 notification settings with the keyboard only',async ({ page,context,request }) => {
    const data = await family(context,page,request);
    await tabTo(page,page.getByRole('button',{ name:'Укључи обавештења' }));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText:'Обавештења су укључена.' })).toBeVisible();
    await tabTo(page,page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' }));
    await page.keyboard.press('Space');
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).toBeChecked();
    expect(prefs(data.guardian.parent)).toEqual({ email_mode:'daily',push_enabled:true });
    expect(subscriptions(data.guardian.parent)).toBe(1);
  });

  test('F08-E15 screen-reader names and live status in the notification panel',async ({ page,context,request }) => {
    await family(context,page,request);
    await expect(page.getByRole('heading',{ level:2,name:'Обавештења' })).toBeVisible();
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).toBeVisible();
    await enablePush(page);
    await expect(page.getByRole('status').filter({ hasText:'Обавештења су укључена.' })).toHaveCount(1);
    await scan(page,'S16 parent home, notification status');
  });

  test('F08-N1 wrong role or endpoint: staff plane has no parent settings; unknown push services are refused',async ({ page,context,request,guard }) => {
    guard.allow(status(422),status(404));
    const data = await family(context,page,request,{ push:false });
    const teacher = makeSession(data.teacher,'staff');
    expect((await request.get(origin + '/api/v1/notification-prefs',{ headers:{ cookie:teacher.cookie } })).status()).toBe(404);
    expect((await request.put(origin + '/papi/v1/notification-prefs',{ headers:{ origin,cookie:teacher.cookie },
      data:{ email_mode:'daily',push_enabled:true } })).status()).toBe(404);
    const answer = await page.evaluate(async () => {
      const response = await fetch('/papi/v1/push-subscriptions',{ method:'POST',headers:{ 'content-type':'application/json' },
        body:JSON.stringify({ endpoint:'https://push.example.invalid/steal',keys:{ p256dh:'B'.repeat(87),auth:'A'.repeat(22) } }) });
      return [response.status,(await response.json()).error];
    });
    expect(answer).toEqual([422,'push_endpoint_unavailable']);
    expect(subscriptions(data.guardian.parent)).toBe(0);
  });

  test('F08-N2 when the browser refuses notifications the parent is told what to do',async ({ page,context,request }) => {
    const data = seedTeacher();
    const guardian = seedGuardian(data.students[0].id);
    await context.addInitScript(() => { Notification.requestPermission = async () => 'denied'; });
    await authenticator(context,page);
    await parentSignIn(page,guardian.invite,CHILD);
    await page.getByRole('button',{ name:'Укључи обавештења' }).click();
    await expect(page.getByRole('status').filter({ hasText:'У подешавањима прегледача можете да дозволите обавештења.' })).toBeVisible();
    expect(subscriptions(guardian.parent)).toBe(0);
  });

  test('F08-N3 a guardian whose access the school switched off gets no push',async ({ page,context,request,guard }) => {
    guard.allow(status(404));
    const data = await family(context,page,request);
    await enablePush(page);
    seedGrade({ student:data.child,classId:data.classId,teacher:data.teacher,value:5 });
    await expect.poll(async () => (await data.sink.messages()).length,{ timeout:30000 }).toBe(1);
    sql('update guardians set access_enabled=false where user_id=$1',[data.guardian.parent]);
    seedGrade({ student:data.child,classId:data.classId,teacher:data.teacher,value:1 });
    await page.waitForTimeout(9000);
    expect(await data.sink.messages()).toHaveLength(1);
  });

  test('F08-N4 a login alert reaches the teacher by push and e-mail without personal data',async ({ page,context,browser,request,guard }) => {
    const data = seedTeacher();
    const sink = await fakePush(context,request,origin);
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + data.setup);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await page.getByRole('button',{ name:'Безбедност' }).click();
    await page.getByRole('button',{ name:'Укључи обавештења о пријави' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Обавештења су укључена.' })).toBeVisible();
    const elsewhere = makeSession(data.teacher,'staff');
    sql("insert into notifications(school_id,user_id,kind,dedupe_key) values($1,$2,'login_alert','qa-login-'||$3::text)",[data.school,data.teacher,elsewhere.session]);
    await expect.poll(async () => (await sink.messages()).filter(message => message.type === 'login_alert').length,{ timeout:30000 }).toBeGreaterThanOrEqual(1);
    for (const message of await sink.messages()) expect(Object.keys(message).sort()).toEqual(['id','type']);
    await expect.poll(async () => (await mailFor(request,data.email)).map(mail => mail.subject),{ timeout:30000 })
      .toContain('Дневник3 · Нова пријава на ваш налог');
    const mail = (await mailFor(request,data.email)).find(message => message.subject.includes('Нова пријава'));
    expect(mail.text).toContain('Нисам ја');
    expect(mail.text).toContain(origin + '/#security');
  });
});
