// S21 descriptive assessment (first grade), S39 messages with quiet hours, S40 homework.
// Case IDs match the QA test plan. UI happy paths by the author: `S21 a first-grade draft …`
// (m2-register.spec.mjs), `S39 conversations reach only …` and `a learner can see assigned work …`
// (m2-account.spec.mjs), and the homework part of `F05 warns before the deadline …`.
import { test,expect,seedTeacher,teacherSession,seedGuardian,authenticator,parentSignIn,openCard,expectOutbox,sql,one,sqlMany,scan,
  expectNoSideScroll,OFFLINE_NOISE,tabTo,gradesFor,status } from './support/qa.mjs';
import { apiSession,call,push,applied,scopeOf,assignColleague,guardianSession,parentGet,proposeAll,termOf,today,shiftDate } from './support/m2.mjs';
import { randomUUID } from 'node:crypto';

const CHILD = 'Ђорђе Џајић';
const TWO = [['Ђорђе','Џајић'],['Љиљана','Њежић']];
const button = (page,name) => page.getByRole('button',{ name,exact:true });
async function classScreen(page,title) {
  await page.getByText('Одељење и предмет',{ exact:true }).click();
  await button(page,title).click();
  await expect(page.getByRole('heading',{ name:title })).toBeVisible();
}

test.describe('S21 descriptive assessment in the first grade',() => {
  const note = (data,extra = {}) => ({ type:'descriptive',assignment:data.assignment,student:data.students[0].id,date:today(),term:1,
    state:'final',note:'Самостално чита кратке реченице.',outcomes:['understands','applies'],...extra });
  const records = student => sql('select state,assessment,outcomes from descriptive_assessments where student_id=$1 order by created_at',[student]);

  test('S21-H2 a finished assessment reaches the family as a descriptive grade; a draft reaches nobody else',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO,gradeLevel:1 });
    const other = assignColleague(data);
    const teacher = apiSession(data.teacher);
    const colleague = apiSession(data.colleague);
    const pupil = data.students[0].id;
    const parent = guardianSession(pupil);
    await applied(http,colleague,scopeOf(data),{ ...note(data),assignment:other,state:'draft',note:'Нацрт колегинице.' });
    await applied(http,teacher,scopeOf(data),note(data));
    const card = (await call(http,teacher,'GET','/students/' + pupil + '/card')).body;
    expect(card.assessments.map(row => [row.state,row.assessment]),'the class teacher sees finished texts, not a colleague’s draft')
      .toEqual([['final','Самостално чита кратке реченице.']]);
    expect((await call(http,colleague,'GET','/students/' + pupil + '/card')).body.assessments.map(row => row.state)).toEqual(['draft']);
    const seen = await parentGet(http,parent,'/children/' + pupil + '/grades',result => result.body?.length === 1);
    expect(seen.body).toMatchObject([{ value:null,descriptive:'Самостално чита кратке реченице.',subject_name:'Математика' }]);
  });

  test('S21-E1 E2 E3 the text is required, takes 2000 characters in both scripts, and only the listed outcomes',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO,gradeLevel:1 });
    const teacher = apiSession(data.teacher);
    const refused = { empty:{ note:'' },spaces:{ note:'   ' },long:{ note:'ж'.repeat(2001) },'unknown outcome':{ outcomes:['reads'] },
      'five outcomes':{ outcomes:['understands','applies','explains','works_independently','understands'] },'unknown state':{ state:'sent' } };
    for (const [name,extra] of Object.entries(refused)) {
      expect({ name,status:(await push(http,teacher,scopeOf(data),note(data,extra))).status }).toEqual({ name,status:'rejected' });
    }
    const text = ('Đorđe самостално сабира до 20 — „одлично” 🌟 čćžšđ ').padEnd(2000,'љ');
    await applied(http,teacher,scopeOf(data),note(data,{ note:text,outcomes:[] }));
    expect(records(data.students[0].id)).toEqual([{ state:'final',assessment:text,outcomes:[] }]);
  });

  test('S21-E4 E5 N4 a draft is finished once; a finished text cannot be changed',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO,gradeLevel:1 });
    const teacher = apiSession(data.teacher);
    const second = apiSession(data.teacher);
    const draft = await applied(http,teacher,scopeOf(data),note(data,{ state:'draft',note:'Нацрт.' }));
    await applied(http,teacher,scopeOf(data),note(data,{ state:'draft',draft,note:'Допуњен нацрт.' }));
    const both = await Promise.all([teacher,second].map(who => push(http,who,scopeOf(data),note(data,{ draft,note:'Коначан текст.' }))));
    expect(both.map(result => result.status).sort()).toEqual(['applied','rejected']);
    expect((await push(http,teacher,scopeOf(data),note(data,{ state:'draft',draft,note:'Измена после завршетка.' }))).status).toBe('rejected');
    expect(records(data.students[0].id)).toEqual([{ state:'final',assessment:'Коначан текст.',outcomes:['understands','applies'] }]);
    expect(gradesFor(data.students[0].id),'one descriptive grade, not two').toHaveLength(1);
  });

  test('S21-E11 N1 nobody else writes or edits the assessment for this pupil and subject',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO,gradeLevel:1 });
    const other = assignColleague(data);
    const stranger = seedTeacher({ place:data,gradeLevel:1 });
    const teacher = apiSession(data.teacher);
    const draft = await applied(http,teacher,scopeOf(data),note(data,{ state:'draft',note:'Мој нацрт.' }));
    const attempts = [
      ['colleague edits my draft',apiSession(data.colleague),{ ...note(data,{ draft,note:'Туђа измена.' }),assignment:other }],
      ['colleague uses my assignment',apiSession(data.colleague),note(data)],
      ['another class teacher',apiSession(stranger.teacher),note(data)],
      ['another class teacher, own assignment',apiSession(stranger.teacher),{ ...note(data),assignment:stranger.assignment }],
      ['director',apiSession(data.director),note(data)],
    ];
    for (const [name,who,payload] of attempts) {
      expect({ name,status:(await push(http,who,scopeOf(data),payload)).status }).toEqual({ name,status:'rejected' });
    }
    expect(records(data.students[0].id)).toEqual([{ state:'draft',assessment:'Мој нацрт.',outcomes:['understands','applies'] }]);
    expect((await call(http,apiSession(stranger.teacher),'GET','/students/' + data.students[0].id + '/card')).status).toBe(404);
  });

  test('S21-E12 the date is today or earlier, inside the year, and belongs to the stated term',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO,gradeLevel:1 });
    const teacher = apiSession(data.teacher);
    const year = termOf();
    const refused = { tomorrow:{ date:shiftDate(today(),1) },'before the year':{ date:shiftDate(year.starts_on,-1) },
      'wrong term':{ term:2 },'next term':{ date:year.term2,term:2 } };
    for (const [name,extra] of Object.entries(refused)) {
      expect({ name,status:(await push(http,teacher,scopeOf(data),note(data,extra))).status }).toEqual({ name,status:'rejected' });
    }
    await applied(http,teacher,scopeOf(data),note(data,{ date:year.starts_on }));
  });

  test('S21-N5 after the first-grade council closes the term no assessment is accepted',async ({ request:http }) => {
    const data = seedTeacher({ pupils:[TWO[0]],gradeLevel:1 });
    const teacher = apiSession(data.teacher);
    const draft = await applied(http,teacher,scopeOf(data),note(data,{ state:'draft',note:'Нацрт пре закључења.' }));
    const proposal = await applied(http,teacher,scopeOf(data),{ type:'proposal',assignment:data.assignment,student:data.students[0].id,term:1,descriptive:'Напредује.' });
    const council = await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await applied(http,teacher,scopeOf(data),{ type:'council_close',council,minutes:'Записник.',finals:[{ proposal_id:proposal,descriptive:'Напредује.' }],
      behaviour:[{ student_id:data.students[0].id,descriptive:'Поштује правила.' }] });
    expect((await push(http,teacher,scopeOf(data),note(data))).status).toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),note(data,{ draft,note:'Завршетак после закључења.' }))).status).toBe('rejected');
  });

  test('S21-E16 a class that is graded with numbers takes no descriptive assessment, not even a draft',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO,gradeLevel:5 });
    const teacher = apiSession(data.teacher);
    expect((await push(http,teacher,scopeOf(data),note(data))).status,'a finished text').toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),note(data,{ state:'draft' }))).status,'a draft').toBe('rejected');
  });

  test('S21-E6 E7 E13 E14 E15 the form works at 320 px and by keyboard; a refresh keeps the saved draft and nothing else',async ({ page,context,mobile }) => {
    if (mobile) await page.setViewportSize({ width:320,height:640 });
    const data = await teacherSession(context,page,{ pupils:TWO,gradeLevel:1 });
    await openCard(page,CHILD);
    await button(page,'Описно оцењивање').click();
    await expect(page.getByRole('heading',{ name:'Описно оцењивање' })).toBeVisible();
    const outcome = page.getByLabel('Образлаже поступак');
    await tabTo(page,outcome);
    await page.keyboard.press('Space');
    const text = page.getByLabel('Процена',{ exact:true });
    await tabTo(page,text);
    await page.keyboard.type('Нацрт унет тастатуром.');
    await scan(page,'S21 descriptive assessment');
    await expectNoSideScroll(page);
    await tabTo(page,button(page,'Сачувај нацрт'));
    await page.keyboard.press('Enter');
    await expectOutbox(page,['applied']);
    await expect(page.getByText('Нацрт',{ exact:true })).toBeVisible();
    await text.fill('Несачуван текст.');
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(sql('select state,assessment,outcomes from descriptive_assessments where student_id=$1',[data.students[0].id]))
      .toEqual([{ state:'draft',assessment:'Нацрт унет тастатуром.',outcomes:['explains'] }]);
  });
});

test.describe('S39 messages and quiet hours',() => {
  /** A class teacher, a subject teacher of the same class, a teacher of another class, and one guardian. */
  function people() {
    const data = seedTeacher({ pupils:TWO });
    assignColleague(data);
    const other = seedTeacher({ place:data });
    const pupil = data.students[0].id;
    return { data,other,pupil,parent:guardianSession(pupil),teacher:apiSession(data.teacher),colleague:apiSession(data.colleague),stranger:apiSession(other.teacher) };
  }
  const open = (http,who,data,pupil,recipient) => call(http,who,'POST','/message-threads',{ student:pupil,school:data.school,recipient });
  const bodies = thread => sql('select body from messages where thread_id=$1 order by created_at',[thread]).map(row => row.body);

  test('S39-H2 a parent writes to the class teacher, the teacher answers, each side is notified once',async ({ request:http }) => {
    const { data,pupil,parent,teacher } = people();
    const contacts = await parentGet(http,parent,'/students/' + pupil + '/messages');
    expect(contacts.body.contacts.map(row => row.display_name).sort(),'the class teacher and the subject teacher').toEqual(['Вида Колегиница','Проба Проверић']);
    const thread = (await open(http,parent,data,pupil,data.teacher)).body.id;
    expect((await open(http,parent,data,pupil,data.teacher)).body.id,'opening again returns the same conversation').toBe(thread);
    expect((await open(http,teacher,data,pupil,parent.parent)).body.id,'from the teacher’s side too').toBe(thread);
    expect((await call(http,parent,'POST','/messages',{ thread,text:'Добар дан, када су отворена врата?' })).status).toBe(200);
    expect((await call(http,teacher,'POST','/messages',{ thread,text:'Четвртком у 12 часова.' })).status).toBe(200);
    const seen = await parentGet(http,parent,'/message-threads/' + thread,result => result.body?.length === 2);
    expect(seen.body.map(row => [row.own,row.body])).toEqual([[true,'Добар дан, када су отворена врата?'],[false,'Четвртком у 12 часова.']]);
    expect(Object.keys(seen.body[0]).sort(),'no sender id or name leaves the server').toEqual(['body','created_at','id','own']);
    expect(sql(`select user_id=$1 as for_teacher,count(*)::int as n from notifications where kind='message' and school_id=$2 group by 1 order by 1`,
      [data.teacher,data.school])).toEqual([{ for_teacher:false,n:1 },{ for_teacher:true,n:1 }]);
  });

  test('S39-E1 E2 an empty message is refused; 10 000 characters is the limit',async ({ request:http }) => {
    const { data,pupil,parent } = people();
    const thread = (await open(http,parent,data,pupil,data.teacher)).body.id;
    for (const text of ['','   \n  ','ж'.repeat(10001)]) expect((await call(http,parent,'POST','/messages',{ thread,text })).status).toBe(400);
    expect((await call(http,parent,'POST','/messages',{ thread })).status).toBe(400);
    expect((await call(http,parent,'POST','/messages',{ thread,text:'ж'.repeat(10000),attachment:'x' })).status,'no attachments yet').toBe(400);
    expect((await call(http,parent,'POST','/messages',{ thread,text:'ж'.repeat(10000) })).status).toBe(200);
    expect(bodies(thread).map(body => body.length)).toEqual([10000]);
  });

  test('S39-E3 markup, quotes and SQL are shown as plain text on the other side (injection)',async ({ page,context,request:http }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    const pupil = data.students[0].id;
    const parent = guardianSession(pupil);
    const thread = (await open(http,parent,data,pupil,data.teacher)).body.id;
    const hostile = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script> \'); drop table messages;-- <a href="javascript:window.__xss=3">клик</a> Đorđe 🙂';
    expect((await call(http,parent,'POST','/messages',{ thread,text:hostile })).status).toBe(200);
    let dialogs = 0;
    page.on('dialog',dialog => { dialogs++; dialog.dismiss(); });
    await openCard(page,CHILD);
    await button(page,'Поруке').click();
    await button(page,'Тања Искрић').click();
    await expect(page.getByText(hostile,{ exact:true })).toBeVisible();
    expect(await page.evaluate(() => ({ flag:window.__xss ?? null,images:document.querySelectorAll('main img').length,
      scripts:document.querySelectorAll('main script').length,links:document.querySelectorAll('main li a').length })))
      .toEqual({ flag:null,images:0,scripts:0,links:0 });
    expect(dialogs).toBe(0);
    expect(bodies(thread)).toEqual([hostile]);
  });

  test('S39-E4 E5 a double tap sends one message',async ({ page,context,request:http }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    const parent = guardianSession(data.students[0].id);
    const thread = (await open(http,parent,data,data.students[0].id,data.teacher)).body.id;
    await openCard(page,CHILD);
    await button(page,'Поруке').click();
    await button(page,'Тања Искрић').click();
    await page.getByLabel('Порука',{ exact:true }).fill('Једна порука.');
    await button(page,'Пошаљи поруку').dblclick();
    await expect(page.getByText('Порука је послата.')).toBeVisible();
    await expect(page.getByText('Једна порука.',{ exact:true })).toHaveCount(1);
    expect(bodies(thread)).toEqual(['Једна порука.']);
  });

  test('S39-E11 N1 scope: only the pupil’s own teachers and guardians can open, read or write a conversation',async ({ request:http }) => {
    const { data,other,pupil,parent,teacher,colleague,stranger } = people();
    const sibling = data.students[1].id;
    const secondParent = guardianSession(pupil,{ name:['Ненад','Искрић'] });
    const otherParent = guardianSession(other.students[0].id,{ name:['Сава','Туђић'] });
    const thread = (await open(http,parent,data,pupil,data.teacher)).body.id;
    expect((await call(http,parent,'POST','/messages',{ thread,text:'Поверљиво питање.' })).status).toBe(200);
    // Who may start a conversation.
    const refused = [
      ['parent → teacher of another class',parent,pupil,other.teacher],['parent → director',parent,pupil,data.director],
      ['parent → about another pupil',parent,sibling,data.teacher],['parent → another parent',parent,pupil,secondParent.parent],
      ['teacher of another class → this parent',stranger,pupil,parent.parent],['teacher → parent of another class',teacher,other.students[0].id,otherParent.parent],
      ['teacher → another teacher',teacher,pupil,data.colleague],['director → parent',apiSession(data.director),pupil,parent.parent],
    ];
    for (const [name,who,student,recipient] of refused) {
      expect({ name,status:(await open(http,who,data,student,recipient)).status }).toEqual({ name,status:403 });
    }
    expect((await open(http,colleague,data,pupil,parent.parent)).status,'a subject teacher of the pupil may write to the guardian').toBe(200);
    // Who may read or write an existing one.
    for (const [name,who] of [['subject teacher',colleague],['other class teacher',stranger],['director',apiSession(data.director)]]) {
      expect({ name,read:(await call(http,who,'GET','/message-threads/' + thread)).status,
        write:(await call(http,who,'POST','/messages',{ thread,text:'Туђа порука.' })).status }).toEqual({ name,read:404,write:404 });
    }
    for (const [name,who] of [['second guardian of the same pupil',secondParent],['parent of another class',otherParent]]) {
      expect({ name,read:(await parentGet(http,who,'/message-threads/' + thread,result => result.status !== 401)).status,
        write:(await call(http,who,'POST','/messages',{ thread,text:'Туђа порука.' })).status }).toEqual({ name,read:404,write:404 });
    }
    const denied=await call(http,stranger,'GET','/students/' + pupil + '/messages');
    expect([denied.status,denied.body]).toEqual([404,{error:'student_unavailable'}]);
    expect((await call(http,teacher,'GET','/message-threads/' + thread)).body.map(row => row.body)).toEqual(['Поверљиво питање.']);
    expect(bodies(thread)).toEqual(['Поверљиво питање.']);
  });

  test('S39-N2 when the link ends the conversation ends: a removed teacher and a disabled guardian can no longer write',async ({ request:http }) => {
    const { data,pupil,parent,teacher,colleague } = people();
    const mine = (await open(http,parent,data,pupil,data.teacher)).body.id;
    const theirs = (await open(http,colleague,data,pupil,parent.parent)).body.id;
    sql('delete from teaching_assignments where teacher_id=$1 and class_id=$2',[data.colleague,data.classId]);
    expect([403,404]).toContain((await call(http,colleague,'POST','/messages',{ thread:theirs,text:'После промене наставника.' })).status);
    const contacts=await parentGet(http,parent,'/students/' + pupil + '/messages',
      result=>result.status===200&&result.body.contacts.length===1);
    expect(contacts.body.contacts.map(row => row.display_name)).toEqual(['Проба Проверић']);
    sql('update guardians set access_enabled=false where user_id=$1',[parent.parent]);
    expect((await call(http,parent,'POST','/messages',{ thread:mine,text:'После искључења.' })).status).toBe(404);
    // Primary writes deny immediately. Parent reads observe the change after WAL replay.
    expect((await parentGet(http,parent,'/message-threads/' + mine,result=>result.status===404)).status).toBe(404);
    expect((await call(http,teacher,'GET','/students/' + pupil + '/messages')).body.contacts,'a disabled guardian is no longer offered').toEqual([]);
    expect(bodies(mine).concat(bodies(theirs))).toEqual([]);
  });

  test('S39-E10 a revoked session neither reads nor writes messages',async ({ request:http }) => {
    const { data,pupil,parent } = people();
    const thread = (await open(http,parent,data,pupil,data.teacher)).body.id;
    sql('update sessions set revoked_at=now() where id=$1',[parent.session]);
    expect((await call(http,parent,'POST','/messages',{ thread,text:'После опозива.' })).status).toBe(401);
    expect((await parentGet(http,parent,'/message-threads/' + thread,result=>result.status===401)).status).toBe(401);
  });

  test('S39-E16 quiet hours hold a message notice back until they end, and never a login alert',async ({ request:http }) => {
    const { data,pupil,parent,teacher } = people();
    const clock = '2026-01-15T11:00:00Z'; // 12:00 in Belgrade
    sqlMany([
      ["insert into push_subscriptions(user_id,endpoint,p256dh,auth) values($1,$2,'p','a')",[data.teacher,'https://fcm.googleapis.com/qa-' + randomUUID()]],
      ["insert into notifications(school_id,user_id,kind,dedupe_key) values($1,$2,'login_alert',$3)",[data.school,data.teacher,'qa-login:' + randomUUID()]],
    ]);
    const due = () => sql(`select d.kind from app.deliverable_push($2) d join notifications n on n.id=d.id where n.user_id=$1 and d.kind in ('login_alert','message') order by 1`,[data.teacher,clock]).map(row => row.kind);
    expect((await call(http,teacher,'POST','/me/quiet-hours',{ start:'11:00',end:'13:00' })).status).toBe(200);
    const thread = (await open(http,parent,data,pupil,data.teacher)).body.id;
    expect((await call(http,parent,'POST','/messages',{ thread,text:'Порука у тихим сатима.' })).status).toBe(200);
    expect(due(),'inside the quiet window only the security notice goes out').toEqual(['login_alert']);
    expect((await call(http,teacher,'GET','/message-threads/' + thread)).body.map(row => row.body),'the message itself is there to read').toEqual(['Порука у тихим сатима.']);
    // A window that ended a minute ago, and one that wraps over midnight around now.
    expect((await call(http,teacher,'POST','/me/quiet-hours',{ start:'10:00',end:'11:59' })).status).toBe(200);
    expect(due()).toEqual(['login_alert','message']);
    expect((await call(http,teacher,'POST','/me/quiet-hours',{ start:'11:00',end:'12:00' })).status).toBe(200);
    expect(due(),'the end is inclusive for delivery').toEqual(['login_alert','message']);
    expect((await call(http,teacher,'POST','/me/quiet-hours',{ start:'12:01',end:'11:59' })).status).toBe(200);
    expect(due(),'23 hours 58 minutes of quiet around the clock, with now outside').toEqual(['login_alert','message']);
    expect((await call(http,teacher,'POST','/me/quiet-hours',{ start:'11:59',end:'11:58' })).status).toBe(200);
    expect(due(),'a window over midnight that contains now').toEqual(['login_alert']);
    expect((await call(http,teacher,'POST','/me/quiet-hours',{ start:null,end:null })).status).toBe(200);
    expect(due()).toEqual(['login_alert','message']);
  });

  test('S39-E17 quiet hours need two different times or none',async ({ request:http }) => {
    const { teacher,parent } = people();
    for (const body of [{ start:'22:00',end:null },{ start:null,end:'06:00' },{ start:'22:00',end:'22:00' },{ start:'25:00',end:'06:00' },
      { start:'22:00:30',end:'06:00' },{ start:'22:00' },{ start:'22:00',end:'06:00',zone:'UTC' }]) {
      expect({ body,status:(await call(http,teacher,'POST','/me/quiet-hours',body)).status }).toEqual({ body,status:400 });
    }
    expect((await call(http,parent,'POST','/me/quiet-hours',{ start:'21:30',end:'07:00' })).status).toBe(200);
    const prefs = await parentGet(http,parent,'/me/preferences',result => result.body?.start === '21:30');
    expect(prefs.body).toMatchObject({ start:'21:30',end:'07:00' });
    expect(one('select count(*)::int as n from notification_prefs where user_id=$1',[parent.parent]).n,'the other parent settings row is not duplicated').toBe(1);
  });

  test('S39-E8 E9 a message that cannot be sent stays in the field; once sent it shows on both sides within a poll',async ({ page,context,browser,guard }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    const invite = seedGuardian(data.students[0].id);
    const family = await browser.newContext();
    guard.watchContext(family);
    const parent = await family.newPage();
    await authenticator(family,parent);
    await parentSignIn(parent,invite.invite,CHILD);
    await button(parent,'Поруке').click();
    await button(parent,'Проба Проверић').click();
    const field = parent.getByLabel('Порука',{ exact:true });
    await field.fill('Порука без везе.');
    guard.allow(OFFLINE_NOISE);
    await family.setOffline(true);
    await button(parent,'Пошаљи поруку').click();
    await expect(parent.getByText('Порука није послата. Покушајте поново.')).toBeVisible();
    await expect(field).toHaveValue('Порука без везе.');
    await family.setOffline(false);
    await button(parent,'Пошаљи поруку').click();
    await expect(parent.getByText('Порука без везе.',{ exact:true })).toBeVisible({ timeout:8000 });
    await openCard(page,CHILD);
    await button(page,'Поруке').click();
    await button(page,'Тања Искрић').click();
    await expect(page.getByText('Порука без везе.',{ exact:true })).toBeVisible();
    await family.close();
  });

  test('S39-E6 E7 E13 E14 E15 the conversation works at 320 px and by keyboard; Back and refresh send nothing',async ({ page,context,mobile,request:http }) => {
    if (mobile) await page.setViewportSize({ width:320,height:640 });
    const data = await teacherSession(context,page,{ pupils:TWO });
    const parent = guardianSession(data.students[0].id,{ name:['Александра-Марија','Станисављевић-Петронијевић'] });
    const thread = (await open(http,parent,data,data.students[0].id,data.teacher)).body.id;
    await openCard(page,CHILD);
    await button(page,'Поруке').click();
    const contact = button(page,'Александра-Марија Станисављевић-Петронијевић');
    await tabTo(page,contact);
    await page.keyboard.press('Enter');
    const field = page.getByLabel('Порука',{ exact:true });
    await tabTo(page,field);
    await page.keyboard.type('Недовршена порука');
    await scan(page,'S39 conversation');
    await expectNoSideScroll(page);
    await page.goBack();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(bodies(thread)).toEqual([]);
  });
});

test.describe('S08 activities',() => {
  test('S08-H1 N1 a note about a pupil is kept for the teacher and the class teacher, not for a colleague or the family',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const colleagueAssignment = assignColleague(data);
    const pupil = data.students[0].id;
    const colleague = apiSession(data.colleague);
    await applied(http,colleague,scopeOf(data),{ type:'activity',assignment:colleagueAssignment,student:pupil,date:today(),kind:'remark',note:'Белешка колегинице.' });
    await applied(http,apiSession(data.teacher),scopeOf(data),{ type:'activity',assignment:data.assignment,student:pupil,date:today(),kind:'praise',note:'Похвала разредног.' });
    const notes = async who => (await call(http,who,'GET','/students/' + pupil + '/card')).body.activities.map(row => row.note).sort();
    expect(await notes(apiSession(data.teacher)),'the class teacher sees every note about the pupil').toEqual(['Белешка колегинице.','Похвала разредног.']);
    expect(await notes(colleague),'a subject teacher sees only the own subject').toEqual(['Белешка колегинице.']);
    const family = await parentGet(http,guardianSession(pupil),'/children/' + pupil + '/schoolwork');
    expect(JSON.stringify(family.body)).not.toContain('Белешка');
    const other = seedTeacher({ place:data });
    expect((await push(http,apiSession(other.teacher),scopeOf(data),{ type:'activity',assignment:other.assignment,student:pupil,date:today(),kind:'note',note:'Туђа белешка.' })).status).toBe('rejected');
  });

  test('S08-E12 an activity cannot be dated in the future [BUG-036]',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const result = await push(http,apiSession(data.teacher),scopeOf(data),{ type:'activity',assignment:data.assignment,student:data.students[0].id,
      date:shiftDate(today(),30),kind:'remark',note:'Запажање са датумом у будућности.' });
    expect(result.status,'the form stops at today; the operation must too').toBe('rejected');
  });
});

test.describe('S40 homework',() => {
  const task = (data,extra = {}) => ({ type:'homework',assignment:data.assignment,date:today(),due:shiftDate(today(),3),note:'Збирка, страна 42, задаци 1–5.',...extra });
  const given = assignment => sql('select given_on::text as given,due_on::text as due,body from homework where assignment_id=$1 order by created_at',[assignment]);

  test('S40-H2 homework reaches the teacher’s list and every family of the class, with subject and deadline',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    await applied(http,teacher,scopeOf(data),task(data));
    expect((await call(http,teacher,'GET','/assignments/' + data.assignment + '/homework')).body)
      .toMatchObject([{ given_on:today(),due_on:shiftDate(today(),3),body:'Збирка, страна 42, задаци 1–5.' }]);
    for (const pupil of data.students) {
      const seen = await parentGet(http,guardianSession(pupil.id),'/children/' + pupil.id + '/schoolwork',result => result.body?.work?.length === 1);
      expect(seen.body.work).toMatchObject([{ type:'homework',subject:'Математика',date:today(),due_on:shiftDate(today(),3),note:'Збирка, страна 42, задаци 1–5.' }]);
    }
  });

  test('S40-E1 E2 E3 the task text is required, takes 2000 characters in both scripts and is kept as typed',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    for (const note of ['','  ','ж'.repeat(2001)]) expect((await push(http,teacher,scopeOf(data),task(data,{ note }))).status).toBe('rejected');
    const note = ('Прочитати „Đačko doba” и написати 5 реченица ✍️ čćžšđ ').padEnd(2000,'џ');
    await applied(http,teacher,scopeOf(data),task(data,{ note,due:undefined }));
    expect(given(data.assignment)).toEqual([{ given:today(),due:null,body:note }]);
  });

  test('S40-E4 E5 a replayed homework is stored once',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    const first = await push(http,teacher,scopeOf(data),task(data));
    expect((await call(http,teacher,'POST','/sync/push',{ operations:[first.op] })).body.results).toMatchObject([{ status:'applied' }]);
    expect(given(data.assignment)).toHaveLength(1);
  });

  test('S40-E11 N1 only the teacher of the subject assigns; other classes and other groups do not see it',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    assignColleague(data);
    const other = seedTeacher({ place:data });
    for (const [name,user] of [['colleague',data.colleague],['other class teacher',other.teacher],['director',data.director]]) {
      const who = apiSession(user);
      expect({ name,reason:(await push(http,who,scopeOf(data),task(data))).reason }).toEqual({ name,reason:'assignment_denied' });
      expect({ name,read:(await call(http,who,'GET','/assignments/' + data.assignment + '/homework')).status }).toEqual({ name,read:404 });
    }
    const group = randomUUID();
    const groupAssignment = randomUUID();
    const [inside,outside] = data.students.map(pupil => pupil.id);
    sqlMany([
      ["insert into class_groups(id,school_id,class_id,name) values($1,$2,$3,'Група А')",[group,data.school,data.classId]],
      ['insert into class_group_members(group_id,student_id,school_id) values($1,$2,$3)',[group,inside,data.school]],
      ['insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id,group_id) values($1,$2,$3,$4,$5,$6)',
        [groupAssignment,data.school,data.classId,data.serbian,data.teacher,group]],
    ]);
    await applied(http,apiSession(data.teacher),scopeOf(data),{ ...task(data,{ note:'Домаћи за групу А.' }),assignment:groupAssignment });
    const member = await parentGet(http,guardianSession(inside),'/children/' + inside + '/schoolwork',result => result.body?.work?.length === 1);
    expect(member.body.work.map(row => row.note)).toEqual(['Домаћи за групу А.']);
    expect((await parentGet(http,guardianSession(outside),'/children/' + outside + '/schoolwork')).body.work).toEqual([]);
    expect((await parentGet(http,guardianSession(other.students[0].id),'/children/' + other.students[0].id + '/schoolwork')).body.work).toEqual([]);
    const denied=await parentGet(http,guardianSession(inside),'/children/' + outside + '/schoolwork',
      result=>result.body?.error!=='standby_not_current');
    expect(denied.status).toBe(404);
  });

  test('S40-E12 the deadline cannot be before the day the homework is given',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    expect((await push(http,teacher,scopeOf(data),task(data,{ due:shiftDate(today(),-1) }))).status).toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),task(data,{ date:'2026-02-30' }))).status).toBe('rejected');
    await applied(http,teacher,scopeOf(data),task(data,{ due:today() }));
  });

  test('S40-E16 a pupil sees the homework given while enrolled in the class',async ({ request:http }) => {
    const data = seedTeacher({ pupils:[...TWO,['Ана','Белић']] });
    const teacher = apiSession(data.teacher);
    const [stays,left,joined] = data.students.map(pupil => pupil.id);
    await applied(http,teacher,scopeOf(data),task(data,{ date:shiftDate(today(),-6),due:undefined,note:'Стари домаћи.' }));
    await applied(http,teacher,scopeOf(data),task(data,{ note:'Нови домаћи.' }));
    sqlMany([
      ["update enrollments set left_on=current_date-3,status='left' where student_id=$1",[left]],
      ['update enrollments set enrolled_on=current_date-2 where student_id=$1',[joined]],
    ]);
    const notes = async pupil => (await parentGet(http,guardianSession(pupil),'/children/' + pupil + '/schoolwork',result => result.status === 200)).body.work.map(row => row.note).sort();
    expect(await notes(stays)).toEqual(['Нови домаћи.','Стари домаћи.']);
    expect(await notes(left)).toEqual(['Стари домаћи.']);
    expect(await notes(joined)).toEqual(['Нови домаћи.']);
  });

  test('S40-N4 a homework with a mistake can be corrected or withdrawn by its teacher [BUG-028]',async ({ page,context }) => {
    await teacherSession(context,page,{ pupils:TWO });
    await classScreen(page,'Домаћи задаци');
    await page.getByLabel('Задатак',{ exact:true }).fill('Збирка, страна 24 (погрешна страна).');
    await button(page,'Сачувај домаћи').click();
    await expectOutbox(page,['applied']);
    const row = page.getByRole('listitem').filter({ hasText:'погрешна страна' });
    await expect(row).toBeVisible();
    // Every family already sees it. The teacher needs a way to fix or remove it.
    await row.getByRole('button',{ name:'Измени домаћи' }).click();
    const note = page.getByRole('textbox',{ name:/^Задатак/ });
    await expect(note).toHaveValue('Збирка, страна 24 (погрешна страна).');
    await note.fill('Збирка, страна 42.');
    await button(page,'Сачувај измене').click();
    await expectOutbox(page,['applied','applied']);
    const corrected = page.getByRole('listitem').filter({ hasText:'Збирка, страна 42.' });
    await expect(corrected).toBeVisible();
    page.once('dialog',dialog=>dialog.accept());
    await corrected.getByRole('button',{ name:'Избриши домаћи' }).click();
    await expectOutbox(page,['applied','applied','applied']);
    await expect(corrected).toHaveCount(0);
  });

  test('S40-E9 E6 E7 E13 E14 E15 homework is given offline at 320 px by keyboard, survives a refresh and is sent once',async ({ page,context,guard,mobile }) => {
    if (mobile) await page.setViewportSize({ width:320,height:640 });
    const data = await teacherSession(context,page,{ pupils:TWO });
    await classScreen(page,'Домаћи задаци');
    await expect(page.getByText('Још нема задатих домаћих.')).toBeVisible();
    await scan(page,'S40 homework, empty');
    guard.allow(OFFLINE_NOISE);
    await context.setOffline(true);
    const field = page.getByLabel('Задатак',{ exact:true });
    await tabTo(page,field);
    await page.keyboard.type('Домаћи задат без везе.');
    await tabTo(page,button(page,'Сачувај домаћи'));
    await page.keyboard.press('Enter');
    await expectOutbox(page,['pending']);
    await expect(page.getByRole('listitem').filter({ hasText:'Домаћи задат без везе.' }).getByText('Чека слање')).toBeVisible();
    await expectNoSideScroll(page);
    await page.goBack();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await context.setOffline(false);
    await page.reload();
    await expectOutbox(page,['applied']);
    await classScreen(page,'Домаћи задаци');
    await expect(page.getByText('Домаћи задат без везе.',{ exact:true })).toHaveCount(1);
    await scan(page,'S40 homework, filled');
    expect(given(data.assignment)).toEqual([{ given:today(),due:null,body:'Домаћи задат без везе.' }]);
  });
});
