import { test,expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { generateKeyPairSync,randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir } from 'node:fs/promises';
import { v7 } from 'uuid';
import { signatureMessage } from '../../packages/sync/signature.mjs';
import { sign } from 'node:crypto';
import { resolve } from 'node:path';

const run = promisify(execFile);
const demoEnv = process.env.QA_PUBLIC_DEMO_ENV;
const enabled = process.env.QA_PUBLIC_DEMO === '1';
const staff = process.env.PUBLIC_ORIGIN;
const parent = process.env.PARENT_ORIGIN;
const id = n => '60000000-0000-4000-8000-' + String(n).padStart(12,'0');
const demoKeys = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const publicKey = demoKeys.publicKey.export({type:'spki',format:'der'}).toString('base64url');

function signIn(request,origin,role,extra={},source) {
  return request.post(origin + (origin===parent?'/papi':'/api') + '/v1/auth/demo',{
    headers:{origin,...(source?{'x-forwarded-for':source}:{})},
    data:{role,device:randomUUID(),publicKey,...extra},
  });
}

test('the role picker and login route are off by default',async ({page,request})=>{
  test.skip(enabled);
  await page.goto('/');
  await expect(page.getByRole('button',{name:'Пријави ме',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Пробај као'})).toHaveCount(0);
  expect((await signIn(request,staff,'teacher')).status()).toBe(404);
});

if (enabled) test.describe('public demo',()=>{

  test('fixed roles, route boundaries and account protections',async ({request},info)=>{
    const source = info.project.name==='mobile'?'192.0.2.3':'192.0.2.4';
    const term = '?year='+id(3)+'&term=1';
    const school = '?year='+id(3)+'&school='+id(2);
    const routes = [
      ['/classes/'+id(15)+'/roster',['teacher']],
      ['/classes/'+id(14)+'/roster',['class_teacher']],
      ['/classes/'+id(3013)+'/roster',[]],
      ['/school-office/register'+school,['director','secretary']],
      ['/school-office/register?year='+id(3)+'&school='+id(3010),[]],
      ['/school-office/dashboard'+school,['director']],
      ['/oversight/region/'+id(1)+term,['region']],
      ['/oversight/national'+term,['ministry']],
    ];
    for (const role of ['teacher','class_teacher','director','secretary','region','ministry','parent']) {
      const origin = role==='parent'?parent:staff;
      const base = origin + (role==='parent'?'/papi':'/api') + '/v1';
      const signed = await signIn(request,origin,role,{},source);
      expect(signed.status(),role).toBe(200);
      const account = await signed.json();
      expect(account.demo).toBe(true);
      expect(Date.parse(account.expiresAt)-Date.now()).toBeLessThanOrEqual(3600000);
      expect(Date.parse(account.expiresAt)-Date.now()).toBeGreaterThan(3500000);
      const setCookie = signed.headers()['set-cookie'];
      expect(setCookie).toMatch(/HttpOnly; SameSite=Strict; Secure; Max-Age=3600/);
      const headers = {origin,cookie:setCookie.split(';')[0],'x-forwarded-for':source};
      const get = path => request.get(base+path,{headers});
      if (role==='parent') {
        expect((await (await get('/children')).json()).map(row=>row.id)).toEqual([id(176)]);
        expect((await get('/children/'+id(177)+'/grades')).status()).toBe(404);
        const grades = await get('/children/'+id(176)+'/grades');
        expect(grades.status()).toBe(200);
        expect((await grades.json()).length).toBeGreaterThan(3);
      } else {
        expect((await get('/sync/pull')).status()).toBe(200);
        for (const [path,allowed] of routes) {
          const response = await get(path);
          if (!allowed.includes(role)) {
            expect([403,404],role+' '+path).toContain(response.status());
            continue;
          }
          expect(response.status(),role+' '+path).toBe(200);
          if (path.startsWith('/oversight/region/')) {
            const {schools} = await response.json();
            expect(schools.length).toBeGreaterThan(2);
            expect(schools.some(item=>item.id!==id(2)&&item.logged>0)).toBe(true);
          }
          if (path.startsWith('/oversight/national')) {
            expect((await response.json()).total.logged).toBeGreaterThan(0);
          }
        }
      }
      for (const [method,path,data] of [
        ['GET','/me/sessions'],['GET','/me/devices'],['GET','/me/totp'],['DELETE','/me/account',{}],
        ['DELETE','/me/sessions',{mode:'others'}],['POST','/auth/passkey/options',{}],
        ['POST','/auth/eid/start',{mode:'link'}],['POST','/devices',{}],
        ['POST','/students/photo',{}],['POST','/school-office/jisp',{}],['GET','/push-key'],
        ['POST','/oversight/codebooks',{}],
      ]) expect((await request.fetch(base+path,{method,headers,data})).status(),path).toBe(403);
      expect((await request.delete(base+'/me/sessions',{headers,data:{mode:'self'}})).status()).toBe(200);
      await expect.poll(async ()=>(await get(role==='parent'?'/children':'/home')).status()).toBe(401);
    }
    expect((await signIn(request,staff,'parent')).status()).toBe(400);
    expect((await signIn(request,parent,'ministry')).status()).toBe(400);
    expect((await signIn(request,staff,'coordinator')).status()).toBe(400);
    expect((await signIn(request,staff,'teacher',{user:id(6)})).status()).toBe(400);
    expect((await signIn(request,staff,'teacher',{publicKey:'bad'})).status()).toBe(401);
  });

  test('robots exclusions and demo write limits survive the proxy',async ({request},info)=>{
    const prefix=process.env.D3_DEMO_NETWORK_PREFIX;
    expect(prefix).toBeTruthy();
    for (const origin of [staff,parent]) {
      for (const path of ['/','/robots.txt','/route-that-does-not-exist']) {
        const response=await request.get(origin+path);
        expect(response.headers()['x-robots-tag']).toBe('noindex, nofollow');
        if (path==='/robots.txt') expect(await response.text()).toContain('Disallow: /');
      }
    }
    const source=info.project.name==='mobile'?'2001:db8:20:1::1':'2001:db8:20:2::1';
    const signed=await signIn(request,staff,'secretary',{},source);
    expect(signed.status()).toBe(200);
    const headers={origin:staff,cookie:signed.headers()['set-cookie'].split(';')[0],'x-forwarded-for':source};
    for (const path of ['/documents/issue/class','/register/enrol','/register/leave','/register/transfer','/register/transfer/decision']) {
      expect((await request.post(staff+'/api/v1/school-office'+path,{headers,data:{}})).status()).toBe(403);
    }
    for (let n=2;n<=3;n++) expect((await signIn(request,staff,'secretary',{},source.replace(/1$/,n.toString(16)))).status()).toBe(200);
    expect((await signIn(request,parent,'parent',{},source.replace(/1$/,'ffff'))).status()).toBe(429);
    for (let n=0;n<120;n++) expect((await request.get(staff+'/api/v1/home',{headers})).status()).toBe(200);
    expect((await request.get(staff+'/api/v1/home',{headers:{...headers,'x-forwarded-for':source.replace(/1$/,'f')}})).status()).toBe(429);
    expect((await request.get(staff+'/api/v1/home',{headers:{...headers,'x-forwarded-for':'192.0.2.240'}})).status()).toBe(200);
  });

  test('document queue has per-session, per-address and global limits [BUG-100, TC-70]',async ({request},info)=>{
    test.skip(info.project.name!=='desktop'||!demoEnv);
    test.setTimeout(120000);
    const stack = args => run('deploy/demo-stack.sh',[demoEnv,...args]);
    const source='192.0.2.220';
    await stack(['stop','worker']);
    try {
      const session = async (address=source) => {
        const response=await signIn(request,staff,'secretary',{},address);
        expect(response.status()).toBe(200);
        return {origin:staff,cookie:response.headers()['set-cookie'].split(';')[0],'x-forwarded-for':address};
      };
      const issue = (headers,documentId=randomUUID()) => request.post(staff+'/api/v1/school-office/documents/issue',{
        headers,data:{id:documentId,school:id(2),year:id(3),student:id(176),form:'attestation',script:'cyrl'},
      });
      const first=await session();
      const last=randomUUID();
      for (let n=0;n<4;n++) expect((await issue(first)).status()).toBe(200);
      expect((await issue(first,last)).status()).toBe(200);
      expect((await issue(first,last)).status()).toBe(200);
      const full=await issue(first);
      expect(full.status()).toBe(429);
      expect(await full.json()).toEqual({error:'demo_document_queue_full'});
      const second=await session();
      for (let doc=0;doc<5;doc++) expect((await issue(second)).status()).toBe(200);
      const addressFull=await issue(await session());
      expect(addressFull.status()).toBe(429);
      expect(await addressFull.json()).toEqual({error:'demo_document_queue_full'});
      for (let n=0;n<8;n++) {
        const headers=await session('192.0.2.'+(221+n));
        for (let doc=0;doc<5;doc++) expect((await issue(headers)).status()).toBe(200);
      }
      const global=await issue(await session('192.0.2.230'));
      expect(global.status()).toBe(429);
      expect(await global.json()).toEqual({error:'demo_document_queue_full'});
    } finally {
      await stack(['start','worker']);
    }
  });

  test('a signed council close is denied on the direct route and in sync [BUG-109]',async ({request},info)=>{
    const source=info.project.name==='mobile'?'192.0.2.243':'192.0.2.244';
    const signed=await signIn(request,staff,'class_teacher',{},source);
    expect(signed.status()).toBe(200);
    const {device}=await signed.json();
    const headers={origin:staff,cookie:signed.headers()['set-cookie'].split(';')[0],'x-forwarded-for':source};
    const council=randomUUID();
    const op={id:v7(),device,school:id(2),year:id(3),seq:1,time:Math.floor(Date.now()/1000),
      payload:{type:'council_close',council,minutes:'Пробни записник',finals:[],behaviour:[]}};
    op.signature=sign('sha256',Buffer.from(signatureMessage(op)),
      {key:demoKeys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
    for (const [path,data] of [
      ['/councils/'+council+'/close',op],['/sync/push',{operations:[op]}],
    ]) {
      const result=await request.post(staff+'/api/v1'+path,{headers,data});
      expect(result.status()).toBe(403);
      expect(await result.json()).toEqual({error:'demo_restricted'});
    }
  });

  test('unsigned traffic and one address cannot exhaust the demo write budget [BUG-112]',async ({ request })=>{
    const attacker='192.0.2.201', visitor='192.0.2.202';
    const sql = async command=>(await run('deploy/demo-stack.sh',[demoEnv,'exec','-T','pg-primary',
      'psql','-XAt','-v','ON_ERROR_STOP=1','-U','postgres','-c',command])).stdout.trim();
    const budget=()=>sql("select coalesce(sum(used),0) from app.demo_write_budget where source=''::bytea");
    const day=await sql('select current_date::text');
    const operations=(device,first,size)=>Array.from({ length:size },(_,index)=>{
      const op={id:v7(),school:id(2),year:id(3),device,seq:first+index,time:Math.floor(Date.now()/1000),
        payload:{type:'homework',assignment:id(31),date:day,note:'Пробни задатак'}};
      op.signature=sign('sha256',Buffer.from(signatureMessage(op)),
        {key:demoKeys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
      return op;
    });
    const push=(source,cookie,batch)=>request.post(staff+'/api/v1/sync/push',{
      headers:{origin:staff,cookie,'x-forwarded-for':source},data:{operations:batch},
    });
    await sql('delete from app.demo_write_budget');
    const unsigned=operations(randomUUID(),1,25);
    const before=await budget();
    for (let attempt=0;attempt<30;attempt++) {
      expect((await push(attacker,'unrelated=1',unsigned)).status()).toBe(401);
    }
    expect(await budget()).toBe(before);

    // Preload the attacker's own counter so the boundary is deterministic
    // even if a wall-clock minute rolls over during the unsigned requests.
    await sql(`insert into app.demo_write_budget
      select date_trunc('minute',clock_timestamp())+n*interval '1 minute',
        sha256(convert_to('${attacker}','UTF8')),60 from generate_series(0,1) n
      on conflict (minute,source) do update set used=60`);
    const login = async source=>{
      const response=await signIn(request,staff,'teacher',{},source);
      expect(response.status()).toBe(200);
      return {device:(await response.json()).device,cookie:response.headers()['set-cookie'].split(';')[0]};
    };
    const a=await login(attacker);
    const b=await login(visitor);
    expect(await budget()).toBe(before);
    expect((await push(attacker,a.cookie,operations(a.device,1,1))).status()).toBe(429);
    const batch=operations(b.device,1,1);
    const accepted=await push(visitor,b.cookie,batch);
    expect(accepted.status()).toBe(200);
    expect((await accepted.json()).results[0].status).toBe('applied');
    const after=await budget();
    expect(Number(after)).toBe(Number(before)+1);
    expect((await push(visitor,b.cookie,batch)).status()).toBe(200);
    expect(await budget()).toBe(after);
  });

  test('picker and session banner support keyboard, both scripts and narrow viewports',async ({page},info)=>{
    const dir = resolve(process.env.QA_OUTPUT??'test-results/qa','public-demo-screenshots');
    await mkdir(dir,{recursive:true});
    const widths = info.project.name==='mobile'?[320,412]:[1440];
    for (const width of widths) {
      await page.setViewportSize({width,height:width===1440?960:915});
      await page.goto('/');
      for (const [suffix,role,logout] of [
        ['cyrl','Наставник','Одјави ме'],['latn','Nastavnik','Odjavi me'],
      ]) {
        const picker = page.getByRole('button',{name:role,exact:true});
        await expect(picker).toBeVisible();
        expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(width);
        expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
        await page.screenshot({path:resolve(dir,'picker-'+width+'-'+suffix+'.png')});
        await page.getByRole('button',{name:suffix==='cyrl'?'Latinica':'Ћирилица',exact:true}).focus();
        await page.keyboard.press('Tab');
        await expect(picker).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(page.locator('#demo-ribbon')).toContainText('60');
        await expect(page.getByRole('button',{name:logout})).toBeVisible();
        await expect(page.locator('main')).toContainText('V-1');
        expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(width);
        await page.screenshot({path:resolve(dir,'banner-'+width+'-'+suffix+'.png')});
        expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
        await page.getByRole('button',{name:logout}).click();
        await expect(picker).toBeVisible();
        await page.getByRole('button',{name:suffix==='cyrl'?'Latinica':'Ћирилица',exact:true}).click();
      }
    }
  });

  test('parent link opens the parent register in one activation',async ({page})=>{
    await page.goto('/');
    await page.getByRole('button',{name:'Latinica',exact:true}).click();
    await page.getByRole('link',{name:'Roditelj',exact:true}).press('Enter');
    await expect(page).toHaveURL(parent+'/?plane=parent');
    await expect(page.getByText('Roditeljski pristup')).toBeVisible();
    await expect(page.getByRole('heading',{name:'Lana Lugarić'})).toBeVisible();
    await expect(page.locator('#demo-ribbon')).toHaveText('DEMO · Izmišljeni podaci · Prijava do 60 minuta');
    await page.getByRole('button',{name:'Odjavi me'}).click();
    await page.getByRole('link',{name:'Ostale uloge'}).click();
    await expect(page.getByRole('heading',{name:'Probaj kao'})).toBeVisible();
  });

  test('writes recover without duplicates and the reset restores the seed and limits',async ({page,context,request},info)=>{
    test.skip(info.project.name!=='desktop'||!demoEnv,'Reset runs once for the dedicated public QA deployment');
    test.setTimeout(240000);
    const sql = async command=>(await run('deploy/demo-stack.sh',[demoEnv,'exec','-T','pg-primary',
      'psql','-XAt','-v','ON_ERROR_STOP=1','-U','postgres','-c',command])).stdout.trim();
    const counts = () => sql("select (select count(*) from grades)||':'||(select count(*) from schools)");
    const before = await counts();
    const originBefore = await signIn(request,staff,'teacher');
    expect(originBefore.status()).toBe(200);
    const cookieBefore = originBefore.headers()['set-cookie'].split(';')[0];
    const accountBefore = await originBefore.json();
    const auth = {origin:staff,cookie:cookieBefore};
    const mutated = await signIn(request,staff,'region');
    const regionalAuth = {origin:staff,cookie:mutated.headers()['set-cookie'].split(';')[0]};
    expect((await request.post(staff+'/api/v1/school-office/inspection',{headers:regionalAuth,
      data:{school:id(3010),year:id(3),class:id(3013),note:'Проба ограничења школе'},
    })).status()).toBe(403);
    expect((await request.post(staff+'/api/v1/messages',{headers:auth,
      data:{thread:randomUUID(),text:'а'.repeat(2001)}})).status()).toBe(400);
    expect((await request.post(staff+'/api/v1/messages',{headers:auth,
      data:{thread:randomUUID(),text:'а'.repeat(2000)}})).status()).toBe(404);

    await page.goto('/');
    await page.getByRole('button',{name:'Наставник',exact:true}).click();
    await page.getByRole('button',{name:'Именик',exact:true}).click();
    await page.getByRole('button',{name:'Лана Звездарић',exact:true}).click();
    await page.getByRole('button',{name:'Додај оцену'}).click();
    const dialog = page.getByRole('dialog',{name:'Нова оцена'});
    await dialog.getByRole('radio',{name:'4',exact:true}).check();
    await dialog.getByLabel('Напомена').fill('Проба ноћног ресетовања');
    const save = dialog.getByRole('button',{name:'Сачувај оцену'});
    await page.route('**/sync/push',async route=>{
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      expect((await response.json()).results[0].status).toBe('applied');
      await route.abort('connectionreset');
    },{times:1});
    await save.click();
    await expect(page.getByText('Унос није сачуван. Покушајте поново.')).toBeVisible();
    await context.setOffline(true);
    await expect(page.getByText('За упис у пробни дневник потребна је веза.')).toBeVisible();
    await context.setOffline(false);
    await save.dblclick({noWaitAfter:true}).catch(()=>{});
    await expect(dialog).toBeHidden();
    expect(await sql("select count(*) from grades where note='Проба ноћног ресетовања'")).toBe('0');
    expect(await sql("select count(*) from grades where note='Пример текста у демо режиму'")).toBe('1');

    await sql("update sessions set created_at=now()-interval '61 minutes',expires_at=now()-interval '1 minute' where id='"+accountBefore.session+"'");
    expect((await request.get(staff+'/api/v1/home',{headers:auth})).status()).toBe(401);

    const blocked = () => request.post(staff+'/api/v1/auth/passkey/options',{
      headers:{origin:staff,'x-forwarded-for':'192.0.2.1'},data:{},
    });
    let throttled = false;
    for (let attempt=0;attempt<121;attempt++) {
      const response = await blocked();
      if (response.status()===429) { throttled=true; break; }
      expect(response.status()).toBe(403);
    }
    expect(throttled).toBe(true);
    expect((await request.post(staff+'/api/v1/auth/passkey/options',{
      headers:{origin:staff,'x-forwarded-for':'192.0.2.2'},data:{},
    })).status()).toBe(403);

    await run('deploy/demo-reset.sh',[demoEnv],{timeout:220000});
    expect(await counts()).toBe(before);
    expect(await sql("select count(*) from grades where note='Проба ноћног ресетовања'")).toBe('0');
    expect(await sql('select count(*) from sessions')).toBe('0');
    expect(await sql('select count(*) from app.demo_document_requests')).toBe('0');
    expect((await request.get(staff+'/api/v1/home',{headers:auth})).status()).toBe(401);
    expect((await signIn(request,staff,'teacher')).status()).toBe(200);
  });

});
