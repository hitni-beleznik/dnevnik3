// F01 — Teacher logs a lesson with absences (S02 -> S03 -> S02, S43).
// Case numbers match the QA test plan. test.fail() marks a reproduced bug (see the QA bug log).
import { test,expect,origin,OFFLINE_NOISE,status,seedTeacher,seedGuardian,setupLink,makeSession,seedLesson,
  teacherSession,authenticator,staffSignIn,openLesson,openSync,saveLesson,pickDate,expectOutbox,outbox,storedAccount,lessonsFor,
  sql,one,today,shiftDate,display,scan,expectNoSideScroll,tabTo,auditOk,clearRateLimits } from './support/qa.mjs';

test.describe('F01 lesson with absences',() => {
  test('F01-H1 lesson with two absent pupils is saved once and confirmed',async ({ page,context,mobile,shot }) => {
    const data = await teacherSession(context,page);
    await scan(page,'S02 home');
    await openLesson(page);
    await scan(page,'S03 lesson');
    await page.getByLabel('Наставна јединица *').fill('Сабирање разломака');
    await page.getByRole('checkbox',{ name:/Џајић/ }).click();
    await page.getByRole('checkbox',{ name:/Њежић/ }).click();
    await expect(page.getByText('Одсутно: 2 / 8')).toBeVisible();
    await shot(page,'f01-h1-lesson');
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Час је уписан.' })).toBeVisible();
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Сабирање разломака',date:today(),period_no:1,is_block:false,absences:2 }]);
    await openSync(page);
    await expect(page.getByText('Послато',{ exact:true })).toHaveCount(2);
    await scan(page,'S43 sync');
    await shot(page,'f01-h1-sync');
    await expect.poll(() => auditOk(data.school)).toBe(true);
  });

  test('F01-H2 block lesson takes two periods',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    await saveLesson(page,{ topic:'Блок: писмени задатак',period:2,block:true,mobile });
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)).toMatchObject([{ period_no:2,is_block:true }]);
    // The following period belongs to the block, so a second lesson there is a conflict.
    await saveLesson(page,{ topic:'Час у другом делу блока',period:3,mobile });
    await expectOutbox(page,['applied','conflict']);
    expect(lessonsFor(data.assignment)).toHaveLength(1);
  });

  test('F01-E1 empty topic or period cannot be saved',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openLesson(page);
    const save = page.getByRole('button',{ name:'Сачувај час' });
    await expect(save).toBeDisabled();
    await page.getByLabel('Наставна јединица *').fill('   \n  ');
    await expect(save).toBeDisabled();
    await page.getByLabel('Наставна јединица *').fill('Тема');
    await page.getByLabel('Час *',{ exact:true }).fill('');
    await save.click();
    await expect(page.getByRole('heading',{ name:'Нови час' })).toBeVisible();
    expect(await page.getByLabel('Час *',{ exact:true }).evaluate(input => input.validity.valueMissing)).toBe(true);
    await page.getByLabel('Час *',{ exact:true }).fill('13');
    await save.click();
    await expect(page.getByRole('heading',{ name:'Нови час' })).toBeVisible();
    expect(await outbox(page)).toEqual([]);
    expect(lessonsFor(data.assignment)).toEqual([]);
  });

  test('F01-E2 topic is limited to 300 characters',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openLesson(page);
    await page.getByLabel('Наставна јединица *').fill('Ж'.repeat(400));
    await expect(page.getByLabel('Наставна јединица *')).toHaveValue('Ж'.repeat(300));
    await expect(page.getByText('300/300')).toBeVisible();
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)[0].topic).toHaveLength(300);
  });

  test('F01-E3 Cyrillic, Latin, diacritics and emoji survive; Latin script covers the screen',async ({ page,context,mobile,shot }) => {
    const data = await teacherSession(context,page);
    const topic = 'Ђачки час: šđčćž ŠĐČĆŽ, naïve café, ћирилица и latinica 🚀👩‍🏫';
    await page.getByRole('button',{ name:'Latinica' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang','sr-Latn');
    await expect(page.getByRole('heading',{ name:'Moja odeljenja' })).toBeVisible();
    await expect(page.getByText('DEMO · Izmišljeni podaci')).toBeVisible();
    await page.getByRole('button',{ name:'Upiši čas' }).click();
    await expect(page.getByRole('heading',{ name:'Novi čas' })).toBeVisible();
    for (const pupil of ['Đorđe Džajić','Ljiljana Nježić','Željko Čađenović','Šćepan Ćirić']) {
      await expect(page.getByRole('checkbox',{ name:new RegExp(pupil) })).toBeVisible();
    }
    await expect(page.getByRole('main').getByText(/[а-яђјљњћџ]/i)).toHaveCount(0);
    await scan(page,'S03 lesson, Latin');
    await page.getByLabel('Nastavna jedinica *').fill(topic);
    await page.getByRole('checkbox',{ name:/Džajić/ }).click();
    await expect(page.getByRole('checkbox',{ name:/Džajić/ })).toContainText('Odsutan/na');
    await shot(page,'f01-e3-latin-lesson');
    await page.getByRole('button',{ name:'Sačuvaj čas' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Čas je upisan.' })).toBeVisible();
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic,absences:1 }]);
    await page.getByRole('button',{ name:'Ћирилица' }).click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  });

  test('F01-E4 two tabs save lessons without duplicates; the same slot becomes one conflict',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    const second = await context.newPage();
    await second.goto(origin + '/');
    await expect(second.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await saveLesson(page,{ topic:'Први језичак',period:1,mobile });
    await saveLesson(second,{ topic:'Други језичак',period:2,mobile });
    await expectOutbox(page,['applied','applied']);
    expect((await outbox(second)).map(op => op.seq)).toEqual([1,2]);
    await saveLesson(page,{ topic:'Исти час, језичак А',period:5,mobile });
    await saveLesson(second,{ topic:'Исти час, језичак Б',period:5,mobile });
    await expect.poll(async () => (await outbox(page)).map(op => op.status).sort()).toEqual(['applied','applied','applied','conflict']);
    expect(lessonsFor(data.assignment).map(lesson => lesson.period_no).sort()).toEqual([1,2,5]);
    await openSync(second);
    await expect(second.getByText('Овај час је већ уписан.',{ exact:false })).toBeVisible();
  });

  test('F01-E5 double click on save creates one lesson',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openLesson(page);
    await page.getByLabel('Наставна јединица *').fill('Двоструки клик');
    await page.getByRole('button',{ name:'Сачувај час' }).dblclick();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)).toHaveLength(1);
  });

  test('F01-E6 browser Back from the lesson form returns to the class list and keeps the app open [BUG-005]',async ({ page,context }) => {
    await teacherSession(context,page);
    const tab = await context.newPage();
    await tab.goto(origin + '/');
    await expect(tab.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await openLesson(tab);
    await tab.getByLabel('Наставна јединица *').fill('Нацрт часа');
    await tab.goBack();
    expect(tab.url(),'Back must stay inside the app').toContain(origin);
    await expect(tab.getByRole('heading',{ name:'Моја одељења' })).toBeVisible({ timeout:4000 });
  });

  test('F01-E7 refresh in the middle of the form saves nothing and the app stays usable',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    await openLesson(page);
    await page.getByLabel('Наставна јединица *').fill('Нацрт пре освежавања');
    await page.getByRole('checkbox',{ name:/Џајић/ }).click();
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(await outbox(page)).toEqual([]);
    expect(lessonsFor(data.assignment)).toEqual([]);
    // Draft recovery is a declared M1 limit (docs/operations.md); the teacher can enter the lesson again.
    await saveLesson(page,{ topic:'Поново унет час',mobile });
    await expectOutbox(page,['applied']);
  });

  test('F01-E8 slow network: the entry is kept at once and sent exactly once',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    await context.route('**/api/v1/**',async route => {
      await new Promise(resolve => setTimeout(resolve,2500));
      await route.continue().catch(() => {});
    });
    await saveLesson(page,{ topic:'Спора мрежа',absent:['Белић'],mobile });
    expect((await outbox(page)).map(op => op.status)).toEqual(['pending']);
    await expect(page.getByRole('status').filter({ hasText:'Час је уписан.' })).toBeVisible({ timeout:30000 });
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Спора мрежа',absences:1 }]);
  });

  test('F01-E8b other users behind the same address do not lock a teacher out [BUG-001]',async ({ page,context,request,guard }) => {
    guard.allow(status(429));
    await teacherSession(context,page);
    const colleague = makeSession(seedTeacher().teacher,'staff');
    clearRateLimits(); // start a fresh one-minute window so the outcome does not depend on earlier cases
    try {
      // 320 requests in a few seconds stand in for about 19 open staff tabs polling for one minute.
      for (let round = 0;round < 8;round++) {
        await Promise.all(Array.from({ length:40 },() => request.get(origin + '/api/v1/home',{ headers:{ cookie:colleague.cookie } })));
      }
      await page.waitForTimeout(8000);
      await expect(page.getByText('Сервер тренутно не ради.',{ exact:false }),'no outage banner while the server is up').toHaveCount(0);
    } finally { clearRateLimits(); }
  });

  test('F01-E8c a school NAT supports 40 simultaneous staff sessions',async ({ request }) => {
    const school = seedTeacher({ pupils:[] });
    const accounts = Array.from({ length:40 },() => seedTeacher({ place:school,pupils:[] }));
    const cookies = accounts.map(({ teacher }) => makeSession(teacher).cookie);
    clearRateLimits();
    try {
      for (let round = 0;round < 9;round++) {
        const responses = await Promise.all(cookies.map(cookie => request.get(origin + '/api/v1/home',{ headers:{ cookie } })));
        expect(responses.map(response => response.status())).toEqual(cookies.map(() => 200));
      }
    } finally { clearRateLimits(); }
  });

  test('F01-E9 offline: lesson waits on the device and is sent when the network returns',async ({ page,context,mobile,guard,shot }) => {
    guard.allow(OFFLINE_NOISE);
    const data = await teacherSession(context,page);
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Час без мреже',absent:['Џајић','Ерић'],mobile });
    await expect(page.getByRole('status').filter({ hasText:'Сачувано на уређају.' }).first()).toBeVisible();
    await openSync(page);
    await expect(page.getByText('Чека слање',{ exact:true })).toHaveCount(1);
    await shot(page,'f01-e9-offline-queue');
    expect(lessonsFor(data.assignment)).toEqual([]);
    await context.setOffline(false);
    await expect(page.getByText('Послато',{ exact:true })).toHaveCount(2);
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Час без мреже',absences:2 }]);
  });

  test('F01-E10 revoked session: the lesson stays on the device and is sent after signing in again',async ({ page,context,mobile,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const account = await storedAccount(page);
    await openLesson(page);
    await page.getByLabel('Наставна јединица *').fill('Унос после истека пријаве');
    sql('update sessions set revoked_at=now() where id=$1',[account.session]);
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await expect(page.getByRole('status')).toContainText('Пријава је истекла.');
    expect((await outbox(page)).map(op => op.status)).toEqual(['pending']);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)).toHaveLength(1);
  });

  test('F01-E11 another teacher\'s class is invisible',async ({ page,context,guard }) => {
    guard.allow(status(404));
    const mine = await teacherSession(context,page);
    const other = seedTeacher();
    await expect(page.getByRole('heading',{ name:mine.label })).toBeVisible();
    await expect(page.getByRole('heading',{ name:other.label })).toHaveCount(0);
    const probe = await page.evaluate(async ids => {
      const roster = await fetch('/api/v1/classes/' + ids.classId + '/roster');
      const scoped = await fetch('/api/v1/classes/' + ids.classId + '/roster?assignment=' + ids.assignment);
      const pull = await (await fetch('/api/v1/sync/pull')).json();
      return { roster:roster.status,scoped:scoped.status,classes:pull.assignments.map(entry => entry.class_id) };
    },other);
    expect(probe.roster).toBe(404);
    expect([200,404]).toContain(probe.scoped);
    expect(probe.classes).toEqual([mine.classId]);
    if (probe.scoped === 200) {
      expect(await page.evaluate(async ids => (await (await fetch('/api/v1/classes/' + ids.classId + '/roster?assignment=' + ids.assignment)).json()).length,other)).toBe(0);
    }
  });

  test.describe('date boundaries',() => {
    test.use({ timezoneId:'America/Los_Angeles' });
    for (const [label,instant,expected] of [
      ['midnight and new year','2026-12-31T23:30:00Z','2027-01-01'],
      ['start of summer time','2027-03-27T23:30:00Z','2027-03-28'],
      ['end of summer time','2026-10-24T22:30:00Z','2026-10-25'],
    ]) {
      test('F01-E12a default date follows Europe/Belgrade: ' + label,async ({ page,context,mobile }) => {
        await teacherSession(context,page);
        await page.clock.setFixedTime(new Date(instant));
        await page.reload();
        await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
        await expect(page.getByRole('main')).toContainText(display(expected));
        await openLesson(page);
        if (mobile) {
          await expect(page.getByRole('textbox',{ name:'Датум *' })).toHaveValue(expected);
        } else {
          const field = page.getByRole('button',{ name:/Датум/ });
          await expect(field).toContainText(display(expected));
          await field.click();
          const days = page.getByRole('button',{ name:/^\d{2}\.\d{2}\.\d{4}\.$/ });
          const month = expected.slice(0,7);
          const length = new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).getUTCDate();
          await expect(days).toHaveCount(length);
          const names = await days.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')));
          expect(new Set(names).size).toBe(length);
          expect(names).toContain(display(expected));
          await expect(page.getByRole('button',{ name:display(expected),exact:true })).toHaveAttribute('aria-pressed','true');
        }
      });
    }
  });

  test('F01-E12b a lesson dated in the future is refused [BUG-003]',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    await saveLesson(page,{ topic:'Час који још није одржан',date:shiftDate(today(),7),absent:['Џајић'],mobile });
    await expect.poll(async () => (await outbox(page))[0].status).not.toBe('pending');
    expect(lessonsFor(data.assignment),'no lesson may exist after today').toEqual([]);
  });

  test('F01-E12c a date outside the school year is rejected and listed for review',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    await saveLesson(page,{ topic:'Час ван школске године',date:shiftDate(today(),-200),mobile });
    await expectOutbox(page,['rejected']);
    expect(lessonsFor(data.assignment)).toEqual([]);
    await openSync(page);
    await expect(page.getByText('Одбијено',{ exact:true })).toHaveCount(2);
    await expect(page.getByText('Проверите податке и поново унесите запис.',{ exact:false })).toBeVisible();
  });

  test('F01-E12d a rejected lesson is announced on the class list [BUG-004]',async ({ page,context,mobile }) => {
    await teacherSession(context,page);
    await saveLesson(page,{ topic:'Час ван школске године',date:shiftDate(today(),-200),mobile });
    await expectOutbox(page,['rejected']);
    await expect(page.getByRole('status').filter({ hasText:/није уписан|одбијен|провер/i }),
      'a visible message must say the lesson was not accepted').toBeVisible({ timeout:4000 });
  });

  test('F01-E13 lesson screens fit a 320 px and a 360 px wide phone',async ({ page,context,shot }) => {
    await teacherSession(context,page);
    for (const width of [320,360]) {
      await page.setViewportSize({ width,height:640 });
      await expectNoSideScroll(page);
      await openLesson(page);
      await expectNoSideScroll(page);
      await page.getByLabel('Наставна јединица *').fill('Провера ширине екрана');
      const save = page.getByRole('button',{ name:'Сачувај час' });
      await save.scrollIntoViewIfNeeded();
      const box = await save.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      const pupil = await page.getByRole('checkbox',{ name:/Џајић/ }).boundingBox();
      expect(pupil.height,'touch target of a pupil tile').toBeGreaterThanOrEqual(44);
      if (width === 320) await shot(page,'f01-e13-lesson-320');
      await page.getByRole('button',{ name:'Назад' }).click();
    }
  });

  test('F01-E14 the whole flow works with the keyboard only',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await tabTo(page,page.getByRole('button',{ name:'Упиши час' }));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{ name:'Нови час' })).toBeVisible();
    await tabTo(page,page.getByLabel('Час *',{ exact:true }));
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('3');
    await tabTo(page,page.getByLabel('Наставна јединица *'));
    await page.keyboard.type('Унос само тастатуром');
    await tabTo(page,page.getByRole('checkbox',{ name:/Џајић/ }));
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('checkbox',{ name:/Џајић/ })).not.toBeFocused();
    await page.keyboard.press('Space');
    await expect(page.getByText('Одсутно: 2 / 8')).toBeVisible();
    await page.keyboard.press('Control+Enter');
    await expect(page.getByRole('status').filter({ hasText:'Час је уписан.' })).toBeVisible();
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Унос само тастатуром',period_no:3,absences:2 }]);
  });

  test('F01-E15 screen-reader names and states on the lesson form',async ({ page,context }) => {
    await teacherSession(context,page);
    await openLesson(page);
    const pupil = page.getByRole('checkbox',{ name:/1\s*Ђорђе Џајић/ });
    await expect(pupil).toHaveAttribute('aria-checked','false');
    await pupil.click();
    await expect(pupil).toHaveAttribute('aria-checked','true');
    await expect(pupil).toHaveAccessibleName(/Одсутан\/на/);
    await expect(page.getByRole('group',{ name:'Изостанци' })).toBeVisible();
    await expect(page.getByText('Одсутно: 1 / 8')).toHaveAttribute('aria-live','polite');
    await expect(page.getByRole('spinbutton',{ name:'Час *' })).toBeVisible();
    await expect(page.getByRole('textbox',{ name:'Наставна јединица *' })).toBeVisible();
    await expect(page.getByRole('navigation',{ name:'Подешавања' })).toBeVisible();
    await scan(page,'S03 lesson with an absence');
    await page.emulateMedia({ colorScheme:'dark' });
    await scan(page,'S03 lesson, dark');
    await page.getByRole('button',{ name:'Назад' }).click();
    await scan(page,'S02 home, dark');
  });

  test('F01-E15b the sync badge tells a screen reader how many entries wait [BUG-009]',async ({ page,context,mobile,guard }) => {
    guard.allow(OFFLINE_NOISE);
    await teacherSession(context,page);
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Час на чекању',mobile });
    const badge = page.getByRole('navigation',{ name:'Подешавања' }).getByRole('button').first();
    await expect(badge).toHaveAccessibleName(/1 на чекању/,{ timeout:4000 });
  });

  test('F01-E16 Back begins at the same left edge on lesson and roster screens [BUG-017]',async ({ page,context }) => {
    await teacherSession(context,page);
    await openLesson(page);
    const back = page.getByRole('button',{ name:'Назад' });
    const lessonLeft = (await back.locator('svg').boundingBox()).x;
    await back.click();
    await page.getByRole('button',{ name:'Именик' }).click();
    const rosterLeft = (await back.locator('svg').boundingBox()).x;
    expect(lessonLeft).toBeCloseTo(rosterLeft);
  });

  test('F01-N1 wrong role: guardian, coordinator and cross-plane sessions get no class data',async ({ request }) => {
    const data = seedTeacher();
    const guardian = seedGuardian(data.students[0].id);
    const parentPlane = makeSession(guardian.parent,'parent');
    const guardianOnStaff = makeSession(guardian.parent,'staff');
    const coordinator = makeSession(data.coordinator,'staff');
    expect((await request.get(origin + '/api/v1/home',{ headers:{ cookie:parentPlane.cookie } })).status()).toBe(401);
    expect((await request.get(origin + '/api/v1/home',{ headers:{ cookie:guardianOnStaff.cookie } })).status()).toBe(403);
    expect((await request.get(origin + '/api/v1/classes/' + data.classId + '/roster?assignment=' + data.assignment,
      { headers:{ cookie:coordinator.cookie } })).status()).not.toBe(500);
    const pull = await (await request.get(origin + '/api/v1/sync/pull',{ headers:{ cookie:coordinator.cookie } })).json();
    expect(pull.assignments).toEqual([]);
    expect((await request.get(origin + '/api/v1/home')).status()).toBe(401);
  });

  test('F01-N2 revoked device: nothing is accepted and the entry stays on the device',async ({ page,context,mobile,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const account = await storedAccount(page);
    await openLesson(page);
    await page.getByLabel('Наставна јединица *').fill('Унос са опозваног уређаја');
    sql('update devices set revoked_at=now() where id=$1',[account.device]);
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Потпис уноса није прихваћен. Уноси су и даље сачувани на уређају.' })).toBeVisible();
    await page.waitForTimeout(4000);
    expect((await outbox(page)).map(op => op.status)).toEqual(['pending']);
    expect(lessonsFor(data.assignment)).toEqual([]);
  });

  test('F01-N2b a revoked device can be set up again with a new link from the coordinator [BUG-007]',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const account = await storedAccount(page);
    sql('update devices set revoked_at=now() where id=$1',[account.device]);
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    const coordinator = makeSession(data.coordinator,'staff');
    const recovery = await request.post(origin + '/api/v1/auth/passkey/setup-links',
      { headers:{ origin,cookie:coordinator.cookie },data:{ user:data.teacher,recover:true } });
    expect(recovery.status()).toBe(200);
    await page.goto(origin + '/#setup=' + (await recovery.json()).setup);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible({ timeout:5000 });
  });

  test('F01-N3 expired or already used setup link does not open the register',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = seedTeacher();
    await authenticator(context,page);
    for (const link of [setupLink(data.teacher,{ expired:true }),setupLink(data.teacher,{ used:true })]) {
      await page.goto(origin + '/#setup=' + link);
      await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
      await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
      await expect(page.getByRole('status')).toContainText('Пријава није успела.');
      await expect(page.getByRole('heading',{ name:'Моја одељења' })).toHaveCount(0);
      await page.goto('about:blank');
    }
    await staffSignIn(page,data.setup);
    const replay = await context.newPage();
    await replay.goto(origin + '/#setup=' + data.setup);
    const answer = await replay.evaluate(async link => (await fetch('/api/v1/auth/passkey/options',{ method:'POST',
      headers:{ 'content-type':'application/json' },body:JSON.stringify({ link }) })).status,data.setup);
    expect(answer).toBe(401);
  });

  test('F01-N4 deleted lesson frees its slot',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    const removed = seedLesson({ ...data,period:4,topic:'Обрисан час' });
    sql('update lessons set deleted_at=now(),deleted_by=$2 where id=$1',[removed,data.teacher]);
    await saveLesson(page,{ topic:'Нови час у ослобођеном термину',period:4,mobile });
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Нови час у ослобођеном термину',period_no:4 }]);
  });

  test('F01-N4b a pupil who left the class does not cost the teacher the whole lesson [BUG-006]',async ({ page,context,mobile,guard }) => {
    guard.allow(OFFLINE_NOISE);
    const data = await teacherSession(context,page);
    await context.setOffline(true);
    await openLesson(page);
    await page.getByLabel('Наставна јединица *').fill('Час са исписаним учеником');
    await page.getByRole('checkbox',{ name:/Џајић/ }).click();
    await page.getByRole('checkbox',{ name:/Белић/ }).click();
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    sql("update enrollments set status='left',left_on=current_date-1,left_reason='premestaj' where student_id=$1",[data.students[0].id]);
    await context.setOffline(false);
    await expect.poll(async () => (await outbox(page))[0].status).not.toBe('pending');
    expect(lessonsFor(data.assignment),'the lesson and the valid absence must be kept').toMatchObject([{ topic:'Час са исписаним учеником',absences:1 }]);
    await openSync(page);
    await expect(page.getByText(/Неуписани изостанци.*Ђорђе Џајић/)).toBeVisible();
  });
});
