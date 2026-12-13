// VIS3 — visual sweep of every M3 screen in both scripts at real school sizes: a class of 30
// with long names, 15 subjects, 40 teachers (one with a 37-letter surname that has no place
// to break), a full weekly timetable, an import report with errors, an audit trail with a
// rollback. Pictures and measurements go to <QA_OUTPUT>/m3-sweep/<viewport>/ for a person to
// read. The case fails on raw values on screen, sideways scrolling of the page and axe violations.
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test,expect,origin,parentOrigin,seedTeacher,seedGuardian,authenticator,staffSignIn,parentSignIn,setupLink,sql,sqlMany,one,scan,YEAR } from './support/qa.mjs';
import { apiSession,call,applied,today,shiftDate,termOf } from './support/m2.mjs';
import { scopeOf,office,seedRole,seedRegional,giveAddress,rollbackSession,logout,secondPerson,button,measureScreen,cyrillicLeft,totp } from './support/m3.mjs';

const FIRST = ['Александар','Анастасија','Богдан','Валентина','Вукашин','Гордана','Димитрије','Ђурђина','Емилија','Живорад','Златибор','Исидора','Јелисавета','Константин',
  'Лазар','Љубомир','Магдалена','Немања','Његош','Огњен','Петронела','Радомир','Светозар','Теодора','Ћирило','Урош','Филип','Христина','Часлав','Џенана'];
const LAST = ['Станисављевић-Петронијевић','Џамбасовић','Ђурђевић','Његовановић','Љубисављевић','Чађеновић','Шћепановић','Живадиновић','Ћирковић','Жегарац'];
const PUPILS = FIRST.map((name,index) => [index === 0 ? 'Александар-Константин' : name,LAST[index % LAST.length]]);
const SUBJECTS = ['Енглески језик','Историја','Географија','Биологија','Физичко и здравствено васпитање','Музичка култура','Ликовна култура',
  'Техника и технологија','Информатика и рачунарство','Грађанско васпитање','Физика','Хемија','Немачки језик'];
const LONG = 'Карађорђевићстанисављевићпетронијевић'; // 37 letters, no hyphen and no space

test.describe('VIS3 visual sweep of the M3 screens',() => {
  test('VIS3-H1 every new screen, both scripts, real school sizes',async ({ page,context,browser,request,guard },info) => {
    test.setTimeout(600000);
    guard.allow(/status of 409/);
    const folder = resolve(process.env.QA_OUTPUT ?? 'test-results/qa','m3-sweep',info.project.name);
    mkdirSync(folder,{ recursive:true });
    const findings = {};
    const blocking = [];
    let shots = 0;
    async function capture(target,name,{ latin = true,axe = true } = {}) {
      await expect(target.getByText('Учитавање…',{ exact:true })).toHaveCount(0);
      if (axe) {
        await scan(target,name);
        await target.emulateMedia({ colorScheme:'dark' });
        await scan(target,name + ' (dark)');
        await target.emulateMedia({ colorScheme:'light' });
      }
      for (const script of latin ? ['cyr','lat'] : ['cyr']) {
        if (script === 'lat') await target.getByRole('button',{ name:'Latinica',exact:true }).click();
        await target.waitForTimeout(150);
        const issues = await measureScreen(target);
        if (script === 'lat') {
          const left = await cyrillicLeft(target);
          if (left.length) issues.push({ kind:'cyrillic-left',lines:left.slice(0,8) });
        }
        const key = String(++shots).padStart(2,'0') + '-' + name + '-' + script;
        await target.screenshot({ path:resolve(folder,key + '.png'),fullPage:true,animations:'disabled' });
        if (issues.length) findings[key] = issues;
        blocking.push(...issues.filter(issue => ['raw-value','page-scrolls-sideways'].includes(issue.kind)).map(issue => key + ': ' + JSON.stringify(issue)));
        if (script === 'lat') await target.getByRole('button',{ name:'Ћирилица',exact:true }).click();
      }
    }
    const tile = async (target,title) => {
      await button(target,title).click();
      await expect(target.getByRole('heading',{ name:title,exact:true })).toBeVisible();
      await expect(target.getByText('Учитавање…',{ exact:true })).toHaveCount(0);
    };
    const back = target => button(target,'Назад').click();
    // „Назад” on the office tiles returns to the last office page (BUG-055), so the way home is the logo.
    const home = async target => {
      await target.getByRole('button',{ name:'Дневник3' }).first().click();
      await expect(target.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    };

    // The school: one class of 30, 15 subjects, 40 teachers, a full week of lessons for the class.
    const data = seedTeacher({ pupils:PUPILS,gradeLevel:5 });
    const scope = scopeOf(data);
    const year = termOf();
    const coordinator = apiSession(data.coordinator),director = apiSession(data.director),teacher = apiSession(data.teacher);
    const desk = office(request,coordinator,scope);
    giveAddress(data.coordinator); giveAddress(data.director);
    const staff = Array.from({ length:36 },(_,index) => ({ id:randomUUID(),first:FIRST[index % FIRST.length],last:index === 0 ? LONG : LAST[index % LAST.length] }));
    const subjects = SUBJECTS.map((name,index) => ({ id:randomUUID(),name,assignment:randomUUID(),teacher:staff[index].id }));
    sqlMany([
      ['insert into users(id,first_name,last_name) select * from unnest($1::uuid[],$2::text[],$3::text[])',[staff.map(row => row.id),staff.map(row => row.first),staff.map(row => row.last)]],
      ["insert into memberships(school_id,user_id,role) select $1,id,'teacher' from unnest($2::uuid[]) id",[data.school,staff.map(row => row.id)]],
      ['insert into staff_members(school_id,user_id,roles,workload,starts_on) select $1,id,array[\'teacher\']::member_role[],77.5,$3 from unnest($2::uuid[]) id',
        [data.school,staff.map(row => row.id),year.starts_on]],
      ['insert into subjects(id,school_id,name,short_name) select id,$1,name,left(name,3) from unnest($2::uuid[],$3::text[]) s(id,name)',
        [data.school,subjects.map(row => row.id),subjects.map(row => row.name)]],
      ['insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) select a,$1,$2,s,t from unnest($3::uuid[],$4::uuid[],$5::uuid[]) x(a,s,t)',
        [data.school,data.classId,subjects.map(row => row.assignment),subjects.map(row => row.id),subjects.map(row => row.teacher)]],
      ['insert into student_private(school_id,student_id,iop_level) values($1,$2,2),($1,$3,3)',[data.school,data.students[0].id,data.students[7].id]],
    ]);
    const all = [{ assignment:data.assignment },...subjects];
    let made = 0;
    for (let weekday = 1;weekday <= 5;weekday++) for (let period = 1;period <= 6;period++) {
      const result = await desk.post('timetable',{ assignment:all[(made++) % all.length].assignment,weekday,period,shift:'morning',
        room:period % 2 ? 'Кабинет за информатику и рачунарство' : 'Учионица 12',from:shiftDate(today(),-30) });
      expect(result.status).toBe(200);
    }
    await desk.post('timetable/publish');
    const group = (await desk.post('groups',{ class:data.classId,name:'Група за додатну наставу из информатике и рачунарства' })).body.id;
    for (const pupil of data.students.slice(0,15)) await desk.post('group-members',{ group,student:pupil.id,from:year.starts_on,to:shiftDate(today(),30) });
    await desk.post('calendar',{ date:shiftDate(today(),2),kind:'holiday' });
    // a compromised session and its rollback, for the audit screen
    const intruder = apiSession(data.teacher);
    for (const pupil of data.students.slice(0,3)) await applied(request,intruder,scope,{ type:'grade',assignment:data.assignment,student:pupil.id,value:1,kind:'oral',date:today() });
    await logout(request,intruder);
    await rollbackSession(request,{ director,coordinator,scope },intruder.session);
    const hour = await applied(request,teacher,scope,{ type:'lesson',assignment:data.assignment,date:today(),period:4,block:false,
      topic:'Сабирање и одузимање разломака са различитим имениоцима',absences:data.students.slice(0,5).map(pupil => pupil.id) });
    for (const row of sql('select id from absences where lesson_id=$1',[hour])) await applied(request,teacher,scope,{ type:'absence_decision',absence:row.id,decision:'unjustified' });
    sql('update schools set edit_window_minutes=0 where id=$1',[data.school]);
    const ask = await applied(request,teacher,scope,{ type:'change_request',record:hour,recordType:'lesson',action:'correct',
      reason:'Наставна јединица је уписана у погрешно одељење; молим одобрење за исправку наслова и броја часа.' });
    await applied(request,coordinator,scope,{ type:'change_decision',request:ask,status:'forwarded' });
    const inspector = seedRegional();
    const remark = await office(request,inspector,scope).post('inspection',{ class:data.classId,
      note:'У прегледу дневника за новембар уочено је да за три наставне недеље нису уписани часови грађанског васпитања. Молимо образложење и допуну до краја месеца.' });
    await desk.post('inspection/reply',{ remark:remark.body.id,note:'Часови су одржани; наставник је био на боловању и упис је каснио. Допуна је урађена уз одобрење директора.' },director);
    const pedagogue = seedRole(data.school,'pedagogue');
    await office(request,pedagogue,scope).post('support',{ student:data.students[0].id,flagged:true,
      note:'Обављен разговор са родитељима о прилагођавању наставе и динамици провера. Договорено праћење на две недеље и повратна информација разредном старешини.' });
    await call(request,teacher,'POST','/class-office/minutes',{ id:randomUUID(),class:data.classId,kind:'parent_meeting',date:today(),
      note:'Родитељски састанак: успех и владање на крају првог класификационог периода, екскурзија, избор представника у Савет родитеља.' });
    await call(request,teacher,'POST','/class-office/consultations',{ school:data.school,availability:'Четвртком од 12.30 до 13.15, кабинет за математику (уз најаву дан раније)' });

    // 1. Coordinator
    await authenticator(context,page);
    await staffSignIn(page,setupLink(data.coordinator));
    await capture(page,'home-coordinator');
    await button(page,'Управа школе').click();
    await expect(page.getByRole('heading',{ name:'Управа школе',exact:true })).toBeVisible();
    await capture(page,'office-tiles');
    await tile(page,'Увоз школских података');
    await capture(page,'import-empty');
    const report = 'first,last,class,roll\n' + PUPILS.slice(0,6).map(([first,last],index) => first + ',' + last + ',' + data.label + ',' + (index + 1)).join('\n') +
      '\nНови,Ученик,IX-9,40\nПогрешан,Број,' + data.label + ',нула\n' + LONG + ',' + LONG + ',' + data.label + ',31';
    await page.getByLabel('Врста података').selectOption({ label:'Ученици' });
    await page.getByLabel('CSV датотека').setInputFiles({ name:'ucenici.csv',mimeType:'text/csv',buffer:Buffer.from(report) });
    await button(page,'Прегледај увоз').click();
    await expect(page.getByRole('heading',{ name:'Преглед увоза' })).toBeVisible();
    await capture(page,'import-preview-with-errors');
    await back(page);
    await tile(page,'Регистар запослених');
    await capture(page,'staff-register-40');
    const access = page.locator('form').filter({ has:page.getByRole('heading',{ name:'Приступни кључеви и опоравак налога' }) });
    await access.getByLabel('Запослени').selectOption(staff[0].id);
    await access.getByLabel('Радња').selectOption({ label:'Издај безбедносни кључ' });
    await access.getByRole('button',{ name:'Припреми упутство' }).click();
    await capture(page,'staff-register-key-confirmation',{ axe:false });
    await back(page);
    await tile(page,'Групе');
    await page.getByLabel('Одељење').selectOption({ label:data.label });
    await page.getByLabel('Група').selectOption(group);
    await capture(page,'groups-15-members');
    await back(page);
    await tile(page,'Школски календар');
    await capture(page,'calendar');
    await page.getByLabel('Врста дана').selectOption({ label:'Радна субота' });
    await capture(page,'calendar-working-saturday',{ latin:false,axe:false });
    await back(page);
    await tile(page,'Распоред часова');
    await page.getByLabel('Избор приказа').selectOption({ label:data.label });
    await capture(page,'timetable-class-full-week');
    await page.getByLabel('Приказ',{ exact:true }).selectOption({ label:'По наставнику' });
    await capture(page,'timetable-by-teacher',{ axe:false });
    await page.getByLabel('Приказ',{ exact:true }).selectOption({ label:'По учионици' });
    await capture(page,'timetable-by-room',{ latin:false,axe:false });
    await button(page,'Додај термин').click();
    await capture(page,'timetable-new-slot-form',{ axe:false });
    await button(page,'Одустани').click();
    await back(page);
    await tile(page,'Траг измена');
    await page.getByLabel('Врста записа').selectOption({ label:'Оцене' });
    await button(page,'Примени филтере').click();
    await page.getByText('Детаљи измене').first().click();
    await capture(page,'audit-with-diff-and-rollback');
    await back(page);
    await tile(page,'Преглед дневника');
    await capture(page,'inspection-school-side');
    await home(page);
    await button(page,'Захтеви за измену').click();
    await capture(page,'change-requests-coordinator');
    await home(page);
    await button(page,'Управљање полугодиштима').click();
    await capture(page,'term-administration');

    // 2. Director
    const second = await secondPerson(browser,guard,info,data.director);
    await button(second.page,'Управа школе').click();
    await tile(second.page,'Преглед рада школе');
    await capture(second.page,'dashboard-tiles');
    for (const [name,metric] of [['lessons','Неуписани часови'],['grades','Ученици са недовољно оцена'],['absences','Неоправдани изостанци'],['requests','Захтеви на чекању']]) {
      await second.page.getByRole('button',{ name:new RegExp(metric) }).click();
      await expect(second.page.getByRole('heading',{ name:metric })).toBeVisible();
      await capture(second.page,'dashboard-' + name,{ axe:name === 'grades' });
    }
    await back(second.page);
    await tile(second.page,'Регистар запослених');
    await capture(second.page,'staff-register-director');
    await home(second.page);
    await button(second.page,'Захтеви за измену').click();
    await capture(second.page,'change-requests-director');
    await second.context.close();

    // 3. Pedagogue and inspector
    const third = await secondPerson(browser,guard,info,pedagogue.id);
    await button(third.page,'Управа школе').click();
    await tile(third.page,'Стручна служба');
    await third.page.getByLabel('Ученици').selectOption(data.students[0].id);
    await expect(third.page.getByRole('heading',{ name:'Поверљиве белешке' })).toBeVisible();
    await capture(third.page,'support-workspace');
    await third.context.close();
    const fourth = await secondPerson(browser,guard,info,inspector.id);
    await button(fourth.page,'Управа школе').click();
    await fourth.page.getByLabel('Школа').selectOption(data.school);
    await tile(fourth.page,'Преглед дневника');
    await capture(fourth.page,'inspection-regional-side');
    await fourth.context.close();

    // 4. Teacher: class office, consultation hours, emergency sign-in
    const fifth = await secondPerson(browser,guard,info,data.teacher);
    await fifth.page.getByText('Одељење и предмет',{ exact:true }).first().click().catch(() => {});
    await button(fifth.page,'Записници и кретање ученика').first().click();
    await expect(fifth.page.getByRole('heading',{ name:'Записници и кретање ученика' })).toBeVisible();
    await capture(fifth.page,'class-office-minutes-movement');
    await home(fifth.page);
    await button(fifth.page,'Термини за разговор').click();
    await capture(fifth.page,'consultation-hours');
    await home(fifth.page);
    await button(fifth.page,'Безбедност').click();
    await button(fifth.page,'Подеси резервну пријаву').click();
    await expect(fifth.page.getByLabel('Кључ за апликацију за кодове')).toBeVisible();
    await capture(fifth.page,'totp-setup');
    const seed = await fifth.page.getByLabel('Кључ за апликацију за кодове').inputValue();
    await fifth.page.getByLabel('Код из апликације').fill(totp(seed));
    await button(fifth.page,'Потврди подешавање').click();
    await expect(fifth.page.getByRole('status').filter({ hasText:'Резервна пријава је подешена.' })).toBeVisible();
    await button(fifth.page,'Одјави се').click();
    await expect(fifth.page.getByRole('heading',{ name:'Пријава',exact:true })).toBeVisible();
    await fifth.page.locator('summary').filter({ hasText:'Резервна пријава' }).click();
    await capture(fifth.page,'sign-in-emergency-form');
    await fifth.context.close();

    // 5. Parent: per-child notification settings and consultation hours
    const guardian = seedGuardian(data.students[0].id,{ name:['Александра-Марија','Станисављевић-Петронијевић'] });
    const { viewport,userAgent,deviceScaleFactor,isMobile,hasTouch } = info.project.use;
    const family = await browser.newContext({ viewport,userAgent,deviceScaleFactor,isMobile,hasTouch,baseURL:parentOrigin,locale:'sr-RS',timezoneId:'Europe/Belgrade' });
    guard.watchContext(family);
    const child = await family.newPage();
    await authenticator(family,child);
    await parentSignIn(child,guardian.invite,PUPILS[0].join(' '));
    await capture(child,'parent-child-with-consultations');
    const settings = child.locator('summary').filter({ hasText:'Подешавања за дете' });
    if (await settings.count()) {
      await settings.first().click();
      await capture(child,'parent-child-notification-settings');
    } else {
      findings['parent-child-notification-settings'] = [{ kind:'not-found',text:'no „Подешавања за дете” on the child screen' }];
    }
    await family.close();

    writeFileSync(resolve(folder,'findings.json'),JSON.stringify(findings,null,2));
    await info.attach('findings.json',{ body:JSON.stringify(findings,null,2),contentType:'application/json' });
    expect(shots,'screens captured').toBeGreaterThan(50);
    expect(blocking,'raw values on screen and sideways scrolling').toEqual([]);
  });
});
