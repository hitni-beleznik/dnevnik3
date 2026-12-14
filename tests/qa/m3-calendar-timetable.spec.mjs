// S30 school calendar, S29 timetable editor and S14 groups — review round 1 of M3.
import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,authenticator,staffSignIn,setupLink,sql,sqlMany,one,scan,expectNoSideScroll,YEAR } from './support/qa.mjs';
import { apiSession,call,push,applied,today,shiftDate,termOf,guardianSession,parentGet } from './support/m2.mjs';
import { scopeOf,office,seedRole,seedRegional,openOffice,button,upload } from './support/m3.mjs';

const termDates = (classId,term) => one(`select last_school_day::text as last,opens_on::text as opens,closes_on::text as closes from app.term_dates($1,$2)`,[classId,String(term)]);
const sameSchool = data => ({ school:data.school,coordinator:data.coordinator,director:data.director,colleague:data.colleague,math:data.math,serbian:data.serbian });
const weekdayOf = iso => (new Date(iso + 'T12:00Z').getUTCDay() + 6) % 7 + 1;
const next = (iso,weekday) => { let day = iso; while (weekdayOf(day) !== weekday) day = shiftDate(day,1); return day; };

test.describe('CAL school calendar',() => {
  test('CAL-H1 the coordinator marks a day without lessons with the keyboard, the register refuses a lesson on it, then the day is given back',async ({ page,context,request },info) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const scope = scopeOf(data);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    const localDay = today();
    // In Belgrade this instant is shortly after midnight, on the previous UTC date.
    await page.clock.setFixedTime(new Date(shiftDate(localDay,-1)+'T23:30:00Z'));
    await openOffice(page,'Школски календар');
    await scan(page,'S30 calendar');
    await expectNoSideScroll(page);
    const grid = page.getByRole('table',{ name:'Календар' });
    const start = grid.getByRole('button',{ pressed:true });
    await expect(start).toHaveAttribute('id','calendar-' + localDay);
    await start.focus();
    // One day back with the arrow key; the selection and the focus move together.
    await page.keyboard.press('ArrowLeft');
    const day = shiftDate(localDay,-1);
    const chosen = grid.getByRole('button',{ pressed:true });
    await expect(chosen).toBeFocused();
    await expect(chosen).toHaveAttribute('id','calendar-' + day);
    await page.getByLabel('Врста дана').selectOption({ label:'Без наставе' });
    await button(page,'Сачувај измену').click();
    await expect(page.getByRole('status')).toHaveText('Сачувано.');
    await expect(grid.getByRole('button',{ name:new RegExp('Без наставе · Школска измена') })).toHaveCount(1);
    const refused = await push(request,teacher,scope,{ type:'lesson',assignment:data.assignment,date:day,period:1,block:false,topic:'Час на нерадни дан',absences:[] });
    expect(refused.status).toBe('rejected');
    await button(page,'Врати национални календар').click();
    await expect(grid.getByRole('button',{ name:new RegExp('Школска измена') })).toHaveCount(0);
    await applied(request,teacher,scope,{ type:'lesson',assignment:data.assignment,date:day,period:1,block:false,topic:'Час',absences:[] });
    const trail = sql("select action from audit_log where school_id=$1 and table_name='calendar_days' order by id",[data.school]).map(row => row.action);
    expect(trail).toEqual(['insert','delete']);
    if (info.project.name === 'mobile') await expectNoSideScroll(page);
  });

  test('CAL-E1 rules of a school change: inside the year, a working Saturday only on a Saturday, with the day it follows',async ({ request }) => {
    const data = seedTeacher();
    const desk = office(request,apiSession(data.coordinator),scopeOf(data));
    const year = termOf();
    const saturday = next(today(),6);
    const cases = [
      [{ date:shiftDate(year.ends_on,1),kind:'holiday' },409],[{ date:shiftDate(year.starts_on,-1),kind:'school' },409],
      [{ date:next(today(),3),kind:'saturday_as',weekday:1 },409],[{ date:saturday,kind:'saturday_as' },409],
      [{ date:saturday,kind:'holiday',weekday:2 },409],[{ date:saturday,kind:'saturday_as',weekday:6 },400],
      [{ date:'2027-02-30',kind:'holiday' },400],[{ date:saturday,kind:'vikend' },400],
      [{ date:saturday,kind:'saturday_as',weekday:3 },200],[{ date:saturday,kind:'saturday_as',weekday:3 },200],[{ date:saturday,kind:'saturday_as',weekday:4 },200],
    ];
    for (const [input,status] of cases) expect((await desk.post('calendar',input)).status,JSON.stringify(input)).toBe(status);
    expect((await desk.get('calendar')).body.filter(row => row.local)).toEqual([{ day:saturday,kind:'saturday_as',follows_weekday:4,local:true }]);
    expect((await desk.post('calendar/remove',{ date:saturday })).status).toBe(200);
    expect((await desk.post('calendar/remove',{ date:saturday })).status,'removing twice is harmless').toBe(200);
    expect((await desk.get('calendar')).body.filter(row => row.local)).toEqual([]);
  });

  test('CAL-N1 only the coordinator writes; the director reads; nobody else sees the calendar office',async ({ request }) => {
    const data = seedTeacher();
    const other = seedTeacher();
    const scope = scopeOf(data);
    const desk = office(request,apiSession(data.coordinator),scope);
    const people = { director:[apiSession(data.director),200],teacher:[apiSession(data.teacher),403],pedagogue:[seedRole(data.school,'pedagogue'),403],
      secretary:[seedRole(data.school,'secretary'),403],region:[seedRegional(),403],'other coordinator':[apiSession(other.coordinator),403] };
    for (const [name,[who,read]] of Object.entries(people)) {
      expect((await desk.get('calendar',{},who)).status,name + ' reads').toBe(read);
      expect((await desk.post('calendar',{ date:today(),kind:'holiday' },who)).status,name + ' writes').toBe(403);
      expect((await desk.post('calendar/remove',{ date:today() },who)).status,name + ' removes').toBe(403);
    }
    expect(one('select count(*)::int as count from calendar_days where school_id=$1',[data.school]).count).toBe(0);
  });

  test('CAL-E2 one coordinator cannot move the term closing window by changing the calendar',async ({ request }) => {
    const data = seedTeacher({ pupils:[['Ђорђе','Џајић']] });
    const scope = scopeOf(data);
    const coordinator=apiSession(data.coordinator);
    const desk=office(request,coordinator,scope);
    const teacher = apiSession(data.teacher);
    const year = termOf();
    const before = termDates(data.classId,1);
    // The window is open today, as the national calendar says.
    expect(before.opens <= today() && today() <= before.closes).toBe(true);
    // One more "school day" on the last day of the term, entered by the coordinator alone.
    const day=shiftDate(year.term2,-1);
    expect((await desk.post('calendar',{date:day,kind:'school'})).status).toBe(409);
    const csv=await upload(request,coordinator,scope,'calendar','date,kind,weekday\n'+day+',school,');
    expect(csv.body).toMatchObject({committed:false,rows:[{error:'calendar_term_locked'}]});
    const after = termDates(data.classId,1);
    expect.soft(after,'window after the coordinator added a school day at the end of the term').toEqual(before);
    const council = await push(request,teacher,scope,{ type:'council_open',classId:data.classId,term:1,date:today() });
    expect(council.status,'the class council can still open today: ' + council.reason).toBe('applied');
  });

  test('CAL-E3 calendar changes cannot open the second-term window on the first day of that term',async ({ request }) => {
    const data = seedTeacher({ pupils:[['Ђорђе','Џајић']] });
    const desk = office(request,apiSession(data.coordinator),scopeOf(data));
    const year = termOf();
    const before = termDates(data.classId,2);
    const national = sql('select day::text from calendar_days where school_year_id=$1 and school_id is null and day>=$2',[YEAR,year.term2]).map(row => row.day);
    for (const day of national) expect((await desk.post('calendar',{ date:day,kind:'holiday' })).status).toBe(200);
    expect((await desk.post('calendar',{ date:shiftDate(year.term2,1),kind:'school' })).status).toBe(200);
    const after = termDates(data.classId,2);
    // Today: last day = second day of the term, so the council may sit and close from the first day of the term.
    expect(after.opens > year.term2,'the window opens after the term has started (opens ' + after.opens + ', term starts ' + year.term2 + ')').toBe(true);
    expect(after).toEqual(before);
    const director=apiSession(data.director);
    const pending=(await desk.get('calendar/proposals',{},director)).body;
    expect(pending.some(row=>row.kind==='holiday')).toBe(true);
    const removal=pending.find(row=>row.day===before.last);
    expect(removal).toBeDefined();
    expect((await desk.post('calendar/approve',{id:removal.id},director)).body.error).toBe('calendar_invalid_window');
  });

  test('CAL-E3b a different director can approve a viable second-term boundary',async ({ request })=>{
    const data=seedTeacher();
    const scope=scopeOf(data);
    const coordinator=apiSession(data.coordinator);
    const director=apiSession(data.director);
    const desk=office(request,coordinator,scope);
    const before=termDates(data.classId,2);
    const opening=termOf().term2;
    const startProposal=await desk.post('calendar',{date:opening,kind:'holiday'});
    expect(startProposal.body.action).toBe('proposed');
    expect((await desk.get('calendar')).body.some(row=>row.day===opening&&row.local)).toBe(false);
    const next=shiftDate(before.last,1);
    expect((await desk.post('calendar',{date:next,kind:'school'})).body.action).toBe('proposed');
    const {id}=(await desk.get('calendar/proposals')).body.find(row=>row.day===next);
    expect((await desk.post('calendar/approve',{id})).status).toBe(403);
    expect(termDates(data.classId,2)).toEqual(before);
    expect((await desk.post('calendar/approve',{id},director)).status).toBe(200);
    expect(termDates(data.classId,2).last).toBe(next);
  });

  test('CAL-E4 a day that already has recorded lessons is not turned into a day without lessons silently',async ({ request }) => {
    const data = seedTeacher();
    const scope = scopeOf(data);
    const day = shiftDate(today(),-2);
    await applied(request,apiSession(data.teacher),scope,{ type:'lesson',assignment:data.assignment,date:day,period:1,block:false,topic:'Одржан час',absences:[] });
    const change = await office(request,apiSession(data.coordinator),scope).post('calendar',{ date:day,kind:'holiday' });
    expect(change.status).toBe(409);
  });
});

test.describe('TT timetable editor',() => {
  test('TT-H1 the coordinator adds a lesson, meets a clash, publishes; families see only the published version',async ({ page,context,request,guard },info) => {
    test.setTimeout(120000);
    guard.allow(/status of 409/);
    const data = seedTeacher();
    const second = seedTeacher({ place:sameSchool(data) });
    const clash = randomUUID();
    sql('insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) values($1,$2,$3,$4,$5)',[clash,data.school,second.classId,data.serbian,data.teacher]);
    const parent = guardianSession(data.students[0].id);
    const mobile = info.project.name === 'mobile';
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await openOffice(page,'Распоред часова');
    await scan(page,'S29 timetable, empty');
    await page.getByLabel('Избор приказа').selectOption({ label:data.label });
    if (mobile) {
      // The day list replaces the grid on a phone.
      await expect(page.getByRole('table',{ name:'Недељни распоред' })).toBeHidden();
      await button(page,'Уреди · 2').click();
    } else {
      const cell = page.getByRole('button',{ name:'Понедељак · Час 1 · Слободно' });
      await cell.focus();
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('button',{ name:'Понедељак · Час 2 · Слободно' })).toBeFocused();
      await page.keyboard.press('Enter');
    }
    const form = page.locator('form').filter({ has:page.getByRole('heading',{ name:'Нови термин' }) });
    await form.getByLabel('Задужење').selectOption({ label:data.label + ' · Математика · Проба Проверић' });
    await form.getByLabel('Учионица').fill('Кабинет 12');
    await scan(page,'S29 timetable, new slot');
    await button(page,'Сачувај термин').click();
    await expect(page.getByRole('status')).toHaveText('Сачувано.');
    const text = 'МАТ · П. Проверић · Кабинет 12';
    if (mobile) await expect(page.getByRole('row',{ name:new RegExp('^2 ' + text) })).toBeVisible();
    else await expect(page.getByRole('button',{ name:'Понедељак · Час 2 · ' + text })).toBeVisible();
    await expectNoSideScroll(page);
    // The same teacher in another class at the same time.
    await button(page,'Додај термин').click();
    const again = page.locator('form').filter({ has:page.getByRole('heading',{ name:'Нови термин' }) });
    await again.getByLabel('Задужење').selectOption({ label:second.label + ' · Српски језик · Проба Проверић' });
    await again.getByLabel('Час').fill('2');
    await button(page,'Сачувај термин').click();
    await expect(page.getByRole('status')).toHaveText('Проверите датуме и могуће преклапање записа.');
    await button(page,'Одустани').click();
    // Nothing reaches families before publication.
    const child = '/children/' + data.students[0].id + '/schoolwork';
    expect((await parentGet(request,parent,child)).body.timetable).toEqual([]);
    await button(page,'Објави распоред').click();
    await expect(page.getByText('Ова верзија распореда ће бити видљива породицама.')).toBeVisible();
    await button(page,'Потврди објаву').click();
    await expect(page.getByText('Последња објављена верзија · 1')).toBeVisible();
    const seen = await parentGet(request,parent,child,result => result.body?.timetable?.length === 1);
    expect(seen.body.timetable).toHaveLength(1);
    expect(seen.body.timetable[0]).toMatchObject({ weekday:1,period_no:2 });
  });

  test('TT-E1 clashes are refused in the database: teacher, class, group against the whole class, room, overlapping dates',async ({ request }) => {
    const data = seedTeacher();
    const second = seedTeacher({ place:sameSchool(data) });
    const third = seedTeacher({ place:sameSchool(data) });
    const scope = scopeOf(data);
    const desk = office(request,apiSession(data.coordinator),scope);
    const from = shiftDate(today(),-14);
    const slot = (assignment,weekday,period,extra = {}) => desk.post('timetable',{ assignment,weekday,period,shift:'morning',from,...extra });
    const sameTeacher = randomUUID(),g1 = (await desk.post('groups',{ class:data.classId,name:'Група 1' })).body.id,g2 = (await desk.post('groups',{ class:data.classId,name:'Група 2' })).body.id;
    const a1 = randomUUID(),a2 = randomUUID();
    sqlMany([
      ['insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) values($1,$2,$3,$4,$5)',[sameTeacher,data.school,second.classId,data.serbian,data.teacher]],
      ['insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id,group_id) values($1,$2,$3,$4,$5,$6)',[a1,data.school,data.classId,data.serbian,data.colleague,g1]],
      ['insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id,group_id) values($1,$2,$3,$4,$5,$6)',[a2,data.school,data.classId,data.serbian,second.teacher,g2]],
    ]);
    expect((await slot(data.assignment,1,1,{ room:'12' })).body).toEqual({ changed:true });
    expect((await slot(data.assignment,1,1,{ room:'12' })).body,'the same slot twice').toEqual({ changed:false });
    expect((await slot(sameTeacher,1,1,{ room:'13' })).status,'one teacher in two classes').toBe(409);
    expect((await slot(second.assignment,1,1,{ room:'12' })).status,'one room for two classes').toBe(409);
    expect((await slot(second.assignment,1,1,{ room:'13' })).status,'another room, another teacher').toBe(200);
    expect((await slot(a1,2,1,{ room:'21' })).status,'group 1').toBe(200);
    expect((await slot(a2,2,1,{ room:'22' })).status,'group 2 at the same time').toBe(200);
    expect((await slot(data.assignment,2,1)).status,'the whole class while its groups have lessons').toBe(409);
    expect((await slot(third.assignment,3,1,{ room:'Сала' })).status).toBe(200);
    expect((await slot(second.assignment,3,1,{ room:'сала' })).status,'room names ignore letter case').toBe(409);
    expect((await slot(data.assignment,1,1,{ shift:'afternoon' })).status,'the other shift is another slot').toBe(200);
    expect((await desk.post('timetable',{ assignment:data.assignment,weekday:4,period:1,shift:'morning',from:today(),to:shiftDate(today(),-1) })).status,'ends before it starts').toBe(409);
    expect((await desk.post('timetable',{ assignment:data.assignment,weekday:5,period:1,shift:'morning',from,to:today() })).status).toBe(200);
    expect((await desk.post('timetable',{ assignment:data.assignment,weekday:5,period:1,shift:'morning',from:today() })).status,'dates overlap by one day').toBe(409);
    expect((await desk.post('timetable',{ assignment:data.assignment,weekday:5,period:1,shift:'morning',from:shiftDate(today(),1) })).status,'the next version of the slot').toBe(200);
    const other = seedTeacher();
    expect((await slot(other.assignment,6,1)).status,'an assignment of another school').toBe(409);
    for (const bad of [{ weekday:7 },{ weekday:0 },{ period:13 },{ period:-1 },{ shift:'night' },{ room:'x'.repeat(81) },{ from:'2026-02-30' }]) {
      expect((await desk.post('timetable',{ assignment:data.assignment,weekday:6,period:5,shift:'morning',from,...bad })).status,JSON.stringify(bad)).toBe(400);
    }
    const year = termOf();
    expect((await desk.post('timetable',{ assignment:data.assignment,weekday:6,period:5,shift:'morning',from:shiftDate(year.starts_on,-1) })).status,'before the year').toBe(409);
  });

  test('TT-E2 the same room written in the other script is the same room',async ({ request }) => {
    const data = seedTeacher();
    const second = seedTeacher({ place:sameSchool(data) });
    const desk = office(request,apiSession(data.coordinator),scopeOf(data));
    const from = shiftDate(today(),-14);
    expect((await desk.post('timetable',{ assignment:data.assignment,weekday:3,period:1,shift:'morning',room:'Сала',from })).status).toBe(200);
    expect((await desk.post('timetable',{ assignment:second.assignment,weekday:3,period:1,shift:'morning',room:'Sala',from })).status).toBe(409);
  });

  test('TT-E3 publication is versioned and repeatable; the draft stays private; lessons written against the old version survive',async ({ request }) => {
    const data = seedTeacher();
    const scope = scopeOf(data);
    const desk = office(request,apiSession(data.coordinator),scope);
    const teacher = apiSession(data.teacher);
    const from = shiftDate(today(),-14);
    const live = () => one('select count(*)::int as count from timetable_slots where school_id=$1',[data.school]).count;
    expect((await desk.post('timetable',{ assignment:data.assignment,weekday:1,period:1,shift:'morning',from })).body).toEqual({ changed:true });
    expect(live()).toBe(0);
    expect((await desk.post('timetable/publish')).body).toEqual({ version:1 });
    expect((await desk.post('timetable/publish')).body,'nothing changed').toEqual({ version:1 });
    expect(live()).toBe(1);
    await applied(request,teacher,scope,{ type:'lesson',assignment:data.assignment,date:today(),period:1,block:false,topic:'Час по распореду',absences:[] });
    const { id } = (await desk.get('timetable')).body.slots[0];
    expect((await desk.post('timetable',{ id,assignment:data.assignment,weekday:1,period:3,shift:'morning',from })).body).toEqual({ changed:true });
    expect(one('select period_no from timetable_slots where school_id=$1',[data.school]).period_no,'families still see period 1').toBe(1);
    expect((await desk.post('timetable/publish')).body).toEqual({ version:2 });
    expect(one('select period_no from timetable_slots where school_id=$1',[data.school]).period_no).toBe(3);
    expect((await desk.post('timetable/remove',{ id })).body).toEqual({ changed:true });
    expect((await desk.post('timetable/remove',{ id })).body).toEqual({ changed:false });
    expect((await desk.post('timetable/publish')).body).toEqual({ version:3 });
    expect(live()).toBe(0);
    expect(one('select count(*)::int as count from lessons where school_id=$1 and deleted_at is null',[data.school]).count).toBe(1);
    const versions = sql('select version,jsonb_array_length(slots) as slots from app.timetable_versions where school_id=$1 order by version',[data.school]);
    expect(versions).toEqual([{ version:0,slots:0 },{ version:1,slots:1 },{ version:2,slots:1 },{ version:3,slots:0 }]);
    for (const [name,who] of [['director',apiSession(data.director)],['teacher',teacher],['secretary',seedRole(data.school,'secretary')]]) {
      expect((await desk.post('timetable/publish',{},who)).status,name + ' publishes').toBe(403);
      expect((await desk.post('timetable',{ assignment:data.assignment,weekday:1,period:1,shift:'morning',from },who)).status,name + ' edits').toBe(403);
    }
    expect((await desk.get('timetable',{},apiSession(data.director))).status,'the director reads the editor').toBe(200);
  });
});

test.describe('GRP groups',() => {
  test('GRP-H1 the coordinator makes a group and sets membership by date on the screen',async ({ page,context }) => {
    const data = seedTeacher();
    const year = termOf();
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await openOffice(page,'Групе');
    await page.getByRole('combobox',{name:'Одељење',exact:true}).selectOption({ label:data.label });
    await page.getByLabel('Назив групе').fill('Енглески језик, почетна група');
    await button(page,'Додај групу').click();
    await expect(page.getByRole('status')).toHaveText('Сачувано.');
    await page.getByLabel('Ученик').selectOption({ label:'Љиљана Њежић' });
    await page.getByLabel('Члан до').fill(shiftDate(today(),10));
    await scan(page,'S14 groups');
    await expectNoSideScroll(page);
    await button(page,'Сачувај чланство').click();
    await expect(page.getByRole('row',{ name:/Љиљана Њежић/ })).toBeVisible();
    const member = one(`select m.starts_on::text,m.ends_on::text from class_group_members m join students s on s.id=m.student_id where m.school_id=$1 and s.first_name='Љиљана'`,[data.school]);
    expect(member).toEqual({ starts_on:year.starts_on,ends_on:shiftDate(today(),10) });
  });

  test('GRP-E1 membership dates decide who the group teacher sees and for whom an absence counts',async ({ request }) => {
    const data = seedTeacher();
    const other = seedTeacher();
    const scope = scopeOf(data);
    const desk = office(request,apiSession(data.coordinator),scope);
    const group = (await desk.post('groups',{ class:data.classId,name:'Група А' })).body.id;
    expect((await desk.post('groups',{ class:data.classId,name:'Група А' })).body.id,'the same name is the same group').toBe(group);
    expect((await desk.post('groups',{ class:other.classId,name:'Туђа' })).status,'a class of another school').toBe(404);
    expect((await desk.post('groups',{ class:data.classId,name:' ' })).status).toBe(400);
    const assignment = randomUUID();
    sql('insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id,group_id) values($1,$2,$3,$4,$5,$6)',[assignment,data.school,data.classId,data.serbian,data.colleague,group]);
    const [left,current,future,never] = data.students.map(pupil => pupil.id);
    const member = (student,from,to) => desk.post('group-members',{ group,student,from,...(to ? { to } : {}) });
    expect((await member(left,shiftDate(today(),-30),shiftDate(today(),-1))).status).toBe(200);
    expect((await member(current,shiftDate(today(),-30))).status).toBe(200);
    expect((await member(future,shiftDate(today(),5))).status).toBe(200);
    expect((await member(other.students[0].id,today())).status,'a pupil of another school').toBe(409);
    expect((await member(never,today(),shiftDate(today(),-1))).status,'ends before it starts').toBe(409);
    expect((await member(never,shiftDate(today(),-400))).status,'before the enrolment').toBe(409);
    expect((await desk.post('group-members',{ group:randomUUID(),student:never,from:today() })).status).toBe(404);
    const colleague = apiSession(data.colleague);
    const roster = await call(request,colleague,'GET','/classes/' + data.classId + '/roster?assignment=' + assignment);
    expect(roster.body.map(pupil => pupil.id),'only the member of today').toEqual([current]);
    // A lesson from the time when the first pupil was a member still takes that pupil's absence; today's does not.
    const then = await applied(request,colleague,scope,{ type:'lesson',assignment,date:shiftDate(today(),-5),period:2,block:false,topic:'Група',absences:[left,current] });
    const now = await applied(request,colleague,scope,{ type:'lesson',assignment,date:today(),period:2,block:false,topic:'Група',absences:[left,current] });
    const absent = lesson => sql('select student_id from absences where lesson_id=$1',[lesson]).map(row => row.student_id).sort();
    expect(absent(then)).toEqual([left,current].sort());
    expect(absent(now)).toEqual([current]);
    for (const [name,who,status] of [['director',apiSession(data.director),200],['teacher',apiSession(data.teacher),403],['region',seedRegional(),403]]) {
      expect((await desk.get('groups',{},who)).status,name + ' reads').toBe(status);
      expect((await desk.post('groups',{ class:data.classId,name:'Нова' },who)).status,name + ' writes').toBe(403);
    }
  });
});
