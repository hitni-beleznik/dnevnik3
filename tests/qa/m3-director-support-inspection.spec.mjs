// F14 director dashboard (S32), F09 queues (S31), S34 support service workspace and
// S33 inspection remarks — review round 1 of M3.
import { randomUUID } from 'node:crypto';
import { test,expect,origin,seedTeacher,authenticator,staffSignIn,setupLink,sql,sqlMany,one,scan,expectNoSideScroll,YEAR } from './support/qa.mjs';
import { apiSession,call,push,applied,today,shiftDate,termOf } from './support/m2.mjs';
import { scopeOf,office,seedRole,seedRegional,secondPerson,openOffice,button } from './support/m3.mjs';

const weekdayOf = iso => (new Date(iso + 'T12:00Z').getUTCDay() + 6) % 7 + 1;
const sameSchool = data => ({ school:data.school,coordinator:data.coordinator,director:data.director,colleague:data.colleague,math:data.math,serbian:data.serbian });

/** A school of 20 classes and 500 pupils with a published timetable, two weeks of lessons, grades and absences. */
function benchmarkSchool() {
  const data = seedTeacher({ pupils:[] });
  const subjects = ['Енглески језик','Историја','Географија','Биологија','Физика','Хемија','Музичка култура','Ликовна култура',
    'Техника и технологија','Информатика и рачунарство'];
  const days = Array.from({ length:14 },(_,index) => shiftDate(today(),-14 + index)).filter(day => weekdayOf(day) <= 5);
  sqlMany([
    ['insert into subjects(school_id,name,short_name) select $1,name,left(name,3) from unnest($2::text[]) name',[data.school,subjects]],
    [`insert into users(id,first_name,last_name) select gen_random_uuid(),'Наставник','Мерни '||$1||'-'||n from generate_series(1,20) n`,[data.school.slice(0,8)]],
    [`insert into memberships(school_id,user_id,role) select $1,id,'teacher' from users where last_name like 'Мерни '||$2||'-%'`,[data.school,data.school.slice(0,8)]],
    [`insert into classes(school_id,school_year_id,grade_level,label,shift) select $1,$2,5+(n % 4),'М-'||n,'morning' from generate_series(1,20) n`,[data.school,YEAR]],
    // one teacher per class for all twelve subjects, so no two classes share a teacher in a slot
    [`with c as (select id,row_number() over(order by label) as n from classes where school_id=$1 and label like 'М-%'),
        t as (select id,row_number() over(order by last_name) as n from users where last_name like 'Мерни '||$2||'-%')
      insert into teaching_assignments(school_id,class_id,subject_id,teacher_id)
      select $1,c.id,s.id,t.id from c join t using(n) cross join subjects s where s.school_id=$1`,[data.school,data.school.slice(0,8)]],
    [`with p as (insert into students(school_id,first_name,last_name) select $1,'Ученик','Мерни '||n from generate_series(1,500) n returning id),
        numbered as (select id,row_number() over(order by id) as n from p),
        c as (select id,row_number() over(order by label) as n from classes where school_id=$1 and label like 'М-%')
      insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no)
      select $1,numbered.id,c.id,current_date-180,(numbered.n-1) % 25+1 from numbered join c on c.n=(numbered.n-1)/25+1`,[data.school]],
    // 30 lessons a week per class
    [`with a as (select a.id,a.class_id,a.teacher_id,row_number() over(partition by a.class_id order by s.name)-1 as n
        from teaching_assignments a join subjects s on s.id=a.subject_id join classes c on c.id=a.class_id where a.school_id=$1 and c.label like 'М-%')
      insert into timetable_slots(school_id,class_id,assignment_id,teacher_id,weekday,period_no,shift,valid_from,valid_to)
      select $1,a.class_id,a.id,a.teacher_id,d,p,'morning',current_date-60,current_date+60
      from generate_series(1,5) d cross join generate_series(1,6) p join a on a.n=((d-1)*6+p-1) % 12`,[data.school]],
    ['alter table lessons disable trigger user'],['alter table absences disable trigger user'],['alter table grades disable trigger user'],
    // every timetabled lesson of the last two weeks is recorded, except the first period on Mondays in М-1 and all Fridays in М-10
    [`insert into lessons(school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic)
      select $2,$1,t.assignment_id,t.class_id,t.teacher_id,day::date,t.period_no,'morning','Наставна јединица'
      from timetable_slots t join classes c on c.id=t.class_id cross join unnest($3::date[]) day
      where t.school_id=$1 and extract(isodow from day)=t.weekday
        and not (c.label='М-1' and t.weekday=1 and t.period_no=1) and not (c.label='М-10' and t.weekday=5)`,[data.school,YEAR,days]],
    // 300 unjustified, 300 justified and 300 open absences
    [`with picked as (select l.id as lesson,e.student_id,row_number() over(order by l.id,e.student_id) as n
        from lessons l join enrollments e on e.class_id=l.class_id where l.school_id=$1 and l.period_no=2 limit 900)
      insert into absences(school_year_id,school_id,lesson_id,student_id,status,decided_by,decided_at)
      select $2,$1,lesson,student_id,(array['unjustified','justified','unresolved'])[n % 3+1]::absence_status,
        case when n % 3<>2 then $3::uuid end,case when n % 3<>2 then now() end from picked`,[data.school,YEAR,data.director]],
    // four grades per pupil and subject this term; three in one subject of М-3
    [`insert into grades(school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
      select $2,$1,e.student_id,e.class_id,a.subject_id,a.teacher_id,3+(n % 3),'oral',current_date-n
      from enrollments e join teaching_assignments a on a.class_id=e.class_id join classes c on c.id=e.class_id join subjects s on s.id=a.subject_id
      cross join generate_series(1,4) n
      where e.school_id=$1 and c.label like 'М-%' and not (c.label='М-3' and s.name='Хемија' and n=4)`,[data.school,YEAR]],
    ['alter table lessons enable trigger user'],['alter table absences enable trigger user'],['alter table grades enable trigger user'],
  ]);
  const mondays = days.filter(day => weekdayOf(day) === 1).length;
  const fridays = days.filter(day => weekdayOf(day) === 5).length;
  return { data,expected:{ lessons:mondays + 6*fridays,grades:25,absences:300 } };
}

test.describe('F14 director dashboard',() => {
  test('F14-H1 the director reads the four tiles, opens a drill-down, approves a late change and answers the inspector',async ({ page,context,request },info) => {
    test.setTimeout(180000);
    const data = seedTeacher();
    const scope = scopeOf(data);
    const teacher = apiSession(data.teacher),coordinator = apiSession(data.coordinator);
    const desk = office(request,coordinator,scope);
    const monday = shiftDate(today(),-((weekdayOf(today()) + 6) % 7) - 7);
    await desk.post('timetable',{ assignment:data.assignment,weekday:1,period:1,shift:'morning',from:shiftDate(today(),-60) });
    await desk.post('timetable/publish');
    const hour = await applied(request,teacher,scope,{ type:'lesson',assignment:data.assignment,date:today(),period:3,block:false,topic:'Сабирање',absences:[data.students[0].id] });
    const absence = one('select id from absences where lesson_id=$1',[hour]).id;
    await applied(request,teacher,scope,{ type:'absence_decision',absence,decision:'unjustified' });
    sql('update schools set edit_window_minutes=0 where id=$1',[data.school]);
    const ask = await applied(request,teacher,scope,{ type:'change_request',record:hour,recordType:'lesson',action:'correct',reason:'Погрешно уписана наставна јединица' });
    await applied(request,coordinator,scope,{ type:'change_decision',request:ask,status:'forwarded' });
    const inspector = seedRegional();
    const remark = await office(request,inspector,scope).post('inspection',{ class:data.classId,note:'Недостају уписани часови у прошлој недељи.' });
    expect(remark.status).toBe(200);

    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.director));
    await openOffice(page,'Преглед рада школе');
    const tile = name => page.getByRole('button',{ name:new RegExp(name) });
    // The tile covers the fourteen days before today. On a Monday that is two Mondays (today-14 and today-7).
    const mondays = Array.from({ length:14 },(_,index) => shiftDate(today(),-(index+1))).filter(day => weekdayOf(day) === 1).length;
    await expect(tile('Неуписани часови')).toContainText(String(mondays));
    await expect(tile('Ученици са недовољно оцена')).toContainText(String(data.students.length));
    await expect(tile('Неоправдани изостанци')).toContainText('1');
    await expect(tile('Захтеви на чекању')).toContainText('1');
    await scan(page,'S32 dashboard');
    await tile('Неоправдани изостанци').click();
    await expect(page.getByRole('heading',{ name:'Неоправдани изостанци' })).toBeVisible();
    await expect(page.getByRole('row',{ name:new RegExp(data.label + '.*Ђорђе Џајић') })).toBeVisible();
    await tile('Ученици са недовољно оцена').click();
    await expect(page.getByRole('row')).toHaveCount(data.students.length + 1);
    await scan(page,'S32 dashboard drill-down');
    await expectNoSideScroll(page);
    await tile('Захтеви на чекању').click();
    await expect(page.getByRole('row',{ name:/Исправка записа/ })).toBeVisible();
    await button(page,'Захтеви за измену').click();
    await expect(page.getByRole('heading',{ name:'Захтеви за измену' })).toBeVisible();
    const item = page.getByRole('listitem').filter({ hasText:'Погрешно уписана наставна јединица' });
    await expect(item).toContainText('Прослеђен');
    await scan(page,'S31 change request queue');
    await item.getByRole('button',{ name:'Одобри' }).click();
    await expect(item).toContainText('Одобрен');
    expect(one('select status from change_requests where id=$1',[ask]).status).toBe('approved');
    await applied(request,teacher,scope,{ type:'lesson_update',assignment:data.assignment,lesson:hour,topic:'Одузимање' });
    // Back leads to the dashboard the director came from, then to the office tiles.
    await button(page,'Назад').click();
    await expect(page.getByRole('heading',{ name:'Преглед рада школе' })).toBeVisible();
    await button(page,'Назад').click();
    await button(page,'Преглед дневника').click();
    await expect(page.getByText('Недостају уписани часови у прошлој недељи.')).toBeVisible();
    await button(page,'Одговори').click();
    await page.getByLabel('Одговор').fill('Часови су накнадно уписани, уз одобрење директора.');
    await scan(page,'S33 inspection reply');
    await button(page,'Пошаљи одговор').click();
    await expect(page.getByText('Часови су накнадно уписани, уз одобрење директора.')).toBeVisible();
    const seen = await office(request,inspector,scope).get('inspection');
    expect(seen.body.remarks[0].replies.map(reply => reply.body)).toEqual(['Часови су накнадно уписани, уз одобрење директора.']);
    if (info.project.name === 'mobile') await expectNoSideScroll(page);
  });

  test('F14-E1 the numbers follow the calendar, the published timetable, block lessons, corrections and expiry',async ({ request }) => {
    const data = seedTeacher();
    const scope = scopeOf(data);
    const teacher = apiSession(data.teacher),coordinator = apiSession(data.coordinator),director = apiSession(data.director);
    const desk = office(request,coordinator,scope);
    const board = async metric => (await desk.get('dashboard',metric ? { metric } : {},director)).body;
    const window = Array.from({ length:14 },(_,index) => shiftDate(today(),-14 + index));
    const weekdays = window.filter(day => weekdayOf(day) <= 5);
    for (const weekday of [1,2,3,4,5]) for (const period of [1,2]) {
      expect((await desk.post('timetable',{ assignment:data.assignment,weekday,period,shift:'morning',from:shiftDate(today(),-60) })).status).toBe(200);
    }
    expect((await board()).lessons,'a draft timetable asks for nothing').toBe(0);
    await desk.post('timetable/publish');
    expect((await board()).lessons).toBe(weekdays.length * 2);
    // a holiday, a recorded lesson and a block lesson each take lessons off the list
    await desk.post('calendar',{ date:weekdays[0],kind:'holiday' });
    expect((await board()).lessons).toBe(weekdays.length * 2 - 2);
    await applied(request,teacher,scope,{ type:'lesson',assignment:data.assignment,date:weekdays[1],period:1,block:true,topic:'Блок час',absences:[] });
    expect((await board()).lessons).toBe(weekdays.length * 2 - 4);
    await applied(request,teacher,scope,{ type:'lesson',assignment:data.assignment,date:weekdays[2],period:2,block:false,topic:'Час',absences:[data.students[0].id] });
    expect((await board()).lessons).toBe(weekdays.length * 2 - 5);
    // a working Saturday follows Wednesday's timetable
    const saturday = window.find(day => weekdayOf(day) === 6);
    await desk.post('calendar',{ date:saturday,kind:'saturday_as',weekday:3 });
    expect((await board()).lessons).toBe(weekdays.length * 2 - 3);
    const missing = await board('lessons');
    expect(missing).toHaveLength(weekdays.length * 2 - 3);
    expect(missing.filter(row => row.day === saturday).map(row => row.period_no).sort()).toEqual([1,2]);
    expect(missing.some(row => row.day === weekdays[0])).toBe(false);
    // grades: everybody is below four; four grades lift one pupil; a deleted grade drops the pupil again
    expect((await board()).grades).toBe(data.students.length);
    const grades = [];
    for (let index = 0;index < 4;index++) grades.push(await applied(request,teacher,scope,
      { type:'grade',assignment:data.assignment,student:data.students[0].id,value:4,kind:'oral',date:shiftDate(today(),-index) }));
    expect((await board()).grades).toBe(data.students.length - 1);
    await applied(request,teacher,scope,{ type:'grade_delete',assignment:data.assignment,grade:grades[0],reason:'Грешка у упису' });
    const under = await board('grades');
    expect(under).toHaveLength(data.students.length);
    expect(under.find(row => row.pupil === data.students[0].id)).toMatchObject({ total:3,required:4,subject:'Математика',label:data.label });
    // absences: only decided as unjustified
    const absence = one('select id from absences where school_id=$1',[data.school]).id;
    expect((await board()).absences).toBe(0);
    await applied(request,teacher,scope,{ type:'absence_decision',absence,decision:'unjustified' });
    expect(await board('absences')).toEqual([{ label:data.label,first_name:data.students[0].first_name,last_name:data.students[0].last_name,day:weekdays[2],period_no:2 }]);
    // requests: pending and forwarded count, expired by age do not
    sql(`insert into change_requests(id,school_id,school_year_id,grade_id,action,requested_by,reason,created_at)
      values(gen_random_uuid(),$1,$2,$3,'correct',$4,'Свеж захтев',now()),(gen_random_uuid(),$1,$2,$3,'delete',$4,'Стар захтев',now()-interval '8 days')`,
      [data.school,YEAR,grades[1],data.teacher]);
    expect((await board()).requests).toBe(1);
    expect((await board('requests')).map(row => [row.kind,row.action])).toEqual([['change','correct']]);
    // roles and input
    for (const [name,who] of [['coordinator',coordinator],['teacher',teacher],['pedagogue',seedRole(data.school,'pedagogue')],['region',seedRegional()],
      ['director of another school',apiSession(seedTeacher().director)]]) {
      expect((await desk.get('dashboard',{},who)).status,name).toBe(403);
    }
    expect((await desk.get('dashboard',{ metric:'pupils' },director)).status).toBe(400);
  });

  test('F14-P1 500 pupils, 600 timetable slots, 24 000 grades and 900 absences: drill-downs answer within 200 ms, the tiles close to it',async ({ request },info) => {
    test.skip(info.project.name === 'mobile','an API timing case; one run is enough');
    test.setTimeout(240000);
    const { data,expected } = benchmarkSchool();
    const director = apiSession(data.director);
    const path = metric => '/school-office/dashboard?' + new URLSearchParams({ school:data.school,year:YEAR,...(metric ? { metric } : {}) });
    // First calls with a long limit: once in six runs of this case the lessons drill-down ran into the
    // 15 s statement limit right after the load (TC-26). The times are kept in the attachment.
    const warmup = {};
    for (const metric of [undefined,'lessons','grades','absences','requests']) {
      const started = performance.now();
      const response = await request.fetch(origin + '/api/v1' + path(metric),{ failOnStatusCode:false,timeout:60000,headers:{ cookie:director.cookie } });
      warmup[metric ?? 'tiles'] = { status:response.status(),ms:Math.round(performance.now() - started) };
    }
    const first = await call(request,director,'GET',path());
    expect(first.body).toEqual({ ...expected,requests:0 });
    const timings = {};
    const p95={};
    for (const metric of [undefined,'lessons','grades','absences','requests']) {
      const samples = [];
      for (let index = 0;index < 20;index++) {
        const started = performance.now();
        const result = await call(request,director,'GET',path(metric));
        samples.push(performance.now() - started);
        expect(result.status).toBe(200);
        if (metric && metric !== 'requests') expect(result.body.length,metric + ' drill-down').toBe(expected[metric]);
      }
      samples.sort((a,b) => a - b);
      timings[metric ?? 'tiles'] = Math.round((samples[9]+samples[10])/2);
      p95[metric ?? 'tiles']=Math.round(samples[18]);
    }
    await info.attach('dashboard-benchmark.json',{ body:JSON.stringify({ pupils:500,slots:600,grades:23975,absences:900,first_call:warmup,median_ms:timings,p95_ms:p95 }),contentType:'application/json' });
    console.log('F14-P1 benchmark ms',JSON.stringify({warmup,median:timings,p95}));
    for (const [name,firstSample] of Object.entries(warmup)) expect(firstSample.status,name).toBe(200);
    for (const [name,median] of Object.entries(timings)) {
      expect(median,name).toBeLessThan(200);
      expect(p95[name],name).toBeLessThan(400);
    }
  });
});

test.describe('F09 change request queue',() => {
  test('F09-H1 teacher asks, coordinator forwards on the screen, director rejects on the screen; an expired request can only be closed',async ({ page,context,browser,request,guard },info) => {
    test.setTimeout(180000);
    const data = seedTeacher();
    const scope = scopeOf(data);
    const teacher = apiSession(data.teacher);
    const grade = await applied(request,teacher,scope,{ type:'grade',assignment:data.assignment,student:data.students[0].id,value:2,kind:'oral',date:today() });
    sql('update schools set edit_window_minutes=0 where id=$1',[data.school]);
    const ask = await applied(request,teacher,scope,{ type:'change_request',record:grade,recordType:'grade',action:'delete',reason:'Оцена је уписана погрешном ученику' });
    const old = randomUUID();
    sql(`insert into change_requests(id,school_id,school_year_id,grade_id,action,requested_by,reason,created_at)
      values($1,$2,$3,$4,'correct',$5,'Захтев стар осам дана',now()-interval '8 days')`,[old,data.school,YEAR,grade,data.teacher]);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await button(page,'Захтеви за измену').click();
    const fresh = page.getByRole('listitem').filter({ hasText:'Оцена је уписана погрешном ученику' });
    await expect(fresh).toContainText('Захтев за брисање');
    await expect(fresh.getByRole('button',{ name:'Одобри' }),'the coordinator only forwards').toHaveCount(0);
    await fresh.getByRole('button',{ name:'Проследи директору' }).click();
    await expect(fresh).toContainText('Прослеђен');
    const stale = page.getByRole('listitem').filter({ hasText:'Захтев стар осам дана' });
    await expect(stale.getByRole('button',{ name:'Проследи директору' }),'an expired request cannot be forwarded').toHaveCount(0);
    await stale.getByRole('button',{ name:'Затвори истекли захтев' }).click();
    await scan(page,'S31 queue, closing an expired request');
    await page.getByRole('button',{ name:/^(Потврди|Затвори)/ }).last().click();
    await expect(stale).toContainText('Истекао');
    expect(one('select status from change_requests where id=$1',[old]).status).toBe('expired');

    const second = await secondPerson(browser,guard,info,data.director);
    await button(second.page,'Захтеви за измену').click();
    const pending = second.page.getByRole('listitem').filter({ hasText:'Оцена је уписана погрешном ученику' });
    await pending.getByRole('button',{ name:'Одбиј' }).click();
    await expect(pending).toContainText('Одбијен');
    await second.context.close();
    expect(one('select status from change_requests where id=$1',[ask]).status).toBe('rejected');
    expect((await push(request,teacher,scope,{ type:'grade_delete',assignment:data.assignment,grade,reason:'Покушај после одбијања' })).status).toBe('rejected');
    expect(one('select deleted_at from grades where id=$1',[grade]).deleted_at).toBeNull();
  });

  test('F09-E1 the queue tells the approver which record, class, pupil and teacher a request is about',async ({ request }) => {
    const data = seedTeacher();
    const scope = scopeOf(data);
    const teacher = apiSession(data.teacher);
    const hour = await applied(request,teacher,scope,{ type:'lesson',assignment:data.assignment,date:today(),period:2,block:false,topic:'Сабирање',absences:[] });
    sql('update schools set edit_window_minutes=0 where id=$1',[data.school]);
    await applied(request,teacher,scope,{ type:'change_request',record:hour,recordType:'lesson',action:'correct',reason:'Исправка' });
    const [row] = (await call(request,apiSession(data.director),'GET','/change-requests')).body;
    expect(row.reason).toBe('Исправка');
    // Today the row carries only the request id, status, action and reason (and a grade id when it is a grade).
    const text = JSON.stringify(row);
    expect.soft(text,'the record').toContain(hour);
    expect.soft(text,'the class').toContain(data.label);
    expect(text,'who asks').toContain('Проверић');
  });
});

test.describe('PED support service workspace',() => {
  test('PED-H1 the pedagogue sees flags and the IOP level, writes a confidential note; nobody else can read it',async ({ page,context,request }) => {
    test.setTimeout(120000);
    const data = seedTeacher();
    const scope = scopeOf(data);
    const pedagogue = seedRole(data.school,'pedagogue');
    const [first,second] = data.students;
    sql('insert into student_private(school_id,student_id,iop_level) values($1,$2,2)',[data.school,second.id]);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(pedagogue.id));
    await openOffice(page,'Стручна служба');
    await page.getByLabel('Ученици').selectOption({ label:'Љиљана Њежић · ' + data.label });
    await expect(page.getByText('Љиљана Њежић · Ниво ИОП-а 2')).toBeVisible();
    await page.getByLabel('Нова поверљива белешка').fill('Разговор са родитељима о прилагођавању наставе.');
    await page.getByLabel('Потребно праћење').check();
    await scan(page,'S34 support workspace');
    await expectNoSideScroll(page);
    await button(page,'Сачувај белешку').click();
    await expect(page.getByRole('cell',{ name:'Разговор са родитељима о прилагођавању наставе.' })).toBeVisible();
    await expect(page.getByLabel('Ученици').locator('option',{ hasText:'Љиљана Њежић' })).toHaveText(/За праћење/);
    await expect(page.getByLabel('Ученици').locator('option').nth(1),'flagged pupils come first').toHaveText(/Љиљана Њежић/);

    const desk = office(request,pedagogue,scope);
    const people = { director:apiSession(data.director),coordinator:apiSession(data.coordinator),'class teacher':apiSession(data.teacher),
      secretary:seedRole(data.school,'secretary'),region:seedRegional(),'pedagogue of another school':seedRole(seedTeacher().school,'pedagogue') };
    for (const [name,who] of Object.entries(people)) {
      expect((await desk.get('support',{},who)).status,name + ' list').toBe(403);
      expect((await desk.get('support/notes',{ student:second.id },who)).status,name + ' notes').toBe(403);
      expect((await desk.post('support',{ student:second.id,flagged:false,note:'Туђа белешка' },who)).status,name + ' write').toBe(403);
    }
    // nothing of it in the views other staff have of the pupil, or in the audit trail
    const secret = 'прилагођавању наставе';
    for (const [who,path] of [[people['class teacher'],'/classes/' + data.classId + '/roster'],[people['class teacher'],'/sync/pull'],
      [people.director,'/school-office/audit?' + new URLSearchParams(scope)],[people.coordinator,'/school-office/audit?' + new URLSearchParams({ ...scope,type:'support_notes' })]]) {
      const result = await call(request,who,'GET',path);
      expect(result.status,path).toBe(200);
      expect(JSON.stringify(result.body),path).not.toContain(secret);
    }
    expect(sql("select payload from audit_log where school_id=$1 and table_name='support_notes'",[data.school])).toEqual([{ payload:null }]);
    // the service's own limits
    const other = seedTeacher();
    expect((await desk.post('support',{ student:other.students[0].id,flagged:true,note:'Ученик друге школе' })).status).toBe(404);
    expect((await desk.get('support/notes',{ student:other.students[0].id })).body).toEqual([]);
    expect((await desk.post('support',{ student:first.id,flagged:false,note:' ' })).status).toBe(400);
    expect((await desk.post('support',{ student:first.id,flagged:false,note:'x'.repeat(2001) })).status).toBe(400);
    expect((await desk.post('support',{ student:first.id,note:'Без ознаке' })).status).toBe(400);
    expect((await desk.get('support')).body.map(row => [row.last_name,row.flagged,row.iop_level]).slice(0,2)).toEqual([['Њежић',true,2],['Белић',null,null]]);
  });
});

test.describe('INS inspection remarks',() => {
  test('INS-H1 the inspector of the region writes on the screen; the school reads and answers; nobody crosses the line',async ({ page,context,request }) => {
    test.setTimeout(120000);
    const data = seedTeacher();
    const other = seedTeacher();
    const scope = scopeOf(data);
    const inspector = seedRegional();
    const outsider = seedRegional({ outsider:true });
    await authenticator(context,page);
    await staffSignIn(page,setupLink(inspector.id));
    await button(page,'Управа школе').click();
    await page.getByRole('combobox',{name:'Школа',exact:true}).selectOption(data.school);
    await button(page,'Преглед дневника').click();
    await expect(page.getByRole('heading',{ name:'Преглед дневника',exact:true })).toBeVisible();
    await page.getByRole('combobox',{name:'Одељење',exact:true}).selectOption({ label:data.label });
    await page.getByLabel('Напомена',{ exact:true }).fill('Проверити оправдања изостанака за новембар.');
    await scan(page,'S33 inspection, regional entry');
    await expectNoSideScroll(page);
    await button(page,'Упиши напомену').click();
    await expect(page.getByText('Проверити оправдања изостанака за новембар.')).toBeVisible();
    await expect(button(page,'Одговори'),'the inspector does not answer for the school').toHaveCount(0);

    const desk = office(request,inspector,scope);
    const remark = (await desk.get('inspection')).body.remarks[0].id;
    const people = { director:[apiSession(data.director),200,403,200],coordinator:[apiSession(data.coordinator),200,403,200],
      pedagogue:[seedRole(data.school,'pedagogue'),200,403,200],secretary:[seedRole(data.school,'secretary'),403,403,403],
      teacher:[apiSession(data.teacher),403,403,403],'inspector of another region':[outsider,403,403,403],inspector:[inspector,200,200,403],
      'director of another school':[apiSession(other.director),403,403,403] };
    for (const [name,[who,read,write,reply]] of Object.entries(people)) {
      expect((await desk.get('inspection',{},who)).status,name + ' reads').toBe(read);
      expect((await desk.post('inspection',{ class:data.classId,note:'Напомена: ' + name },who)).status,name + ' writes a remark').toBe(write);
      expect((await desk.post('inspection/reply',{ remark,note:'Одговор: ' + name },who)).status,name + ' answers').toBe(reply);
    }
    expect((await desk.post('inspection',{ class:other.classId,note:'Одељење друге школе' })).status).toBe(404);
    expect((await desk.post('inspection',{ class:data.classId,note:' ' })).status).toBe(400);
    expect((await call(request,apiSession(other.director),'POST','/school-office/inspection/reply',{ ...scopeOf(other),remark,note:'Туђа напомена' })).status,
      'a remark of another school under one\'s own school').toBe(404);
    const seen = (await desk.get('inspection')).body.remarks;
    expect(seen).toHaveLength(2);
    expect(seen.find(row => row.id === remark).replies.map(reply => reply.body).sort()).toEqual(['Одговор: coordinator','Одговор: director','Одговор: pedagogue']);
    // the inspector's account opens nothing else of the school
    for (const path of ['/school-office/staff','/school-office/audit','/school-office/dashboard','/school-office/support','/school-office/setup','/school-office/timetable']) {
      expect((await call(request,inspector,'GET',path + '?' + new URLSearchParams(scope))).status,path).toBe(403);
    }
    for (const path of ['/classes/' + data.classId + '/roster','/classes/' + data.classId + '/lessons?monday=' + today(),'/class-office/' + data.classId]) {
      expect([403,404],path).toContain((await call(request,inspector,'GET',path)).status);
    }
    expect((await call(request,inspector,'GET','/sync/pull')).body).toMatchObject({ assignments:[],rosters:[] });
    expect((await call(request,inspector,'GET','/change-requests')).body).toEqual([]);
    const trail = sql("select table_name,action,payload from audit_log where school_id=$1 and table_name like 'inspection%' order by id",[data.school]);
    expect(trail.map(row => row.table_name + ':' + row.action).sort()).toEqual(['inspection_remarks:insert','inspection_remarks:insert',
      'inspection_replies:insert','inspection_replies:insert','inspection_replies:insert']);
    const shown = await office(request,apiSession(data.director),scope).get('audit',{ type:'inspection_remarks' });
    expect(shown.body.rows).toHaveLength(2);
    expect(JSON.stringify(shown.body),'the audit screen shows that a remark was written, not its text').not.toContain('Проверити оправдања');
  });
});

test.describe('NAV school office navigation',() => {
  test('NAV-E1 „Назад” from the office tiles leads home after an office page was opened',async ({ page,context }) => {
    const data = seedTeacher();
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await openOffice(page,'Школски календар');
    await button(page,'Назад').click();
    await expect(page.getByRole('heading',{ name:'Управа школе',exact:true })).toBeVisible();
    await button(page,'Назад').click();
    // Today this opens the calendar again, and the two screens alternate for as long as one presses „Назад”.
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible({ timeout:5000 });
  });
});
