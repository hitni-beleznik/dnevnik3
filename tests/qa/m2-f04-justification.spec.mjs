// F04 — Parent justifies an absence, the class teacher decides (S19 → S12).
// Case IDs match the QA test plan. The happy path with an encrypted health reason and an
// offline decision is `F04 parent health detail …` in m2-leadership.spec.mjs (F04-H1, F04-E9).
import { test,expect,seedTeacher,seedLesson,seedGuardian,authenticator,parentSignIn,teacherSession,saveLesson,expectOutbox,
  sql,one,healthKey,compose,scan,expectNoSideScroll,status,tabTo } from './support/qa.mjs';
import { apiSession,call,push,applied,scopeOf,assignColleague,guardianSession,parentGet,proposeAll,today } from './support/m2.mjs';

const CHILD = 'Ђорђе Џајић';
const button = (page,name) => page.getByRole('button',{ name,exact:true });

/** A class with one lesson today where the first pupil is absent. */
function absentToday(options) {
  const data = seedTeacher(options);
  const lesson = seedLesson({ assignment:data.assignment,classId:data.classId,teacher:data.teacher,absent:[data.students[0].id] });
  const absence = one('select id from absences where lesson_id=$1',[lesson]).id;
  return { ...data,lesson,absence,child:data.students[0].id };
}
const request = (data,extra) => ({ school:data.school,year:'60000000-0000-4000-8000-000000000003',absence:data.absence,...extra });
const absenceStatus = id => one('select status::text from absences where id=$1',[id]).status;
const requests = id => sql('select status,reason,key_id is not null as sealed from justification_requests where absence_id=$1 order by created_at',[id]);

test.describe('F04 parent justifies an absence',() => {
  test('F04-H2 the class teacher decides an absence without a parent request',async ({ request:http }) => {
    const data = absentToday();
    const teacher = apiSession(data.teacher);
    await applied(http,teacher,scopeOf(data),{ type:'absence_decision',absence:data.absence,decision:'unjustified' });
    expect(absenceStatus(data.absence)).toBe('unjustified');
    const parent = guardianSession(data.child);
    const seen = await parentGet(http,parent,'/children/' + data.child + '/absences',result => result.body?.[0]?.status === 'unjustified');
    expect(seen.body.map(row => row.status)).toEqual(['unjustified']);
  });

  test('F04-H3 a request with a plain reason is approved and both records change together',async ({ request:http }) => {
    const data = absentToday();
    const parent = guardianSession(data.child);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'family' }))).status).toBe(200);
    const teacher = apiSession(data.teacher);
    const queue = await call(http,teacher,'GET','/classes/' + data.classId + '/absence-queue');
    expect(queue.body).toMatchObject([{ id:data.absence,status:'unresolved',reason:'family',key_id:null }]);
    expect(Object.keys(queue.body[0]),'the queue never carries ciphertext').not.toContain('health_reason_ciphertext');
    await applied(http,teacher,scopeOf(data),{ type:'absence_decision',absence:data.absence,request:queue.body[0].request_id,decision:'justified' });
    expect(absenceStatus(data.absence)).toBe('justified');
    expect(requests(data.absence)).toEqual([{ status:'approved',reason:'family',sealed:false }]);
  });

  test('F04-E1 an empty request is refused',async ({ request:http }) => {
    const data = absentToday();
    const parent = guardianSession(data.child);
    expect((await call(http,parent,'POST','/justifications',request(data,{}))).status).toBe(400);
    expect((await call(http,parent,'POST','/justifications',request(data,{ healthDetail:'   ' }))).status).toBe(400);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'bolest' }))).status).toBe(400);
    expect(requests(data.absence)).toEqual([]);
  });

  test('F04-E2 a 2000-character health reason is accepted and a far longer one is refused cleanly',async ({ request:http }) => {
    const data = absentToday();
    healthKey(data);
    const parent = guardianSession(data.child);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'medical',healthDetail:'ж'.repeat(8193) }))).status).toBe(400);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'medical',healthDetail:'ж'.repeat(2000) }))).status).toBe(200);
    expect(requests(data.absence)).toEqual([{ status:'pending',reason:'medical',sealed:true }]);
  });

  test('F04-E2b the API accepts every health reason its own schema allows (8192 UTF-8 bytes) [BUG-035]',async ({ request:http }) => {
    const data = absentToday();
    healthKey(data);
    const parent = guardianSession(data.child);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'medical',healthDetail:'ж'.repeat(4097) }))).status).toBe(400);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'medical',healthDetail:'ж'.repeat(4096) }))).status).toBe(200);
  });

  test('F04-E3 Cyrillic, Latin diacritics and emoji survive encryption; only ciphertext is stored and nothing reaches the logs',async ({ request:http }) => {
    const data = absentToday();
    const key = healthKey(data);
    const parent = guardianSession(data.child);
    const marker = 'ЗдравственаОзнака' + data.absence.slice(0,8);
    const detail = marker + ' Đorđe је имао температуру 38,5 °C 🤒 — „ангина”, đžčćš.';
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'medical',healthDetail:detail }))).status).toBe(200);
    const teacher = apiSession(data.teacher);
    const [row] = (await call(http,teacher,'GET','/classes/' + data.classId + '/absence-queue')).body;
    expect(row.key_id).toBe(key);
    const opened = await call(http,teacher,'GET','/justifications/' + row.school_year_id + '/' + row.request_id + '/health/' + row.key_id);
    expect(opened.body).toEqual({ detail });
    expect(opened.headers['cache-control']).toBe('no-store');
    const hex = Buffer.from(marker,'utf8').toString('hex');
    expect(one(`select
      (select count(*)::int from justification_requests where position($1 in encode(health_reason_ciphertext,'hex'))>0) as in_request,
      (select count(*)::int from audit_log where payload::text like '%'||$2||'%') as in_audit,
      (select count(*)::int from sync_envelopes where payload::text like '%'||$2||'%') as in_sync`,[hex,marker]))
      .toEqual({ in_request:0,in_audit:0,in_sync:0 });
    expect(compose('logs','--no-color','api-parent','api-staff','pg-primary','pgbouncer','worker'),'no service log carries the health reason').not.toContain(marker);
  });

  test('F04-E4 the same absence cannot collect two pending requests (two tabs, double submit)',async ({ request:http }) => {
    const data = absentToday();
    const parent = guardianSession(data.child);
    const [first,second] = await Promise.all([1,2].map(() => call(http,parent,'POST','/justifications',request(data,{ reason:'family' }))));
    expect([first.status,second.status].sort(),'one request is stored, the repeat is refused').toEqual([200,409]);
    expect(requests(data.absence)).toHaveLength(1);
  });

  test('F04-E10 a revoked parent session cannot send a justification',async ({ request:http }) => {
    const data = absentToday();
    const parent = guardianSession(data.child);
    sql('update sessions set revoked_at=now() where id=$1',[parent.session]);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'family' }))).status).toBe(401);
    expect(requests(data.absence)).toEqual([]);
  });

  test('F04-E11 another family cannot justify or read this child’s absence',async ({ request:http }) => {
    const data = absentToday();
    const stranger = guardianSession(data.students[1].id,{ name:['Ненад','Туђић'] });
    const refused = await call(http,stranger,'POST','/justifications',request(data,{ reason:'family' }));
    expect(refused.status).toBe(403);
    expect((await parentGet(http,stranger,'/children/' + data.child + '/justifications',result => result.status !== 401)).status).toBe(404);
    expect((await call(http,stranger,'GET','/children/' + data.child + '/absences')).status).toBe(404);
    expect(requests(data.absence)).toEqual([]);
  });

  test('F04-E12 an absence from the last school day before today is still open for a request (date boundary)',async ({ request:http }) => {
    const data = seedTeacher();
    const lesson = seedLesson({ assignment:data.assignment,classId:data.classId,teacher:data.teacher,date:null,absent:[data.students[0].id] });
    sql("update lessons set lesson_date=current_date-1 where id=$1",[lesson]);
    const absence = one('select id from absences where lesson_id=$1',[lesson]).id;
    const parent = guardianSession(data.students[0].id);
    expect((await call(http,parent,'POST','/justifications',{ school:data.school,year:'60000000-0000-4000-8000-000000000003',absence,reason:'other' })).status).toBe(200);
  });

  test('F04-N1 only the class teacher decides: subject teacher, director and another class teacher are refused',async ({ request:http }) => {
    const data = absentToday();
    assignColleague(data);
    const other = seedTeacher({ place:data });
    const actors = { colleague:apiSession(data.colleague),director:apiSession(data.director),otherClassTeacher:apiSession(other.teacher) };
    for (const [name,who] of Object.entries(actors)) {
      const result = await push(http,who,scopeOf(data),{ type:'absence_decision',absence:data.absence,decision:'justified' });
      expect({ name,status:result.status }).toEqual({ name,status:'rejected' });
    }
    expect(absenceStatus(data.absence)).toBe('unresolved');
    expect((await call(http,actors.colleague,'GET','/classes/' + data.classId + '/absence-queue')).status).toBe(403);
    expect((await call(http,actors.director,'GET','/classes/' + data.classId + '/absence-queue')).status).toBe(403);
    expect((await call(http,actors.otherClassTeacher,'GET','/classes/' + data.classId + '/absence-queue')).status).toBe(404);
  });

  test('F04-N2 only the confirmed class teacher can open the health reason',async ({ request:http }) => {
    const data = absentToday();
    const key = healthKey(data);
    assignColleague(data);
    const parent = guardianSession(data.child);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'medical',healthDetail:'Синтетичка напомена.' }))).status).toBe(200);
    const id = one('select id from justification_requests where absence_id=$1',[data.absence]).id;
    const path = '/justifications/60000000-0000-4000-8000-000000000003/' + id + '/health/' + key;
    for (const user of [data.colleague,data.director,data.coordinator]) {
      expect((await call(http,apiSession(user),'GET',path)).status).toBe(404);
    }
    expect((await call(http,parent,'GET',path)).status,'the parent plane has no such route').toBe(404);
    expect((await call(http,apiSession(data.teacher),'GET',path)).status).toBe(200);
    // The director's confirmation is tied to the person: a new class teacher starts without it.
    sql('delete from app.class_health_confirmations where class_id=$1',[data.classId]);
    expect((await call(http,apiSession(data.teacher),'GET',path)).status).toBe(404);
  });

  test('F04-N3 a decision is final: it cannot be repeated or flipped',async ({ request:http }) => {
    const data = absentToday();
    const teacher = apiSession(data.teacher);
    await applied(http,teacher,scopeOf(data),{ type:'absence_decision',absence:data.absence,decision:'justified' });
    for (const decision of ['unjustified','justified']) {
      expect((await push(http,teacher,scopeOf(data),{ type:'absence_decision',absence:data.absence,decision })).status).toBe('rejected');
    }
    expect(absenceStatus(data.absence)).toBe('justified');
    const parent = guardianSession(data.child);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'family' }))).status,'a decided absence takes no new request').toBe(403);
  });

  test('F04-N4 a removed absence takes neither a request nor a decision',async ({ request:http }) => {
    const data = absentToday();
    sql('update absences set deleted_at=now(),deleted_by=$2 where id=$1',[data.absence,data.teacher]);
    const parent = guardianSession(data.child);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'family' }))).status).toBe(403);
    expect((await push(http,apiSession(data.teacher),scopeOf(data),{ type:'absence_decision',absence:data.absence,decision:'justified' })).status).toBe('rejected');
  });

  test('F04-N5 the term cannot close over an unresolved absence, and after the close a decision is refused',async ({ request:http }) => {
    const data = absentToday({ pupils:[['Ђорђе','Џајић'],['Љиљана','Њежић']] });
    const teacher = apiSession(data.teacher);
    const proposals = await proposeAll(http,teacher,data);
    const council = await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    const close = { type:'council_close',council,minutes:'Записник са седнице.',finals:proposals.map(id => ({ proposal_id:id,value:4 })),
      behaviour:data.students.map(pupil => ({ student_id:pupil.id,value:5 })) };
    expect((await push(http,teacher,scopeOf(data),close)).status,'unresolved absence blocks the close').toBe('rejected');
    // Once the absence is decided the term closes; the decision stands and cannot change afterwards.
    await applied(http,teacher,scopeOf(data),{ type:'absence_decision',absence:data.absence,decision:'unjustified' });
    await applied(http,teacher,scopeOf(data),close);
    expect((await push(http,teacher,scopeOf(data),{ type:'absence_decision',absence:data.absence,decision:'justified' })).status).toBe('rejected');
    expect(absenceStatus(data.absence)).toBe('unjustified');
  });

  test('F04-E16 a direct decision also closes the parent’s pending request [BUG-034]',async ({ request:http }) => {
    const data = absentToday();
    const parent = guardianSession(data.child);
    expect((await call(http,parent,'POST','/justifications',request(data,{ reason:'family' }))).status).toBe(200);
    // The operation format lets the class teacher decide the absence itself, without naming the request.
    await applied(http,apiSession(data.teacher),scopeOf(data),{ type:'absence_decision',absence:data.absence,decision:'justified' });
    expect(absenceStatus(data.absence)).toBe('justified');
    expect(requests(data.absence).map(row => row.status),'no request stays pending for a decided absence').toEqual(['approved']);
  });

  test('F04-E6 E7 Back and refresh in the middle of the parent form send nothing',async ({ page,context }) => {
    const data = absentToday();
    const invite = seedGuardian(data.child);
    await authenticator(context,page);
    await parentSignIn(page,invite.invite,CHILD);
    await button(page,'Образложења изостанака').click();
    await button(page,'Пошаљи оправдање').click();
    await page.getByLabel('Разлог изостанка').selectOption('medical');
    await page.getByLabel('Здравствено образложење',{ exact:true }).fill('Недовршен текст.');
    await page.goBack();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    await button(page,'Образложења изостанака').click();
    await button(page,'Пошаљи оправдање').click();
    await page.reload();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    expect(requests(data.absence)).toEqual([]);
  });

  test('F04-E8 slow network: one tap sends one request and the button waits',async ({ page,context }) => {
    const data = absentToday();
    const invite = seedGuardian(data.child);
    await authenticator(context,page);
    await parentSignIn(page,invite.invite,CHILD);
    await button(page,'Образложења изостанака').click();
    await button(page,'Пошаљи оправдање').click();
    await page.route('**/papi/v1/justifications',async route => { await new Promise(resolve => setTimeout(resolve,1500)); await route.continue(); });
    const send = button(page,'Пошаљи образложење');
    await send.click();
    await expect(send).toBeDisabled();
    await expect(page.getByText('Образложење је послато разредном старешини.')).toBeVisible();
    await expect(page.getByText('Послато на проверу')).toBeVisible();
    expect(requests(data.absence)).toHaveLength(1);
  });

  test('F04-E13 E14 E15 the parent form works at 320 px, by keyboard and passes axe',async ({ page,context,mobile }) => {
    const data = absentToday();
    const invite = seedGuardian(data.child);
    if (mobile) await page.setViewportSize({ width:320,height:640 });
    await authenticator(context,page);
    await parentSignIn(page,invite.invite,CHILD);
    await button(page,'Образложења изостанака').click();
    const open = button(page,'Пошаљи оправдање');
    await tabTo(page,open);
    await page.keyboard.press('Enter');
    const reason = page.getByLabel('Разлог изостанка');
    await tabTo(page,reason);
    await reason.selectOption('school_activity');
    await scan(page,'S19 justification form');
    await expectNoSideScroll(page);
    await tabTo(page,button(page,'Пошаљи образложење'));
    await page.keyboard.press('Enter');
    await expect(page.getByText('Послато на проверу')).toBeVisible();
    expect(requests(data.absence)).toEqual([{ status:'pending',reason:'school_activity',sealed:false }]);
  });

  test('F04-E17 without a school key the parent is told plainly and nothing is stored',async ({ page,context,guard }) => {
    const data = absentToday();
    const invite = seedGuardian(data.child);
    await authenticator(context,page);
    await parentSignIn(page,invite.invite,CHILD);
    await button(page,'Образложења изостанака').click();
    await button(page,'Пошаљи оправдање').click();
    await page.getByLabel('Разлог изостанка').selectOption('medical');
    await page.getByLabel('Здравствено образложење',{ exact:true }).fill('Синтетичка напомена.');
    guard.allow(status(409));
    await button(page,'Пошаљи образложење').click();
    await expect(page.getByText('Школа још нема кључ за заштиту здравственог образложења. Обратите се разредном старешини.')).toBeVisible();
    expect(requests(data.absence)).toEqual([]);
  });

  test('F04-E18 the class teacher without the director’s confirmation gets a calm message instead of the health text',async ({ page,context,guard }) => {
    const data = await teacherSession(context,page,{ pupils:[['Ђорђе','Џајић']] });
    await saveLesson(page,{ topic:'Први час',period:1,absent:[CHILD] });
    await expectOutbox(page,['applied']);
    const key = healthKey(data);
    const absence = one('select a.id from absences a where a.student_id=$1',[data.students[0].id]).id;
    const parent = guardianSession(data.students[0].id);
    const sent = await call(page.request,parent,'POST','/justifications',{ school:data.school,year:'60000000-0000-4000-8000-000000000003',absence,reason:'medical',healthDetail:'Синтетичка напомена.' });
    expect(sent.status).toBe(200);
    sql('delete from app.class_health_confirmations where class_id=$1',[data.classId]);
    await page.getByText('Одељење и предмет',{ exact:true }).click();
    await button(page,'Правдање изостанака').click();
    guard.allow(status(404));
    await button(page,'Прикажи здравствено образложење').click();
    await expect(page.getByText('Здравствено образложење тренутно није доступно.')).toBeVisible();
    await expect(page.getByText('Синтетичка напомена.')).toHaveCount(0);
    expect(key).toBeTruthy();
  });
});
