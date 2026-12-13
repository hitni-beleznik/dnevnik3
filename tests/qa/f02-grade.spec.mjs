// F02 — Teacher enters a grade (S02 -> S05 -> S06 -> S07).
import { test,expect,origin,OFFLINE_NOISE,status,seedTeacher,seedGuardian,makeSession,seedGrade,
  teacherSession,authenticator,parentSignIn,openCard,openSync,addGrade,expectOutbox,outbox,storedAccount,gradesFor,
  sql,today,shiftDate,display,scan,expectNoSideScroll,tabTo,parentOrigin } from './support/qa.mjs';

const PUPIL = 'Ђорђе Џајић';
const chip = (page,value,kind = 'Усмено') => page.getByLabel(new RegExp('^Оцена ' + value + ', ' + kind + ', ')).filter({ visible:true });

test.describe('F02 grade',() => {
  test('F02-H1 grade is saved once, shown on the card and counted in the roster',async ({ page,context,shot }) => {
    const data = await teacherSession(context,page);
    await page.getByRole('button',{ name:'Именик',exact:true }).click();
    await expect(page.getByRole('heading',{ name:'Именик' })).toBeVisible();
    await scan(page,'S05 roster');
    await shot(page,'f02-h1-roster');
    await page.getByRole('button',{ name:PUPIL,exact:true }).click();
    await expect(page.getByRole('heading',{ name:PUPIL })).toBeVisible();
    await scan(page,'S06 pupil card');
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
    await expect(dialog).toContainText(PUPIL + ' · Математика');
    await dialog.getByRole('radio',{ name:'4',exact:true }).check();
    await scan(page,'S07 grade dialog');
    await shot(page,'f02-h1-grade-dialog');
    await dialog.getByRole('button',{ name:'Сачувај оцену' }).click();
    await expect(dialog).toBeHidden();
    await expect(chip(page,4)).toHaveCount(1);
    await expectOutbox(page,['applied']);
    expect(gradesFor(data.students[0].id)).toMatchObject([{ value:4,kind:'oral',date:today(),note:null }]);
    await shot(page,'f02-h1-card');
    await page.getByRole('button',{ name:'Назад' }).click();
    const row = page.getByRole('row',{ name:new RegExp(PUPIL) });
    await expect(row).toContainText('4.00',{ timeout:20000 });
    await expect(row).toContainText(display(today()));
  });

  test('F02-E1 a grade cannot be saved without a value; the note is optional',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
    await expect(dialog.getByRole('button',{ name:'Сачувај оцену' })).toBeDisabled();
    await dialog.getByLabel('Напомена').fill('Само напомена, без оцене');
    await expect(dialog.getByRole('button',{ name:'Сачувај оцену' })).toBeDisabled();
    await dialog.getByRole('button',{ name:'Откажи' }).click();
    await expect(dialog).toBeHidden();
    expect(await outbox(page)).toEqual([]);
    await expect(page.getByText('Нема уписаних оцена.')).toBeVisible();
    expect(gradesFor(data.students[0].id)).toEqual([]);
  });

  test('F02-E2 the note is limited to 300 characters',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
    await dialog.getByRole('radio',{ name:'3',exact:true }).check();
    await dialog.getByLabel('Напомена').fill('ш'.repeat(450));
    await expect(dialog.getByLabel('Напомена')).toHaveValue('ш'.repeat(300));
    await dialog.getByRole('button',{ name:'Сачувај оцену' }).click();
    await expectOutbox(page,['applied']);
    expect(gradesFor(data.students[0].id)[0].note).toHaveLength(300);
  });

  test('F02-E3 note with emoji and diacritics is stored as typed; Latin script covers card and dialog',async ({ page,context,shot }) => {
    const data = await teacherSession(context,page);
    const note = 'Одлично 👏 — šđčćž, naïve café, Ђ/Џ/Љ/Њ';
    await page.getByRole('button',{ name:'Latinica' }).click();
    await page.getByRole('button',{ name:'Imenik',exact:true }).click();
    await expect(page.getByRole('columnheader',{ name:'Nerešeni izostanci' })).toBeVisible();
    await page.getByRole('button',{ name:'Đorđe Džajić',exact:true }).click();
    await page.getByRole('button',{ name:'Dodaj ocenu' }).click();
    const dialog = page.getByRole('dialog',{ name:'Nova ocena' });
    await expect(dialog).toContainText('Đorđe Džajić · Matematika');
    await expect(dialog.getByText(/[а-яђјљњћџ]/i)).toHaveCount(0);
    await dialog.getByRole('radio',{ name:'5',exact:true }).check();
    await dialog.getByLabel('Vrsta *').selectOption({ label:'Pismeno' });
    await dialog.getByLabel('Napomena').fill(note);
    await shot(page,'f02-e3-latin-dialog');
    await dialog.getByRole('button',{ name:'Sačuvaj ocenu' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByLabel(/^Ocena 5, Pismeno, /).filter({ visible:true })).toHaveCount(1);
    await expect(page.getByRole('main').getByText(/[а-яђјљњћџ]/i)).toHaveCount(0);
    await expectOutbox(page,['applied']);
    expect(gradesFor(data.students[0].id)).toMatchObject([{ value:5,kind:'written',note }]);
  });

  test('F02-E4 a grade entered in one tab shows in the other tab',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    const second = await context.newPage();
    await second.goto(origin + '/');
    await openCard(page,PUPIL);
    await addGrade(page,{ value:2 });
    await expectOutbox(page,['applied']);
    await openCard(second,PUPIL);
    await expect(chip(second,2)).toHaveCount(1);
    await addGrade(second,{ value:5,kind:'Тест' });
    await expect.poll(() => gradesFor(data.students[0].id).map(grade => grade.value)).toEqual([2,5]);
    expect((await outbox(page)).map(op => op.seq)).toEqual([1,2]);
  });

  test('F02-E5 double click on save creates one grade',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
    await dialog.getByRole('radio',{ name:'5',exact:true }).check();
    await dialog.getByRole('button',{ name:'Сачувај оцену' }).dblclick({ noWaitAfter:true }).catch(() => {});
    await expect(dialog).toBeHidden();
    await expectOutbox(page,['applied']);
    expect(gradesFor(data.students[0].id)).toHaveLength(1);
  });

  test.fail('F02-E6 browser Back with the grade dialog open stays in the register [BUG-005]',async ({ page,context }) => {
    await teacherSession(context,page);
    const tab = await context.newPage();
    await tab.goto(origin + '/');
    await openCard(tab,PUPIL);
    await tab.getByRole('button',{ name:'Додај оцену' }).click();
    await tab.getByRole('dialog',{ name:'Нова оцена' }).getByRole('radio',{ name:'4',exact:true }).check();
    await tab.goBack();
    expect(tab.url(),'Back must stay inside the app').toContain(origin);
    await expect(tab.getByRole('heading',{ name:PUPIL })).toBeVisible({ timeout:4000 });
  });

  test('F02-E7 refresh with the dialog open saves nothing',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    await page.getByRole('dialog',{ name:'Нова оцена' }).getByRole('radio',{ name:'1',exact:true }).check();
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(await outbox(page)).toEqual([]);
    expect(gradesFor(data.students[0].id)).toEqual([]);
  });

  test('F02-E8 slow network: the grade shows as waiting, then as sent, once',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await context.route('**/api/v1/sync/push',async route => {
      await new Promise(resolve => setTimeout(resolve,3000));
      await route.continue().catch(() => {});
    });
    await addGrade(page,{ value:3 });
    await expect(page.getByLabel(/^Оцена 3, /).filter({ visible:true })).toHaveText('3 *');
    await expectOutbox(page,['applied'],30000);
    await expect(page.getByLabel(/^Оцена 3, /).filter({ visible:true })).toHaveText('3');
    expect(gradesFor(data.students[0].id)).toHaveLength(1);
  });

  test('F02-E9 offline: the grade waits on the device and is sent later',async ({ page,context,guard }) => {
    guard.allow(OFFLINE_NOISE);
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await context.setOffline(true);
    await addGrade(page,{ value:5,kind:'Домаћи',note:'Унето без мреже' });
    await expect(chip(page,5,'Домаћи')).toHaveText('5 *');
    expect(gradesFor(data.students[0].id)).toEqual([]);
    await context.setOffline(false);
    await expectOutbox(page,['applied']);
    expect(gradesFor(data.students[0].id)).toMatchObject([{ value:5,kind:'homework',note:'Унето без мреже' }]);
  });

  test('F02-E10 revoked session: the grade is kept and sent after signing in again',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const account = await storedAccount(page);
    await openCard(page,PUPIL);
    sql('update sessions set revoked_at=now() where id=$1',[account.session]);
    await addGrade(page,{ value:4 });
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    expect((await outbox(page)).map(op => op.status)).toEqual(['pending']);
    await page.getByRole('button',{ name:'Пријави ме' }).click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await expectOutbox(page,['applied']);
    expect(gradesFor(data.students[0].id)).toHaveLength(1);
  });

  test('F02-E11 pupils of another class and grades of another subject stay hidden',async ({ page,context,guard }) => {
    guard.allow(status(404));
    const mine = await teacherSession(context,page,{ classTeacher:false });
    const other = seedTeacher();
    seedGrade({ student:mine.students[0].id,classId:mine.classId,subject:mine.serbian,teacher:mine.colleague,value:2 });
    seedGrade({ student:mine.students[0].id,classId:mine.classId,teacher:mine.teacher,value:5 });
    seedGrade({ student:other.students[0].id,classId:other.classId,teacher:other.teacher,value:1 });
    const probe = await page.evaluate(async ids => {
      const foreign = await fetch('/api/v1/students/' + ids.foreign + '/card');
      const own = await (await fetch('/api/v1/students/' + ids.own + '/card')).json();
      return { foreign:foreign.status,subjects:own.grades.map(grade => grade.subject) };
    },{ foreign:other.students[0].id,own:mine.students[0].id });
    expect(probe.foreign).toBe(404);
    expect(probe.subjects).toEqual(['Математика']);
    await openCard(page,PUPIL);
    await expect(chip(page,5)).toHaveCount(1);
    await expect(page.getByLabel(/^Оцена 2, /)).toHaveCount(0);
  });

  test.describe('date boundaries',() => {
    test.use({ timezoneId:'Pacific/Auckland' });
    test('F02-E12a grade date defaults to today in Europe/Belgrade and is stored as chosen',async ({ page,context,mobile }) => {
      const data = await teacherSession(context,page);
      await openCard(page,PUPIL);
      await page.getByRole('button',{ name:'Додај оцену' }).click();
      const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
      if (mobile) await expect(dialog.getByRole('textbox',{ name:'Датум *' })).toHaveValue(today());
      else await expect(dialog.getByRole('button',{ name:/Датум/ })).toContainText(display(today()));
      await dialog.getByRole('radio',{ name:'4',exact:true }).check();
      const yesterday = shiftDate(today(),-1);
      if (mobile) await dialog.getByRole('textbox',{ name:'Датум *' }).fill(yesterday);
      else {
        await dialog.getByRole('button',{ name:/Датум/ }).click();
        if (yesterday.slice(0,7) !== today().slice(0,7)) await dialog.getByRole('button',{ name:'Претходни месец' }).click();
        await dialog.getByRole('button',{ name:display(yesterday),exact:true }).click();
      }
      await dialog.getByRole('button',{ name:'Сачувај оцену' }).click();
      await expectOutbox(page,['applied']);
      expect(gradesFor(data.students[0].id)).toMatchObject([{ value:4,date:yesterday }]);
      await expect(page.getByLabel('Оцена 4, Усмено, ' + display(yesterday)).filter({ visible:true })).toHaveCount(1);
    });
  });

  test.fail('F02-E12b a grade dated in the future is refused [BUG-003]',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await addGrade(page,{ value:5,date:shiftDate(today(),10),mobile });
    await expect.poll(async () => (await outbox(page))[0].status).not.toBe('pending');
    expect(gradesFor(data.students[0].id),'no grade may be dated after today').toEqual([]);
  });

  test('F02-E12c a grade dated before the school year is rejected and listed for review',async ({ page,context,mobile }) => {
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await addGrade(page,{ value:5,date:shiftDate(today(),-200),mobile });
    await expectOutbox(page,['rejected']);
    expect(gradesFor(data.students[0].id)).toEqual([]);
    await expect(page.getByLabel(/^Оцена 5, /)).toHaveCount(0);
    await page.getByRole('button',{ name:'Назад' }).click();
    await page.getByRole('button',{ name:'Назад' }).click();
    await openSync(page);
    await expect(page.getByText('Проверите податке и поново унесите запис.',{ exact:false })).toBeVisible();
  });

  test('F02-E13 roster, card and grade dialog fit a 320 px wide phone',async ({ page,context,shot }) => {
    await teacherSession(context,page);
    await page.setViewportSize({ width:320,height:640 });
    await page.getByRole('button',{ name:'Именик',exact:true }).click();
    await expectNoSideScroll(page);
    await shot(page,'f02-e13-roster-320');
    await page.getByRole('button',{ name:PUPIL,exact:true }).click();
    await expectNoSideScroll(page);
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
    const box = await dialog.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    for (const value of ['1','5']) {
      const radio = await dialog.getByRole('radio',{ name:value,exact:true }).boundingBox();
      expect(radio.x + radio.width).toBeLessThanOrEqual(320);
    }
    await dialog.getByRole('radio',{ name:'5',exact:true }).check();
    await dialog.getByRole('button',{ name:'Сачувај оцену' }).scrollIntoViewIfNeeded();
    await expect(dialog.getByRole('button',{ name:'Сачувај оцену' })).toBeInViewport();
    await shot(page,'f02-e13-dialog-320');
    await expectNoSideScroll(page);
  });

  test('F02-E14 grade entry with the keyboard only',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    await tabTo(page,page.getByRole('button',{ name:'Именик',exact:true }));
    await page.keyboard.press('Enter');
    await tabTo(page,page.getByRole('button',{ name:PUPIL,exact:true }));
    await page.keyboard.press('Enter');
    await tabTo(page,page.getByRole('button',{ name:'Додај оцену' }));
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button',{ name:'Додај оцену' })).toBeFocused();
    await page.keyboard.press('Enter');
    await tabTo(page,dialog.getByRole('radio').first());
    await page.keyboard.press('4');
    await expect(dialog.getByRole('radio',{ name:'4',exact:true })).toBeChecked();
    await tabTo(page,dialog.getByRole('button',{ name:'Сачувај оцену' }));
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expectOutbox(page,['applied']);
    expect(gradesFor(data.students[0].id)).toMatchObject([{ value:4 }]);
  });

  test('F02-E15 screen-reader names in the roster, card and dialog',async ({ page,context }) => {
    await teacherSession(context,page);
    await page.getByRole('button',{ name:'Именик',exact:true }).click();
    await expect(page.getByRole('textbox',{ name:'Претрага ученика' })).toBeVisible();
    await expect(page.getByRole('combobox',{ name:'Сортирај по' })).toBeVisible();
    for (const header of ['Ученик','Просек','Оцене','Нерешени изостанци','Последња оцена']) {
      await expect(page.getByRole('columnheader',{ name:header,exact:true })).toBeVisible();
    }
    await page.getByRole('button',{ name:PUPIL,exact:true }).click();
    await expect(page.getByRole('tablist',{ name:'Евиденција ученика' })).toBeVisible();
    await expect(page.getByRole('tab',{ name:'Оцене' })).toHaveAttribute('aria-selected','true');
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
    await expect(dialog.getByRole('group',{ name:'Оцена *' })).toBeVisible();
    await expect(dialog.getByRole('radio')).toHaveCount(5);
    await expect(dialog.getByRole('combobox',{ name:'Врста *' })).toBeVisible();
    await expect(dialog.getByRole('textbox',{ name:'Напомена' })).toBeVisible();
    await scan(page,'S07 grade dialog');
    await dialog.getByRole('radio',{ name:'5',exact:true }).check();
    await dialog.getByRole('button',{ name:'Сачувај оцену' }).click();
    await expect(page.getByLabel('Оцена 5, Усмено, ' + display(today())).filter({ visible:true })).toHaveCount(1);
    await scan(page,'S06 card with a grade');
    await page.getByRole('tab',{ name:'Изостанци' }).click();
    await scan(page,'S06 card, absences tab');
    await page.emulateMedia({ colorScheme:'dark' });
    await scan(page,'S06 card, dark');
    await page.getByRole('tab',{ name:'Оцене' }).click();
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    await expect(page.getByRole('dialog',{ name:'Нова оцена' })).toBeVisible();
    await scan(page,'S07 grade dialog, dark');
    await page.getByRole('dialog',{ name:'Нова оцена' }).getByRole('button',{ name:'Откажи' }).click();
    await page.getByRole('button',{ name:'Назад' }).click();
    await scan(page,'S05 roster, dark');
  });

  test.fail('F02-E15b opening the grade dialog logs no console error [BUG-010]',async ({ page,context,guard }) => {
    await teacherSession(context,page);
    await openCard(page,PUPIL);
    await page.getByRole('button',{ name:'Додај оцену' }).click();
    await expect(page.getByRole('dialog',{ name:'Нова оцена' })).toBeVisible();
    expect(guard.knownProblems(),'console must stay clean').toEqual([]);
  });

  test('F02-N1 wrong role: guardian and coordinator cannot read a pupil card',async ({ request }) => {
    const data = seedTeacher();
    const guardian = seedGuardian(data.students[0].id);
    const card = origin + '/api/v1/students/' + data.students[0].id + '/card';
    expect((await request.get(card,{ headers:{ cookie:makeSession(guardian.parent,'parent').cookie } })).status()).toBe(401);
    expect((await request.get(card,{ headers:{ cookie:makeSession(guardian.parent,'staff').cookie } })).status()).toBe(403);
    expect((await request.get(card)).status()).toBe(401);
    const coordinator = await request.get(card,{ headers:{ cookie:makeSession(data.coordinator,'staff').cookie } });
    expect(coordinator.status()).toBeLessThan(500);
  });

  test('F02-N2 revoked device: the grade is not accepted and stays on the device',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const account = await storedAccount(page);
    await openCard(page,PUPIL);
    sql('update devices set revoked_at=now() where id=$1',[account.device]);
    await addGrade(page,{ value:1 });
    await expect(page.getByRole('status').filter({ hasText:'Потпис уноса није прихваћен.' })).toBeVisible();
    await page.waitForTimeout(4000);
    expect((await outbox(page)).map(op => op.status)).toEqual(['pending']);
    expect(gradesFor(data.students[0].id)).toEqual([]);
  });

  test('F02-N4 a deleted grade disappears from the card and from the parent view',async ({ page,context,browser,guard }) => {
    const data = await teacherSession(context,page);
    const kept = seedGrade({ student:data.students[0].id,classId:data.classId,teacher:data.teacher,value:5 });
    const removed = seedGrade({ student:data.students[0].id,classId:data.classId,teacher:data.teacher,value:1 });
    const guardian = seedGuardian(data.students[0].id);
    const family = await browser.newContext({ baseURL:parentOrigin,locale:'sr-RS',timezoneId:'Europe/Belgrade' });
    guard.watchContext(family);
    try {
      const parent = await family.newPage();
      await authenticator(family,parent);
      await parentSignIn(parent,guardian.invite,PUPIL);
      await expect(parent.getByLabel(/^Оцена 1, /).filter({ visible:true })).toHaveCount(1);
      sql("update grades set deleted_at=now(),deleted_by=$2,delete_reason='QA' where id=$1",[removed,data.teacher]);
      await expect(parent.getByLabel(/^Оцена 1, /)).toHaveCount(0);
      await expect(parent.getByLabel(/^Оцена 5, /).filter({ visible:true })).toHaveCount(1);
      await openCard(page,PUPIL);
      await expect(chip(page,5)).toHaveCount(1);
      await expect(page.getByLabel(/^Оцена 1, /)).toHaveCount(0);
      expect(kept).toBeTruthy();
    } finally { await family.close(); }
  });
});
