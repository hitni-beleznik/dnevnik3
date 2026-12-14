import { closedCouncil,examPeriod } from './support/m4qa.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  test,expect,seedTeacher,seedGrade,seedGuardian,acceptedGuardian,authenticator,staffSignIn,parentSignIn,
  setupLink,sql,sqlMany,one,today,shiftDate,origin,YEAR,
} from './support/qa.mjs';
import { apiSession,call,parentGet } from './support/m2.mjs';
import { office,scopeOf,seedRole,button } from './support/m3.mjs';
import { captureM4 as capture,m4Folder as folder } from './support/m4.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAKElEQVQ4jWMI8d9DFcQwalDIaBiFjKYj/9Es4j9ajOwZLSH3DGQtAgAoKhXu9gsxHQAAAABJRU5ErkJggg==','base64');
const job=()=>randomUUID().replaceAll('-','').slice(0,16).toUpperCase();
const getUrl=(path,scope,filters={})=>'/api/v1/school-office/'+path+'?'+new URLSearchParams({...scope,...filters});
const ok=async result=>{
  const response=await result;
  expect(response.status,JSON.stringify(response.body)).toBe(200);
  return response.body;
};
const enter=async (page,title)=>{
  await button(page,title).click();
  await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
};
const revoke=actor=>sql('update sessions set revoked_at=now() where id=$1',[actor.session]);
const settle=page=>expect(page.getByText('Учитавање…',{exact:true})).toHaveCount(0);

function closedFinal(data,value=1) {
  const council=randomUUID();
  const student=data.students[0].id;
  // Import a historical, already signed council as a fixture. The real close
  // workflow and its guards are exercised by m2-f05 and the schema suite.
  sqlMany([
    ["set local session_replication_role='replica'"],
    [`insert into class_council_sessions(id,school_id,class_id,term,held_on,status,closed_by,closed_at)
      values($1,$2,$3,'2',current_date,'closed',$4,now())`,[council,data.school,data.classId,data.teacher]],
    [`insert into final_grades(school_id,class_id,student_id,subject_id,term,proposed_value,final_value,
      proposed_by,confirmed_by,confirmed_at,council_session_id) values($1,$2,$3,$4,'2',$5,$5,$6,$6,now(),$7)`,
    [data.school,data.classId,student,data.math,value,data.teacher,council]],
  ]);
}

test('F12 transfer consent, history, guardian carry-over, terminal decisions and office scope',async ({request,page,context},info)=>{
  test.setTimeout(120000);
  const source=seedTeacher();
  const destination=seedTeacher();
  const stranger=seedTeacher();
  const sender=seedRole(source.school,'secretary'),receiver=seedRole(destination.school,'secretary');
  const from=office(request,sender,scopeOf(source)),to=office(request,receiver,scopeOf(destination));
  const unrelated=office(request,seedRole(stranger.school,'secretary'),scopeOf(stranger));
  const [first,second,third,fourth]=source.students;
  const guardian=acceptedGuardian(first.id);
  const mark=seedGrade({student:first.id,classId:source.classId,teacher:source.teacher,value:4,date:shiftDate(today(),-2)});
  const transfer={student:first.id,class:destination.classId,date:today()};
  expect((await from.get('register',{},apiSession(source.teacher))).status).toBe(403);
  expect((await from.get('register/destinations',{destination:destination.school},apiSession(source.director))).status).toBe(403);
  expect((await from.post('register/transfer',{...transfer,class:source.classId})).status).toBe(403);
  const {id}=await ok(from.post('register/transfer',transfer));
  expect(await ok(from.post('register/transfer',transfer))).toEqual({id});
  expect((await to.get('register/pupil',{student:first.id})).status).toBe(404);
  expect((await ok(to.get('register'))).transfers).toContainEqual(expect.objectContaining({id,status:'pending',first_name:first.first_name}));
  expect((await unrelated.post('register/transfer/decision',{transfer:id,action:'accept'})).status).toBe(404);
  expect((await from.post('register/transfer/decision',{transfer:id,action:'accept'})).status).toBe(404);
  const decision={transfer:id,action:'accept'};
  await authenticator(context,page);
  await staffSignIn(page,setupLink(receiver.id));
  await enter(page,'Управа школе');
  await enter(page,'Матична књига');
  await button(page,'Преласци између школа').click();
  await expect(page.getByText('Чека сагласност')).toBeVisible();
  await capture(page,info,'s26-intake');
  await button(page,'Прихвати').click();
  await expect(page.getByText(/· Прихваћен$/)).toBeVisible();
  await Promise.all([ok(to.post('register/transfer/decision',decision)),ok(to.post('register/transfer/decision',decision))]);
  expect((await ok(to.get('register/pupil',{student:first.id}))).marks).toContainEqual(expect.objectContaining({id:mark,value:4}));
  expect((await ok(to.get('register/pupil',{student:first.id}))).history.map(row=>row.status)).toEqual(['active','left']);
  expect((await ok(from.get('register/pupil',{student:first.id}))).history.map(row=>row.status)).toEqual(['left']);
  expect(one('select access_enabled from guardians where (school_id,student_id,user_id)=($1,$2,$3)',
    [destination.school,first.id,guardian.parent]).access_enabled).toBe(true);
  for (const [student,status,desk] of [[second,'withdrawn',from],[third,'rejected',to],[fourth,'expired',to]]) {
    const proposal=await ok(from.post('register/transfer',{...transfer,student:student.id}));
    if (status==='expired') {
      sql("update student_transfers set created_at=now()-interval '31 days' where id=$1",[proposal.id]);
      expect((await desk.post('register/transfer/decision',{transfer:proposal.id,action:'accept'})).status).toBe(409);
    } else await ok(desk.post('register/transfer/decision',{transfer:proposal.id,action:status}));
    expect((await ok(to.get('register'))).transfers).toContainEqual(expect.objectContaining({id:proposal.id,status}));
  }
});

test('S26 secretary creates and searches a JOB enrolment from the office and records departure',async ({page,context,request,guard},info)=>{
  test.setTimeout(180000);
  const school=seedTeacher();
  const secretary=seedRole(school.school,'secretary');
  const desk=office(request,secretary,scopeOf(school));
  const person={id:randomUUID(),class:school.classId,job:job(),first:'Александра',last:'Радосављевић',date:today()};
  expect((await desk.post('register/enrol',{...person,job:'1234567890123'})).status).toBe(400);
  expect((await desk.post('register/enrol',{...person,date:shiftDate(today(),1)})).status).toBe(409);
  expect((await desk.post('register/enrol',person,apiSession(school.director))).status).toBe(403);
  expect(await ok(desk.post('register/enrol',person))).toEqual({id:person.id});
  expect(await ok(desk.post('register/enrol',person))).toEqual({id:person.id});
  expect((await desk.post('register/enrol',{...person,id:randomUUID()})).status).toBe(409);
  expect((await ok(desk.get('register',{search:'Radosavljević'}))).pupils).toContainEqual(expect.objectContaining({id:person.id}));

  await authenticator(context,page);
  await staffSignIn(page,setupLink(secretary.id));
  await enter(page,'Управа школе');
  await enter(page,'Матична књига');
  await expect(page.getByRole('table')).toBeVisible();
  await capture(page,info,'s26-register');
  await button(page,'Упиши ученика').focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Име',{exact:true}).fill('Љиљана');
  await page.getByLabel('Презиме',{exact:true}).fill('Станисављевић-Петронијевић');
  const pupilJob=job();
  await page.getByLabel('ЈОБ',{exact:true}).fill(pupilJob);
  await page.getByLabel('Одељење',{exact:true}).selectOption(school.classId);
  await capture(page,info,'s26-enrol');
  guard.allow(/ERR_INTERNET_DISCONNECTED|ERR_FAILED/);
  await context.setOffline(true);
  await button(page,'Сачувај упис').click();
  await expect(page.getByText('Промена није сачувана. Покушајте поново.')).toBeVisible();
  await context.setOffline(false);
  await button(page,'Сачувај упис').click();
  await expect(page.getByRole('heading',{name:'Љиљана Станисављевић-Петронијевић'})).toBeVisible();
  await expect(page.getByText('Историја школовања')).toBeVisible();
  await capture(page,info,'s26-history');
  await button(page,'Предложи прелазак').click();
  await settle(page);
  await capture(page,info,'s26-transfer-form');
  await button(page,'Одлазак из школе').click();
  await page.getByLabel('Статус уписа').selectOption('left');
  await page.getByLabel('Разлог одласка').fill('Одлазак по захтеву старатеља.');
  await button(page,'Потврди одлазак').click();
  await expect(page.getByText('Исписан',{exact:true})).toBeVisible();
  await button(page,'Списак ученика').click();
  await page.getByRole('searchbox').fill(pupilJob);
  await button(page,'Претражи').click();
  await expect(page.getByRole('row')).toHaveCount(2);
  await button(page,'Преласци између школа').click();
  await expect(page.getByRole('heading',{name:'Захтеви за прелазак'})).toBeVisible();
  await capture(page,info,'s26-transfers');
});

test('F11 August and class exams provide effective finals alongside the council outcome',async ({request})=>{
  const data=seedTeacher();
  closedCouncil(data,[[data.students[0].id,data.math,1]],{unrated:[[data.students[1].id,data.math]]});
  const secretary=seedRole(data.school,'secretary');
  const desk=office(request,secretary,scopeOf(data));
  expect((await desk.get('exams',{},apiSession(data.teacher))).status).toBe(403);
  expect((await desk.get('exams',{},apiSession(seedTeacher().director))).status).toBe(403);

  for (const [kind,pupil,grade,council_value] of [
    ['makeup',data.students[0],4,'1'],['class',data.students[1],3,'Неоцењен'],
  ]) {
    const period=await examPeriod(desk,data,{kind});
    period.start();
    const entry={student:pupil.id,subject:data.math};
    expect((await period.send('register',{...entry,subject:data.serbian})).status).toBe(409);
    await ok(period.send('register',entry));
    await ok(period.send('register',entry));
    expect((await period.send('close')).status).toBe(409);
    const result={...entry,grade,passed:true};
    await ok(period.send('result',result));
    await period.publish();
    await ok(period.send('result',result));
    expect((await period.send('result',{...result,grade:5})).status).toBe(409);
    expect((await period.view()).entries).toContainEqual(expect.objectContaining({grade,passed:true}));
    const parent=apiSession(acceptedGuardian(pupil.id).parent,'parent');
    const {body}=await parentGet(request,parent,'/children/'+pupil.id+'/schoolwork',
      response=>response.body?.finals?.some(row=>row.final_value===grade));
    expect(body.finalHistory).toContainEqual(expect.objectContaining({council_value,effective_value:String(grade)}));
    const register=await ok(desk.get('register/pupil',{student:pupil.id}));
    expect(register.finals).toContainEqual(expect.objectContaining({council_value,effective_value:String(grade)}));
  }
  const term=await ok(call(request,apiSession(data.teacher),'GET','/classes/'+data.classId+'/term?term=2'));
  expect(term.entries).toEqual(expect.arrayContaining([
    expect.objectContaining({student_id:data.students[0].id,exam:true,final_value:4}),
    expect.objectContaining({student_id:data.students[1].id,exam:true,final_value:3}),
  ]));
  expect(one('select final_value from final_grades where student_id=$1',[data.students[0].id]).final_value).toBe(1);
  const annual={period:randomUUID(),action:'create',kind:'final',term:'other',starts:today(),ends:today()};
  expect((await desk.post('exams',annual)).status).toBe(400);
  await ok(desk.post('exams',{...annual,format:'Демо модел – три теста'}));
  expect((await ok(desk.get('exams',{period:annual.period}))).selected.recording_format).toBe('Демо модел – три теста');
});

test('F13 PDF snapshots, duplicate serials, cancellation, and document leak checks',async ({page,context,request},info)=>{
  test.setTimeout(180000);
  const data=seedTeacher({pupils:[[
    'Александра-Милица-Јелисавета-Петра-Исидора',
    'Станисављевић-Петронијевић-Радосављевић-Љубисављевић',
  ]]});
  const student=data.students[0].id;
  sql("update schools set level='secondary' where id=$1",[data.school]);
  sql('insert into student_identifiers(student_id,job) values($1,$2)',[student,job()]);
  closedFinal(data,4);
  const secretary=seedRole(data.school,'secretary'),director=apiSession(data.director);
  const other=seedTeacher();
  const outsider=seedRole(other.school,'secretary'),unrelatedParent=apiSession(acceptedGuardian(other.students[0].id).parent,'parent');
  const scope=scopeOf(data);
  const desk=office(request,secretary,scope);
  const input={student,form:'certificate',term:'2'};
  expect((await desk.get('documents/preview',{...input,term:'1'})).status).toBe(409);
  expect((await desk.get('documents/preview',input,outsider)).status).toBe(403);
  expect((await desk.get('documents/preview',input,apiSession(data.coordinator))).status).toBe(403);
  expect((await desk.post('documents/issue',{...input,id:randomUUID(),script:'cyrl'},director)).status).toBe(403);

  await authenticator(context,page);
  await staffSignIn(page,setupLink(secretary.id));
  await enter(page,'Управа школе');
  await enter(page,'Јавне исправе');
  await expect(page.getByRole('heading',{name:'Припрема документа'})).toBeVisible();
  await page.getByLabel('Ученик',{exact:true}).selectOption(student);
  await page.getByLabel('Врста документа').selectOption('certificate');
  await page.getByLabel('Полугодиште',{exact:true}).selectOption('2');
  await button(page,'Прикажи нацрт').click();
  await expect(page.getByRole('article',{name:'Преглед документа'})).toBeVisible();
  await capture(page,info,'s27-certificate-preview');
  await button(page,'Издај документ').click();
  await button(page,'Потврди издавање').click();
  await expect(page.getByText('PDF се припрема.')).toBeVisible();
  const initial=(await ok(desk.get('documents'))).documents.find(row=>row.form_type==='certificate');
  expect(initial).toBeTruthy();
  const pdfPath=getUrl('documents/pdf',scope,{id:initial.id});
  expect((await call(request,unrelatedParent,'GET',pdfPath.replace('/api/v1',''))).status).toBe(404);
  expect((await desk.get('documents/pdf',{id:initial.id},outsider)).status).toBe(403);
  expect((await office(request,outsider,scopeOf(other)).get('documents/pdf',{id:initial.id})).status).toBe(404);
  const expired=apiSession(data.director);
  revoke(expired);
  expect((await desk.get('documents/pdf',{id:initial.id},expired)).status).toBe(401);

  const serials=[initial.serial_no];
  const files=[['certificate',initial.id]];
  for (const form of ['report_card','attestation','diploma']) {
    await page.getByLabel('Ученик',{exact:true}).selectOption(student);
    await page.getByLabel('Врста документа').selectOption(form);
    if (form==='report_card') await page.getByLabel('Полугодиште',{exact:true}).selectOption('2');
    await button(page,'Прикажи нацрт').click();
    await expect(page.getByRole('article',{name:'Преглед документа'})).toBeVisible();
    await capture(page,info,'s27-'+form+'-preview');
    const command={...input,form,id:randomUUID(),script:form==='report_card'?'latn':'cyrl'};
    if (form==='diploma') {
      await expect(button(page,'Издај документ')).toHaveCount(0);
      expect((await desk.post('documents/issue',command)).status).toBe(409);
      continue;
    }
    const {id}=await ok(desk.post('documents/issue',command));
    expect(await ok(desk.post('documents/issue',command))).toEqual({id});
    const additional=await desk.post('documents/issue',{...command,id:randomUUID()});
    expect(additional.status).toBe(form==='attestation'?200:409);
    if (form==='attestation') files.push(['attestation-additional',additional.body.id]);
    files.push([form,id]);
    serials.push((await ok(desk.get('documents'))).documents.find(row=>row.id===id).serial_no);
  }
  expect(serials.map(Number)).toEqual([1,1,1]);
  const download=async (file,id)=>{
    let response;
    const url=origin+getUrl('documents/pdf',scope,{id});
    await expect.poll(async ()=>{
      response=await request.get(url,{headers:{cookie:secretary.cookie}});
      return response.status();
    },{timeout:35000,intervals:[500,1000,2000]}).toBe(200);
    expect(response.headers()['cache-control']).toBe('no-store');
    expect(response.headers()['content-type']).toContain('application/pdf');
    const content=await response.body();
    expect(content.subarray(0,5).toString()).toBe('%PDF-');
    mkdirSync(folder(info),{recursive:true});
    writeFileSync(resolve(folder(info),file+'.pdf'),content);
  };
  for (const [file,id] of files) await download(file,id);
  await button(page,'Освежи дневник').click();
  await expect(page.getByRole('link',{name:/Преузми PDF/})).toHaveCount(4);
  await capture(page,info,'s27-log');
  const duplicate=await ok(desk.post('documents/issue',{...input,id:randomUUID(),script:'cyrl',duplicate:initial.id}));
  expect((await ok(desk.get('documents'))).documents.find(row=>row.id===duplicate.id)).toMatchObject({duplicate_of:initial.id,status:'issued'});
  expect((await desk.post('documents/cancel',{id:initial.id,reason:'Грешка у евиденцији.'})).status).toBe(403);
  expect((await desk.post('documents/cancel',{id:initial.id,reason:' '},director)).status).toBe(400);
  const cancellation={id:initial.id,reason:'Грешка у евиденцији.'};
  await ok(desk.post('documents/cancel',cancellation,director));
  await ok(desk.post('documents/cancel',cancellation,director));
  expect((await desk.post('documents/cancel',{...cancellation,reason:'Други разлог.'},director)).status).toBe(409);
  await download('certificate-cancelled',initial.id);
  const log=(await ok(desk.get('documents'))).documents;
  expect(log.find(row=>row.id===initial.id)).toMatchObject({status:'cancelled',cancel_reason:cancellation.reason,ready:true});
  expect(log.find(row=>row.id===duplicate.id).status).toBe('cancelled');
  await download('certificate-duplicate',duplicate.id);
  await button(page,'Освежи дневник').click();
  await expect(page.getByText('Грешка у евиденцији.',{exact:true})).toHaveCount(2);
  await capture(page,info,'s27-cancelled-and-duplicate');
});

test('S06 photo re-encoding, role and relationship checks, and keyboard-accessible data and absences tabs',async ({page,context,request},info)=>{
  test.setTimeout(120000);
  const data=seedTeacher(),other=seedTeacher();
  const person=data.students[0],student=person.id;
  const guardian=acceptedGuardian(student),wrong=acceptedGuardian(other.students[0].id);
  const teacher=apiSession(data.teacher),secretary=seedRole(data.school,'secretary');
  const outsider=seedRole(other.school,'secretary'),director=apiSession(data.director);
  const sameSchoolTeacher=apiSession(data.colleague);
  const photo={student,image:png.toString('base64')};
  expect((await call(request,secretary,'POST','/students/photo',{...photo,image:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')})).status).toBe(400);
  expect((await call(request,secretary,'POST','/students/photo',{...photo,image:Buffer.alloc(512*1024+1).toString('base64')})).status).toBe(400);
  for (const actor of [outsider,director,sameSchoolTeacher])
    expect((await call(request,actor,'POST','/students/photo',photo)).status).toBe(403);
  await ok(call(request,secretary,'POST','/students/photo',photo));
  const path='/students/'+student+'/photo';
  const image=await request.get(origin+'/api/v1'+path,{headers:{cookie:teacher.cookie}});
  expect(image.status()).toBe(200);
  expect(image.headers()['content-type']).toContain('image/jpeg');
  expect(image.headers()['cache-control']).toBe('no-store');
  expect((await image.body()).subarray(0,3).toString('hex')).toBe('ffd8ff');
  expect((await call(request,outsider,'GET',path)).status).toBe(404);
  expect((await call(request,sameSchoolTeacher,'GET',path)).status).toBe(404);
  expect((await call(request,teacher,'POST','/students/notes',{student,notes:'Пробна приватна белешка.'})).status).toBe(200);
  expect((await call(request,secretary,'POST','/students/notes',{student,notes:'Проба'})).status).toBe(403);
  expect((await ok(call(request,director,'GET','/students/'+student+'/details'))).notes).toBeNull();
  const pupilPhoto='/children/'+student+'/photo';
  expect((await parentGet(request,apiSession(guardian.parent,'parent'),pupilPhoto)).status).toBe(200);
  expect((await parentGet(request,apiSession(wrong.parent,'parent'),pupilPhoto)).status).toBe(404);
  revoke(teacher);
  expect((await call(request,teacher,'GET',path)).status).toBe(401);

  await authenticator(context,page);
  await staffSignIn(page,data.setup);
  await button(page,'Именик').click();
  await page.getByRole('button',{name:new RegExp(person.first_name+' '+person.last_name)}).click();
  const tab=page.getByRole('tab',{name:'Оцене'});
  await tab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab',{name:'Подаци'})).toBeFocused();
  // Radix may use automatic or manual activation depending on the host platform.
  await page.keyboard.press('Enter');
  await expect(page.getByText('Контакти старатеља')).toBeVisible();
  await capture(page,info,'s06-student-data');
  await page.getByLabel('Фотографија ученика').setInputFiles({name:'demo.png',mimeType:'image/png',buffer:png});
  await button(page,'Сачувај фотографију').click();
  await expect(page.getByText('Сачувано.',{exact:true})).toBeVisible();
  await page.getByRole('tab',{name:'Изостанци'}).click();
  await capture(page,info,'s06-absences');
});

test('M4 guardian switches children across schools and sees the assigned teachers’ subject notes',async ({page,context,request},info)=>{
  test.setTimeout(120000);
  const first=seedTeacher({pupils:[['Ђорђе','Џајић']]}),second=seedTeacher({pupils:[['Љиљана','Њежић']]});
  const child=first.students[0],sibling=second.students[0];
  const guardian=seedGuardian(child.id);
  const mark=seedGrade({student:sibling.id,classId:second.classId,teacher:second.teacher});
  sqlMany([
    ["insert into memberships(school_id,user_id,role) values($1,$2,'guardian')",[second.school,guardian.parent]],
    ['insert into guardians(school_id,student_id,user_id,invite_email,accepted_at) values($1,$2,$3,$4,now())',
      [second.school,sibling.id,guardian.parent,guardian.email]],
    ['update grades set note=$2 where id=$1',[mark,'Вежбати сабирање разломака.']],
  ]);
  const actor=apiSession(guardian.parent,'parent');
  const before=await parentGet(request,actor,'/children',response=>response.body?.length===1);
  expect(before.body[0].id).toBe(sibling.id);
  await authenticator(context,page);
  await parentSignIn(page,guardian.invite,/Ђорђе Џајић|Љиљана Њежић/);
  const children=await parentGet(request,actor,'/children',response=>response.body?.length===2);
  expect(new Set(children.body.map(row=>row.school_name)).size).toBe(2);
  await button(page,'Љиљана Њежић').click();
  await button(page,'Све оцене').click();
  await button(page,'Математика').click();
  await expect(page.getByText('Вежбати сабирање разломака.')).toBeVisible();
  await capture(page,info,'parent-subject-notes');
});

test('S24 and S25 the secretary registers and the commission publishes an exam from the office',async ({page,context,request},info)=>{
  test.setTimeout(180000);
  const data=seedTeacher({pupils:[['Ангелина','Зорјанић']]});
  closedFinal(data);
  const secretary=seedRole(data.school,'secretary');
  const year=one('select extract(year from term2_starts_on)::int as year from school_years where id=$1',[YEAR]).year;
  await authenticator(context,page);
  await staffSignIn(page,setupLink(secretary.id));
  await enter(page,'Управа школе');
  await enter(page,'Испити');
  await button(page,'Нови испитни рок').click();
  await page.getByLabel('Испитни рок',{exact:true}).selectOption('august');
  await page.getByLabel('Почетак рока').fill(year+'-08-21');
  await page.getByLabel('Крај рока').fill(year+'-08-22');
  await capture(page,info,'s24-period-form');
  await button(page,'Сачувај рок').click();
  await expect(page.getByRole('heading',{name:'Испитна комисија'})).toBeVisible();
  for (const [user,duty] of [[data.director,'chair'],[data.teacher,'examiner'],[data.colleague,'member']]) {
    const target=page.getByLabel('Запослени',{exact:true});
    await target.selectOption(user);
    await page.getByLabel('Улога',{exact:true}).selectOption(duty);
    await button(page,'Упиши члана').click();
    await expect(button(page,'Упиши члана')).toBeEnabled();
  }
  await expect(page.locator('[aria-current="step"]')).toContainText('Комисија');
  await capture(page,info,'s24-commission');
  await button(page,'Отвори пријаве').click();
  await page.getByLabel('Ученик и предмет').selectOption(data.students[0].id+' '+data.math);
  await button(page,'Пријави ученика').click();
  await expect(page.locator('[aria-current="step"]')).toContainText('Резултати');
  await expect(button(page,'Упиши резултат')).toHaveCount(0);
  const scope=scopeOf(data);
  const desk=office(request,secretary,scope);
  const period=(await ok(desk.get('exams'))).periods[0].id;
  sql('update exam_periods set starts_on=current_date where id=$1',[period]);
  const examiner=apiSession(data.teacher),member=apiSession(data.colleague),director=apiSession(data.director);
  const post=(action,who,extra={})=>desk.post('exams',{period,action,...extra},who);
  const entry={student:data.students[0].id,subject:data.math};
  const examinerContext=await context.browser().newContext();
  try {
    const input=await examinerContext.newPage();
    await authenticator(examinerContext,input);
    await staffSignIn(input,data.setup);
    await enter(input,'Управа школе');
    await enter(input,'Испити');
    await button(input,'Поправни испит').click();
    await input.getByLabel('Оцена',{exact:true}).fill('4');
    await capture(input,info,'s24-results');
    await button(input,'Упиши резултат').click();
    await button(input,'Потврди резултат').click();
    await expect(input.getByText(/1 \/ 2/)).toBeVisible();
  } finally { await examinerContext.close(); }
  const {entries:[row]}=await ok(desk.get('exams',{period},examiner));
  await ok(post('confirm',member,{...entry,version:row.version}));
  await ok(post('close',director));
  await button(page,'Списак рокова').click();
  await button(page,'Поправни испит').click();
  await expect(page.getByText('4 · Положио')).toBeVisible();
  await expect(page.getByText(/· Закључен/)).toBeVisible();
  await capture(page,info,'s24-closed');
  await button(page,'Назад').click();
  await enter(page,'Завршни испит и матура');
  await button(page,'Нови испитни рок').click();
  await page.getByLabel('Врста испита').selectOption('matura');
  await page.getByLabel('Програм и правила за ову годину').fill('Демо програм по школској години');
  await capture(page,info,'s25-annual');
});

test('M4 staff switches school and class from the header and the director reads the teacher summary',async ({page,context,request},info)=>{
  test.setTimeout(120000);
  const first=seedTeacher(),other=seedTeacher();
  sqlMany([
    ["insert into memberships(school_id,user_id,role) values($1,$2,'teacher')",[other.school,first.teacher]],
    ["insert into memberships(school_id,user_id,role) values($1,$2,'director')",[first.school,first.teacher]],
    ['insert into teaching_assignments(school_id,class_id,subject_id,teacher_id) values($1,$2,$3,$4)',
      [other.school,other.classId,other.serbian,first.teacher]],
  ]);
  const desk=office(request,apiSession(first.teacher),scopeOf(first));
  expect((await desk.get('teacher-summary')).status).toBe(200);
  expect((await desk.get('teacher-summary',{},apiSession(first.coordinator))).status).toBe(403);
  expect((await desk.get('teacher-summary',{school:other.school})).status).toBe(403);

  await authenticator(context,page);
  await staffSignIn(page,first.setup);
  await button(page,'Школа, година и одељење').click();
  await page.getByRole('banner').getByLabel('Школа',{exact:true}).selectOption(other.school);
  await expect(page.getByRole('main').getByText('Српски језик',{exact:true})).toBeVisible();
  await page.getByRole('banner').getByLabel('Одељење',{exact:true}).selectOption(other.classId);
  await capture(page,info,'school-context');
  await page.getByRole('banner').getByLabel('Школа',{exact:true}).selectOption(first.school);
  await button(page,'Затвори избор').click();
  await enter(page,'Управа школе');
  await enter(page,'Преглед рада школе');
  await button(page,'Преглед свих наставника').click();
  await expect(page.getByRole('cell',{name:'Проба Проверић'})).toBeVisible();
  await capture(page,info,'director-teacher-summary');
});
