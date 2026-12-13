// F06 — the coordinator sets a fresh school up from CSV files (S15), review round 1 of M3.
// Cases are numbered as in the QA test plan.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,authenticator,staffSignIn,setupLink,sql,one,scan,expectNoSideScroll,mailFor,
  parentOrigin,YEAR } from './support/qa.mjs';
import { apiSession,call,today,shiftDate,termOf } from './support/m2.mjs';
import { scopeOf,upload,timedUpload,seedRole,seedRegional,office,openOffice,button,mailCount,staffApiUp } from './support/m3.mjs';

const pupilRows = (label,count,from = 0) => 'first,last,class,roll\n' + Array.from({ length:count },(_,index) =>
  'Ученик' + (from + index) + ',Презиме' + (from + index) + ',' + label + ',' + (from + index + 1)).join('\n');

/** One file through the screen: kind, file, preview, confirm. Returns the number of user actions. */
async function importFile(page,kind,name,csv) {
  await page.getByLabel('Врста података').selectOption({ label:kind });
  await page.getByLabel('CSV датотека').setInputFiles({ name,mimeType:'text/csv',buffer:Buffer.from(csv) });
  await button(page,'Прегледај увоз').click();
  await expect(page.getByRole('heading',{ name:'Преглед увоза' })).toBeVisible();
  await button(page,'Потврди увоз').click();
  await expect(page.getByRole('heading',{ name:'Извештај о увозу' })).toBeVisible();
  return 4;
}

test.describe('F06 school setup from CSV',() => {
  test('F06-H1 the coordinator sets a small school up through the screen, file by file',async ({ page,context },info) => {
    test.setTimeout(180000);
    const data = seedTeacher({ pupils:[] });
    const year = termOf();
    const teacher = 'qa-uvoz-' + data.school + '@example.invalid';
    const guardian = 'qa-uvoz-roditelj-' + data.school + '@example.invalid';
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await openOffice(page,'Увоз школских података');
    await scan(page,'S15 import, empty');
    let actions = 3; // sign-in, office, tile
    actions += await importFile(page,'Одељења','odeljenja.csv','label,grade,shift\nVI-70,6,B\nVI-71,6,A');
    await expect(page.getByRole('status').filter({ hasText:'Број сачуваних редова · 2' })).toBeVisible();
    await scan(page,'S15 import report');
    await expectNoSideScroll(page);
    actions += await importFile(page,'Предмети из шифарника','predmeti.csv','code\nENG\nLIK');
    actions += await importFile(page,'Запослени','zaposleni.csv','first,last,email,workload\nЉубица,Ђурић,' + teacher + ',62.50');
    actions += await importFile(page,'Ученици','ucenici.csv',
      'first,last,class,roll\nЂорђе,Џајић,VI-70,1\nЉиљана,Њежић,VI-70,2\nЖељко,Чађеновић,VI-70,3\nШћепан,Ћирић,VI-71,1');
    actions += await importFile(page,'Родитељи и старатељи','roditelji.csv','first,last,class,email\nĐorđe,Džajić,VI-70,' + guardian);
    actions += await importFile(page,'Групе','grupe.csv','class,name\nVI-70,Група 1\nVI-70,Група 2');
    actions += await importFile(page,'Чланови група','clanovi.csv',
      'class,group,first,last,from,to\nVI-70,Grupa 1,Đorđe,Džajić,' + year.starts_on + ',\nVI-70,Група 2,Љиљана,Њежић,' + year.starts_on + ',');
    actions += await importFile(page,'Задужења наставника','zaduzenja.csv',
      'class,subject,teacher,group\nVI-70,ENG,' + teacher + ',Grupa 1\nVI-71,Ликовна култура,' + teacher + ',');
    actions += await importFile(page,'Распоред','raspored.csv',
      'class,subject,teacher,group,weekday,period,shift,room,from,to\nVI-70,ENG,' + teacher + ',Grupa 1,1,1,B,7,' + year.starts_on + ',\n' +
      'VI-71,LIK,' + teacher + ',,2,3,A,"Кабинет, спрат 2",' + year.starts_on + ',');
    const saturday = (() => { let day = shiftDate(today(),1); while (new Date(day + 'T12:00Z').getUTCDay() !== 6) day = shiftDate(day,1); return day; })();
    actions += await importFile(page,'Календар','kalendar.csv','date,kind,weekday\n' + saturday + ',saturday_as,3');
    await button(page,'Назад').click();
    await button(page,'Распоред часова').click();
    await expect(page.getByText('Последња објављена верзија · —')).toBeVisible();
    await button(page,'Објави распоред').click();
    await button(page,'Потврди објаву').click();
    await expect(page.getByText('Последња објављена верзија · 1')).toBeVisible();
    actions += 4;
    await info.attach('onboarding-actions.json',{ body:JSON.stringify({ files:10,actions }),contentType:'application/json' });

    const counts = one(`select
      (select count(*)::int from classes where school_id=$1 and label like 'VI-7%') as classes,
      (select count(*)::int from subjects where school_id=$1) as subjects,
      (select count(*)::int from enrollments e join classes c on c.id=e.class_id where c.school_id=$1 and c.label like 'VI-7%') as pupils,
      (select count(*)::int from class_group_members where school_id=$1) as members,
      (select count(*)::int from teaching_assignments a join classes c on c.id=a.class_id where a.school_id=$1 and c.label like 'VI-7%') as assignments,
      (select count(*)::int from timetable_slots where school_id=$1) as slots,
      (select count(*)::int from calendar_days where school_id=$1) as days,
      (select count(*)::int from guardians where school_id=$1) as guardians`,[data.school]);
    // The seeded school already has Математика and Српски језик.
    expect(counts).toEqual({ classes:2,subjects:4,pupils:4,members:2,assignments:2,slots:2,days:1,guardians:1 });
    expect(one("select room from timetable_slots where school_id=$1 and weekday=2",[data.school]).room).toBe('Кабинет, спрат 2');
    expect(mailCount(data.school,'invite')).toBe(1);
  });

  test('F06-H2 every file can be sent again, in the other script, without a second record or a second invitation',async ({ request }) => {
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    const year = termOf();
    const teacher = 'qa-uvoz-' + data.school + '@example.invalid';
    const files = [
      ['classes','label,grade,shift\nVI-70,6,B','label,grade,shift\nvi-70,6,B'],
      ['subjects','code\nENG','code\nENG'],
      ['staff','first,last,email,workload\nЉубица,Ђурић,' + teacher + ',62.5','first,last,email,workload\nLjubica,Đurić,' + teacher.toUpperCase() + ',62.50'],
      ['pupils','first,last,class,roll\nЂорђе,Џајић,VI-70,3','first,last,class,roll\nĐORĐE,džajić,VI-70,3'],
      ['guardians','first,last,class,email\nЂорђе,Џајић,VI-70,qa-r-' + data.school + '@example.invalid',
        'first,last,class,email\nĐorđe,Džajić,VI-70,QA-R-' + data.school + '@example.invalid'],
      ['groups','class,name\nVI-70,Група 1','class,name\nVI-70,grupa  1'],
      ['members','class,group,first,last,from,to\nVI-70,Група 1,Ђорђе,Џајић,' + year.starts_on + ',',
        'class,group,first,last,from,to\nVI-70,Grupa 1,Đorđe,Džajić,' + year.starts_on + ','],
      ['assignments','class,subject,teacher,group\nVI-70,ENG,' + teacher + ',Група 1','class,subject,teacher,group\nVI-70,Engleski jezik,' + teacher + ',Grupa 1'],
      ['timetable','class,subject,teacher,group,weekday,period,shift,room,from,to\nVI-70,ENG,' + teacher + ',Група 1,1,1,B,7,' + year.starts_on + ',',
        'class,subject,teacher,group,weekday,period,shift,room,from,to\nVI-70,ЕНГ,' + teacher + ',Grupa 1,1,1,B,7,' + year.starts_on + ',' + year.ends_on],
      ['calendar','date,kind,weekday\n' + today() + ',holiday,','date,kind,weekday\n' + today() + ',holiday,'],
    ];
    for (const [kind,first,again] of files) {
      const preview = await upload(request,who,scope,kind,first,false);
      expect(preview.body,kind + ' preview').toMatchObject({ committed:false,applied:0 });
      expect(preview.body.rows[0].error,kind + ' preview').toBeUndefined();
      expect((await upload(request,who,scope,kind,first)).body,kind).toMatchObject({ committed:true,applied:1 });
      const repeat = await upload(request,who,scope,kind,again);
      expect(repeat.body,kind + ' sent again in Latin').toMatchObject({ committed:true,applied:0,rows:[{ action:'unchanged' }] });
    }
    expect(mailCount(data.school,'invite')).toBe(1);
    expect(one('select count(*)::int as count from students where school_id=$1',[data.school]).count).toBe(1);
    expect(one('select count(*)::int as count from app.timetable_drafts where school_id=$1',[data.school]).count).toBe(1);
  });

  test('F06-E1 a class of 30 pupils gets its preview on the screen',async ({ page,context,guard }) => {
    test.setTimeout(120000);
    guard.allow(/status of 50[34]/,/5xx: 50[34]/);
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    expect((await upload(request(page),who,scopeOf(data),'classes','label,grade,shift\nV-91,5,A')).status).toBe(200);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await openOffice(page,'Увоз школских података');
    await page.getByLabel('Врста података').selectOption({ label:'Ученици' });
    await page.getByLabel('CSV датотека').setInputFiles({ name:'ucenici.csv',mimeType:'text/csv',buffer:Buffer.from(pupilRows('V-91',30)) });
    await button(page,'Прегледај увоз').click();
    await expect(page.getByRole('heading',{ name:'Преглед увоза' })).toBeVisible({ timeout:30000 });
  });

  test('F06-E2 files of 30, 130 and 500 pupils validate and apply within budget',async ({ request },info) => {
    test.skip(info.project.name==='mobile','API timing run');
    const data=seedTeacher({pupils:[]});
    const who=apiSession(data.coordinator);
    const scope=scopeOf(data);
    const timings={};
    for (const size of [30,130,500]) {
      const room='V-'+size;
      expect((await upload(request,who,scope,'classes','label,grade,shift\n'+room+',5,A')).status).toBe(200);
      const csv=pupilRows(room,size);
      const validate=await timedUpload(request,who,scope,'pupils',csv,false);
      expect(validate.body).toMatchObject({committed:false,applied:0});
      expect(validate.body.rows).toHaveLength(size);
      expect(validate.body.rows.every(row=>row.action==='create')).toBe(true);
      expect(validate.ms).toBeLessThan(10000);
      const [apply,interactive]=await Promise.all([
        timedUpload(request,who,scope,'pupils',csv),
        call(request,who,'GET','/home'),
      ]);
      expect(interactive.status).toBe(200);
      expect(apply.body).toMatchObject({committed:true,applied:size});
      expect(apply.ms).toBeLessThan(30000);
      timings[size]={validation:validate.ms,apply:apply.ms};
    }
    expect(staffApiUp()).toBe(true);
    expect(one('select count(*)::int as count from students where school_id=$1',[data.school]).count).toBe(660);
    console.log('F06-E2 import ms',JSON.stringify(timings));
    await info.attach('import-timings.json',{body:JSON.stringify(timings),contentType:'application/json'});
  });

  test('F06-E2b files of the size that works today: 40 staff, 24 classes, 60 calendar days, 20 pupils',async ({ request },info) => {
    test.setTimeout(120000);
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    const sizes = {};
    const run = async (name,kind,csv,rows) => {
      const result = await timedUpload(request,who,scope,kind,csv);
      sizes[name] = result.ms;
      expect(result.body,name).toMatchObject({ committed:true,applied:rows });
    };
    await run('classes','classes','label,grade,shift\n' + Array.from({ length:24 },(_,index) => 'VII-' + (index + 1) + ',7,' + 'AB'[index % 2]).join('\n'),24);
    await run('staff','staff','first,last,email,workload\n' + Array.from({ length:40 },(_,index) =>
      'Наставник' + index + ',Презиме' + index + ',qa-s' + index + '-' + data.school + '@example.invalid,' + (index % 2 ? 100 : 55.5)).join('\n'),40);
    await run('calendar','calendar','date,kind,weekday\n' + Array.from({ length:60 },(_,index) => shiftDate(today(),-70-index) + ',holiday,').join('\n'),60);
    await run('pupils','pupils',pupilRows('VII-1',20),20);
    await info.attach('import-timings.json',{ body:JSON.stringify(sizes),contentType:'application/json' });
    // The screen waits 9 s for an answer.
    for (const [name,ms] of Object.entries(sizes)) expect(ms,name + ' within the 9 s the screen waits').toBeLessThan(9000);
  });

  test('F06-E2c duplicate submissions and job results are scoped to the uploading session',async ({ request })=>{
    const data=seedTeacher({pupils:[]});
    const scope=scopeOf(data);
    const who=apiSession(data.coordinator);
    const desk=office(request,who,scope);
    await upload(request,who,scope,'classes','label,grade,shift\nVI-89,6,A');
    const input={kind:'pupils',csv:pupilRows('VI-89',500)};
    const [first,second]=await Promise.all([desk.post('setup',input),desk.post('setup',input)]);
    expect(first.status).toBe(202);
    expect(second.body.id).toBe(first.body.id);
    expect((await desk.get('setup/result',{id:first.body.id},apiSession(data.coordinator))).status).toBe(404);
    expect((await desk.get('setup/result',{id:first.body.id},apiSession(seedTeacher().coordinator))).status).toBe(403);
    await expect.poll(async ()=>(await desk.get('setup/result',{id:first.body.id})).body.result?.status).toBe(200);
  });

  test('F06-E3 two pupils with the same name in one class can both be imported',async ({ request }) => {
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    await upload(request,who,scope,'classes','label,grade,shift\nV-91,5,A');
    // A JOB is unique in the whole register, so a fixed one passes only once per database
    // (the second viewport of the same run, or a repeated run, used to fail here).
    const pupilJob = randomUUID().replaceAll('-','').slice(0,16).toUpperCase();
    const result = await upload(request,who,scope,'pupils','first,last,class,roll,job,birth_date\nМарко,Јовановић,V-91,7,' + pupilJob + ',\nМарко,Јовановић,V-91,8,,2015-03-04');
    expect(result.body.rows).toMatchObject([{line:2,action:'create',values:{job:pupilJob}},
      {line:3,action:'create',values:{birth_date:'2015-03-04'}}]);
    const guardian=await upload(request,who,scope,'guardians',
      'first,last,class,email,birth_date\nМарко,Јовановић,V-91,qa-r@example.invalid,2015-03-04');
    expect(guardian.body.applied).toBe(1);
  });

  test('F06-E3b names that differ only by script or by nj/њ are never merged into one pupil',async ({ request }) => {
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    await upload(request,who,scope,'classes','label,grade,shift\nV-91,5,A');
    expect((await upload(request,who,scope,'pupils','first,last,class,roll\nЊегош,Петровић,V-91,1')).body.applied).toBe(1);
    // Нјегош and Његош read the same in Latin. The second one is refused as a conflict, not attached to the first.
    const clash = await upload(request,who,scope,'pupils','first,last,class,roll\nНјегош,Петровић,V-91,2');
    expect(clash.body).toMatchObject({ committed:false,rows:[{ line:2,error:'record_conflict' }] });
    // The same pupil in Latin with the same number is recognised.
    expect((await upload(request,who,scope,'pupils','first,last,class,roll\nNjegoš,PETROVIĆ,V-91,1')).body.rows[0].action).toBe('unchanged');
    // Latin without diacritics is another spelling: a free number makes a new pupil, a taken number is a conflict.
    expect((await upload(request,who,scope,'pupils','first,last,class,roll\nNjegos,Petrovic,V-91,1',false)).body.rows[0].error).toBe('register_roll_taken');
    expect((await upload(request,who,scope,'pupils','first,last,class,roll\nNjegos,Petrovic,V-91,3',false)).body.rows[0].action).toBe('create');
    // A guardian row for a name that fits two pupils is refused.
    await upload(request,who,scope,'classes','label,grade,shift\nV-92,5,A');
    expect((await upload(request,who,scope,'guardians','first,last,class,email\nЊегош,Петровић,V-92,qa-x@example.invalid',false)).body.rows[0].error)
      .toBe('student_unavailable');
    expect(one('select count(*)::int as count from students where school_id=$1',[data.school]).count).toBe(1);
  });

  test('F06-E4 already damaged text is refused before it can become a name',async ({ request }) => {
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    await upload(request,who,scope,'classes','label,grade,shift\nV-91,5,A');
    // "Ђорђе Џајић" saved as Windows-1251 and read as UTF-8, which is what the browser hands over.
    const garbled = new TextDecoder('utf-8').decode(Buffer.from([0x80,0xEE,0xF0,0x9E,0xE5]));
    expect(garbled).toContain('�');
    const preview = await upload(request,who,scope,'pupils','first,last,class,roll\n' + garbled + ',' + garbled + ',V-91,1',false);
    expect(preview.body.rows[0].error).toBe('invalid_input');
  });

  test('F06-E4b the preview decodes a semicolon spreadsheet and shows its values in both scripts',async ({ request,page,context }) => {
    const data=seedTeacher({pupils:[]});
    await upload(request,apiSession(data.coordinator),scopeOf(data),'classes','label,grade,shift\nV-91,5,A');
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await openOffice(page,'Увоз школских података');
    await page.getByLabel('Врста података').selectOption({ label:'Ученици' });
    const csv=Buffer.concat([Buffer.from('first;last;class;roll\n','ascii'),
      Buffer.from([0x80,0xee,0xf0,0x90,0xe5]),Buffer.from(';'),
      Buffer.from([0x8e,0xe0,0xbc,0xe8,0x9c]),Buffer.from(';V-91;4')]);
    await page.getByLabel('CSV датотека').setInputFiles({name:'ucenici.csv',mimeType:'text/csv',buffer:csv});
    await button(page,'Прегледај увоз').click();
    await expect(page.getByText('first · Ђорђе')).toBeVisible();
    await expect(page.getByText('Кодирање · WINDOWS-1251',{exact:true})).toBeVisible();
    await button(page,'Latinica').click();
    await expect(page.getByText('first · Đorđe')).toBeVisible();
  });

  test('F06-E5 a teacher who already works at another school can be added to this one',async ({ request }) => {
    const data = seedTeacher({ pupils:[] });
    const other = seedTeacher();
    const who = apiSession(data.coordinator);
    const result = await upload(request,who,scopeOf(data),'staff','first,last,email,workload\nПроба,Проверић,' + other.email + ',50');
    expect(result.body).toMatchObject({ committed:true,rows:[{ line:2 }] });
    expect(result.body.rows[0].error).toBeUndefined();
    expect(one(`select count(*)::int as schools from memberships m join app.verified_addresses a on a.user_id=m.user_id
      where a.email=$1 and m.active and m.role='teacher'`,[other.email]).schools).toBe(2);
  });

  test('F06-E6 the first sign-in link for an imported teacher is not a security incident',async ({ request }) => {
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    const email = 'qa-nov-' + data.school + '@example.invalid';
    expect((await upload(request,who,scope,'staff','first,last,email,workload\nМила,Нова,' + email + ',100')).body.applied).toBe(1);
    expect(mailCount(data.school,'setup')).toBe(1);
    const account=one('select user_id from app.verified_addresses where email=$1',[email]).user_id;
    const desk=office(request,who,scope);
    expect((await desk.post('access',{user:account,action:'recovery'})).body.error).toBe('recovery_requires_setup');
    const link=await desk.post('access',{user:account,action:'print_setup'});
    expect(link.body.link).toMatch(/#setup=[0-9a-f]{64}$/);
    expect(one('select count(*)::int as count from app.security_incidents where school_id=$1',[data.school]).count).toBe(0);
  });

  test('F06-E7 a guardian who accepts an imported invitation is not named „Родитељ Демо налог”',async ({ request }) => {
    const data = seedTeacher({ pupils:[['Ђорђе','Џајић']] });
    const who = apiSession(data.coordinator);
    const guardian = 'qa-r-' + data.school + '@example.invalid';
    expect((await upload(request,who,scopeOf(data),'guardians','first,last,class,email\nЂорђе,Џајић,' + data.label + ',' + guardian)).body.applied).toBe(1);
    let invite;
    await expect.poll(async () => {
      invite = (await mailFor(request,guardian)).map(mail => mail.text.match(/#invite=([a-f0-9]{64})/)?.[1]).find(Boolean);
      return Boolean(invite);
    },{ timeout:30000 }).toBe(true);
    // Opening the link is enough to create the account.
    const options = await request.fetch(parentOrigin + '/papi/v1/auth/passkey/options',{ method:'POST',failOnStatusCode:false,
      headers:{ origin:parentOrigin,'content-type':'application/json' },data:JSON.stringify({ invite }) });
    expect(options.status()).toBe(200);
    const account = one(`select u.first_name,u.last_name from users u join app.verified_addresses a on a.user_id=u.id where a.email=$1`,[guardian]);
    expect(account.last_name).not.toBe('Демо налог');
  });

  test('F06-E8 invitations leave only on confirmation of a file without errors',async ({ request }) => {
    const data = seedTeacher({ pupils:[['Ђорђе','Џајић'],['Ана','Белић']] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    const first = 'qa-r1-' + data.school + '@example.invalid',second = 'qa-r2-' + data.school + '@example.invalid';
    const csv = 'first,last,class,email\nЂорђе,Џајић,' + data.label + ',' + first + '\nАна,Белић,' + data.label + ',' + second;
    expect((await upload(request,who,scope,'guardians',csv,false)).body.rows.map(row => row.action)).toEqual(['create','create']);
    expect(mailCount(data.school,'invite'),'after the preview').toBe(0);
    expect(one('select count(*)::int as count from guardians where school_id=$1',[data.school]).count).toBe(0);
    const broken = await upload(request,who,scope,'guardians',csv + '\nНема,Таквог,' + data.label + ',qa-r3@example.invalid');
    expect(broken.body).toMatchObject({ committed:false,applied:0,rows:[{ line:2,action:'create' },{ line:3,action:'create' },{ line:4,error:'student_unavailable' }] });
    expect(mailCount(data.school,'invite'),'after a confirmation with one bad row').toBe(0);
    expect((await upload(request,who,scope,'guardians',csv)).body).toMatchObject({ committed:true,applied:2 });
    expect(mailCount(data.school,'invite'),'after the confirmation').toBe(2);
    expect((await upload(request,who,scope,'guardians',csv)).body).toMatchObject({ committed:true,applied:0 });
    expect(mailCount(data.school,'invite'),'after the same file again').toBe(2);
    await expect.poll(async () => (await mailFor(request,first)).length,{ timeout:30000 }).toBe(1);
  });

  test('F06-E9 sending the file again after the 72 hours renews an invitation nobody opened',async ({ request }) => {
    const data = seedTeacher({ pupils:[['Ђорђе','Џајић']] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    const email='qa-r-'+data.school+'@example.invalid';
    const csv='first,last,class,email\nЂорђе,Џајић,'+data.label+','+email;
    expect((await upload(request,who,scope,'guardians',csv)).body.applied).toBe(1);
    await expect.poll(async ()=>(await mailFor(request,email)).length,{timeout:30000}).toBe(1);
    sql("update guardians set invite_expires_at=now()-interval '1 hour' where school_id=$1",[data.school]);
    const again = await upload(request,who,scope,'guardians',csv);
    expect(again.body.rows[0].action).toBe('renew');
    await expect.poll(async ()=>(await mailFor(request,email)).length,{timeout:30000}).toBe(2);
    const links=(await mailFor(request,email)).map(mail=>mail.text.match(/#invite=([a-f0-9]{64})/)?.[1]);
    expect(links.every(Boolean)).toBe(true);
    expect(new Set(links).size).toBe(2);
  });

  test('F06-E10 a name that looks like a formula is kept as typed and neutralised in the movement export',async ({ page,context,request }) => {
    const data = seedTeacher({ pupils:[['Ана','Белић']] });
    const who = apiSession(data.coordinator);
    const csv = 'first,last,class,roll\n"=HYPERLINK(""http://evil.example"",""x"")",@SUM(1+1),' + data.label + ',9\n+381,-2+3,' + data.label + ',10';
    expect((await upload(request,who,scopeOf(data),'pupils',csv)).body).toMatchObject({ committed:true,applied:2 });
    expect(one('select first_name from students where school_id=$1 and last_name=$2',[data.school,'@SUM(1+1)']).first_name)
      .toBe('=HYPERLINK("http://evil.example","x")');
    await authenticator(context,page);
    await staffSignIn(page,data.setup);
    await page.getByText('Одељење и предмет',{ exact:true }).first().click();
    await button(page,'Записници и кретање ученика').first().click();
    await expect(page.getByRole('heading',{ name:'Записници и кретање ученика' })).toBeVisible();
    await expect(page.getByRole('cell',{ name:'Ана Белић' })).toBeVisible();
    const download = page.waitForEvent('download');
    await button(page,'Преузми CSV').click();
    const file = readFileSync(await (await download).path(),'utf8');
    const cells = file.split('\r\n').flatMap(line => line.split('","').map(cell => cell.replace(/^﻿?"|"$/g,'')));
    for (const cell of cells) expect(cell,'no cell starts a formula').not.toMatch(/^[\s]*[=+@-]/);
    expect(file).toContain(`"'=HYPERLINK(""http://evil.example"",""x"") @SUM(1+1)"`);
  });

  test('F06-E11 file limits and format errors',async ({ request }) => {
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    const send = (csv,kind = 'classes',confirm = false) => upload(request,who,scope,kind,csv,confirm);
    // BOM, CRLF, quoted comma, doubled quote, a line break inside quotes and columns in another order
    const fine = await send('﻿grade,shift,label\r\n5,A,"V-91, ""издвојено"""\r\n6,B,"VI\n-1"\r\n');
    expect(fine.body.rows).toMatchObject([{ line:2,action:'create' },{ line:3,action:'create' }]);
    for (const [name,csv] of [['header only','label,grade,shift\n'],['empty',' '],['unknown column','label,grade,smena\nV-1,5,A'],
      ['missing column','label,grade\nV-1,5'],['repeated column','label,label,grade\nV-1,V-1,5']]) {
      const result = await send(csv);
      expect([result.status,result.body.error],name).toEqual([409,'csv_header']);
    }
    for (const [name,csv] of [['quote inside a plain field','label,grade,shift\nV"1,5,A'],['text after a closing quote','label,grade,shift\n"V-1"x,5,A'],
      ['open quote','label,grade,shift\n"V-1,5,A']]) {
      const result = await send(csv);
      expect([result.status,result.body.error],name).toEqual([409,'csv_format']);
    }
    const rows = await send('label,grade,shift\nV-1,9,A\nV-2,5,C\n,5,A\nV-3,5\nV-4,5,A,extra\n' + 'Ш'.repeat(81) + ',5,A\n' + 'Ш'.repeat(80) + ',5,B\nV-5,пет,A\nV-6,5.5,A');
    expect(rows.body.rows.map(row => row.error ?? row.action)).toEqual(
      ['invalid_input','invalid_input','invalid_input','invalid_input','invalid_input','invalid_input','create','invalid_input','invalid_input']);
    expect(rows.body.rows.map(row => row.line)).toEqual([2,3,4,5,6,7,8,9,10]);
    const many = 'label,grade,shift\n' + Array.from({ length:501 },(_,index) => 'V-' + index + ',5,A').join('\n');
    expect((await send(many)).body.error).toBe('csv_limit');
    expect((await send('label,grade,shift\n' + 'x'.repeat(110001))).status).toBe(400);
    expect((await send('label,grade,shift\n' + 'ш'.repeat(100000))).status).toBe(413);
    expect((await call(request,who,'POST','/school-office/setup',{ ...scope,kind:'schools',csv:'a\nb' })).status).toBe(400);
    expect(one("select count(*)::int as count from classes where school_id=$1 and label<>$2",[data.school,data.label]).count).toBe(0);
  });

  test('F06-E12 one bad row keeps the whole file out, and the report names the right lines',async ({ request }) => {
    const data = seedTeacher({ pupils:[] });
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    const year = termOf();
    await upload(request,who,scope,'classes','label,grade,shift\nV-91,5,A');
    const pupils = 'first,last,class,roll\nАна,Анић,V-91,1\n\nБора,Борић,V-99,2\nВера,Верић,V-91,1\n"Гора\nна",Горић,V-91,3\nДара,Дарић,V-91,4';
    const result = await upload(request,who,scope,'pupils',pupils);
    expect(result.body).toMatchObject({ committed:false,applied:0 });
    expect(result.body.rows).toMatchObject([{ line:2,action:'create' },{ line:4,error:'class_unavailable' },{ line:5,error:'register_roll_taken' },
      { line:6,action:'create' },{ line:8,action:'create' }]);
    expect(one('select count(*)::int as count from students where school_id=$1',[data.school]).count).toBe(0);
    await upload(request,who,scope,'pupils','first,last,class,roll\nАна,Анић,V-91,1');
    await upload(request,who,scope,'groups','class,name\nV-91,Група 1');
    const errors = async (kind,csv) => (await upload(request,who,scope,kind,csv,false)).body.rows.map(row => row.error ?? row.action);
    expect(await errors('members','class,group,first,last,from,to\nV-91,Група 1,Ана,Анић,' + shiftDate(year.starts_on,-1) + ',\n' +
      'V-91,Група 9,Ана,Анић,' + year.starts_on + ',\nV-91,Група 1,Нема,Таквог,' + year.starts_on + ',\nV-91,Група 1,Ана,Анић,' + today() + ',' + shiftDate(today(),-1)))
      .toEqual(['register_rule','group_unavailable','student_unavailable','register_rule']);
    expect(await errors('assignments','class,subject,teacher,group\nV-91,Хемија,qa@example.invalid,\nV-91,МАТ,nema@example.invalid,\nV-91,МАТ,' + data.email + ',Група 9'))
      .toEqual(['subject_unavailable','teacher_unavailable','group_unavailable']);
    expect(await errors('timetable','class,subject,teacher,group,weekday,period,shift,room,from,to\nV-91,МАТ,' + data.email + ',,1,1,A,,' + year.starts_on + ','))
      .toEqual(['assignment_unavailable']);
    expect(await errors('subjects','code\nXXX\nMAT')).toEqual(['codebook_code','unchanged']);
    expect(await errors('calendar','date,kind,weekday\n' + shiftDate(year.ends_on,1) + ',holiday,\n' + today() + ',saturday_as,\n2026-02-30,holiday,'))
      .toEqual(['register_rule','register_rule','invalid_input']);
    expect(await errors('staff','first,last,email,workload\nА,Б,није-адреса,50\nА,Б,qa-w@example.invalid,101\nДруго,Име,' + data.email + ',50'))
      .toEqual(['invalid_input','invalid_input','record_conflict']);
  });

  test('F06-E13 a timetable file reports clashes per line and saves nothing',async ({ request }) => {
    const data = seedTeacher();
    const who = apiSession(data.coordinator);
    const scope = scopeOf(data);
    const year = termOf();
    const line = (period,room) => data.label + ',МАТ,' + data.email + ',,1,' + period + ',A,' + room + ',' + year.starts_on + ',';
    const header = 'class,subject,teacher,group,weekday,period,shift,room,from,to\n';
    const result = await upload(request,who,scope,'timetable',header + line(1,'7') + '\n' + line(1,'8') + '\n' + line(2,'7'));
    expect(result.body).toMatchObject({ committed:false,rows:[{ line:2,action:'create' },{ line:3,error:'timetable_conflict' },{ line:4,action:'create' }] });
    expect(one('select count(*)::int as count from app.timetable_drafts where school_id=$1',[data.school]).count).toBe(0);
  });

  test('F06-N1 only the coordinator of this school in the current year may import',async ({ request }) => {
    const data = seedTeacher();
    const other = seedTeacher();
    const scope = scopeOf(data);
    const csv = 'label,grade,shift\nV-91,5,A';
    const people = { teacher:apiSession(data.teacher),director:apiSession(data.director),pedagogue:seedRole(data.school,'pedagogue'),
      secretary:seedRole(data.school,'secretary',['Сека','Секретарић']),region:seedRegional(),'other coordinator':apiSession(other.coordinator) };
    for (const [name,who] of Object.entries(people)) {
      expect((await upload(request,who,scope,'classes',csv)).status,name + ' import').toBe(403);
      expect((await office(request,who,scope).get('setup')).status,name + ' setup').toBe(403);
    }
    const coordinator = apiSession(data.coordinator);
    // One earlier year is enough for every run on the same database.
    const past = (one('select id from school_years where not is_current order by starts_on limit 1') ??
      one("insert into school_years(label,starts_on,term2_starts_on,ends_on,is_current) values('QA прошла година',current_date-900,current_date-700,current_date-540,false) returning id")).id;
    expect((await call(request,coordinator,'POST','/school-office/setup',{ school:data.school,year:past,kind:'classes',csv })).status).toBe(403);
    expect((await call(request,{ ...coordinator,cookie:'' },'POST','/school-office/setup',{ ...scope,kind:'classes',csv })).status).toBe(401);
    expect(one('select count(*)::int as count from classes where school_id=$1',[data.school]).count).toBe(1);
  });
});

// The request fixture is not part of the page fixture set in the one case that needs both early.
function request(page) { return page.context().request; }
