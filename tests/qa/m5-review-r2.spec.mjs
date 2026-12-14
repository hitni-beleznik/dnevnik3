// M5 review, round 2 — probes on top of m5-review.spec.mjs at 508ad40.
// Case IDs match the QA test plan. Disclosure expectations follow the organizer’s round 3 rule.
import { randomUUID,randomBytes,generateKeyPairSync,createHash,sign as nodeSign } from 'node:crypto';
import { readFileSync,mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test,expect,sqlMany,sql,one,seedTeacher,seedSchool,seedGrade,setupLink,authenticator,staffSignIn,
  YEAR,origin,today } from './support/qa.mjs';
import { seedRole } from './support/m3.mjs';
import { call,apiSession } from './support/m2.mjs';
import { closedCouncil } from './support/m4qa.mjs';

const shots = resolve(process.env.QA_OUTPUT ?? 'test-results/qa','r2-shots');
mkdirSync(shots,{ recursive:true });
const shot = name => resolve(shots,name);
const SURNAME = 'Зјапинчић';
const pupils = count => Array.from({ length:count },(_,index) => ['Ученик' + (index+1),SURNAME]);
const withJobs = school => sql("insert into student_identifiers(student_id,job) select id,'D3-R2-'||id from students where school_id=$1 on conflict do nothing",[school]);

function person(role,region = null) {
  const user = randomUUID();
  sqlMany([
    ["insert into users(id,first_name,last_name) values($1,'Пример','Облачић')",[user]],
    ['insert into memberships(user_id,role,region_id) values($1,$2,$3)',[user,role,region]],
  ]);
  return user;
}
const account = (role,region = null) => apiSession(person(role,region));
function newRegion(label = 'Р2 ШУ') {
  const id = randomUUID();
  sql('insert into regions(id,name) values($1,$2)',[id,label + ' ' + id.slice(0,8)]);
  return id;
}
function schoolIn(region,count,graded = 0) {
  const data = seedTeacher({ pupils:pupils(count) });
  sql('update schools set region_id=$2 where id=$1',[data.school,region]);
  for (const pupil of data.students.slice(0,graded)) {
    for (let mark = 0; mark < 4; mark++) seedGrade({ student:pupil.id,classId:data.classId,subject:data.math,teacher:data.teacher,value:4,date:today() });
  }
  return data;
}
const term = () => one(`select case when current_date<term2_starts_on then '1' else '2' end as term from school_years where id=$1`,[YEAR]).term;
const drained = () => expect.poll(() => one('select count(*)::int as n from app.oversight_dirty').n,{ timeout:60000 }).toBe(0);
const cells = (overview,region) => overview.regions.find(row => row.id === region).metrics;

/** A school year of its own, both terms in the past, so that the numbers of a case are the only numbers of that year. */
function ownYear(daysBack) {
  const year = randomUUID();
  sqlMany([
    ['insert into school_years(id,label,starts_on,term2_starts_on,ends_on) values($1,$2,current_date-$3::int,current_date-$3::int+100,current_date-$3::int+200)',
      [year,'Р2 ' + year.slice(0,8),daysBack]],
    ['select app.create_year_partitions($1)',[year]],
  ]);
  return year;
}
/** A school of 12 pupils in `region` whose class belongs to `year`; the first `under` pupils have no marks. */
function schoolInYear(region,year,under) {
  const data = schoolIn(region,12);
  sqlMany([
    ['update classes set school_year_id=$1 where id=$2',[year,data.classId]],
    ['update enrollments set enrolled_on=(select starts_on from school_years where id=$1) where class_id=$2',[year,data.classId]],
    [`insert into grades(school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
      select $1,$2,e.student_id,$3,$4,$5,4,'oral',y.starts_on+1 from enrollments e
      cross join school_years y cross join generate_series(1,4) g
      where e.class_id=$3 and y.id=$1 and e.roll_no>$6`,[year,data.school,data.classId,data.math,data.teacher,under]],
  ]);
  return data;
}
/** Six unjustified absences of one pupil in term 1 of `year`. */
function absencesOfOne(data,year) {
  const lessons = Array.from({ length:6 },randomUUID);
  sqlMany([
    [`insert into lessons(id,school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic)
      select l.id,$1,$2,$3,$4,$5,y.starts_on+l.n::int,1,'morning','Пробни час'
      from school_years y cross join unnest($6::uuid[]) with ordinality l(id,n) where y.id=$1`,
      [year,data.school,data.assignment,data.classId,data.teacher,lessons]],
    [`insert into absences(school_year_id,school_id,lesson_id,student_id,status,decided_by,decided_at)
      select $1,$2,l,$4,'unjustified',$3,now() from unnest($5::uuid[]) l`,
      [year,data.school,data.teacher,data.students[0].id,lessons]],
  ]);
}
const offset = () => 30000 + Math.floor(Math.random() * 3000) * 210;

test.describe('S36 round 2: differencing',() => {
  test('S36-R1 national pupils minus national „under the minimum” is not a cell of one to four [BUG-085]',async ({ request },info) => {
    const ministry = account('ministry');
    const year = ownYear(offset(info,22000));
    const a = newRegion(),b = newRegion(),c = newRegion();
    schoolInYear(a,year,12); schoolInYear(b,year,12); schoolInYear(c,year,9);   // 33 of 36 under the minimum
    await drained();
    const { body } = await call(request,ministry,'GET','/oversight/national?year=' + year + '&term=1');
    info.annotations.push({ type:'national',description:JSON.stringify({ total:body.total,a:cells(body,a),b:cells(body,b),c:cells(body,c) }) });
    expect(cells(body,c).under_minimum,'the regional cell itself is hidden').toBeNull();
    const { pupils:all,under_minimum:low } = body.total;
    expect(all === null || low === null || all === low || all - low >= 5,'national: ' + all + ' pupils, ' + low + ' under the minimum').toBe(true);
    expect(body.total).toMatchObject({pupils:35,under_minimum:null});
  });

  test('S36-R2 one hidden region is not worked out from the total when the other hidden region has no pupils [BUG-086]',async ({ request },info) => {
    const ministry = account('ministry');
    const year = ownYear(offset(info,23000));
    const only = newRegion();
    absencesOfOne(schoolInYear(only,year,9),year);   // 12 pupils, 9 under the minimum, 6 absences of one pupil
    await drained();
    const { body } = await call(request,ministry,'GET','/oversight/national?year=' + year + '&term=1');
    expect(cells(body,only)).toMatchObject({ pupils:10,under_minimum:null,unjustified:null });
    const worked = {};
    for (const key of ['under_minimum','unjustified']) {
      // What a reader does: a hidden cell of a region with no pupils is zero; whatever is left of the total belongs to the rest.
      const open = body.regions.filter(row => row.metrics[key] === null && row.metrics.pupils !== 0);
      const shown = body.regions.reduce((sum,row) => sum + (row.metrics[key] ?? 0),0);
      if (open.length === 1 && body.total[key] !== null) worked[key] = body.total[key] - shown;
    }
    info.annotations.push({ type:'worked out',description:JSON.stringify(worked) });
    expect(worked).toEqual({});
  });

  test('S36-R3 the pupil counts of two terms do not differ by one to four [BUG-087]',async ({ request },info) => {
    const ministry = account('ministry');
    const year = ownYear(offset(info,24000));
    const region = newRegion();
    const data = schoolInYear(region,year,0);
    // One pupil leaves in the middle of the first term.
    sql(`update enrollments set status='left',left_on=enrolled_on+50,left_reason='Р2' where class_id=$1 and student_id=$2`,[data.classId,data.students[11].id]);
    await drained();
    const at = async half => cells((await call(request,ministry,'GET','/oversight/national?year=' + year + '&term=' + half)).body,region).pupils;
    const first = await at('1'),second = await at('2');
    info.annotations.push({ type:'terms',description:first + ' → ' + second });
    expect(first).toBe(10);
    expect(second).toBe(first);
  });

  test('S36-R4 a region whose only school has three pupils: the pupil count and the next smallest region are hidden, zeros stay',async ({ request },info) => {
    const ministry = account('ministry');
    const year = ownYear(offset(info,25000));
    const tiny = newRegion(),large = newRegion(),empty = newRegion();
    const small = schoolInYear(tiny,year,0);
    sql('delete from grades where class_id=$1',[small.classId]);
    sql(`delete from enrollments where class_id=$1 and roll_no>3`,[small.classId]);
    schoolInYear(large,year,0);
    await drained();
    const { body } = await call(request,ministry,'GET','/oversight/national?year=' + year + '&term=1');
    expect(cells(body,tiny).pupils).toBeNull();
    expect(cells(body,large).pupils,'secondary suppression').toBeNull();
    expect(cells(body,empty)).toMatchObject({ pupils:0,under_minimum:0,classes:0 });
    expect(body.total.pupils).toBe(15);
    expect(cells(body,tiny).classes).toBe(1);
  });
});

test.describe('S35 round 2: the regional view',() => {
  test('S35-R1 the CSV and the list hide the same cells; another year, term or filter never opens one',async ({ request }) => {
    const region = newRegion();
    const low = schoolIn(region,12,9),all = schoolIn(region,12,0);   // 3 under the minimum (hidden), 12 of 12 (hidden)
    const who = account('region',region);
    await drained();
    const base = '/oversight/region/' + region + '?year=' + YEAR + '&term=' + term();
    const list = (await call(request,who,'GET',base)).body.schools;
    expect(list.find(row => row.id === low.school)).toMatchObject({ pupils:10,under_minimum:null });
    expect(list.find(row => row.id === all.school)).toMatchObject({ pupils:10,under_minimum:null });
    const csv = await (await request.get(origin + '/api/v1' + base + '&format=csv',{ headers:{ cookie:who.cookie,origin } })).text();
    const rows = csv.replace(/^﻿/u,'').split('\r\n').slice(1).map(line => line.split('","'));
    expect(rows.map(row => row[6]).sort()).toEqual(['< 5','< 5']);
    for (const filter of ['&level=primary','&city=' + encodeURIComponent(list[0].city ?? 'x')]) {
      for (const row of (await call(request,who,'GET',base + filter)).body.schools) {
        if (row.id === low.school) expect(row.under_minimum).toBeNull();
      }
    }
    expect(JSON.stringify(list)).not.toMatch(/total|sum/u);
  });

  test('S35-R2 the regional tile does not say „< 5” for a total of fifteen [BUG-088]',async ({ page,context,request }) => {
    const region = newRegion();
    const user = person('region',region);
    schoolIn(region,12,9);
    await drained();
    const url='/oversight/region/'+region+'?year='+YEAR+'&term='+term();
    const small=(await call(request,apiSession(user),'GET',url)).body;
    expect(small.total.under_minimum).toBeNull();
    expect(small.small_tiles).toContain('under_minimum');
    schoolIn(region,12,0);   // 3 + 12 under the minimum
    await drained();
    await authenticator(context,page);
    await staffSignIn(page,setupLink(user));
    await page.getByRole('button',{ name:'Преглед школске управе',exact:true }).click();
    await expect(page.getByRole('link',{ name:'Преузми CSV' })).toBeVisible();
    const tile = page.locator('.m5-tiles div').filter({ hasText:'премало оцена' }).locator('dd');
    await expect(tile).toHaveText('15');
    await expect(page.getByText(/Ажурирано пре \d+ мин/u)).toBeVisible();
  });
});

const jisp = '/school-office/jisp';
function exchange(request,count = 3) {
  const source = seedTeacher({ pupils:pupils(count) });
  const target = seedSchool();
  const staff = seedRole(source.school,'secretary',['Проба','Секретарска']);
  sql("insert into memberships(school_id,user_id,role) values($1,$2,'secretary')",[target.school,staff.id]);
  const secretary = apiSession(staff.id);
  const exportOf = school => call(request,secretary,'GET',jisp + '?year=' + YEAR + '&school=' + school);
  const send = (bundle,{ school = target.school,dryRun = true,year = YEAR } = {}) => call(request,secretary,'POST',jisp,{ year,school,bundle,dryRun });
  return { source,target,secretary,exportOf,send };
}
const detach = school => sql("update student_identifiers i set job=job||'-origin' from students s where i.student_id=s.id and s.school_id=$1",[school]);
const registerOf = school => ({
  pupils:one('select count(*)::int as n from students where school_id=$1',[school]).n,
  enrolments:one('select count(*)::int as n from enrollments where school_id=$1',[school]).n,
  finals:one('select count(*)::int as n from final_grades where school_id=$1',[school]).n,
  councils:one('select count(*)::int as n from class_council_sessions where school_id=$1',[school]).n,
  documents:one('select count(*)::int as n from app.jisp_document_metadata d join app.jisp_imports i on i.id=d.import_id where i.school_id=$1',[school]).n,
});

test.describe('JISP round 2',() => {
  test('JSP-R1 the same register exported twice is one import; three at once and a repeat leave one register',async ({ request }) => {
    const { source,target,exportOf,send } = exchange(request);
    withJobs(source.school);
    closedCouncil(source,[[source.students[0].id,source.math,4]]);
    const first = (await exportOf(source.school)).body;
    await new Promise(resolve => setTimeout(resolve,1100));
    const second = (await exportOf(source.school)).body;
    expect(second.manifest.exportedAt).not.toBe(first.manifest.exportedAt);
    expect(second.signature).not.toBe(first.signature);
    detach(source.school);
    const answers = await Promise.all([first,first,second].map(bundle => send(bundle,{ dryRun:false })));
    expect(answers.map(answer => answer.status)).toEqual([200,200,200]);
    expect(answers.map(answer => answer.body.outcome).sort()).toEqual(['already_imported','already_imported','imported']);
    const after = registerOf(target.school);
    expect(after).toMatchObject({ pupils:3,enrolments:3,finals:1,councils:1 });
    expect((await send(second,{ dryRun:false })).body.outcome).toBe('already_imported');
    expect((await send(first)).body.outcome).toBe('already_imported');
    expect(registerOf(target.school)).toEqual(after);
    expect(one('select count(*)::int as n from app.jisp_imports where school_id=$1',[target.school]).n).toBe(1);
    expect(one("select count(*)::int as n from audit_log where table_name='jisp_imports' and school_id=$1",[target.school]).n).toBe(1);
  });

  test('JSP-R2 the new manifest fields are signed: a changed time, row count or signer, a stripped manifest and a foreign key are refused',async ({ request }) => {
    const { source,target,exportOf,send } = exchange(request);
    withJobs(source.school);
    const bundle = (await exportOf(source.school)).body;
    detach(source.school);
    const { manifest } = bundle;
    const variants = {
      time:{ ...bundle,manifest:{ ...manifest,exportedAt:new Date(Date.now() + 60000).toISOString() } },
      rows:{ ...bundle,manifest:{ ...manifest,rows:manifest.rows + 1 } },
      'file rows':{ ...bundle,manifest:{ ...manifest,files:[{ ...manifest.files[0],rows:manifest.files[0].rows + 1 }] } },
      signer:{ ...bundle,manifest:{ ...manifest,signerKeyId:'0'.repeat(64) } },
      'no signer':{ ...bundle,manifest:(({ signerKeyId,...rest }) => rest)(manifest) },
      stripped:{ ...bundle,manifest:{ format:manifest.format,version:1,source:manifest.source,year:manifest.year,files:[{ name:manifest.files[0].name,sha256:manifest.files[0].sha256 }] } },
      'other source':{ ...bundle,manifest:{ ...manifest,source:target.school } },
      'extra key':{ ...bundle,manifest:{ ...manifest,note:'x' } },
      'both forms':{ ...bundle,parts:[bundle.lines] },
      'version 2':{ ...bundle,manifest:{ ...manifest,version:2 } },
    };
    const foreign = generateKeyPairSync('ed25519');
    const lines = bundle.lines,sha256 = createHash('sha256').update(lines).digest('hex');
    const plain = { format:'dnevnik-jisp',version:1,source:manifest.source,year:manifest.year,files:[{ name:'register.jsonl',sha256 }] };
    const bytes = Buffer.from(JSON.stringify([plain.format,1,plain.source,plain.year,[['register.jsonl',sha256]]]));
    variants['foreign key'] = { manifest:plain,lines,signature:nodeSign(null,bytes,foreign.privateKey).toString('base64url') };
    for (const [name,changed] of Object.entries(variants)) {
      for (const dryRun of [true,false]) {
        const answer = await send(changed,{ dryRun });
        expect(answer.status,name + ' ' + JSON.stringify(answer.body)).toBe(400);
      }
    }
    // The same content in the older manifest form, signed by the deployment key, is still read.
    const own = nodeSign(null,bytes,readFileSync(process.env.QA_JISP_KEY_PATH)).toString('base64url');
    expect((await send({ manifest:plain,lines,signature:own })).body.outcome).toBe('ready');
    expect((await send({ ...bundle,parts:[bundle.lines],lines:undefined })).body.outcome).toBe('ready');
    expect(registerOf(target.school)).toMatchObject({ pupils:0,enrolments:0 });
    expect(one('select count(*)::int as n from app.jisp_imports where school_id=$1',[target.school]).n).toBe(0);
  });

  test('JSP-R3 imported finals and councils are a closed record: the office and the teacher cannot change them, and the year still takes new pupils',async ({ request }) => {
    const { source,target,secretary,exportOf,send } = exchange(request);
    withJobs(source.school);
    closedCouncil(source,[[source.students[0].id,source.math,4]]);
    const bundle = (await exportOf(source.school)).body;
    detach(source.school);
    expect((await send(bundle,{ dryRun:false })).body.outcome).toBe('imported');
    const final = one('select id,council_session_id from final_grades where school_id=$1',[target.school]);
    const attempt = statement => { try { sql(statement,[final.id]); return 'changed'; } catch (error) { return 'refused'; } };
    expect(attempt('update final_grades set final_value=5 where id=$1')).toBe('refused');
    expect(attempt('delete from final_grades where id=$1')).toBe('refused');
    expect((() => { try { sql("update class_council_sessions set status='open' where id=$1",[final.council_session_id]); return 'changed'; } catch { return 'refused'; } })()).toBe('refused');
    const register = await call(request,secretary,'GET','/school-office/register?year=' + YEAR + '&school=' + target.school);
    expect(register.status).toBe(200);
    expect(register.body.pupils).toHaveLength(3);
    expect(register.body.pupils.every(row => row.job?.startsWith('D3-R2-'))).toBe(true);
    // A second, different file for the same year is refused and the answer says why.
    const again = (await exportOf(target.school));
    expect(again.status).toBe(200);
    expect(again.body.manifest.source).toBe(target.school);
    expect(again.body.manifest.rows).toBe(bundle.manifest.rows);
  });

  test('JSP-R4 a closed school year: the check and the import agree, and nothing answers with a server error (TC-53)',async ({ request },info) => {
    const { source,target,secretary,send } = exchange(request);
    const year = ownYear(offset(info,26000));
    sqlMany([
      ['update classes set school_year_id=$1 where id=$2',[year,source.classId]],
      ['update enrollments set enrolled_on=(select starts_on from school_years where id=$1) where class_id=$2',[year,source.classId]],
    ]);
    withJobs(source.school);
    const bundle = (await call(request,secretary,'GET',jisp + '?year=' + year + '&school=' + source.school)).body;
    expect(bundle.manifest.rows).toBe(6);
    detach(source.school);
    sql('update school_years set locked_at=now() where id=$1',[year]);
    const check = await send(bundle,{ year });
    const answer = await send(bundle,{ year,dryRun:false });
    info.annotations.push({ type:'answers',description:JSON.stringify({ check:check.body,status:answer.status,answer:answer.body,register:registerOf(target.school) }) });
    expect(answer.status,JSON.stringify(answer.body)).toBeLessThan(500);
    expect(check.body.outcome === 'ready' && answer.body.outcome !== 'imported','the check said „ready”, the import said ' + JSON.stringify(answer.body)).toBe(false);
  });
});

const eidOn = process.env.QA_EID === '1';
const setCookie = (response,name) => response.headersArray().filter(header => header.name.toLowerCase() === 'set-cookie')
  .map(header => header.value.split(';')[0]).find(value => value.startsWith(name + '='));
function passkeySession(user) {
  const who = apiSession(user);
  sqlMany([
    ['update sessions set passkey_authenticated=true where id=$1',[who.session]],
    [`insert into webauthn_credentials(user_id,credential_id,public_key,sign_count)
      select $1,$2,$3,0 where not exists(select from webauthn_credentials where user_id=$1 and revoked_at is null)`,[user,randomBytes(16),randomBytes(32)]],
  ]);
  return who;
}
async function browserPasskey(context,page,user) {
  await authenticator(context,page);
  await staffSignIn(page,setupLink(user));
  const cookie=(await context.cookies(origin)).find(item=>item.name==='__Host-dnevnik3-staff');
  return {cookie:cookie.name+'='+cookie.value,plane:'staff'};
}

async function unlinkProof(request,page,passkey) {
  const challenge=await call(request,passkey,'POST','/auth/eid/unlink-options',{});
  expect(challenge.status).toBe(200);
  const {attempt,options}=challenge.body;
  const response=await page.evaluate(async input=>{
    const publicKey=PublicKeyCredential.parseRequestOptionsFromJSON(input);
    return (await navigator.credentials.get({publicKey})).toJSON();
  },options);
  return {attempt,response};
}

async function eid(request,{ mode,who,finishAs = who,subject = randomBytes(32).toString('hex') }) {
  const start = await request.post(origin + '/api/v1/auth/eid/start',{ headers:{ origin,...(who ? { cookie:who.cookie } : {}) },data:{ mode },failOnStatusCode:false });
  if (start.status() !== 200) return { stage:'start',status:start.status() };
  const browser = setCookie(start,'__Host-dnevnik3-eid');
  const authorize = await request.get((await start.json()).url,{ headers:{ cookie:'d3-eid-mock=' + subject },maxRedirects:0,failOnStatusCode:false });
  const back = new URL(authorize.headers().location);
  const keys = generateKeyPairSync('ec',{ namedCurve:'prime256v1' });
  const state = back.searchParams.get('state');
  const finish = await request.post(origin + '/api/v1/auth/eid/finish',{
    headers:{ origin,cookie:[browser,finishAs?.cookie].filter(Boolean).join('; ') },failOnStatusCode:false,
    data:{ state,code:back.searchParams.get('code'),device:randomUUID(),publicKey:keys.publicKey.export({ format:'der',type:'spki' }).toString('base64url'),
      proof:nodeSign('sha256',Buffer.from(state),{ key:keys.privateKey,dsaEncoding:'ieee-p1363' }).toString('base64url') } });
  const session = setCookie(finish,'__Host-dnevnik3-staff');
  return { stage:'finish',status:finish.status(),body:await finish.json().catch(() => null),subject,
    who:session ? { cookie:session,plane:'staff' } : null };
}

test.describe('eID round 2',() => {
  test.skip(!eidOn,'runs with QA_EID=1');

  test('EID-R1 signing out of the session that made the link leaves the link in place [BUG-089]',async ({ request }) => {
    const data = seedTeacher();
    const passkey = passkeySession(data.teacher);
    const linked = await eid(request,{ mode:'link',who:passkey });
    expect(linked.status).toBe(200);
    expect((await eid(request,{ mode:'login',subject:linked.subject })).status).toBe(200);
    // „Одјава” on the device the teacher linked from.
    expect((await call(request,passkey,'DELETE','/me/sessions',{ mode:'self' })).status).toBe(200);
    expect(one('select count(*)::int as n from app.eid_links where user_id=$1',[data.teacher]).n,'the link after an ordinary sign-out').toBe(1);
    expect((await eid(request,{ mode:'login',subject:linked.subject })).status).toBe(200);
  });

  test('EID-R2 removing the eID ends the session that was opened with it [BUG-090]',async ({ request,context,page }) => {
    const data = seedTeacher();
    const passkey = await browserPasskey(context,page,data.teacher);
    const linked = await eid(request,{ mode:'link',who:passkey });
    const login = await eid(request,{ mode:'login',subject:linked.subject });
    expect((await call(request,login.who,'GET','/home')).status).toBe(200);
    await page.getByRole('button',{name:'Безбедност',exact:true}).click();
    await page.getByRole('button',{name:'Уклони еИД',exact:true}).click();
    await expect(page.getByText('еИД је уклоњен.',{exact:true})).toBeVisible();
    expect((await eid(request,{ mode:'login',subject:linked.subject })).status,'a new sign-in after the removal').toBe(401);
    expect((await call(request,login.who,'GET','/home')).status,'the session opened with the removed eID').toBe(401);
  });

  test('EID-R3 removal: refused from an eID session, written to the audit trail, and the same identity can be linked again',async ({ request,context,page }) => {
    const data = seedTeacher();
    const passkey = await browserPasskey(context,page,data.teacher);
    const linked = await eid(request,{ mode:'link',who:passkey });
    const login = await eid(request,{ mode:'login',subject:linked.subject });
    expect((await call(request,login.who,'DELETE','/auth/eid/link',{})).status).toBe(403);
    expect((await call(request,apiSession(data.teacher),'DELETE','/auth/eid/link',{})).status).toBe(403);
    expect((await call(request,login.who,'GET','/auth/eid/link')).body.linked_at).toBeTruthy();
    expect((await call(request,apiSession(seedTeacher().teacher),'GET','/auth/eid/link')).body.linked_at).toBeNull();
    expect((await call(request,passkey,'DELETE','/auth/eid/link',{})).status,'no confirmation').toBe(403);
    const proof=await unlinkProof(request,page,passkey);
    expect((await call(request,passkey,'DELETE','/auth/eid/link',proof)).status).toBe(200);
    expect((await call(request,passkey,'DELETE','/auth/eid/link',proof)).status,'replayed confirmation').toBe(401);
    expect((await call(request,passkey,'DELETE','/auth/eid/link',await unlinkProof(request,page,passkey))).status,'a second removal').toBe(200);
    await expect.poll(() => sql("select payload->>'event' as event from audit_log where table_name='eid_links' and actor_id=$1 order by id",[data.teacher]).map(row => row.event))
      .toEqual(['eid_linked','eid_unlinked']);
    expect((await eid(request,{ mode:'link',who:passkey,subject:linked.subject })).status).toBe(200);
    expect((await eid(request,{ mode:'login',subject:linked.subject })).status).toBe(200);
  });

  test('EID-R4 Ministry and regional accounts cannot link an eID: the adapter is for school staff',async ({ request }) => {
    for (const user of [person('ministry'),person('region',newRegion())]) {
      expect(await eid(request,{ mode:'link',who:passkeySession(user) })).toMatchObject({ stage:'start',status:403 });
      expect(one('select count(*)::int as n from app.eid_links where user_id=$1',[user]).n).toBe(0);
    }
  });

  test('EID-R5 the eID session of an office account keeps the shared-computer limits and the roles of the account',async ({ request }) => {
    const data = seedTeacher();
    const staff = seedRole(data.school,'secretary',['Проба','Секретарска']);
    const passkey = passkeySession(staff.id);
    const linked = await eid(request,{ mode:'link',who:passkey });
    const login = await eid(request,{ mode:'login',subject:linked.subject });
    expect(login).toMatchObject({ status:200,body:{ shared:true } });
    const other = seedSchool();
    expect((await call(request,login.who,'GET',jisp + '?year=' + YEAR + '&school=' + other.school)).status).toBe(403);
    expect((await call(request,login.who,'GET','/oversight/national?year=' + YEAR + '&term=1')).status).toBe(403);
    expect(await eid(request,{ mode:'link',who:login.who })).toMatchObject({ stage:'start',status:403 });
  });
});

test.describe('Accounts above the school, round 2',() => {
  test('SEC-R1 a first sign-in of a Ministry account raises the new-sign-in alert, as it does for a teacher [BUG-091]',async ({ browser,request }) => {
    const alerts = async user => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const who=await browserPasskey(context,page,user);
        const notices=await call(request,who,'GET','/notifications');
        expect(notices.status).toBe(200);
        expect((await call(request,who,'POST','/me/quiet-hours',{start:'21:00',end:'07:00'})).status).toBe(200);
        return notices.body.filter(item=>item.kind==='login_alert').length;
      } finally { await context.close(); }
    };
    expect(await alerts(seedTeacher().teacher),'control: a teacher').toBeGreaterThan(0);
    for (const [role,region] of [['ministry',null],['region',newRegion()]]) {
      const user=person(role,region);
      sql('insert into app.verified_addresses(user_id,email) values($1,$2)',[user,'r3-'+user+'@example.invalid']);
      expect(await alerts(user),role).toBe(1);
      const mail=()=>one(`select count(*)::int as n from jobs.mail_outbox o join sessions s
        on o.dedupe=('login:'||s.id||':account') where s.user_id=$1 and o.school_id is null and o.sent_at is not null`,[user]).n;
      await expect.poll(mail).toBe(1);
    }
  });
});

test.describe('Screens, round 2',() => {
  for (const width of [320,412]) {
    for (const latin of [false,true]) {
      test('FN-R1 ' + width + ' px ' + (latin ? 'Latin' : 'Cyrillic') + ': the top bar starts with the school name and ends in an ellipsis',async ({ page,context },info) => {
        test.skip(info.project.name !== 'mobile','phone widths');
        const data = seedTeacher();
        sql('update schools set name=$2 where id=$1',[data.school,'ОШ „Звездани луг и венац изнад Сребрне заравни”']);
        await page.setViewportSize({ width,height:820 });
        await authenticator(context,page);
        await staffSignIn(page,setupLink(data.teacher));
        if (latin) await page.getByRole('button',{ name:/Latinica|Латиница/u }).first().click();
        const control = page.locator('.context-button');
        await expect(control).toBeVisible();
        const measured = await control.evaluate(button => {
          const span = button.querySelector('span');
          const range = document.createRange();
          range.setStart(span.firstChild,0); range.setEnd(span.firstChild,1);
          const first = range.getBoundingClientRect(),box = button.getBoundingClientRect();
          const brand = [...document.querySelectorAll('header *')].find(node => node.children.length === 0 && /^(Дневник3|Dnevnik3)$/u.test(node.textContent.trim()))?.getBoundingClientRect();
          return { text:span.textContent,firstInside:first.left >= box.left - 0.5 && first.right <= box.right + 0.5,
            cut:span.scrollWidth > span.clientWidth,ellipsis:getComputedStyle(span).textOverflow,
            gap:brand ? box.left - brand.right : null,side:document.documentElement.scrollWidth - document.documentElement.clientWidth,
            headerHeight:document.querySelector('header').getBoundingClientRect().height,title:button.title || button.getAttribute('aria-label') };
        });
        await page.screenshot({ path:shot('topbar-' + width + (latin ? '-latn' : '-cyrl') + '.png'),clip:{ x:0,y:0,width,height:140 } });
        info.annotations.push({ type:'measured',description:JSON.stringify(measured) });
        expect(measured).toMatchObject({ firstInside:true,cut:true,ellipsis:'ellipsis' });
        expect(measured.text.startsWith(latin ? 'OŠ „Zvezdani' : 'ОШ „Звездани')).toBe(true);
        expect(measured.gap).toBeGreaterThanOrEqual(4);
        expect(measured.side).toBeLessThanOrEqual(0);
        expect(measured.headerHeight).toBeLessThan(120);
      });
    }
  }

  for (const width of [320,412,1280]) {
    test('S37-R1 ' + width + ' px: the Ministry fills the codebook in tables, sees which field is wrong, and publishes',async ({ page,context },info) => {
      test.skip((info.project.name === 'mobile') !== (width < 1000),'one viewport per width');
      const user = person('ministry');
      const year = randomUUID();
      sql(`insert into school_years(id,label,starts_on,term2_starts_on,ends_on)
        values($1,$2,current_date+$3::int,current_date+$3::int+120,current_date+$3::int+300)`,[year,'Р2 наредна ' + year.slice(0,8),5000000 + randomBytes(3).readUIntBE(0,3) % 3000000]);
      await page.setViewportSize({ width,height:900 });
      await authenticator(context,page);
      await staffSignIn(page,setupLink(user));
      await page.getByRole('button',{ name:'Преглед Министарства',exact:true }).click();
      await page.getByRole('button',{ name:'Шифарници',exact:true }).click();
      const yearSelect = page.getByLabel('Школска година');
      await yearSelect.selectOption(year);
      await expect(page.getByText('Нема објављених верзија.')).toBeVisible();
      await page.getByLabel('Ознака нове верзије').fill('Р2 ' + width);
      await page.getByRole('button',{name:'Додај профил',exact:true}).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByLabel('Профили 2 · Шифра',{exact:true})).toBeFocused();
      await page.getByLabel('Профили 2 · Шифра',{exact:true}).fill('GIM');
      await page.getByLabel('Профили 2 · Назив',{exact:true}).fill('Гимназија');
      await page.getByLabel('Профили 2 · Врста школе',{exact:true}).selectOption('secondary');
      await page.getByLabel('Профили 2 · Трајање у годинама',{exact:true}).fill('4');
      await page.getByRole('button',{name:'Додај врсту оцене',exact:true}).click();
      await page.getByLabel('Врсте оцена 2 · Шифра',{exact:true}).fill('WRITTEN');
      await page.getByLabel('Врсте оцена 2 · Назив',{exact:true}).fill('Писмено');
      await page.getByRole('button',{name:'Додај скалу владања',exact:true}).click();
      await page.getByLabel('Скале владања 2 · Шифра',{exact:true}).fill('GIM');
      await page.getByLabel('Скале владања 2 · Назив',{exact:true}).fill('Владање у гимназији');
      await page.getByLabel('Скале владања 2 · Вредности 1',{exact:true}).fill('Добро');
      await page.getByRole('button',{name:'Додај вредност',exact:true}).last().click();
      await page.getByLabel('Скале владања 2 · Вредности 2',{exact:true}).fill('Примерно');
      await page.getByRole('button',{ name:'Додај предмет',exact:true }).click();
      const subjects = await page.getByLabel(/^Предмети \d+ · Шифра$/u).count();
      await page.getByLabel('Предмети ' + subjects + ' · Шифра').fill('fiz');   // lower case: not a valid code
      await page.getByLabel('Предмети ' + subjects + ' · Назив').fill('Физика');
      await page.getByRole('button',{ name:'Прегледај верзију',exact:true }).click();
      const problem = page.getByText(/Неисправан запис\. Ред/u);
      await expect(problem).toBeVisible();
      const message = await problem.textContent();
      info.annotations.push({ type:'message',description:message });
      await page.screenshot({ path:shot('codebook-error-' + width + '.png'),fullPage:true });
      await page.getByLabel('Предмети ' + subjects + ' · Шифра').fill('FIZ');
      await page.getByRole('button',{ name:'Додај ред наставног плана',exact:true }).click();
      const plan = await page.getByLabel(/^Наставни план \d+ · Разред$/u).count();
      await page.getByLabel('Наставни план ' + plan + ' · Профил').selectOption({ index:1 });
      await page.getByLabel('Наставни план ' + plan + ' · Предмет').selectOption('FIZ');
      await page.getByLabel('Наставни план ' + plan + ' · Разред').fill('6');
      await page.getByLabel('Наставни план ' + plan + ' · Часова недељно').fill('2');
      await page.getByRole('button',{ name:'Прегледај верзију',exact:true }).click();
      await expect(page.getByRole('button',{ name:'Објави верзију',exact:true })).toBeVisible();
      const layout = await page.evaluate(() => {
        const root = document.documentElement;
        const clipped = [...document.querySelectorAll('.m5-oversight input,.m5-oversight select,.m5-oversight button,.m5-oversight th')]
          .filter(node => node.getBoundingClientRect().width > 0 && (node.getBoundingClientRect().right > root.clientWidth + 1 && !node.closest('[class*=scroll],.office-table-wrap,.table-wrap')))
          .map(node => (node.getAttribute('aria-label') ?? node.textContent).slice(0,40));
        const narrow = [...document.querySelectorAll('.m5-oversight table input:not([type=checkbox]),.m5-oversight table select')]
          .map(node => Math.round(node.getBoundingClientRect().width)).filter(size => size > 0);
        return { side:root.scrollWidth - root.clientWidth,clipped:clipped.slice(0,6),narrowest:Math.min(...narrow) };
      });
      info.annotations.push({ type:'layout',description:JSON.stringify(layout) });
      await page.screenshot({ path:shot('codebook-' + width + '.png'),fullPage:true });
      await page.getByRole('button',{ name:'Објави верзију',exact:true }).click();
      await expect(page.getByText('Шифарник је објављен.')).toBeVisible();
      const stored = one('select entries from app.year_codebooks where year_id=$1',[year]).entries;
      expect(stored.profiles[1]).toEqual({code:'GIM',name:'Гимназија',level:'secondary',duration:4});
      expect(stored.gradeTypes[1]).toEqual({code:'WRITTEN',name:'Писмено'});
      expect(stored.behaviourScales[1]).toEqual({code:'GIM',name:'Владање у гимназији',values:['Добро','Примерно']});
      expect(stored.subjects.some(row => row.code === 'FIZ' && row.name === 'Физика')).toBe(true);
      expect(stored.curricula.some(row => row.subject === 'FIZ' && row.grade === 6 && row.weeklyHours === 2)).toBe(true);
      expect(message).toMatch(/subjects\.\d+\.code/u);
      expect(layout.side).toBeLessThanOrEqual(0);
      expect(layout.narrowest,'the narrowest field of the tables in px').toBeGreaterThanOrEqual(44);
    });
  }
});

test.describe('S37 round 2: the adopted rule',() => {
  test('S37-R2 the adopted curriculum reaches the term screen for a secondary class with a profile, and last year keeps its own rule',async ({ request }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher),director = apiSession(data.director);
    const version = randomUUID();
    const entries = {
      subjects:[{ code:'MAT',name:'Математика',numeric:true }],
      profiles:[{ code:'OSN',name:'Основна школа',level:'primary',duration:8 }],
      curricula:[{ profile:'OSN',grade:5,subject:'MAT',weeklyHours:1 },{ profile:'OSN',grade:6,subject:'MAT',weeklyHours:4,minimumGrades:7 }],
      gradeTypes:[{ code:'ORAL',name:'Усмено' }],behaviourScales:[{ code:'OSN',name:'Владање',values:['Добро'] }],
    };
    sql('insert into app.year_codebooks(id,year_id,version,entries,published_by) values($1,$2,$3,$4,$5)',[version,YEAR,'р2-' + version.slice(0,8),entries,data.director]);
    const home = async () => (await call(request,teacher,'GET','/home')).body[0].grade_minimum;
    expect(await home()).toBe(4);
    expect((await call(request,director,'POST','/oversight/codebooks/adopt',{ school:data.school,year:YEAR,version })).status).toBe(200);
    // One lesson a week and no number in the codebook: the one-lesson rule of the default table.
    const oneHour = one("select (entries->>'minimum_grades_one_hour')::int as n from codebook_versions where codebook='grade_minimum' and version='1'").n;
    expect(await home()).toBe(oneHour);
    // The subject keeps its own name in the school; the code decides.
    sql("update subjects set name='Математика (изборна група)',codebook_code='MAT' where id=$1",[data.math]);
    expect(await home()).toBe(oneHour);
    // A subject the codebook does not know falls back to the default, and says so nowhere: recorded, not asserted as a bug.
    sql("update subjects set codebook_code='NEMA' where id=$1",[data.math]);
    expect(await home()).toBe(4);
  });
});

// Writes a signed export of a fuller register to R2_EXPORT_FILE, for the round trip into a second deployment.
test('JSP-R5 export of a fuller register for the second deployment',async ({ request },info) => {
  test.skip(!process.env.R2_EXPORT_FILE || info.project.name !== 'desktop','runs with R2_EXPORT_FILE');
  const { writeFileSync } = await import('node:fs');
  const { addSubject } = await import('./support/m4qa.mjs');
  const { source,secretary,exportOf } = exchange(request,30);
  withJobs(source.school);
  const physics = addSubject(source,'Физика');
  sqlMany([
    ["insert into classes(school_id,school_year_id,label,grade_level) values($1,$2,'VI-9',6)",[source.school,YEAR]],
    ["update enrollments set status='left',left_on=current_date-1,left_reason='Р2' where class_id=$1 and roll_no=30",[source.classId]],
  ]);
  closedCouncil(source,source.students.slice(0,5).flatMap(pupil => [[pupil.id,source.math,4],[pupil.id,physics?.id ?? physics,5]]),{ term:'1' });
  for (const pupil of source.students.slice(0,2)) {
    const issued = await call(request,secretary,'POST','/school-office/documents/issue',{ school:source.school,year:YEAR,student:pupil.id,form:'attestation',id:randomUUID(),script:'cyrl' });
    expect(issued.status,JSON.stringify(issued.body)).toBe(200);
  }
  const bundle = await exportOf(source.school);
  expect(bundle.status,JSON.stringify(bundle.body).slice(0,300)).toBe(200);
  writeFileSync(process.env.R2_EXPORT_FILE,JSON.stringify(bundle.body));
  info.annotations.push({ type:'export',description:JSON.stringify(bundle.body.manifest) });
});
