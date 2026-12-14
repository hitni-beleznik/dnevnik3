// M5 review, round 5 — probes against the disclosure rule at 5d782b3 (secondary suppression for pupil cells, 0044.sql).
// test.fail() marks a reproduced bug (see the QA bug log). Helpers are copied from m5-review-r4.spec.mjs.
import { randomUUID } from 'node:crypto';
import { test,expect,sqlMany,sql,one,seedTeacher,origin } from './support/qa.mjs';
import { call,apiSession } from './support/m2.mjs';

const SURNAME = 'Зјапинчић';
const pupils = count => Array.from({ length:count },(_,index) => ['Ученик' + (index+1),SURNAME]);
function person(role,region = null) {
  const user = randomUUID();
  sqlMany([
    ["insert into users(id,first_name,last_name) values($1,'Пример','Облачић')",[user]],
    ['insert into memberships(user_id,role,region_id) values($1,$2,$3)',[user,role,region]],
  ]);
  return user;
}
const account = (role,region = null) => apiSession(person(role,region));
function newRegion(label = 'Р5 ШУ') {
  const id = randomUUID();
  sql('insert into regions(id,name) values($1,$2)',[id,label + ' ' + id.slice(0,8)]);
  return id;
}
const drained = () => expect.poll(() => one('select count(*)::int as n from app.oversight_dirty').n,{ timeout:90000 }).toBe(0);
function ownYear(daysBack) {
  // School years may not overlap, and other specs pick their ranges at random too: try another range on a clash.
  for (let attempt = 0; ; attempt++) {
    const year = randomUUID();
    try {
      sqlMany([
        ['insert into school_years(id,label,starts_on,term2_starts_on,ends_on) values($1,$2,current_date-$3::int,current_date-$3::int+100,current_date-$3::int+200)',
          [year,'Р5 ' + year.slice(0,8),daysBack]],
        ['select app.create_year_partitions($1)',[year]],
      ]);
      return year;
    } catch (error) {
      if (attempt === 5 || !String(error.message).includes('school_years_daterange_excl')) throw error;
      daysBack = offset();
    }
  }
}
/** A school of `count` pupils in `region` whose class belongs to `year`; the first `under` pupils have no marks. */
function schoolInYear(region,year,under,count = 12) {
  const data = seedTeacher({ pupils:pupils(count) });
  sqlMany([
    ['update schools set region_id=$2 where id=$1',[data.school,region]],
    ['update classes set school_year_id=$1 where id=$2',[year,data.classId]],
    ['update enrollments set enrolled_on=(select starts_on from school_years where id=$1) where class_id=$2',[year,data.classId]],
    [`insert into grades(school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
      select $1,$2,e.student_id,$3,$4,$5,4,'oral',y.starts_on+g from enrollments e
      cross join school_years y cross join generate_series(1,4) g
      where e.class_id=$3 and y.id=$1 and e.roll_no>$6`,[year,data.school,data.classId,data.math,data.teacher,under]],
  ]);
  return data;
}
const offset = () => 40000 + Math.floor(Math.random() * 3000) * 210;
const regional = async (request,who,region,year,half = '1') =>
  (await call(request,who,'GET','/oversight/region/' + region + '?year=' + year + '&term=' + half)).body;
const national = async (request,who,year,half = '1') =>
  (await call(request,who,'GET','/oversight/national?year=' + year + '&term=' + half)).body;



/** A shown regional cell: 0 means 0–2 (a structural or true zero), otherwise at least 5 (1–4 is hidden). */
const range = shown => shown === 0 ? [0,2] : [Math.max(5,shown - 2),shown + 2];
/** For each hidden cell, the values 1–4 a reader cannot rule out, given the visible rows and the tile. */
function perCell(visible,hiddenCount,tile) {
  const low = visible.reduce((sum,value) => sum + range(value)[0],0);
  const high = visible.reduce((sum,value) => sum + range(value)[1],0);
  const sets = Array.from({ length:hiddenCount },() => new Set());
  const walk = (prefix) => {
    if (prefix.length === hiddenCount) {
      const sum = prefix.reduce((a,b) => a + b,0);
      if (sum + low <= tile + 2 && sum + high >= tile - 2) prefix.forEach((value,index) => sets[index].add(value));
      return;
    }
    for (const value of [1,2,3,4]) walk([...prefix,value]);
  };
  walk([]);
  return sets.map(set => [...set].sort());
}

test.describe('Disclosure rule, round 5',() => {
  test('R5-D1 two hidden 1–4 cells and no partner: the tile pins both [BUG-111]',async ({ request },info) => {
    // Two schools of 20, four pupils under the minimum each. Both cells are hidden for being 1–4 (20 pupils are
    // published, so it is not the complement rule). The tile is 8, which reads 10, i.e. 8–12. Two cells of 1–4
    // add up to at most 8, so both are exactly 4.
    const year = ownYear(offset());
    const region = newRegion();
    const a = schoolInYear(region,year,4,20), b = schoolInYear(region,year,4,20);
    await drained();
    const body = await regional(request,account('region',region),region,year);
    const row = data => body.schools.find(school => school.id === data.school);
    const shown = [row(a),row(b)].map(r => [r.pupils,r.under_minimum]);
    info.annotations.push({ type:'published',description:JSON.stringify({ rows:shown,tile:body.total.under_minimum }) });
    expect(shown).toEqual([[20,null],[20,null]]);
    const left = body.total.under_minimum === null ? [[1,2,3,4],[1,2,3,4]] : perCell([],2,body.total.under_minimum);
    info.annotations.push({ type:'feasible',description:JSON.stringify(left) });
    for (const cell of left) expect(cell.length,'values of a hidden cell the reader cannot rule out: ' + JSON.stringify(left)).toBeGreaterThan(1);
  });

  test('R5-D2 one row of 5 and two hidden cells of 1: the tile of 5 pins both [BUG-111]',async ({ request },info) => {
    // A school of 12 with 5 under the minimum reads 5 (true 5–7). Two schools of 20 with one under the minimum each
    // are hidden. The tile is 7, which reads 5 (true 3–7). 5 + 1 + 1 = 7 is the only way to reach it.
    const year = ownYear(offset());
    const region = newRegion();
    const shownSchool = schoolInYear(region,year,5,12), a = schoolInYear(region,year,1,20), b = schoolInYear(region,year,1,20);
    await drained();
    const body = await regional(request,account('region',region),region,year);
    const row = data => body.schools.find(school => school.id === data.school);
    const cells = [shownSchool,a,b].map(data => row(data).under_minimum);
    info.annotations.push({ type:'published',description:JSON.stringify({ cells,pupils:[a,b].map(d => row(d).pupils),tile:body.total.under_minimum }) });
    const visible = cells.filter(value => value !== null);
    const hidden = cells.length - visible.length;
    expect(hidden).toBeGreaterThanOrEqual(2);
    const left = body.total.under_minimum === null ? [[1,2,3,4]] : perCell(visible,hidden,body.total.under_minimum);
    info.annotations.push({ type:'feasible',description:JSON.stringify(left) });
    for (const cell of left) expect(cell.length,'values of a hidden cell the reader cannot rule out: ' + JSON.stringify(left)).toBeGreaterThan(1);
  });

  test('R5-D3 two schools of four pupils: the pupils tile pins both [BUG-111]',async ({ request },info) => {
    const year = ownYear(offset());
    const region = newRegion();
    const a = schoolInYear(region,year,0,4), b = schoolInYear(region,year,0,4);
    await drained();
    const body = await regional(request,account('region',region),region,year);
    const row = data => body.schools.find(school => school.id === data.school);
    info.annotations.push({ type:'published',description:JSON.stringify({ rows:[row(a).pupils,row(b).pupils],tile:body.total.pupils }) });
    expect([row(a).pupils,row(b).pupils]).toEqual([null,null]);
    const left = body.total.pupils === null ? [[1,2,3,4],[1,2,3,4]] : perCell([],2,body.total.pupils);
    info.annotations.push({ type:'feasible',description:JSON.stringify(left) });
    for (const cell of left) expect(cell.length,'values of a hidden cell the reader cannot rule out: ' + JSON.stringify(left)).toBeGreaterThan(1);
  });

  test('R5-D4 two hidden Ministry pupil cells cannot be derived from the national tile',async ({ request }) => {
    const year = ownYear(offset());
    const a = newRegion(), b = newRegion();
    schoolInYear(a,year,0,4);
    schoolInYear(b,year,0,4);
    await drained();
    const body = await national(request,account('ministry'),year);
    const cell = region => body.regions.find(row=>row.id===region).metrics.pupils;
    expect([cell(a),cell(b)]).toEqual([null,null]);
    expect(body.total.pupils).toBeNull();
  });

});

import { YEAR } from './support/qa.mjs';
import { office,seedRole,scopeOf } from './support/m3.mjs';

test.describe('Heavy export slot, round 5',() => {
  test('R5-X1 one secretary exporting in a loop does not keep every other school out of its exports [BUG-113]',async ({ request },info) => {
    test.skip(info.project.name !== 'desktop','one measurement');
    test.setTimeout(180000);
    // School A: 600 pupils, 15 subjects (the shape of JSP-E9, smaller). School B: an ordinary small school.
    const a = seedTeacher({ pupils:[] }), b = seedTeacher({ pupils:pupils(3) });
    sqlMany([
      ["set local session_replication_role='replica'"],
      [`insert into classes(school_id,school_year_id,label,grade_level) select $1,$2,'Р5 '||n,5 from generate_series(1,20) n`,[a.school,YEAR]],
      [`insert into subjects(school_id,name,short_name) select $1,'Р5 предмет '||n,'Р5 '||n from generate_series(1,15) n`,[a.school]],
      [`with roster as (select c.id as class,gen_random_uuid() as id,i as roll from classes c cross join generate_series(1,30) i
          where c.school_id=$1 and c.label like 'Р5 %'),
        p as (insert into students(id,school_id,first_name,last_name) select id,$1,'Мина','Узорковић' from roster returning id),
        j as (insert into student_identifiers(student_id,job) select id,upper(left(replace(id::text,'-',''),16)) from p)
        insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no)
        select $1,r.id,r.class,y.starts_on,r.roll from roster r cross join school_years y where y.id=$2`,[a.school,YEAR]],
      [`insert into class_council_sessions(school_id,class_id,term,held_on,status,closed_by,closed_at)
        select $1,c.id,t.term,current_date,'closed',$2,now() from classes c cross join (values ('1'::term_no),('2'::term_no)) t(term)
        where c.school_id=$1 and c.label like 'Р5 %'`,[a.school,a.teacher]],
      [`insert into final_grades(school_id,student_id,class_id,subject_id,term,council_session_id,proposed_value,final_value,proposed_by,confirmed_by,confirmed_at)
        select $1,e.student_id,e.class_id,s.id,c.term,c.id,4,4,$2,$2,now() from enrollments e
        join class_council_sessions c on c.class_id=e.class_id join subjects s on s.school_id=e.school_id and s.name like 'Р5 предмет %'
        where e.school_id=$1`,[a.school,a.teacher]],
    ]);
    const heavy = office(request,seedRole(a.school,'secretary'),scopeOf(a));
    const other = office(request,seedRole(b.school,'secretary'),scopeOf(b));
    const once = await heavy.get('jisp');
    info.annotations.push({ type:'heavy export',description:String(once.status) });
    let stop = false; const loop = { n:0 };
    const hog = (async () => { while (!stop) { await heavy.get('jisp'); loop.n++; } })();
    const seen = {};
    for (let n = 0; n < 30; n++) {
      const r = await other.get('jisp',{ view:'archive' });
      seen[r.status + ':' + (r.body?.error ?? '')] = (seen[r.status + ':' + (r.body?.error ?? '')] ?? 0) + 1;
      await new Promise(resolve => setTimeout(resolve,300));
    }
    stop = true; await hog;
    info.annotations.push({ type:'other school, 30 archive reads',description:JSON.stringify({ seen,heavyExports:loop.n }) });
    const busy = Object.entries(seen).filter(([key]) => key.startsWith('503')).reduce((sum,[,count]) => sum + count,0);
    expect(busy,'archive reads of another school refused while one secretary exports in a loop').toBeLessThanOrEqual(3);
  });
});

import { authenticator,setupLink,staffSignIn,status } from './support/qa.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

test('R5-X2 the JISP screen explains a busy export slot in Serbian',async ({ page,context,guard },info) => {
  guard.allow(status(503));
  const data = seedTeacher();
  sqlMany([["insert into memberships(school_id,user_id,role) values($1,$2,'secretary')",[data.school,data.director]]]);
  const label = 'rv5-slot-' + randomUUID();
  const holder = spawn('docker',['compose','exec','-T','-e','PGAPPNAME=' + label,'pg-primary','psql','-X','-U','postgres','-c',
    `begin; select pg_advisory_xact_lock(hashtextextended('dnevnik3-heavy-export-school:${data.school}',0)); select pg_sleep(60)`],{ stdio:'ignore' });
  try {
    await expect.poll(() => one("select exists(select from pg_stat_activity where application_name=$1 and wait_event='PgSleep') as held",[label]).held).toBe(true);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.director));
    await page.getByRole('button',{ name:'Управа школе',exact:true }).click();
    await page.getByRole('button',{ name:'ЈИСП размена',exact:true }).click();
    await page.getByRole('button',{ name:'Преузми потписану размену',exact:true }).click();
    await expect(page.getByRole('status').filter({ hasText:'Обрада регистра или исправа је у току' })).toBeVisible();
    const dir = resolve(process.env.QA_OUTPUT ?? 'test-results/qa','r5-shots');
    mkdirSync(dir,{ recursive:true });
    await page.screenshot({ path:resolve(dir,'jisp-busy-' + info.project.name + '.png'),fullPage:true });
    info.annotations.push({ type:'statuses',description:JSON.stringify(await page.getByRole('status').allInnerTexts()) });
  } finally {
    one('select pg_cancel_backend(pid) from pg_stat_activity where application_name=$1',[label]);
    holder.kill();
  }
});
