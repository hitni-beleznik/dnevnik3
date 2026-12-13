// Shared helpers for the QA suite (tests/qa). Selectors are role- and label-based.
// Every test gets its own synthetic teacher, class and guardians, so cases do not
// compete for lesson slots and can run in any order against one fresh database.
import { test as base,expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync,randomBytes,randomUUID } from 'node:crypto';
import { mkdirSync,readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export { expect };
export const origin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:3000';
export const parentOrigin = process.env.PARENT_ORIGIN || origin;
export const mailpit = 'http://localhost:' + (process.env.MAILPIT_PORT ?? '8025');
export const demo = value => '60000000-0000-4000-8000-' + String(value).padStart(12,'0');
export const REGION = demo(1);
export const YEAR = demo(3);

export const compose = (...args) => execFileSync('docker',['compose',...args],{ encoding:'utf8',stdio:['ignore','pipe','pipe'] });
const runner = readFileSync(new URL('./db-runner.mjs',import.meta.url));
const token = () => randomBytes(32).toString('hex');
// Six hex characters that never repeat within a run: a random start, then a counter. Purely random
// tags collided about once in fifteen full runs (two seeded accounts with the same e-mail address).
let tagSeed = randomBytes(3).readUIntBE(0,3);
const tag = () => (tagSeed = (tagSeed + 1) % 0x1000000).toString(16).padStart(6,'0');
let schoolCount = 0;
let classCount = 0;

/** Runs [text,values] statements in one transaction as the demo administrator. */
export function sqlMany(statements) {
  let output;
  try {
    output = execFileSync('docker',['compose','exec','-T','watchdog','node','--input-type=module','-',
      Buffer.from(JSON.stringify(statements)).toString('base64url')],{ input:runner,encoding:'utf8',stdio:['pipe','pipe','pipe'] });
  } catch (error) {
    throw new Error('QA database helper failed: ' + (error.stdout || error.stderr || error.message));
  }
  return JSON.parse(output);
}
export const sql = (text,values) => sqlMany([[text,values]])[0];
export const one = (text,values) => sql(text,values)[0];

// Names cover every Serbian digraph and diacritic for the Latin toggle (lj, nj, dž, đ, ž, č, ć, š).
export const PUPILS = [
  ['Ђорђе','Џајић'],['Љиљана','Њежић'],['Жељко','Чађеновић'],['Шћепан','Ћирић'],
  ['Ана','Белић'],['Вук','Гавриловић'],['Мина','Дабић'],['Огњен','Ерић'],
];
export const PUPILS_LATIN = ['Đorđe Džajić','Ljiljana Nježić','Željko Čađenović','Šćepan Ćirić'];

// Which synthetic school a seeded pupil or class belongs to.
const schools = new Map();
export const schoolOf = id => {
  if (!schools.has(id)) throw new Error('Unknown QA record ' + id);
  return schools.get(id);
};

/**
 * A fresh synthetic school with a coordinator, a director, a second teacher and two subjects.
 * Each case works in its own school, so lesson slots, the per-school e-mail quota and the
 * school's incident notices never leak between cases.
 */
export function seedSchool() {
  const key = tag();
  const ids = { school:randomUUID(),coordinator:randomUUID(),director:randomUUID(),colleague:randomUUID(),math:randomUUID(),serbian:randomUUID() };
  sqlMany([
    ['insert into schools(id,region_id,name,city) values($1,$2,$3,$4)',[ids.school,REGION,'ОШ „Пробна школа ' + (++schoolCount) + '”','Демо насеље']],
    [`insert into users(id,first_name,last_name) values($1,'Милан','Координаторић'),($2,'Нина','Директорић'),($3,'Вида','Колегиница')`,
      [ids.coordinator,ids.director,ids.colleague]],
    [`insert into memberships(school_id,user_id,role) values($1,$2,'coordinator'),($1,$3,'director'),($1,$4,'teacher')`,
      [ids.school,ids.coordinator,ids.director,ids.colleague]],
    [`insert into subjects(id,school_id,name,short_name) values($2,$1,'Математика','МАТ'),($3,$1,'Српски језик','СРП')`,
      [ids.school,ids.math,ids.serbian]],
  ]);
  return ids;
}

/** A fresh teacher with one class (Математика), enrolled pupils and a one-time setup link. */
export function seedTeacher({ pupils = PUPILS,classTeacher = true,gradeLevel = 5,place = seedSchool() } = {}) {
  const key = tag();
  const { school } = place;
  const teacher = randomUUID();
  const classId = randomUUID();
  const assignment = randomUUID();
  const setup = token();
  const students = pupils.map(([first_name,last_name],index) => ({ id:randomUUID(),first_name,last_name,roll_no:index+1 }));
  // Labels look like real ones (V-3) so screenshots can be shown to people; the counter keeps them apart within a run.
  const label = ['I','II','III','IV','V','VI','VII','VIII'][gradeLevel-1] + '-' + (++classCount);
  const email = 'qa-nastavnik-' + key + '@example.invalid';
  sqlMany([
    ['insert into users(id,first_name,last_name) values($1,$2,$3)',[teacher,'Проба','Проверић']],
    ["insert into memberships(school_id,user_id,role) values($1,$2,'teacher')",[school,teacher]],
    ...(classTeacher ? [["insert into memberships(school_id,user_id,role) values($1,$2,'class_teacher')",[school,teacher]]] : []),
    ['insert into app.verified_addresses(user_id,email) values($1,$2)',[teacher,email]],
    [`insert into classes(id,school_id,school_year_id,grade_level,label,class_teacher_id,shift)
      values($1,$2,$3,$4,$5,$6,'morning')`,[classId,school,YEAR,gradeLevel,label,classTeacher ? teacher : null]],
    ['insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) values($1,$2,$3,$4,$5)',
      [assignment,school,classId,place.math,teacher]],
    [`insert into students(id,school_id,first_name,last_name)
      select id,$1,first_name,last_name from unnest($2::uuid[],$3::text[],$4::text[]) as pupil(id,first_name,last_name)`,
      [school,students.map(pupil => pupil.id),students.map(pupil => pupil.first_name),students.map(pupil => pupil.last_name)]],
    [`insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no)
      select $1,id,$2,current_date-180,position from unnest($3::uuid[]) with ordinality as pupil(id,position)`,
      [school,classId,students.map(pupil => pupil.id)]],
    [`insert into app.passkey_setups(token_hash,user_id,expires_at)
      values(sha256(convert_to($1,'UTF8')),$2,now()+interval '72 hours')`,[setup,teacher]],
  ]);
  for (const id of [classId,assignment,teacher,...students.map(pupil => pupil.id)]) schools.set(id,school);
  return { ...place,teacher,classId,assignment,setup,students,label,email };
}

/** Another one-time setup link for an existing staff account (inserted directly, no credential reset). */
export function setupLink(user,{ expired = false,used = false } = {}) {
  const setup = token();
  sql(`insert into app.passkey_setups(token_hash,user_id,expires_at,used_at)
    values(sha256(convert_to($1,'UTF8')),$2,now()+($3||' hours')::interval,case when $4 then now() end)`,
    [setup,user,expired ? '-1' : '72',used]);
  return setup;
}

/** A guardian account with a verified address and a pending invite for one pupil. */
export function seedGuardian(student,{ expired = false,name = ['Тања','Искрић'],parent = randomUUID(),email } = {}) {
  const invite = token();
  const address = email ?? 'qa-roditelj-' + tag() + '@example.invalid';
  sqlMany([
    ['insert into users(id,first_name,last_name) values($1,$2,$3) on conflict(id) do nothing',[parent,...name]],
    ['insert into app.verified_addresses(user_id,email) values($1,$2) on conflict(user_id) do nothing',[parent,address]],
    [`insert into guardians(school_id,student_id,invite_email,invited_at,invite_token_hash,invite_expires_at)
      values($1,$2,$3,now(),sha256(convert_to($4,'UTF8')),now()+($5||' hours')::interval)`,
      [schoolOf(student),student,address,invite,expired ? '-1' : '72']],
  ]);
  return { parent,invite,email:address };
}

/** The school invites an address that already has a (now unlinked) guardian row for this pupil. */
export function reinvite(student,email) {
  const invite = token();
  const rows = sql(`update guardians set invite_token_hash=sha256(convert_to($3,'UTF8')),invite_expires_at=now()+interval '72 hours',invited_at=now()
    where student_id=$1 and invite_email=$2 and user_id is null and accepted_at is null returning id`,[student,email,invite]);
  if (rows.length !== 1) throw new Error('No open guardian row to invite again');
  return invite;
}

/** A guardian link that is already accepted (no browser needed), e.g. the second parent of a pupil. */
export function acceptedGuardian(student,{ name = ['Ненад','Искрић'] } = {}) {
  const parent = randomUUID();
  const address = 'qa-roditelj-' + tag() + '@example.invalid';
  sqlMany([
    ['insert into users(id,first_name,last_name) values($1,$2,$3)',[parent,...name]],
    ['insert into app.verified_addresses(user_id,email) values($1,$2)',[parent,address]],
    ["insert into memberships(school_id,user_id,role) values($1,$2,'guardian')",[schoolOf(student),parent]],
    [`insert into guardians(school_id,student_id,invite_email,invited_at,user_id,accepted_at)
      values($1,$2,$3,now(),$4,now())`,[schoolOf(student),student,address,parent]],
  ]);
  return { parent,email:address };
}

/** A live session created in the database. Returns the Cookie header value for API calls. */
export function makeSession(user,plane = 'staff') {
  const device = randomUUID();
  const session = randomUUID();
  const secret = token();
  const keys = generateKeyPairSync('ec',{ namedCurve:'prime256v1' });
  sqlMany([
    ["insert into devices(id,user_id,public_key,label) values($1,$2,decode($3,'hex'),'QA уређај')",
      [device,user,keys.publicKey.export({ format:'der',type:'spki' }).toString('hex')]],
    [`insert into sessions(id,user_id,device_id,plane,token_hash,expires_at)
      values($1,$2,$3,$4,sha256(convert_to($5,'UTF8')),now()+interval '1 hour')`,[session,user,device,plane,secret]],
    ...(plane === 'staff' ? [['insert into app.device_state(device_id,last_online_sync_at) values($1,now())',[device]]] : []),
  ]);
  return { cookie:'__Host-dnevnik3-' + plane + '=' + session + '.' + secret,device,session };
}

/** A grade written straight into the register by another teacher's hand (for visibility checks). */
export function seedGrade({ student,classId,subject,teacher,value = 3,date }) {
  const id = randomUUID();
  sql(`insert into grades(id,school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
    values($1,$2,$3,$4,$5,coalesce($6,(select subject_id from teaching_assignments where class_id=$5 limit 1)),$7,$8,'oral',
      coalesce($9::date,current_date))`,[id,YEAR,schoolOf(student),student,classId,subject ?? null,teacher,value,date ?? null]);
  return id;
}

export const today = () => new Intl.DateTimeFormat('sv-SE',{ timeZone:'Europe/Belgrade' }).format(new Date());
export const shiftDate = (iso,days) => new Date(Date.parse(iso + 'T12:00:00Z') + days*86400000).toISOString().slice(0,10);
export const display = iso => iso.split('-').reverse().join('.') + '.';

export async function authenticator(context,page,transport = 'internal') {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator',{ options:{
    protocol:'ctap2',transport,hasResidentKey:true,hasUserVerification:true,
    isUserVerified:true,automaticPresenceSimulation:true,
  } });
  return { cdp,authenticatorId };
}

export async function staffSignIn(page,setup) {
  await page.goto(origin + '/#setup=' + setup);
  await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
  await page.getByRole('button',{ name:'Пријави ме' }).click();
  await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
}

export async function parentSignIn(page,invite,heading) {
  await page.goto(parentOrigin + '/?plane=parent#invite=' + invite);
  await expect(page.getByRole('heading',{ name:'Прихватите позив' })).toBeVisible();
  await page.getByRole('button',{ name:'Пријави ме' }).click();
  await expect(page.getByRole('heading',{ name:heading })).toBeVisible();
}

/** Signs a new teacher in and returns the seeded data. */
export async function teacherSession(context,page,options) {
  const data = seedTeacher(options);
  await authenticator(context,page);
  await staffSignIn(page,data.setup);
  return data;
}

/** Sets the date in the lesson or grade form. Touch devices get the native field, pointers the calendar. */
export async function pickDate(page,iso,mobile) {
  if (mobile) {
    await page.getByRole('textbox',{ name:'Датум *' }).fill(iso);
    return;
  }
  const field = page.getByRole('button',{ name:/Датум/ });
  await field.click();
  const calendar = page.getByRole('group').filter({ has:page.getByRole('button',{ name:'Следећи месец' }) });
  const target = iso.slice(0,7);
  for (let step = 0;step < 24;step++) {
    const shown = await calendar.getByRole('button',{ name:/^\d{2}\.\d{2}\.\d{4}\.$/ }).first().getAttribute('aria-label');
    const current = shown.slice(6,10) + '-' + shown.slice(3,5);
    if (current === target) break;
    await calendar.getByRole('button',{ name:current < target ? 'Следећи месец' : 'Претходни месец' }).click();
  }
  await calendar.getByRole('button',{ name:display(iso),exact:true }).click();
}

export async function openLesson(page) {
  await page.getByRole('button',{ name:'Упиши час' }).click();
  await expect(page.getByRole('heading',{ name:'Нови час' })).toBeVisible();
}

export async function openCard(page,pupil) {
  await page.getByRole('button',{ name:'Именик',exact:true }).click();
  await expect(page.getByRole('heading',{ name:'Именик' })).toBeVisible();
  await page.getByRole('button',{ name:pupil,exact:true }).click();
  await expect(page.getByRole('heading',{ name:pupil })).toBeVisible();
}

export async function openSync(page) {
  await page.getByRole('button',{ name:/^Синхронизација/ }).click();
  await expect(page.getByRole('heading',{ name:'Синхронизација' })).toBeVisible();
}

/** Reads this device's outbox from IndexedDB. */
export const outbox = page => page.evaluate(async () => {
  const db = await new Promise((ok,fail) => {
    const open = indexedDB.open('dnevnik-register-v1'); open.onsuccess = () => ok(open.result); open.onerror = () => fail(open.error);
  });
  try {
    return await new Promise((ok,fail) => {
      const read = db.transaction('outbox').objectStore('outbox').getAll();
      read.onsuccess = () => ok(read.result.sort((a,b) => a.seq-b.seq).map(({ id,device,seq,status,reason,payload }) => ({ id,device,seq,status,reason,payload })));
      read.onerror = () => fail(read.error);
    });
  } finally { db.close(); }
});

export const storedAccount = (page,plane = 'staff') => page.evaluate(async plane => {
  const db = await new Promise((ok,fail) => {
    const open = indexedDB.open('dnevnik-register-v1'); open.onsuccess = () => ok(open.result); open.onerror = () => fail(open.error);
  });
  try {
    return await new Promise((ok,fail) => {
      const read = db.transaction('state').objectStore('state').get('account:' + plane);
      read.onsuccess = () => ok(read.result?.value); read.onerror = () => fail(read.error);
    });
  } finally { db.close(); }
},plane);

export const lessonsFor = assignment => sql(`
  select l.id,l.topic,l.lesson_date::text as date,l.period_no,l.is_block,
    (select count(*)::int from absences a where (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)) as absences
  from lessons l where l.assignment_id=$1 and l.deleted_at is null order by l.created_at`,[assignment]);
export const gradesFor = student => sql(`
  select id,value,kind::text,graded_on::text as date,note from grades where student_id=$1 and deleted_at is null order by created_at`,[student]);

/** No horizontal scrolling of the page at the current viewport. */
export async function expectNoSideScroll(page) {
  const overflow = await page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
  expect(overflow,'page must not scroll sideways').toBeLessThanOrEqual(1);
}

/** axe scan of the current screen: WCAG 2.x A and AA plus axe best practices. */
export async function scan(page,screen) {
  const result = await new AxeBuilder({ page }).analyze();
  const summary = result.violations.map(violation => violation.id + ' (' + violation.impact + '): ' +
    violation.nodes.map(node => {
      const contrast = node.any.find(check => check.id === 'color-contrast')?.data;
      return node.target.join(' ') + (contrast ? ' ' + contrast.fgColor + ' on ' + contrast.bgColor + ' = ' + contrast.contrastRatio + ':1, needs ' + contrast.expectedContrastRatio : '');
    }).slice(0,4).join(' | '));
  expect(summary,'axe violations on ' + screen).toEqual([]);
}

export const test = base.extend({
  // Every test fails on a console error, an uncaught page error or a 5xx response,
  // unless the case explicitly allows an expected one (offline, stopped server, 401 ...).
  guard:[async ({ context },use,info) => {
    const problems = [];
    const allowed = [];
    const watch = page => {
      page.on('console',message => {
        if (message.type() !== 'error') return;
        let path = '';
        try { path = ' @ ' + new URL(message.location().url).pathname; } catch { /* no resource address */ }
        problems.push('console: ' + message.text() + path);
      });
      page.on('pageerror',error => problems.push('pageerror: ' + String(error)));
      page.on('response',response => {
        if (response.status() >= 500) problems.push('5xx: ' + response.status() + ' ' + response.request().method() + ' ' + new URL(response.url()).pathname);
      });
    };
    const watchContext = target => { target.pages().forEach(watch); target.on('page',watch); };
    watchContext(context);
    const guard = {
      allow:(...patterns) => { allowed.push(...patterns); },
      watchContext,
      problems:() => problems.filter(problem => !allowed.some(pattern => pattern.test(problem))),
    };
    await use(guard);
    // Evidence for the bug report: what the screen looked like at the end of a case that reproduces a bug.
    const bug = /\[(BUG-\d+)\]/.exec(info.title);
    if (bug) {
      const folder = resolve(process.env.QA_OUTPUT??'test-results/qa','bugs');
      mkdirSync(folder,{ recursive:true });
      const pages = context.pages();
      for (const [index,page] of pages.entries()) {
        const name = bug[1] + '-' + info.title.split(' ')[0] + '-' + info.project.name + (pages.length > 1 ? '-tab' + (index+1) : '') + '.png';
        await page.screenshot({ path:resolve(folder,name),animations:'disabled' }).catch(() => {});
      }
    }
    expect(guard.problems(),'console errors, page errors and 5xx responses').toEqual([]);
  },{ auto:true }],
  mobile:async ({},use,info) => { await use(info.project.name === 'mobile'); },
  shot:async ({},use,info) => {
    await use(async (page,name) => {
      const folder = resolve(process.env.QA_OUTPUT??'test-results/qa','auto',info.project.name);
      mkdirSync(folder,{ recursive:true });
      await page.screenshot({ path:resolve(folder,name + '.png'),animations:'disabled',fullPage:true });
    });
  },
});

export async function saveLesson(page,{ topic,period,absent = [],date,block = false,mobile }) {
  await openLesson(page);
  if (date) await pickDate(page,date,mobile);
  if (period !== undefined) await page.getByLabel('Час *',{ exact:true }).fill(String(period));
  if (block) await page.getByLabel('Блок час').check();
  await page.getByLabel('Наставна јединица *').fill(topic);
  for (const pupil of absent) await page.getByRole('checkbox',{ name:new RegExp(pupil) }).click();
  await page.getByRole('button',{ name:'Сачувај час' }).click();
  await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
}

/** From an open pupil card: opens the dialog, picks the grade and saves. */
export async function addGrade(page,{ value,kind,note,date,mobile }) {
  await page.getByRole('button',{ name:'Додај оцену' }).click();
  const dialog = page.getByRole('dialog',{ name:'Нова оцена' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('radio',{ name:String(value),exact:true }).check();
  if (kind) await dialog.getByLabel('Врста *').selectOption({ label:kind });
  if (date) await pickDate(page,date,mobile);
  if (note !== undefined) await dialog.getByLabel('Напомена').fill(note);
  await dialog.getByRole('button',{ name:'Сачувај оцену' }).click();
  await expect(dialog).toBeHidden();
}

/** Waits until the device outbox holds exactly these statuses, in sequence order. */
export async function expectOutbox(page,statuses,timeout = 20000) {
  await expect.poll(async () => (await outbox(page)).map(op => op.status),{ timeout }).toEqual(statuses);
}

/** A lesson (and absences) written straight into the register, e.g. by a colleague. */
export function seedLesson({ assignment,classId,teacher,date,period = 1,topic = 'Унос колеге',absent = [] }) {
  const id = randomUUID();
  sqlMany([
    [`insert into lessons(id,school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic)
      values($1,$2,$3,$4,$5,$6,coalesce($7::date,current_date),$8,'morning',$9)`,[id,YEAR,schoolOf(classId),assignment,classId,teacher,date ?? null,period,topic]],
    ...(absent.length ? [[`insert into absences(school_year_id,school_id,lesson_id,student_id)
      select $1,$2,$3,pupil from unnest($4::uuid[]) pupil`,[YEAR,schoolOf(classId),id,absent]]] : []),
  ]);
  return id;
}

export const auditOk = school => one("select app.verify_audit_chain($1,$2,'staff') as ok",[school,YEAR]).ok;

/** The per-source and per-session request counters live in Valkey for one minute. */
export const clearRateLimits = () => compose('exec','-T','valkey','sh','-c',"valkey-cli --scan --pattern 'rate:*' | xargs -r valkey-cli del");

export function stopStaffApi() { compose('stop','-t','1','api-staff'); }
export function startStaffApi() {
  compose('start','api-staff');
  for (let attempt = 0;attempt < 60;attempt++) {
    try {
      compose('exec','-T','api-staff','node','-e',"fetch('http://127.0.0.1:8080/readyz').then(r=>{ if (!r.ok) process.exit(1); }).catch(()=>process.exit(1))");
      return;
    } catch { execFileSync('sleep',['0.5']); }
  }
  throw new Error('api-staff did not come back');
}

/** Replaces the browser push service with the Compose push sink (as tests/browser does). */
export async function fakePush(context,request,host) {
  const sink = await (await request.post(origin + '/__test/push/subscribe')).json();
  await context.grantPermissions(['notifications'],{ origin:host });
  await context.addInitScript(subscription => {
    Notification.requestPermission = async () => 'granted';
    const push = {
      toJSON:() => ({ endpoint:subscription.endpoint,keys:subscription.keys }),
      unsubscribe:async () => { localStorage.removeItem('qa-push'); return true; },
    };
    PushManager.prototype.getSubscription = async () => localStorage.getItem('qa-push') === subscription.endpoint ? push : null;
    PushManager.prototype.subscribe = async () => { localStorage.setItem('qa-push',subscription.endpoint); return push; };
  },sink);
  return { id:sink.id,messages:async () => (await request.get(origin + '/__test/push/' + sink.id)).json() };
}

/** Moves keyboard focus with Tab until the target is focused. */
export async function tabTo(page,target,{ max = 40,back = false } = {}) {
  for (let step = 0;step < max;step++) {
    if (await target.evaluate(element => element === document.activeElement).catch(() => false)) return;
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
  }
  await expect(target,'reachable with the Tab key').toBeFocused();
}

/** Messages in the Mailpit inbox for one recipient: [{ subject,text }]. */
export async function mailFor(request,to) {
  const list = await (await request.get(mailpit + '/api/v1/search?query=' + encodeURIComponent('to:' + to))).json();
  return Promise.all(list.messages.map(async mail => {
    const full = await (await request.get(mailpit + '/api/v1/message/' + mail.ID)).json();
    return { subject:full.Subject,text:full.Text };
  }));
}

// Console noise that an expected condition produces.
export const OFFLINE_NOISE = /ERR_INTERNET_DISCONNECTED|ERR_FAILED|ERR_NETWORK_CHANGED|ERR_CONNECTION/;
export const status = code => new RegExp('status of ' + code + '|5xx: ' + code);

export function m2Screenshot(page,info,screen) {
  const folder = resolve(process.env.QA_OUTPUT??'test-results/qa','screenshots',info.project.name);
  mkdirSync(folder,{ recursive:true });
  return page.screenshot({ path:resolve(folder,screen+'.png'),animations:'disabled',fullPage:true });
}

export function healthKey(data) {
  const { session,cookie } = makeSession(data.director);
  const secret = cookie.split('.')[1];
  sqlMany([
    ['set session authorization api_staff'],
    ['select app.begin_request($1,$2)',[session,secret]],
    ['select app.confirm_class_teacher_health_access($1,$2)',[data.classId,data.teacher]],
    ['reset session authorization'],
  ]);
  const key = randomUUID();
  const hex = compose('exec','-T','-u','root','watchdog','node','--input-type=module','-e',`
    import * as pgp from './apps/api/node_modules/openpgp/dist/node/openpgp.mjs';
    import { writeFile,chown } from 'node:fs/promises';
    const { publicKey,privateKey } = await pgp.generateKey({
      type:'rsa',rsaBits:2048,userIDs:[{ name:'Synthetic school key' }],format:'armored',
    });
    const path = '/health-keys/'+process.argv[1]+'.asc';
    await writeFile(path,privateKey,{ mode:0o400,flag:'wx' });
    await chown(path,1000,1000);
    const key = await pgp.readKey({ armoredKey:publicKey });
    console.log(Buffer.from(key.write()).toString('hex'));
  `,key).trim();
  sql("insert into app.health_keys(school_id,key_id,public_key) values($1,$2,decode($3,'hex'))",[data.school,key,hex]);
  return key;
}
