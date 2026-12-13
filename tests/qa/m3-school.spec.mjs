import { randomUUID } from 'node:crypto';
import { test,expect } from '@playwright/test';
import { apiSession,call,seedTeacher,today,shiftDate,push,guardianSession,parentGet } from './support/m2.mjs';
import { YEAR,REGION,sql,sqlMany,one,authenticator,parentSignIn,mailFor } from './support/qa.mjs';

test('M3 school administration validates role and school boundaries',async ({ request }) => {
  const school = seedTeacher();
  const other = seedTeacher();
  const coordinator = apiSession(school.coordinator);
  const teacher = apiSession(school.teacher);
  const director = apiSession(school.director);
  const path = '/school-office';
  expect((await call(request,coordinator,'GET',path)).body.schools.map(row=>row.id)).toContain(school.school);
  for (const [section,input] of [
    ['setup',{kind:'classes',csv:'label,grade,shift\nIII-17,9,A'}],
    ['calendar',{date:today(),kind:'saturday_as',weekday:1}],
    ['groups',{class:other.classId,name:'Група'}],
    ['staff',{user:other.teacher,workload:50}],
  ]) {
    const url = path+'/'+section;
    const args = { ...input,school:school.school,year:YEAR };
    expect((await call(request,teacher,'POST',url,args)).status).toBe(403);
    expect((await call(request,coordinator,'POST',url,{...args,school:other.school})).status).toBe(403);
  }
  expect((await call(request,coordinator,'GET',path+'/dashboard?school='+school.school+'&year='+YEAR)).status).toBe(403);
  expect((await call(request,director,'GET',path+'/dashboard?school='+school.school+'&year='+YEAR)).status).toBe(200);
  const scope={school:school.school,year:YEAR};
  for (const [section,filters] of [
    ['setup',{}],['staff',{}],['groups',{}],['calendar',{}],['timetable',{}],['dashboard',{}],
    ['inspection',{}],['support',{}],['support/notes',{student:school.students[0].id}],['audit',{}],
  ]) {
    const url=values=>path+'/'+section+'?'+new URLSearchParams({...scope,...filters,...values});
    expect((await call(request,teacher,'GET',url({}))).status,section).toBe(403);
    expect((await call(request,coordinator,'GET',url({school:other.school}))).status,section).toBe(403);
    expect((await call(request,coordinator,'GET',url({year:'invalid'}))).status,section).toBe(400);
  }
  for (const [section,input] of [
    ['class-teacher',{class:school.classId,user:school.colleague,confirm:false}],
    ['group-members',{group:randomUUID(),student:school.students[0].id,from:today()}],
    ['calendar/remove',{date:today()}],['timetable',{assignment:school.assignment,weekday:1,period:1,shift:'morning',from:today()}],
    ['timetable/remove',{id:randomUUID()}],['timetable/publish',{}],['expire-request',{id:randomUUID()}],
    ['inspection',{class:school.classId,note:'Провера'}],['inspection/reply',{remark:randomUUID(),note:'Одговор'}],
    ['support',{student:school.students[0].id,note:'Белешка',flagged:true}],
    ['rollback',{session:teacher.session,reason:'Провера'}],['rollback/approve',{request:randomUUID()}],
    ['access',{user:school.teacher,action:'hardware'}],
  ]) {
    const url=path+'/'+section;
    expect((await call(request,teacher,'POST',url,{...scope,...input})).status,section).toBe(403);
    expect((await call(request,coordinator,'POST',url,{...scope,...input,school:other.school})).status,section).toBe(403);
    expect((await call(request,coordinator,'POST',url,{...scope,...input,year:'invalid'})).status,section).toBe(400);
  }
  const getStaff=()=>call(request,director,'GET',path+'/staff?'+new URLSearchParams(scope));
  const work={...scope,user:school.colleague,workload:37.5};
  expect((await call(request,coordinator,'POST',path+'/staff',work)).status).toBe(200);
  expect((await getStaff()).body.staff.find(row=>row.id===school.colleague).workload).toBe('37.50');
  const appointment={...scope,class:school.classId,user:school.colleague,confirm:false};
  expect((await call(request,director,'POST',path+'/class-teacher',appointment)).status).toBe(403);
  expect((await call(request,coordinator,'POST',path+'/class-teacher',appointment)).status).toBe(200);
  expect((await getStaff()).body.classes[0]).toMatchObject({class_teacher_id:school.colleague,confirmed:false});
  expect((await call(request,coordinator,'POST',path+'/class-teacher',{...appointment,confirm:true})).status).toBe(403);
  expect((await call(request,director,'POST',path+'/class-teacher',{...appointment,confirm:true})).status).toBe(200);
  expect((await getStaff()).body.classes[0]).toMatchObject({class_teacher_id:school.colleague,confirmed:true});
});

test('M3 CSV preview, validation and retry do not duplicate records',async ({request})=>{
  const data = seedTeacher();
  const user = apiSession(data.coordinator);
  const args = { school:data.school,year:YEAR,kind:'classes' };
  const path = '/school-office/setup';
  const csv = 'label,grade,shift\nVIII-17,8,B';
  const change = (content,confirm=false) => call(request,user,'POST',path,{ ...args,csv:content,confirm });
  expect((await change(csv)).body.rows).toMatchObject([{ line:2,action:'create' }]);
  expect((await change('label,grade,shift\nVIII-17,9,B',true)).body.rows[0].error).toBeTruthy();
  expect((await change(csv,true)).body.applied).toBe(1);
  expect((await change(csv,true)).body.applied).toBe(0);
});

test('CSV sets up a school across dependent files and queues guardian mail on confirmation',async ({request,page,context})=>{
  const data=seedTeacher({pupils:[]});
  const user=apiSession(data.coordinator);
  const scope={school:data.school,year:YEAR};
  const upload=(kind,csv,confirm=true)=>call(request,user,'POST','/school-office/setup',{...scope,kind,csv,confirm});
  const run=async (kind,csv)=>{
    const preview=await upload(kind,csv,false);
    expect(preview.body).toMatchObject({committed:false,applied:0});
    expect(preview.body.rows).toHaveLength(1);
    expect(preview.body.rows[0].error).toBeUndefined();
    expect((await upload(kind,csv)).body).toMatchObject({committed:true,applied:1});
    expect((await upload(kind,csv)).body).toMatchObject({committed:true,applied:0});
  };
  const teacher='qa-m3-'+data.school+'@example.invalid';
  const guardian='qa-parent-'+data.school+'@example.invalid';
  const year=one('select starts_on::text from school_years where id=$1',[YEAR]);
  await run('classes','label,grade,shift\nVI-70,6,B');
  await run('subjects','code\nENG');
  await run('staff','first,last,email,workload\nЉубица,Ђурић,'+teacher+',62.50');
  await run('pupils','first,last,class,roll\nЂорђе,Џајић,VI-70,3');
  await run('groups','class,name\nVI-70,Група 1');
  await run('members','class,group,first,last,from,to\nVI-70,Grupa 1,Đorđe,Džajić,'+year.starts_on+',');
  await run('assignments','class,subject,teacher,group\nVI-70,ENG,'+teacher+',Grupa 1');
  await run('timetable','class,subject,teacher,group,weekday,period,shift,room,from,to\nVI-70,ENG,'+teacher+',Grupa 1,1,1,B,7,'+year.starts_on+',');
  const csv='first,last,class,email\nĐorđe,Džajić,VI-70,'+guardian;
  expect((await upload('guardians',csv,false)).body.rows).toMatchObject([{action:'create'}]);
  expect(one("select count(*)::int as count from jobs.mail_outbox where school_id=$1 and kind='invite'",[data.school]).count).toBe(0);
  await run('guardians',csv);
  expect(one("select count(*)::int as count from jobs.mail_outbox where school_id=$1 and kind='invite'",[data.school]).count).toBe(1);
  let token;
  await expect.poll(async ()=>{
    token=(await mailFor(request,guardian)).map(mail=>mail.text.match(/#invite=([a-f0-9]{64})/)?.[1]).find(Boolean);
    return Boolean(token);
  },{timeout:30000}).toBe(true);
  await authenticator(context,page);
  await parentSignIn(page,token,'Ђорђе Џајић');
});

test('calendar, groups and timetable enforce constraints and publish atomically',async ({request})=>{
  const data=seedTeacher();
  const outsider=seedTeacher();
  const coordinator=apiSession(data.coordinator),director=apiSession(data.director),teacher=apiSession(data.teacher);
  const scope={school:data.school,year:YEAR};
  const post=(path,input,who=coordinator)=>call(request,who,'POST','/school-office/'+path,{...scope,...input});
  const get=(path,who=coordinator)=>call(request,who,'GET','/school-office/'+path+'?'+new URLSearchParams(scope));
  const classGroup=(await post('groups',{class:data.classId,name:'Група 2'})).body.id;
  expect(classGroup).toBeTruthy();
  expect((await post('groups',{id:classGroup,class:data.classId,name:'Група за енглески'})).status).toBe(200);
  expect((await post('group-members',{group:classGroup,student:outsider.students[0].id,from:today()})).status).toBe(409);
  expect((await post('group-members',{group:classGroup,student:data.students[0].id,from:today(),to:shiftDate(today(),-1)})).status).toBe(409);
  expect((await post('group-members',{group:classGroup,student:data.students[0].id,from:today()})).status).toBe(200);
  expect((await get('groups',teacher)).status).toBe(403);
  const closed=shiftDate(today(),-1);
  expect((await post('calendar',{date:closed,kind:'holiday'})).status).toBe(200);
  expect((await get('calendar',director)).body).toContainEqual({day:closed,kind:'holiday',local:true,follows_weekday:null});
  const rejected=await push(request,teacher,scope,{type:'lesson',assignment:data.assignment,date:closed,period:1,block:false,topic:'Радни дан',absences:[]});
  expect(rejected.status).toBe('rejected');
  expect((await post('calendar/remove',{date:closed})).status).toBe(200);
  const slot={assignment:data.assignment,weekday:1,period:1,shift:'morning',room:'Кабинет 9',from:shiftDate(today(),-14)};
  expect((await post('timetable',slot,director)).status).toBe(403);
  expect((await post('timetable',slot)).body.changed).toBe(true);
  expect((await post('timetable',slot)).body.changed).toBe(false);
  expect((await post('timetable',{...slot,assignment:outsider.assignment})).status).toBe(409);
  expect((await post('timetable',{...slot,room:'Кабинет 10'})).status).toBe(409);
  expect(one('select count(*)::int as count from timetable_slots where school_id=$1',[data.school]).count).toBe(0);
  expect((await post('timetable/publish',{})).body.version).toBe(1);
  expect((await post('timetable/publish',{})).body.version).toBe(1);
  const {id}= (await get('timetable')).body.slots[0];
  expect((await post('timetable/remove',{id})).body.changed).toBe(true);
  expect((await post('timetable/publish',{})).body.version).toBe(2);
  expect((await get('timetable')).body).toMatchObject({version:2,slots:[]});
});

test('inspection crosses only the assigned region and notes stay inside the support service',async ({request})=>{
  const data=seedTeacher();
  const supervisor=seedRegional();
  const outside=seedRegional(true);
  const staff=apiSession(data.teacher),director=apiSession(data.director),pedagogue=seedRole(data.school,'pedagogue');
  const scope={school:data.school,year:YEAR};
  const post=(path,input,who)=>call(request,who,'POST','/school-office/'+path,{...scope,...input});
  const get=(path,who,query={})=>call(request,who,'GET','/school-office/'+path+'?'+new URLSearchParams({...scope,...query}));
  expect((await post('inspection',{class:data.classId,note:'Проверити уносе.'},outside)).status).toBe(403);
  expect((await post('inspection',{class:data.classId,note:'Проверити уносе.'},director)).status).toBe(403);
  const remark=await post('inspection',{class:data.classId,note:'Проверити уносе.'},supervisor);
  expect(remark.status).toBe(200);
  expect((await get('inspection',staff)).status).toBe(403);
  expect((await post('inspection/reply',{remark:remark.body.id,note:'Преглед је завршен.'},director)).status).toBe(200);
  expect((await get('inspection',supervisor)).body.remarks[0].replies[0].body).toBe('Преглед је завршен.');
  const student=data.students[0].id;
  sql('insert into student_private(school_id,student_id,iop_level) values($1,$2,2)',[data.school,student]);
  expect((await post('support',{student,flagged:true,note:'Поверљив договор.'},pedagogue)).status).toBe(200);
  expect((await get('support',pedagogue)).body[0]).toMatchObject({id:student,flagged:true,iop_level:2});
  expect((await get('support/notes',director,{student})).status).toBe(403);
  expect((await get('support/notes',pedagogue,{student})).body[0].body).toBe('Поверљив договор.');
  expect(JSON.stringify((await get('audit',director)).body)).not.toContain('Поверљив договор.');
});

function seedRole(school,role) {
  const id=randomUUID();
  sqlMany([
    ["insert into users(id,first_name,last_name) values($1,'Мира','Саветић')",[id]],
    ['insert into memberships(user_id,school_id,role) values($1,$2,$3)',[id,school,role]],
  ]);
  return apiSession(id);
}
function seedRegional(outsider=false) {
  const id=randomUUID(),region=outsider?randomUUID():REGION;
  sqlMany([
    ...(outsider?[["insert into regions(id,name) values($1,'Друга управа '||$1::uuid::text)", [region]]]:[]),
    ["insert into users(id,first_name,last_name) values($1,'Горан','Надзорић')",[id]],
    ["insert into memberships(user_id,region_id,role) values($1,$2,'region')",[id,region]],
  ]);
  return apiSession(id);
}

test('two different officers compensate a revoked session and keep the audit chain valid',async ({request})=>{
  const data=seedTeacher();
  const teacher=apiSession(data.teacher),director=apiSession(data.director),coordinator=apiSession(data.coordinator);
  const scope={school:data.school,year:YEAR};
  const base='/school-office';
  const post=(path,input,who)=>call(request,who,'POST',base+path,{...scope,...input});
  const audit=who=>call(request,who,'GET',base+'/audit?'+new URLSearchParams({...scope,session:teacher.session}));
  const grade=await push(request,teacher,scope,{type:'grade',assignment:data.assignment,student:data.students[0].id,
    value:4,kind:'oral',date:today(),note:'Садржај за редиговање'});
  expect(grade.status).toBe('applied');
  const lesson=await push(request,teacher,scope,{type:'lesson',assignment:data.assignment,date:today(),period:1,block:false,
    topic:'Радни дан',absences:[data.students[0].id]});
  expect(lesson.status).toBe('applied');
  const args={session:teacher.session,reason:'Потврђена злоупотреба'};
  expect((await post('/rollback',args,director)).status).toBe(409);
  expect((await call(request,teacher,'DELETE','/me/sessions',{mode:'self'})).status).toBe(200);
  expect((await post('/rollback',args,coordinator)).status).toBe(403);
  const requested=await post('/rollback',args,director);
  expect(requested.status).toBe(200);
  expect((await post('/rollback',args,director)).body.id).toBe(requested.body.id);
  const input={request:requested.body.id};
  expect((await post('/rollback/approve',input,director)).status).toBe(403);
  expect((await audit(director)).body.rows).toHaveLength(3);
  expect(JSON.stringify((await audit(coordinator)).body)).not.toContain('Садржај за редиговање');
  await expect.poll(async ()=>(await audit(director)).body.status.staff).toBe(true);
  expect((await post('/rollback/approve',input,coordinator)).body).toEqual({changes:3});
  expect((await post('/rollback/approve',input,coordinator)).body).toEqual({changes:3});
  expect(one('select (deleted_at is not null) as reverted from grades where id=$1',[grade.id]).reverted).toBe(true);
  expect(one('select (deleted_at is not null) as reverted from lessons where id=$1',[lesson.id]).reverted).toBe(true);
  expect(one('select (deleted_at is not null) as reverted from absences where lesson_id=$1',[lesson.id]).reverted).toBe(true);
  await expect.poll(async ()=>(await audit(director)).body.status.staff).toBe(true);
});

test('expired changes cannot be approved and school officers can close them once',async ({request})=>{
  const data=seedTeacher();
  const teacher=apiSession(data.teacher),director=apiSession(data.director),coordinator=apiSession(data.coordinator);
  const scope={school:data.school,year:YEAR};
  const grade=await push(request,teacher,scope,{type:'grade',assignment:data.assignment,student:data.students[0].id,
    value:3,kind:'oral',date:today()});
  expect(grade.status).toBe('applied');
  const fresh=randomUUID(),old=randomUUID();
  sql(`insert into change_requests(id,school_id,school_year_id,grade_id,action,requested_by,reason,created_at)
    values($1,$3,$4,$5,'correct',$6,'Провера',now()),($2,$3,$4,$5,'correct',$6,'Провера',now()-interval '8 days')`,
  [fresh,old,data.school,YEAR,grade.id,data.teacher]);
  const expire=(who,id=old)=>call(request,who,'POST','/school-office/expire-request',{...scope,id});
  expect((await expire(coordinator,fresh)).status).toBe(409);
  expect((await expire(teacher)).status).toBe(403);
  expect((await push(request,director,scope,{type:'change_decision',request:old,status:'approved'})).status).toBe('rejected');
  expect((await expire(coordinator)).body.expired).toBe(true);
  expect((await expire(coordinator)).body.expired).toBe(true);
});

test('class office, monitor overrides, consultations and child preferences enforce class boundaries',async ({request})=>{
  const data=seedTeacher();
  const other=seedTeacher();
  const teacher=apiSession(data.teacher),colleague=apiSession(data.colleague);
  const path='/class-office';
  const student=data.students[0].id;
  expect((await call(request,colleague,'GET',path+'/'+data.classId)).status).toBe(403);
  const minutes={id:randomUUID(),class:data.classId,kind:'parent_meeting',date:today(),note:'Договор о сарадњи'};
  expect((await call(request,colleague,'POST',path+'/minutes',minutes)).status).toBe(403);
  expect((await call(request,teacher,'POST',path+'/minutes',{...minutes,date:'2000-01-01'})).status).toBe(409);
  expect((await call(request,teacher,'POST',path+'/minutes',minutes)).status).toBe(200);
  expect((await call(request,teacher,'POST',path+'/minutes',minutes)).status).toBe(200);
  const result=await call(request,teacher,'GET',path+'/'+data.classId);
  expect(result.body.minutes).toHaveLength(1);
  expect(result.body.movement).toHaveLength(data.students.length);
  expect((await call(request,teacher,'POST',path+'/monitors',{class:data.classId,pupils:[student,student]})).status).toBe(400);
  expect((await call(request,teacher,'POST',path+'/monitors',{class:data.classId,pupils:[other.students[0].id]})).status).toBe(403);
  expect((await call(request,teacher,'POST',path+'/monitors',{class:data.classId,pupils:[student]})).status).toBe(200);
  expect((await call(request,teacher,'GET','/home')).body[0].monitor_override).toEqual([student]);
  expect((await call(request,colleague,'GET',path+'/previous/'+data.assignment+'?date='+today())).status).toBe(404);
  const note={school:data.school,availability:'Четвртком у 12.30'};
  expect((await call(request,teacher,'POST',path+'/consultations',{...note,school:other.school})).status).toBe(403);
  expect((await call(request,teacher,'POST',path+'/consultations',note)).status).toBe(200);
  const parent=guardianSession(student);
  const pref={student,kind:'grade',push_enabled:false,digest_enabled:true};
  expect((await call(request,parent,'PUT','/child-notification-prefs',{...pref,student:other.students[0].id})).status).toBe(403);
  expect((await call(request,parent,'PUT','/child-notification-prefs',pref)).status).toBe(200);
  expect((await call(request,parent,'PUT','/child-notification-prefs',pref)).status).toBe(200);
  expect((await parentGet(request,parent,'/children/'+student+'/notification-prefs',r=>r.status===200&&r.body.length)).body)
    .toEqual([{kind:'grade',push_enabled:false,digest_enabled:true}]);
  expect((await parentGet(request,parent,'/children/'+student+'/schoolwork')).body.consultations[0].availability).toBe(note.availability);
});

test('director dashboard returns the 500-pupil benchmark within 200 ms after warmup',async ({request},info)=>{
  test.setTimeout(120000);
  const data=seedTeacher({pupils:Array.from({length:25},(_,index)=>['Ана','Искрић '+(index+1)])});
  const director=apiSession(data.director);
  // Match the schema benchmark's read workload and skip unrelated write triggers while loading.
  sqlMany([
    [`insert into classes(school_id,school_year_id,grade_level,label,shift)
      select $1,$2,5,'V-Б'||i,'morning' from generate_series(1,19) i`,[data.school,YEAR]],
    [`insert into teaching_assignments(school_id,class_id,subject_id,teacher_id)
      select $1,id,$2,$3 from classes where school_id=$1 and id<>$4`,[data.school,data.math,data.teacher,data.classId]],
    [`with new_pupils as (
      insert into students(school_id,first_name,last_name)
      select $1,'Демо','Ученик '||n from generate_series(1,475) n
      returning id
    ), pupils as (
      select id,row_number() over(order by id) as n from new_pupils
    ), class_set as (
      select id,row_number() over(order by id) as n from classes where school_id=$1 and id<>$2
    )
    insert into enrollments(school_id,student_id,class_id,enrolled_on)
    select $1,p.id,c.id,current_date-180 from pupils p join class_set c on c.n=(p.n-1)/25+1`,[data.school,data.classId]],
    ['alter table grades disable trigger user'],
    [`insert into grades(school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
      select $1,e.school_id,e.student_id,e.class_id,$3,$4,3,'oral',current_date-(n % 150)
      from enrollments e cross join generate_series(1,61) n where e.school_id=$2`,
    [YEAR,data.school,data.math,data.teacher]],
    ['alter table grades enable trigger user'],
  ]);
  const path='/school-office/dashboard?'+new URLSearchParams({school:data.school,year:YEAR});
  expect((await call(request,director,'GET',path)).status).toBe(200);
  const samples=[];
  for (let index=0;index<7;index++) {
    const start=performance.now();
    const result=await call(request,director,'GET',path);
    samples.push(performance.now()-start);
    expect(result.body).toEqual({lessons:0,grades:0,absences:0,requests:0});
  }
  samples.sort((a,b)=>a-b);
  const median=samples[3];
  await info.attach('dashboard-benchmark.json',{body:JSON.stringify({enrolled:500,grades:30500,median,samples}),contentType:'application/json'});
  expect(median).toBeLessThan(200);
});

test('late lesson correction follows the signed request and two school roles',async ({request})=>{
  const data=seedTeacher();
  const teacher=apiSession(data.teacher),coordinator=apiSession(data.coordinator),director=apiSession(data.director);
  const scope={school:data.school,year:YEAR};
  const lesson=await push(request,teacher,scope,{type:'lesson',assignment:data.assignment,date:today(),period:1,block:false,
    topic:'Прва наставна јединица',absences:[]});
  expect(lesson.status).toBe('applied');
  sql('update schools set edit_window_minutes=0 where id=$1',[data.school]);
  const edit={type:'lesson_update',assignment:data.assignment,lesson:lesson.id,topic:'Исправљена наставна јединица'};
  expect((await push(request,teacher,scope,edit)).status).toBe('rejected');
  const pending=await push(request,teacher,scope,{type:'change_request',record:lesson.id,recordType:'lesson',action:'correct',reason:'Исправка наслова'});
  expect(pending.status).toBe('applied');
  expect((await push(request,coordinator,scope,{type:'change_decision',request:pending.id,status:'forwarded'})).status).toBe('applied');
  expect((await push(request,director,scope,{type:'change_decision',request:pending.id,status:'approved'})).status).toBe('applied');
  expect((await push(request,teacher,scope,edit)).status).toBe('applied');
  expect(one('select topic from lessons where id=$1',[lesson.id]).topic).toBe(edit.topic);
  expect((await push(request,teacher,scope,{...edit,topic:'Још једна измена'})).status).toBe('rejected');
});
