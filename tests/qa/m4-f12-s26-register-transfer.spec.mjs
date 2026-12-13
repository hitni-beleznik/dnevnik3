// F12 — Transfer between schools on top of the two-step transfer in the database, and
// S26 — the pupil register (matična knjiga): edge and negative cases.
// The author's happy paths are in m4-office.spec.mjs (`F12 transfer consent …`, `S26 secretary creates …`).
import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,seedGrade,seedGuardian,acceptedGuardian,authenticator,staffSignIn,setupLink,scan,
  sql,sqlMany,one,today,shiftDate,YEAR,REGION } from './support/qa.mjs';
import { apiSession,call,parentGet } from './support/m2.mjs';
import { office,scopeOf,seedRole,button } from './support/m3.mjs';
import { ok,status,job } from './support/m4qa.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAKElEQVQ4jWMI8d9DFcQwalDIaBiFjKYj/9Es4j9ajOwZLSH3DGQtAgAoKhXu9gsxHQAAAABJRU5ErkJggg==','base64');

/** Two schools, each with its own secretary. */
function pair(request) {
  const source = seedTeacher(),destination = seedTeacher();
  const sender = seedRole(source.school,'secretary',['Сена','Шаљић']),receiver = seedRole(destination.school,'secretary',['Прима','Примић']);
  return { source,destination,sender,receiver,
    from:office(request,sender,scopeOf(source)),to:office(request,receiver,scopeOf(destination)),
    propose(student,input = {},who) { return this.from.post('register/transfer',{ student,class:destination.classId,date:today(),...input },who); },
    decide(desk,transfer,action,who) { return desk.post('register/transfer/decision',{ transfer,action },who); } };
}
const inbox = async (desk,id,who) => (await ok(desk.get('register',{},who))).transfers.find(row => row.id === id);
const openRegister = async page => {
  await button(page,'Управа школе').click();
  await button(page,'Матична књига').click();
  await expect(page.getByRole('heading',{ name:'Матична књига',exact:true })).toBeVisible();
};

test.describe('F12 transfer between schools',() => {
  test('F12-E1 while a transfer is pending the receiving school sees the name and the two classes, nothing else; the pupil stays in the source school',async ({ request }) => {
    const t = pair(request);
    const pupil = t.source.students[0];
    const pupilJob = job();
    sql('insert into student_identifiers(student_id,job) values($1,$2)',[pupil.id,pupilJob]);
    sql("insert into student_private(school_id,student_id,birth_date,address) values($1,$2,'2015-03-04','Улица 1')",[t.source.school,pupil.id]);
    await ok(call(request,t.sender,'POST','/students/photo',{ student:pupil.id,image:png.toString('base64') }));
    const guardian = acceptedGuardian(pupil.id);
    seedGrade({ student:pupil.id,classId:t.source.classId,teacher:t.source.teacher,value:5,date:shiftDate(today(),-3) });
    const third = seedTeacher();
    const { id } = await ok(t.propose(pupil.id));

    const incoming = await inbox(t.to,id);
    expect(incoming).toEqual({ id,first_name:pupil.first_name,last_name:pupil.last_name,other_school:expect.stringContaining('Пробна школа'),
      class_label:t.destination.label,source_label:t.source.label,transfer_date:today(),expires_at:expect.any(String),
      direction:'in',status:'pending',own:false });
    expect(JSON.stringify(incoming),'no JOB, date of birth or address in the proposal').not.toMatch(new RegExp(pupilJob + '|2015-03-04|Улица'));
    expect(Date.parse(incoming.expires_at) - Date.now(),'30 days to decide').toBeGreaterThan(29 * 86400000);
    expect(await inbox(t.from,id)).toMatchObject({ direction:'out',status:'pending',own:true,first_name:pupil.first_name });
    // Receiving side: the same list for its director and coordinator, nothing for teachers, nothing for a third school.
    for (const who of [apiSession(t.destination.director),apiSession(t.destination.coordinator)]) expect(await inbox(t.to,id,who)).toMatchObject({ status:'pending' });
    expect(await status(t.to.get('register',{},apiSession(t.destination.teacher)))).toBe(403);
    expect(await inbox(office(request,seedRole(third.school,'secretary'),scopeOf(third)),id)).toBeUndefined();
    expect(await status(t.to.get('register/pupil',{ student:pupil.id })),'no pupil file before acceptance').toBe(404);
    expect(await status(call(request,t.receiver,'GET','/students/' + pupil.id + '/photo'))).toBe(404);
    expect(await status(call(request,t.receiver,'GET','/students/' + pupil.id + '/details'))).toBe(404);
    expect((await ok(t.to.get('register',{ search:pupilJob }))).pupils).toEqual([]);
    expect(await status(t.to.get('documents/preview',{ student:pupil.id,form:'attestation',term:'1' }))).toBe(409);
    // Source side: still an active pupil of the class, and the family still reads the source school.
    expect((await ok(t.from.get('register',{ search:pupilJob }))).pupils).toEqual([expect.objectContaining({ id:pupil.id,status:'active',job:pupilJob })]);
    const parent = apiSession(guardian.parent,'parent');
    expect((await parentGet(request,parent,'/children')).body.map(row => row.school_name)).toEqual([one('select name from schools where id=$1',[t.source.school]).name]);
    expect(one('select count(*)::int as rows from guardians where student_id=$1 and school_id=$2',[pupil.id,t.destination.school]).rows).toBe(0);
    // One open proposal per pupil.
    expect(await status(t.propose(pupil.id,{ date:shiftDate(today(),-1) }))).toBe(409);
    expect(await ok(t.propose(pupil.id))).toEqual({ id });
  });

  test('F12-E2 a rejected, withdrawn or expired proposal hides the pupil from the receiving school again and can be followed by a new one',async ({ request }) => {
    const t = pair(request);
    const [rejected,withdrawn,expired] = t.source.students;
    const ids = {};
    for (const [key,pupil] of Object.entries({ rejected,withdrawn,expired })) ids[key] = (await ok(t.propose(pupil.id))).id;
    expect(await status(t.decide(t.to,ids.withdrawn,'withdrawn')),'the receiving school cannot withdraw').toBe(404);
    expect(await status(t.decide(t.from,ids.rejected,'rejected')),'the source school cannot reject').toBe(404);
    await ok(t.decide(t.to,ids.rejected,'rejected'));
    await ok(t.decide(t.to,ids.rejected,'rejected'));
    await ok(t.decide(t.from,ids.withdrawn,'withdrawn'));
    sql("update student_transfers set created_at=now()-interval '30 days 1 hour' where id=$1",[ids.expired]);
    for (const [key,pupil] of Object.entries({ rejected,withdrawn,expired })) {
      expect(await inbox(t.to,ids[key]),key + ' at the receiving school').toMatchObject({ status:key,first_name:null,last_name:null,source_label:null });
      expect(await inbox(t.from,ids[key]),key + ' at the source school').toMatchObject({ status:key,first_name:pupil.first_name });
      for (const [desk,action] of [[t.to,'accept'],[t.to,'rejected'],[t.from,'withdrawn']]) {
        if (action === key) continue;
        expect(await status(t.decide(desk,ids[key],action)),action + ' after ' + key).toBe(409);
      }
      expect(one("select status from enrollments where student_id=$1",[pupil.id]).status).toBe('active');
    }
    // The worker stamps expiry on its own.
    await expect.poll(() => one('select expired_at is not null as done from student_transfers where id=$1',[ids.expired]).done,{ timeout:20000 }).toBe(true);
    for (const pupil of [rejected,withdrawn,expired]) await ok(t.propose(pupil.id));
  });

  test('F12-E3 acceptance: history on both sides, earlier marks for the new school, guardians carried over with the access they had',async ({ request }) => {
    const t = pair(request);
    const pupil = t.source.students[0];
    const active = acceptedGuardian(pupil.id,{ name:['Ненад','Активић'] });
    const disabled = acceptedGuardian(pupil.id,{ name:['Дара','Искључић'] });
    const invited = seedGuardian(pupil.id,{ name:['Пера','Позванић'] });
    sql('update guardians set access_enabled=false where student_id=$1 and user_id=$2',[pupil.id,disabled.parent]);
    const before = seedGrade({ student:pupil.id,classId:t.source.classId,teacher:t.source.teacher,value:4,date:shiftDate(today(),-2) });
    const { id } = await ok(t.propose(pupil.id));
    for (const who of [apiSession(t.destination.director),apiSession(t.destination.coordinator),apiSession(t.destination.teacher),t.sender])
      expect([403,404]).toContain(await status(t.decide(t.to,id,'accept',who)));
    await ok(t.decide(t.to,id,'accept'));
    await ok(t.decide(t.to,id,'accept'));
    for (const [desk,action] of [[t.to,'rejected'],[t.from,'withdrawn']]) expect(await status(t.decide(desk,id,action))).toBe(409);

    const there = await ok(t.to.get('register/pupil',{ student:pupil.id }));
    expect(there.history.map(row => [row.status,row.class_label])).toEqual([['active',t.destination.label],['left',t.source.label]]);
    expect(there.history[0].enrolled_on).toBe(today());
    expect(there.history[1].left_on).toBe(shiftDate(today(),-1));
    expect(there.marks).toEqual([expect.objectContaining({ id:before,value:4,subject:'Математика' })]);
    expect(there.details.contacts.map(row => row.name)).toEqual(['Ненад Активић']);
    const here = await ok(t.from.get('register/pupil',{ student:pupil.id }));
    expect(here.history.map(row => row.status)).toEqual(['left']);
    expect(here.marks).toEqual([]);
    expect(here.details ?? null,'the source school keeps the enrolment line, not the card').toBeNull();
    expect((await ok(t.from.get('register',{ search:pupil.last_name }))).pupils).toEqual([expect.objectContaining({ id:pupil.id,status:'left',job:null })]);

    const carried = sql('select user_id,access_enabled,accepted_at is not null as accepted from guardians where student_id=$1 and school_id=$2',[pupil.id,t.destination.school]);
    expect(carried).toEqual([{ user_id:active.parent,access_enabled:true,accepted:true }]);
    expect(one("select count(*)::int as rows from notifications where user_id=$1 and kind='transfer_guardian_disabled'",[t.receiver.user]).rows,
      'the accepting registrar is told that one guardian had no access').toBe(1);
    const parent = apiSession(active.parent,'parent');
    const children = await parentGet(request,parent,'/children',response => response.body?.[0]?.school_name?.includes(t.destination.school) || response.status === 200);
    expect(children.body).toEqual([expect.objectContaining({ id:pupil.id,school_name:one('select name from schools where id=$1',[t.destination.school]).name })]);
    expect((await parentGet(request,apiSession(disabled.parent,'parent'),'/children',response => response.status === 200)).body ?? []).toEqual([]);
    expect(invited.invite).toBeTruthy();
    // The source class teacher no longer reads or grades the pupil.
    expect(await status(call(request,apiSession(t.source.teacher),'GET','/students/' + pupil.id + '/details'))).toBe(404);
  });

  test('F12-E4 the same account cannot both send and accept, even when it is the secretary of both schools',async ({ request }) => {
    const t = pair(request);
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'secretary')",[t.destination.school,t.sender.user]);
    const pupil = t.source.students[0];
    const { id } = await ok(t.propose(pupil.id));
    expect(await inbox(t.to,id,t.sender)).toMatchObject({ direction:'in',own:true });
    expect(await status(t.decide(t.to,id,'accept',t.sender))).toBe(404);
    expect(one('select accepted_at from student_transfers where id=$1',[id]).accepted_at).toBeNull();
    await ok(t.decide(t.to,id,'accept'));
  });

  test('F12-E5 dates and targets: not in the future, not on the enrolment day, not into the own school, not for a pupil of another school',async ({ request }) => {
    const t = pair(request);
    const [pupil,later] = t.source.students;
    const fresh = { id:randomUUID(),class:t.source.classId,job:job(),first:'Нова',last:'Данашња',date:today() };
    await ok(t.from.post('register/enrol',fresh));
    expect(await status(t.propose(pupil.id,{ date:shiftDate(today(),1) })),'tomorrow').toBe(409);
    expect(await status(t.propose(fresh.id)),'on the day of enrolment').toBe(409);
    expect(await status(t.propose(pupil.id,{ class:t.source.classId })),'own school').toBe(403);
    expect(await status(t.propose(t.destination.students[0].id)),'a pupil of the other school').toBe(403);
    expect(await status(t.propose(randomUUID())),'nobody').toBe(403);
    for (const who of [apiSession(t.source.director),apiSession(t.source.coordinator),apiSession(t.source.teacher),t.receiver])
      expect(await status(t.propose(pupil.id,{},who))).toBe(403);
    // Entries in the source register on or after the transfer date block acceptance; the proposal stays open.
    seedGrade({ student:later.id,classId:t.source.classId,teacher:t.source.teacher,value:3,date:today() });
    const { id } = await ok(t.propose(later.id,{ date:shiftDate(today(),-2) }));
    expect(await status(t.decide(t.to,id,'accept'))).toBe(409);
    expect(await inbox(t.to,id)).toMatchObject({ status:'pending' });
    expect(one("select status from enrollments where student_id=$1",[later.id]).status).toBe('active');
  });

  test('F12-E6 the receiving school can be found among all schools of the country',async ({ request },info) => {
    test.skip(info.project.name !== 'desktop','adds 260 schools; once is enough');
    const t = pair(request);
    const mark = 'Аа пробна ' + randomUUID().slice(0,8);
    try {
      sqlMany([["set local session_replication_role='replica'"],
        [`insert into schools(id,region_id,name,city) select gen_random_uuid(),$1,'ОШ „'||$2||' '||lpad(n::text,3,'0')||'”','Демо' from generate_series(1,260) n`,[REGION,mark]],
        [`insert into classes(id,school_id,school_year_id,grade_level,label,shift) select gen_random_uuid(),id,$1,5,'V-1','morning' from schools where name like $2`,[YEAR,'%' + mark + '%']]]);
      const filter={search:mark};
      const first=await ok(t.from.get('register/destinations',filter));
      const second=await ok(t.from.get('register/destinations',{...filter,page:1}));
      expect(first.schools).toHaveLength(25);
      expect(first.more).toBe(true);
      expect(new Set([...first.schools,...second.schools].map(row=>row.school)).size).toBe(50);
      sql('update schools set city=$2,school_code=$3 where id=$1',[t.destination.school,'Краљево','D3-'+mark.slice(-8)]);
      for (const search of [t.destination.school,'Kraljevo','D3-'+mark.slice(-8)]) {
        const match=await ok(t.from.get('register/destinations',{search}));
        expect(match.schools.map(row=>row.school)).toContain(t.destination.school);
      }
    } finally {
      sqlMany([["set local session_replication_role='replica'"],
        ['delete from classes where school_id in (select id from schools where name like $1)',['%' + mark + '%']],
        ['delete from schools where name like $1',['%' + mark + '%']]]);
    }
  });

  test('F12-E6b the receiving secretary assigns a class to a school-only transfer',async ({ request }) => {
    const t=pair(request);
    const pupil=t.source.students[0];
    const command={student:pupil.id,destination:t.destination.school,date:today()};
    const {id}=await ok(t.from.post('register/transfer',command));
    expect(await ok(t.from.post('register/transfer',command))).toEqual({id});
    expect((await ok(t.to.get('register'))).transfers.find(row=>row.id===id))
      .toMatchObject({status:'pending',class_label:null});
    expect(await status(t.decide(t.to,id,'accept'))).toBe(409);
    expect(await status(t.to.post('register/transfer/decision',{transfer:id,action:'accept',class:t.source.classId}))).toBe(409);
    const accept={transfer:id,action:'accept',class:t.destination.classId};
    await ok(t.to.post('register/transfer/decision',accept));
    await ok(t.to.post('register/transfer/decision',accept));
    expect((await ok(t.to.get('register/pupil',{student:pupil.id}))).history[0].status).toBe('active');
  });

  test('F12-E7 the photo follows the pupil or is removed; it is not left behind unreadable',async ({ request }) => {
    const t = pair(request);
    const pupil = t.source.students[0];
    await ok(call(request,t.sender,'POST','/students/photo',{ student:pupil.id,image:png.toString('base64') }));
    const { id } = await ok(t.propose(pupil.id));
    await ok(t.decide(t.to,id,'accept'));
    expect(await status(call(request,t.sender,'GET','/students/' + pupil.id + '/photo')),'the source school lost access').toBe(404);
    const kept = one('select count(*)::int as rows from app.pupil_photos where student_id=$1 and school_id=$2',[pupil.id,t.source.school]).rows;
    const readable = await status(call(request,t.receiver,'GET','/students/' + pupil.id + '/photo'));
    expect(kept).toBe(0);
    expect(readable).toBe(200);
    expect(await status(call(request,t.sender,'POST','/students/photo/remove',{student:pupil.id}))).toBe(403);
    await ok(call(request,t.receiver,'POST','/students/photo/remove',{student:pupil.id}));
    expect(await status(call(request,t.receiver,'GET','/students/' + pupil.id + '/photo'))).toBe(404);
    const audit=sql("select payload from audit_log where table_name='pupil_photos' and row_id=$1",[pupil.id]);
    expect(audit.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audit)).not.toContain('"image"');
  });

  test('F12-E8 the receiving secretary decides on the screen: name while pending, no name after rejecting, both scripts, no axe findings',async ({ page,context,request }) => {
    const t = pair(request);
    const [first,second] = t.source.students;
    const one1 = await ok(t.propose(first.id)),two = await ok(t.propose(second.id));
    await authenticator(context,page);
    await staffSignIn(page,setupLink(t.receiver.id));
    await openRegister(page);
    await button(page,'Преласци између школа').click();
    const row = name => page.getByRole('listitem').filter({ hasText:name });
    await expect(row(first.first_name + ' ' + first.last_name)).toContainText('Чека сагласност');
    await expect(row(first.first_name + ' ' + first.last_name)).toContainText(t.source.label + ' → ' + t.destination.label);
    await expect(row(first.first_name + ' ' + first.last_name)).toContainText('Важи до');
    await scan(page,'S26 incoming transfers');
    await row(first.first_name + ' ' + first.last_name).getByRole('button',{ name:'Одбиј' }).click();
    await expect(page.getByText(first.first_name + ' ' + first.last_name)).toHaveCount(0);
    await expect(page.getByText('Одбијен')).toBeVisible();
    await row(second.first_name + ' ' + second.last_name).getByRole('button',{ name:'Прихвати' }).click();
    await expect(page.getByText(/· Прихваћен$/)).toBeVisible();
    await button(page,'Latinica').click();
    await expect(page.getByText(/· Prihvaćen$/)).toBeVisible();
    await expect(page.getByText('Odbijen')).toBeVisible();
    await scan(page,'S26 incoming transfers, Latin');
    expect((await inbox(t.to,one1.id)).status).toBe('rejected');
    expect((await inbox(t.to,two.id)).status).toBe('accepted');
  });
});

test.describe('S26 pupil register',() => {
  test('S26-E1 search by name in either script, by class and by JOB; wildcards are plain text; the list shows 100 rows and says so',async ({ request }) => {
    const data = seedTeacher({ pupils:[['Љиљана','Радосављевић-Њежић'],['Đorđe','Džajić'],['Ана','Проценат%'],['Вук','Доња_црта']] });
    const secretary = seedRole(data.school,'secretary');
    const desk = office(request,secretary,scopeOf(data));
    const pupilJob = job();
    sql('insert into student_identifiers(student_id,job) values($1,$2)',[data.students[0].id,pupilJob]);
    const found = async search => (await ok(desk.get('register',{ search }))).pupils.map(row => row.last_name);
    for (const search of ['Радосављевић','radosavljević','RADOSAVLJEVIĆ-NJEŽIĆ','Љиљана Радосављевић',pupilJob,pupilJob.slice(4,12).toLowerCase()])
      expect(await found(search),search).toEqual(['Радосављевић-Њежић']);
    expect(await found('Џајић'),'a name kept in Latin is found in Cyrillic').toEqual(['Džajić']);
    expect((await found(data.label)).length,'by class label').toBe(4);
    expect(await found('%')).toEqual(['Проценат%']);
    expect(await found('_')).toEqual(['Доња_црта']);
    expect(await found('Непостојећи')).toEqual([]);
    expect(await status(desk.get('register',{ search:'а'.repeat(121) }))).toBe(400);
    sqlMany([[`insert into students(id,school_id,first_name,last_name) select gen_random_uuid(),$1,'Ученик','Ш'||lpad(n::text,3,'0') from generate_series(1,130) n`,[data.school]],
      [`insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no)
        select $1,id,$2,current_date-30,100+row_number() over () from students where school_id=$1 and first_name='Ученик'`,[data.school,data.classId]]]);
    expect((await ok(desk.get('register'))).pupils).toHaveLength(100);
    expect(await found('Ш130')).toEqual(['Ш130']);
    expect((await ok(desk.get('documents',{ search:'Ш129' }))).pupils.map(row => row.last_name)).toEqual(['Ш129']);
  });

  test('S26-E2 enrolment input: JOB of 16 capital letters and digits, real dates inside the school year, one pupil per JOB, the same request twice is one pupil',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const desk = office(request,secretary,scopeOf(data));
    const person = () => ({ id:randomUUID(),class:data.classId,job:job(),first:'Александра',last:'Радосављевић',date:today() });
    const year = one('select starts_on::text as starts from school_years where id=$1',[YEAR]);
    for (const [change,code,why] of [
      [{ job:'ABCDEF123456789' },400,'15 characters'],[{ job:'ABCDEF12345678901' },400,'17 characters'],[{ job:'abcdef1234567890' },400,'small letters'],
      [{ job:'АБВГДЕ1234567890' },400,'Cyrillic letters'],[{ job:'ABCDEF12345 7890' },400,'a space'],[{ job:undefined },400,'no JOB'],
      [{ first:' ' },400,'blank first name'],[{ last:'ж'.repeat(121) },400,'121 letters'],[{ first:'А\u0000Б' },400,'a NUL character'],
      [{ date:'2026-02-30' },400,'30 February'],[{ date:shiftDate(today(),1) },409,'tomorrow'],[{ date:shiftDate(year.starts,-1) },409,'before the school year'],
      [{ birth:today() },409,'born on the day of enrolment'],[{ class:other.classId },409,'a class of another school'],[{ class:randomUUID() },409,'no such class'],
      [{ roll:0 },400,'roll number 0'],[{ roll:1000 },400,'roll number 1000'],[{ extra:1 },400,'an unknown field'],
    ]) expect(await status(desk.post('register/enrol',{ ...person(),...change })),why).toBe(code);
    const long = { ...person(),first:'ж'.repeat(120),last:'Станисављевић-Петронијевић-Радосављевић-Љубисављевић',birth:'2015-02-28',address:'Улица Николе Тесле 12, 11000 Београд',roll:31 };
    const twice = await Promise.all([desk.post('register/enrol',long),desk.post('register/enrol',long)]);
    expect(twice.map(response => response.status)).toEqual([200,200]);
    expect(one('select count(*)::int as rows from students where id=$1',[long.id]).rows).toBe(1);
    expect(await status(desk.post('register/enrol',{ ...long,last:'Друго' })),'the same id with other data').toBe(409);
    expect(await status(desk.post('register/enrol',{ ...person(),job:long.job })),'the same JOB in this school').toBe(409);
    const elsewhere = office(request,seedRole(other.school,'secretary'),scopeOf(other));
    expect(await status(elsewhere.post('register/enrol',{ ...person(),class:other.classId,job:long.job })),'the same JOB in another school').toBe(409);
    for (const who of [apiSession(data.director),apiSession(data.coordinator),apiSession(data.teacher),seedRole(other.school,'secretary')])
      expect(await status(desk.post('register/enrol',person(),who))).toBe(403);
    const view = await ok(desk.get('register/pupil',{ student:long.id }));
    expect(view.details).toMatchObject({ birth_date:'2015-02-28',address:'Улица Николе Тесле 12, 11000 Београд' });
    expect(one("select count(*)::int as rows from audit_log where school_id=$1 and table_name='students' and action='insert' and row_id=$2",[data.school,long.id]).rows).toBe(1);
  });

  test('S26-E3 who reads the register: the office of the school reads names and JOB, a teacher, another school and the regional office do not',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const desk = office(request,secretary,scopeOf(data));
    const pupil = data.students[0];
    sql('insert into student_identifiers(student_id,job) values($1,$2)',[pupil.id,job()]);
    for (const who of [apiSession(data.director),apiSession(data.coordinator)]) {
      expect((await ok(desk.get('register',{},who))).pupils.length).toBe(data.students.length);
      expect((await ok(desk.get('register/pupil',{ student:pupil.id },who))).history).toHaveLength(1);
      expect(await status(desk.get('register/destinations',{},who)),'only the secretary prepares a transfer').toBe(403);
    }
    for (const who of [apiSession(data.teacher),seedRole(data.school,'pedagogue'),apiSession(other.director),seedRole(other.school,'secretary')])
      for (const [path,query] of [['register',{}],['register/pupil',{ student:pupil.id }]])
        expect(await status(desk.get(path,query,who)),path).toBe(403);
    const foreign = office(request,seedRole(other.school,'secretary'),scopeOf(other));
    expect(await status(foreign.get('register/pupil',{ student:pupil.id })),'a pupil of another school').toBe(404);
    expect((await ok(foreign.get('register',{ search:one('select job from student_identifiers where student_id=$1',[pupil.id]).job }))).pupils).toEqual([]);
    const gone = apiSession(secretary.id);
    sql('update sessions set revoked_at=now() where id=$1',[gone.session]);
    expect(await status(desk.get('register',{},gone))).toBe(401);
    sql("update memberships set active=false where user_id=$1 and role='secretary'",[secretary.id]);
    expect(await status(desk.get('register')),'a secretary who no longer works here').toBe(403);
  });

  test('S26-E4 leaving the school: reason and date required, not before the last entry, once only; the register keeps the line',async ({ request }) => {
    const data = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const desk = office(request,secretary,scopeOf(data));
    const [pupil,graded] = data.students;
    const leave = (student,input = {},who) => desk.post('register/leave',{ student,date:today(),status:'left',reason:'Пресељење у други град.',...input },who);
    seedGrade({ student:graded.id,classId:data.classId,teacher:data.teacher,value:3,date:today() });
    for (const [input,code,why] of [[{ reason:' ' },400,'no reason'],[{ reason:'ж'.repeat(301) },400,'reason of 301 letters'],[{ status:'active' },400,'not a leaving status'],
      [{ date:shiftDate(today(),1) },409,'tomorrow'],[{ date:'2026-13-01' },400,'month 13']])
      expect(await status(leave(pupil.id,input)),why).toBe(code);
    expect(await status(leave(graded.id,{ date:shiftDate(today(),-1) })),'a grade was entered after that date').toBe(409);
    for (const who of [apiSession(data.director),apiSession(data.coordinator),apiSession(data.teacher)]) expect(await status(leave(pupil.id,{},who))).toBe(403);
    expect(await status(leave(seedTeacher().students[0].id)),'a pupil of another school').toBe(403);
    await ok(leave(pupil.id));
    await ok(leave(pupil.id));
    expect(await status(leave(pupil.id,{ status:'completed' })),'a second, different departure').toBe(409);
    expect((await ok(desk.get('register',{ search:pupil.last_name }))).pupils).toEqual([expect.objectContaining({ id:pupil.id,status:'left',left_on:today() })]);
    expect(one("select left_reason from enrollments where student_id=$1",[pupil.id]).left_reason).toBe('Пресељење у други град.');
    expect(await status(desk.get('documents/preview',{ student:pupil.id,form:'attestation',term:'1' })),'no certificate of enrolment for a pupil who left').toBe(409);
  });

  test('S26-N1 a pupil recorded as having left can be enrolled again, here or in another school',async ({ request }) => {
    const a = seedTeacher(),b = seedTeacher();
    const here = office(request,seedRole(a.school,'secretary'),scopeOf(a)),there = office(request,seedRole(b.school,'secretary'),scopeOf(b));
    const person = { id:randomUUID(),class:a.classId,job:job(),first:'Марко',last:'Одлазић',date:shiftDate(today(),-5) };
    await ok(here.post('register/enrol',person));
    await ok(here.post('register/leave',{ student:person.id,date:shiftDate(today(),-1),status:'left',reason:'Пресељење.' }));
    const command={...person,id:randomUUID(),class:b.classId,date:today()};
    expect(await ok(there.post('register/enrol',command))).toEqual({id:person.id});
    expect(await ok(there.post('register/enrol',command))).toEqual({id:person.id});
    const history=await ok(there.get('register/pupil',{student:person.id}));
    expect(history.history.map(row=>row.status)).toEqual(['active','left']);
    const second={...person,id:randomUUID(),job:job()};
    await ok(here.post('register/enrol',second));
    await ok(here.post('register/leave',{student:second.id,date:shiftDate(today(),-1),status:'left',reason:'Одлазак.'}));
    expect(await ok(here.post('register/enrol',{...second,id:randomUUID(),date:today()}))).toEqual({id:second.id});
  });

  test('S26-N2 control characters and direction overrides are not stored in a pupil name',async ({ request }) => {
    const data = seedTeacher();
    const desk = office(request,seedRole(data.school,'secretary'),scopeOf(data));
    const person = { id:randomUUID(),class:data.classId,job:job(),first:'Ана\u0007\nМарија',last:'Пре‮зиме',date:today() };
    const result = await status(desk.post('register/enrol',person));
    const stored = one('select first_name,last_name from students where id=$1',[person.id]);
    expect(result === 400 || !/[\p{Cc}‪-‮⁦-⁩]/u.test(stored.first_name + stored.last_name),
      'HTTP ' + result + ', stored ' + JSON.stringify(stored)).toBe(true);
  });

  test('S26-N3 two pupils of one class cannot share a roll number',async ({ request }) => {
    const data = seedTeacher();
    const desk = office(request,seedRole(data.school,'secretary'),scopeOf(data));
    // Roll number 1 belongs to the first seeded pupil of the class.
    expect(await status(desk.post('register/enrol',{ id:randomUUID(),class:data.classId,job:job(),first:'Друга',last:'Јединица',date:today(),roll:1 }))).toBe(409);
  });

  test('S26-E5 a refused enrolment says what is wrong: the JOB already exists',async ({ page,context,guard }) => {
    const data = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const taken = job();
    sql('insert into student_identifiers(student_id,job) values($1,$2)',[data.students[0].id,taken]);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(secretary.id));
    await openRegister(page);
    await button(page,'Упиши ученика').click();
    await page.getByLabel('Име',{ exact:true }).fill('Мина');
    await page.getByLabel('Презиме',{ exact:true }).fill('Дуплић');
    await page.getByLabel('ЈОБ',{ exact:true }).fill(taken);
    await page.getByLabel('Одељење',{ exact:true }).selectOption(data.classId);
    guard.allow(/status of 409 .*\/api\/v1\/school-office\/register\/enrol$/);
    await button(page,'Сачувај упис').click();
    const notice = page.getByRole('status').filter({ hasText:/./ });
    await expect(notice.first()).toBeVisible();
    const text = await notice.first().innerText();
    expect(text,'the message must point at the JOB, not at dates').toMatch(/ЈОБ/);
  });
});
