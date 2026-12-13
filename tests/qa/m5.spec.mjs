import { randomUUID } from 'node:crypto';
import { test,expect,sqlMany,seedTeacher,YEAR,REGION,PUPILS,authenticator,setupLink,staffSignIn,seedSchool,origin,one,scan,demo,expectNoSideScroll } from './support/qa.mjs';
import { closedCouncil } from './support/m4qa.mjs';
import { seedRole } from './support/m3.mjs';
import { call,apiSession } from './support/m2.mjs';

function officeRole(role,region) {
  const user=randomUUID();
  sqlMany([
    ["insert into users(id,first_name,last_name) values($1,'Пример','Облачић')",[user]],
    ['insert into memberships(user_id,role,region_id) values($1,$2,$3)',[user,role,region]],
  ]);
  return user;
}

test('oversight separates regional data from national cells and pupil records',async ({ request })=>{
  const data=seedTeacher();
  const region=REGION;
  const other=randomUUID();
  sqlMany([['insert into regions(id,name) values($1,$2)',[other,'Тест '+other]]]);
  const inspector=apiSession(officeRole('region',region)), outside=apiSession(officeRole('region',other));
  const ministry=apiSession(officeRole('ministry',null));
  const url='/oversight/region/'+region+'?year='+YEAR+'&term=1';
  const teacher=apiSession(data.teacher),director=apiSession(data.director);
  const secretary=apiSession(seedRole(data.school,'secretary').id);
  const guardian=apiSession(data.teacher,'parent');
  const nationalPath='/oversight/national?year='+YEAR+'&term=1';
  const drill='/oversight/region/'+region+'/school/'+data.school+'?year='+YEAR+'&term=1';
  const calendar='/oversight/calendar?year='+YEAR;
  const codebooks='/oversight/codebooks?year='+YEAR+'&school='+data.school;
  const exchange='/school-office/jisp?year='+YEAR+'&school='+data.school;
  for (const [actor,allowed] of [
    [teacher,[]],[director,[codebooks]],[secretary,[exchange]],[inspector,[url,drill]],
    [outside,[]],[ministry,[nationalPath,calendar,codebooks]],
  ]) {
    for (const path of [url,nationalPath,drill,calendar,codebooks,exchange]) {
      const result=await call(request,actor,'GET',path);
      if (actor===secretary&&path===exchange) {
        expect([200,409]).toContain(result.status); // Some fixture pupils deliberately have no JOB.
      } else {
        expect(result.status,path).toBe(allowed.includes(path)?200:403);
      }
    }
  }
  expect((await request.get(origin+'/api/v1'+url,{headers:{cookie:guardian.cookie}})).status()).toBe(401);
  expect((await call(request,inspector,'GET',url+'&format=csv')).headers['content-type']).toContain('text/csv');
  expect((await call(request,inspector,'GET',url+'&junk=1')).status).toBe(400);
  expect((await call(request,outside,'GET','/oversight/region/'+other+'/school/'+data.school+'?year='+YEAR+'&term=1')).status).toBe(403);
  sqlMany([[`insert into timetable_slots(school_id,class_id,assignment_id,teacher_id,weekday,period_no,shift,valid_from,valid_to)
    select $1,$2,$3,$4,1,1,'morning',monday,monday from (select date_trunc('week',current_date)::date-7 as monday) day`,
    [data.school,data.classId,data.assignment,data.teacher]]]);
  await expect.poll(()=>one('select count(*)::int as n from app.oversight_dirty').n).toBe(0);
  const own=await call(request,inspector,'GET',url);
  expect(own.status).toBe(200);
  expect(own.body.schools.find(row=>row.id===data.school).planned).toBe(1);
  sqlMany([[`insert into calendar_days(school_year_id,school_id,day,kind)
    values($1,$2,date_trunc('week',current_date)::date-7,'holiday')`,[YEAR,data.school]]]);
  await expect.poll(()=>one('select count(*)::int as n from app.oversight_dirty').n).toBe(0);
  const adjusted=await call(request,inspector,'GET',url);
  expect(adjusted.body.schools.find(row=>row.id===data.school).planned).toBe(0);
  const national=await call(request,ministry,'GET','/oversight/national?year='+YEAR+'&term=1');
  expect(national.status).toBe(200);
  expect(national.body.regions.find(row=>row.id===other).metrics.pupils).toBe(0);
  expect(national.body.total.pupils).toBeGreaterThanOrEqual(5);
  for (const payload of [own.body,national.body]) expect(JSON.stringify(payload)).not.toMatch(/first_name|last_name|student_id|"job"|"body"/);
  expect((await call(request,inspector,'GET','/students/'+data.students[0].id+'/card')).status).toBe(404);
});

for (const width of [320,412]) {
  test('school switcher keeps the full name available at '+width+'px',async ({page,context},info)=>{
    const data=seedTeacher();
    const full='ОШ „Звездани луг и венац изнад Сребрне заравни”';
    sqlMany([['update schools set name=$2 where id=$1',[data.school,full]]]);
    await page.setViewportSize({width,height:820});
    await authenticator(context,page);
    const setup=setupLink(data.teacher);
    await page.goto(origin+'/#setup='+setup);
    await page.getByText('Приступни кључеви у Google Password Manager-у',{exact:true}).click();
    await expect(page.getByText(/Reset passkeys/)).toBeVisible();
    if (width===412) await shot(page,info,'passkey-help');
    await staffSignIn(page,setup);
    const control=page.getByRole('button',{name:'Школа, година и одељење'});
    await expect(control).toHaveAttribute('title',full);
    const name=control.locator('span');
    expect(await name.evaluate(span=>{
      const text=span.firstChild,first=document.createRange(),last=document.createRange();
      first.setStart(text,0);first.setEnd(text,1);
      last.setStart(text,text.length-1);last.setEnd(text,text.length);
      const box=span.getBoundingClientRect();
      return first.getBoundingClientRect().left>=box.left-0.5 && last.getBoundingClientRect().right>box.right;
    })).toBe(true);
    await control.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Школа',{exact:true})).toBeVisible();
    await expect(page.locator('.context-school-name')).toHaveText(full);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (width===412) await shot(page,info,'switcher');
  });
}

test('Ministry publishes, a director adopts, and replay keeps the same version',async ({request},info)=>{
  const year=randomUUID();
  const data=seedTeacher();
  const label='Пробна '+year.slice(0,8);
  sqlMany([[`insert into school_years(id,label,starts_on,term2_starts_on,ends_on)
    values($1,$2,current_date+$3::int,current_date+$3::int+120,current_date+$3::int+300)`,[year,label,info.project.name==='mobile'?366:766]]]);
  const ministry=apiSession(officeRole('ministry',null));
  const director=apiSession(data.director), teacher=apiSession(data.teacher);
  const input={year,version:'1',entries:catalog};
  const post=(who,path,value)=>call(request,who,'POST','/oversight/'+path,value);
  expect((await post(director,'codebooks',input)).status).toBe(403);
  expect((await post(ministry,'codebooks',{...input,entries:{...catalog,curricula:[{...catalog.curricula[0],subject:'UNKNOWN'}]}})).status).toBe(400);
  const published=await post(ministry,'codebooks',input);
  expect(published.status).toBe(200);
  expect((await post(ministry,'codebooks',input)).body.id).toBe(published.body.id);
  const adopt={school:data.school,year,version:published.body.id};
  expect((await post(teacher,'codebooks/adopt',adopt)).status).toBe(403);
  expect((await post(director,'codebooks/adopt',adopt)).body.id).toBe(published.body.id);
  expect((await post(director,'codebooks/adopt',adopt)).body.id).toBe(published.body.id);
  expect((await call(request,director,'GET','/oversight/codebooks?year='+year+'&school='+data.school)).body.adopted).toBe(published.body.id);
  expect((await call(request,director,'GET','/oversight/codebooks?year='+YEAR+'&school='+data.school)).body.adopted).toBeNull();
  sqlMany([["insert into programs(level,code,name,duration) values('primary','OSN','Синтетички профил',8) on conflict(code) do nothing"]]);
  const minimum=which=>one(`select (app.grade_requirement($1,$2,p.id,5::smallint,$3)->>'minimum')::int as n
    from programs p where p.code='OSN'`,[data.school,which,data.math]).n;
  expect(minimum(year)).toBe(2);
  expect(minimum(YEAR)).toBe(4);
});

test('secretary exchanges a signed register, with dry run, replay and tamper rejection',async ({request,page,context},info)=>{
  const data=seedTeacher({pupils:PUPILS.slice(0,2)});
  const target=seedSchool();
  const old=seedRole(data.school,'secretary',['Проба','Секретарска']);
  sqlMany([
    ["insert into memberships(school_id,user_id,role) values($1,$2,'secretary')",[target.school,old.id]],
    ['insert into student_identifiers(student_id,job) select id,\'D3-QA-\'||id from students where school_id=$1',[data.school]],
  ]);
  const secretary=apiSession(old.id);
  const director=apiSession(data.director);
  closedCouncil(data,[[data.students[0].id,data.math,4]]);
  const officePath='/school-office/documents/issue';
  const issue=await call(request,secretary,'POST',officePath,{school:data.school,year:YEAR,
    student:data.students[0].id,form:'attestation',id:randomUUID(),script:'cyrl'});
  expect(issue.status).toBe(200);
  const path='/school-office/jisp';
  const exportOf=school=>path+'?year='+YEAR+'&school='+school;
  expect((await call(request,director,'GET',exportOf(data.school))).status).toBe(403);
  const exported=await call(request,secretary,'GET',exportOf(data.school));
  expect(exported.status).toBe(200);
  expect(exported.body.lines).toContain('"type":"pupil"');
  expect(exported.body.lines).toContain('"type":"enrolment"');
  expect(exported.body.lines).toContain('"type":"final"');
  expect(exported.body.lines).toContain('"type":"document"');
  const scope={year:YEAR,school:target.school,bundle:exported.body};
  const send=(change={})=>call(request,secretary,'POST',path,{...scope,dryRun:true,...change});
  expect((await send({bundle:{...exported.body,lines:exported.body.lines+'{}\n'}})).status).toBe(400);
  expect((await send({bundle:{...exported.body,manifest:{...exported.body.manifest,version:2}}})).status).toBe(400);
  sqlMany([["update student_identifiers i set job=job||'-origin' from students s where s.id=i.student_id and s.school_id=$1",[data.school]]]);
  expect((await send()).body.outcome).toBe('ready');
  expect((await send({dryRun:false})).body.outcome).toBe('imported');
  expect((await send({dryRun:false})).body.outcome).toBe('already_imported');
  const reexported=await call(request,secretary,'GET',exportOf(target.school));
  expect(reexported.body.manifest.source).toBe(target.school);
  const documents=await call(request,secretary,'GET','/school-office/documents?year='+YEAR+'&school='+target.school);
  expect(documents.body.importedDocuments).toEqual([expect.objectContaining({form_type:'attestation',student_id:expect.any(String)})]);
  const archived=await call(request,secretary,'GET',exportOf(target.school)+'&view=archive-file');
  expect(archived.body).toEqual(exported.body);
  const archive=await call(request,secretary,'GET',exportOf(target.school)+'&view=archive');
  expect(archive.body.records).toEqual(exported.body.lines.trimEnd().split('\n').map(line=>JSON.parse(line)));
  expect((await call(request,director,'GET',exportOf(target.school)+'&view=archive')).status).toBe(403);
  await authenticator(context,page);
  await staffSignIn(page,setupLink(old.id));
  const press=label=>page.getByRole('button',{name:label,exact:true}).click();
  await press('Управа школе');
  await page.getByRole('main').getByRole('combobox',{name:'Школа',exact:true}).selectOption(target.school);
  await press('ЈИСП размена');
  await press('Увезени регистар');
  await expect(page.getByLabel('Врста записа')).toBeVisible();
  await page.getByLabel('Врста записа').selectOption('document');
  await expect(page.getByText(/Уверење · [0-9]+ · Издата/)).toBeVisible();
  await shot(page,info,'jisp-archive');
});

const catalog={subjects:[{code:'MAT',name:'Математика',numeric:true}],
  profiles:[{code:'OSN',name:'Основна школа',level:'primary',duration:8}],
  curricula:[{profile:'OSN',grade:5,subject:'MAT',weeklyHours:1,minimumGrades:2}],
  gradeTypes:[{code:'ORAL',name:'Усмено'}],behaviourScales:[{code:'OSN',name:'Владање',values:['Добро']}]};

test('eID is off by default and the test IdP links a passkey session and signs in',async ({page,context,browser,request},info)=>{
  if (process.env.QA_EID!=='1') {
    const response=await request.get(origin+'/api/v1/auth/eid');
    expect(await response.json()).toEqual({enabled:false});
    expect((await request.post(origin+'/api/v1/auth/eid/start',{headers:{origin},data:{mode:'login'}})).status()).toBe(404);
    return;
  }
  const data=seedTeacher();
  const nonPasskey=apiSession(data.teacher);
  expect((await call(request,nonPasskey,'POST','/auth/eid/start',{mode:'link'})).status).toBe(403);
  await authenticator(context,page);
  await staffSignIn(page,setupLink(data.teacher));
  await page.getByRole('button',{name:'Безбедност',exact:true}).click();
  await shot(page,info,'eid-link');
  await page.getByRole('button',{name:'Повежи еИД са налогом'}).click();
  await expect(page.getByText('еИД је повезан са налогом.')).toBeVisible();
  expect(one("select count(*)::int as n from audit_log where table_name='eid_links' and actor_id=$1",[data.teacher]).n).toBe(1);
  expect(one("select count(*)::int as n from notifications where user_id=$1 and dedupe_key like 'eid-link:%'",[data.teacher]).n).toBeGreaterThan(0);
  const other=await browser.newContext();
  try {
    await other.addCookies((await context.cookies()).filter(cookie=>cookie.name==='d3-eid-mock'));
    const signIn=await other.newPage();
    await signIn.goto(origin);
    await shot(signIn,info,'eid-login');
    await signIn.getByRole('button',{name:'Пријави ме преко еИД'}).click();
    await expect(signIn.getByRole('heading',{name:'Моја одељења'})).toBeVisible();
  } finally {await other.close();}
  expect(one("select count(*)::int as n from login_events where user_id=$1 and method='eid'",[data.teacher]).n).toBe(1);
  expect(one("select count(*)::int as n from sessions where user_id=$1 and shared and revoked_at is null",[data.teacher]).n).toBe(1);
});

async function shot(page,info,name) {
  await scan(page,name);
  if (process.env.QA_SCREENSHOTS!=='1') return;
  const output=process.env.QA_OUTPUT??'test-results/qa';
  await page.screenshot({path:output+'/m5-'+info.project.name+'-'+name+'-cyrl.png',fullPage:true});
  await page.getByRole('button',{name:'Latinica',exact:true}).click();
  await expect(page.getByRole('button',{name:'Ћирилица',exact:true})).toBeVisible();
  await scan(page,name+' (Latin)');
  await page.screenshot({path:output+'/m5-'+info.project.name+'-'+name+'-latn.png',fullPage:true});
  await page.getByRole('button',{name:'Ћирилица',exact:true}).click();
}

test('oversight region, Ministry and calendar entry points',async ({page,context},info)=>{
  const data=seedTeacher();
  const scaled=process.env.QA_BELGRADE_SEED==='1';
  const region=scaled?demo(20001):REGION;
  const unique=scaled?one('select name from schools where region_id=$1 order by name,id limit 1',[region]).name:
    'ОШ „Зорин венац '+data.school.slice(0,8)+'”';
  if (!scaled) sqlMany([['update schools set name=$2 where id=$1',[data.school,unique]]]);
  const user=officeRole('region',region);
  sqlMany([["insert into memberships(user_id,role) values($1,'ministry')",[user]]]);
  await authenticator(context,page);
  await staffSignIn(page,setupLink(user));
  const press=label=>page.getByRole('button',{name:label,exact:true}).click();
  await press('Преглед школске управе');
  await expect(page.getByRole('link',{name:'Преузми CSV'})).toBeVisible();
  if (scaled) {
    await expect(page.getByText('1–25 / 282',{exact:true})).toBeVisible();
    await expectNoSideScroll(page);
    const next=page.getByRole('button',{name:'Следећа страна',exact:true});
    await next.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('26–50 / 282',{exact:true})).toBeVisible();
    await press('Претходна страна');
  }
  await shot(page,info,'region');
  await press(unique);
  await expect(page.getByRole('heading',{name:unique})).toBeVisible();
  await shot(page,info,'region-school');
  await press('Назад');
  await press('Преглед Министарства');
  await expect(page.getByRole('cell',{name:'Демо школска управа'})).toBeVisible();
  await shot(page,info,'national');
  await press('Државни календар');
  await expect(page.getByRole('table')).toBeVisible();
  await shot(page,info,'calendar');
  await press('Назад');
  await press('Шифарници');
  const year=randomUUID();
  const next=info.project.name==='mobile'?1500:1900;
  sqlMany([[`insert into school_years(id,label,starts_on,term2_starts_on,ends_on)
    values($1,$2,current_date+$3::int,current_date+$3::int+120,current_date+$3::int+300)`,[year,'Пробна верзија '+next,next]],
    ['insert into app.year_codebooks(year_id,version,entries,published_by) values($1,$2,$3,$4)',[year,'1',catalog,user]]]);
  // The workspace reads its year list once on entry.
  await press('Назад');
  await press('Шифарници');
  await page.getByLabel('Школска година',{exact:true}).selectOption(year);
  await page.getByLabel('Ознака нове верзије').fill('2');
  await page.getByText('Увоз шифарника (JSON)',{exact:true}).click();
  await page.getByLabel('Садржај шифарника (JSON)').fill(JSON.stringify({
    ...catalog,curricula:[{...catalog.curricula[0],weeklyHours:0}],
  },null,2));
  await press('Учитај JSON');
  await expect(page.getByRole('status')).toContainText(/Ред [0-9]+ · поље curricula.0.weeklyHours/);
  await page.getByText('Увоз шифарника (JSON)',{exact:true}).click();
  await press('Копирај верзију у образац');
  await page.getByLabel('Наставни план 1 · Часова недељно').fill('2');
  await page.getByLabel('Наставни план 1 · Најмањи број оцена').fill('4');
  await press('Прегледај верзију');
  await page.getByRole('checkbox',{name:/Прикажи разлике/}).check();
  await expect(page.getByRole('heading',{name:'Наставни план',exact:true}).last()).toBeVisible();
  await expect(page.getByRole('columnheader',{name:'После'})).toBeVisible();
  await shot(page,info,'codebooks');
});

test('school adoption and secretary exchange are discoverable from the school office',async ({page,context},info)=>{
  const data=seedTeacher();
  sqlMany([["insert into memberships(school_id,user_id,role) values($1,$2,'secretary')",[data.school,data.director]]]);
  await authenticator(context,page);
  await staffSignIn(page,setupLink(data.director));
  const press=label=>page.getByRole('button',{name:label,exact:true}).click();
  await press('Управа школе');
  await press('Усвајање шифарника');
  await expect(page.getByRole('heading',{name:'Усвајање шифарника'})).toBeVisible();
  await shot(page,info,'adoption');
  await press('Назад');
  await press('ЈИСП размена');
  await expect(page.getByLabel('Датотека за увоз')).toBeVisible();
  await shot(page,info,'jisp');
});
