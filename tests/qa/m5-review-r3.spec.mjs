// M5 review, round 3 — probes against the organizer's disclosure rule (m5-round3-brief.md) and the
// incremental oversight rollup, at 2bf0933. test.fail() marks a reproduced bug (see the QA bug log).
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
function newRegion(label = 'Р3 ШУ') {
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
          [year,'Р3 ' + year.slice(0,8),daysBack]],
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

test.describe('Disclosure rule, round 3',() => {
  test('S35-R3 the hidden absences of one school are not the regional tile minus the rows shown [BUG-093]',async ({ request },info) => {
    const region = newRegion();
    const year = ownYear(offset());
    const hidden = schoolInYear(region,year,0);
    absences(hidden,year,1,6);                                    // 6 absences of one pupil: hidden in the row
    for (let n = 0; n < 2; n++) absences(schoolInYear(region,year,0),year,6,1);   // 6 pupils, one absence each: shown
    await drained();
    const body = await regional(request,account('region',region),region,year);
    const row = body.schools.find(item => item.id === hidden.school);
    expect(row.unjustified,'the row itself is hidden').toBeNull();
    const shown = body.schools.filter(item => item.id !== hidden.school).map(item => item.unjustified);
    info.annotations.push({ type:'tile and rows',description:JSON.stringify({ tile:body.total.unjustified,shown }) });
    const worked = body.total.unjustified === null || shown.includes(null) ? null
      : body.total.unjustified - shown.reduce((sum,value) => sum + value,0);
    expect(worked,'worked out for the hidden school').toBeNull();
  });

  test('S35-R6 a school of 300 publishes 300 pupils without enough marks at the start of term [BUG-095]',async ({ request }) => {
    const year = ownYear(offset());
    const region = newRegion();
    const school = schoolInYear(region,year,300,300);
    await drained();
    const listing = await regional(request,account('region',region),region,year);
    expect(listing.schools.find(row=>row.id===school.school)).toMatchObject({pupils:300,under_minimum:300});
    expect(listing.pending_since).toBeNull();
    const ministry = await national(request,account('ministry'),year);
    expect(ministry.regions.find(row=>row.id===region).metrics.under_minimum).toBe(300);
  });

  test('S35-R7 freshness follows the oldest pending change in scope [BUG-097]',async () => {
    const year = ownYear(offset());
    const region = newRegion();
    const elsewhere = newRegion();
    const school = schoolInYear(region,year,0).school;
    const otherSchool = schoolInYear(elsewhere,year,0).school;
    await drained();
    const first='2001-01-01T04:05:06.000Z';
    const older='2001-01-01T03:05:06.000Z';
    const [, [pending], , [empty]]=sqlMany([
      [`insert into app.oversight_dirty(school_id,year_id,queued_at)
        values ($1,$3,$4),($1,$3,now()),($2,$3,$5)`,[school,otherSchool,year,first,older]],
      [`select app.oversight_pending_since($1,$2) as region,
        app.oversight_pending_since($1,null) as national`,[year,region]],
      ['delete from app.oversight_dirty where year_id=$1',[year]],
      ['select app.oversight_pending_since($1,$2) as pending',[year,region]],
    ]);
    expect(pending).toEqual({region:first,national:older});
    expect(empty.pending).toBeNull();
  });

  test.fail('S36-R5 two terms that differ by one pupil cannot be told apart, at any count [BUG-094]',async ({ request },info) => {
    const ministry = account('ministry');
    const seen = [];
    for (const count of [12,13]) {
      const year = ownYear(offset());
      const region = newRegion();
      const data = schoolInYear(region,year,0,count);
      sql(`update enrollments set left_on=(select starts_on+50 from school_years where id=$1) where class_id=$2 and roll_no=1`,[year,data.classId]);
      await drained();
      const read = async half => (await national(request,ministry,year,half)).regions.find(row => row.id === region).metrics.pupils;
      seen.push([count,await read('1'),await read('2')]);
    }
    info.annotations.push({ type:'term 1 → term 2',description:JSON.stringify(seen) });
    for (const [count,first,second] of seen) expect(first,count + ' pupils, then ' + (count-1)).toBe(second);
  });

  test('S36-R6 one populated region with hidden cells, a region of three pupils and empty regions: nothing is worked out from the totals',async ({ request },info) => {
    const ministry = account('ministry');
    const year = ownYear(offset());
    const big = newRegion(),small = newRegion();
    absences(schoolInYear(big,year,9),year,1,6);
    schoolInYear(small,year,0,3);
    await drained();
    const body = await national(request,ministry,year);
    const cell = id => body.regions.find(row => row.id === id).metrics;
    info.annotations.push({ type:'answer',description:JSON.stringify({ total:body.total,big:cell(big),small:cell(small) }) });
    expect(cell(big)).toMatchObject({ under_minimum:null,unjustified:null });
    expect(cell(small).pupils).toBeNull();
    for (const key of ['under_minimum','unjustified','pupils']) {
      const rest = body.regions.filter(row => row.metrics[key] === null);
      const known = body.regions.filter(row => row.metrics[key] !== null).reduce((sum,row) => sum + row.metrics[key],0);
      // A reader subtracts what is shown from the total; one unknown left is a worked-out cell.
      if (body.total[key] !== null && rest.length === 1 && key !== 'pupils') expect(body.total[key] - known,key).toBe(-1);
      if (key === 'pupils') expect(body.total.pupils % 5).toBe(0);
    }
    expect(JSON.stringify(body)).not.toMatch(/"(pupils|under_minimum)":(?!null)\d*[1-46-9]\b/u);
  });

  test('S35-R4 a school moves to another region: both regions are right afterwards, and equal to a full recount',async ({ request },info) => {
    const from = newRegion(),to = newRegion();
    const year = ownYear(offset());
    const mover = schoolInYear(from,year,5);
    absences(mover,year,1,6);
    absences(schoolInYear(from,year,2),year,6,1);
    absences(schoolInYear(to,year,7),year,6,1);
    await drained();
    const raw = () => sql(`select region_id,metrics from app.region_oversight where year_id=$1 and term='1' and region_id=any($2::uuid[]) order by region_id`,[year,[from,to]]);
    const before = raw();
    const fromBefore = (await regional(request,account('region',from),from,year)).total.unjustified;
    sql('update schools set region_id=$2 where id=$1',[mover.school,to]);
    await drained();
    const after = raw();
    const pick = (rows,region) => rows.find(row => row.region_id === region).metrics;
    expect(pick(after,from)).toMatchObject({ pupils:12,under_minimum:2,unjustified:6,classes:1 });
    expect(pick(after,to)).toMatchObject({ pupils:24,under_minimum:12,unjustified:12,classes:2 });
    sql(`insert into app.oversight_dirty(school_id,year_id,rescan) select school_id,year_id,true from app.school_oversight_daily where year_id=$1 and term='1'`,[year]);
    await drained();
    expect(raw(),'incremental against a recount').toEqual(after);
    const fromAfter = (await regional(request,account('region',from),from,year)).total.unjustified;
    info.annotations.push({ type:'old region, absences before and after the move',description:fromBefore + ' → ' + fromAfter + '; before ' + JSON.stringify(before.map(row => row.metrics.unjustified)) });
  });

  test('PERF-R2 after grades, deletions, corrections, absences decided, pupils joining and leaving, the incremental numbers equal a full recount',async ({},info) => {
    const region = newRegion();
    const year = ownYear(offset());
    const data = schoolInYear(region,year,4);          // 12 pupils, the first 4 without marks
    const lessons = absences(data,year,6,2);
    const other = schoolInYear(region,year,0);
    await drained();
    const state = () => ({
      school:one(`select pupils,logged,under_minimum,unjustified,cardinality(absence_ids) as absent,closed,classes
        from app.school_oversight_daily where (school_id,year_id,term)=($1,$2,'1')`,[data.school,year]),
      region:one(`select metrics from app.region_oversight where (region_id,year_id,term)=($1,$2,'1')`,[region,year]).metrics,
    });
    expect(state().school).toMatchObject({ pupils:'12',under_minimum:'4',unjustified:'12',absent:6,logged:'2' });
    const ids = data.students.map(row => row.id);
    const start = one('select starts_on::text as day from school_years where id=$1',[year]).day;
    const grade = (student,day,extra = '') => sql(`insert into grades(school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on${extra ? ',corrects_grade_id' : ''})
      values($1,$2,$3,$4,$5,$6,3,'oral',$7::date+$8::int${extra ? ',$9' : ''})`,[year,data.school,student,data.classId,data.math,data.teacher,start,day,...(extra ? [extra] : [])]);
    // 1. the first pupil gets four marks on four days: 4 → 3 under the minimum
    for (let day = 10; day < 14; day++) grade(ids[0],day);
    await drained();
    expect(state().school.under_minimum).toBe('3');
    // 2. one mark of the fifth pupil is deleted: 3 → 4
    const victim = one('select id from grades where student_id=$1 and school_year_id=$2 and deleted_at is null order by graded_on limit 1',[ids[4],year]).id;
    sql('update grades set deleted_at=now(),deleted_by=$2,delete_reason=$3 where id=$1 and school_year_id=$4',[victim,data.teacher,'Проба',year]);
    await drained();
    info.annotations.push({ type:'after a deletion',description:JSON.stringify(state().school) });
    expect(state().school.under_minimum).toBe('4');
    // 3. one mark of the sixth pupil is corrected on another day: the original stops counting, the correction counts: still 4
    const original = one('select id from grades where student_id=$1 and school_year_id=$2 and deleted_at is null order by graded_on limit 1',[ids[5],year]).id;
    grade(ids[5],30,original);
    await drained();
    expect(state().school.under_minimum).toBe('4');
    // 4. the absences of two pupils on the first lesson are justified: 12 → 10 absences, still six pupils
    sql(`update absences set status='justified' where school_year_id=$1 and lesson_id=$2 and student_id=any($3::uuid[])`,[year,lessons[0],ids.slice(0,2)]);
    await drained();
    expect(state().school).toMatchObject({ unjustified:'10',absent:6 });
    // 5. a pupil leaves before the term (never counted), one joins in the middle without marks
    const joined = randomUUID();
    sqlMany([
      ['insert into students(id,school_id,first_name,last_name) values($1,$2,$3,$4)',[joined,data.school,'Нови',SURNAME]],
      [`insert into enrollments(school_id,student_id,class_id,roll_no,enrolled_on) select $1,$2,$3,99,starts_on+40 from school_years where id=$4`,[data.school,joined,data.classId,year]],
      [`update enrollments set left_on=(select starts_on+60 from school_years where id=$2) where class_id=$1 and roll_no=12`,[data.classId,year]],
    ]);
    await drained();
    const incremental = state();
    info.annotations.push({ type:'incremental',description:JSON.stringify(incremental) });
    expect(incremental.school).toMatchObject({ pupils:'13',under_minimum:'5' });
    sql(`insert into app.oversight_dirty(school_id,year_id,rescan) values($1,$3,true),($2,$3,true)`,[data.school,other.school,year]);
    await drained();
    expect(state(),'a full recount gives the same numbers').toEqual(incremental);
  });
});

test.describe('CSV and screen, round 3',() => {
  test('S35-R5 the CSV shows what the list shows: rounded pupil counts, „скривено” and „—”, and no exact count anywhere',async ({ request }) => {
    const region = newRegion();
    const year = ownYear(offset());
    absences(schoolInYear(region,year,3,13),year,6,1);     // 13 pupils (→ 15), 3 under the minimum (hidden)
    schoolInYear(region,year,6,17);                        // 17 pupils (→ 15), 6 under the minimum (secondary suppression)
    const empty = seedTeacher({ pupils:[] });
    sql('update schools set region_id=$2 where id=$1',[empty.school,region]);
    await drained();
    const who = account('region',region);
    const base = '/oversight/region/' + region + '?year=' + year + '&term=1';
    const body = (await call(request,who,'GET',base)).body;
    expect(body.schools.map(row => [row.pupils,row.under_minimum]).sort()).toEqual([[0,0],[15,null],[15,null]].sort());
    expect(body.total).toMatchObject({ pupils:30,under_minimum:10 });
    const csv = await (await request.get(origin + '/api/v1' + base + '&format=csv',{ headers:{ cookie:who.cookie,origin } })).text();
    const rows = csv.replace(/^﻿/u,'').split('\r\n').slice(1).map(line => line.split('","'));
    expect(rows.map(row => row[3] + '/' + row[6]).sort()).toEqual(['15/скривено','15/скривено','—/—'].sort());
    expect(csv).toContain('заокружени на 5');
  });
});

import { acceptedGuardian,compose } from './support/qa.mjs';
import { spawn } from 'node:child_process';

test.describe('Parent reads, round 3',() => {
  test('STB-R1 how many parent reads come from the standby while the school writes [measurement]',async ({ request },info) => {
    test.skip(info.project.name !== 'desktop','one measurement');
    test.setTimeout(120000);
    const data = seedTeacher({ pupils:pupils(3) });
    const family = apiSession(acceptedGuardian(data.students[0].id).parent,'parent');
    const read = async () => (await call(request,family,'GET','/children')).headers['x-data-source'];
    await expect.poll(read,{ timeout:20000 }).toBeTruthy();
    const tally = async count => {
      const seen = {};
      for (let n = 0; n < count; n++) { const source = await read(); seen[source] = (seen[source] ?? 0) + 1; }
      return seen;
    };
    const idle = await tally(100);
    // One small committed write every 10 ms for 30 s: far below a school day in one region.
    const writer = spawn('docker',['compose','exec','-T','pg-primary','psql','-X','-U','postgres','-c',
      `do $$ begin for i in 1..3000 loop update app.oversight_clock set day=day; commit; perform pg_sleep(0.01); end loop; end $$`],{ stdio:'ignore' });
    await new Promise(resolve => setTimeout(resolve,1500));
    const busy = await tally(300);
    writer.kill();
    info.annotations.push({ type:'sources',description:JSON.stringify({ idle,busy }) });
    expect(idle.standby ?? 0).toBeGreaterThan(0);
    const served=(busy.standby??0)+(busy.primary??0);
    expect(served).toBeGreaterThan(0);
    expect((busy.standby??0)/served).toBeGreaterThanOrEqual(0.95);
  });
});
