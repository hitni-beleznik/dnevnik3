// M5 — region (S35), Ministry (S36), versioned codebooks (S37), the JISP exchange and the eID adapter:
// edge and negative cases. The author's happy paths are in m5.spec.mjs.
// Case IDs match the QA test plan.
import { randomUUID,randomBytes,generateKeyPairSync,createHash,sign as nodeSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test,expect,sqlMany,sql,one,seedTeacher,seedSchool,seedGrade,setupLink,authenticator,staffSignIn,
  YEAR,REGION,origin,today } from './support/qa.mjs';
import { seedRole } from './support/m3.mjs';
import { call,apiSession } from './support/m2.mjs';
import { closedCouncil } from './support/m4qa.mjs';

const SURNAME = 'Зјапинчић';
const pupils = count => Array.from({ length:count },(_,index) => ['Ученик' + (index+1),SURNAME]);
const withJobs = school => sql("insert into student_identifiers(student_id,job) select id,'D3-QA-'||id from students where school_id=$1 on conflict do nothing",[school]);

function account(role,region = null) {
  const user = randomUUID();
  sqlMany([
    ["insert into users(id,first_name,last_name) values($1,'Пример','Облачић')",[user]],
    ['insert into memberships(user_id,role,region_id) values($1,$2,$3)',[user,role,region]],
  ]);
  return apiSession(user);
}

function newRegion(label = 'Проба ШУ') {
  const id = randomUUID();
  sql('insert into regions(id,name) values($1,$2)',[id,label + ' ' + id.slice(0,8)]);
  return id;
}

/** A school of `count` pupils in `region`; the first `graded` pupils have four marks this term (not under the minimum). */
function schoolIn(region,count,graded = 0) {
  const data = seedTeacher({ pupils:pupils(count) });
  sql('update schools set region_id=$2 where id=$1',[data.school,region]);
  for (const pupil of data.students.slice(0,graded)) {
    for (let mark = 0; mark < 4; mark++) seedGrade({ student:pupil.id,classId:data.classId,subject:data.math,teacher:data.teacher,value:4,date:today() });
  }
  return data;
}

const term = () => one(`select case when current_date<term2_starts_on then '1' else '2' end as term from school_years where id=$1`,[YEAR]).term;
const national = async (request,ministry) => {
  // Drain the same worker function deterministically after fixture writes.
  await expect.poll(()=>one('select count(*)::int as n from app.oversight_dirty').n).toBe(0);
  const response=await call(request,ministry,'GET','/oversight/national?year=' + YEAR + '&term=' + term());
  expect(response.status).toBe(200);
  return response.body;
};
const cells = (overview,region) => overview.regions.find(row => row.id === region).metrics;

test.describe('S36 Ministry: disclosure control',() => {
  test('S36-E1 suppresses four with secondary suppression and publishes five where two regions are hidden',async ({ request },info) => {
    const ministry = account('ministry');
    const small = newRegion(),large = newRegion(),empty = newRegion();
    const year=randomUUID();
    sqlMany([
      ["insert into school_years(id,label,starts_on,term2_starts_on,ends_on) values($1,$2,current_date-$3::int,current_date-$3::int+100,current_date-$3::int+200)",
        [year,'Провера приватности '+year,info.project.name==='mobile'?20000:20400]],
      ['select app.create_year_partitions($1)',[year]],
    ]);
    const fixtures=(region,under)=>{
      const data=schoolIn(region,12);
      sqlMany([
        ['update classes set school_year_id=$1 where id=$2',[year,data.classId]],
        ['update enrollments set enrolled_on=(select starts_on from school_years where id=$1) where class_id=$2',[year,data.classId]],
        [`insert into grades(school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
          select $1,$2,e.student_id,$3,$4,$5,4,'oral',y.starts_on+1 from enrollments e
          cross join school_years y cross join generate_series(1,4) g
          where e.class_id=$3 and y.id=$1 and e.roll_no>$6`,[year,data.school,data.classId,data.math,data.teacher,under]],
      ]);
      return data;
    };
    function absences(data,distinct) {
      const lessons=Array.from({length:6},randomUUID);
      sqlMany([
        [`insert into lessons(id,school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic)
          select l.id,$1,$2,$3,$4,$5,y.starts_on+l.n::int,1,'morning','Пробни час'
          from school_years y cross join unnest($6::uuid[]) with ordinality l(id,n) where y.id=$1`,
          [year,data.school,data.assignment,data.classId,data.teacher,lessons]],
        [`insert into absences(school_year_id,school_id,lesson_id,student_id,status,decided_by,decided_at)
          select $1,$2,l.lesson,p.student,'unjustified',$3,now()
          from unnest($4::uuid[]) with ordinality l(lesson,n)
          join unnest($5::uuid[]) with ordinality p(student,n) on p.n=l.n`,
          [year,data.school,data.teacher,lessons,lessons.map((_,index)=>data.students[distinct?index:0].id)]],
      ]);
    }
    absences(fixtures(small,4),false);
    absences(fixtures(large,5),true);

    const fetchNational=async ()=>{
      await expect.poll(()=>one('select count(*)::int as n from app.oversight_dirty').n).toBe(0);
      return (await call(request,ministry,'GET','/oversight/national?year='+year+'&term=1')).body;
    };
    const overview = await fetchNational();
    expect(cells(overview,small)).toMatchObject({ pupils:10,under_minimum:null });
    expect(cells(overview,large)).toMatchObject({ pupils:10,under_minimum:null,unjustified:null }); // secondary suppression
    expect(cells(overview,empty)).toMatchObject({pupils:0,under_minimum:0,unjustified:0,classes:0});
    expect(overview.total.under_minimum).toBeGreaterThanOrEqual(9);
    absences(fixtures(newRegion(),4),false); // second primary suppression releases the other region
    expect(cells(await fetchNational(),large)).toMatchObject({under_minimum:5,unjustified:6});
    const inspector=account('region',small);
    const route='/oversight/region/'+small+'?year='+year+'&term=1';
    expect((await call(request,inspector,'GET',route)).body.schools[0]).toMatchObject({pupils:10,under_minimum:null,classes:1,unjustified:null});
  });

  test('S36-E2 four pupils spread over two schools stay hidden while the national total is published',async ({ request }) => {
    const ministry = account('ministry');
    const region = newRegion();
    schoolIn(region,6,4);
    schoolIn(region,6,4);   // 2 + 2 under the minimum
    const overview = await national(request,ministry);
    expect(cells(overview,region)).toMatchObject({ pupils:10,under_minimum:null });
    expect(overview.total.under_minimum).toBeGreaterThanOrEqual(5);
  });

  test('S36-N1 the pupil count next to „under the minimum” gives the hidden complement away [BUG-074]',async ({ request }) => {
    const ministry = account('ministry');
    const region = newRegion();
    schoolIn(region,12,3);  // 9 under the minimum, 3 with enough marks
    const shown = cells(await national(request,ministry),region);
    // 12 − 9 = 3 pupils: a cell below five recovered by subtraction inside one row.
    const complement = shown.pupils === null || shown.under_minimum === null ? null : shown.pupils - shown.under_minimum;
    expect(complement === null || complement >= 5,'pupils ' + shown.pupils + ', under the minimum ' + shown.under_minimum).toBe(true);
  });

  test('S36-N2 hides a pupil outcome when every pupil is in that outcome [BUG-074]',async ({ request }) => {
    const ministry = account('ministry');
    const region = newRegion();
    schoolIn(region,12,0);
    const shown = cells(await national(request,ministry),region);
    expect(shown).toMatchObject({pupils:10,under_minimum:null});
  });

  test('S36-E3 a region without schools, or with no closed class yet, does not blank the national totals [BUG-075]',async ({ request }) => {
    const ministry = account('ministry');
    newRegion('Празна ШУ');
    const overview = await national(request,ministry);
    // Counts of classes and lessons are not pupil cells, and an empty region is a structural zero.
    expect(overview.total.pupils,'national pupils').not.toBeNull();
    expect(overview.total.classes,'national classes').not.toBeNull();
    expect(overview.total.closed,'national closed classes').not.toBeNull();
  });

  test('S36-E4 the national answer carries region names and numbers only',async ({ request }) => {
    const ministry = account('ministry');
    const region = newRegion();
    const data = schoolIn(region,6);
    withJobs(data.school);
    const text = JSON.stringify(await national(request,ministry));
    const school = one('select name,city from schools where id=$1',[data.school]);
    for (const secret of [SURNAME,'D3-QA-',school.name,data.school,data.classId,data.students[0].id]) expect(text).not.toContain(secret);
    expect(Object.keys(cells(JSON.parse(text),region)).sort()).toEqual(
      ['classes','closed','logged','open_remarks','pending_exams','planned','pupils','under_minimum','unjustified']);
  });
});

test.describe('S35/S36 scoping: who reaches what',() => {
  test('S35-E1 Ministry, a regional office and another regional office never get a pupil name or a JOB from any staff route',async ({ request }) => {
    const data = seedTeacher({ pupils:pupils(6) });
    withJobs(data.school);
    closedCouncil(data,[[data.students[0].id,data.math,4]]);
    const pupil = data.students[0].id;
    const place = 'school=' + data.school + '&year=' + YEAR;
    const routes = [
      '/home','/notifications','/sync/pull','/classes/' + data.classId + '/roster','/classes/' + data.classId + '/report?term=1',
      '/classes/' + data.classId + '/lessons?monday=' + today(),'/classes/' + data.classId + '/tests','/classes/' + data.classId + '/term?term=1',
      '/classes/' + data.classId + '/absence-queue','/students/' + pupil + '/card','/students/' + pupil + '/details','/students/' + pupil + '/messages',
      '/students/photo?student=' + pupil,'/discipline','/council-administration','/change-requests',
      '/school-office','/school-office/staff?' + place,'/school-office/groups?' + place,'/school-office/dashboard?' + place,
      '/school-office/dashboard?' + place + '&metric=grades','/school-office/support?' + place,'/school-office/inspection?' + place,
      '/school-office/register?' + place,'/school-office/register/pupil?' + place + '&student=' + pupil,
      '/school-office/documents?' + place,'/school-office/documents/preview?' + place + '&student=' + pupil + '&form=attestation',
      '/school-office/exams?' + place,'/school-office/audit?' + place,'/school-office/jisp?' + place,'/school-office/jisp?' + place + '&view=archive',
      '/oversight/region/' + REGION + '?year=' + YEAR + '&term=1','/oversight/region/' + REGION + '?year=' + YEAR + '&term=1&format=csv',
      '/oversight/region/' + REGION + '/school/' + data.school + '?year=' + YEAR + '&term=1','/oversight/national?year=' + YEAR + '&term=1',
    ];
    const actors = { ministry:account('ministry'),'own region':account('region',REGION),'other region':account('region',newRegion()) };
    for (const [name,who] of Object.entries(actors)) {
      const reached = [];
      for (const path of routes) {
        const response = await request.fetch(origin + '/api/v1' + path,{ headers:{ cookie:who.cookie,origin },failOnStatusCode:false });
        const text = await response.text();
        expect(response.status(),name + ' ' + path).toBeLessThan(500);
        expect(text,name + ' ' + path).not.toContain(SURNAME);
        expect(text,name + ' ' + path).not.toContain('D3-QA-');
        if (path.endsWith('/messages')) expect(response.status()).toBe(404);
        if (response.status() === 200) reached.push(path.split('?')[0]);
      }
      const scoped = reached;
      if (name === 'other region') expect(scoped.filter(path => path.includes(data.school) || path.includes(data.classId) || path.includes(REGION))).toEqual([]);
      if (name === 'ministry') expect(scoped.filter(path => path.includes('/region/') || path.startsWith('/school-office/') || path.startsWith('/classes/') || path.startsWith('/students/'))).toEqual([]);
    }
  });

  test('S35-E2 another region: the list, the CSV and the school drill-down are refused, also with the own region in the address',async ({ request }) => {
    const own = newRegion(),foreign = newRegion();
    const mine = schoolIn(own,6),theirs = schoolIn(foreign,6);
    const who = account('region',own);
    const period = '?year=' + YEAR + '&term=1';
    expect((await call(request,who,'GET','/oversight/region/' + own + period)).body.schools.map(row => row.id)).toEqual([mine.school]);
    for (const path of ['/oversight/region/' + foreign + period,'/oversight/region/' + foreign + period + '&format=csv',
      '/oversight/region/' + foreign + '/school/' + theirs.school + period,'/oversight/region/' + own + '/school/' + theirs.school + period]) {
      expect((await call(request,who,'GET',path)).status,path).toBe(403);
    }
    // A membership that was switched off stops at once.
    sql('update memberships set active=false where user_id=$1',[who.user]);
    expect((await call(request,who,'GET','/oversight/region/' + own + period)).status).toBe(403);
  });

  test('S35-E3 filters by kind of school and by municipality narrow the list and the CSV alike; a formula in a school name is defused',async ({ request }) => {
    const region = newRegion();
    const first = schoolIn(region,6),second = schoolIn(region,6);
    sqlMany([["update schools set city='Росни луг',level='secondary',name=$2 where id=$1",[second.school,'=HYPERLINK("http://example.invalid";"Школа")']]]);
    const who = account('region',region);
    const base = '/oversight/region/' + region + '?year=' + YEAR + '&term=1';
    const ids = async query => (await call(request,who,'GET',base + query)).body.schools.map(row => row.id);
    expect(await ids('&level=secondary')).toEqual([second.school]);
    expect(await ids('&city=' + encodeURIComponent('Росни луг'))).toEqual([second.school]);
    expect(await ids('&level=primary&city=' + encodeURIComponent('Росни луг'))).toEqual([]);
    expect((await call(request,who,'GET',base + '&level=university')).status).toBe(400);
    const csv = await (await request.fetch(origin + '/api/v1' + base + '&level=secondary&format=csv',{ headers:{ cookie:who.cookie,origin } })).text();
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1].startsWith('"\'=HYPERLINK')).toBe(true);
    expect(csv).not.toContain(first.school);
  });

  test('S35-E4 the CSV opens in a spreadsheet as Serbian text: byte-order mark, Serbian column names, no raw codes [BUG-081]',async ({ request }) => {
    const region = newRegion();
    schoolIn(region,6);
    const who = account('region',region);
    const response = await request.fetch(origin + '/api/v1/oversight/region/' + region + '?year=' + YEAR + '&term=1&format=csv',{ headers:{ cookie:who.cookie,origin } });
    const bytes = await response.body();
    expect(bytes.subarray(0,3).toString('hex'),'byte-order mark').toBe('efbbbf');
    const text = bytes.toString('utf8');
    expect(text).not.toMatch(/under_minimum|pending_exams|open_remarks/);
    expect(text).not.toMatch(/"primary"|"secondary"/);
    const latin=await request.get(response.url()+'&script=latn',{headers:{cookie:who.cookie,origin}});
    expect(await latin.text()).toContain('"Škola","Vrsta škole"');
  });
});

const catalog = (minimum = 2) => ({
  subjects:[{ code:'MAT',name:'Математика',numeric:true }],
  profiles:[{ code:'OSN',name:'Основна школа',level:'primary',duration:8 }],
  curricula:[{ profile:'OSN',grade:5,subject:'MAT',weeklyHours:1,minimumGrades:minimum }],
  gradeTypes:[{ code:'ORAL',name:'Усмено' }],behaviourScales:[{ code:'OSN',name:'Владање',values:['Добро'] }],
});
function futureYear() {
  const id = randomUUID();
  // Far apart from every other fixture year, so date ranges never overlap.
  const offset = 40000 + randomBytes(3).readUIntBE(0,3) % 3000000;
  sql(`insert into school_years(id,label,starts_on,term2_starts_on,ends_on)
    values($1,$2,current_date+$3::int,current_date+$3::int+120,current_date+$3::int+300)`,[id,'Наредна ' + id.slice(0,8),offset]);
  return id;
}

test.describe('S37 versioned codebooks',() => {
  test('S37-E1 only the Ministry publishes, only for a year that has not begun, and a published version is never replaced',async ({ request }) => {
    const data = seedTeacher();
    const ministry = account('ministry');
    const post = (who,body) => call(request,who,'POST','/oversight/codebooks',body);
    const year = futureYear();
    for (const who of [apiSession(data.teacher),apiSession(data.director),apiSession(data.coordinator),seedRole(data.school,'secretary'),account('region',REGION)]) {
      expect((await post(who,{ year,version:'1',entries:catalog() })).status).toBe(403);
    }
    expect((await post(ministry,{ year:YEAR,version:'сада',entries:catalog() })).status).toBe(409);
    const broken = [
      { ...catalog(),subjects:[...catalog().subjects,{ code:'MAT',name:'Друга математика',numeric:true }] },
      { ...catalog(),curricula:[{ ...catalog().curricula[0],profile:'GIM' }] },
      { ...catalog(),curricula:[{ ...catalog().curricula[0],grade:9 }] },
      { ...catalog(),curricula:[{ ...catalog().curricula[0],minimumGrades:0 }] },
      { ...catalog(),extra:[] },
    ];
    for (const entries of broken) expect((await post(ministry,{ year,version:'1',entries })).status).toBe(400);
    const first = await post(ministry,{ year,version:'1',entries:catalog(2) });
    expect(first.status).toBe(200);
    expect((await post(ministry,{ year,version:'1',entries:catalog(3) })).status).toBe(409);
    const second = await post(ministry,{ year,version:'2',entries:catalog(3) });
    expect(second.status).toBe(200);
    const stored = sql('select version,entries from app.year_codebooks where year_id=$1 order by version',[year]);
    expect(stored.map(row => [row.version,row.entries.curricula[0].minimumGrades])).toEqual([['1',2],['2',3]]);
  });

  test('S37-E2 adoption: director or coordinator of that school, a version of that year, not for the running year',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const ministry = account('ministry');
    const year = futureYear(),otherYear = futureYear();
    const version = (await call(request,ministry,'POST','/oversight/codebooks',{ year,version:'1',entries:catalog() })).body.id;
    const adopt = (who,body) => call(request,who,'POST','/oversight/codebooks/adopt',{ school:data.school,year,version,...body });
    const director = apiSession(data.director);
    for (const who of [apiSession(data.teacher),seedRole(data.school,'secretary'),ministry,account('region',REGION),apiSession(other.director)]) {
      expect((await adopt(who,{})).status).toBe(403);
    }
    expect((await adopt(director,{ school:other.school })).status).toBe(403);
    expect((await adopt(director,{ year:otherYear })).status).toBe(409);
    expect((await adopt(director,{ year:YEAR })).status).toBe(409);
    expect((await adopt(director,{ version:randomUUID() })).status).toBe(409);
    expect((await adopt(apiSession(data.coordinator),{})).status).toBe(200);
    expect(sql('select version_id from app.school_codebooks where school_id=$1',[data.school])).toEqual([{ version_id:version }]);
    // Another school of the same region is untouched.
    expect(sql('select version_id from app.school_codebooks where school_id=$1',[other.school])).toEqual([]);
  });

  test('S37-E3 once the adopted year runs, the teacher sees the minimum from the adopted curriculum [BUG-073]',async ({ request,page,context }) => {
    const data = seedTeacher();
    const teacher = apiSession(data.teacher),director=apiSession(data.director);
    const home=async ()=>(await call(request,teacher,'GET','/home')).body[0];
    const warnings=async ()=>(await call(request,director,'GET','/school-office/dashboard?school='+data.school+'&year='+YEAR+'&metric=grades')).body;
    const pupil=data.students[0].id;
    for (let mark=0;mark<2;mark++) seedGrade({student:pupil,classId:data.classId,subject:data.math,teacher:data.teacher,value:4,date:today()});
    expect((await home()).grade_minimum).toBe(4);
    expect((await warnings()).find(row=>row.pupil===pupil)).toMatchObject({required:4,total:expect.anything()});
    const version = randomUUID();
    sqlMany([
      ['update subjects set name=$2,codebook_code=$3 where id=$1',[data.math,'Математика за пети разред','MAT']],
      ['insert into app.year_codebooks(id,year_id,version,entries,published_by) values($1,$2,$3,$4,$5)',[version,YEAR,'проба-' + version.slice(0,8),catalog(2),data.director]],
    ]);
    const adoption=await call(request,director,'POST','/oversight/codebooks/adopt',{school:data.school,year:YEAR,version});
    expect(adoption.status).toBe(200);
    expect((await home()).grade_minimum).toBe(2);
    expect((await warnings()).some(row=>row.pupil===pupil)).toBe(false);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.teacher));
    await page.getByText('Одељење и предмет',{exact:true}).click();
    await page.getByRole('button',{name:'Предлози закључних оцена',exact:true}).click();
    await expect(page.getByText('Најмање 2', {exact:false})).toBeVisible();
  });

  test('S37-E4 before the year begins a school moves to the corrected version the Ministry published [BUG-080]',async ({ request }) => {
    const data = seedTeacher();
    const ministry = account('ministry'),director = apiSession(data.director);
    const year = futureYear();
    const publish = async (version,minimum) => (await call(request,ministry,'POST','/oversight/codebooks',{ year,version,entries:catalog(minimum) })).body.id;
    const first = await publish('1',2),corrected = await publish('1 исправка',3);
    expect((await call(request,director,'POST','/oversight/codebooks/adopt',{ school:data.school,year,version:first })).status).toBe(200);
    expect((await call(request,director,'POST','/oversight/codebooks/adopt',{ school:data.school,year,version:corrected })).status).toBe(200);
    expect(one("select payload from audit_log where table_name='school_codebooks' and school_id=$1 order by id desc limit 1",[data.school]).payload)
      .toMatchObject({previous:first,version:corrected,year});
  });
});

const jisp = '/school-office/jisp';
function detachSourceJobs(school) {
  sql("update student_identifiers i set job=job||'-origin' from students s where i.student_id=s.id and s.school_id=$1",[school]);
}
function exchange(request,count = 3) {
  const source = seedTeacher({ pupils:pupils(count) });
  const target = seedSchool();
  const person = seedRole(source.school,'secretary',['Проба','Секретарска']);
  sql("insert into memberships(school_id,user_id,role) values($1,$2,'secretary')",[target.school,person.id]);
  const secretary = apiSession(person.id);
  const exportOf = school => call(request,secretary,'GET',jisp + '?year=' + YEAR + '&school=' + school);
  const send = (bundle,{ school = target.school,dryRun = true,year = YEAR } = {}) => call(request,secretary,'POST',jisp,{ year,school,bundle,dryRun });
  return { source,target,secretary,exportOf,send };
}

test.describe('JISP exchange',() => {
  test('JSP-E1 a changed manifest, a changed line, another signature and an unknown version are refused before anything is stored',async ({ request }) => {
    const { source,target,exportOf,send } = exchange(request);
    withJobs(source.school);
    const bundle = (await exportOf(source.school)).body;
    const flipped = bundle.signature.replace(/.$/,last => last === 'A' ? 'B' : 'A');
    const forged = [
      [{ ...bundle,manifest:{ ...bundle.manifest,source:randomUUID() } },'jisp_signature'],
      [{ ...bundle,manifest:{ ...bundle.manifest,year:'Друга година' } },'jisp_signature'],
      [{ ...bundle,manifest:{ ...bundle.manifest,files:[{ name:'register.jsonl',sha256:'0'.repeat(64) }] } },'jisp_signature'],
      [{ ...bundle,lines:bundle.lines.replace(SURNAME,'Другић') },'jisp_signature'],
      [{ ...bundle,lines:bundle.lines + '\n' },'jisp_signature'],
      [{ ...bundle,signature:flipped },'jisp_signature'],
      [{ ...bundle,manifest:{ ...bundle.manifest,version:2 } },'jisp_version'],
      [{ ...bundle,manifest:{ ...bundle.manifest,version:0 } },'jisp_version'],
    ];
    for (const [changed,error] of forged) {
      for (const dryRun of [true,false]) {
        const result = await send(changed,{ dryRun });
        expect([result.status,result.body.error]).toEqual([400,error]);
      }
    }
    for (const malformed of [{ ...bundle,manifest:{ ...bundle.manifest,version:'1' } },{ ...bundle,manifest:{ ...bundle.manifest,extra:1 } },
      { ...bundle,signature:'' },{ manifest:bundle.manifest,lines:bundle.lines }]) {
      expect((await send(malformed,{ dryRun:false })).status).toBe(400);
    }
    expect(one('select count(*)::int as n from app.jisp_imports where school_id=$1',[target.school]).n).toBe(0);
  });

  test('JSP-E2 dry run writes nothing; the import is stored once; a repeat and a second file do not change it; other years and schools are told apart',async ({ request }) => {
    const { source,target,exportOf,send } = exchange(request);
    withJobs(source.school);
    const bundle = (await exportOf(source.school)).body;
    const stored = () => one('select count(*)::int as n from app.jisp_imports where school_id=$1',[target.school]).n;
    expect((await send(bundle,{ school:source.school })).body.outcome).toBe('target_not_empty');
    expect((await send(bundle)).body).toMatchObject({outcome:'invalid_rows',errors:expect.arrayContaining([{row:1,code:'job_in_use'}])});
    detachSourceJobs(source.school);
    expect((await send(bundle)).body).toMatchObject({ outcome:'ready',count:6,errors:[] });
    expect(stored()).toBe(0);
    const elsewhere = randomUUID();
    sql(`insert into school_years(id,label,starts_on,term2_starts_on,ends_on) values($1,$2,current_date+$3::int,current_date+$3::int+120,current_date+$3::int+300)`,
      [elsewhere,'Друга ' + elsewhere.slice(0,8),4000000 + randomBytes(3).readUIntBE(0,3) % 3000000]);
    expect((await send(bundle,{ year:elsewhere })).body.outcome).toBe('year_mismatch');
    const results = await Promise.all([send(bundle,{ dryRun:false }),send(bundle,{ dryRun:false }),send(bundle,{ dryRun:false })]);
    expect(results.map(result => result.body.outcome).sort()).toEqual(['already_imported','already_imported','imported']);
    expect(stored()).toBe(1);
    // A later export of the source (one more pupil) is a different file: it does not replace the stored one.
    const extra = seedTeacher({ pupils:[['Накнадни',SURNAME]],place:source });
    withJobs(source.school);
    const later = (await exportOf(source.school)).body;
    expect(later.manifest.files[0].sha256).not.toBe(bundle.manifest.files[0].sha256);
    expect((await send(later,{ dryRun:false })).body.outcome).toBe('target_not_empty');
    expect(stored()).toBe(1);
    expect(extra.students).toHaveLength(1);
  });

  test('JSP-E8 a signed dry run returns numbered validation errors without writing',async ({ request })=>{
    const {source,target,send}=exchange(request);
    const pupil=randomUUID(),document=randomUUID();
    const [first,second,third]=sql('select starts_on::text,(starts_on+1)::text as later,(starts_on+2)::text as last from school_years where id=$1',[YEAR])
      .flatMap(row=>[row.starts_on,row.later,row.last]);
    const enrolment={type:'enrolment',pupil,class:'V-1',grade:5,from:first,to:third,roll:1,status:'left',reason:'new'};
    const pupilRow={type:'pupil',id:pupil,firstName:'Мина',lastName:'Узорковић',job:'QA'+pupil.slice(0,14)};
    const rows=[pupilRow,pupilRow,enrolment,{...enrolment,from:second},
      {type:'final',pupil,class:'V-2',subject:'Математика',term:'1',value:4,description:null,confirmedAt:new Date().toISOString()},
      {type:'document',pupil,id:document,form:'attestation',serial:'1',issuedAt:new Date().toISOString(),
        status:'issued',duplicateOf:randomUUID(),cancels:null},{}];
    const lines=rows.map(row=>JSON.stringify(row)+'\n').join('');
    const sha256=createHash('sha256').update(lines).digest('hex');
    const year=one('select label from school_years where id=$1',[YEAR]).label;
    const manifest={format:'dnevnik-jisp',version:1,source:source.school,year,files:[{name:'register.jsonl',sha256}]};
    const bytes=Buffer.from(JSON.stringify([manifest.format,1,source.school,year,[['register.jsonl',sha256]]]));
    const signature=nodeSign(null,bytes,readFileSync(process.env.QA_JISP_KEY_PATH)).toString('base64url');
    expect((await send({manifest,signature,lines})).body).toMatchObject({outcome:'invalid_rows',count:7,
      errors:expect.arrayContaining([{row:2,code:'duplicate_pupil'},{row:4,code:'invalid_enrolment_period'},
        {row:5,code:'missing_reference'},{row:6,code:'missing_reference'},{row:7,code:'invalid_row'}])});
    expect(one('select count(*)::int as n from students where school_id=$1',[target.school]).n).toBe(0);
  });

  test('JSP-E3 only the secretary of that school exports, imports and reads the stored file',async ({ request }) => {
    const { source,target,exportOf,send } = exchange(request);
    withJobs(source.school);
    const bundle = (await exportOf(source.school)).body;
    detachSourceJobs(source.school);
    expect((await send(bundle,{ dryRun:false })).body.outcome).toBe('imported');
    const stranger = seedRole(seedSchool().school,'secretary');
    const others = [apiSession(source.teacher),apiSession(source.director),apiSession(source.coordinator),stranger,account('region',REGION),account('ministry')];
    for (const who of others) {
      for (const school of [source.school,target.school]) {
        const place = '?year=' + YEAR + '&school=' + school;
        expect((await call(request,who,'GET',jisp + place)).status).toBe(403);
        expect((await call(request,who,'GET',jisp + place + '&view=archive')).status).toBe(403);
        expect((await call(request,who,'POST',jisp,{ year:YEAR,school,bundle,dryRun:false })).status).toBe(403);
      }
    }
    expect([401,404]).toContain((await call(request,apiSession(source.teacher,'parent'),'GET',jisp + '?year=' + YEAR + '&school=' + source.school)).status);
  });

  test('JSP-E4 after the import the empty school has the register: pupils with their JOB, enrolments and finals [BUG-076]',async ({ request }) => {
    const { source,target,secretary,exportOf,send } = exchange(request);
    withJobs(source.school);
    closedCouncil(source,[[source.students[0].id,source.math,4]]);
    const bundle = (await exportOf(source.school)).body;
    detachSourceJobs(source.school);
    expect((await send(bundle,{ dryRun:false })).body.outcome).toBe('imported');
    const register = await call(request,secretary,'GET','/school-office/register?year=' + YEAR + '&school=' + target.school);
    expect(register.body.pupils).toHaveLength(3);
    const sourcePupils=bundle.lines.trimEnd().split('\n').map(JSON.parse).filter(row=>row.type==='pupil');
    for (const pupil of sourcePupils) expect(register.body.pupils).toContainEqual(expect.objectContaining(
      {job:pupil.job,first_name:pupil.firstName,last_name:pupil.lastName}));
    expect(sql(`select f.term,f.final_value,s.name,c.status,c.jisp_import_id is not null as imported
      from final_grades f join subjects s on s.id=f.subject_id join class_council_sessions c on c.id=f.council_session_id
      where f.school_id=$1`,[target.school])).toEqual([{term:'2',final_value:4,name:'Математика',status:'closed',imported:true}]);
    expect(one('select count(*)::int as n from enrollments where school_id=$1',[target.school]).n).toBe(3);
  });

  test('JSP-E5 a school that imported a file and then enrolled a pupil exports that pupil too [BUG-077]',async ({ request }) => {
    const { source,target,exportOf,send } = exchange(request);
    withJobs(source.school);
    const bundle=(await exportOf(source.school)).body;
    detachSourceJobs(source.school);
    expect((await send(bundle,{ dryRun:false })).body.outcome).toBe('imported');
    seedTeacher({ pupils:[['Жива','Накнадновић']],place:target });
    withJobs(target.school);
    const again = await exportOf(target.school);
    expect(again.status).toBe(200);
    expect(again.body.lines).toContain('Накнадновић');
  });

  test('JSP-E6 one pupil without a JOB: the answer says which pupil holds the export back [BUG-078]',async ({ request }) => {
    const { source,exportOf } = exchange(request);
    withJobs(source.school);
    sql('delete from student_identifiers where student_id=$1',[source.students[1].id]);
    const refused = await exportOf(source.school);
    expect(refused.status).toBe(409);
    expect(refused.body.pupils).toEqual([expect.objectContaining({id:source.students[1].id,roll:2})]);
  });

  test('JSP-E7 downloading every pupil of the school with the JOB leaves a trace in the audit trail [BUG-079]',async ({ request }) => {
    const { source,secretary,exportOf } = exchange(request);
    withJobs(source.school);
    expect((await exportOf(source.school)).status).toBe(200);
    const {payload}=one("select payload from audit_log where actor_id=$1 and table_name='jisp_exports'",[secretary.user]);
    expect(payload).toEqual({year:YEAR,rows:6,sha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
  });
});

const eidOn = process.env.QA_EID === '1';
const setCookie = (response,name) => response.headersArray().filter(header => header.name.toLowerCase() === 'set-cookie')
  .map(header => header.value.split(';')[0]).find(value => value.startsWith(name + '='));
/** A staff session that was opened with a passkey (the database state a passkey sign-in leaves). */
function passkeySession(user) {
  const who = apiSession(user);
  sqlMany([
    ['update sessions set passkey_authenticated=true where id=$1',[who.session]],
    [`insert into webauthn_credentials(user_id,credential_id,public_key,sign_count)
      select $1,$2,$3,0 where not exists(select from webauthn_credentials where user_id=$1 and revoked_at is null)`,[user,randomBytes(16),randomBytes(32)]],
  ]);
  return who;
}
/** One pass through the adapter against the test identity provider. `subject` is the person at the provider. */
async function eid(request,{ mode,who,finishAs = who,subject = randomBytes(32).toString('hex') }) {
  const start = await request.post(origin + '/api/v1/auth/eid/start',{ headers:{ origin,...(who ? { cookie:who.cookie } : {}) },data:{ mode },failOnStatusCode:false });
  if (start.status() !== 200) return { stage:'start',status:start.status() };
  const browser = setCookie(start,'__Host-dnevnik3-eid');
  const authorize = await request.get((await start.json()).url,{ headers:{ cookie:'d3-eid-mock=' + subject },maxRedirects:0,failOnStatusCode:false });
  const back = new URL(authorize.headers().location);
  const keys = generateKeyPairSync('ec',{ namedCurve:'prime256v1' });
  const state = back.searchParams.get('state');
  const send = (cookies = [browser,finishAs?.cookie]) => request.post(origin + '/api/v1/auth/eid/finish',{
    headers:{ origin,cookie:cookies.filter(Boolean).join('; ') },failOnStatusCode:false,
    data:{ state,code:back.searchParams.get('code'),device:randomUUID(),publicKey:keys.publicKey.export({ format:'der',type:'spki' }).toString('base64url'),
      proof:nodeSign('sha256',Buffer.from(state),{ key:keys.privateKey,dsaEncoding:'ieee-p1363' }).toString('base64url') } });
  const finish = await send();
  const session = setCookie(finish,'__Host-dnevnik3-staff');
  return { stage:'finish',status:finish.status(),body:await finish.json().catch(() => null),subject,send,
    who:session ? { cookie:session,plane:'staff' } : null };
}

test.describe('eID adapter (test identity provider)',() => {
  test.skip(!eidOn,'runs with QA_EID=1');

  test('EID-E1 linking needs the own passkey session; a taken identity, a second identity and a borrowed flow are refused',async ({ request }) => {
    const first = seedTeacher(),second = seedTeacher();
    const one1 = passkeySession(first.teacher),two = passkeySession(second.teacher);
    expect(await eid(request,{ mode:'link',who:apiSession(first.teacher) })).toMatchObject({ stage:'start',status:403 });
    expect((await eid(request,{ mode:'link' })).status).toBe(401);
    const linked = await eid(request,{ mode:'link',who:one1 });
    expect(linked).toMatchObject({ status:200,body:{ linked:true } });
    expect((await linked.send()).status(),'the same answer of the provider a second time').toBe(401);
    expect((await eid(request,{ mode:'link',who:one1,subject:linked.subject })).status,'the same person again').toBe(200);
    expect((await eid(request,{ mode:'link',who:one1 })).status,'another person on the same account').toBe(409);
    expect((await eid(request,{ mode:'link',who:two,subject:linked.subject })).status,'the same person on another account').toBe(409);
    expect((await eid(request,{ mode:'link',who:one1,finishAs:two })).status,'started by one account, finished by another').toBe(401);
    expect(sql('select user_id from app.eid_links where user_id=any($1::uuid[])',[[first.teacher,second.teacher]])).toEqual([{ user_id:first.teacher }]);
    expect(one("select count(*)::int as n from audit_log where table_name='eid_links' and actor_id=$1",[first.teacher]).n).toBe(1);
    // One alert for the link itself (the mail row loses its recipient once sent, so the notice is counted).
    expect(one("select count(*)::int as n from notifications where user_id=$1 and dedupe_key like 'eid-link:%'",[first.teacher]).n).toBe(1);
  });

  test('EID-E2 sign-in: unknown person refused; a linked person gets a two-hour shared session with the roles of the account and nothing more',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const linked = await eid(request,{ mode:'link',who:passkeySession(data.teacher) });
    expect((await eid(request,{ mode:'login' })).status).toBe(401);
    const login = await eid(request,{ mode:'login',subject:linked.subject });
    expect(login).toMatchObject({ status:200,body:{ user:data.teacher,shared:true } });
    expect((await login.send()).status(),'replay').toBe(401);
    const row = one(`select shared,passkey_authenticated,extract(epoch from expires_at-created_at)::int as life from sessions where id=$1`,[login.body.session]);
    expect(row).toMatchObject({ shared:true,passkey_authenticated:false });
    expect(row.life).toBeLessThanOrEqual(7200);
    expect((await call(request,login.who,'GET','/home')).status).toBe(200);
    expect((await call(request,login.who,'GET','/classes/' + other.classId + '/roster')).status).toBe(404);
    expect((await call(request,login.who,'GET','/school-office/staff?school=' + data.school + '&year=' + YEAR)).status).toBe(403);
    // The eID session is not a passkey session: it cannot link, and cannot prepare the emergency sign-in.
    expect(await eid(request,{ mode:'link',who:login.who })).toMatchObject({ stage:'start',status:403 });
    expect((await call(request,login.who,'POST','/me/totp/setup',{})).status).toBeGreaterThanOrEqual(400);
    expect(one("select count(*)::int as n from login_events where user_id=$1 and method='eid' and status='success'",[data.teacher]).n).toBe(1);
    expect(one("select count(*)::int as n from notifications where user_id=$1 and dedupe_key like 'login:%'",[data.teacher]).n).toBeGreaterThan(0);
  });

  test('EID-E3 the link stops working when the membership is switched off and after „Нисам ја”',async ({ request }) => {
    const data = seedTeacher();
    const passkey = passkeySession(data.teacher);
    const linked = await eid(request,{ mode:'link',who:passkey });
    const signIn = async () => (await eid(request,{ mode:'login',subject:linked.subject })).status;
    expect(await signIn()).toBe(200);
    expect(await signIn()).toBe(200);
    expect(one("select count(distinct device_id)::int as n from login_events where user_id=$1 and method='eid'",[data.teacher]).n).toBe(1);
    expect(one("select count(*)::int as n from sessions where user_id=$1 and shared and revoked_at is null",[data.teacher]).n).toBe(1);
    sql('update memberships set active=false where user_id=$1',[data.teacher]);
    expect(await signIn()).toBe(401);
    expect(one("select count(*)::int as n from login_events where user_id is null and method='eid' and status='failure'").n).toBeGreaterThan(0);
    sql('update memberships set active=true where user_id=$1',[data.teacher]);
    expect(await signIn()).toBe(200);
    expect((await call(request,passkey,'POST','/me/security-incident',{})).status).toBe(200);
    expect(await signIn()).toBe(401);
    expect(one('select count(*)::int as n from sessions where user_id=$1 and revoked_at is null',[data.teacher]).n).toBe(0);
  });

  test('EID-E4 the test identity provider answers on one address only, and the adapter takes no identity from the caller',async ({ request }) => {
    for (const path of ['/__test/eid/token','/__test/eid','/__test/eid/authorize/x']) {
      expect((await request.post(origin + path,{ failOnStatusCode:false })).status(),path).toBe(404);
    }
    expect((await request.get(origin + '/__test/eid/authorize',{ failOnStatusCode:false,maxRedirects:0 })).status()).toBe(400);
    const data = seedTeacher();
    const linked = await eid(request,{ mode:'link',who:passkeySession(data.teacher) });
    const start = await request.post(origin + '/api/v1/auth/eid/start',{ headers:{ origin },data:{ mode:'login',subject:linked.subject },failOnStatusCode:false });
    expect(start.status()).toBe(400);
    const headers = { origin,'x-ssl-client-s-dn':'CN=' + linked.subject,'x-forwarded-client-cert':linked.subject };
    expect((await request.post(origin + '/api/v1/auth/eid/finish',{ headers,data:{},failOnStatusCode:false })).status()).toBe(400);
  });

  test('EID-E5 the alert says that an eID was linked, and the account shows the link [BUG-082]',async ({ request }) => {
    const data = seedTeacher();
    const passkey = passkeySession(data.teacher);
    await eid(request,{ mode:'link',who:passkey });
    const kinds = sql("select kind from notifications where user_id=$1 and dedupe_key like 'eid-link:%'",[data.teacher]).map(row => row.kind);
    expect(kinds).toHaveLength(1);
    expect(kinds).toEqual(['eid_linked']);
    const path='/auth/eid/link';
    const linkedAt=(await call(request,passkey,'GET',path)).body.linked_at;
    expect(linkedAt).toBeTruthy();
    const next=passkeySession(data.teacher);
    expect((await call(request,next,'DELETE','/me/sessions',{mode:'one',id:passkey.session})).status).toBe(200);
    expect((await call(request,next,'GET',path)).body.linked_at).toBe(linkedAt);
    // Round 3 reserves removal for a fresh passkey confirmation (EID-R2/R3).
    expect((await call(request,next,'DELETE',path)).status).toBe(403);
    expect((await call(request,next,'GET',path)).body.linked_at).toBe(linkedAt);
  });
});

test.describe('Field notes',() => {
  for (const width of [320,412]) {
    test('FN-E1 ' + width + ' px: the top bar shows the beginning of the school name, ending in an ellipsis [BUG-083]',async ({ page,context }) => {
      const data = seedTeacher();
      sql('update schools set name=$2 where id=$1',[data.school,'ОШ „Звездани луг и венац изнад Сребрне заравни”']);
      await page.setViewportSize({ width,height:820 });
      await authenticator(context,page);
      await staffSignIn(page,setupLink(data.teacher));
      const control = page.getByRole('button',{ name:'Школа, година и одељење' });
      await expect(control).toBeVisible();
      const measured = await control.evaluate(button => {
        const range = document.createRange();
        const name=button.querySelector('span').firstChild;
        range.setStart(name,0);
        range.setEnd(name,1);
        const first = range.getBoundingClientRect(),box = button.getBoundingClientRect();
        const brand = [...document.querySelectorAll('header *')].find(node => node.children.length === 0 && node.textContent.trim() === 'Дневник3')?.getBoundingClientRect();
        return { firstLetterInside:first.left >= box.left - 0.5 && first.right <= box.right + 0.5,clearOfBrand:!brand || box.left >= brand.right };
      });
      expect(measured).toEqual({ firstLetterInside:true,clearOfBrand:true });
    });
  }
});

test('JSP-E9 a 1,500-pupil school with 15 subjects exports one signed manifest and class parts',async ({request})=>{
  test.setTimeout(150000);
  const {source,exportOf}=exchange(request,[]);
  sqlMany([
    ["set local session_replication_role='replica'"],
    [`insert into classes(school_id,school_year_id,label,grade_level)
      select $1,$2,'ЈИСП '||n,5 from generate_series(1,50) n`,[source.school,YEAR]],
    [`insert into subjects(school_id,name,short_name)
      select $1,'Предмет за размену '||n,'Пр '||n from generate_series(1,15) n`,[source.school]],
    [`with roster as (
        select c.id as class,gen_random_uuid() as id,i as roll from classes c cross join generate_series(1,30) i
        where c.school_id=$1 and c.label like 'ЈИСП %'
      ), pupils as (
        insert into students(id,school_id,first_name,last_name)
        select id,$1,'Мина','Узорковић' from roster returning id
      ), identifiers as (
        insert into student_identifiers(student_id,job)
        select id,upper(left(replace(id::text,'-',''),16)) from pupils
      )
      insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no)
      select $1,r.id,r.class,y.starts_on,r.roll from roster r cross join school_years y where y.id=$2`,
      [source.school,YEAR]],
    [`insert into class_council_sessions(school_id,class_id,term,held_on,status,closed_by,closed_at)
      select $1,c.id,t.term,current_date,'closed',$2,now()
      from classes c cross join (values ('1'::term_no),('2'::term_no)) t(term)
      where c.school_id=$1 and c.label like 'ЈИСП %'`,[source.school,source.teacher]],
    [`insert into final_grades(school_id,student_id,class_id,subject_id,term,council_session_id,
        proposed_value,final_value,proposed_by,confirmed_by,confirmed_at)
      select $1,e.student_id,e.class_id,s.id,c.term,c.id,4,4,$2,$2,now()
      from enrollments e join class_council_sessions c on c.class_id=e.class_id
      join subjects s on s.school_id=e.school_id and s.name like 'Предмет за размену %' where e.school_id=$1`,
      [source.school,source.teacher]],
  ]);
  const result=await exportOf(source.school);
  expect(result.status).toBe(200);
  expect(result.body.manifest).toMatchObject({source:source.school,rows:48001,signerKeyId:expect.stringMatching(/^[a-f0-9]{64}$/),
    exportedAt:expect.any(String)});
  expect(result.body.parts).toHaveLength(51); // The empty fixture class also has its own record.
  expect(result.body.manifest.files).toHaveLength(51);
  expect(Buffer.byteLength(JSON.stringify(result.body))).toBeGreaterThan(8*1024*1024);
  for (const [index,part] of result.body.parts.entries()) {
    const rows=part.trimEnd().split('\n').map(JSON.parse);
    expect(new Set(rows.flatMap(row=>row.class?[row.class]:[])).size).toBe(1);
    expect(result.body.manifest.files[index].rows).toBe(rows.length);
  }
});
