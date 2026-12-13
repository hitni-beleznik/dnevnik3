import { randomUUID } from 'node:crypto';
import { test,expect,teacherSession,seedTeacher,openCard,expectOutbox,authenticator,staffSignIn,
  today,shiftDate,one,sql,sqlMany,OFFLINE_NOISE,m2Screenshot,scan,expectNoSideScroll,
  outbox,gradesFor,addGrade } from './support/qa.mjs';

const CHILD = 'Ђорђе Џајић';
const SECOND = 'Љиљана Њежић';
const button = (page,name) => page.getByRole('button',{ name,exact:true });
async function classScreen(page,title) {
  await page.getByText('Одељење и предмет',{ exact:true }).click();
  await button(page,title).click();
  await expect(page.getByRole('heading',{ name:title })).toBeVisible();
}

function weekStart() {
  const date = today();
  return shiftDate(date,-((new Date(date+'T12:00Z').getUTCDay()+6)%7));
}

test('F03 schedules a test and catches daily and weekly clashes',async ({ page,context },info) => {
  const school = await teacherSession(context,page);
  await classScreen(page,'Писмени задаци');
  await expect(page.getByText('Нема заказаних провера овог месеца.')).toBeVisible();
  const monday = weekStart();
  for (let day=0;day<3;day++) {
    await button(page,'Закажи проверу').click();
    await page.getByLabel('Датум',{ exact:true }).fill(shiftDate(monday,day));
    await page.getByLabel('Градиво',{ exact:true }).fill('Сабирање ' + (day+1));
    if (day===2) await expect(page.getByText('Ово је трећа провера у недељи.')).toBeVisible();
    await button(page,'Сачувај проверу').click();
    await expectOutbox(page,Array(day+1).fill('applied'));
    await expect(page.getByText('Сабирање ' + (day+1),{ exact:true })).toBeVisible();
  }
  await button(page,'Закажи проверу').click();
  await page.getByLabel('Датум',{ exact:true }).fill(monday);
  await expect(page.getByText('Тог дана већ има заказана провера.')).toBeVisible();
  await page.getByLabel('Датум',{ exact:true }).fill(shiftDate(monday,3));
  await expect(page.getByText('У овој недељи већ су заказане три провере.')).toBeVisible();
  await expect(button(page,'Сачувај проверу')).toBeDisabled();
  await scan(page,'S09 written test schedule');
  await expectNoSideScroll(page);
  await m2Screenshot(page,info,'s09-written-tests');
  await button(page,'Откажи').click();
  const first = page.getByRole('listitem').filter({ hasText:'Сабирање 1' });
  await first.getByRole('button',{ name:'Измени проверу' }).click();
  await page.getByLabel('Градиво').fill('Измењено градиво');
  await button(page,'Сачувај проверу').click();
  await expectOutbox(page,Array(4).fill('applied'));
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('listitem').filter({ hasText:'Измењено градиво' }).getByRole('button',{ name:'Избриши проверу' }).click();
  await expectOutbox(page,Array(5).fill('applied'));
  expect(one('select count(*)::int as total from written_tests where class_id=$1',[school.classId]).total).toBe(2);
});

test('bulk assigns grades offline in one frame and rejects a mixed invalid batch atomically',async ({ page,context,guard },info) => {
  const school = await teacherSession(context,page);
  const exam = randomUUID();
  const date = shiftDate(today(),-1);
  sql(`insert into written_tests(id,school_id,class_id,subject_id,teacher_id,test_date,kind,note,assignment_id)
    values($1,$2,$3,$4,$5,$6,'written_assignment','Провера разломака',$7)`,
    [exam,school.school,school.classId,school.math,school.teacher,date,school.assignment]);
  await classScreen(page,'Писмени задаци');
  await page.getByLabel('Месец',{ exact:true }).fill(date.slice(0,7));
  await button(page,'Унеси оцене').click();
  await page.getByLabel('Оцена · '+CHILD,{ exact:true }).fill('4');
  await page.getByLabel('Оцена · '+SECOND,{ exact:true }).fill('9');
  expect(await page.getByLabel('Оцена · '+SECOND,{ exact:true }).evaluate(element=>element.validity.patternMismatch)).toBe(true);
  await page.getByLabel('Оцена · '+SECOND,{ exact:true }).fill('5');
  await scan(page,'bulk grades');
  await m2Screenshot(page,info,'s09-bulk-grades');
  guard.allow(OFFLINE_NOISE);
  await context.setOffline(true);
  await button(page,'Сачувај оцене').click();
  await expectOutbox(page,['pending']);
  const [frame] = await outbox(page);
  expect(frame.payload).toMatchObject({ type:'bulk_grades',test:exam,entries:[
    { student:school.students[0].id,value:4 },{ student:school.students[1].id,value:5 },
  ] });
  expect(gradesFor(school.students[0].id)).toHaveLength(0);
  await context.setOffline(false);
  await expectOutbox(page,['applied']);
  expect(gradesFor(school.students[0].id)).toMatchObject([{ value:4,kind:'written',date }]);
  expect(gradesFor(school.students[1].id)).toMatchObject([{ value:5,kind:'written',date }]);
  expect(gradesFor(school.students[2].id)).toHaveLength(0);
  await page.reload();
  await expectOutbox(page,['applied']);
  expect(one('select count(*)::int as total from grades where written_test_id=$1',[exam]).total).toBe(2);

  const otherExam = randomUUID();
  sql(`insert into written_tests(id,school_id,class_id,subject_id,teacher_id,test_date,kind,note,assignment_id)
    values($1,$2,$3,$4,$5,$6,'written_assignment','Провера после премештаја',$7)`,
    [otherExam,school.school,school.classId,school.math,school.teacher,shiftDate(today(),-3),school.assignment]);
  await classScreen(page,'Писмени задаци');
  await page.getByLabel('Месец',{ exact:true }).fill(shiftDate(today(),-3).slice(0,7));
  await page.getByRole('listitem').filter({ hasText:'Провера после премештаја' }).getByRole('button',{ name:'Унеси оцене' }).click();
  await page.getByLabel('Оцена · '+CHILD,{ exact:true }).fill('3');
  await page.getByLabel('Оцена · '+SECOND,{ exact:true }).fill('2');
  await context.setOffline(true);
  await button(page,'Сачувај оцене').click();
  await expectOutbox(page,['applied','pending']);
  sql('update enrollments set enrolled_on=current_date-1 where student_id=$1',[school.students[1].id]);
  await context.setOffline(false);
  await expectOutbox(page,['applied','rejected']);
  expect(one('select count(*)::int as total from grades where written_test_id=$1',[otherExam]).total).toBe(0);
  await page.getByRole('button',{ name:/^Синхронизација/ }).click();
  await m2Screenshot(page,info,'s43-rejected-entry');
  await button(page,'Уклони унос').click();
  await expectOutbox(page,['applied']);
});

test('S21 a first-grade draft can be edited offline and finalized once',async ({ page,context,guard },info) => {
  const data = await teacherSession(context,page,{ gradeLevel:1 });
  await openCard(page,CHILD);
  await button(page,'Описно оцењивање').click();
  await page.getByLabel('Разуме појмове').check();
  await page.getByLabel('Користи предложени текст').selectOption({ label:'Самостално примењује научено.' });
  guard.allow(OFFLINE_NOISE);
  await context.setOffline(true);
  await button(page,'Сачувај нацрт').click();
  await expectOutbox(page,['pending']);
  await expect(page.getByText('Нацрт',{ exact:true })).toBeVisible();
  await scan(page,'S21 descriptive draft');
  await m2Screenshot(page,info,'s21-descriptive-assessment');
  await button(page,'Настави нацрт').click();
  await page.getByRole('textbox',{ name:'Процена',exact:true }).fill('Самостално решава задатке сабирања.');
  await button(page,'Заврши процену').click();
  await expectOutbox(page,['pending','pending']);
  await context.setOffline(false);
  await expectOutbox(page,['applied','applied']);
  const rows = sql('select state,assessment,outcomes from descriptive_assessments where student_id=$1',[data.students[0].id]);
  expect(rows).toEqual([{ state:'final',assessment:'Самостално решава задатке сабирања.',outcomes:['understands'] }]);
  expect(gradesFor(data.students[0].id)).toHaveLength(1);
});

test('S07 correction chain permits re-correction after a wrong correction was deleted',async ({ page,context },info) => {
  const data = await teacherSession(context,page);
  await openCard(page,CHILD);
  await addGrade(page,{ value:3 });
  await expectOutbox(page,['applied']);
  await button(page,'Исправи оцену').click();
  await page.getByLabel('Исправљена оцена').selectOption('4');
  await button(page,'Сачувај исправку').click();
  await expectOutbox(page,['applied','applied']);
  await page.getByRole('listitem').filter({ hasText:'4 · Усмено' }).getByRole('button',{ name:'Избриши оцену',exact:true }).click();
  await page.getByLabel('Разлог').fill('Погрешна исправка');
  await button(page,'Потврди брисање').click();
  await expectOutbox(page,['applied','applied','applied']);
  await button(page,'Исправи оцену').click();
  await page.getByLabel('Исправљена оцена').selectOption('5');
  await button(page,'Сачувај исправку').click();
  await expectOutbox(page,['applied','applied','applied','applied']);
  await expect(page.getByText('Погрешна исправка',{ exact:true })).toBeVisible();
  await scan(page,'S07 correction history');
  await m2Screenshot(page,info,'s07-correction-history');
  expect(gradesFor(data.students[0].id).map(row=>row.value)).toEqual([3,5]);
  await button(page,'Назад').click();
  const mark = one('select id from grades where student_id=$1 and value=5',[data.students[0].id]).id;
  sql("update grades set created_at=now()-interval '31 minutes' where id=$1",[mark]);
  await button(page,CHILD).click();
  await button(page,'Тражи исправку').click();
  await page.getByLabel('Разлог').fill('Потребна накнадна исправка');
  await button(page,'Пошаљи захтев').click();
  await expectOutbox(page,Array(5).fill('applied'));
  expect(one('select status from change_requests where grade_id=$1',[mark]).status).toBe('pending');
  await button(page,'Разредник').click();
  await button(page,'Захтеви за измену').click();
  await expect(page.getByText('Потребна накнадна исправка',{ exact:true })).toBeVisible();
  await m2Screenshot(page,info,'s31-change-request');
});

test('S04 weekly log shows rotating shift, group and absences',async ({ page,context },info) => {
  const data = seedTeacher({ pupils:[['Ђорђе','Џајић'],['Љиљана','Њежић']] });
  const group = randomUUID();
  sqlMany([
    ['update classes set shift=null where id=$1',[data.classId]],
    ['insert into class_groups(id,school_id,class_id,name) values($1,$2,$3,$4)',[group,data.school,data.classId,'Прва група']],
    ['insert into class_group_members(school_id,group_id,student_id) values($1,$2,$3)',[data.school,group,data.students[0].id]],
    ['update teaching_assignments set group_id=$1 where id=$2',[group,data.assignment]],
  ]);
  await authenticator(context,page);
  await staffSignIn(page,data.setup);
  await button(page,'Упиши час').click();
  await expect(page.getByRole('checkbox',{ name:new RegExp(SECOND) })).toHaveCount(0);
  await page.getByRole('combobox',{ name:'Смена *',exact:true }).selectOption('afternoon');
  await page.getByLabel('Наставна јединица *').fill('Сабирање разломака');
  await page.getByRole('checkbox',{ name:new RegExp(CHILD) }).click();
  await button(page,'Сачувај час').click();
  await expectOutbox(page,['applied']);
  await button(page,'Дневник').click();
  await expect(page.getByText('Сабирање разломака',{ exact:true })).toBeVisible();
  await expect(page.getByText(/Прва група · После подне · Одсутно 1/)).toBeVisible();
  expect(one('select monitors from lessons where class_id=$1',[data.classId]).monitors).toEqual([data.students[0].id]);
  await scan(page,'S04 weekly lesson log');
  await m2Screenshot(page,info,'s04-lesson-log');
  await button(page,'Претходна недеља').click();
  await expect(page.getByText('За овај дан нема уписаних часова.')).toBeVisible();
});

test('S08 activity notes sync exactly once and the report counts block periods',async ({ page,context,guard },info)=>{
  const data = await teacherSession(context,page);
  await openCard(page,CHILD);
  await button(page,'Активности').click();
  await page.getByRole('combobox',{ name:'Врста активности' }).selectOption('praise');
  await page.getByRole('textbox',{ name:'Напомена',exact:true }).fill('Помогао је групи да провери решење.');
  guard.allow(OFFLINE_NOISE);
  await context.setOffline(true);
  await button(page,'Сачувај активност').click();
  await expectOutbox(page,['pending']);
  await expect(page.getByText('Помогао је групи да провери решење.',{ exact:true })).toBeVisible();
  await context.setOffline(false);
  await expectOutbox(page,['applied']);
  expect(sql('select kind,note from activities where student_id=$1',[data.students[0].id]))
    .toEqual([{ kind:'praise',note:'Помогао је групи да провери решење.' }]);
  await scan(page,'S08 activities');
  await m2Screenshot(page,info,'s08-activities');
  await button(page,'Разредник').click();
  await button(page,'Упиши час').click();
  await page.getByLabel('Блок час').check();
  await page.getByLabel('Наставна јединица *').fill('Блок час математике');
  await button(page,'Сачувај час').click();
  await expectOutbox(page,['applied','applied']);
  await classScreen(page,'Извештај о часовима');
  const math = page.getByRole('row').filter({ hasText:'Математика' });
  await expect(math.getByRole('cell',{ name:'1',exact:true })).toBeVisible();
  await expect(math.getByRole('cell',{ name:'2',exact:true })).toBeVisible();
  await scan(page,'S11 class report');
  await m2Screenshot(page,info,'s11-class-report');
});
