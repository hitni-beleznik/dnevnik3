// LDR — Lost-device recovery by the coordinator: a new setup link revokes the old passkeys and
// sessions, is audited, alerts the school and the account holder, and arrives by e-mail.
// M1 has no coordinator screen yet, so the coordinator acts through the documented API route.
import { test,expect,origin,parentOrigin,OFFLINE_NOISE,status,seedSchool,seedTeacher,seedGuardian,setupLink,makeSession,teacherSession,authenticator,
  staffSignIn,storedAccount,mailFor,sql,one,scan,expectNoSideScroll,tabTo } from './support/qa.mjs';

const state = user => one(`select
  (select count(*)::int from sessions where user_id=$1 and revoked_at is null) as sessions,
  (select count(*)::int from webauthn_credentials where user_id=$1 and revoked_at is null) as passkeys,
  (select count(*)::int from app.security_incidents where user_id=$1 and kind='recovery') as recoveries,
  (select count(*)::int from audit_log where table_name='security_incidents' and payload->1->>'user_id'=$1::text) as audited,
  (select count(*)::int from app.passkey_setups where user_id=$1 and used_at is null and expires_at>now()) as open_links`,[user]);
const issue = (request,cookie,body,headers = {}) => request.post(origin + '/api/v1/auth/passkey/setup-links',
  { headers:{ origin,...(cookie ? { cookie } : {}),...headers },data:body });
const linkFromMail = text => /#setup=([0-9a-f]{64})/.exec(text)?.[1];

test.describe('LDR lost-device recovery',() => {
  test('LDR-H1 the coordinator issues a recovery link; the old device is shut out and the e-mailed link opens the register on a new one',async ({ page,context,browser,request,guard,shot }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const coordinator = makeSession(data.coordinator,'staff');
    const answer = await issue(request,coordinator.cookie,{ user:data.teacher,recover:true });
    expect(answer.status()).toBe(200);
    const { setup } = await answer.json();
    expect(setup).toMatch(/^[0-9a-f]{64}$/);
    expect(state(data.teacher)).toEqual({ sessions:0,passkeys:0,recoveries:1,audited:1,open_links:1 });
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:20000 });
    expect((await context.request.get(origin + '/api/v1/home')).status()).toBe(401);
    const alerted = one(`select count(*)::int as total from notifications n join app.security_incidents i on n.dedupe_key='incident:'||i.id
      where i.user_id=$1 and i.kind='recovery' and n.user_id=any($2::uuid[])`,[data.teacher,[data.coordinator,data.director]]);
    expect(alerted.total).toBe(2);
    let mails;
    await expect.poll(async () => {
      mails = await mailFor(request,data.email);
      return mails.map(mail => mail.subject);
    },{ timeout:30000 }).toEqual(expect.arrayContaining(['Дневник3 · Опоравак приступа','Дневник3 · Подесите приступ']));
    const mailed = linkFromMail(mails.find(mail => mail.subject === 'Дневник3 · Подесите приступ').text);
    expect(mailed,'the e-mail carries the same one-time link').toBe(setup);
    const fresh = await browser.newContext({ baseURL:origin,locale:'sr-RS',timezoneId:'Europe/Belgrade' });
    guard.watchContext(fresh);
    try {
      const phone = await fresh.newPage();
      await authenticator(fresh,phone);
      await phone.goto(origin + '/#setup=' + mailed);
      await expect(phone.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
      await scan(phone,'S01 setup');
      await shot(phone,'ldr-h1-setup');
      await phone.getByRole('button',{ name:'Пријави ме',exact:true }).click();
      await expect(phone.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
      await expect(phone.getByRole('heading',{ name:data.label })).toBeVisible();
      expect(new URL(phone.url()).hash).toBe('');
      expect(state(data.teacher)).toMatchObject({ sessions:1,passkeys:1,open_links:0 });
    } finally { await fresh.close(); }
    // The lost device still holds the old passkey: it must not get back in.
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('status')).toContainText('Пријава није успела.');
  });

  test('LDR-E1 empty or incomplete request is refused with 400',async ({ request }) => {
    const data = seedTeacher();
    const coordinator = makeSession(data.coordinator,'staff');
    expect((await issue(request,coordinator.cookie,{})).status()).toBe(400);
    expect((await issue(request,coordinator.cookie,{ recover:true })).status()).toBe(400);
    expect((await issue(request,coordinator.cookie,{ user:'' })).status()).toBe(400);
    expect(state(data.teacher)).toMatchObject({ recoveries:0,open_links:1 });
  });

  test('LDR-E2 over-long or malformed input is refused with 400, never 5xx',async ({ request }) => {
    const data = seedTeacher();
    const coordinator = makeSession(data.coordinator,'staff');
    expect((await issue(request,coordinator.cookie,{ user:'x'.repeat(5000),recover:true })).status()).toBe(400);
    expect((await issue(request,coordinator.cookie,{ user:data.teacher,recover:'да' })).status()).toBe(400);
    expect((await issue(request,coordinator.cookie,{ user:data.teacher,recover:true,note:'Ђ'.repeat(200000) })).status()).toBeLessThan(500);
    expect((await issue(request,coordinator.cookie,{ user:'00000000-0000-4000-8000-000000000000',recover:true })).status()).toBe(403);
  });

  test('LDR-E4 two recovery links in a row: only the newest works',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = seedTeacher();
    makeSession(data.teacher,'staff');
    const coordinator = makeSession(data.coordinator,'staff');
    const [first,second] = await Promise.all([1,2].map(async () => {
      const response=await issue(request,coordinator.cookie,{user:data.teacher,recover:true});
      expect(response.status()).toBe(200);
      return (await response.json()).setup;
    }));
    expect(state(data.teacher).open_links).toBe(1);
    const live = one(`select encode(token_hash,'hex') as hash from app.passkey_setups where user_id=$1 and used_at is null and expires_at>now()`,[data.teacher]).hash;
    const hashes = Object.fromEntries(sql(`select t as token,encode(sha256(convert_to(t,'UTF8')),'hex') as hash from unnest($1::text[]) t`,[[first,second]]).map(row => [row.hash,row.token]));
    const newest = hashes[live];
    const stale = newest === first ? second : first;
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + stale);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('status')).toContainText('Пријава није успела.');
    await staffSignIn(page,newest);
  });

  test('LDR-E7 reloading the setup screen drops the link from the address bar; opening the e-mail link again still works',async ({ page,context }) => {
    const data = seedTeacher();
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + data.setup);
    await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
    expect(page.url(),'the token is removed from the address at once').not.toContain(data.setup);
    await page.reload();
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await staffSignIn(page,data.setup);
  });

  test('LDR-E9 offline while setting up: nothing is consumed and the link works later',async ({ page,context,guard }) => {
    guard.allow(OFFLINE_NOISE);
    const data = seedTeacher();
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + data.setup);
    await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
    await context.setOffline(true);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('status')).toContainText('Пријава није довршена. Покушајте поново.',{ timeout:15000 });
    expect(state(data.teacher).open_links).toBe(1);
    await context.setOffline(false);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  });

  test('LDR-E10 a coordinator whose session was revoked cannot issue a link',async ({ request }) => {
    const data = seedTeacher();
    const coordinator = makeSession(data.coordinator,'staff');
    sql('update sessions set revoked_at=now() where id=$1',[coordinator.session]);
    expect((await issue(request,coordinator.cookie,{ user:data.teacher,recover:true })).status()).toBe(401);
    expect(state(data.teacher)).toMatchObject({ recoveries:0 });
  });

  test('LDR-E11 a coordinator cannot recover an account of another school',async ({ request }) => {
    const mine = seedTeacher();
    const elsewhere = seedTeacher();
    const coordinator = makeSession(mine.coordinator,'staff');
    expect((await issue(request,coordinator.cookie,{ user:elsewhere.teacher,recover:true })).status()).toBe(403);
    expect((await issue(request,coordinator.cookie,{ user:elsewhere.coordinator,recover:true })).status()).toBe(403);
    expect(state(elsewhere.teacher)).toMatchObject({ recoveries:0,open_links:1 });
  });

  test('LDR-E12 the link stops working at the moment it expires',async ({ page,context,guard }) => {
    guard.allow(status(401));
    const data = seedTeacher();
    sql(`update app.passkey_setups set expires_at=now()+interval '3 seconds' where user_id=$1`,[data.teacher]);
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + data.setup);
    await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
    await page.waitForTimeout(3500);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('status')).toContainText('Пријава није успела.');
    expect(state(data.teacher)).toMatchObject({ sessions:0,passkeys:0 });
  });

  test('LDR-E13 the setup screen fits a 320 px wide phone',async ({ page,context,shot }) => {
    const data = seedTeacher();
    await page.setViewportSize({ width:320,height:640 });
    await page.goto(origin + '/#setup=' + data.setup);
    await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
    await expectNoSideScroll(page);
    const button = await page.getByRole('button',{ name:'Пријави ме',exact:true }).boundingBox();
    expect(button.x + button.width).toBeLessThanOrEqual(320);
    await shot(page,'ldr-e13-setup-320');
  });

  test('LDR-E14 setting up with the keyboard only',async ({ page,context }) => {
    const data = seedTeacher();
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + data.setup);
    await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
    await tabTo(page,page.getByRole('button',{ name:'Пријави ме',exact:true }));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  });

  test('LDR-E15 screen-reader names on the sign-in and setup screens, in both scripts',async ({ page }) => {
    const data = seedTeacher();
    await page.goto(origin + '/');
    await expect(page.getByRole('heading',{ level:1,name:'Пријава' })).toBeVisible();
    await expect(page.getByRole('link',{ name:'Пријава за родитеље' })).toHaveAttribute('href',parentOrigin + '/?plane=parent');
    await scan(page,'S01 sign-in');
    await page.goto(origin + '/#setup=' + data.setup);
    await expect(page.getByRole('heading',{ level:1,name:'Подесите приступ' })).toBeVisible();
    await expect(page.getByText('Овај уређај ће бити ваш кључ. Без лозинке.')).toBeVisible();
    await page.getByRole('button',{ name:'Latinica' }).click();
    await expect(page.getByRole('heading',{ level:1,name:'Podesite pristup' })).toBeVisible();
    await expect(page.getByRole('button',{ name:'Prijavi me' })).toBeVisible();
    await expect(page.getByRole('main').getByText(/[а-яђјљњћџ]/i)).toHaveCount(0);
    await scan(page,'S01 setup, Latin');
  });

  test('LDR-N1 wrong role: a teacher, a director, a parent or nobody cannot issue a link',async ({ request }) => {
    const data = seedTeacher();
    const guardian = seedGuardian(data.students[0].id);
    for (const [who,cookie,expected] of [
      ['the teacher',makeSession(data.teacher,'staff').cookie,403],
      ['a colleague',makeSession(data.colleague,'staff').cookie,403],
      ['the director',makeSession(data.director,'staff').cookie,403],
      ['a guardian on the staff plane',makeSession(guardian.parent,'staff').cookie,403],
      ['a parent-plane session',makeSession(guardian.parent,'parent').cookie,401],
      ['nobody',null,401],
    ]) {
      expect((await issue(request,cookie,{ user:data.teacher,recover:true })).status(),who).toBe(expected);
    }
    expect((await issue(request,makeSession(data.coordinator,'staff').cookie,{ user:data.teacher,recover:true },{ origin:'https://evil.example' })).status()).toBe(403);
    expect(state(data.teacher)).toMatchObject({ recoveries:0,open_links:1 });
  });

  test('LDR-N2 after recovery the found device cannot sync its old session, but its queue is delivered after a new setup',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = await teacherSession(context,page);
    const before = await storedAccount(page);
    const recovery = await issue(request,makeSession(data.coordinator,'staff').cookie,{ user:data.teacher,recover:true });
    await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible({ timeout:20000 });
    expect(one('select revoked_at is not null as revoked from sessions where id=$1',[before.session]).revoked).toBe(true);
    await staffSignIn(page,(await recovery.json()).setup);
    const after = await storedAccount(page);
    expect(after.device,'the same browser keeps its device identity').toBe(before.device);
    expect(after.session).not.toBe(before.session);
  });

  test('LDR-N3 a used or expired recovery link is refused',async ({ page,context,request,browser,guard }) => {
    guard.allow(status(401));
    const data = seedTeacher();
    makeSession(data.teacher,'staff');
    const response=await issue(request,makeSession(data.coordinator,'staff').cookie,{user:data.teacher,recover:true});
    expect(response.status()).toBe(200);
    const {setup}=await response.json();
    await authenticator(context,page);
    await staffSignIn(page,setup);
    const thief = await browser.newContext({ baseURL:origin });
    guard.watchContext(thief);
    try {
      const tab = await thief.newPage();
      await authenticator(thief,tab);
      for (const link of [setup,setupLink(data.teacher,{ expired:true })]) {
        await tab.goto(origin + '/#setup=' + link);
        await tab.getByRole('button',{ name:'Пријави ме',exact:true }).click();
        await expect(tab.getByRole('status')).toContainText('Пријава није успела.');
        await tab.goto('about:blank');
      }
    } finally { await thief.close(); }
    expect(state(data.teacher)).toMatchObject({ sessions:1,passkeys:1 });
  });

  test('LDR-N4 a deactivated staff member cannot be recovered and cannot sign in',async ({ page,context,request,guard }) => {
    guard.allow(status(401));
    const data = seedTeacher();
    const pending = setupLink(data.teacher);
    sql('update memberships set active=false where user_id=$1',[data.teacher]);
    expect((await issue(request,makeSession(data.coordinator,'staff').cookie,{ user:data.teacher,recover:true })).status()).toBe(403);
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + pending);
    await page.getByRole('button',{ name:'Пријави ме',exact:true }).click();
    await expect(page.getByRole('status')).toContainText('Пријава није успела.');
    expect(one('select count(*)::int as total from users where id=$1',[data.teacher]).total,'staff accounts are never deleted').toBe(1);
  });
});
