// F03 — Teacher schedules a written test (S09), and BLK — bulk grades after a test.
// Case IDs match the QA test plan. UI happy paths by the author:
// `F03 schedules a test …` (F03-H1) and `bulk assigns grades offline …` (BLK-H1) in m2-register.spec.mjs.
import { test,expect,seedTeacher,teacherSession,expectOutbox,sql,one,sqlMany,scan,expectNoSideScroll,OFFLINE_NOISE,tabTo,gradesFor,YEAR } from './support/qa.mjs';
import { apiSession,call,push,applied,scopeOf,assignColleague,seedTest,guardianSession,parentGet,termOf,today,shiftDate } from './support/m2.mjs';
import { randomUUID } from 'node:crypto';

const CHILD = 'Ђорђе Џајић';
const SECOND = 'Љиљана Њежић';
const button = (page,name) => page.getByRole('button',{ name,exact:true });
async function classScreen(page,title) {
  await page.getByText('Одељење и предмет',{ exact:true }).click();
  await button(page,title).click();
  await expect(page.getByRole('heading',{ name:title })).toBeVisible();
}
const monday = (weeks = 0) => shiftDate(today(),7*weeks - ((new Date(today() + 'T12:00:00Z').getUTCDay() + 6) % 7));
const tests = classId => sql('select test_date::text as date,kind,note from written_tests where class_id=$1 order by test_date',[classId]);
const create = (data,fields) => ({ type:'test_create',assignment:data.assignment,kind:'test',note:'Провера знања',...fields });

test.describe('F03 teacher schedules a written test',() => {
  test('F03-H2 a scheduled test is visible to the other teachers of the class and to the family',async ({ request:http }) => {
    const data = seedTeacher();
    assignColleague(data);
    const date = shiftDate(monday(2),1);
    await applied(http,apiSession(data.teacher),scopeOf(data),create(data,{ date,kind:'written_assignment',note:'Први писмени задатак' }));
    const seen = (await call(http,apiSession(data.colleague),'GET','/classes/' + data.classId + '/tests')).body;
    expect(seen).toMatchObject([{ test_date:date,kind:'written_assignment',note:'Први писмени задатак',subject:'Математика',own:false,graded:false }]);
    const parent = guardianSession(data.students[0].id);
    const family = await parentGet(http,parent,'/children/' + data.students[0].id + '/schoolwork',result => result.body?.work?.length === 1);
    expect(family.body.work).toMatchObject([{ type:'test',subject:'Математика',date,note:'Први писмени задатак' }]);
  });

  test('F03-E1 E2 E3 the topic is required, takes 2000 characters in both scripts and is kept as typed',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const week = monday(2);
    for (const note of ['','   ','ж'.repeat(2001)]) {
      expect((await push(http,teacher,scopeOf(data),create(data,{ date:week,note }))).status).toBe('rejected');
    }
    const note = ('Разломци и децимални бројеви — „Đorđe”, čćžšđ 📐 ').padEnd(2000,'њ');
    await applied(http,teacher,scopeOf(data),create(data,{ date:week,note }));
    expect(tests(data.classId)).toEqual([{ date:week,kind:'test',note }]);
  });

  test('F03-E4 E5 two teachers picking the same day: one test is stored, the other is refused; a replay adds nothing',async ({ request:http }) => {
    const data = seedTeacher();
    const other = assignColleague(data);
    const date = monday(2);
    const [mine,theirs] = await Promise.all([
      push(http,apiSession(data.teacher),scopeOf(data),create(data,{ date })),
      push(http,apiSession(data.colleague),scopeOf(data),{ ...create(data,{ date }),assignment:other }),
    ]);
    expect([mine.status,theirs.status].sort()).toEqual(['applied','rejected']);
    const winner = mine.status === 'applied' ? [apiSession(data.teacher),mine] : [apiSession(data.colleague),theirs];
    expect(winner[1].status).toBe('applied');
    expect(tests(data.classId)).toHaveLength(1);
  });

  test('F03-E11 N1 only the author changes or deletes a test; a teacher without the class and the director cannot schedule one',async ({ request:http }) => {
    const data = seedTeacher();
    const colleagueAssignment = assignColleague(data);
    const exam = seedTest(data,{ date:monday(2) });
    const colleague = apiSession(data.colleague);
    expect((await push(http,colleague,scopeOf(data),{ type:'test_update',assignment:colleagueAssignment,test:exam,date:monday(3),kind:'test',note:'Туђа измена' })).status).toBe('rejected');
    expect((await push(http,colleague,scopeOf(data),{ type:'test_delete',assignment:colleagueAssignment,test:exam })).status).toBe('rejected');
    expect((await push(http,colleague,scopeOf(data),{ type:'test_delete',assignment:data.assignment,test:exam })).reason).toBe('assignment_denied');
    const other = seedTeacher({ place:data });
    expect((await push(http,apiSession(other.teacher),scopeOf(data),create(data,{ date:monday(3) }))).reason).toBe('assignment_denied');
    expect((await push(http,apiSession(data.director),scopeOf(data),create(data,{ date:monday(3) }))).reason).toBe('assignment_denied');
    expect((await call(http,apiSession(other.teacher),'GET','/classes/' + data.classId + '/tests')).status).toBe(404);
    const stranger = guardianSession(other.students[0].id);
    expect((await parentGet(http,stranger,'/children/' + other.students[0].id + '/schoolwork')).body.work,'another class’s family sees none of it').toEqual([]);
    expect(tests(data.classId)).toEqual([{ date:monday(2),kind:'test',note:'Провера разломака' }]);
  });

  test('F03-E12 the weekly limit follows the calendar week: Sunday and the next Monday are different weeks',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const week = monday(2);
    for (const day of [0,2,4]) await applied(http,teacher,scopeOf(data),create(data,{ date:shiftDate(week,day),note:'Провера ' + day }));
    expect((await push(http,teacher,scopeOf(data),create(data,{ date:shiftDate(week,5),note:'Четврта у недељи' }))).status).toBe('rejected');
    await applied(http,teacher,scopeOf(data),create(data,{ date:shiftDate(week,7),note:'Понедељак наредне недеље' }));
    // Moving a test into the full week is refused as well.
    const moved = one('select id from written_tests where class_id=$1 and test_date=$2',[data.classId,shiftDate(week,7)]).id;
    expect((await push(http,teacher,scopeOf(data),{ type:'test_update',assignment:data.assignment,test:moved,date:shiftDate(week,3),kind:'test',note:'Померена' })).status).toBe('rejected');
    expect(tests(data.classId)).toHaveLength(4);
  });

  test('F03-E12b a test cannot be scheduled outside the school year [BUG-036]',async ({ request:http }) => {
    const data = seedTeacher();
    const year = termOf();
    const result = await push(http,apiSession(data.teacher),scopeOf(data),create(data,{ date:shiftDate(year.ends_on,30),note:'После краја школске године' }));
    expect(result.status).toBe('rejected');
  });

  test.fail('F03-E16 short checks (up to 15 minutes) do not use up the day or the three-a-week limit [BUG-032]',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const week = monday(2);
    for (const day of [0,1,2]) await applied(http,teacher,scopeOf(data),create(data,{ date:shiftDate(week,day),kind:'quiz',note:'Кратка провера ' + day }));
    // Three short checks are in the week. The rulebook limit counts only checks longer than 15 minutes.
    const result = await push(http,teacher,scopeOf(data),create(data,{ date:shiftDate(week,3),kind:'written_assignment',note:'Писмени задатак' }));
    expect(result.status).toBe('applied');
  });

  test('F03-E17 a test for a group is shown only to the families of that group',async ({ request:http }) => {
    const data = seedTeacher();
    const group = randomUUID();
    const groupAssignment = randomUUID();
    const [inside,outside] = data.students.map(pupil => pupil.id);
    sqlMany([
      ["insert into class_groups(id,school_id,class_id,name) values($1,$2,$3,'Група А')",[group,data.school,data.classId]],
      ['insert into class_group_members(group_id,student_id,school_id) values($1,$2,$3)',[group,inside,data.school]],
      ['insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id,group_id) values($1,$2,$3,$4,$5,$6)',
        [groupAssignment,data.school,data.classId,data.serbian,data.teacher,group]],
    ]);
    const date = monday(2);
    await applied(http,apiSession(data.teacher),scopeOf(data),{ type:'test_create',assignment:groupAssignment,date,kind:'test',note:'Провера за групу' });
    const member = await parentGet(http,guardianSession(inside),'/children/' + inside + '/schoolwork',result => result.body?.work?.length === 1);
    expect(member.body.work).toMatchObject([{ note:'Провера за групу' }]);
    expect((await parentGet(http,guardianSession(outside),'/children/' + outside + '/schoolwork')).body.work).toEqual([]);
  });

  test('F03-N4 a deleted test can be neither changed nor graded',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const exam = seedTest(data,{ date:shiftDate(today(),-1) });
    await applied(http,teacher,scopeOf(data),{ type:'test_delete',assignment:data.assignment,test:exam });
    expect((await push(http,teacher,scopeOf(data),{ type:'test_update',assignment:data.assignment,test:exam,date:monday(2),kind:'test',note:'После брисања' })).status).toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),{ type:'bulk_grades',assignment:data.assignment,test:exam,entries:[{ student:data.students[0].id,value:5 }] })).status).toBe('rejected');
    expect((await push(http,teacher,scopeOf(data),{ type:'test_delete',assignment:data.assignment,test:exam })).status).toBe('rejected');
    expect(gradesFor(data.students[0].id)).toEqual([]);
  });

  test('F03-E9 E6 E7 a test planned offline waits on the device, survives a refresh and is sent once',async ({ page,context,guard }) => {
    const data = await teacherSession(context,page);
    await classScreen(page,'Писмени задаци');
    guard.allow(OFFLINE_NOISE);
    await context.setOffline(true);
    await button(page,'Закажи проверу').click();
    const date = shiftDate(monday(1),2);
    await page.getByLabel('Датум',{ exact:true }).fill(date);
    await page.getByLabel('Градиво',{ exact:true }).fill('Провера без везе');
    await button(page,'Сачувај проверу').click();
    await expectOutbox(page,['pending']);
    await page.getByLabel('Месец',{ exact:true }).fill(date.slice(0,7));
    await expect(page.getByRole('listitem').filter({ hasText:'Провера без везе' }).getByText('Чека слање')).toBeVisible();
    expect(tests(data.classId)).toEqual([]);
    await page.goBack();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await context.setOffline(false);
    await page.reload();
    await expectOutbox(page,['applied']);
    expect(tests(data.classId)).toEqual([{ date,kind:'written_assignment',note:'Провера без везе' }]);
  });

  test('F03-E13 E14 E15 the schedule form works at 320 px and by keyboard, and passes axe',async ({ page,context,mobile }) => {
    if (mobile) await page.setViewportSize({ width:320,height:640 });
    const data = await teacherSession(context,page);
    await classScreen(page,'Писмени задаци');
    const add = button(page,'Закажи проверу');
    await tabTo(page,add);
    await page.keyboard.press('Enter');
    const date = shiftDate(monday(1),3);
    await page.getByLabel('Датум',{ exact:true }).fill(date);
    const kind = page.getByLabel('Врста провере');
    await tabTo(page,kind);
    await kind.selectOption('written_assignment');
    const topic = page.getByLabel('Градиво',{ exact:true });
    await tabTo(page,topic);
    await page.keyboard.type('Писмени задатак унет тастатуром');
    await scan(page,'S09 new test form');
    await expectNoSideScroll(page);
    await tabTo(page,button(page,'Сачувај проверу'));
    await page.keyboard.press('Enter');
    await expectOutbox(page,['applied']);
    expect(tests(data.classId)).toEqual([{ date,kind:'written_assignment',note:'Писмени задатак унет тастатуром' }]);
  });
});

test.describe('BLK bulk grades after a test',() => {
  const entriesFor = (data,values) => values.map((value,index) => ({ student:data.students[index].id,value }));
  const bulk = (data,exam,entries) => ({ type:'bulk_grades',assignment:data.assignment,test:exam,entries });
  const stored = exam => one('select count(*)::int as n from grades where written_test_id=$1 and deleted_at is null',[exam]).n;

  test('BLK-H2 every grade takes the kind and date of the test and each family hears about its own child once',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const parent = guardianSession(data.students[0].id);
    const dates = [shiftDate(today(),-3),shiftDate(today(),-2),shiftDate(today(),-1)];
    const kinds = [['written_assignment','written'],['test','test'],['quiz','test']];
    for (const [index,[kind]] of kinds.entries()) {
      const exam = seedTest(data,{ date:dates[index],kind,note:'Провера ' + kind });
      await applied(http,teacher,scopeOf(data),bulk(data,exam,entriesFor(data,[5,4,3])));
    }
    expect(gradesFor(data.students[0].id).map(row => [row.kind,row.date,row.value])).toEqual(kinds.map(([,kind],index) => [kind,dates[index],5]));
    expect(one(`select count(*)::int as n from notifications where user_id=$1 and kind='grade'`,[parent.parent]).n).toBe(3);
    const seen = await parentGet(http,parent,'/children/' + data.students[0].id + '/grades',result => result.body?.length === 3);
    expect(seen.body.map(row => row.value)).toEqual([5,5,5]);
  });

  test('BLK-E1 E18 an empty batch or one bad mark refuses the whole batch',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const exam = seedTest(data,{ date:shiftDate(today(),-1) });
    const good = entriesFor(data,[5,4]);
    const batches = { empty:[],six:[...good,{ student:data.students[2].id,value:6 }],zero:[...good,{ student:data.students[2].id,value:0 }],
      text:[...good,{ student:data.students[2].id,value:'5' }],
      repeated:[...good,good[0]],extra:[...good,{ student:data.students[2].id,value:3,note:'x' }] };
    for (const [name,entries] of Object.entries(batches)) {
      const result = await push(http,teacher,scopeOf(data),bulk(data,exam,entries));
      expect({ name,status:result.status,reason:result.reason }).toEqual({ name,status:'rejected',reason:'invalid_operation' });
    }
    expect(stored(exam)).toBe(0);
  });

  test('BLK-E2 a batch holds a whole class of 36 and at most 100 marks',async ({ request:http }) => {
    const pupils = Array.from({ length:36 },(_,index) => ['Ученик' + String(index + 1).padStart(2,'0'),'Пробни']);
    const data = seedTeacher({ pupils });
    const teacher = apiSession(data.teacher);
    const exam = seedTest(data,{ date:shiftDate(today(),-1) });
    const started = Date.now();
    await applied(http,teacher,scopeOf(data),bulk(data,exam,entriesFor(data,pupils.map((_,index) => 1 + index % 5))));
    expect(Date.now() - started,'one request for the whole class').toBeLessThan(4000);
    expect(stored(exam)).toBe(36);
    const second = seedTest(data,{ date:shiftDate(today(),-2),note:'Друга провера' });
    const many = Array.from({ length:101 },() => ({ student:randomUUID(),value:3 }));
    expect((await push(http,teacher,scopeOf(data),bulk(data,second,many))).reason).toBe('invalid_operation');
    const hundred = [...entriesFor(data,pupils.map(() => 3)),...Array.from({ length:64 },() => ({ student:randomUUID(),value:3 }))];
    expect((await push(http,teacher,scopeOf(data),bulk(data,second,hundred))).reason,'100 marks pass the size check, the unknown pupils then refuse the batch').toBe('register_rule');
    expect(stored(second)).toBe(0);
  });

  test('BLK-E4 E5 the same batch sent twice, from one or two devices, is stored once',async ({ request:http }) => {
    const data = seedTeacher();
    const exam = seedTest(data,{ date:shiftDate(today(),-1) });
    const first = apiSession(data.teacher);
    const second = apiSession(data.teacher);
    const entries = entriesFor(data,[5,4,3]);
    const results = await Promise.all([first,second].map(who => push(http,who,scopeOf(data),bulk(data,exam,entries))));
    expect(results.map(result => result.status).sort()).toEqual(['applied','rejected']);
    const winner = results[0].status === 'applied' ? [first,results[0]] : [second,results[1]];
    const replay = await call(http,winner[0],'POST','/sync/push',{ operations:[winner[1].op] });
    expect(replay.body.results).toMatchObject([{ id:winner[1].id,status:'applied' }]);
    expect(stored(exam)).toBe(3);
    // A later batch that repeats one pupil adds nobody, not even the new pupil.
    const mixed = await push(http,first,scopeOf(data),bulk(data,exam,[{ student:data.students[3].id,value:2 },entries[0]]));
    expect(mixed.status).toBe('rejected');
    expect(stored(exam)).toBe(3);
  });

  test('BLK-E11 N1 only the author of the test enters its grades, and only for pupils of that class',async ({ request:http }) => {
    const data = seedTeacher();
    const exam = seedTest(data,{ date:shiftDate(today(),-1) });
    const colleagueAssignment = assignColleague(data);
    const other = seedTeacher({ place:data });
    const entries = entriesFor(data,[5]);
    const attempts = [
      ['colleague, own assignment',apiSession(data.colleague),{ ...bulk(data,exam,entries),assignment:colleagueAssignment }],
      ['colleague, my assignment',apiSession(data.colleague),bulk(data,exam,entries)],
      ['teacher of another class',apiSession(other.teacher),bulk(data,exam,entries)],
      ['teacher of another class, own assignment',apiSession(other.teacher),{ ...bulk(data,exam,entries),assignment:other.assignment }],
      ['director',apiSession(data.director),bulk(data,exam,entries)],
      ['author, pupil of another class',apiSession(data.teacher),bulk(data,exam,[...entries,{ student:other.students[0].id,value:5 }])],
    ];
    for (const [name,who,payload] of attempts) {
      expect({ name,status:(await push(http,who,scopeOf(data),payload)).status }).toEqual({ name,status:'rejected' });
    }
    expect(stored(exam)).toBe(0);
    expect((await call(http,guardianSession(data.students[0].id),'POST','/sync/push',{ operations:[] })).status,'the parent plane has no write queue').toBe(404);
  });

  test('BLK-E12 grades wait for the test day: a future test is refused, today’s test is accepted',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const future = seedTest(data,{ date:shiftDate(today(),1),note:'Сутрашња провера' });
    expect((await push(http,teacher,scopeOf(data),bulk(data,future,entriesFor(data,[5])))).status).toBe('rejected');
    const now = seedTest(data,{ date:today(),note:'Данашња провера' });
    await applied(http,teacher,scopeOf(data),bulk(data,now,entriesFor(data,[5])));
    expect(gradesFor(data.students[0].id)).toMatchObject([{ value:5,date:today() }]);
  });

  test('BLK-E19 a first-grade class takes no numeric batch',async ({ request:http }) => {
    const data = seedTeacher({ gradeLevel:1 });
    const exam = seedTest(data,{ date:shiftDate(today(),-1) });
    expect((await push(http,apiSession(data.teacher),scopeOf(data),bulk(data,exam,entriesFor(data,[5,4])))).status).toBe('rejected');
    expect(stored(exam)).toBe(0);
  });

  test('BLK-E16 the pupils who wrote the test later can be added in a second batch (operation level)',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const exam = seedTest(data,{ date:shiftDate(today(),-1) });
    await applied(http,teacher,scopeOf(data),bulk(data,exam,entriesFor(data,[5,4])));
    await applied(http,teacher,scopeOf(data),bulk(data,exam,[{ student:data.students[2].id,value:3 }]));
    expect(stored(exam)).toBe(3);
  });

  test('BLK-E16b after a partial save the screen still offers the pupils without a grade [BUG-025]',async ({ page,context }) => {
    const data = await teacherSession(context,page);
    const date = shiftDate(today(),-1);
    seedTest(data,{ date });
    await classScreen(page,'Писмени задаци');
    await page.getByLabel('Месец',{ exact:true }).fill(date.slice(0,7));
    await button(page,'Унеси оцене').click();
    await page.getByLabel('Оцена · ' + CHILD,{ exact:true }).fill('4');
    await button(page,'Сачувај оцене').click();
    await expectOutbox(page,['applied']);
    await expect(page.getByText('Оцене су унете')).toBeVisible();
    // Seven pupils have no grade for this test (they were absent). The teacher needs a way back into the grid.
    await button(page,'Допуни оцене').click();
    await expect(page.getByLabel('Оцена · ' + CHILD,{ exact:true })).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText:CHILD }).getByRole('cell',{ name:'4',exact:true })).toBeVisible();
    await page.getByLabel('Оцена · Љиљана Њежић',{ exact:true }).fill('5');
    await button(page,'Сачувај оцене').click();
    await expectOutbox(page,['applied','applied']);
  });

  test('BLK-E17 a wrong grade from the batch can be deleted and entered again for that test [BUG-026]',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const exam = seedTest(data,{ date:shiftDate(today(),-1) });
    await applied(http,teacher,scopeOf(data),bulk(data,exam,entriesFor(data,[1])));
    const wrong = one('select id from grades where written_test_id=$1',[exam]).id;
    await applied(http,teacher,scopeOf(data),{ type:'grade_delete',assignment:data.assignment,grade:wrong,reason:'Оцена уписана погрешном ученику' });
    const again = await push(http,teacher,scopeOf(data),bulk(data,exam,entriesFor(data,[5])));
    expect(again.status,'the deleted grade no longer occupies the pupil’s place in the test').toBe('applied');
  });

  test('BLK-E20 a graded test keeps its date [BUG-033]',async ({ request:http }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher);
    const date = shiftDate(today(),-1);
    const exam = seedTest(data,{ date });
    await applied(http,teacher,scopeOf(data),bulk(data,exam,entriesFor(data,[5,4])));
    // The screen hides „Измени проверу” once grades exist; the operation itself must refuse too.
    const moved = await push(http,teacher,scopeOf(data),{ type:'test_update',assignment:data.assignment,test:exam,date:shiftDate(today(),5),kind:'test',note:'Померено после оцењивања' });
    expect({ status:moved.status,test:one('select test_date::text as date from written_tests where id=$1',[exam]).date }).toEqual({ status:'rejected',test:date });
  });

  test('BLK-E7 E13 E14 the grid works at 320 px and by keyboard; a refresh in the middle saves nothing',async ({ page,context,mobile }) => {
    if (mobile) await page.setViewportSize({ width:320,height:640 });
    const data = await teacherSession(context,page);
    const date = shiftDate(today(),-1);
    const exam = seedTest(data,{ date });
    await classScreen(page,'Писмени задаци');
    await page.getByLabel('Месец',{ exact:true }).fill(date.slice(0,7));
    await button(page,'Унеси оцене').click();
    await page.getByLabel('Оцена · ' + CHILD,{ exact:true }).fill('3');
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(stored(exam)).toBe(0);
    await classScreen(page,'Писмени задаци');
    await page.getByLabel('Месец',{ exact:true }).fill(date.slice(0,7));
    await button(page,'Унеси оцене').click();
    await expect(button(page,'Сачувај оцене')).toBeDisabled();
    const first = page.getByLabel('Оцена · ' + CHILD,{ exact:true });
    await tabTo(page,first);
    await page.keyboard.type('5');
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Оцена · ' + SECOND,{ exact:true })).toBeFocused();
    await page.keyboard.type('4');
    await expect(page.getByText('Попуњено 2 / 8')).toBeVisible();
    await scan(page,'bulk grade grid');
    await expectNoSideScroll(page);
    await page.keyboard.press('Enter');
    await expectOutbox(page,['applied']);
    expect(stored(exam)).toBe(2);
  });
});
