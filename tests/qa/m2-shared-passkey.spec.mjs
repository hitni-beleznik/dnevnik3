// SHC — shared-computer mode (F7), and PKN — passkey naming.
// Case IDs match the QA test plan. The author's cases: `F7 shared sign-in has a two-hour
// limit, uses no offline storage, and expires on idle` (SHC-H1, PKN-H1) in m2-account.spec.mjs.
import { test,expect,seedTeacher,seedGuardian,authenticator,setupLink,sql,one,sqlMany,scan,expectNoSideScroll,origin,parentOrigin,
  status,tabTo,openCard,OFFLINE_NOISE,lessonsFor } from './support/qa.mjs';
import { valkey,browserStorage,call,apiSession,today } from './support/m2.mjs';
import { randomUUID } from 'node:crypto';

const CHILD = 'Ђорђе Џајић';
const TWO = [['Ђорђе','Џајић'],['Љиљана','Њежић']];
const button = (page,name) => page.getByRole('button',{ name,exact:true });
const live = user => sql('select id,revoked_at is not null as revoked,extract(epoch from expires_at-created_at)::int as seconds from sessions where user_id=$1 order by created_at',[user]);

async function sharedSignIn(context,page,data = seedTeacher({ pupils:TWO })) {
  await authenticator(context,page,'usb');
  await page.goto(origin + '/#setup=' + data.setup);
  await page.getByLabel('Дељени рачунар').check();
  await button(page,'Пријави ме').click();
  await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  return data;
}
const options = (request,plane,body) => request.post((plane === 'staff' ? origin + '/api/v1' : parentOrigin + '/papi/v1') + '/auth/passkey/options',
  { failOnStatusCode:false,headers:{ origin:plane === 'staff' ? origin : parentOrigin,'content-type':'application/json' },data:JSON.stringify(body) });

test.describe('SHC shared-computer mode',() => {
  test('SHC-H2 after a full working session nothing about pupils is left in the browser',async ({ page,context }) => {
    const data = await sharedSignIn(context,page);
    await button(page,'Latinica').click();
    await expect(page.getByRole('heading',{ name:'Moja odeljenja' })).toBeVisible();
    await button(page,'Ћирилица').click();
    await button(page,'Упиши час').click();
    await page.getByLabel('Наставна јединица *').fill('Час на дељеном рачунару');
    await page.getByRole('checkbox',{ name:new RegExp(CHILD) }).click();
    await button(page,'Сачувај час').click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await openCard(page,CHILD);
    await button(page,'Активности').click();
    await page.getByLabel('Напомена',{ exact:true }).fill('Похвала за рад на часу.');
    await button(page,'Сачувај активност').click();
    await expect(page.getByText('Похвала за рад на часу.',{ exact:true })).toBeVisible();
    for (const back of [1,2,3]) await page.goBack();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    for (const screen of ['Правдање изостанака','Одељењско веће','Предлози закључних оцена','Домаћи задаци']) {
      await page.getByText('Одељење и предмет',{ exact:true }).click();
      await button(page,screen).click();
      await expect(page.getByRole('heading',{ name:screen })).toBeVisible();
      await button(page,'Назад').click();
    }
    const kept = await browserStorage(page);
    const text = JSON.stringify(kept);
    for (const word of ['Џајић','Њежић','Džajić','Час на дељеном','Похвала',data.teacher,data.students[0].id,data.classId]) {
      expect(text,'browser storage must not hold „' + word + '”').not.toContain(word);
    }
    expect(Object.keys(kept.indexed),'no offline database on a shared computer').toEqual([]);
    expect(kept.local,'the script choice is not remembered either').toEqual({});
    expect(kept.session).toEqual({});
    expect(kept.caches.filter(path => path.startsWith('/api/')),'no API answer in the cache').toEqual([]);
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Час на дељеном рачунару',absences:1 }]);
  });

  test('SHC-E5 a double tap on save writes one lesson, at once, with no queue',async ({ page,context }) => {
    const data = await sharedSignIn(context,page);
    await button(page,'Упиши час').click();
    await page.getByLabel('Наставна јединица *').fill('Двоструки додир');
    await button(page,'Сачувај час').dblclick();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(lessonsFor(data.assignment)).toHaveLength(1);
  });

  test('SHC-E19 on a shared computer the teacher is also told „Час је уписан.” [BUG-038]',async ({ page,context }) => {
    const data = await sharedSignIn(context,page);
    await button(page,'Упиши час').click();
    await page.getByLabel('Наставна јединица *').fill('Час са потврдом');
    await button(page,'Сачувај час').click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(lessonsFor(data.assignment)).toHaveLength(1);
    await expect(page.getByText('Час је уписан.')).toBeVisible({ timeout:4000 });
  });

  test('SHC-E9 without a connection a shared computer refuses the entry instead of keeping it',async ({ page,context,guard }) => {
    const data = await sharedSignIn(context,page);
    await button(page,'Упиши час').click();
    await page.getByLabel('Наставна јединица *').fill('Час без везе');
    guard.allow(OFFLINE_NOISE);
    await context.setOffline(true);
    await button(page,'Сачувај час').click();
    await expect(page.getByText('Унос није сачуван. Покушајте поново.')).toBeVisible();
    await expect(page.getByText('На дељеном рачунару је за упис потребна веза.')).toBeVisible({ timeout:8000 });
    expect(Object.keys((await browserStorage(page)).indexed)).toEqual([]);
    await context.setOffline(false);
    await expect(page.getByText('На дељеном рачунару је за упис потребна веза.')).toBeHidden({ timeout:10000 });
    await button(page,'Сачувај час').click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(lessonsFor(data.assignment)).toMatchObject([{ topic:'Час без везе' }]);
  });

  test('SHC-E16 ten minutes without a key or a tap sign the teacher out; activity before that keeps the session',async ({ page,context,guard }) => {
    await page.clock.install();
    const data = await sharedSignIn(context,page);
    await button(page,'Именик').click();
    await expect(button(page,CHILD)).toBeVisible();
    await page.clock.fastForward('09:30');
    await expect(button(page,CHILD)).toBeVisible();
    await page.keyboard.press('Shift');
    await page.clock.fastForward('09:30');
    await expect(button(page,CHILD),'the key press nine and a half minutes in restarted the ten minutes').toBeVisible();
    guard.allow(status(401));
    await page.clock.fastForward('10:01');
    await expect(page.getByRole('heading',{ name:'Пријава',exact:true })).toBeVisible();
    await expect(page.getByText('Одјављени сте због неактивности.')).toBeVisible();
    await expect(page.getByText(CHILD)).toHaveCount(0);
    await expect.poll(() => live(data.teacher).map(row => row.revoked)).toEqual([true]);
  });

  test('SHC-E17 the server keeps the ten minutes itself: background reads do not extend them and a lapsed session cannot be revived',async ({ page,context,request,guard }) => {
    const data = await sharedSignIn(context,page);
    const [{ id }] = live(data.teacher);
    const cookie = (await context.cookies()).find(value => value.name === '__Host-dnevnik3-staff');
    const headers = { cookie:cookie.name + '=' + cookie.value,origin };
    valkey('EXPIRE','active:' + id,'120');
    // The open page polls every 3.5 seconds; those reads must not count as activity.
    await page.waitForTimeout(8000);
    for (let count = 0;count < 3;count++) expect((await request.get(origin + '/api/v1/home',{ headers })).status()).toBe(200);
    expect(Number(valkey('TTL','active:' + id)),'reads left the idle clock alone').toBeLessThanOrEqual(113);
    expect((await request.post(origin + '/api/v1/me/activity',{ headers:{ ...headers,'content-type':'application/json' },data:'{}' })).status()).toBe(200);
    expect(Number(valkey('TTL','active:' + id)),'only real activity restarts it').toBeGreaterThan(590);
    guard.allow(status(401));
    valkey('DEL','active:' + id);
    for (const [method,path] of [['get','/home'],['get','/sync/pull'],['get','/me/sessions'],['post','/me/activity']]) {
      const response = await request[method](origin + '/api/v1' + path,{ headers:{ ...headers,'content-type':'application/json' },...(method === 'post' ? { data:'{}' } : {}),failOnStatusCode:false });
      expect({ path,status:response.status() }).toEqual({ path,status:401 });
    }
    expect(valkey('EXISTS','active:' + id)).toBe('0');
    await expect(page.getByRole('heading',{ name:'Пријава',exact:true })).toBeVisible();
  });

  test('SHC-E18 the session ends after two hours whatever the activity',async ({ page,context,request }) => {
    const data = await sharedSignIn(context,page);
    const [{ id,seconds }] = live(data.teacher);
    expect(seconds).toBeGreaterThan(7100);
    expect(seconds).toBeLessThanOrEqual(7200);
    const cookie = (await context.cookies()).find(value => value.name === '__Host-dnevnik3-staff');
    expect(cookie.expires - Date.now()/1000,'the cookie lives no longer than the session').toBeLessThanOrEqual(7200);
    const headers = { cookie:cookie.name + '=' + cookie.value,origin,'content-type':'application/json' };
    expect((await request.post(origin + '/api/v1/me/activity',{ headers,data:'{}' })).status()).toBe(200);
    expect(live(data.teacher)[0].seconds,'activity does not push the end further').toBe(seconds);
    expect(Number(valkey('TTL','shared:' + id))).toBeLessThanOrEqual(7200);
  });

  test('SHC-E6 the “sign out” button ends the session on the server and clears the screen',async ({ page,context,request }) => {
    const data = await sharedSignIn(context,page);
    const cookie = (await context.cookies()).find(value => value.name === '__Host-dnevnik3-staff');
    await button(page,'Безбедност').click();
    await button(page,'Одјави се').click();
    await expect(page.getByRole('heading',{ name:'Пријава',exact:true })).toBeVisible();
    expect(live(data.teacher).map(row => row.revoked)).toEqual([true]);
    expect((await request.get(origin + '/api/v1/home',{ headers:{ cookie:cookie.name + '=' + cookie.value },failOnStatusCode:false })).status()).toBe(401);
    await page.goBack();
    await expect(page.getByText(CHILD)).toHaveCount(0);
  });

  test('SHC-N1 a parent on a shared computer gets the same two hours and nothing stored',async ({ page,context }) => {
    const data = seedTeacher({ pupils:TWO });
    const invite = seedGuardian(data.students[0].id);
    await authenticator(context,page,'usb');
    await page.goto(parentOrigin + '/?plane=parent#invite=' + invite.invite);
    await page.getByLabel('Дељени рачунар').check();
    await expect(page.getByText('Пријава траје до два сата. После десет минута без активности бићете одјављени.')).toBeVisible();
    await button(page,'Пријави ме').click();
    await expect(page.getByRole('heading',{ name:CHILD })).toBeVisible();
    await button(page,'Школске обавезе').click();
    const [{ seconds }] = live(invite.parent);
    expect(seconds).toBeLessThanOrEqual(7200);
    const kept = await browserStorage(page);
    expect(Object.keys(kept.indexed)).toEqual([]);
    expect(JSON.stringify(kept)).not.toContain('Џајић');
    await expect(button(page,'Укључи обавештења'),'no push subscription is offered on a shared computer').toHaveCount(0);
  });

  test('SHC-E13 E14 E15 the option is reachable by keyboard at 320 px and explained before sign-in',async ({ page,context,mobile }) => {
    if (mobile) await page.setViewportSize({ width:320,height:640 });
    const data = seedTeacher({ pupils:TWO });
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + data.setup);
    const box = page.getByLabel('Дељени рачунар');
    await tabTo(page,box);
    await page.keyboard.press('Space');
    await expect(box).toBeChecked();
    await expect(page.getByText('Пријава траје до два сата. После десет минута без активности бићете одјављени.')).toBeVisible();
    await scan(page,'S01 shared computer option');
    await expectNoSideScroll(page);
  });

  test('SHC-E20 the idle sign-out ends the session in the register itself, not only in the cache [BUG-024]',async ({ page,context,request,guard }) => {
    await page.clock.install();
    const data = await sharedSignIn(context,page);
    const [{ id }] = live(data.teacher);
    const cookie = (await context.cookies()).find(value => value.name === '__Host-dnevnik3-staff');
    guard.allow(status(401));
    // Ten real minutes without activity: the server's idle mark lapses first, then the page signs out.
    valkey('DEL','active:' + id);
    await page.clock.fastForward('10:01');
    await expect(page.getByRole('heading',{ name:'Пријава',exact:true })).toBeVisible();
    await expect.poll(()=>live(data.teacher).map(row => row.revoked),{ message:'the session row is revoked' }).toEqual([true]);
    // If the cache loses its flag (flush, restore, fail-over), the two-hour cookie must still be dead.
    valkey('DEL','shared:' + id);
    expect((await request.get(origin + '/api/v1/home',{ headers:{ cookie:cookie.name + '=' + cookie.value },failOnStatusCode:false })).status()).toBe(401);
  });

  test('SHC-N3 a new passkey is not saved on a shared computer [BUG-021]',async ({ request }) => {
    const data = seedTeacher({ pupils:TWO });
    // „Подесите приступ” plus „Дељени рачунар”: the server is asked for registration options in shared mode.
    const response = await options(request,'staff',{ link:data.setup,shared:true });
    const body = await response.json();
    const selection = body.options?.authenticatorSelection ?? {};
    expect(response.status() >= 400 || selection.authenticatorAttachment === 'cross-platform',
      'registration on a shared computer is refused or limited to a phone or a security key; got ' + JSON.stringify({ status:response.status(),mode:body.mode,selection })).toBe(true);
  });
});

test.describe('PKN passkey naming',() => {
  const shown = async response => (await response.json()).options.user;
  const clean = name => {
    expect(name,'no UUID').not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(name,'no e-mail address').not.toMatch(/@/);
    expect(name,'no long digit run (ЈМБГ, phone)').not.toMatch(/\d{6,}/);
    expect(name).not.toMatch(/Корисник регистра/);
  };

  test('PKN-H2 a guardian’s passkey carries the guardian’s name and the child’s school, nothing else',async ({ request }) => {
    const data = seedTeacher({ pupils:TWO });
    const invite = seedGuardian(data.students[0].id,{ name:['Тања','Искрић'] });
    const school = one('select name from schools where id=$1',[data.school]).name;
    const user = await shown(await options(request,'parent',{ invite:invite.invite }));
    expect(user.name).toBe('Тања Искрић · ' + school);
    expect(user.displayName).toBe(user.name);
    clean(user.name);
    expect(Buffer.from(user.id,'base64url').toString(),'the opaque handle may be the account id, it is never displayed').toBe(invite.parent);
  });

  test('PKN-H3 a pupil’s passkey carries the pupil’s account name and school',async ({ request }) => {
    const data = seedTeacher({ pupils:TWO });
    const learner = randomUUID();
    sqlMany([
      ["insert into users(id,first_name,last_name) values($1,'Ђорђе','Џајић')",[learner]],
      ["insert into memberships(school_id,user_id,role) values($1,$2,'student')",[data.school,learner]],
      ['update students set user_id=$1 where id=$2',[learner,data.students[0].id]],
    ]);
    const user = await shown(await options(request,'parent',{ link:setupLink(learner) }));
    expect(user.name).toBe('Ђорђе Џајић · ' + one('select name from schools where id=$1',[data.school]).name);
    clean(user.name);
  });

  test('PKN-E3 names with every Serbian letter, a hyphen and an apostrophe are shown as stored',async ({ request }) => {
    const data = seedTeacher({ pupils:TWO });
    sql("update users set first_name='Љубица-Ђурђа',last_name='Д’Анђело Џаџић' where id=$1",[data.teacher]);
    const user = await shown(await options(request,'staff',{ link:data.setup }));
    expect(user.name).toMatch(/^Љубица-Ђурђа Д’Анђело Џаџић · ОШ „Пробна школа \d+”$/);
  });

  test('PKN-E11 N3 without a valid link no name is given away',async ({ request }) => {
    const data = seedTeacher({ pupils:TWO });
    const plain = await options(request,'staff',{});
    expect(plain.status()).toBe(200);
    const body = await plain.json();
    expect(body.mode).toBe('authentication');
    expect(JSON.stringify(body),'sign-in options name nobody').not.toMatch(/Проба|Проверић|ОШ/);
    const bad = { unknown:'0'.repeat(64),expired:setupLink(data.teacher,{ expired:true }),used:setupLink(data.teacher,{ used:true }) };
    for (const [name,link] of Object.entries(bad)) {
      const response = await options(request,'staff',{ link });
      expect({ name,status:response.status(),body:await response.text() }).toEqual({ name,status:401,body:'{"error":"sign_in_failed"}' });
    }
    expect((await options(request,'parent',{ link:data.setup })).status(),'a staff link does nothing on the family side').toBe(401);
    expect((await options(request,'staff',{ invite:'0'.repeat(64) })).status()).toBe(401);
    expect((await options(request,'staff',{ link:data.setup,user:data.teacher })).status(),'unknown fields are refused').toBe(400);
  });

  test('PKN-N1 a teacher in two schools gets one school in the name, always the same one',async ({ request }) => {
    const data = seedTeacher({ pupils:TWO });
    const second = seedTeacher({ pupils:TWO });
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'teacher')",[second.school,data.teacher]);
    const names = [];
    for (const link of [data.setup,setupLink(data.teacher)]) names.push((await shown(await options(request,'staff',{ link }))).name);
    expect(names[0]).toBe(names[1]);
    expect(names[0]).toMatch(/^Проба Проверић · ОШ „Пробна школа \d+”$/);
  });

  test('PKN-E1 an account without a stored name still gets a readable passkey name [BUG-037]',async ({ request }) => {
    const data = seedTeacher({ pupils:TWO });
    const invite = seedGuardian(data.students[0].id,{ name:['',''] });
    const user = await shown(await options(request,'parent',{ invite:invite.invite }));
    expect(user.name,'the name must not begin with the separator').not.toMatch(/^\s*·/);
  });

  test('PKN-E17 both sign-in screens explain phones without Google services, in both scripts',async ({ page }) => {
    for (const address of [origin + '/',parentOrigin + '/?plane=parent']) {
      await page.goto(address);
      await page.getByText('Телефон без Google услуга',{ exact:true }).click();
      await expect(page.getByText(/на пример Proton Pass/)).toBeVisible();
      await button(page,'Latinica').click();
      await expect(page.getByText('Telefon bez Google usluga',{ exact:true })).toBeVisible();
      await expect(page.getByText(/U podešavanjima telefona izaberite upravljač pristupnim ključevima/)).toBeVisible();
      await scan(page,'S01 sign-in help');
      await button(page,'Ћирилица').click();
    }
  });
});
