import { createHmac } from 'node:crypto';
import { test,expect,authenticator,staffSignIn,setupLink,origin,mailFor,one } from './support/qa.mjs';
import { call,apiSession,seedTeacher } from './support/m2.mjs';
import { YEAR } from './support/qa.mjs';

const button=(page,title)=>page.getByRole('button',{name:title,exact:true});

function totp(seed,offset=0) {
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits=Array.from(seed,letter=>alphabet.indexOf(letter).toString(2).padStart(5,'0')).join('');
  const key=Buffer.from(bits.match(/.{8}/g).map(byte=>parseInt(byte,2)));
  const counter=Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)+offset));
  const signature=createHmac('sha1',key).update(counter).digest();
  return String((signature.readUInt32BE(signature[19]&15)&0x7fffffff)%1000000).padStart(6,'0');
}

test('the coordinator issues a USB security key and the teacher uses it on a shared computer',async ({page,context,request})=>{
  const data=seedTeacher();
  const coordinator=apiSession(data.coordinator),director=apiSession(data.director);
  const scope={school:data.school,year:YEAR};
  const command={...scope,user:data.teacher,action:'hardware'};
  expect((await call(request,director,'POST','/school-office/access',command)).status).toBe(403);
  expect((await call(request,coordinator,'POST','/school-office/access',{...command,user:seedTeacher().teacher})).status).toBe(404);
  const {cdp,authenticatorId}=await authenticator(context,page,'usb');
  await staffSignIn(page,setupLink(data.coordinator));
  await button(page,'Управа школе').click();
  await button(page,'Регистар запослених').click();
  const form=page.locator('form').filter({has:page.getByRole('heading',{name:'Приступни кључеви и опоравак налога'})});
  await form.getByLabel('Запослени').selectOption(data.teacher);
  await form.getByLabel('Радња').selectOption('hardware');
  await form.getByRole('button',{name:'Припреми упутство'}).click();
  await form.getByRole('button',{name:'Потврди',exact:true}).click();
  await expect(page.getByRole('status')).toContainText('Упутство је припремљено за слање.');
  let setup;
  await expect.poll(async ()=>{
    setup=(await mailFor(request,data.email)).map(mail=>mail.text.match(/#setup=([a-f0-9]{64})/)?.[1]).find(Boolean);
    return Boolean(setup);
  },{timeout:30000}).toBe(true);
  await button(page,'Безбедност').click();
  await button(page,'Одјави се').click();
  await cdp.send('WebAuthn.clearCredentials',{authenticatorId});
  await page.goto(origin+'/#setup='+setup);
  await button(page,'Пријави ме').click();
  await expect(page.getByRole('heading',{name:'Моја одељења'})).toBeVisible();
  expect(one(`select shared from sessions where user_id=$1 order by created_at desc limit 1`,[data.teacher]).shared).toBe(true);
  await button(page,'Безбедност').click();
  await button(page,'Одјави се').click();
  await page.goto(origin);
  await page.getByLabel('Дељени рачунар').check();
  await button(page,'Пријави ме').click();
  await expect(page.getByRole('heading',{name:'Моја одељења'})).toBeVisible();
  expect(one(`select count(*)::int as count from sessions where user_id=$1 and shared`,[data.teacher]).count).toBe(2);
  await button(page,'Безбедност').click();
  await button(page,'Одјави се').click();
  await expect(page.getByRole('heading',{name:'Пријава',exact:true})).toBeVisible();
  apiSession(data.teacher);
  expect((await call(request,coordinator,'POST','/school-office/access',{...command,action:'recovery'})).status).toBe(200);
  expect(one(`select count(*)::int as count from sessions where user_id=$1 and revoked_at is null`,[data.teacher]).count).toBe(0);
});

test('one-time TOTP fallback sends a login alert and refuses replay',async ({page,context,request,guard})=>{
  guard.allow(/status of 401/);
  const data=seedTeacher();
  await authenticator(context,page);
  await staffSignIn(page,data.setup);
  await button(page,'Безбедност').click();
  await button(page,'Подеси резервну пријаву').click();
  const seed=await page.getByLabel('Кључ за апликацију за кодове').inputValue();
  const fallback=await page.getByLabel('Резервни код за једну пријаву').inputValue();
  await page.getByLabel('Код из апликације').fill(totp(seed));
  await button(page,'Потврди подешавање').click();
  await expect(page.getByRole('status').filter({hasText:'Резервна пријава је подешена.'})).toBeVisible();
  await button(page,'Одјави се').click();
  await expect(page.getByRole('heading',{name:'Пријава',exact:true})).toBeVisible();
  await page.locator('summary').filter({hasText:'Резервна пријава'}).click();
  await page.getByLabel('Резервни код',{exact:true}).fill(fallback);
  await page.getByLabel('Код из апликације').fill(totp(seed,-3));
  await button(page,'Пријави ме резервним кодом').click();
  await expect(page.getByText('Пријава није успела. Проверите приступни кључ или везу за подешавање.')).toBeVisible();
  await page.getByLabel('Код из апликације').fill(totp(seed));
  await button(page,'Пријави ме резервним кодом').click();
  await expect(page.getByRole('heading',{name:'Моја одељења'})).toBeVisible();
  const logged=one(`select s.id from sessions s join login_events l on l.device_id=s.device_id
    where s.user_id=$1 and l.method='totp' and l.status='success'`,[data.teacher]);
  expect(logged.id).toBeTruthy();
  expect(one(`select kind from notifications where user_id=$1 and dedupe_key like $2`,[data.teacher,'login:'+logged.id+':%']).kind).toBe('login_alert');
  await button(page,'Безбедност').click();
  await button(page,'Одјави се').click();
  await expect(page.getByRole('heading',{name:'Пријава',exact:true})).toBeVisible();
  await page.locator('summary').filter({hasText:'Резервна пријава'}).click();
  await page.getByLabel('Резервни код',{exact:true}).fill(fallback);
  await page.getByLabel('Код из апликације').fill(totp(seed));
  const response=page.waitForResponse(item=>item.url().endsWith('/auth/totp'));
  await button(page,'Пријави ме резервним кодом').click();
  expect((await response).status()).toBe(401);
});
