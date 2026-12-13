// PSR — Parent self-removal (Безбедност -> „Уклони мој налог”): guardianship, devices, sessions,
// passkeys, push subscriptions and the parent's own messages go; pupil records never do.
import { test,expect,origin,parentOrigin,OFFLINE_NOISE,PARENT_SECURITY_403,status,seedTeacher,seedGuardian,acceptedGuardian,reinvite,makeSession,seedGrade,seedLesson,
  authenticator,parentSignIn,storedAccount,fakePush,sql,one,scan,expectNoSideScroll,tabTo } from './support/qa.mjs';

const CHILD = 'Ђорђе Џајић';
const left = (parent,child) => one(`select
  (select count(*)::int from guardians where user_id=$1) as guardians,
  (select count(*)::int from memberships where user_id=$1) as memberships,
  (select count(*)::int from devices where user_id=$1) as devices,
  (select count(*)::int from sessions where user_id=$1) as sessions,
  (select count(*)::int from webauthn_credentials where user_id=$1) as passkeys,
  (select count(*)::int from push_subscriptions where user_id=$1) as push,
  (select count(*)::int from notification_prefs where user_id=$1) as prefs,
  (select count(*)::int from notifications where user_id=$1) as notifications,
  (select count(*)::int from messages where sender_id=$1) as messages,
  (select first_name||' '||last_name from users where id=$1) as name,
  (select count(*)::int from students where id=$2) as pupils,
  (select count(*)::int from grades where student_id=$2 and deleted_at is null) as grades,
  (select count(*)::int from absences where student_id=$2 and deleted_at is null) as absences`,[parent,child]);
const GONE = { guardians:0,memberships:0,devices:0,sessions:0,passkeys:0,push:0,prefs:0,notifications:0,messages:0,name:'Уклоњен налог' };
const KEPT = { pupils:1,grades:1,absences:1 };

async function family(context,page,request,{ extras = false } = {}) {
  const data = seedTeacher();
  const child = data.students[0].id;
  const guardian = seedGuardian(child);
  if (extras) await fakePush(context,request,parentOrigin);
  await authenticator(context,page);
  await parentSignIn(page,guardian.invite,CHILD);
  seedGrade({ student:child,classId:data.classId,teacher:data.teacher,value:5 });
  seedLesson({ ...data,period:2,absent:[child] });
  if (extras) {
    await page.getByRole('button',{ name:'Укључи обавештења' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Обавештења су укључена.' })).toBeVisible();
    await page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' }).click();
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).toBeChecked();
    const thread = one('insert into message_threads(school_id,student_id,staff_user_id,parent_user_id) values($1,$2,$3,$4) returning id',
      [data.school,child,data.teacher,guardian.parent]).id;
    sql("insert into messages(school_id,thread_id,sender_id,body) values($1,$2,$3,'Синтетичка порука родитеља'),($1,$2,$4,'Одговор наставника')",
      [data.school,thread,guardian.parent,data.teacher]);
  }
  return { ...data,child,guardian };
}
async function openRemoval(page) {
  await page.getByRole('button',{ name:'Безбедност' }).click();
  await expect(page.getByRole('heading',{ name:'Безбедност' })).toBeVisible();
  await expect(page.getByRole('button',{ name:'Уклони мој налог' })).toBeVisible();
}

test.describe('PSR parent self-removal',() => {
  test.use({ baseURL:parentOrigin });
  test.beforeEach(({ guard }) => { guard.allow(PARENT_SECURITY_403); });

  test('PSR-H1 the parent removes the account; everything of the parent goes, the pupil\'s records stay',async ({ page,context,request,guard,shot }) => {
    guard.allow(status(401));
    const data = await family(context,page,request,{ extras:true });
    await expect(page.getByLabel(/^Оцена 5, /).filter({ visible:true })).toHaveCount(1,{ timeout:20000 });
    expect(left(data.guardian.parent,data.child)).toMatchObject({ guardians:1,devices:1,sessions:1,passkeys:1,push:1,prefs:1,messages:1,...KEPT });
    await openRemoval(page);
    await scan(page,'S41 parent security');
    await shot(page,'psr-h1-security');
    let question;
    page.once('dialog',dialog => { question = dialog.message(); dialog.accept(); });
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('status')).toContainText('Родитељски налог је уклоњен.');
    expect(question).toBe('Уклонити родитељски налог? Школски записи детета остају сачувани.');
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await shot(page,'psr-h1-removed');
    expect(left(data.guardian.parent,data.child)).toEqual({ ...GONE,...KEPT });
    expect(one('select count(*)::int as total from messages where sender_id=$1',[data.teacher]).total,'the teacher\'s reply stays').toBe(1);
    expect(await page.evaluate(async () => (await fetch('/papi/v1/children')).status)).toBe(401);
    expect(await storedAccount(page,'parent')).toBeUndefined();
    await page.getByRole('button',{ name:'Пријави ме' }).click();
    await expect(page.getByRole('status')).toContainText(/Пријава није (успела|довршена)\./);
  });

  test('PSR-E1 cancelling the question removes nothing',async ({ page,context,request }) => {
    const data = await family(context,page,request);
    await openRemoval(page);
    page.once('dialog',dialog => dialog.dismiss());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('heading',{ name:'Безбедност' })).toBeVisible();
    expect(left(data.guardian.parent,data.child)).toMatchObject({ guardians:1,sessions:1,passkeys:1,name:'Тања Искрић',...KEPT });
    await page.getByRole('button',{ name:'Назад' }).click();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
  });

  test('PSR-E3 the question and the result follow the Latin script',async ({ page,context,request,guard,shot }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    await page.getByRole('button',{ name:'Latinica' }).click();
    await page.getByRole('button',{ name:'Bezbednost' }).click();
    await expect(page.getByRole('button',{ name:'Ukloni moj nalog' })).toBeVisible();
    await shot(page,'psr-e3-latin-security');
    let question;
    page.once('dialog',dialog => { question = dialog.message(); dialog.accept(); });
    await page.getByRole('button',{ name:'Ukloni moj nalog' }).click();
    await expect(page.getByRole('status')).toContainText('Roditeljski nalog je uklonjen.');
    expect(question).toBe('Ukloniti roditeljski nalog? Školski zapisi deteta ostaju sačuvani.');
    expect(left(data.guardian.parent,data.child)).toMatchObject({ guardians:0,...KEPT });
  });

  test('PSR-E4 removal in one tab closes the other tab',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    await family(context,page,request);
    const second = await context.newPage();
    await second.goto(parentOrigin + '/?plane=parent');
    await expect(second.getByRole('heading',{ name:CHILD })).toBeVisible();
    await openRemoval(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await expect(second.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:30000 });
    await expect(second.getByLabel(/^Оцена \d, /)).toHaveCount(0);
  });

  test('PSR-E5 double click on „Уклони мој налог” removes once and ends on sign-in',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    await openRemoval(page);
    page.on('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).dblclick({ noWaitAfter:true }).catch(() => {});
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    expect(left(data.guardian.parent,data.child)).toEqual({ ...GONE,...KEPT });
  });

  test('PSR-E7 refresh after removal shows sign-in and none of the child\'s data',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    await family(context,page,request);
    await openRemoval(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await expect(page.getByText('Џајић')).toHaveCount(0);
    await page.goBack().catch(() => {});
    await expect(page.getByText('Џајић')).toHaveCount(0);
  });

  test('PSR-E8 slow network: removal still completes',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    await openRemoval(page);
    await context.route('**/papi/v1/me/account',async route => {
      await new Promise(resolve => setTimeout(resolve,3000));
      await route.continue().catch(() => {});
    });
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('status')).toContainText('Родитељски налог је уклоњен.',{ timeout:20000 });
    expect(left(data.guardian.parent,data.child)).toEqual({ ...GONE,...KEPT });
  });

  test('PSR-E9 offline: nothing is removed and the parent is told',async ({ page,context,request,guard }) => {
    guard.allow(OFFLINE_NOISE);
    const data = await family(context,page,request);
    await openRemoval(page);
    await context.setOffline(true);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Промена није сачувана. Покушајте поново.' })).toBeVisible({ timeout:15000 });
    await context.setOffline(false);
    expect(left(data.guardian.parent,data.child)).toMatchObject({ guardians:1,sessions:1,passkeys:1,...KEPT });
  });

  test('PSR-E10 with a revoked session the removal is refused',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    await openRemoval(page);
    sql('update sessions set revoked_at=now() where user_id=$1',[data.guardian.parent]);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Промена није сачувана. Покушајте поново.' })).toBeVisible({ timeout:15000 });
    expect(left(data.guardian.parent,data.child)).toMatchObject({ guardians:1,passkeys:1,name:'Тања Искрић',...KEPT });
  });

  test('PSR-E11 the other guardian of the same child and the teacher are untouched',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    const other = acceptedGuardian(data.child,{ name:['Ненад','Џајић'] });
    const otherSession = makeSession(other.parent,'parent');
    const teacher = makeSession(data.teacher,'staff');
    await openRemoval(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    expect(left(other.parent,data.child)).toMatchObject({ guardians:1,memberships:1,sessions:1,name:'Ненад Џајић',...KEPT });
    const household = await context.browser().newContext({ baseURL:parentOrigin,extraHTTPHeaders:{ cookie:otherSession.cookie } });
    try {
      const tab = await household.newPage();
      await tab.goto(parentOrigin + '/?plane=parent');
      await expect.poll(async () => tab.evaluate(async () => {
        const response = await fetch('/papi/v1/children');
        return response.ok ? (await response.json()).map(child => child.last_name) : response.status;
      }),{ timeout:20000 }).toEqual(['Џајић']);
    } finally { await household.close(); }
    const card = await request.get(origin + '/api/v1/students/' + data.child + '/card',{ headers:{ cookie:teacher.cookie } });
    expect(card.status()).toBe(200);
    expect((await card.json()).grades).toHaveLength(1);
  });

  test('PSR-E13 the parent security screen fits a 320 px wide phone',async ({ page,context,request,shot }) => {
    await family(context,page,request);
    await page.setViewportSize({ width:320,height:640 });
    await openRemoval(page);
    await expectNoSideScroll(page);
    const button = await page.getByRole('button',{ name:'Уклони мој налог' }).boundingBox();
    expect(button.x + button.width).toBeLessThanOrEqual(320);
    await shot(page,'psr-e13-security-320');
  });

  test('PSR-E14 removal with the keyboard only',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    await tabTo(page,page.getByRole('button',{ name:'Безбедност' }));
    await page.keyboard.press('Enter');
    await tabTo(page,page.getByRole('button',{ name:'Уклони мој налог' }));
    page.once('dialog',dialog => dialog.accept());
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    expect(left(data.guardian.parent,data.child)).toMatchObject({ guardians:0,...KEPT });
  });

  test('PSR-E15 screen-reader names on the parent security screen',async ({ page,context,request }) => {
    await family(context,page,request);
    await openRemoval(page);
    await expect(page.getByRole('heading',{ level:1,name:'Безбедност' })).toBeVisible();
    await expect(page.getByRole('heading',{ level:2,name:'Родитељски налог' })).toBeVisible();
    await expect(page.getByRole('button',{ name:'Уклони мој налог' })).toBeVisible();
    await expect(page.getByRole('button',{ name:'Нисам ја' })).toBeVisible();
    await expect(page.getByRole('button',{ name:'Одјави се' })).toBeVisible();
    await scan(page,'S41 parent security');
  });

  test('PSR-N1 wrong role: staff accounts cannot be removed; a user who is also staff is refused',async ({ page,context,request,guard }) => {
    guard.allow(status(403),status(404));
    const data = await family(context,page,request);
    const teacher = makeSession(data.teacher,'staff');
    expect((await request.delete(origin + '/api/v1/me/account',{ headers:{ origin,cookie:teacher.cookie },data:{} })).status()).toBe(404);
    expect((await request.delete(origin + '/papi/v1/me/account',{ headers:{ origin,cookie:teacher.cookie },data:{} })).status()).toBe(404);
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'teacher')",[data.school,data.guardian.parent]);
    await openRemoval(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Промена није сачувана. Покушајте поново.' })).toBeVisible();
    expect(left(data.guardian.parent,data.child)).toMatchObject({ guardians:1,memberships:2,name:'Тања Искрић',...KEPT });
    expect(one('select count(*)::int as total from users where id=$1',[data.teacher]).total).toBe(1);
  });

  test('PSR-N2 a request from another site or without a session removes nothing',async ({ page,context,request,guard }) => {
    guard.allow(status(404),status(405),status(401));
    const data = await family(context,page,request);
    const cookie = (await context.cookies()).map(entry => entry.name + '=' + entry.value).join('; ');
    const forged = await page.evaluate(async () => (await fetch('/papi/v1/me/account',{ method:'GET' })).status);
    expect([404,405]).toContain(forged);
    const anonymous = await context.browser().newContext();
    try {
      const visitor = await anonymous.newPage();
      await visitor.goto(parentOrigin + '/?plane=parent');
      expect(await visitor.evaluate(async () => (await fetch('/papi/v1/me/account',{ method:'DELETE',
        headers:{ 'content-type':'application/json' },body:'{}' })).status)).toBe(401);
    } finally { await anonymous.close(); }
    expect(cookie).toContain('__Host-razrednik-parent');
    expect(left(data.guardian.parent,data.child)).toMatchObject({ guardians:1,sessions:1,...KEPT });
  });

  test('PSR-N3 after removal the old invite is dead; a new invite from the school gives access again',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    await openRemoval(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await page.goto(parentOrigin + '/?plane=parent#invite=' + data.guardian.invite);
    await page.getByRole('button',{ name:'Пријави ме' }).click();
    await expect(page.getByRole('status')).toContainText('Пријава није успела.');
    const again = seedGuardian(data.child,{ parent:data.guardian.parent,email:data.guardian.email });
    await page.goto('about:blank');
    await parentSignIn(page,again.invite,CHILD);
    await expect(page.getByLabel(/^Оцена 5, /).filter({ visible:true })).toHaveCount(1);
  });

  test('PSR-N4 the pupil\'s grades and absences remain in the register and visible to the teacher',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await family(context,page,request);
    await openRemoval(page);
    page.once('dialog',dialog => dialog.accept());
    await page.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    const card = await (await request.get(origin + '/api/v1/students/' + data.child + '/card',
      { headers:{ cookie:makeSession(data.teacher,'staff').cookie } })).json();
    expect(card).toMatchObject({ first_name:'Ђорђе',last_name:'Џајић' });
    expect(card.grades).toHaveLength(1);
    expect(card.absences).toHaveLength(1);
    expect(left(data.guardian.parent,data.child)).toMatchObject(KEPT);
  });
});
