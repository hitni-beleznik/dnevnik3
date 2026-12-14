// F17 — Working through an outage: the server or the network is down, entries queue on the device
// (signed), and sync exactly once when the connection returns (S43).
import { test,expect,origin,OFFLINE_NOISE,status,seedTeacher,makeSession,seedLesson,teacherSession,authenticator,staffSignIn,openLesson,openCard,openSync,saveLesson,addGrade,
  expectOutbox,outbox,storedAccount,lessonsFor,gradesFor,sql,one,today,shiftDate,scan,expectNoSideScroll,tabTo,auditOk,stopStaffApi,startStaffApi } from './support/qa.mjs';

const PUPIL = 'Ђорђе Џајић';
const OUTAGE = [status(503),/5xx: 503/,OFFLINE_NOISE];
const checked = assignment => one(`select count(*)::int as total from app.checked_signatures c join sync_envelopes s using(school_year_id,op_id)
  where s.payload->>'assignment'=$1`,[assignment]).total;

test.describe('F17 outage',() => {
  test.afterEach(() => { startStaffApi(); });

  test('F17-H1 with the server stopped the teacher keeps working; everything syncs once when it is back',async ({ page,context,mobile,guard,shot }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    stopStaffApi();
    await expect(page.getByRole('status').filter({ hasText:'Сервер тренутно не ради. Ви можете да наставите, све се чува на уређају.' })).toBeVisible({ timeout:30000 });
    await shot(page,'f17-h1-server-down');
    await saveLesson(page,{ topic:'Час током прекида',absent:['Џајић','Њежић'],mobile });
    await openCard(page,PUPIL);
    await addGrade(page,{ value:4 });
    await page.getByRole('button',{ name:'Назад' }).click();
    await page.getByRole('button',{ name:'Назад' }).click();
    await openSync(page);
    await expect(page.getByText('Чека слање',{ exact:true })).toHaveCount(2);
    await scan(page,'S43 sync with a queue');
    await shot(page,'f17-h1-queued');
    expect(lessonsFor(data.assignment)).toEqual([]);
    startStaffApi();
    await expect(page.getByText('Послато',{ exact:true })).toHaveCount(3,{ timeout:30000 });
    await shot(page,'f17-h1-synced');
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Час током прекида',absences:2 }]);
    expect(gradesFor(data.students[0].id)).toMatchObject([{ value:4 }]);
    await expect.poll(() => checked(data.assignment),{ timeout:30000 }).toBe(2);
    await expect.poll(() => auditOk(data.school)).toBe(true);
    await page.getByRole('button',{ name:'Назад' }).click();
    await expect(page.getByText('Сервер тренутно не ради.',{ exact:false })).toHaveCount(0);
  });

  test('F17-H2 the app opens without a network, from the device, with the class and the pupils',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    await context.setOffline(true);
    await page.reload({ waitUntil:'domcontentloaded' });
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await expect(page.getByRole('heading',{ name:data.label })).toBeVisible();
    await openLesson(page);
    await expect(page.getByRole('checkbox',{ name:/Ћирић/ })).toBeVisible();
    await expect(page.getByText('Одсутно: 0 / 8')).toBeVisible();
    await page.getByLabel('Наставна јединица *').fill('Отворено без мреже');
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    await expectOutbox(page,['pending']);
    await context.setOffline(false);
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)).toHaveLength(1);
  });

  test('F17-E1 an outage with no entries leaves nothing behind',async ({ page,context,guard }) => {
    guard.allow(...OUTAGE);
    await teacherSession(context,page);
    await context.setOffline(true);
    await expect(page.getByRole('status').first()).toBeVisible();
    await openSync(page);
    await expect(page.getByText('Нема уноса за синхронизацију.')).toBeVisible();
    await context.setOffline(false);
    await page.getByRole('button',{ name:'Понови' }).click();
    await page.getByRole('button',{ name:'Назад' }).click();
    await expect(page.getByRole('status')).toHaveCount(0,{ timeout:20000 });
    expect(await outbox(page)).toEqual([]);
  });

  test('F17-E2 thirty entries queued offline are all sent, in order, once',async ({ page,context,guard }) => {
    test.setTimeout(180000);
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    await openCard(page,PUPIL);
    await context.setOffline(true);
    for (let index = 0;index < 30;index++) await addGrade(page,{ value:index%5+1,note:'Унос ' + (index+1) });
    expect((await outbox(page)).map(op => op.status)).toEqual(Array(30).fill('pending'));
    await context.setOffline(false);
    await expectOutbox(page,Array(30).fill('applied'),60000);
    const stored = gradesFor(data.students[0].id);
    expect(stored).toHaveLength(30);
    expect(stored.map(grade => grade.note)).toEqual(Array.from({ length:30 },(_,index) => 'Унос ' + (index+1)));
  });

  test('F17-E3 text typed offline with emoji and both scripts arrives unchanged',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    const topic = 'Прекид 🌩️: ćirilica/ћирилица, Đ đ Џ џ, «наводници», tab→space';
    await context.setOffline(true);
    await saveLesson(page,{ topic,mobile });
    await context.setOffline(false);
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)[0].topic).toBe(topic);
  });

  test('F17-E4 two tabs queue entries offline without clashing',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    const second = await context.newPage();
    await second.goto(origin + '/');
    await expect(second.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Језичак А, први час',period:1,mobile });
    await saveLesson(second,{ topic:'Језичак Б, други час',period:2,mobile });
    await saveLesson(page,{ topic:'Језичак А, трећи час',period:3,mobile });
    expect((await outbox(second)).map(op => op.seq)).toEqual([1,2,3]);
    await context.setOffline(false);
    await expectOutbox(page,['applied','applied','applied']);
    expect(lessonsFor(data.assignment).map(lesson => lesson.period_no).sort()).toEqual([1,2,3]);
  });

  test('F17-E5 pressing „Понови” repeatedly during the outage sends nothing twice',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    stopStaffApi();
    await saveLesson(page,{ topic:'Понављање слања',absent:['Белић'],mobile });
    await openSync(page);
    for (let press = 0;press < 4;press++) await page.getByRole('button',{ name:'Понови' }).click();
    await expect(page.getByText('Чека слање',{ exact:true })).toHaveCount(1);
    startStaffApi();
    await page.getByRole('button',{ name:'Понови' }).dblclick();
    await expectOutbox(page,['applied'],30000);
    expect(lessonsFor(data.assignment)).toMatchObject([{ absences:1 }]);
    expect(one('select count(*)::int as total from sync_envelopes where payload->>$1=$2',['assignment',data.assignment]).total).toBe(1);
  });

  test('F17-E7 refresh while offline keeps the queue',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Ред чекања преживљава освежавање',mobile });
    await page.reload({ waitUntil:'domcontentloaded' });
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await openSync(page);
    await expect(page.getByText('Ред чекања преживљава освежавање')).toBeVisible();
    await expect(page.getByText('Чека слање',{ exact:true })).toHaveCount(1);
    await context.setOffline(false);
    await expectOutbox(page,['applied']);
    expect(lessonsFor(data.assignment)).toHaveLength(1);
  });

  test('F17-E8 a reply lost on a bad line does not create a duplicate',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE,/ERR_/);
    const data = await teacherSession(context,page);
    let dropped = 0;
    await context.route('**/api/v1/sync/push',async route => {
      if (dropped++ < 2) {
        await route.fetch().catch(() => {}); // the server receives and applies the entry
        await route.abort('connectionreset');  // but the answer never reaches the device
      } else await route.continue();
    });
    await saveLesson(page,{ topic:'Одговор изгубљен на вези',absent:['Ерић'],mobile });
    await expectOutbox(page,['applied'],40000);
    expect(dropped).toBeGreaterThanOrEqual(3);
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Одговор изгубљен на вези',absences:1 }]);
  });

  test('F17-E10 the session runs out during the outage: entries wait for the next sign-in',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE,status(401));
    const data = await teacherSession(context,page);
    const account = await storedAccount(page);
    stopStaffApi();
    await saveLesson(page,{ topic:'Пријава истекла током прекида',mobile });
    sql('update sessions set revoked_at=now() where id=$1',[account.session]);
    startStaffApi();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:30000 });
    await expect(page.getByRole('status')).toContainText('Пријавите се поново да бисте послали сачуване уносе.');
    expect(lessonsFor(data.assignment)).toEqual([]);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expectOutbox(page,['applied'],30000);
    expect(lessonsFor(data.assignment)).toHaveLength(1);
  });

  test('F17-E11 teachers share a browser profile with separate signing keys, data and outboxes',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE,status(401));
    const first = seedTeacher();
    const { cdp,authenticatorId } = await authenticator(context,page);
    await staffSignIn(page,first.setup);
    const firstAccount = await storedAccount(page);
    const { credentials:[firstCredential] } = await cdp.send('WebAuthn.getCredentials',{ authenticatorId });
    await context.route('**/api/v1/sync/push',route => route.abort());
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Ред чекања прве наставнице',mobile });
    await context.setOffline(false);
    const olderTab = await context.newPage();
    await olderTab.goto(origin);
    await expect(olderTab.getByRole('heading',{ name:first.label })).toBeVisible();

    const second = seedTeacher({ place:first });
    await staffSignIn(page,second.setup);
    const secondAccount = await storedAccount(page);
    expect(secondAccount.device).not.toBe(firstAccount.device);
    await expect(page.getByRole('heading',{ name:second.label })).toBeVisible();
    await expect(page.getByRole('heading',{ name:first.label })).toHaveCount(0);
    await expect(olderTab.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await openSync(page);
    await expect(page.getByText('Нема уноса за синхронизацију.')).toBeVisible();
    expect((await outbox(page)).map(op => [op.device,op.status])).toEqual([[firstAccount.device,'pending']]);
    expect(lessonsFor(first.assignment)).toEqual([]);

    await page.getByRole('button',{ name:'Безбедност' }).click();
    await page.getByRole('button',{ name:'Одјави се' }).click();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    const { credentials } = await cdp.send('WebAuthn.getCredentials',{ authenticatorId });
    const secondCredential = credentials.find(credential => credential.credentialId !== firstCredential.credentialId);
    await cdp.send('WebAuthn.removeCredential',{ authenticatorId,credentialId:secondCredential.credentialId });
    await context.unroute('**/api/v1/sync/push');
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('heading',{ name:first.label })).toBeVisible();
    expect((await storedAccount(page)).device).toBe(firstAccount.device);
    await expectOutbox(page,['applied']);
    expect(lessonsFor(first.assignment)).toMatchObject([{ topic:'Ред чекања прве наставнице' }]);
    expect(lessonsFor(second.assignment)).toEqual([]);
  });

  test('F17-E12 offline work is allowed for seven days; a lesson keeps the date it was given',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    await context.setOffline(true);
    const yesterday = shiftDate(today(),-1);
    await saveLesson(page,{ topic:'Јучерашњи час унет данас',date:yesterday,mobile });
    await page.clock.setFixedTime(new Date(Date.now() + 6*86400000));
    await saveLesson(page,{ topic:'Шести дан без мреже',period:2,date:yesterday,mobile });
    expect((await outbox(page)).map(op => op.status)).toEqual(['pending','pending']);
    await page.clock.setFixedTime(new Date(Date.now() + 8*86400000));
    await openLesson(page);
    await page.getByLabel('Час *',{ exact:true }).fill('3');
    await page.getByLabel('Наставна јединица *').fill('Осми дан без мреже');
    await page.getByRole('button',{ name:'Сачувај час' }).click();
    await expect(page.getByRole('status').filter({ hasText:'Истекла је дозвола за рад без интернета. Пријавите се кад се веза врати.' })).toBeVisible();
    await expect(page.getByLabel('Наставна јединица *'),'the typed lesson stays in the form').toHaveValue('Осми дан без мреже');
    expect(await outbox(page)).toHaveLength(2);
    await page.clock.setFixedTime(new Date());
    await context.setOffline(false);
    await expectOutbox(page,['applied','applied'],30000);
    expect(lessonsFor(data.assignment).map(lesson => lesson.date).sort()).toEqual([yesterday,yesterday]);
  });

  test('F17-E13 the sync screen fits a 320 px wide phone',async ({ page,context,mobile,guard,shot }) => {
    guard.allow(...OUTAGE);
    await teacherSession(context,page);
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Веома дугачак назив наставне јединице који мора да стане на најужи телефон без померања у страну '.repeat(2).trim(),mobile });
    await page.setViewportSize({ width:320,height:640 });
    await expectNoSideScroll(page);
    await openSync(page);
    await expectNoSideScroll(page);
    await shot(page,'f17-e13-sync-320');
    await context.setOffline(false);
    await expectOutbox(page,['applied']);
  });

  test('F17-E14 the sync screen with the keyboard only',async ({ page,context,guard }) => {
    guard.allow(...OUTAGE);
    await teacherSession(context,page);
    await tabTo(page,page.getByRole('button',{ name:/^Синхронизација/ }));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{ name:'Синхронизација' })).toBeVisible();
    await tabTo(page,page.getByRole('button',{ name:'Понови' }));
    await page.keyboard.press('Enter');
    await tabTo(page,page.getByRole('button',{ name:'Назад' }),{ back:true });
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  });

  test('F17-E15 the outage notice and the queue are announced to a screen reader',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE);
    await teacherSession(context,page);
    await context.setOffline(true);
    await expect(page.getByRole('status').first()).toBeVisible();
    await scan(page,'S02 home, offline');
    await saveLesson(page,{ topic:'Час у реду чекања',mobile });
    await openSync(page);
    await expect(page.getByRole('heading',{ level:2,name:'Уноси са овог уређаја' })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText:'Час у реду чекања' })).toContainText('Чека слање');
    await scan(page,'S43 sync, offline');
    await page.emulateMedia({ colorScheme:'dark' });
    await scan(page,'S43 sync, offline, dark');
    await context.setOffline(false);
    await expectOutbox(page,['applied']);
  });

  test('F17-E15b the offline notice does not claim "saved" before anything was saved [BUG-016]',async ({ page,context,guard }) => {
    guard.allow(...OUTAGE);
    await teacherSession(context,page);
    await context.setOffline(true);
    await expect(page.getByRole('status').first()).toBeVisible();
    expect(await outbox(page)).toEqual([]);
    await expect(page.getByRole('status').filter({ hasText:'Сачувано на уређају.' }),'nothing has been saved yet').toHaveCount(0,{ timeout:3000 });
  });

  test('F17-N1 a queue cannot be replayed under another account',async ({ page,context,mobile,request,guard }) => {
    guard.allow(...OUTAGE,status(401),status(403),status(409));
    const data = await teacherSession(context,page);
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Туђи ред чекања',mobile });
    const queued = (await page.evaluate(async () => {
      const db = await new Promise((ok,fail) => { const open = indexedDB.open('dnevnik-register-v1'); open.onsuccess = () => ok(open.result); open.onerror = () => fail(open.error); });
      return new Promise((ok,fail) => { const read = db.transaction('outbox').objectStore('outbox').getAll(); read.onsuccess = () => ok(read.result); read.onerror = () => fail(read.error); });
    })).map(({ id,school,year,device,seq,time,payload,signature }) => ({ id,school,year,device,seq,time,payload,signature }));
    const colleague = makeSession(seedTeacher({ place:data }).teacher,'staff');
    const replay = await request.post(origin + '/api/v1/sync/push',{ headers:{ origin,cookie:colleague.cookie },data:{ operations:queued } });
    expect([401,403,409]).toContain(replay.status());
    const anonymous = await request.post(origin + '/api/v1/sync/push',{ headers:{ origin },data:{ operations:queued } });
    expect(anonymous.status()).toBe(401);
    expect(lessonsFor(data.assignment)).toEqual([]);
    await context.setOffline(false);
    await expectOutbox(page,['applied']);
  });

  test('F17-N2 a device revoked during the outage cannot deliver its queue; the entries stay on it',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE,status(401));
    const data = await teacherSession(context,page);
    const account = await storedAccount(page);
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Ред чекања на опозваном уређају',mobile });
    sql('update devices set revoked_at=now() where id=$1',[account.device]);
    await context.setOffline(false);
    await expect(page.getByRole('status').filter({ hasText:'Потпис уноса није прихваћен. Уноси су и даље сачувани на уређају.' })).toBeVisible({ timeout:20000 });
    expect((await outbox(page)).map(op => op.status)).toEqual(['pending']);
    expect(lessonsFor(data.assignment)).toEqual([]);
  });

  test('F17-N3 a slot taken by a colleague during the outage becomes a visible conflict, not an overwrite',async ({ page,context,mobile,guard,shot }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    await context.setOffline(true);
    await saveLesson(page,{ topic:'Мој час у спорном термину',period:5,absent:['Џајић'],mobile });
    const colleague = seedTeacher({ place:data,pupils:[] });
    sql('insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) values(gen_random_uuid(),$1,$2,$3,$4)',
      [data.school,data.classId,data.serbian,colleague.teacher]);
    const taken = one('select id from teaching_assignments where class_id=$1 and teacher_id=$2',[data.classId,colleague.teacher]).id;
    sql(`insert into lessons(id,school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic)
      select gen_random_uuid(),c.school_year_id,$1,$2,$3,$4,current_date,5,'morning','Час колегинице' from classes c where c.id=$3`,
      [data.school,taken,data.classId,colleague.teacher]);
    await context.setOffline(false);
    await expectOutbox(page,['conflict']);
    await openSync(page);
    await expect(page.getByText('Сукоб',{ exact:true })).toHaveCount(2);
    await expect(page.getByText('Овај час је већ уписан. Погледајте шта да задржите.',{ exact:false })).toBeVisible();
    await shot(page,'f17-n3-conflict');
    const stored = sql('select topic from lessons where class_id=$1 and deleted_at is null',[data.classId]);
    expect(stored).toEqual([{ topic:'Час колегинице' }]);
  });

  test('F17-N4 a lesson deleted on the server while the device was offline is not brought back by sync',async ({ page,context,mobile,guard }) => {
    guard.allow(...OUTAGE);
    const data = await teacherSession(context,page);
    await saveLesson(page,{ topic:'Час који ће бити обрисан',period:1,mobile });
    await expectOutbox(page,['applied']);
    await context.setOffline(true);
    sql('update lessons set deleted_at=now(),deleted_by=$2 where assignment_id=$1',[data.assignment,data.director]);
    await context.setOffline(false);
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await page.waitForTimeout(5000);
    expect(lessonsFor(data.assignment)).toEqual([]);
    expect(one('select count(*)::int as total from lessons where assignment_id=$1',[data.assignment]).total).toBe(1);
  });
});
