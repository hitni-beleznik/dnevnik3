import { test,expect,teacherSession,seedGuardian,authenticator,parentSignIn,staffSignIn,setupLink,saveLesson,
  expectOutbox,sql,one,healthKey,m2Screenshot,scan,OFFLINE_NOISE } from './support/qa.mjs';

const CHILD = 'Ђорђе Џајић';
const SECOND = 'Љиљана Њежић';
const pupils = [['Ђорђе','Џајић'],['Љиљана','Њежић']];
const button = (page,name) => page.getByRole('button',{ name,exact:true });
async function classScreen(page,title) {
  await page.getByText('Одељење и предмет',{ exact:true }).click();
  await button(page,title).click();
  await expect(page.getByRole('heading',{ name:title })).toBeVisible();
}

async function newGuardian(browser,student) {
  const invite = seedGuardian(student);
  const context = await browser.newContext();
  const page = await context.newPage();
  await authenticator(context,page);
  await parentSignIn(page,invite.invite,CHILD);
  return { context,page };
}

test('F04 parent health detail arrives only as ciphertext and both decisions reach the family',async ({ page,context,browser,guard },info) => {
  const data = await teacherSession(context,page,{ pupils });
  healthKey(data);
  await saveLesson(page,{ topic:'Први час',period:1,absent:[CHILD] });
  await saveLesson(page,{ topic:'Други час',period:2,absent:[CHILD] });
  await expectOutbox(page,['applied','applied']);
  const family = await newGuardian(browser,data.students[0].id);
  guard.watchContext(family.context);
  await button(family.page,'Образложења изостанака').click();
  await expect(button(family.page,'Пошаљи оправдање')).toHaveCount(2);
  await button(family.page,'Пошаљи оправдање').first().click();
  await family.page.getByLabel('Разлог изостанка').selectOption('medical');
  await family.page.getByLabel('Здравствено образложење',{ exact:true }).fill('Синтетичка напомена за проверу.');
  await scan(family.page,'S19 parent justification');
  await m2Screenshot(family.page,info,'s19-parent-justification');
  await button(family.page,'Пошаљи образложење').click();
  await expect(family.page.getByText('Послато на проверу')).toBeVisible();
  expect(one(`select octet_length(health_reason_ciphertext)>40 as encrypted,
    position(encode(convert_to('Синтетичка напомена','UTF8'),'hex') in encode(health_reason_ciphertext,'hex'))=0 as contains_no_plaintext
    from justification_requests where school_id=$1`,[data.school])).toEqual({ encrypted:true,contains_no_plaintext:true });
  await button(family.page,'Пошаљи оправдање').click();
  await button(family.page,'Пошаљи образложење').click();
  await expect(family.page.getByText('Послато на проверу')).toHaveCount(2);
  await classScreen(page,'Правдање изостанака');
  await button(page,'Прикажи здравствено образложење').click();
  await expect(page.getByText('Синтетичка напомена за проверу.',{ exact:true })).toBeVisible();
  await scan(page,'S12 absence queue');
  await m2Screenshot(page,info,'s12-absence-queue');
  const secondPeriod = page.getByRole('listitem').filter({ hasText:'2. час' });
  await secondPeriod.getByRole('button',{ name:'Означи као неоправдано' }).click();
  await expectOutbox(page,Array(3).fill('applied'));
  const firstPeriod = page.getByRole('listitem').filter({ hasText:'1. час' });
  guard.allow(OFFLINE_NOISE);
  await context.setOffline(true);
  await firstPeriod.getByRole('button',{ name:'Оправдај',exact:true }).click();
  await expectOutbox(page,['applied','applied','applied','pending']);
  await context.setOffline(false);
  await expectOutbox(page,Array(4).fill('applied'));
  await expect(family.page.getByText('Оправдано',{ exact:true })).toBeVisible();
  await expect(family.page.getByText('Неоправдано',{ exact:true })).toBeVisible();
  expect(sql('select status from justification_requests where school_id=$1 order by status',[data.school]))
    .toEqual([{ status:'approved' },{ status:'rejected' }]);
  await family.context.close();
});

test('F05 warns before the deadline, records proposals and minutes, and freezes the whole term',async ({ page,context,browser },info) => {
  const data = await teacherSession(context,page,{ pupils });
  await expect(page.getByText('Недовољно оцена · 2')).toBeVisible();
  await classScreen(page,'Одељењско веће');
  await button(page,'Отвори седницу').click();
  await expectOutbox(page,['applied']);
  await expect(button(page,'Закључи полугодиште')).toBeDisabled();
  await expect(page.getByText('Недостају предлози оцена · 2')).toBeVisible();
  await button(page,'Назад').click();
  await classScreen(page,'Предлози закључних оцена');
  for (const [index,pupil] of [CHILD,SECOND].entries()) {
    await page.getByRole('combobox',{ name:'Предложена оцена · '+pupil,exact:true }).selectOption(String(4+index));
    await page.getByRole('listitem').filter({ hasText:pupil }).getByRole('button',{ name:'Упиши предлог' }).click();
    await expectOutbox(page,Array(2+index).fill('applied'));
  }
  await scan(page,'S13 teacher proposals');
  await m2Screenshot(page,info,'s13-proposed-grades');
  await button(page,'Назад').click();
  await classScreen(page,'Домаћи задаци');
  await page.getByLabel('Задатак',{ exact:true }).fill('Решити три задатка са разломцима.');
  await button(page,'Сачувај домаћи').click();
  await expectOutbox(page,Array(4).fill('applied'));
  await expect(page.getByText('Решити три задатка са разломцима.',{ exact:true })).toBeVisible();
  await m2Screenshot(page,info,'s40-homework');
  await button(page,'Назад').click();
  await classScreen(page,'Одељењско веће');
  await page.getByLabel('Владање · '+CHILD,{ exact:true }).selectOption('4');
  await page.getByLabel('Владање · '+SECOND,{ exact:true }).selectOption('5');
  await page.getByLabel('Записник',{ exact:true }).fill('Веће је утврдило закључне оцене.');
  await scan(page,'S23 council');
  await m2Screenshot(page,info,'s23-class-council');
  page.once('dialog',dialog=>dialog.accept());
  await button(page,'Закључи полугодиште').click();
  await expectOutbox(page,Array(5).fill('applied'));
  await expect(page.getByText('Полугодиште је закључено.',{ exact:true })).toBeVisible();
  expect(one(`select (select count(*)::int from final_grades where class_id=$1 and confirmed_at is not null) as finals,
    (select count(*)::int from behaviour_grades where class_id=$1) as behaviour`,[data.classId]))
    .toEqual({ finals:2,behaviour:2 });
  await button(page,'Назад').click();
  await saveLesson(page,{ topic:'Унос после закључења',period:3 });
  await expectOutbox(page,[...Array(5).fill('applied'),'rejected']);
  expect(one('select count(*)::int as total from lessons where class_id=$1',[data.classId]).total).toBe(0);
  const family = await newGuardian(browser,data.students[0].id);
  await button(family.page,'Школске обавезе').click();
  await expect(family.page.getByText('Решити три задатка са разломцима.',{ exact:true })).toBeVisible();
  await expect(family.page.getByText('4 · Врло добро',{ exact:true })).toBeVisible();
  await expect(family.page.getByText('4 · Прво полугодиште',{ exact:true })).toBeVisible();
  await scan(family.page,'S20 family results');
  await m2Screenshot(family.page,info,'s20-family-results');
  await family.context.close();
});

test('F10 class teacher records the hearing and the director decides humanitarian work',async ({ page,context,browser },info) => {
  const data = await teacherSession(context,page,{ pupils });
  await page.getByText('Одељење и предмет',{ exact:true }).click();
  await button(page,'Поступци у одељењу').click();
  await button(page,'Нови поступак').click();
  await page.getByRole('combobox',{ name:'Ученик',exact:true }).selectOption({ label:CHILD });
  await page.getByLabel('Опис догађаја').fill('Синтетички опис догађаја.');
  await button(page,'Покрени поступак').click();
  await expectOutbox(page,['applied']);
  await expect(button(page,'Донеси одлуку')).toHaveCount(0);
  const director = await browser.newContext();
  const directorPage = await director.newPage();
  await authenticator(director,directorPage);
  await staffSignIn(directorPage,setupLink(data.director));
  await button(directorPage,'Дисциплински поступци').click();
  await expect(directorPage.getByText('Синтетички опис догађаја.',{ exact:true })).toBeVisible();
  await expect(button(directorPage,'Донеси одлуку')).toHaveCount(0);
  await button(page,'Упиши саслушање').click();
  await page.getByLabel('Запис',{ exact:true }).fill('Ученик је дао изјаву.');
  await button(page,'Сачувај корак').click();
  await expectOutbox(page,['applied','applied']);
  await button(directorPage,'Назад').click();
  await button(directorPage,'Дисциплински поступци').click();
  await button(directorPage,'Донеси одлуку').click();
  await directorPage.getByLabel('Запис',{ exact:true }).fill('Директор је донео одлуку.');
  await directorPage.getByLabel('Васпитна мера',{ exact:true }).fill('Укор директора');
  await directorPage.getByLabel('Опис хуманитарног рада').fill('Помоћ око школске библиотеке.');
  await directorPage.getByLabel('Број сати рада').fill('2');
  await button(directorPage,'Сачувај корак').click();
  await expectOutbox(directorPage,['applied']);
  await expect(button(directorPage,'Евидентирај извршење')).toBeVisible();
  await scan(directorPage,'S22 disciplinary procedure');
  await m2Screenshot(directorPage,info,'s22-disciplinary-procedure');
  await button(directorPage,'Евидентирај извршење').click();
  await directorPage.getByLabel('Запис',{ exact:true }).fill('Рад је завршен.');
  await button(directorPage,'Сачувај корак').click();
  await expectOutbox(directorPage,['applied','applied']);
  expect(one(`select c.status,w.hours::int as hours,w.done_at is not null as done
    from disciplinary_cases c join humanitarian_work w on w.case_id=c.id where c.school_id=$1`,[data.school]))
    .toEqual({ status:'closed',hours:2,done:true });
  await button(page,'Назад').click();
  await classScreen(page,'Одељењско веће');
  await expect(page.getByText('Укор директора',{ exact:false })).toBeVisible();
  await director.close();
});

test('F05 first-grade council accepts descriptive finals and descriptive behaviour',async ({ page,context },info)=>{
  const data = await teacherSession(context,page,{ pupils:[pupils[0]],gradeLevel:1 });
  await classScreen(page,'Предлози закључних оцена');
  await page.getByRole('textbox',{ name:'Предложена оцена · '+CHILD,exact:true }).fill('Самостално сабира и одузима.');
  await button(page,'Упиши предлог').click();
  await expectOutbox(page,['applied']);
  await button(page,'Назад').click();
  await classScreen(page,'Одељењско веће');
  await button(page,'Отвори седницу').click();
  await expectOutbox(page,['applied','applied']);
  await page.getByRole('textbox',{ name:'Владање · '+CHILD,exact:true }).fill('Сарађује и поштује правила одељења.');
  await page.getByRole('textbox',{ name:'Записник',exact:true }).fill('Веће је утврдило описне оцене.');
  await m2Screenshot(page,info,'s23-descriptive-behaviour');
  page.once('dialog',dialog=>dialog.accept());
  await button(page,'Закључи полугодиште').click();
  await expectOutbox(page,Array(3).fill('applied'));
  expect(one('select value,descriptive from behaviour_grades where class_id=$1',[data.classId]))
    .toEqual({ value:null,descriptive:'Сарађује и поштује правила одељења.' });
  expect(one('select final_value,final_descriptive from final_grades where class_id=$1',[data.classId]))
    .toEqual({ final_value:null,final_descriptive:'Самостално сабира и одузима.' });
});
