// M5 review, round 4 — probes against the disclosure rule as decided on 14.12.2026 (m5-round4-brief.md), at 08909af.
// test.fail() marks a reproduced bug (see the QA bug log). Helpers are copied from m5-review-r3.spec.mjs.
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
function newRegion(label = 'Р4 ШУ') {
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
          [year,'Р4 ' + year.slice(0,8),daysBack]],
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
/** `each` unjustified absences for each of the first `who` pupils, in term 1 of `year`. */
function absences(data,year,who,each) {
  const lessons = Array.from({ length:each },randomUUID);
  sqlMany([
    [`insert into lessons(id,school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic)
      select l.id,$1,$2,$3,$4,$5,y.starts_on+l.n::int,2,'morning','Пробни час'
      from school_years y cross join unnest($6::uuid[]) with ordinality l(id,n) where y.id=$1`,
      [year,data.school,data.assignment,data.classId,data.teacher,lessons]],
    [`insert into absences(school_year_id,school_id,lesson_id,student_id,status,decided_by,decided_at)
      select $1,$2,l,s,'unjustified',$3,now() from unnest($5::uuid[]) l cross join unnest($4::uuid[]) s`,
      [year,data.school,data.teacher,data.students.slice(0,who).map(row => row.id),lessons]],
  ]);
  return lessons;
}
const offset = () => 40000 + Math.floor(Math.random() * 3000) * 210;
const regional = async (request,who,region,year,half = '1') =>
  (await call(request,who,'GET','/oversight/region/' + region + '?year=' + year + '&term=' + half)).body;
const national = async (request,who,year,half = '1') =>
  (await call(request,who,'GET','/oversight/national?year=' + year + '&term=' + half)).body;


/** Every true value a reader cannot rule out for one hidden cell, from the rounded rows and the rounded tile. */
function feasible(rows,tile,hidden = [1,2,3,4]) {
  const range = shown => shown === 0 ? [0,2] : [Math.max(5,shown - 2),shown + 2];   // a shown cell is 0 or at least 5
  const low = rows.reduce((sum,value) => sum + range(value)[0],0);
  const high = rows.reduce((sum,value) => sum + range(value)[1],0);
  return hidden.filter(value => value + low <= tile + 2 && value + high >= tile - 2);
}

test.describe('Disclosure rule, round 4',() => {
  test('R4-D1 a hidden 1–4 cell in a regional row is not pinned by the rounding edges of the rows and the tile [BUG-105]',async ({ request },info) => {
    // Two schools of 12 with 8 pupils under the minimum each (both read 10), one school of 20 with one pupil
    // under the minimum (hidden). The tile is 17, which reads 15: 15 + 2 − (10 − 2) − (10 − 2) = 1.
    const year = ownYear(offset());
    const region = newRegion();
    const a = schoolInYear(region,year,8,12), b = schoolInYear(region,year,8,12), c = schoolInYear(region,year,1,20);
    await drained();
    const body = await regional(request,account('region',region),region,year);
    const row = data => body.schools.find(school => school.id === data.school);
    const shown = [row(a).under_minimum,row(b).under_minimum];
    info.annotations.push({ type:'published',description:JSON.stringify({ rows:shown,hidden:row(c).under_minimum,pupils:row(c).pupils,tile:body.total.under_minimum }) });
    expect(row(c).under_minimum,'the school of 20 with one pupil under the minimum is hidden').toBeNull();
    expect(row(c).pupils,'its pupil count is published, so the reader knows the cell is 1–4, not a small-group complement').toBe(20);
    // With a secondary suppression, allow every plausible nonzero value
    // of that school (12 pupils are published as 10).
    const visible = shown.filter(value => value !== null);
    const partners = shown.includes(null) ? Array.from({length:8},(_,index) => index+5) : [0];
    const left = body.total.under_minimum === null ? [1,2,3,4]
      : [...new Set(partners.flatMap(partner => feasible(visible,body.total.under_minimum-partner)))];
    if (body.total.under_minimum !== null) expect(shown.filter(value => value === null)).toHaveLength(1);
    info.annotations.push({ type:'feasible',description:JSON.stringify(left) });
    expect(left.length,'values of the hidden cell the reader cannot rule out: ' + JSON.stringify(left)).toBeGreaterThan(1);
  });

  test('R4-D2 the complement rule follows the true row total: 9 of 9 hidden, 10 of 10 published, also in the CSV',async ({ request }) => {
    const year = ownYear(offset());
    const region = newRegion();
    const nine = schoolInYear(region,year,9,9), ten = schoolInYear(region,year,10,10), mixed = schoolInYear(region,year,7,10);
    await drained();
    const who = account('region',region);
    const body = await regional(request,who,region,year);
    const row = data => body.schools.find(school => school.id === data.school);
    expect(row(nine)).toMatchObject({ pupils:10,under_minimum:null });
    expect(row(ten)).toMatchObject({ pupils:10,under_minimum:10 });
    expect(row(mixed)).toMatchObject({ pupils:10,under_minimum:5 });
    const csv = await (await request.get(origin + '/api/v1/oversight/region/' + region + '?year=' + year + '&term=1&format=csv&script=latn',{ headers:{ cookie:who.cookie,origin } })).text();
    expect(csv).toContain('"skriveno"');
    expect(csv).not.toContain('< 5');
  });

  test('R4-D3 the regional tile minus the rows shown never gives a hidden school’s absences, for any one hidden school [BUG-093]',async ({ request },info) => {
    // Four schools: one pupil with 7 absences (hidden), and three with 5–6 pupils of one absence each.
    const year = ownYear(offset());
    const region = newRegion();
    const hidden = schoolInYear(region,year,0,12);
    absences(hidden,year,1,7);
    const others = [5,6,6].map(who => { const data = schoolInYear(region,year,0,13); absences(data,year,who,1); return data; });
    await drained();
    const body = await regional(request,account('region',region),region,year);
    const cells = [hidden,...others].map(data => body.schools.find(school => school.id === data.school).unjustified);
    info.annotations.push({ type:'published',description:JSON.stringify({ cells,tile:body.total.unjustified }) });
    expect(cells[0]).toBeNull();
    const nulls = cells.filter(value => value === null).length;
    expect(body.total.unjustified === null || nulls >= 2,'a second cell or the tile is withheld').toBe(true);
    if (body.total.unjustified !== null) {
      const visible = cells.filter(value => value !== null).reduce((sum,value) => sum + value,0);
      expect(body.total.unjustified - visible,'tile minus the rows shown').not.toBe(7);
    }
  });
});

import { acceptedGuardian } from './support/qa.mjs';
import { spawn } from 'node:child_process';

test.describe('Parent reads, round 4',() => {
  test('R4-S1 a guardian switched off on the primary reads nothing more, while the standby is busy [BUG-096]',async ({ request },info) => {
    test.skip(info.project.name !== 'desktop','one measurement');
    test.setTimeout(120000);
    const data = seedTeacher({ pupils:pupils(3) });
    const student = data.students[0].id;
    const { parent } = acceptedGuardian(student);
    const family = apiSession(parent,'parent');
    const read = async () => { const r = await call(request,family,'GET','/children/' + student + '/grades'); return { status:r.status,source:r.headers['x-data-source'] }; };
    await expect.poll(async () => (await read()).status,{ timeout:20000 }).toBe(200);
    // Bigger rows than STB-R1: 100 inserts a second of about 1 kB each.
    const writer = spawn('docker',['compose','exec','-T','pg-primary','psql','-X','-U','postgres','-c',
      `create table if not exists r4_load(x text); do $$ begin for i in 1..3000 loop insert into r4_load values (repeat(md5(i::text),32)); commit; perform pg_sleep(0.01); end loop; end $$`],{ stdio:'ignore' });
    await new Promise(resolve => setTimeout(resolve,1500));
    const before = {};
    for (let n = 0; n < 100; n++) { const { source } = await read(); before[source] = (before[source] ?? 0) + 1; }
    sql('update guardians set access_enabled=false where user_id=$1',[parent]);
    const after = [];
    for (let n = 0; n < 20; n++) after.push(await read());
    writer.kill();
    info.annotations.push({ type:'sources',description:JSON.stringify({ before,after }) });
    expect(after.filter(r => r.status === 200),'reads that still returned the pupil').toEqual([]);
    const served = (before.standby ?? 0) + (before.primary ?? 0);
    expect((before.standby ?? 0) / served,'share from the standby with 1 kB writes').toBeGreaterThanOrEqual(0.95);
  });
});
