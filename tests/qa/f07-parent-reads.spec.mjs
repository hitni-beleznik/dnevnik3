// F07 — Parent checks grades and absences (S01 -> S16 -> S17 -> S18), read from the standby.
import { test,expect,origin,parentOrigin,OFFLINE_NOISE,status,seedTeacher,seedGuardian,makeSession,seedGrade,seedLesson,
  authenticator,parentSignIn,storedAccount,sql,one,today,shiftDate,display,scan,expectNoSideScroll,tabTo } from './support/qa.mjs';

const CHILD = 'Ђорђе Џајић';
const chip = (page,value) => page.getByLabel(new RegExp('^Оцена ' + value + ', ')).filter({ visible:true });

/** A class with one graded, once-absent pupil and an invited guardian. The page starts on the parent host. */
async function family(context,page,{ grades = [5],absent = true,signIn = true } = {}) {
  const data = seedTeacher();
  const child = data.students[0].id;
  grades.forEach((value,index) => seedGrade({ student:child,classId:data.classId,teacher:data.teacher,value,date:shiftDate(today(),-index) }));
  if (absent) seedLesson({ ...data,period:2,absent:[child] });
  const guardian = seedGuardian(child);
  await authenticator(context,page);
  if (signIn) await parentSignIn(page,guardian.invite,CHILD);
  return { ...data,child,guardian };
}

test.describe('F07 parent reads',() => {
  test.use({ baseURL:parentOrigin });

  test('F07-H1 invited parent sees the grade and the absence, three clicks to the subject',async ({ page,context,shot }) => {
    const data = await family(context,page,{ signIn:false });
    await page.goto(parentOrigin + '/?plane=parent#invite=' + data.guardian.invite);
    await expect(page.getByRole('heading',{ name:'Прихватите позив' })).toBeVisible();
    await scan(page,'S01 invite');
    await shot(page,'f07-h1-invite');
    const grades = page.waitForResponse(response => response.url().includes('/children/' + data.child + '/grades') && response.status() === 200);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    const response=await grades;
    expect(['primary','standby']).toContain(response.headers()['x-data-source']);
    await expect.poll(()=>page.evaluate(async url=>
      (await fetch(url,{cache:'no-store'})).headers.get('x-data-source'),response.url())).toBe('standby');
    expect(new URL(page.url()).hash,'the invite token leaves the address bar').toBe('');
    await expect(chip(page,5)).toHaveCount(1);
    await expect(page.getByText('Нерешено',{ exact:true })).toHaveCount(1);
    await expect(page.getByText('2. час')).toBeVisible();
    await scan(page,'S16 parent home');
    await shot(page,'f07-h1-summary');
    await page.getByRole('button',{ name:'Све оцене' }).click();
    await expect(page.getByRole('heading',{ name:'Предмети' })).toBeVisible();
    await expect(page.getByText('5.00')).toBeVisible();
    await scan(page,'S17 subjects');
    await page.getByRole('button',{ name:'Математика' }).click();
    await expect(page.getByRole('heading',{ name:'Математика' })).toBeVisible();
    await expect(chip(page,5)).toHaveCount(1);
    await scan(page,'S18 subject');
    await shot(page,'f07-h1-subject');
    expect((await context.cookies()).find(cookie => cookie.name === '__Host-dnevnik3-parent')).toMatchObject({
      domain:new URL(parentOrigin).hostname,path:'/',secure:true,httpOnly:true,sameSite:'Strict',
    });
  });

  test('F07-H2 returning parent signs in with the passkey alone',async ({ page,context,guard }) => {
    await family(context,page);
    await page.getByRole('button',{ name:'Безбедност' }).click();
    await page.getByRole('button',{ name:'Одјави се' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await expect(page.getByText('За родитеље')).toBeVisible();
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    await expect(chip(page,5)).toHaveCount(1);
  });

  test('F07-E1 child without grades or absences shows an empty state',async ({ page,context,shot }) => {
    await family(context,page,{ grades:[],absent:false });
    await expect(page.getByText('Још нема оцена ни изостанака.')).toBeVisible();
    await expect(page.getByText('Нема уписаних изостанака.')).toBeVisible();
    await shot(page,'f07-e1-empty');
    await page.getByRole('button',{ name:'Све оцене' }).click();
    await expect(page.getByRole('heading',{ name:'Предмети' })).toBeVisible();
    await scan(page,'S17 subjects, empty');
  });

  test('F07-E2 sixty grades render without sideways scrolling',async ({ page,context }) => {
    const data = await family(context,page,{ grades:Array.from({ length:60 },(_,index) => index%5+1),absent:false });
    await expect(page.getByRole('list').getByLabel(/^Оцена \d, /).filter({ visible:true }).or(page.getByRole('table').getByLabel(/^Оцена \d, /).filter({ visible:true })).first()).toBeVisible();
    await expectNoSideScroll(page);
    await page.getByRole('button',{ name:'Све оцене' }).click();
    await page.getByRole('button',{ name:'Математика' }).click();
    await expect(page.getByLabel(/^Оцена \d, /).filter({ visible:true })).toHaveCount(60);
    await expectNoSideScroll(page);
    expect(one('select count(*)::int as total from grades where student_id=$1',[data.child]).total).toBe(60);
  });

  test('F07-E3 Latin script covers every parent screen',async ({ page,context,shot }) => {
    await family(context,page);
    await page.getByRole('button',{ name:'Latinica' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang','sr-Latn');
    await expect(page.getByRole('heading',{ name:'Đorđe Džajić' })).toBeVisible();
    await expect(page.getByText('Nerešeno',{ exact:true })).toBeVisible();
    await expect(page.getByRole('main').getByText(/[а-яђјљњћџ]/i)).toHaveCount(0);
    await shot(page,'f07-e3-latin-summary');
    await page.getByRole('button',{ name:'Sve ocene' }).click();
    await expect(page.getByRole('main').getByText(/[а-яђјљњћџ]/i)).toHaveCount(0);
    await page.getByRole('button',{ name:'Matematika' }).click();
    await expect(page.getByRole('heading',{ name:'Matematika' })).toBeVisible();
    await expect(page.getByLabel(/^Ocena 5, Usmeno, /).filter({ visible:true })).toHaveCount(1);
    await expect(page.getByRole('main').getByText(/[а-яђјљњћџ]/i)).toHaveCount(0);
    await scan(page,'S18 subject, Latin');
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Đorđe Džajić' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang','sr-Latn');
  });

  test('F07-E4 two tabs show the same data; signing out in one closes the other',async ({ page,context,guard }) => {
    guard.allow(status(401));
    await family(context,page);
    const second = await context.newPage();
    await second.goto(parentOrigin + '/?plane=parent');
    await expect(second.getByRole('heading',{ name:CHILD })).toBeVisible();
    await expect(chip(second,5)).toHaveCount(1);
    await page.getByRole('button',{ name:'Безбедност' }).click();
    await page.getByRole('button',{ name:'Одјави се' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await expect(second.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:30000 });
    await expect(second.getByRole('heading',{ name:CHILD })).toHaveCount(0);
  });

  test('F07-E5 double click on sign-in opens one session',async ({ page,context }) => {
    const data = await family(context,page,{ signIn:false });
    await page.goto(parentOrigin + '/?plane=parent#invite=' + data.guardian.invite);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).dblclick({ noWaitAfter:true }).catch(() => {});
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    expect(one('select count(*)::int as total from sessions where user_id=$1',[data.guardian.parent]).total).toBe(1);
  });

  test('F07-E6 browser Back from a subject returns to the subject list [BUG-005]',async ({ page,context }) => {
    await family(context,page);
    const tab = await context.newPage();
    await tab.goto(parentOrigin + '/?plane=parent');
    await tab.getByRole('button',{ name:'Све оцене' }).click();
    await tab.getByRole('button',{ name:'Математика' }).click();
    await expect(tab.getByRole('heading',{ name:'Математика' })).toBeVisible();
    await tab.goBack();
    expect(tab.url(),'Back must stay inside the app').toContain(parentOrigin);
    await expect(tab.getByRole('heading',{ name:'Предмети' })).toBeVisible({ timeout:4000 });
  });

  test('F07-E7 refresh keeps the parent signed in',async ({ page,context }) => {
    await family(context,page);
    await page.getByRole('button',{ name:'Све оцене' }).click();
    await page.getByRole('button',{ name:'Математика' }).click();
    await page.reload();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    await expect(chip(page,5)).toHaveCount(1);
  });

  test('F07-E8 slow network still ends with the data and no error',async ({ page,context }) => {
    const data = await family(context,page,{ signIn:false });
    await context.route('**/papi/v1/children**',async route => {
      await new Promise(resolve => setTimeout(resolve,3000));
      await route.continue().catch(() => {});
    });
    await parentSignIn(page,data.guardian.invite,CHILD);
    await expect(chip(page,5)).toHaveCount(1,{ timeout:30000 });
    await expect(page.getByText('Нерешено',{ exact:true })).toBeVisible();
    await expect(page.getByText('Подаци се освежавају.',{ exact:false })).toHaveCount(0);
  });

  test('F07-E9 offline: the last data stays on screen with a notice, and refreshes when the network returns',async ({ page,context,guard }) => {
    guard.allow(OFFLINE_NOISE);
    const data = await family(context,page);
    await context.setOffline(true);
    await expect(page.getByRole('status').filter({ hasText:'Подаци се освежавају. Покушајте за тренутак.' })).toBeVisible();
    await expect(chip(page,5)).toHaveCount(1);
    seedGrade({ student:data.child,classId:data.classId,teacher:data.teacher,value:3 });
    await context.setOffline(false);
    await expect(chip(page,3)).toHaveCount(1,{ timeout:20000 });
    await expect(page.getByText('Подаци се освежавају.',{ exact:false })).toHaveCount(0);
  });

  test('F07-E10 revoked session returns the parent to sign-in and hides the data',async ({ page,context,guard }) => {
    guard.allow(status(401));
    await family(context,page);
    const account = await storedAccount(page,'parent');
    sql('update sessions set revoked_at=now() where id=$1',[account.session]);
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:30000 });
    await expect(page.getByRole('status')).toContainText('Пријава је истекла.');
    await expect(page.getByRole('heading',{ name:CHILD })).toHaveCount(0);
    await expect(page.getByLabel(/^Оцена \d, /)).toHaveCount(0);
  });

  test('F07-E10b the expired-session message for a parent does not talk about sending entries [BUG-013]',async ({ page,context,guard }) => {
    guard.allow(status(401));
    await family(context,page);
    const account = await storedAccount(page,'parent');
    sql('update sessions set revoked_at=now() where id=$1',[account.session]);
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:30000 });
    await expect(page.getByRole('status')).not.toContainText('сачуване уносе',{ timeout:2000 });
  });

  test('F07-E11 another family\'s child is invisible',async ({ page,context,guard }) => {
    guard.allow(status(404));
    await family(context,page);
    const strangers = seedTeacher();
    seedGrade({ student:strangers.students[1].id,classId:strangers.classId,teacher:strangers.teacher,value:1 });
    const probe = await page.evaluate(async other => {
      const children = await (await fetch('/papi/v1/children')).json();
      const answers = [];
      for (const path of ['/grades','/absences']) answers.push((await fetch('/papi/v1/children/' + other + path)).status);
      return { children:children.map(child => child.first_name + ' ' + child.last_name),answers };
    },strangers.students[1].id);
    expect(probe.children).toEqual([CHILD]);
    expect(probe.answers).toEqual([404,404]);
    await expect(page.getByRole('button',{ name:'Љиљана Њежић' })).toHaveCount(0);
  });

  test('F07-E11b a parent of two children switches between them and sees each child\'s own data',async ({ page,context }) => {
    const data = seedTeacher();
    const [first,second] = data.students;
    seedGrade({ student:first.id,classId:data.classId,teacher:data.teacher,value:5 });
    seedGrade({ student:second.id,classId:data.classId,teacher:data.teacher,value:2 });
    const guardian = seedGuardian(first.id);
    sql(`insert into guardians(school_id,student_id,invite_email,invited_at,user_id,accepted_at)
      values($1,$2,$3,now(),null,null)`,[data.school,second.id,guardian.email]);
    await authenticator(context,page);
    await parentSignIn(page,guardian.invite,CHILD);
    // The second child is linked by the school to the same verified address.
    sql('update guardians set user_id=$1,accepted_at=now() where student_id=$2 and invite_email=$3',[guardian.parent,second.id,guardian.email]);
    const other = page.getByRole('button',{ name:'Љиљана Њежић' });
    await expect(other).toBeVisible({ timeout:20000 });
    await expect(page.getByRole('button',{ name:CHILD })).toHaveAttribute('aria-pressed','true');
    await other.click();
    await expect(page.getByRole('heading',{ name:'Љиљана Њежић' })).toBeVisible();
    await expect(other).toHaveAttribute('aria-pressed','true');
    await expect(chip(page,2)).toHaveCount(1);
    await expect(page.getByLabel(/^Оцена 5, /)).toHaveCount(0);
    await scan(page,'S16 parent home, two children');
  });

  test.describe('date boundaries',() => {
    test.use({ timezoneId:'America/Los_Angeles' });
    test('F07-E12 dates and month columns do not shift with the device time zone',async ({ page,context,mobile }) => {
      const data = seedTeacher();
      const child = data.students[0].id;
      const firstOfMonth = today().slice(0,8) + '01';
      const lastOfPrevious = shiftDate(firstOfMonth,-1);
      seedGrade({ student:child,classId:data.classId,teacher:data.teacher,value:4,date:firstOfMonth });
      seedGrade({ student:child,classId:data.classId,teacher:data.teacher,value:2,date:lastOfPrevious });
      seedLesson({ ...data,date:lastOfPrevious,period:7,absent:[child] });
      const guardian = seedGuardian(child);
      await authenticator(context,page);
      await parentSignIn(page,guardian.invite,CHILD);
      await expect(page.getByLabel('Оцена 4, Усмено, ' + display(firstOfMonth)).filter({ visible:true })).toHaveCount(1);
      await expect(page.getByLabel('Оцена 2, Усмено, ' + display(lastOfPrevious)).filter({ visible:true })).toHaveCount(1);
      await expect(page.getByText(display(lastOfPrevious),{ exact:true }).filter({ visible:true }).first()).toBeVisible();
      if (!mobile) {
        const columns = ['IX','X','XI','XII','I','II','III','IV','V','VI','VII','VIII'];
        const months = [9,10,11,12,1,2,3,4,5,6,7,8];
        const row = page.getByRole('row',{ name:/Математика/ });
        const cell = month => row.getByRole('cell').nth(months.indexOf(Number(month)));
        await expect(page.getByRole('columnheader',{ name:columns[months.indexOf(Number(firstOfMonth.slice(5,7)))],exact:true })).toBeVisible();
        await expect(cell(firstOfMonth.slice(5,7))).toHaveText('4');
        await expect(cell(lastOfPrevious.slice(5,7))).toHaveText('2');
      }
    });
  });

  test('F07-E13 parent screens fit a 320 px wide phone',async ({ page,context,shot }) => {
    await family(context,page,{ grades:[5,4,3,2,1] });
    await page.setViewportSize({ width:320,height:640 });
    await expectNoSideScroll(page);
    await shot(page,'f07-e13-summary-320');
    await page.getByRole('button',{ name:'Све оцене' }).click();
    await expectNoSideScroll(page);
    await page.getByRole('button',{ name:'Математика' }).click();
    await expectNoSideScroll(page);
    await expect(chip(page,5)).toHaveCount(1);
  });

  test('F07-E14 reading grades with the keyboard only',async ({ page,context }) => {
    await family(context,page);
    await tabTo(page,page.getByRole('button',{ name:'Све оцене' }));
    await page.keyboard.press('Enter');
    await tabTo(page,page.getByRole('button',{ name:'Математика' }));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{ name:'Математика' })).toBeVisible();
    await tabTo(page,page.getByRole('button',{ name:'Назад' }),{ back:true });
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{ name:'Предмети' })).toBeVisible();
  });

  test('F07-E15 screen-reader names on the parent screens',async ({ page,context,mobile }) => {
    await family(context,page);
    await expect(page.getByRole('heading',{ level:1,name:CHILD })).toBeVisible();
    await expect(page.getByRole('heading',{ level:2,name:'Нове оцене' })).toBeVisible();
    await expect(page.getByRole('heading',{ level:2,name:'Изостанци' })).toBeVisible();
    await expect(page.getByLabel('Оцена 5, Усмено, ' + display(today())).filter({ visible:true })).toHaveCount(1);
    if (!mobile) await expect(page.getByRole('table',{ name:'Оцене по месецима' })).toBeVisible();
    await expect(page.getByRole('checkbox',{ name:'Дневни преглед е-поштом' })).toBeVisible();
    await expect(page.getByRole('button',{ name:'Безбедност' })).toBeVisible();
    await expect(page.getByRole('button',{ name:'Latinica' })).toBeVisible();
    await scan(page,'S16 parent home');
    await page.emulateMedia({ colorScheme:'dark' });
    await scan(page,'S16 parent home, dark');
    await page.getByRole('button',{ name:'Све оцене' }).click();
    await scan(page,'S17 subjects, dark');
    await page.getByRole('button',{ name:'Математика' }).click();
    await scan(page,'S18 subject, dark');
  });

  test('F07-E15b every part of the page sits inside a landmark [BUG-011]',async ({ page,context }) => {
    await family(context,page);
    await scan(page,'S16 parent home, all rules');
  });

  test('F07-E15c the page title follows the chosen script [BUG-012]',async ({ page,context }) => {
    await family(context,page);
    await page.getByRole('button',{ name:'Latinica' }).click();
    await expect(page.getByRole('heading',{ name:'Đorđe Džajić' })).toBeVisible();
    await expect(page).toHaveTitle('Dnevnik3',{ timeout:3000 });
  });

  test('F07-N1 wrong role: staff and anonymous requests get no parent data; planes stay apart',async ({ page,context,request,guard }) => {
    guard.allow(status(404),status(401));
    const data = await family(context,page);
    const teacher = makeSession(data.teacher,'staff');
    const answers = await page.evaluate(async () => [
      (await fetch('/api/v1/home')).status,
      (await fetch('/api/v1/sync/pull')).status,
    ]);
    expect(answers).toEqual([404,404]);
    expect((await request.get(origin + '/papi/v1/children')).status()).toBe(404);
    expect((await request.get(origin + '/papi/v1/children',{ headers:{ cookie:teacher.cookie } })).status()).toBe(404);
    const anonymous = await context.browser().newContext();
    try {
      const visitor = await anonymous.newPage();
      await visitor.goto(parentOrigin + '/?plane=parent');
      expect(await visitor.evaluate(async id => (await fetch('/papi/v1/children/' + id + '/grades')).status,data.child)).toBe(401);
    } finally { await anonymous.close(); }
  });

  test('F07-N2 revoked device loses access',async ({ page,context,guard }) => {
    guard.allow(status(401));
    await family(context,page);
    const account = await storedAccount(page,'parent');
    sql('update devices set revoked_at=now() where id=$1',[account.device]);
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:30000 });
    expect(await page.evaluate(async () => (await fetch('/papi/v1/children')).status)).toBe(401);
  });

  test('F07-N3 expired or already used invite does not open the child\'s data',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = seedTeacher();
    const expired = seedGuardian(data.students[0].id,{ expired:true });
    await authenticator(context,page);
    await page.goto(parentOrigin + '/?plane=parent#invite=' + expired.invite);
    await expect(page.getByRole('heading',{ name:'Прихватите позив' })).toBeVisible();
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('status')).toContainText('Пријава није успела.');
    await expect(page.getByRole('heading',{ name:CHILD })).toHaveCount(0);
    const valid = seedGuardian(data.students[1].id);
    await parentSignIn(page,valid.invite,'Љиљана Њежић');
    const replay = await page.evaluate(async invite => (await fetch('/papi/v1/auth/passkey/options',{ method:'POST',
      headers:{ 'content-type':'application/json' },body:JSON.stringify({ invite }) })).status,valid.invite);
    expect(replay).toBe(401);
  });

  test('F07-N4 when the school switches the guardian link off, the child\'s data disappears',async ({ page,context,guard }) => {
    guard.allow(status(404));
    const data = await family(context,page);
    sql('update guardians set access_enabled=false where user_id=$1',[data.guardian.parent]);
    await expect(page.getByRole('heading',{ name:CHILD })).toHaveCount(0,{ timeout:30000 });
    await expect(page.getByLabel(/^Оцена \d, /)).toHaveCount(0);
    await expect(page.getByText('Нерешено',{ exact:true })).toHaveCount(0);
    expect(await page.evaluate(async id => (await fetch('/papi/v1/children/' + id + '/grades')).status,data.child)).toBe(404);
  });

  test('F07-N4c after the link is switched off the parent is told why, and the page stops asking for the old child [BUG-018]',async ({ page,context,guard }) => {
    guard.allow(status(404));
    const data = await family(context,page);
    sql('update guardians set access_enabled=false where user_id=$1',[data.guardian.parent]);
    await expect(page.getByRole('heading',{ name:CHILD })).toHaveCount(0,{ timeout:30000 });
    // Watch the page for seven seconds (two polling rounds): the explanation must stay, with no "refreshing" notice.
    const seen = { explained:0,refreshing:0 };
    const samples = 28;
    for (let sample = 0;sample < samples;sample++) {
      if (await page.getByText('Школа још није повезала ваш налог са дететом.').isVisible()) seen.explained++;
      if (await page.getByText('Подаци се освежавају.',{ exact:false }).count()) seen.refreshing++;
      await page.waitForTimeout(250);
    }
    expect(seen).toEqual({ explained:samples,refreshing:0 });
  });
});
