import { test,expect,origin,parentOrigin,compose,one,sql,seedTeacher,seedGuardian,seedGrade,
  authenticator,parentSignIn,teacherSession,saveLesson,lessonsFor,expectOutbox,today } from './support/qa.mjs';

const CHILD = 'Ђорђе Џајић';

test('TC-01 parent sign-in waits for its session to reach the standby',async ({ page,context }) => {
  const school = seedTeacher();
  const guardian = seedGuardian(school.students[0].id);
  await authenticator(context,page);
  await page.goto(parentOrigin + '/?plane=parent#invite=' + guardian.invite);
  await expect(page.getByRole('heading',{ name:'Прихватите позив' })).toBeVisible();

  const standby = command => compose('exec','-T','pg-standby','psql','-XAt','-U','postgres','-c',command);
  let answered = false;
  page.on('response',response => {
    if (response.url().endsWith('/auth/passkey/verify')) answered = true;
  });
  standby('select pg_wal_replay_pause()');
  try {
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect.poll(() => one('select count(*)::int as total from sessions where user_id=$1',[guardian.parent]).total)
      .toBe(1);
    expect(answered).toBe(false);
  } finally { standby('select pg_wal_replay_resume()'); }
  await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
});

test('TC-02 a school can send another message after 60 deliveries in a burst',async () => {
  const { school } = seedTeacher({ pupils:[] });
  sql('insert into jobs.mail_quota values($1,now()+interval \'1 minute\',60)',[school]);
  const { id } = one(`insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
    values($1::uuid,'qa-burst@example.invalid','login','qa-burst:'||$1::uuid::text) returning id`,[school]);
  await expect.poll(() => one('select sent_at is not null as sent from jobs.mail_outbox where id=$1',[id]).sent)
    .toBe(true);
});

test('TC-04 a calendar date reaches the parent as a date-only value',async ({ page,context }) => {
  const data = seedTeacher();
  const student = data.students[0].id;
  const guardian = seedGuardian(student);
  const date = today();
  seedGrade({ student,classId:data.classId,teacher:data.teacher,date });
  await authenticator(context,page);
  const grades = page.waitForResponse(response => response.url().endsWith('/'+student+'/grades') && response.ok());
  await parentSignIn(page,guardian.invite,CHILD);
  expect((await (await grades).json())[0].graded_on).toBe(date);
});

test('TC-05 Serbian Latin and Cyrillic both load the bundled typeface',async ({ page }) => {
  await page.goto(origin);
  const loaded = await page.evaluate(async () => {
    const font = getComputedStyle(document.body).fontFamily.split(',')[0];
    return Promise.all(['čćš','ЂЉЊ'].map(async sample =>
      (await document.fonts.load('600 16px ' + font,sample)).length));
  });
  expect(loaded.every(count => count > 0)).toBe(true);
});

test('TC-09 a fast device clock can renew an online grant and save a lesson',async ({ page,context,mobile }) => {
  const data = await teacherSession(context,page);
  const date = today();
  await page.clock.setFixedTime(new Date(Date.now()+8*86400000));
  await saveLesson(page,{ topic:'Исправка сата уређаја',date,mobile });
  await expectOutbox(page,['applied']);
  expect(lessonsFor(data.assignment)).toMatchObject([{ date }]);
});
