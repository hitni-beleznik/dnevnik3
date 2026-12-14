// F16 — Account takeover response: new-login alert -> S41 -> „Нисам ја” -> every session and passkey revoked.
import { test,expect,origin,parentOrigin,OFFLINE_NOISE,status,seedTeacher,seedGuardian,reinvite,setupLink,makeSession,seedGrade,
  teacherSession,authenticator,staffSignIn,parentSignIn,saveLesson,expectOutbox,outbox,storedAccount,lessonsFor,mailFor,
  sql,one,today,display,scan,expectNoSideScroll,tabTo } from './support/qa.mjs';

const state = user => one(`select
  (select count(*)::int from sessions where user_id=$1 and revoked_at is null) as sessions,
  (select count(*)::int from webauthn_credentials where user_id=$1 and revoked_at is null) as passkeys,
  (select count(*)::int from app.security_incidents where user_id=$1 and kind='incident') as incidents,
  (select count(*)::int from audit_log where table_name='security_incidents' and payload->1->>'user_id'=$1::text) as audited`,[user]);

async function openSecurity(page) {
  await page.getByRole('button',{ name:'Безбедност' }).click();
  await expect(page.getByRole('heading',{ name:'Безбедност' })).toBeVisible();
  await expect(page.getByText('Ова пријава',{ exact:true })).toBeVisible();
}
/** A second device of the same teacher, signed in through another setup link. */
async function secondDevice(browser,guard,data) {
  const other = await browser.newContext({ baseURL:origin,locale:'sr-RS',timezoneId:'Europe/Belgrade' });
  guard.watchContext(other);
  const page = await other.newPage();
  await authenticator(other,page);
  await staffSignIn(page,setupLink(data.teacher));
  return { other,page };
}

test.describe('F16 „Нисам ја”',() => {
  test('F16-H1 a second login is shown and „Нисам ја” closes every session and passkey',async ({ page,context,browser,request,guard,shot }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const intruder = await secondDevice(browser,guard,data);
    try {
      await openSecurity(page);
      await expect(page.getByText('Друга пријава',{ exact:true })).toBeVisible();
      await expect(page.getByText('Пријава са новог уређаја').first()).toBeVisible();
      await scan(page,'S41 security');
      await shot(page,'f16-h1-security');
      let question;
      page.once('dialog',dialog => { question = dialog.message(); dialog.accept(); });
      await page.getByRole('button',{ name:'Нисам ја' }).click();
      await expect(page.getByRole('status')).toContainText('Све пријаве су опозване. Затражите нову везу од координатора.');
      expect(question).toBe('Одјавити све уређаје и опозвати приступне кључеве?');
      await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
      await shot(page,'f16-h1-closed');
      expect(state(data.teacher)).toEqual({ sessions:0,passkeys:0,incidents:1,audited:1 });
      expect((await context.request.get(origin + '/api/v1/home')).status()).toBe(401);
      expect((await intruder.other.request.get(origin + '/api/v1/home')).status()).toBe(401);
      await expect(intruder.page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:20000 });
      const notified = one(`select count(*)::int as total from notifications n join app.security_incidents i on n.dedupe_key='incident:'||i.id
        where i.user_id=$1 and n.kind='security_incident' and n.user_id=any($2::uuid[])`,[data.teacher,[data.coordinator,data.director]]);
      expect(notified.total).toBe(2);
      await expect.poll(async () => (await mailFor(request,data.email)).map(mail => mail.subject),{ timeout:30000 })
        .toEqual(expect.arrayContaining(['Дневник3 · Пријава је пријављена као сумњива','Дневник3 · Нова пријава на ваш налог']));
      await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
      await expect(page.getByRole('status')).toContainText('Пријава није успела.');
    } finally { await intruder.other.close(); }
  });

  test('F16-H2 „Нисам ја” on the parent side closes access until the school sends a new invite',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = seedTeacher();
    const guardian = seedGuardian(data.students[0].id);
    await authenticator(context,page);
    await parentSignIn(page,guardian.invite,'Ђорђе Џајић');
    await page.getByRole('button',{ name:'Безбедност' }).click();
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('status')).toContainText('Све пријаве су опозване. Затражите нови позив школе.');
    expect(state(guardian.parent)).toMatchObject({ sessions:0,passkeys:0,incidents:1 });
    expect(one('select count(*)::int as linked from guardians where user_id=$1',[guardian.parent]).linked).toBe(0);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('status')).toContainText('Пријава није успела.');
    // The school invites the same address again; the parent sets up a new passkey.
    const again = reinvite(data.students[0].id,guardian.email);
    await parentSignIn(page,again,'Ђорђе Џајић');
  });

  test('F16-E1 cancelling the question changes nothing',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openSecurity(page);
    page.once('dialog',dialog => dialog.dismiss());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('heading',{ name:'Безбедност' })).toBeVisible();
    expect(state(data.teacher)).toEqual({ sessions:1,passkeys:1,incidents:0,audited:0 });
    expect((await context.request.get(origin + '/api/v1/home')).status()).toBe(200);
  });

  test('F16-E2 thirty sessions are listed without sideways scrolling',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    for (let index = 0;index < 30;index++) makeSession(data.teacher,'staff');
    await openSecurity(page);
    await expect(page.getByText('Друга пријава',{ exact:true })).toHaveCount(30);
    await expect(page.getByRole('button',{ name:'Опозови' })).toHaveCount(30);
    await expectNoSideScroll(page);
  });

  test('F16-E3 the question and the result follow the Latin script',async ({ page,context,guard,shot }) => {
    guard.allow(status(401));
    await teacherSession(context,page);
    await page.getByRole('button',{ name:'Latinica' }).click();
    await page.getByRole('button',{ name:'Bezbednost' }).click();
    await expect(page.getByText('Ova prijava',{ exact:true })).toBeVisible();
    await expect(page.getByRole('main').getByText(/[а-яђјљњћџ]/i)).toHaveCount(0);
    await shot(page,'f16-e3-latin-security');
    let question;
    page.once('dialog',dialog => { question = dialog.message(); dialog.accept(); });
    await page.getByRole('button',{ name:'Nisam ja' }).click();
    await expect(page.getByRole('status')).toContainText('Sve prijave su opozvane. Zatražite novu vezu od koordinatora.');
    expect(question).toBe('Odjaviti sve uređaje i opozvati pristupne ključeve?');
    await expect(page.getByRole('heading',{ name:'Prijava' })).toBeVisible();
  });

  test('F16-E4 „Нисам ја” in one tab signs the other tab out',async ({ page,context,guard }) => {
    guard.allow(status(401));
    await teacherSession(context,page);
    const second = await context.newPage();
    await second.goto(origin + '/');
    await expect(second.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await openSecurity(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await expect(second.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:20000 });
    await expect(second.getByRole('heading',{ name:'Моја одељења' })).toHaveCount(0);
  });

  test('F16-E5 double click on „Нисам ја” records one incident',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    await openSecurity(page);
    page.on('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).dblclick({ noWaitAfter:true }).catch(() => {});
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await page.waitForTimeout(1500);
    expect(state(data.teacher)).toEqual({ sessions:0,passkeys:0,incidents:1,audited:1 });
  });

  test('F16-E7 refresh after „Нисам ја” stays on sign-in; nothing of the account is left on screen',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    await openSecurity(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await expect(page.getByRole('heading',{ name:data.label })).toHaveCount(0);
    expect(await storedAccount(page)).toBeUndefined();
  });

  test('F16-E8 slow network: the report still ends in the closed state',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    await openSecurity(page);
    await context.route('**/api/v1/me/security-incident',async route => {
      await new Promise(resolve => setTimeout(resolve,3000));
      await route.continue().catch(() => {});
    });
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('status')).toContainText('Све пријаве су опозване.',{ timeout:20000 });
    expect(state(data.teacher)).toMatchObject({ sessions:0,passkeys:0,incidents:1 });
  });

  test('F16-E9 offline: the report is not sent and the teacher is told',async ({ page,context,guard }) => {
    guard.allow(OFFLINE_NOISE);
    const data = await teacherSession(context,page);
    await openSecurity(page);
    await context.setOffline(true);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Промена није сачувана. Покушајте поново.' })).toBeVisible({ timeout:15000 });
    expect(state(data.teacher)).toEqual({ sessions:1,passkeys:1,incidents:0,audited:0 });
    await context.setOffline(false);
    const accepted=page.waitForResponse(response=>response.url().endsWith('/me/security-incident')&&response.ok());
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await accepted;
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    expect(state(data.teacher)).toMatchObject({ sessions:0,passkeys:0,incidents:1 });
  });

  test('F16-E10 with an already revoked session the app ends on sign-in',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    await openSecurity(page);
    sql('update sessions set revoked_at=now() where user_id=$1',[data.teacher]);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:20000 });
    expect(state(data.teacher).incidents).toBe(0);
  });

  test('F16-E11 a colleague\'s sessions are neither listed nor touched',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const colleague = makeSession(seedTeacher({ place:data }).teacher,'staff');
    await openSecurity(page);
    const listed = await page.evaluate(async () => (await (await fetch('/api/v1/me/sessions')).json()).map(session => session.id));
    expect(listed).toHaveLength(1);
    expect(listed).not.toContain(colleague.session);
    const foreign = await page.evaluate(async id => (await fetch('/api/v1/me/sessions',{ method:'DELETE',
      headers:{ 'content-type':'application/json' },body:JSON.stringify({ mode:'one',id }) })).status,colleague.session);
    expect(foreign).toBe(200);
    expect((await request.get(origin + '/api/v1/home',{ headers:{ cookie:colleague.cookie } })).status()).toBe(200);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    expect((await request.get(origin + '/api/v1/home',{ headers:{ cookie:colleague.cookie } })).status()).toBe(200);
  });

  test('F16-E11c a parent sees their own sessions and devices on the security screen [BUG-002]',async ({ page,context }) => {
    const data = seedTeacher();
    const guardian = seedGuardian(data.students[0].id);
    await authenticator(context,page);
    await parentSignIn(page,guardian.invite,'Ђорђе Џајић');
    await page.getByRole('button',{ name:'Безбедност' }).click();
    await expect(page.getByRole('heading',{ name:'Безбедност' })).toBeVisible();
    await expect(page.getByText('Ова пријава',{ exact:true })).toBeVisible({ timeout:5000 });
    await expect(page.getByText('Подаци о пријавама тренутно нису доступни.')).toHaveCount(0);
  });

  test('F16-E12 a login just after midnight is listed under the Belgrade date [BUG-008]',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    const night = makeSession(data.teacher,'staff');
    // 23:30 UTC on 11 December is 00:30 on 12 December in Belgrade.
    sql(`update sessions set created_at='2026-12-11T23:30:00Z',expires_at=timestamptz '2026-12-11T23:30:00Z'+interval '7 hours' where id=$1`,[night.session]);
    await openSecurity(page);
    const row = page.getByRole('listitem').filter({ hasText:'QA уређај' }).filter({ hasText:'Друга пријава' });
    await expect(row).toContainText('12.12.2026.',{ timeout:4000 });
  });

  test('F16-E13 the security screen fits a 320 px wide phone',async ({ page,context,shot }) => {
    const data = await teacherSession(context,page);
    makeSession(data.teacher,'staff');
    await page.setViewportSize({ width:320,height:640 });
    await openSecurity(page);
    await expectNoSideScroll(page);
    const danger = await page.getByRole('button',{ name:'Нисам ја' }).boundingBox();
    expect(danger.x + danger.width).toBeLessThanOrEqual(320);
    await shot(page,'f16-e13-security-320');
  });

  test('F16-E14 „Нисам ја” with the keyboard only',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    await tabTo(page,page.getByRole('button',{ name:'Безбедност' }));
    await page.keyboard.press('Enter');
    await expect(page.getByText('Ова пријава',{ exact:true })).toBeVisible();
    await tabTo(page,page.getByRole('button',{ name:'Нисам ја' }));
    page.once('dialog',dialog => dialog.accept());
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await expect(page.getByText('Све пријаве су опозване. Затражите нову везу од координатора.',{exact:true})).toBeVisible();
    expect(state(data.teacher)).toMatchObject({ sessions:0,passkeys:0,incidents:1 });
  });

  test('F16-E15 screen-reader names on the security screen',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    makeSession(data.teacher,'staff');
    await openSecurity(page);
    await expect(page.getByRole('heading',{ level:1,name:'Безбедност' })).toBeVisible();
    for (const section of ['Пријаве','Уређаји','Упозорења о пријави']) {
      await expect(page.getByRole('heading',{ level:2,name:section,exact:true })).toBeVisible();
    }
    await expect(page.getByRole('button',{ name:'Нисам ја' })).toBeVisible();
    await expect(page.getByRole('button',{ name:'Одјави се' })).toBeVisible();
    await expect(page.getByRole('button',{ name:'Опозови' })).toHaveCount(1);
    await scan(page,'S41 security with two sessions');
  });

  test('F16-E15c in the dark colour scheme „Нисам ја” has enough contrast [BUG-019]',async ({ page,context }) => {
    await teacherSession(context,page);
    await page.emulateMedia({ colorScheme:'dark' });
    await openSecurity(page);
    await scan(page,'S41 security, dark');
  });

  test('F16-E15b the session list says "someone just signed in" only when there is another login [BUG-014]',async ({ page,context }) => {
    await teacherSession(context,page);
    await openSecurity(page);
    await expect(page.getByText('Друга пријава',{ exact:true })).toHaveCount(0);
    await expect(page.getByText('Неко се управо пријавио на ваш налог.',{ exact:false })).toHaveCount(0,{ timeout:3000 });
  });

  test('F16-N1 wrong plane or no session: the report route answers 401 or 404',async ({ page,context,request,guard }) => {
    guard.allow(status(404),status(401),status(403));
    const data = await teacherSession(context,page);
    const guardian = seedGuardian(data.students[0].id);
    const parentPlane = makeSession(guardian.parent,'parent');
    expect((await request.post(origin + '/api/v1/me/security-incident',{ headers:{ origin },data:{} })).status()).toBe(401);
    expect((await request.post(origin + '/api/v1/me/security-incident',{ headers:{ origin,cookie:parentPlane.cookie },data:{} })).status()).toBe(401);
    expect((await request.post(origin + '/papi/v1/me/security-incident',{ headers:{ origin },data:{} })).status()).toBe(404);
    const crossOrigin = await request.post(origin + '/api/v1/me/security-incident',
      { headers:{ origin:'https://evil.example',cookie:(await context.cookies()).map(cookie => cookie.name + '=' + cookie.value).join('; ') },data:{} });
    expect(crossOrigin.status()).toBe(403);
    expect(state(data.teacher)).toEqual({ sessions:1,passkeys:1,incidents:0,audited:0 });
  });

  test('F16-N2 „Опозови” on another device ends that device\'s access',async ({ page,context,browser,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const old = await secondDevice(browser,guard,data);
    try {
      await openSecurity(page);
      await page.getByRole('button',{ name:'Опозови' }).click();
      await expect(page.getByRole('status')).toContainText('Приступ је опозван.');
      await expect(page.getByText('Опозван',{ exact:true })).toBeVisible();
      await expect(old.page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:20000 });
      expect((await old.other.request.get(origin + '/api/v1/home')).status()).toBe(401);
      expect((await context.request.get(origin + '/api/v1/home')).status()).toBe(200);
    } finally { await old.other.close(); }
  });

  test('F16-N3 a setup link issued before the report no longer works',async ({ page,context,browser,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const stolen = setupLink(data.teacher);
    await openSecurity(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    const attacker = await browser.newContext({ baseURL:origin });
    guard.watchContext(attacker);
    try {
      const tab = await attacker.newPage();
      await authenticator(attacker,tab);
      await tab.goto(origin + '/#setup=' + stolen);
      await tab.getByRole('button',{ name:'Пријави ме',exact:true }).click();
      await expect(tab.getByRole('status')).toContainText('Пријава није успела.');
    } finally { await attacker.close(); }
  });

  test('F16-N4 entries waiting on the device survive the report and are sent after recovery',async ({ page,context,request,mobile,guard }) => {
    guard.allow(status(401),OFFLINE_NOISE);
    const data = await teacherSession(context,page);
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Унос пре пријаве сумњиве пријаве',absent:['Џајић'],mobile });
    await page.route('**/api/v1/sync/push',route => route.abort());
    await context.setOffline(false);
    await openSecurity(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Нисам ја' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    expect((await outbox(page)).map(op => op.status)).toEqual(['pending']);
    await page.unroute('**/api/v1/sync/push');
    const recovery = await request.post(origin + '/api/v1/auth/passkey/setup-links',
      { headers:{ origin,cookie:makeSession(data.coordinator,'staff').cookie },data:{ user:data.teacher,recover:true } });
    expect(recovery.status()).toBe(200);
    await page.goto(origin + '/#setup=' + (await recovery.json()).setup);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Унос пре пријаве сумњиве пријаве',absences:1 }]);
  });
});
