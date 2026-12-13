import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,authenticator,origin,teacherSession,compose,one,
  m2Screenshot,scan,status,openCard,seedGuardian,parentSignIn,mailFor,sql,sqlMany,setupLink,parentOrigin } from './support/qa.mjs';

const CHILD = 'Ђорђе Џајић';
const button = (page,name) => page.getByRole('button',{ name,exact:true });

test('F7 shared sign-in has a two-hour limit, uses no offline storage, and expires on idle',async ({ page,context,request,guard },info)=>{
  const data = seedTeacher();
  await authenticator(context,page,'usb');
  await page.goto(origin+'/#setup='+data.setup);
  await page.getByLabel('Дељени рачунар').check();
  await page.getByText('Телефон без Google услуга',{ exact:true }).click();
  await expect(page.getByText(/на пример Proton Pass/)).toBeVisible();
  await scan(page,'S01 shared sign-in and third-party passkey help');
  await m2Screenshot(page,info,'s01-shared-computer');
  const challenge = page.waitForResponse(response=>response.url().endsWith('/passkey/options'));
  await button(page,'Пријави ме').click();
  const options = (await (await challenge).json()).options.user;
  expect(options.name).toMatch(/^Проба Проверић · ОШ/);
  expect(options.displayName).toBe(options.name);
  await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  expect(await page.evaluate(async ()=>(await indexedDB.databases()).map(row=>row.name))).not.toContain('dnevnik-register-v1');
  expect(await page.evaluate(async ()=>(await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  const { id,seconds } = one(`select id,extract(epoch from expires_at-created_at)::int seconds
    from sessions where user_id=$1`,[data.teacher]);
  expect(seconds).toBeGreaterThan(7100);
  expect(seconds).toBeLessThanOrEqual(7200);
  expect(Number(compose('exec','-T','valkey','valkey-cli','TTL','active:'+id))).toBeGreaterThan(550);
  await button(page,'Упиши час').click();
  await page.getByLabel('Наставна јединица *').fill('Час на дељеном рачунару');
  await button(page,'Сачувај час').click();
  await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  expect(one('select count(*)::int as total from lessons where class_id=$1',[data.classId]).total).toBe(1);
  expect(await page.evaluate(async ()=>(await indexedDB.databases()).map(row=>row.name))).not.toContain('dnevnik-register-v1');
  const cookie = (await context.cookies()).find(value=>value.name==='__Host-dnevnik3-staff');
  guard.allow(status(401));
  compose('exec','-T','valkey','valkey-cli','DEL','active:'+id);
  expect((await request.get(origin+'/api/v1/home',{ headers:{ cookie:cookie.name+'='+cookie.value } })).status()).toBe(401);
  await expect(page.getByRole('heading',{ name:'Пријава',exact:true })).toBeVisible();
});

test('TC-06 account script follows the account into outbound e-mail',async ({ page,context,request })=>{
  const data = await teacherSession(context,page);
  await button(page,'Latinica').click();
  await expect(page.getByRole('heading',{ name:'Moja odeljenja' })).toBeVisible();
  await expect.poll(()=>one('select locale from users where id=$1',[data.teacher]).locale).toBe('sr-Latn');
  sql(`insert into jobs.mail_outbox(school_id,recipient,kind,dedupe) values($1,$2,'login','qa-latin:'||$2)`,[data.school,data.email]);
  await expect.poll(async ()=>(await mailFor(request,data.email)).map(item=>item.subject)).toContain('Dnevnik3 · Nova prijava na vaš nalog');
});

test('S39 conversations reach only the guardian and assigned teacher and support quiet hours',async ({ page,context,browser,guard },info)=>{
  const data = await teacherSession(context,page);
  const invite = seedGuardian(data.students[0].id);
  const family = await browser.newContext();
  guard.watchContext(family);
  const parent = await family.newPage();
  await authenticator(family,parent);
  await parentSignIn(parent,invite.invite,CHILD);
  await openCard(page,CHILD);
  await button(page,'Поруке').click();
  await button(page,'Тања Искрић').click();
  await page.getByLabel('Порука',{ exact:true }).fill('Сутра проверите домаћи.');
  await button(page,'Пошаљи поруку').click();
  await expect(page.getByText('Сутра проверите домаћи.',{ exact:true })).toBeVisible();
  await scan(page,'S39 messages');
  await m2Screenshot(page,info,'s39-messages');
  await button(parent,'Поруке').click();
  await button(parent,'Проба Проверић').click();
  await expect(parent.getByText('Сутра проверите домаћи.',{ exact:true })).toBeVisible();
  await parent.getByLabel('Порука',{ exact:true }).fill('Хвала на подсећању.');
  await button(parent,'Пошаљи поруку').click();
  await expect(page.getByText('Хвала на подсећању.',{ exact:true })).toBeVisible();
  await button(parent,'Безбедност').click();
  await parent.getByLabel('Од',{ exact:true }).fill('21:00');
  await parent.getByLabel('До',{ exact:true }).fill('07:00');
  await button(parent,'Сачувај тихе сате').click();
  await expect(parent.getByText('Тихи сати су сачувани.')).toBeVisible();
  expect(one('select quiet_start::text as start,quiet_end::text as end from notification_prefs where user_id=$1',[invite.parent]))
    .toEqual({ start:'21:00:00',end:'07:00:00' });
  await family.close();
});

test('a learner can see assigned work and has no guardian write actions',async ({ page,context },info)=>{
  const data = seedTeacher();
  const student = data.students[0].id;
  const learner = randomUUID();
  sqlMany([
    ["insert into users(id,first_name,last_name) values($1,'Ђорђе','Џајић')",[learner]],
    ["insert into memberships(school_id,user_id,role) values($1,$2,'student')",[data.school,learner]],
    ['update students set user_id=$1 where id=$2',[learner,student]],
    ["insert into homework(school_id,assignment_id,given_on,due_on,body) values($1,$2,current_date,current_date+7,'Вежбе за множење')",
      [data.school,data.assignment]],
  ]);
  await authenticator(context,page);
  await page.goto(parentOrigin+'/?plane=parent#setup='+setupLink(learner));
  await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
  await button(page,'Пријави ме').click();
  await expect(page.getByText('Ученички приступ',{ exact:true })).toBeVisible();
  await expect(button(page,'Образложења изостанака')).toHaveCount(0);
  await expect(button(page,'Поруке')).toHaveCount(0);
  await button(page,'Школске обавезе').click();
  await expect(page.getByText('Вежбе за множење',{ exact:true })).toBeVisible();
  await m2Screenshot(page,info,'s20-learner-records');
});
