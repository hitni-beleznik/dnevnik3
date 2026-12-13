// F10 — Disciplinary procedure (S22): notice → hearing → director's decision → execution.
// Case IDs match the QA test plan. The UI happy path is `F10 class teacher records the
// hearing and the director decides humanitarian work` in m2-leadership.spec.mjs (F10-H1).
import { test,expect,seedTeacher,teacherSession,authenticator,staffSignIn,setupLink,expectOutbox,sql,one,sqlMany,scan,expectNoSideScroll,
  OFFLINE_NOISE,tabTo } from './support/qa.mjs';
import { apiSession,call,push,applied,scopeOf,assignColleague,guardianSession,proposeAll,today } from './support/m2.mjs';
import { randomUUID } from 'node:crypto';

const TWO = [['Ђорђе','Џајић'],['Љиљана','Њежић']];
const CHILD = 'Ђорђе Џајић';
const button = (page,name) => page.getByRole('button',{ name,exact:true });
const opening = (data,extra = {}) => ({ type:'discipline_open',classId:data.classId,student:data.students[0].id,offence:'serious',note:'Опис догађаја.',...extra });
const state = id => one(`select c.status,c.measure,(select string_agg(kind,'>' order by happened_at,created_at) from disciplinary_steps where case_id=c.id) as steps
  from disciplinary_cases c where c.id=$1`,[id]);

async function opened(http,options = { pupils:TWO }) {
  const data = seedTeacher(options);
  const teacher = apiSession(data.teacher);
  const director = apiSession(data.director);
  const id = await applied(http,teacher,scopeOf(data),opening(data));
  return { data,teacher,director,id };
}

test.describe('F10 disciplinary procedure',() => {
  test('F10-H2 a decision without humanitarian work, executed by the class teacher, closes the case in order',async ({ request:http }) => {
    const { data,teacher,director,id } = await opened(http);
    await applied(http,director,scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'Директор је саслушао ученика и родитеља.' });
    await applied(http,director,scopeOf(data),{ type:'discipline_decision',caseId:id,note:'Одлука директора.',measure:'Укор директора' });
    await applied(http,teacher,scopeOf(data),{ type:'discipline_execution',caseId:id,note:'Мера је саопштена.' });
    expect(state(id)).toEqual({ status:'closed',measure:'Укор директора',steps:'notice>hearing>decision>execution' });
    expect(one('select count(*)::int as n from humanitarian_work where case_id=$1',[id]).n).toBe(0);
    const page = (await call(http,teacher,'GET','/classes/' + data.classId + '/term?term=1')).body;
    expect(page.pupils.map(pupil => pupil.measure),'the measure is shown next to that pupil at the council, and only there').toEqual(['Укор директора',null]);
  });

  test('F10-E1 E2 every step needs its text; the measure, work and hours are checked',async ({ request:http }) => {
    const { data,teacher,director,id } = await opened(http);
    expect((await push(http,teacher,scopeOf(data),opening(data,{ student:data.students[1].id,note:'  ' }))).status).toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),opening(data,{ student:data.students[1].id,offence:'tezak' }))).status).toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'' })).status).toBe('rejected');
    await applied(http,teacher,scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'ж'.repeat(2000) });
    const decision = extra => ({ type:'discipline_decision',caseId:id,note:'Одлука.',measure:'Укор директора',...extra });
    const refused = { 'no measure':{ measure:'' },'long note':{ note:'ж'.repeat(2001) },'work without hours':{ work:'Уређење дворишта' },
      'hours without work':{ hours:2 },'zero hours':{ work:'Уређење дворишта',hours:0 },'negative hours':{ work:'Уређење дворишта',hours:-1 },
      'too many hours':{ work:'Уређење дворишта',hours:101 } };
    for (const [name,extra] of Object.entries(refused)) {
      expect({ name,status:(await push(http,director,scopeOf(data),decision(extra))).status }).toEqual({ name,status:'rejected' });
    }
    expect(state(id).status).toBe('open');
    await applied(http,director,scopeOf(data),decision({ work:'Уређење школског дворишта',hours:100 }));
    expect(one('select hours::int as hours,done_at from humanitarian_work where case_id=$1',[id])).toEqual({ hours:100,done_at:null });
  });

  test('F10-E3 text in both scripts with emoji is kept as typed and reaches no log',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const marker = 'ДисциплинскаОзнака' + randomUUID().slice(0,8);
    const note = marker + ' Đorđe Džajić је омео час — „инцидент” у 10:15 🙁 čćžšđ';
    const id = await applied(http,apiSession(data.teacher),scopeOf(data),opening(data,{ note }));
    expect(one("select notes from disciplinary_steps where case_id=$1 and kind='notice'",[id]).notes).toBe(note);
    const { compose } = await import('./support/qa.mjs');
    expect(compose('logs','--no-color','api-staff','pg-primary','pgbouncer','worker')).not.toContain(marker);
  });

  test('F10-E4 E5 a step is recorded once: no second hearing, no second decision, a replay adds nothing',async ({ request:http }) => {
    const { data,teacher,director,id } = await opened(http);
    const second = apiSession(data.teacher);
    const hearings = await Promise.all([teacher,second].map(who => push(http,who,scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'Саслушање.' })));
    expect(hearings.map(result => result.status).sort()).toEqual(['applied','rejected']);
    const decision = { type:'discipline_decision',caseId:id,note:'Одлука.',measure:'Укор директора',work:'Помоћ у библиотеци',hours:2 };
    const first = await push(http,director,scopeOf(data),decision);
    expect(first.status).toBe('applied');
    expect((await call(http,director,'POST','/sync/push',{ operations:[first.op] })).body.results).toMatchObject([{ status:'applied' }]);
    expect((await push(http,director,scopeOf(data),decision)).status).toBe('rejected');
    expect(state(id).steps).toBe('notice>hearing>decision');
    expect(one('select count(*)::int as n from humanitarian_work where case_id=$1',[id]).n).toBe(1);
  });

  test('F10-E11 N1 roles: only the class teacher opens, only the director decides, others neither see nor act',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    assignColleague(data);
    const other = seedTeacher({ place:data });
    const pedagogue = randomUUID();
    sqlMany([
      ["insert into users(id,first_name,last_name) values($1,'Мира','Педагогић')",[pedagogue]],
      ["insert into memberships(school_id,user_id,role) values($1,$2,'pedagogue')",[data.school,pedagogue]],
    ]);
    const who = { teacher:apiSession(data.teacher),colleague:apiSession(data.colleague),director:apiSession(data.director),
      stranger:apiSession(other.teacher),pedagogue:apiSession(pedagogue) };
    for (const name of ['colleague','director','stranger','pedagogue']) {
      expect({ name,status:(await push(http,who[name],scopeOf(data),opening(data))).status }).toEqual({ name,status:'rejected' });
    }
    const id = await applied(http,who.teacher,scopeOf(data),opening(data));
    for (const name of ['colleague','stranger','pedagogue']) {
      expect({ name,status:(await push(http,who[name],scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'Туђе саслушање.' })).status }).toEqual({ name,status:'rejected' });
    }
    await applied(http,who.teacher,scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'Саслушање.' });
    for (const name of ['teacher','colleague','stranger','pedagogue']) {
      const result = await push(http,who[name],scopeOf(data),{ type:'discipline_decision',caseId:id,note:'Одлука.',measure:'Укор' });
      expect({ name,status:result.status }).toEqual({ name,status:'rejected' });
    }
    const visible = {};
    for (const [name,session] of Object.entries(who)) visible[name] = (await call(http,session,'GET','/discipline')).body.cases.length;
    expect(visible).toEqual({ teacher:1,colleague:0,director:1,stranger:0,pedagogue:1 });
    expect((await call(http,guardianSession(data.students[0].id),'GET','/discipline')).status,'no disciplinary route on the parent plane').toBe(404);
    expect(state(id)).toEqual({ status:'open',measure:null,steps:'notice>hearing' });
  });

  test('F10-N2 the steps cannot be skipped or repeated out of order',async ({ request:http }) => {
    const { data,teacher,director,id } = await opened(http);
    const decision = { type:'discipline_decision',caseId:id,note:'Одлука.',measure:'Укор директора' };
    const execution = { type:'discipline_execution',caseId:id,note:'Извршено.' };
    const hearing = { type:'discipline_hearing',caseId:id,note:'Саслушање.' };
    expect((await push(http,director,scopeOf(data),decision)).status,'decision before the hearing').toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),execution)).status,'execution before the decision').toBe('rejected');
    await applied(http,teacher,scopeOf(data),hearing);
    expect((await push(http,teacher,scopeOf(data),execution)).status,'execution before the decision').toBe('rejected');
    await applied(http,director,scopeOf(data),decision);
    expect((await push(http,teacher,scopeOf(data),hearing)).status,'hearing after the decision').toBe('rejected');
    await applied(http,teacher,scopeOf(data),execution);
    for (const payload of [hearing,decision,execution]) expect((await push(http,director,scopeOf(data),payload)).status,'closed case').toBe('rejected');
    expect(state(id).steps).toBe('notice>hearing>decision>execution');
  });

  test('F10-N3 N4 a case needs a pupil enrolled in that class and an existing case',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const other = seedTeacher({ place:data });
    const teacher = apiSession(data.teacher);
    expect((await push(http,teacher,scopeOf(data),opening(data,{ student:other.students[0].id }))).status,'pupil of another class').toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),opening(data,{ classId:other.classId,student:other.students[0].id }))).status,'another class').toBe('rejected');
    sql("update enrollments set status='left',left_on=current_date-1 where student_id=$1",[data.students[1].id]);
    expect((await push(http,teacher,scopeOf(data),opening(data,{ student:data.students[1].id }))).status,'pupil who left').toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),{ type:'discipline_hearing',caseId:randomUUID(),note:'Непостојећи поступак.' })).status).toBe('rejected');
    expect(one('select count(*)::int as n from disciplinary_cases where school_id=$1',[data.school]).n).toBe(0);
  });

  test('F10-E10 a revoked session records nothing',async ({ request:http }) => {
    const { data,teacher,id } = await opened(http);
    sql('update sessions set revoked_at=now() where id=$1',[teacher.session]);
    expect((await push(http,teacher,scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'Саслушање.' })).http).toBe(401);
    expect(state(id).steps).toBe('notice');
  });

  test.fail('F10-E17 the director can enter a part of an hour of humanitarian work, as the field offers [BUG-029]',async ({ page,context,request:http }) => {
    const { data,teacher,id } = await opened(http);
    await applied(http,teacher,scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'Саслушање.' });
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.director));
    await button(page,'Дисциплински поступци').click();
    await button(page,'Донеси одлуку').click();
    await page.getByLabel('Запис',{ exact:true }).fill('Одлука директора.');
    await page.getByLabel('Васпитна мера',{ exact:true }).fill('Укор директора');
    await page.getByLabel('Опис хуманитарног рада').fill('Помоћ у библиотеци.');
    await page.getByLabel('Број сати рада').fill('1.5');
    await button(page,'Сачувај корак').click();
    await expect.poll(() => state(id).status,{ timeout:8000 }).toBe('decided');
  });

  test('F10-E9 E6 E7 a hearing written offline waits on the device and is recorded once',async ({ page,context,guard }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    await page.getByText('Одељење и предмет',{ exact:true }).click();
    await button(page,'Поступци у одељењу').click();
    await button(page,'Нови поступак').click();
    await page.goBack();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await page.getByText('Одељење и предмет',{ exact:true }).click();
    await button(page,'Поступци у одељењу').click();
    await button(page,'Нови поступак').click();
    await page.getByRole('combobox',{ name:'Ученик',exact:true }).selectOption({ label:CHILD });
    await page.getByLabel('Опис догађаја').fill('Синтетички опис догађаја.');
    await button(page,'Покрени поступак').click();
    await expectOutbox(page,['applied']);
    await expect(button(page,'Упиши саслушање')).toBeVisible();
    guard.allow(OFFLINE_NOISE);
    await context.setOffline(true);
    await button(page,'Упиши саслушање').click();
    await page.getByLabel('Запис',{ exact:true }).fill('Саслушање без везе.');
    await button(page,'Сачувај корак').click();
    await expectOutbox(page,['applied','pending']);
    await expect(page.getByText('Чека слање')).toBeVisible();
    await context.setOffline(false);
    await page.reload();
    await expectOutbox(page,['applied','applied']);
    expect(one('select count(*)::int as n from disciplinary_steps s join disciplinary_cases c on c.id=s.case_id where c.class_id=$1',[data.classId]).n).toBe(2);
  });

  test.fail('F10-E9b a case opened offline is shown as waiting, so it is not opened twice [BUG-030]',async ({ page,context,guard }) => {
    await teacherSession(context,page,{ pupils:TWO });
    await page.getByText('Одељење и предмет',{ exact:true }).click();
    await button(page,'Поступци у одељењу').click();
    await expect(page.getByText('Нема евидентираних поступака.')).toBeVisible();
    guard.allow(OFFLINE_NOISE);
    await context.setOffline(true);
    await button(page,'Нови поступак').click();
    await page.getByRole('combobox',{ name:'Ученик',exact:true }).selectOption({ label:CHILD });
    await page.getByLabel('Опис догађаја').fill('Поступак покренут без везе.');
    await button(page,'Покрени поступак').click();
    await expectOutbox(page,['pending']);
    // The entry is on the device. The list must say so instead of „Нема евидентираних поступака.”
    await expect(page.getByText('Чека слање')).toBeVisible({ timeout:4000 });
    await expect(page.getByText('Нема евидентираних поступака.')).toHaveCount(0);
  });

  test('F10-E13 E14 E15 a new case can be opened at 320 px by keyboard, and the screen passes axe',async ({ page,context,mobile }) => {
    if (mobile) await page.setViewportSize({ width:320,height:640 });
    const data = await teacherSession(context,page,{ pupils:TWO });
    await page.getByText('Одељење и предмет',{ exact:true }).click();
    await button(page,'Поступци у одељењу').click();
    const start = button(page,'Нови поступак');
    await tabTo(page,start);
    await page.keyboard.press('Enter');
    const pupil = page.getByRole('combobox',{ name:'Ученик',exact:true });
    await tabTo(page,pupil);
    await pupil.selectOption({ label:CHILD });
    const offence = page.getByLabel('Врста повреде');
    await tabTo(page,offence);
    await offence.selectOption('minor');
    await tabTo(page,page.getByLabel('Опис догађаја'));
    await page.keyboard.type('Опис унет тастатуром.');
    await scan(page,'S22 new case form');
    await expectNoSideScroll(page);
    await tabTo(page,button(page,'Покрени поступак'));
    await page.keyboard.press('Enter');
    await expectOutbox(page,['applied']);
    await expect(page.getByRole('heading',{ name:new RegExp(CHILD) })).toBeVisible();
    await scan(page,'S22 case list');
    await expectNoSideScroll(page);
    expect(one('select offence_type from disciplinary_cases where class_id=$1',[data.classId]).offence_type).toBe('minor');
  });

  test('F10-N5 a decided measure from this term is on the council sheet; the closed term stays closed',async ({ request:http }) => {
    const { data,teacher,director,id } = await opened(http);
    await applied(http,teacher,scopeOf(data),{ type:'discipline_hearing',caseId:id,note:'Саслушање.' });
    await applied(http,director,scopeOf(data),{ type:'discipline_decision',caseId:id,note:'Одлука.',measure:'Укор одељењског већа' });
    const proposals = await proposeAll(http,teacher,data);
    const council = await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await applied(http,teacher,scopeOf(data),{ type:'council_close',council,minutes:'Записник.',finals:proposals.map(proposal => ({ proposal_id:proposal,value:4 })),
      behaviour:[{ student_id:data.students[0].id,value:3,note:'Због изречене мере.' },{ student_id:data.students[1].id,value:5 }] });
    expect(sql('select value,note from behaviour_grades where class_id=$1 order by value',[data.classId]))
      .toEqual([{ value:3,note:'Због изречене мере.' },{ value:5,note:null }]);
    // The procedure itself is not a term entry: its execution can still be recorded after the close.
    await applied(http,teacher,scopeOf(data),{ type:'discipline_execution',caseId:id,note:'Мера је извршена.' });
    expect(state(id).status).toBe('closed');
  });
});
