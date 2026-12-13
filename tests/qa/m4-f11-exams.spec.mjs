// F11 — Make-up and class exams, the annual exam record (S24, S25): edge and negative cases.
// The author's happy paths are in m4-office.spec.mjs (`F11 August and class exams …`, `S24 and S25 …`).
// Case IDs match the QA test plan. Cases that reproduce an open bug are declared with test.fail().
import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,acceptedGuardian,sql,one,today } from './support/qa.mjs';
import { apiSession,parentGet } from './support/m2.mjs';
import { office,scopeOf,seedRole,seedRegional } from './support/m3.mjs';
import { ok,status,addSubject,closedCouncil,examPeriod,examYear,effectiveFinal } from './support/m4qa.mjs';

const desks = (request,data) => {
  const secretary = seedRole(data.school,'secretary');
  return { secretary,desk:office(request,secretary,scopeOf(data)) };
};
const keys = rows => rows.map(row => row.student_id + ' ' + row.subject_id);

test.describe('F11 exams',() => {
  test('F11-E1 make-up candidates follow the rulebook: one or two failing finals, August for grades 4 to 7, June too for grade 8',async ({ request }) => {
    const fifth = seedTeacher(),eighth = seedTeacher({ gradeLevel:8 });
    for (const data of [fifth,eighth]) {
      data.physics = addSubject(data,'Физика');
      data.history = addSubject(data,'Историја');
      const [one1,two,three,none,left] = data.students;
      closedCouncil(data,[
        [one1.id,data.math,1],[one1.id,data.physics,4],
        [two.id,data.math,1],[two.id,data.physics,1],[two.id,data.history,3],
        [three.id,data.math,1],[three.id,data.physics,1],[three.id,data.history,1],
        [none.id,data.math,2],[left.id,data.math,1],
      ]);
      sql("update enrollments set status='left',left_on=current_date-1,left_reason='Одлазак' where student_id=$1",[left.id]);
    }
    const a = desks(request,fifth),b = desks(request,eighth);
    const juneFifth = await examPeriod(a.desk,fifth,{ term:'june' });
    expect((await juneFifth.view()).candidates,'grade 5 has no June make-up period').toEqual([]);
    const augustFifth = await examPeriod(a.desk,fifth,{ term:'august' });
    const [one1,two,three,none,left] = fifth.students;
    expect(keys((await augustFifth.view()).candidates).sort()).toEqual(
      [one1.id + ' ' + fifth.math,two.id + ' ' + fifth.math,two.id + ' ' + fifth.physics].sort());
    for (const [pupil,subject,why] of [[three,fifth.math,'three failing finals repeat the grade'],[none,fifth.math,'a passing final'],
      [one1,fifth.physics,'a passing subject of a pupil with another failing one'],[left,fifth.math,'a pupil who left the school']])
      expect(await status(augustFifth.send('register',{ student:pupil.id,subject })),why).toBe(409);
    const juneEighth = await examPeriod(b.desk,eighth,{ term:'june' });
    expect((await juneEighth.view()).candidates.length,'grade 8 sits the make-up exam in June').toBe(3);
  });

  test('F11-E2 class-exam candidates: never first grade, never a descriptively graded subject, never a pupil with a council final',async ({ request }) => {
    const first = seedTeacher({ gradeLevel:1 }),fifth = seedTeacher();
    fifth.civics = addSubject(fifth,'Грађанско васпитање',{ numeric:false });
    closedCouncil(fifth,fifth.students.slice(1).map(pupil => [pupil.id,fifth.math,3]));
    const a = desks(request,first),b = desks(request,fifth);
    expect((await (await examPeriod(a.desk,first,{ kind:'class' })).view()).candidates).toEqual([]);
    const period = await examPeriod(b.desk,fifth,{ kind:'class' });
    expect(keys((await period.view()).candidates),'only the pupil the council left unrated').toEqual([fifth.students[0].id + ' ' + fifth.math]);
    expect(await status(period.send('register',{ student:fifth.students[1].id,subject:fifth.math }))).toBe(409);
    expect(await status(period.send('register',{ student:fifth.students[0].id,subject:fifth.civics }))).toBe(409);
  });

  test.fail('F11-N1 a class exam cannot be registered for a pupil the council has not left unrated [BUG-057]',async ({ request }) => {
    const data = seedTeacher();
    const { desk } = desks(request,data);
    // No class council has been held for the second term yet.
    const period = await examPeriod(desk,data,{ kind:'class',starts:today() });
    const view = await period.view();
    const pupil = data.students[0];
    const entry = { student:pupil.id,subject:data.math };
    const registered = await status(period.send('register',entry));
    if (registered === 200) {
      // What follows from it today: one office account fixes the final before the teacher and the council.
      await ok(period.send('result',{ ...entry,grade:2,passed:true }));
      await ok(period.send('close'));
      closedCouncil(data,[[pupil.id,data.math,4]]);
      expect.soft(effectiveFinal(pupil.id,data.math),'the council closed the subject with 4').toBe(4);
    }
    expect.soft(view.candidates,'nobody is unrated before the council decides').toEqual([]);
    expect(registered).toBe(409);
  });

  test('F11-E3 the original council record stays as it was; the family, the term screen and the certificate read the exam grade',async ({ request }) => {
    const data = seedTeacher();
    const pupil = data.students[0];
    closedCouncil(data,[[pupil.id,data.math,1]]);
    const { desk } = desks(request,data);
    const period = await examPeriod(desk,data);
    const entry = { student:pupil.id,subject:data.math };
    await ok(period.send('register',entry));
    await ok(period.send('result',{ ...entry,grade:3,passed:true }));
    expect(effectiveFinal(pupil.id,data.math),'an open period changes nothing yet').toBe(1);
    const parent = apiSession(acceptedGuardian(pupil.id).parent,'parent');
    expect((await parentGet(request,parent,'/children/' + pupil.id + '/schoolwork')).body.finals.map(row => row.final_value)).toEqual([1]);
    await ok(period.send('close'));
    expect(effectiveFinal(pupil.id,data.math)).toBe(3);
    expect(one('select final_value,proposed_value from final_grades where student_id=$1',[pupil.id])).toEqual({ final_value:1,proposed_value:1 });
    expect((await parentGet(request,parent,'/children/' + pupil.id + '/schoolwork',response => response.body?.finals?.[0]?.final_value === 3)).body.finals).toHaveLength(1);
    const preview = await ok(desk.get('documents/preview',{ student:pupil.id,form:'certificate',term:'2' }));
    expect(preview.content.grades).toEqual([{ subject:'Математика',grade:'3' }]);
    expect(one("select count(*)::int as rows from audit_log where school_id=$1 and table_name='exam_results'",[data.school]).rows).toBe(1);
  });

  test('F11-E4 a failed make-up keeps the failing final; the pupil can sit again in August and not after passing',async ({ request }) => {
    const data = seedTeacher({ gradeLevel:8 });
    const pupil = data.students[0];
    closedCouncil(data,[[pupil.id,data.math,1]]);
    const { desk } = desks(request,data);
    const entry = { student:pupil.id,subject:data.math };
    const june = await examPeriod(desk,data,{ term:'june' });
    await ok(june.send('register',entry));
    expect(await status(june.send('result',{ ...entry,grade:1,passed:true })),'grade 1 is never a pass').toBe(409);
    await ok(june.send('result',{ ...entry,grade:1,passed:false }));
    await ok(june.send('close'));
    expect(effectiveFinal(pupil.id,data.math)).toBe(1);
    const august = await examPeriod(desk,data,{ term:'august' });
    expect(keys((await august.view()).candidates)).toEqual([pupil.id + ' ' + data.math]);
    await ok(august.send('register',entry));
    await ok(august.send('result',{ ...entry,grade:2,passed:true }));
    await ok(august.send('close'));
    expect(effectiveFinal(pupil.id,data.math)).toBe(2);
    const later = await examPeriod(desk,data,{ term:'august',starts:examYear() + '-08-27' });
    expect((await later.view()).candidates,'no second exam after a pass').toEqual([]);
  });

  test.fail('F11-E5 a wrong result can be corrected while the period is open [BUG-058]',async ({ request }) => {
    const data = seedTeacher();
    const pupil = data.students[0];
    closedCouncil(data,[[pupil.id,data.math,1]]);
    const { desk } = desks(request,data);
    const period = await examPeriod(desk,data);
    const entry = { student:pupil.id,subject:data.math };
    await ok(period.send('register',entry));
    await ok(period.send('result',{ ...entry,grade:2,passed:true }));
    // The secretary meant 4. Nothing is closed yet.
    const corrected = await status(period.send('result',{ ...entry,grade:4,passed:true }));
    const cancelled = await status(period.send('cancel'));
    expect([corrected,cancelled],'either a correction or cancelling the period must be possible').toContain(200);
  });

  test.fail('F11-N2 results are entered by the commission, not by an office account outside it [BUG-059]',async ({ request }) => {
    const data = seedTeacher();
    const pupil = data.students[0];
    closedCouncil(data,[[pupil.id,data.math,1]]);
    const { desk } = desks(request,data);
    const period = await examPeriod(desk,data);
    const entry = { student:pupil.id,subject:data.math };
    await ok(period.send('register',entry));
    // data.teacher is the examiner of this commission.
    expect.soft(await status(period.send('result',{ ...entry,grade:3,passed:true },apiSession(data.teacher))),'the examiner').toBe(200);
    expect(await status(period.send('result',{ ...entry,grade:5,passed:true })),'the secretary is not a member of the commission').toBe(403);
  });

  test.fail('F11-E6 a result cannot be recorded before the exam period begins [BUG-060]',async ({ request }) => {
    const data = seedTeacher();
    const pupil = data.students[0];
    closedCouncil(data,[[pupil.id,data.math,1]]);
    const { desk } = desks(request,data);
    const period = await examPeriod(desk,data,{ term:'august' });
    const starts = (await period.view()).selected.starts_on;
    expect(starts > today(),'the August period lies in the future').toBe(true);
    const entry = { student:pupil.id,subject:data.math };
    await ok(period.send('register',entry));
    expect(await status(period.send('result',{ ...entry,grade:3,passed:true }))).toBe(409);
  });

  test('F11-E7 commission rules: one chair, three members from the teaching staff of this school, fixed once the period opens',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const { desk,secretary } = desks(request,data);
    const period = await examPeriod(desk,data,{ open:false });
    const extra = seedRole(data.school,'teacher',['Сава','Четврти']);
    sql("delete from exam_commission_members where period_id=$1 and duty<>'chair'",[period.period]);
    expect(await status(period.send('open')),'a chair alone').toBe(409);
    await ok(period.send('commission',{ user:data.teacher,duty:'member' }));
    expect(await status(period.send('open')),'two members').toBe(409);
    expect(await status(period.send('commission',{ user:data.colleague,duty:'chair' })),'a second chair').toBe(409);
    expect(await status(period.send('commission',{ user:other.teacher,duty:'member' })),'a teacher of another school').toBe(409);
    expect(await status(period.send('commission',{ user:secretary.id,duty:'member' })),'an office account without a teaching role').toBe(409);
    expect(await status(period.send('commission',{ user:randomUUID(),duty:'member' })),'nobody').toBe(409);
    expect(await status(period.send('commission',{ user:data.colleague,duty:'examiner' }))).toBe(200);
    expect(await status(period.send('commission',{ user:data.colleague,duty:'examiner' })),'the same member twice').toBe(200);
    expect((await period.view()).commission).toHaveLength(3);
    await ok(period.send('open'));
    await ok(period.send('open'));
    expect(await status(period.send('commission',{ user:extra.id,duty:'member' })),'the commission is fixed after opening').toBe(409);
    expect((await period.view()).staff,'the picker is offered only while planning').toEqual([]);
  });

  test('F11-E8 period status: planned, open, closed or cancelled, never backwards, every step repeatable',async ({ request }) => {
    const data = seedTeacher();
    const [first,second] = data.students;
    closedCouncil(data,[[first.id,data.math,1],[second.id,data.math,1]]);
    const { desk } = desks(request,data);
    const year = examYear();
    for (const [input,why] of [
      [{ kind:'makeup',term:'august',starts:year + '-06-15',ends:year + '-06-15' },'August period dated in June'],
      [{ kind:'makeup',term:'other',starts:year + '-08-20',ends:year + '-08-20' },'make-up exam outside June and August'],
      [{ kind:'makeup',term:'august',starts:year + '-08-30',ends:year + '-09-02' },'period past the end of August'],
      [{ kind:'class',term:'june',starts:year + '-06-20',ends:year + '-06-19' },'end before start'],
      [{ kind:'class',term:'june',starts:(year - 2) + '-06-20',ends:(year - 2) + '-06-20' },'another school year'],
    ]) expect(await status(desk.post('exams',{ period:randomUUID(),action:'create',...input })),why).toBe(409);
    expect(await status(desk.post('exams',{ period:randomUUID(),action:'create',kind:'class',term:'june',starts:year + '-02-30',ends:year + '-02-30' }))).toBe(400);

    const planned = await examPeriod(desk,data,{ open:false });
    const entry = { student:first.id,subject:data.math };
    expect(await status(planned.send('register',entry)),'registration before opening').toBe(409);
    expect(await status(planned.send('close'))).toBe(409);
    await ok(planned.send('cancel'));
    await ok(planned.send('cancel'));
    for (const action of ['open','close']) expect(await status(planned.send(action)),action + ' after cancel').toBe(409);
    expect(await status(planned.send('register',entry))).toBe(409);

    const period = await examPeriod(desk,data);
    expect(await status(period.send('close')),'closing without registrations').toBe(409);
    expect(await status(period.send('result',{ ...entry,grade:3,passed:true })),'result without registration').toBe(409);
    const both = await Promise.all([period.send('register',entry),period.send('register',entry)]);
    expect(both.map(result => result.status)).toEqual([200,200]);
    await ok(period.send('register',{ student:second.id,subject:data.math }));
    expect(one('select count(*)::int as rows from app.exam_entries where period_id=$1',[period.period]).rows).toBe(2);
    const result = { ...entry,grade:4,passed:true };
    for (const bad of [{ grade:0 },{ grade:6 },{ grade:3.5 },{ points:50,grade:undefined }])
      expect([400,409]).toContain(await status(period.send('result',{ ...result,...bad })));
    const twice = await Promise.all([period.send('result',result),period.send('result',result)]);
    expect(twice.map(response => response.status).sort()).toEqual([200,200]);
    expect(one('select count(*)::int as rows from exam_results where period_id=$1',[period.period]).rows).toBe(1);
    expect(await status(period.send('close')),'one registered pupil still has no result').toBe(409);
    await ok(period.send('result',{ student:second.id,subject:data.math,grade:1,passed:false }));
    await ok(period.send('close'));
    await ok(period.send('close'));
    for (const action of ['open','cancel']) expect(await status(period.send(action)),action + ' after closing').toBe(409);
    expect(await status(period.send('register',entry))).toBe(409);
    expect((await period.view()).selected.status).toBe('closed');
  });

  test('F11-E9 the annual exam record keeps points, needs its format, and never touches a final grade',async ({ request }) => {
    const eighth = seedTeacher({ gradeLevel:8 }),fifth = seedTeacher();
    const pupil = eighth.students[0];
    closedCouncil(eighth,[[pupil.id,eighth.math,4]]);
    const a = desks(request,eighth),b = desks(request,fifth);
    const input = { period:randomUUID(),action:'create',kind:'final',term:'june',starts:today(),ends:today() };
    expect(await status(a.desk.post('exams',input))).toBe(400);
    expect(await status(a.desk.post('exams',{ ...input,format:'ж'.repeat(161) }))).toBe(400);
    const period = await examPeriod(a.desk,eighth,{ kind:'final',term:'june',starts:today(),format:'Демо модел: три теста' });
    expect((await (await examPeriod(b.desk,fifth,{ kind:'final',term:'june',starts:today(),format:'Демо' })).view()).candidates,'grade 5 has no final exam').toEqual([]);
    expect((await (await examPeriod(a.desk,eighth,{ kind:'matura',term:'june',starts:today(),format:'Демо' })).view()).candidates,'a primary school has no matura').toEqual([]);
    const entry = { student:pupil.id,subject:eighth.math };
    await ok(period.send('register',entry));
    for (const bad of [{ grade:4,passed:true },{ points:100.01,passed:true },{ points:-1,passed:false }])
      expect([400,409]).toContain(await status(period.send('result',{ ...entry,...bad })));
    await ok(period.send('result',{ ...entry,points:17.25,passed:true }));
    await ok(period.send('close'));
    expect((await period.view()).entries).toEqual([expect.objectContaining({ points:'17.25',grade:null,passed:true })]);
    expect(effectiveFinal(pupil.id,eighth.math)).toBe(4);
  });

  test('F11-N3 only the secretary and the director of the school reach exams; every other role, school, plane and a revoked session are refused',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const pupil = data.students[0];
    closedCouncil(data,[[pupil.id,data.math,1]]);
    const { desk } = desks(request,data);
    const period = await examPeriod(desk,data);
    const entry = { student:pupil.id,subject:data.math };
    await ok(period.send('register',entry));
    const outsiders = { teacher:apiSession(data.teacher),colleague:apiSession(data.colleague),coordinator:apiSession(data.coordinator),
      pedagogue:seedRole(data.school,'pedagogue'),region:seedRegional(),'other director':apiSession(other.director),
      'other secretary':seedRole(other.school,'secretary') };
    for (const [role,who] of Object.entries(outsiders)) {
      expect(await status(desk.get('exams',{},who)),role + ' list').toBe(403);
      expect(await status(desk.get('exams',{ period:period.period },who)),role + ' period').toBe(403);
      expect(await status(period.send('result',{ ...entry,grade:5,passed:true },who)),role + ' result').toBe(403);
      expect(await status(period.send('close',{},who)),role + ' close').toBe(403);
    }
    const foreign = office(request,outsiders['other secretary'],scopeOf(other));
    expect(await status(foreign.get('exams',{ period:period.period })),'a period of another school is not found').toBe(404);
    expect(await status(foreign.post('exams',{ period:period.period,action:'result',...entry,grade:5,passed:true }))).toBe(403);
    const parent = apiSession(acceptedGuardian(pupil.id).parent,'parent');
    expect((await parentGet(request,parent,'/school-office/exams?' + new URLSearchParams(scopeOf(data)),() => true)).status).toBe(404);
    const director = apiSession(data.director);
    await ok(desk.get('exams',{ period:period.period },director));
    sql('update sessions set revoked_at=now() where id=$1',[director.session]);
    expect(await status(desk.get('exams',{ period:period.period },director))).toBe(401);
    expect(await status(period.send('close',{},director))).toBe(401);
    expect(one('select count(*)::int as rows from exam_results where period_id=$1',[period.period]).rows).toBe(0);
  });
});
