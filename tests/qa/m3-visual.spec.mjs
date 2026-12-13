import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test,expect,authenticator,staffSignIn,parentSignIn,setupLink,seedTeacher,seedGuardian,sql,sqlMany,scan,
  expectNoSideScroll,YEAR,REGION } from './support/qa.mjs';
import { apiSession,call } from './support/m2.mjs';

const button=(page,title)=>page.getByRole('button',{name:title,exact:true});

test('M3 screens in both scripts at realistic school sizes',async ({page,context,request},info)=>{
  test.setTimeout(240000);
  const pupils=Array.from({length:30},(_,index)=>['Александра','Станисављевић-Петронијевић '+String(index+1)]);
  const data=seedTeacher({pupils});
  const folder=resolve(process.env.QA_OUTPUT??'test-results/qa','m3-visual',info.project.name);
  mkdirSync(folder,{recursive:true});
  const {cdp,authenticatorId}=await authenticator(context,page);
  async function capture(file) {
    await expectNoSideScroll(page);
    await scan(page,file);
    await page.screenshot({path:resolve(folder,file+'-cyr.png'),fullPage:true,animations:'disabled'});
    await button(page,'Latinica').click();
    await expect(page.locator('html')).toHaveAttribute('lang','sr-Latn');
    await expectNoSideScroll(page);
    await page.screenshot({path:resolve(folder,file+'-lat.png'),fullPage:true,animations:'disabled'});
    await button(page,'Ћирилица').click();
    await expect(page.locator('html')).toHaveAttribute('lang','sr');
  }
  async function enter(view,title) {
    await button(page,view).click();
    await expect(page.getByRole('heading',{name:title??view,exact:true})).toBeVisible();
  }
  async function settle() {
    await expect(page.getByText('Учитавање…',{exact:true})).toHaveCount(0);
    await expect(page.getByText('Подаци тренутно нису доступни.',{exact:false})).toHaveCount(0);
  }
  async function signOut() {
    await button(page,'Безбедност').click();
    await button(page,'Одјави се').click();
    await expect(page.getByRole('heading',{name:'Пријава',exact:true})).toBeVisible();
    await cdp.send('WebAuthn.clearCredentials',{authenticatorId});
  }
  const who=apiSession(data.coordinator);
  const scope={school:data.school,year:YEAR};
  const subjectNames=['Астрономија','Географија','Биологија','Физика','Информатика','Музика','Историја','Ликовно',
    'Физичко васпитање','Грађанско васпитање','Енглески језик','Француски језик','Техника и технологија'];
  const office=(path,body)=>call(request,who,'POST','/school-office/'+path,{...scope,...body});
  sqlMany([
    [`insert into users(id,first_name,last_name) select id,'Александра','Станисављевић-Петронијевић'
      from unnest($1::uuid[]) id`,[Array.from({length:37},()=>randomUUID())]],
    [`insert into subjects(school_id,name,short_name) select $1,name,left(name,3) from unnest($2::text[]) name`,[data.school,subjectNames]],
    [`insert into memberships(school_id,user_id,role) select $1,id,'teacher' from users u
      where u.last_name='Станисављевић-Петронијевић' order by u.created_at desc,id limit 37`,[data.school]],
    [`insert into teaching_assignments(school_id,class_id,subject_id,teacher_id)
      select school_id,$2,id,$3 from subjects where school_id=$1 and name=any($4::text[])`,[data.school,data.classId,data.teacher,subjectNames]],
  ]);
  const group=await office('groups',{class:data.classId,name:'Група за додатну наставу'});
  expect(group.status).toBe(200);
  const calendar=await office('calendar',{date:new Date().toISOString().slice(0,10),kind:'school'});
  expect(calendar.status).toBe(200);
  const starts=oneDate();
  const slot=await office('timetable',{assignment:data.assignment,weekday:1,period:1,shift:'morning',room:'Кабинет за математику',from:starts});
  expect(slot.status).toBe(200);
  await staffSignIn(page,setupLink(data.coordinator));
  await enter('Управа школе');
  await capture('office');
  for (const [view,file] of [
    ['Увоз школских података','setup'],['Регистар запослених','staff'],['Групе','groups'],['Школски календар','calendar'],
    ['Распоред часова','timetable'],['Траг измена','audit'],
  ]) {
    await enter(view);
    await settle();
    if (file==='setup') {
      await page.getByLabel('CSV датотека').setInputFiles({name:'classes.csv',mimeType:'text/csv',buffer:Buffer.from('label,grade,shift\nVIII-80,8,B')});
      await button(page,'Прегледај увоз').click();
      await expect(page.getByRole('heading',{name:'Преглед увоза'})).toBeVisible();
    }
    if (file==='groups') await page.getByRole('combobox',{name:'Одељење',exact:true}).selectOption(data.classId);
    if (file==='calendar') {
      const active=page.locator('.school-calendar button[tabindex="0"]');
      const old=await active.getAttribute('id');
      await active.focus();
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('.school-calendar button[tabindex="0"]')).not.toHaveAttribute('id',old);
      await expect(page.locator('.school-calendar button[tabindex="0"]')).toBeFocused();
    }
    if (file==='timetable' && info.project.name==='desktop') {
      const active=page.locator('.timetable-grid button[tabindex="0"]');
      await active.focus();
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('#slot-2-1')).toBeFocused();
    }
    await capture(file);
    await enter('Назад','Управа школе');
  }
  await signOut();
  await staffSignIn(page,setupLink(data.director));
  await enter('Управа школе');
  await enter('Преглед рада школе');
  await settle();
  await page.getByRole('button',{name:/Ученици са недовољно оцена/}).click();
  await expect(page.getByRole('heading',{name:'Ученици са недовољно оцена'})).toBeVisible();
  await settle();
  await capture('dashboard');
  await enter('Назад','Управа школе');
  await enter('Преглед дневника');
  await settle();
  await capture('inspection');
  await signOut();
  const inspector=randomUUID();
  sqlMany([
    ["insert into users(id,first_name,last_name) values($1,'Горан','Надзорић')",[inspector]],
    ["insert into memberships(user_id,region_id,role) values($1,$2,'region')",[inspector,REGION]],
  ]);
  await staffSignIn(page,setupLink(inspector));
  await enter('Управа школе');
  await page.getByRole('combobox',{name:'Школа',exact:true}).selectOption(data.school);
  await enter('Преглед дневника');
  await page.getByRole('combobox',{name:'Одељење',exact:true}).selectOption(data.classId);
  await page.getByLabel('Напомена',{exact:true}).fill('Проверити уносе за прошлу недељу.');
  await button(page,'Упиши напомену').click();
  await expect(page.getByText('Проверити уносе за прошлу недељу.',{exact:true})).toBeVisible();
  await capture('inspection-region');
  await signOut();
  const support=addRole(data.school,'pedagogue');
  await staffSignIn(page,setupLink(support));
  await enter('Управа школе');
  await enter('Стручна служба');
  await page.getByLabel('Ученици').selectOption(data.students[0].id);
  await settle();
  await capture('support');
  await signOut();
  await staffSignIn(page,data.setup);
  await enter('Термини за разговор');
  await settle();
  await page.getByLabel('Термин за разговор са родитељима').fill('Четвртком у 12.30');
  await button(page,'Сачувај термин').click();
  await expect(page.getByRole('status')).toContainText('Сачувано.');
  await capture('consultations');
  await enter('Назад','Моја одељења');
  const math=page.locator('.class-card').filter({has:page.getByText('Математика',{exact:true})});
  await math.getByText('Одељење и предмет',{exact:true}).click();
  await math.getByRole('button',{name:'Записници и кретање ученика'}).click();
  await expect(page.getByRole('heading',{name:'Записници и кретање ученика'})).toBeVisible();
  await settle();
  await capture('class-office');
  await button(page,'Безбедност').click();
  await settle();
  await capture('fallback-setup');
  await signOut();
  await capture('login');
  const guardian=seedGuardian(data.students[0].id);
  await parentSignIn(page,guardian.invite,pupils[0].join(' '));
  await page.getByText(/Подешавања за дете/).click();
  await settle();
  await capture('child-notifications');
});

function oneDate() {
  return sql('select starts_on::text from school_years where id=$1',[YEAR])[0].starts_on;
}
function addRole(school,role) {
  const id=randomUUID();
  sqlMany([
    ["insert into users(id,first_name,last_name) values($1,'Мира','Саветић')",[id]],
    [`insert into memberships(user_id,school_id,role) values($1,$2,$3)`,[id,school,role]],
  ]);
  return id;
}
