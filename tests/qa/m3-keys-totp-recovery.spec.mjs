// KEY security-key issuing (F3), TOTP emergency sign-in and REC lost-device recovery from the
// staff register (S28) — review round 1 of M3.
import { generateKeyPairSync,randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,authenticator,staffSignIn,setupLink,sql,one,scan,expectNoSideScroll,mailFor,origin,clearRateLimits } from './support/qa.mjs';
import { apiSession,call } from './support/m2.mjs';
import { captureM4 } from './support/m4.mjs';
import { scopeOf,office,seedRole,seedRegional,giveAddress,totp,rawPost,openOffice,button,mailCount } from './support/m3.mjs';

const publicKey = () => generateKeyPairSync('ec',{ namedCurve:'prime256v1' }).publicKey.export({ format:'der',type:'spki' }).toString('base64url');
const credential = user => sql('insert into webauthn_credentials(user_id,credential_id,public_key,sign_count) values($1,$2,$3,0)',
  [user,Buffer.from(randomUUID()),Buffer.from('00','hex')]);
const liveSessions = user => one('select count(*)::int as count from sessions where user_id=$1 and revoked_at is null',[user]).count;

/** TOTP set up through the API for an account with a passkey. Returns { seed, fallback }. */
async function enrol(request,user) {
  credential(user);
  const who = apiSession(user);
  const prepared = await rawPost(request,'/me/totp/prepare',{},who);
  expect(prepared.status).toBe(200);
  expect((await rawPost(request,'/me/totp/confirm',{ code:totp(prepared.body.seed) },who)).status).toBe(200);
  return { ...prepared.body,who };
}
const signIn = (request,fallback,code,device = randomUUID()) => rawPost(request,'/auth/totp',{ fallback,code,device,publicKey:publicKey() });

test.describe('KEY security keys from the staff register',() => {
  test('KEY-N1 who may issue a key, and for whom',async ({ request }) => {
    const data = seedTeacher();
    const other = seedTeacher();
    const scope = scopeOf(data);
    const coordinator = apiSession(data.coordinator);
    const desk = office(request,coordinator,scope);
    giveAddress(data.coordinator); giveAddress(data.director); giveAddress(data.colleague);
    const pedagogue = seedRole(data.school,'pedagogue'); giveAddress(pedagogue.id);
    const issue = (user,who) => desk.post('access',{ user,action:'hardware' },who);
    expect((await issue(data.teacher)).status,'a teacher').toBe(200);
    expect((await issue(data.colleague)).status,'another teacher').toBe(200);
    expect((await issue(data.coordinator)).status,'the coordinator for themselves').toBe(403);
    expect((await issue(data.director)).status,'the director').toBe(403);
    expect((await issue(pedagogue.id)).status,'the pedagogue').toBe(403);
    expect((await issue(other.teacher)).status,'a teacher of another school').toBe(404);
    expect((await issue(randomUUID())).status,'nobody').toBe(404);
    for (const [name,who] of [['director',apiSession(data.director)],['teacher',apiSession(data.teacher)],['pedagogue',pedagogue],['other coordinator',apiSession(other.coordinator)]]) {
      expect((await issue(data.teacher,who)).status,name + ' issues').toBe(403);
    }
    expect((await desk.post('access',{ user:data.teacher,action:'password' })).status).toBe(400);
    // a second link replaces the first; nothing the teacher already has is revoked
    const session = apiSession(data.teacher);
    expect((await issue(data.teacher)).status).toBe(200);
    expect(one('select count(*)::int as open from app.passkey_setups where user_id=$1 and hardware and used_at is null',[data.teacher]).open).toBe(1);
    expect((await call(request,session,'GET','/home')).status,'the teacher stays signed in').toBe(200);
    const currentLinks=one(`select count(*)::int as count from app.passkey_setups s
      join jobs.mail_outbox o on o.dedupe='setup:'||encode(s.token_hash,'hex')
      where s.hardware and s.used_at is null and o.school_id=$1 and o.kind='setup'`,[data.school]);
    expect(currentLinks.count,'one message for each current link').toBe(2);
  });

  test('KEY-E1 no key link for an account that also holds a leadership role',async ({ request }) => {
    const data = seedTeacher();
    const scope = scopeOf(data);
    giveAddress(data.director);
    // The director also teaches two lessons a week, as in many small schools.
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'teacher')",[data.school,data.director]);
    const result = await office(request,apiSession(data.coordinator),scope).post('access',{ user:data.director,action:'hardware' });
    expect(result.status).toBe(403);
    expect(mailCount(data.school,'setup')).toBe(0);
  });

  test('KEY-E1b key for an administrator requires a director and a distinct coordinator or regional inspector',async ({request,page,context},info)=>{
    const data=seedTeacher();
    const scope=scopeOf(data);
    const who=apiSession(data.director);
    const second=seedRegional();
    const desk=office(request,who,scope);
    giveAddress(data.coordinator);
    const co=office(request,apiSession(data.coordinator),scope);
    expect((await co.post('access',{user:data.coordinator,action:'print_setup'})).status).toBe(409);
    const proposal=await desk.post('hardware-requests',{user:data.coordinator});
    expect(proposal.status).toBe(200);
    const cmd={request:proposal.body.id};
    expect((await desk.post('hardware-requests/approve',cmd)).status).toBe(403);
    expect((await desk.post('hardware-requests/approve',cmd,apiSession(seedTeacher().director))).status).toBe(403);
    expect((await desk.post('hardware-requests/approve',cmd,seedRole(data.school,'director'))).status).toBe(403);
    expect((await desk.post('hardware-requests/approve',cmd,seedRegional({outsider:true}))).status).toBe(403);
    expect((await co.post('hardware-requests/approve',cmd)).status).toBe(403);
    expect(mailCount(data.school,'setup')).toBe(0);
    expect((await desk.get('hardware-requests',{},second)).body).toContainEqual(expect.objectContaining({id:cmd.request,can_approve:true}));
    await authenticator(context,page);
    await staffSignIn(page,setupLink(second.id));
    await openOffice(page);
    await page.getByRole('main').getByRole('combobox',{name:'Школа',exact:true}).selectOption(data.school);
    await button(page,'Безбедносни кључеви управе').click();
    await expect(button(page,'Одобри издавање кључа')).toBeVisible();
    await captureM4(page,info,'administrator-key-approval');
    await button(page,'Одобри издавање кључа').click();
    await expect(page.getByText('Нема захтева за одобрење.')).toBeVisible();
    expect((await desk.post('hardware-requests/approve',cmd,second)).status).toBe(200);
    expect(mailCount(data.school,'setup')).toBe(1);
    const secretary=seedRole(data.school,'secretary');
    giveAddress(secretary.id);
    const next=await desk.post('hardware-requests',{user:secretary.id});
    expect(next.status).toBe(200);
    expect((await co.post('hardware-requests/approve',{request:next.body.id})).status).toBe(200);
    expect(mailCount(data.school,'setup')).toBe(2);
    giveAddress(data.director);
    const own=await desk.post('hardware-requests',{user:data.director});
    expect(own.status).toBe(200);
    expect((await desk.post('hardware-requests/approve',{request:own.body.id})).status).toBe(403);
    expect((await co.post('hardware-requests/approve',{request:own.body.id})).status).toBe(200);
    expect(mailCount(data.school,'setup')).toBe(3);
  });

  test('KEY-E2 the key link works once, opens a shared-computer session and leaves the old passkey valid',async ({ page,context,request }) => {
    test.setTimeout(120000);
    const data = seedTeacher();
    const scope = scopeOf(data);
    const { cdp,authenticatorId } = await authenticator(context,page,'usb');
    await staffSignIn(page,data.setup);
    const before = one('select count(*)::int as count from webauthn_credentials where user_id=$1 and revoked_at is null',[data.teacher]).count;
    await button(page,'Безбедност').click();
    await button(page,'Одјави се').click();
    expect((await office(request,apiSession(data.coordinator),scope).post('access',{ user:data.teacher,action:'hardware' })).status).toBe(200);
    let setup;
    await expect.poll(async () => {
      setup = (await mailFor(request,data.email)).map(mail => mail.text.match(/#setup=([a-f0-9]{64})/)?.[1]).find(Boolean);
      return Boolean(setup);
    },{ timeout:30000 }).toBe(true);
    await cdp.send('WebAuthn.clearCredentials',{ authenticatorId });
    await page.goto(origin + '/#setup=' + setup);
    await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
    await scan(page,'F3 security key setup');
    await button(page,'Пријави ме').click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    expect(one('select shared from sessions where user_id=$1 order by created_at desc limit 1',[data.teacher]).shared).toBe(true);
    expect(one('select count(*)::int as count from webauthn_credentials where user_id=$1 and revoked_at is null',[data.teacher]).count).toBe(before + 1);
    expect(one("select count(*)::int as count from notifications where user_id=$1 and kind='login_alert'",[data.teacher]).count).toBeGreaterThan(0);
    await button(page,'Безбедност').click();
    await button(page,'Одјави се').click();
    // the same link again
    const again = await rawPost(request,'/auth/passkey/options',{ link:setup });
    expect(again.status).toBe(401);
  });
});

test.describe('TOTP emergency sign-in',() => {
  test('TOTP-E1 one use only, an alert every time, five wrong codes lock the key, recovery cancels it',async ({ request }) => {
    const data = seedTeacher();
    const scope = scopeOf(data);
    const { seed,fallback } = await enrol(request,data.teacher);
    expect((await signIn(request,fallback,totp(seed,-4))).status,'an old code').toBe(401);
    expect((await signIn(request,'0'.repeat(64),totp(seed))).status,'an unknown key').toBe(401);
    expect((await signIn(request,fallback,'12345')).status,'five digits').toBe(400);
    const good = await signIn(request,fallback,totp(seed));
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ shared:true,newDevice:true });
    const session = one('select id,shared,expires_at-created_at<interval \'2 hours 1 minute\' as short from sessions where id=$1',[good.body.session]);
    expect(session).toMatchObject({ shared:true,short:true });
    expect(one("select count(*)::int as count from notifications where user_id=$1 and kind='login_alert' and dedupe_key like $2",[data.teacher,'login:' + session.id + ':%']).count).toBe(1);
    expect(one("select count(*)::int as count from jobs.mail_outbox where school_id=$1 and kind='login' and dedupe like $2",[data.school,'login:' + session.id + ':%']).count).toBe(1);
    expect(one("select method,status from login_events where user_id=$1 order by created_at desc limit 1",[data.teacher])).toEqual({ method:'totp',status:'success' });
    await expect.poll(async () => (await mailFor(request,data.email)).length,{ timeout:30000 }).toBeGreaterThan(0);
    expect((await signIn(request,fallback,totp(seed))).status,'the same key and a fresh code again').toBe(401);
    // a new key, then recovery by the coordinator
    clearRateLimits();
    const next = await enrol(request,data.teacher);
    expect((await office(request,apiSession(data.coordinator),scope).post('access',{ user:data.teacher,action:'recovery' })).status).toBe(200);
    expect((await signIn(request,next.fallback,totp(next.seed))).status,'after recovery').toBe(401);
    // a third key, five wrong codes
    clearRateLimits();
    const third = await enrol(request,data.teacher);
    const answers = [];
    for (let index = 0;index < 6;index++) answers.push((await signIn(request,third.fallback,'00000' + index)).status);
    expect(answers).toEqual([401,401,401,401,401,429]);
    expect((await signIn(request,third.fallback,totp(third.seed))).status,'the right code while the key is locked').toBe(429);
    clearRateLimits();
  });

  test('TOTP-E2 setting it up needs a personal passkey sign-in of the last five minutes',async ({ request }) => {
    const data = seedTeacher();
    const who = apiSession(data.teacher);
    expect((await rawPost(request,'/me/totp/prepare',{},who)).status,'an account without a passkey').toBe(403);
    credential(data.teacher);
    expect((await rawPost(request,'/me/totp/prepare',{},who)).status).toBe(200);
    expect((await rawPost(request,'/me/totp/confirm',{ code:'000000' },who)).status,'a wrong code ends the attempt').toBe(401);
    expect((await rawPost(request,'/me/totp/confirm',{ code:'000000' },who)).status).toBe(401);
    sql("update sessions set shared=true where id=$1",[who.session]);
    expect([401,403],'a shared-computer session').toContain((await rawPost(request,'/me/totp/prepare',{},who)).status);
    const old = apiSession(data.teacher);
    sql("update sessions set created_at=now()-interval '6 minutes' where id=$1",[old.session]);
    expect((await rawPost(request,'/me/totp/prepare',{},old)).status,'a session older than five minutes').toBe(403);
    const guardian = await rawPost(request,'/me/totp/prepare',{});
    expect(guardian.status,'no session').toBe(401);
    expect((await call(request,apiSession(data.teacher),'GET','/me/totp')).body).toEqual({ enabled:false });
  });

  test('TOTP-E3 a member whose school role was switched off cannot use the key; an account with a taken device id gets no session',async ({ request }) => {
    const data = seedTeacher();
    const { seed,fallback,who } = await enrol(request,data.teacher);
    expect((await signIn(request,fallback,totp(seed),who.device)).status,'a device id that already exists').toBe(409);
    expect(one("select count(*)::int as count from login_events where user_id=$1 and method='totp'",[data.teacher]).count).toBe(0);
    sql('update memberships set active=false where user_id=$1',[data.teacher]);
    expect((await signIn(request,fallback,totp(seed))).status).toBe(401);
    clearRateLimits();
  });
});

test.describe('REC lost-device recovery from the staff register',() => {
  test('REC-H1 the coordinator starts recovery on the screen; old sessions and keys stop working; the teacher sets a new passkey from the e-mail',async ({ page,context,browser,request,guard },info) => {
    test.setTimeout(180000);
    guard.allow(/status of 401/);
    const data = seedTeacher();
    credential(data.teacher);
    const old = apiSession(data.teacher);
    const { seed,fallback } = await enrol(request,data.teacher);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await openOffice(page,'Регистар запослених');
    await scan(page,'S28 staff register');
    await expectNoSideScroll(page);
    const form = page.locator('form').filter({ has:page.getByRole('heading',{ name:'Приступни кључеви и опоравак налога' }) });
    await form.getByLabel('Запослени').selectOption(data.teacher);
    await form.getByLabel('Радња').selectOption({ label:'Опоравак после губитка уређаја' });
    await form.getByRole('button',{ name:'Припреми упутство' }).click();
    await expect(form.getByText('Опоравак одјављује запосленог и поништава старе кључеве.')).toBeVisible();
    await scan(page,'S28 recovery confirmation');
    expect(liveSessions(data.teacher),'nothing happens before the confirmation').toBeGreaterThan(0);
    await form.getByRole('button',{ name:'Потврди',exact:true }).click();
    await expect(page.getByRole('status')).toContainText('Упутство је припремљено за слање.');
    expect(liveSessions(data.teacher)).toBe(0);
    expect((await call(request,old,'GET','/home')).status).toBe(401);
    expect(one('select count(*)::int as count from webauthn_credentials where user_id=$1 and revoked_at is null',[data.teacher]).count).toBe(0);
    expect((await signIn(request,fallback,totp(seed))).status,'the emergency key is cancelled too').toBe(401);
    expect(one("select count(*)::int as count from notifications where school_id=$1 and kind='security_incident' and user_id=$2",[data.school,data.director]).count,
      'the director is told').toBe(1);
    let setup;
    await expect.poll(async () => {
      setup = (await mailFor(request,data.email)).map(mail => mail.text.match(/#setup=([a-f0-9]{64})/)?.[1]).find(Boolean);
      return Boolean(setup);
    },{ timeout:30000 }).toBe(true);
    const { viewport,userAgent,deviceScaleFactor,isMobile,hasTouch } = info.project.use;
    const fresh = await browser.newContext({ viewport,userAgent,deviceScaleFactor,isMobile,hasTouch,locale:'sr-RS',timezoneId:'Europe/Belgrade' });
    guard.watchContext(fresh);
    const tab = await fresh.newPage();
    await authenticator(fresh,tab);
    await staffSignIn(tab,setup);
    await expect(tab.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await fresh.close();
    clearRateLimits();
  });

  test('REC-N1 recovery is for staff of the coordinator\'s own school only',async ({ request }) => {
    const data = seedTeacher();
    const other = seedTeacher();
    const scope = scopeOf(data);
    const desk = office(request,apiSession(data.coordinator),scope);
    const recover = (user,who) => desk.post('access',{ user,action:'recovery' },who);
    expect((await recover(other.teacher)).status,'a teacher of another school').toBe(404);
    for (const [name,who] of [['director',apiSession(data.director)],['teacher',apiSession(data.teacher)],['secretary',seedRole(data.school,'secretary')],
      ['coordinator of another school',apiSession(other.coordinator)]]) {
      expect((await recover(data.teacher,who)).status,name).toBe(403);
    }
    expect((await recover(data.colleague)).status,'an account without a verified address').toBe(409);
    const watching = apiSession(data.teacher);
    expect((await recover(data.teacher)).status).toBe(200);
    expect((await call(request,watching,'GET','/home')).status).toBe(401);
    expect(mailCount(data.school,'setup')).toBe(1);
    expect(mailCount(data.school,'recovery')).toBe(1);
  });
});
