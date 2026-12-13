// F05 — Class teacher closes the term (S13 proposals → S23 class council), with the
// minimum-grades warning. Case IDs match the QA test plan. The UI happy paths are
// `F05 warns before the deadline …` (F05-H1) and `F05 first-grade council …` (F05-H2)
// in m2-leadership.spec.mjs.
import { test,expect,seedTeacher,seedLesson,seedGrade,teacherSession,expectOutbox,sql,one,sqlMany,scan,expectNoSideScroll,
  OFFLINE_NOISE,tabTo,YEAR } from './support/qa.mjs';
import { apiSession,call,push,applied,scopeOf,assignColleague,seedTest,guardianSession,parentGet,proposeAll,termOf,today,shiftDate } from './support/m2.mjs';
import { randomUUID } from 'node:crypto';

const TWO = [['Ђорђе','Џајић'],['Љиљана','Њежић']];
const CHILD = 'Ђорђе Џајић';
const SECOND = 'Љиљана Њежић';
const button = (page,name) => page.getByRole('button',{ name,exact:true });
async function classScreen(page,title) {
  await page.getByText('Одељење и предмет',{ exact:true }).click();
  await button(page,title).click();
  await expect(page.getByRole('heading',{ name:title })).toBeVisible();
}
const councils = classId => sql('select term::text as term,status::text as status from class_council_sessions where class_id=$1 order by term',[classId]);
const closing = (council,proposals,data,extra = {}) => ({ type:'council_close',council,minutes:'Записник са седнице одељењског већа.',
  finals:proposals.map(id => ({ proposal_id:id,value:4 })),behaviour:data.students.map(pupil => ({ student_id:pupil.id,value:5 })),...extra });

/** Proposals for every pupil and an open council for term 1, all as the class teacher. */
async function ready(http,options = { pupils:TWO }) {
  const data = seedTeacher(options);
  const teacher = apiSession(data.teacher);
  const proposals = await proposeAll(http,teacher,data);
  const council = await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
  return { data,teacher,proposals,council };
}

test.describe('F05 class teacher closes the term',() => {
  test('F05-H3 the director can close the council of a class and the parent then sees finals and behaviour',async ({ request:http }) => {
    const { data,proposals,council } = await ready(http);
    const parent = guardianSession(data.students[0].id);
    const before = await parentGet(http,parent,'/children/' + data.students[0].id + '/schoolwork');
    expect(before.body.finals,'a proposal is not shown to the family before the council').toEqual([]);
    expect(before.body.behaviour).toEqual([]);
    const director = apiSession(data.director);
    await applied(http,director,scopeOf(data),closing(council,proposals,data,{ finals:proposals.map((id,index) => ({ proposal_id:id,value:index ? 4 : 3 })) }));
    const after = await parentGet(http,parent,'/children/' + data.students[0].id + '/schoolwork',result => result.body?.finals?.length === 1);
    expect(after.body.finals).toMatchObject([{ final_value:3,term:'1',subject:'Математика' }]);
    expect(after.body.behaviour).toEqual([{ student_id:data.students[0].id,term:'1',value:5,descriptive:null }]);
    expect(one('select proposed_value,final_value from final_grades where id=$1',[proposals[0]]),'the council may set a final that differs from the proposal')
      .toEqual({ proposed_value:4,final_value:3 });
  });

  test('F05-E1 the close is refused without minutes, without behaviour, or with a missing final',async ({ request:http }) => {
    const { data,teacher,proposals,council } = await ready(http);
    const attempts = {
      'no minutes':closing(council,proposals,data,{ minutes:undefined }),
      'no behaviour':closing(council,proposals,data,{ behaviour:[] }),
      'one pupil without behaviour':closing(council,proposals,data,{ behaviour:[{ student_id:data.students[0].id,value:5 }] }),
      'one final missing':closing(council,proposals.slice(1),data),
      'no finals':closing(council,[],data),
    };
    for (const [name,payload] of Object.entries(attempts)) {
      expect({ name,status:(await push(http,teacher,scopeOf(data),payload)).status }).toEqual({ name,status:'rejected' });
    }
    expect(councils(data.classId)).toEqual([{ term:'1',status:'open' }]);
    expect(one('select count(*)::int as n from final_grades where class_id=$1 and confirmed_at is not null',[data.classId]).n,'a refused close confirms nothing').toBe(0);
  });

  test('F05-E2 E3 minutes take 2000 characters in both scripts with emoji; longer text is refused',async ({ request:http }) => {
    const { data,teacher,proposals,council } = await ready(http);
    expect((await push(http,teacher,scopeOf(data),closing(council,proposals,data,{ minutes:'ж'.repeat(2001) }))).status).toBe('rejected');
    const minutes = ('Веће је утврдило оцене. Đorđe Džajić — „примерно” 👍 ').padEnd(2000,'ш');
    await applied(http,teacher,scopeOf(data),closing(council,proposals,data,{ minutes }));
    expect(one('select minutes from class_council_sessions where id=$1',[council]).minutes).toBe(minutes);
  });

  test('F05-E4 E5 two tabs: one council per term, one close, one proposal per pupil and subject',async ({ request:http }) => {
    const { data,teacher,proposals,council } = await ready(http);
    const second = apiSession(data.teacher);
    expect((await push(http,second,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() })).status).toBe('rejected');
    expect((await push(http,second,scopeOf(data),{ type:'proposal',assignment:data.assignment,student:data.students[0].id,term:1,value:2 })).status).toBe('rejected');
    const both = await Promise.all([teacher,second].map(who => push(http,who,scopeOf(data),closing(council,proposals,data))));
    expect(both.map(result => result.status).sort()).toEqual(['applied','rejected']);
    expect(councils(data.classId)).toEqual([{ term:'1',status:'closed' }]);
    expect(one('select count(*)::int as n from behaviour_grades where class_id=$1',[data.classId]).n).toBe(2);
  });

  test('F05-E5b replaying the same signed close changes nothing',async ({ request:http }) => {
    const { data,teacher,proposals,council } = await ready(http);
    const first = await push(http,teacher,scopeOf(data),closing(council,proposals,data));
    const again = await call(http,teacher,'POST','/sync/push',{ operations:[first.op] });
    expect(again.body.results).toMatchObject([{ id:first.id,status:'applied' }]);
    expect(one('select count(*)::int as n from behaviour_grades where class_id=$1',[data.classId]).n).toBe(2);
  });

  test('F05-E10 an expired session cannot close the term',async ({ request:http }) => {
    const { data,teacher,proposals,council } = await ready(http);
    sql("update sessions set revoked_at=now() where id=$1",[teacher.session]);
    expect((await push(http,teacher,scopeOf(data),closing(council,proposals,data))).http).toBe(401);
    expect(councils(data.classId)).toEqual([{ term:'1',status:'open' }]);
  });

  test('F05-E11 N1 a subject teacher, another class teacher and a parent cannot open, read in full or close the council',async ({ request:http }) => {
    const { data,proposals,council } = await ready(http);
    const colleagueAssignment = assignColleague(data);
    const colleague = apiSession(data.colleague);
    const other = seedTeacher({ place:data });
    const stranger = apiSession(other.teacher);
    for (const who of [colleague,stranger]) {
      expect((await push(http,who,scopeOf(data),{ type:'council_open',classId:data.classId,term:2,date:today() })).status).toBe('rejected');
      expect((await push(http,who,scopeOf(data),closing(council,proposals,data))).status).toBe('rejected');
    }
    const view = await call(http,colleague,'GET','/classes/' + data.classId + '/term?term=1');
    expect(view.status).toBe(200);
    expect(Object.keys(view.body).sort(),'a subject teacher gets the council and own proposals, not behaviour or measures').toEqual(['council','entries','window']);
    expect(view.body.entries,'Математика proposals are not the colleague’s').toEqual([]);
    expect((await call(http,stranger,'GET','/classes/' + data.classId + '/term?term=1')).status).toBe(404);
    const parent = guardianSession(data.students[0].id);
    expect((await call(http,parent,'GET','/classes/' + data.classId + '/term?term=1')).status).toBe(404);
    // The colleague's subject now also needs a proposal before the class teacher can close.
    const teacher = apiSession(data.teacher);
    expect((await push(http,teacher,scopeOf(data),closing(council,proposals,data))).status,'Српски језик has no proposals yet').toBe('rejected');
    const more = [];
    for (const pupil of data.students) {
      more.push(await applied(http,colleague,scopeOf(data),{ type:'proposal',assignment:colleagueAssignment,student:pupil.id,term:1,value:5 }));
    }
    expect((await push(http,colleague,scopeOf(data),{ type:'proposal',assignment:data.assignment,student:data.students[0].id,term:2,value:5 })).status,
      'no proposal in a subject one does not teach').toBe('rejected');
    await applied(http,teacher,scopeOf(data),closing(council,[...proposals,...more],data));
  });

  test('F05-E12 the council date must lie in the school year and not in the future',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    const year = termOf();
    for (const date of [shiftDate(today(),1),shiftDate(year.starts_on,-1)]) {
      expect((await push(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date })).status).toBe('rejected');
    }
    expect(councils(data.classId)).toEqual([]);
  });

  test('F05-E12b term 2 cannot close in December [BUG-020]',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    const proposals = await proposeAll(http,teacher,data,{ term:2 });
    const open = await push(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:2,date:today() });
    expect(open.reason).toMatch(/^council_window:/);
    // A legacy open sitting can predate the window, but the close still has to fail.
    sql(`insert into class_council_sessions(id,school_id,class_id,term,held_on) values($1,$2,$3,'2',$4)`,
      [open.id,data.school,data.classId,today()]);
    expect((await push(http,teacher,scopeOf(data),closing(open.id,proposals,data))).reason).toMatch(/^council_window:/);
    expect(councils(data.classId)).toEqual([{ term:'2',status:'open' }]);
  });

  test('F05-E12c the first term cannot close on the second day of school [BUG-020]',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    const proposals = await proposeAll(http,teacher,data);
    const year = termOf();
    try {
      sqlMany([
        ['update school_years set starts_on=$2 where id=$1',[YEAR,shiftDate(today(),-1)]],
        ["insert into calendar_days(school_id,school_year_id,day,kind) values($1,$2,$3,'school')",
          [data.school,YEAR,shiftDate(today(),20)]],
      ]);
      const open = await push(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
      expect(open.reason).toMatch(/^council_window:/);
      sql(`insert into class_council_sessions(id,school_id,class_id,term,held_on) values($1,$2,$3,'1',$4)`,
        [open.id,data.school,data.classId,today()]);
      expect((await push(http,teacher,scopeOf(data),closing(open.id,proposals,data))).reason).toMatch(/^council_window:/);
      expect(councils(data.classId)).toEqual([{ term:'1',status:'open' }]);
    } finally {
      sql('update school_years set starts_on=$2 where id=$1',[YEAR,year.starts_on]);
    }
  });

  test('F05-N5 after the close every register entry for that term is refused, from every teacher',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    const grade = seedGrade({ student:data.students[0].id,classId:data.classId,subject:data.math,teacher:data.teacher,value:3 });
    const exam = seedTest(data,{ date:shiftDate(today(),-2) });
    const proposals = await proposeAll(http,teacher,data);
    const council = await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await applied(http,teacher,scopeOf(data),closing(council,proposals,data));
    const pupil = data.students[0].id;
    const entries = {
      lesson:{ type:'lesson',assignment:data.assignment,date:today(),period:1,block:false,topic:'После закључења',absences:[] },
      grade:{ type:'grade',assignment:data.assignment,student:pupil,date:today(),kind:'oral',value:5 },
      correction:{ type:'grade',assignment:data.assignment,student:pupil,date:today(),kind:'oral',value:5,corrects:grade },
      'grade delete':{ type:'grade_delete',assignment:data.assignment,grade,reason:'Погрешан унос' },
      'bulk grades':{ type:'bulk_grades',assignment:data.assignment,test:exam,entries:[{ student:pupil,value:5 }] },
      activity:{ type:'activity',assignment:data.assignment,student:pupil,date:today(),kind:'praise',note:'Похвала' },
      homework:{ type:'homework',assignment:data.assignment,date:today(),note:'Домаћи после закључења' },
      'new test':{ type:'test_create',assignment:data.assignment,date:shiftDate(today(),-5),kind:'test',note:'Накнадна провера' },
      'test delete':{ type:'test_delete',assignment:data.assignment,test:exam },
      proposal:{ type:'proposal',assignment:data.assignment,student:pupil,term:1,value:5 },
      'second council':{ type:'council_open',classId:data.classId,term:1,date:today() },
    };
    for (const [name,payload] of Object.entries(entries)) {
      expect({ name,status:(await push(http,teacher,scopeOf(data),payload)).status }).toEqual({ name,status:'rejected' });
    }
    expect(one(`select (select count(*)::int from lessons where class_id=$1) as lessons,
      (select count(*)::int from grades where class_id=$1 and deleted_at is null) as grades,
      (select count(*)::int from homework where assignment_id=$2) as homework,
      (select count(*)::int from written_tests where class_id=$1) as tests`,[data.classId,data.assignment]))
      .toEqual({ lessons:0,grades:1,homework:0,tests:1 });
    // Another class of the same school is not touched by this close.
    const other = seedTeacher({ place:data,pupils:TWO });
    await applied(http,apiSession(other.teacher),scopeOf(other),{ type:'lesson',assignment:other.assignment,date:today(),period:1,block:false,topic:'Друго одељење ради даље',absences:[] });
  });

  test('F05-N6 a homework for the next term stays possible after the first term is closed',async ({ request:http }) => {
    const { data,teacher,proposals,council } = await ready(http);
    await applied(http,teacher,scopeOf(data),closing(council,proposals,data));
    const next = termOf().term2;
    await applied(http,teacher,scopeOf(data),{ type:'homework',assignment:data.assignment,date:next,due:shiftDate(next,7),note:'За почетак другог полугодишта' });
  });

  test('F05-E16 behaviour is numeric from the second grade and descriptive in the first grade of primary school',async ({ request:http }) => {
    const { data,teacher,proposals,council } = await ready(http);
    const words = data.students.map(pupil => ({ student_id:pupil.id,descriptive:'Примерно се понаша.' }));
    expect((await push(http,teacher,scopeOf(data),closing(council,proposals,data,{ behaviour:words }))).status,'fifth grade takes a number').toBe('rejected');
    await applied(http,teacher,scopeOf(data),closing(council,proposals,data));

    const first = seedTeacher({ pupils:[TWO[0]],gradeLevel:1 });
    const firstTeacher = apiSession(first.teacher);
    const text = await applied(http,firstTeacher,scopeOf(first),{ type:'proposal',assignment:first.assignment,student:first.students[0].id,term:1,descriptive:'Самостално сабира до 20.' });
    expect((await push(http,firstTeacher,scopeOf(first),{ type:'proposal',assignment:first.assignment,student:first.students[0].id,term:2,value:5 })).status,
      'first grade takes no numeric proposal').toBe('rejected');
    const firstCouncil = await applied(http,firstTeacher,scopeOf(first),{ type:'council_open',classId:first.classId,term:1,date:today() });
    const base = { type:'council_close',council:firstCouncil,minutes:'Записник.',finals:[{ proposal_id:text,descriptive:'Самостално сабира до 20.' }] };
    expect((await push(http,firstTeacher,scopeOf(first),{ ...base,behaviour:[{ student_id:first.students[0].id,value:5 }] })).status).toBe('rejected');
    await applied(http,firstTeacher,scopeOf(first),{ ...base,behaviour:[{ student_id:first.students[0].id,descriptive:'Поштује договорена правила.' }] });
  });

  test('F05-E17 minimum grades: 4 per term, 2 when the subject has one lesson a week; deleted and next-term grades do not count',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const program = randomUUID();
    const weekly = assignColleague(data,{ teacher:data.teacher });
    sqlMany([
      ["insert into programs(id,level,code,name,duration) values($1,'primary',$2,'Основна школа',8)",[program,'QA-' + program.slice(0,8)]],
      ['update classes set program_id=$1 where id=$2',[program,data.classId]],
      ['insert into curriculum_items(school_id,program_id,subject_id,grade_level,weekly_hours) values($1,$2,$3,5,4),($1,$2,$4,5,1)',
        [data.school,program,data.math,data.serbian]],
    ]);
    const first = data.students[0].id;
    const ids = [1,2,3,4].map(() => seedGrade({ student:first,classId:data.classId,subject:data.math,teacher:data.teacher,value:4 }));
    sql('update grades set deleted_at=now(),deleted_by=$2,delete_reason=$3 where id=$1',[ids[3],data.teacher,'Погрешан унос']);
    const teacher = apiSession(data.teacher);
    const home = (await call(http,teacher,'GET','/home')).body;
    expect(home.map(row => [row.subject,row.grade_minimum,row.verify_minimum]).sort()).toEqual([['Математика',4,false],['Српски језик',2,false]]);
    const roster = (await call(http,teacher,'GET','/classes/' + data.classId + '/roster?assignment=' + data.assignment)).body;
    expect(roster.map(row => row.term_grade_count),'three live grades, the deleted one is not counted').toEqual([3,0]);
    expect(weekly).toBeTruthy();
  });

  test('F05-E17b a secondary school without a codebook rule gets the primary rule marked for checking',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    sql("update schools set level='secondary' where id=$1",[data.school]);
    const [row] = (await call(http,apiSession(data.teacher),'GET','/home')).body;
    expect({ minimum:row.grade_minimum,verify:row.verify_minimum }).toEqual({ minimum:4,verify:true });
  });

  test('F05-E18 a pupil who left before the council needs no final; a pupil who joined mid-term does',async ({ request:http }) => {
    const data = seedTeacher({ pupils:[...TWO,['Ана','Белић']] });
    const teacher = apiSession(data.teacher);
    const [left,stays,joined] = data.students.map(pupil => pupil.id);
    sqlMany([
      ["update enrollments set left_on=current_date-10,status='left' where student_id=$1",[left]],
      ['update enrollments set enrolled_on=current_date-5 where student_id=$1',[joined]],
    ]);
    const kept = await applied(http,teacher,scopeOf(data),{ type:'proposal',assignment:data.assignment,student:stays,term:1,value:4 });
    const council = await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    const page = (await call(http,teacher,'GET','/classes/' + data.classId + '/term?term=1')).body;
    expect(page.pupils.map(pupil => pupil.id).sort(),'the council lists the pupils enrolled on its date').toEqual([stays,joined].sort());
    const behaviour = [stays,joined].map(student_id => ({ student_id,value:5 }));
    expect((await push(http,teacher,scopeOf(data),{ type:'council_close',council,minutes:'Записник.',finals:[{ proposal_id:kept,value:4 }],behaviour })).status,
      'the pupil who joined has no final yet').toBe('rejected');
    const late = await applied(http,teacher,scopeOf(data),{ type:'proposal',assignment:data.assignment,student:joined,term:1,value:3 });
    await applied(http,teacher,scopeOf(data),{ type:'council_close',council,minutes:'Записник.',
      finals:[{ proposal_id:kept,value:4 },{ proposal_id:late,value:3 }],behaviour });
  });

  test('F05-E18b a pupil who left the class and came back does not block the close [BUG-022]',async ({ request:http }) => {
    const data = seedTeacher({ pupils:TWO });
    const teacher = apiSession(data.teacher);
    // The pupil was signed out for ten days and then returned to the same class: two enrolment rows.
    sql(`with gone as (update enrollments set left_on=current_date-20,status='left' where student_id=$1 returning school_id,class_id)
      insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no) select school_id,$1,class_id,current_date-10,9 from gone`,[data.students[0].id]);
    const proposals = await proposeAll(http,teacher,data);
    const council = await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    const sheet = (await call(http,teacher,'GET','/classes/' + data.classId + '/term?term=1')).body;
    expect(sheet.pupils,'the pupil is on the sheet once').toHaveLength(2);
    expect((await push(http,teacher,scopeOf(data),closing(council,proposals,data))).status).toBe('applied');
  });

  test('F05-N7 a frozen entry cannot leave the closed term by a change of date [BUG-023]',async ({ request:http }) => {
    const { data,teacher,proposals,council } = await ready(http);
    const homework = await applied(http,teacher,scopeOf(data),{ type:'homework',assignment:data.assignment,date:today(),note:'Домаћи у првом полугодишту.' });
    const lesson = seedLesson({ assignment:data.assignment,classId:data.classId,teacher:data.teacher });
    const into = await applied(http,teacher,scopeOf(data),{
      type:'homework',assignment:data.assignment,date:termOf().term2,note:'Домаћи за друго полугодиште.',
    });
    await applied(http,teacher,scopeOf(data),closing(council,proposals,data));
    // Database rule, checked the way the schema tests do: the freeze trigger fires for every role.
    const attempt = (text,values) => { try { sql(text,values); return 'changed'; } catch (error) { return /Council already closed this term/.test(error.message) ? 'frozen' : 'error: ' + error.message.slice(0,120); } };
    const next = termOf().term2;
    expect(attempt('update homework set body=$2 where id=$1',[homework,'Измена текста'])).toBe('frozen');
    expect(attempt('update homework set given_on=$2 where id=$1',[into,today()])).toBe('frozen');
    expect({ homework:attempt('update homework set given_on=$2 where id=$1',[homework,next]),
      lesson:attempt('update lessons set lesson_date=$2 where id=$1',[lesson,next]) }).toEqual({ homework:'frozen',lesson:'frozen' });
  });

  test('F05-E19 a teacher can correct a mistaken proposal before the council meets [BUG-027]',async ({ page,context }) => {
    await teacherSession(context,page,{ pupils:[TWO[0]] });
    await classScreen(page,'Предлози закључних оцена');
    await page.getByRole('combobox',{ name:'Предложена оцена · ' + CHILD,exact:true }).selectOption('2');
    await button(page,'Упиши предлог').click();
    await expectOutbox(page,['applied']);
    await expect(page.getByText('Предлог · 2')).toBeVisible();
    // The proposal was a slip (2 instead of 5). There must be some way to change it while the council is still open.
    await button(page,'Измени предлог').click();
    await page.getByRole('combobox',{ name:'Предложена оцена · ' + CHILD,exact:true }).selectOption('5');
    await button(page,'Сачувај предлог').click();
    await expectOutbox(page,['applied','applied']);
    await expect(page.getByText('Предлог · 5')).toBeVisible();
  });

  test('F05-E6 E7 Back and refresh on the council screen close nothing',async ({ page,context,request:http }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    const teacher = apiSession(data.teacher);
    await proposeAll(http,teacher,data);
    await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await classScreen(page,'Одељењско веће');
    await page.getByLabel('Владање · ' + CHILD,{ exact:true }).selectOption('5');
    await page.getByLabel('Записник',{ exact:true }).fill('Недовршен записник.');
    await page.goBack();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await classScreen(page,'Одељењско веће');
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(councils(data.classId)).toEqual([{ term:'1',status:'open' }]);
  });

  test('F05-E6b declining the confirmation leaves the term open',async ({ page,context,request:http }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    const teacher = apiSession(data.teacher);
    await proposeAll(http,teacher,data);
    await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await classScreen(page,'Одељењско веће');
    for (const pupil of [CHILD,SECOND]) await page.getByLabel('Владање · ' + pupil,{ exact:true }).selectOption('5');
    await page.getByLabel('Записник',{ exact:true }).fill('Записник.');
    let asked = '';
    page.once('dialog',dialog => { asked = dialog.message(); dialog.dismiss(); });
    await button(page,'Закључи полугодиште').click();
    expect(asked).toContain('Закључити прво полугодиште за '+data.label+'?');
    await expect(button(page,'Закључи полугодиште')).toBeEnabled();
    expect(councils(data.classId)).toEqual([{ term:'1',status:'open' }]);
  });

  test('F05-E9 a close made offline waits on the device and is applied once when the network returns',async ({ page,context,guard,request:http }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    const teacher = apiSession(data.teacher);
    await proposeAll(http,teacher,data);
    await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await classScreen(page,'Одељењско веће');
    for (const pupil of [CHILD,SECOND]) await page.getByLabel('Владање · ' + pupil,{ exact:true }).selectOption('4');
    await page.getByLabel('Записник',{ exact:true }).fill('Записник без везе.');
    guard.allow(OFFLINE_NOISE);
    await context.setOffline(true);
    page.once('dialog',dialog => dialog.accept());
    await button(page,'Закључи полугодиште').click();
    await expectOutbox(page,['pending']);
    await expect(page.getByText('Закључење чека слање.')).toBeVisible();
    expect(councils(data.classId)).toEqual([{ term:'1',status:'open' }]);
    await context.setOffline(false);
    await expectOutbox(page,['applied']);
    await expect(page.getByText('Полугодиште је закључено.',{ exact:true })).toBeVisible();
    expect(one('select count(*)::int as n from behaviour_grades where class_id=$1 and value=4',[data.classId]).n).toBe(2);
  });

  test('F05-E14 E15 the council form is complete by keyboard and passes axe when closed',async ({ page,context,request:http }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    const teacher = apiSession(data.teacher);
    await proposeAll(http,teacher,data);
    await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await classScreen(page,'Одељењско веће');
    for (const pupil of [CHILD,SECOND]) {
      const field = page.getByLabel('Владање · ' + pupil,{ exact:true });
      await tabTo(page,field);
      await field.selectOption('5');
    }
    const minutes = page.getByLabel('Записник',{ exact:true });
    await tabTo(page,minutes);
    await page.keyboard.type('Записник унет тастатуром.');
    await tabTo(page,button(page,'Закључи полугодиште'));
    page.once('dialog',dialog => dialog.accept());
    await page.keyboard.press('Enter');
    await expectOutbox(page,['applied']);
    await expect(page.getByText('Полугодиште је закључено.',{ exact:true })).toBeVisible();
    await scan(page,'S23 closed council');
    await expectNoSideScroll(page);
  });

  test('F05-E13b with twelve subjects the class teacher still sees whose behaviour grade is being chosen [BUG-039]',async ({ page,context,request:http }) => {
    const data = await teacherSession(context,page,{ pupils:TWO });
    const names = ['Енглески језик','Историја','Географија','Биологија','Физичко и здравствено васпитање','Музичка култура','Ликовна култура',
      'Техника и технологија','Информатика и рачунарство','Грађанско васпитање'];
    sqlMany([
      [`insert into subjects(school_id,name,short_name) select $1,name,left(name,3) from unnest($2::text[]) s(name)`,[data.school,names]],
      [`insert into teaching_assignments(school_id,class_id,subject_id,teacher_id) select $1,$2,id,$3 from subjects where school_id=$1 and id<>$4`,
        [data.school,data.classId,data.colleague,data.math]],
      [`insert into final_grades(school_id,class_id,subject_id,proposed_by,student_id,term,proposed_value)
        select $1,$2,a.subject_id,a.teacher_id,e.student_id,'1',4 from teaching_assignments a join enrollments e on e.class_id=a.class_id where a.class_id=$2`,
        [data.school,data.classId]],
    ]);
    await applied(http,apiSession(data.teacher),scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await classScreen(page,'Одељењско веће');
    const field = page.getByLabel('Владање · ' + CHILD,{ exact:true });
    await field.focus();
    await field.scrollIntoViewIfNeeded();
    const name = page.getByRole('heading',{ name:CHILD,exact:true });
    const seen = await name.evaluate(element => { const box = element.getBoundingClientRect(); const frame = element.closest('.table-scroll')?.getBoundingClientRect() ?? { left:0,right:innerWidth };
      return box.right > frame.left + 8 && box.left < frame.right; });
    expect(seen,'the pupil’s name is on screen next to the behaviour field').toBe(true);
  });

  test('F05-E13 on a phone every behaviour choice is readable in full [BUG-031]',async ({ page,context,mobile,request:http }) => {
    test.skip(!mobile,'phone widths only');
    const data = await teacherSession(context,page,{ pupils:TWO });
    const teacher = apiSession(data.teacher);
    await proposeAll(http,teacher,data);
    await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });
    await classScreen(page,'Одељењско веће');
    const field = page.getByLabel('Владање · ' + CHILD,{ exact:true });
    await field.selectOption('4');
    // The chosen text „4 · Врло добро” must fit inside the field (text width against the room left of the arrow).
    const fit = await field.evaluate(element => {
      const style = getComputedStyle(element);
      const canvas = document.createElement('canvas').getContext('2d');
      canvas.font = [style.fontStyle,style.fontWeight,style.fontSize,style.fontFamily].join(' ');
      const text = canvas.measureText(element.selectedOptions[0].textContent).width;
      const room = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
      return { text:Math.round(text),room:Math.round(room) };
    });
    expect(fit.text,'chosen option ' + JSON.stringify(fit)).toBeLessThanOrEqual(fit.room);
  });
});
