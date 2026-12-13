// VIS4 — visual sweep of every M4 screen in both scripts at real school sizes: a class of 30 with
// long names, 16 subjects, 40 teachers (one 37-letter surname with nowhere to break), exam periods
// in every state, transfers in every state, a document log with a duplicate and a cancellation.
// Pictures and measurements go to <QA_OUTPUT>/m4-sweep/<viewport>/ for a person to read.
// The case fails on raw values on screen, sideways scrolling of the page and axe violations.
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,seedGrade,acceptedGuardian,authenticator,staffSignIn,setupLink,sql,sqlMany,scan,today,shiftDate } from './support/qa.mjs';
import { apiSession } from './support/m2.mjs';
import { scopeOf,office,seedRole,secondPerson,button,measureScreen,cyrillicLeft } from './support/m3.mjs';
import { ok,job,examPeriod,examYear,pdfOf } from './support/m4qa.mjs';

const FIRST = ['Александар','Анастасија','Богдан','Валентина','Вукашин','Гордана','Димитрије','Ђурђина','Емилија','Живорад','Златибор','Исидора','Јелисавета','Константин',
  'Лазар','Љубомир','Магдалена','Немања','Његош','Огњен','Петронела','Радомир','Светозар','Теодора','Ћирило','Урош','Филип','Христина','Часлав','Џенана'];
const LAST = ['Станисављевић-Петронијевић','Џамбасовић','Ђурђевић','Његовановић','Љубисављевић','Чађеновић','Шћепановић','Живадиновић','Ћирковић','Жегарац'];
const PUPILS = FIRST.map((name,index) => [index === 0 ? 'Александра-Милица-Јелисавета' : name,index === 0 ? 'Станисављевић-Петронијевић-Радосављевић' : LAST[index % LAST.length]]);
const SUBJECTS = ['Српски језик и књижевност','Енглески језик – први страни језик','Немачки језик – други страни језик','Ликовна култура','Музичка култура',
  'Историја','Географија','Физика','Биологија','Хемија','Техника и технологија','Информатика и рачунарство',
  'Физичко и здравствено васпитање – обавезне физичке активности','Верска настава – православни катихизис','Слободне наставне активности: чувари природе'];
const LONG = 'Карађорђевићстанисављевићпетронијевић'; // 37 letters, no hyphen and no space
const SCHOOL = 'Основна школа „Проф. др Јован Јовановић Змај и браћа Рибникар” – издвојено одељење Доњи Милановац';

test.describe('VIS4 visual sweep of the M4 screens',() => {
  test('VIS4-H1 every new screen, both scripts, real school sizes',async ({ page,context,browser,request,guard,mobile },info) => {
    test.setTimeout(900000);
    guard.allow(/status of 409/);
    const folder = resolve(process.env.QA_OUTPUT ?? 'test-results/qa','m4-sweep',info.project.name);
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

    // The school: one class of 30, 16 subjects, 40 teachers, every pupil with a JOB.
    const data = seedTeacher({ pupils:PUPILS,gradeLevel:5 });
    const other = seedTeacher();
    const scope = scopeOf(data);
    sql('update schools set name=$2,city=$3 where id=$1',[data.school,SCHOOL,'Доњи Милановац']);
    const staff = Array.from({ length:36 },(_,index) => ({ id:randomUUID(),first:FIRST[index % FIRST.length],last:index === 0 ? LONG : LAST[index % LAST.length] }));
    const subjects = SUBJECTS.map((name,index) => ({ id:randomUUID(),name,teacher:staff[index].id }));
    sqlMany([
      ['insert into users(id,first_name,last_name) select * from unnest($1::uuid[],$2::text[],$3::text[])',[staff.map(row => row.id),staff.map(row => row.first),staff.map(row => row.last)]],
      ["insert into memberships(school_id,user_id,role) select $1,id,'teacher' from unnest($2::uuid[]) id",[data.school,staff.map(row => row.id)]],
      ['insert into subjects(id,school_id,name,short_name) select id,$1,name,left(name,3) from unnest($2::uuid[],$3::text[]) s(id,name)',
        [data.school,subjects.map(row => row.id),subjects.map(row => row.name)]],
      ['insert into teaching_assignments(school_id,class_id,subject_id,teacher_id) select $1,$2,s,t from unnest($3::uuid[],$4::uuid[]) x(s,t)',
        [data.school,data.classId,subjects.map(row => row.id),subjects.map(row => row.teacher)]],
      ['insert into student_identifiers(student_id,job) select id,code from unnest($1::uuid[],$2::text[]) x(id,code)',
        [data.students.map(pupil => pupil.id),data.students.map(() => job())]],
      ["insert into student_private(school_id,student_id,birth_date,address) values($1,$2,'2015-03-04',$3)",
        [data.school,data.students[0].id,'Булевар краља Александра 73, улаз 2, стан 14, 11120 Београд (Звездара)']],
    ]);
    // A closed second term: everybody has finals; the first twelve pupils fail Mathematics; the last pupil is unrated in Chemistry.
    const all = [data.math,...subjects.map(row => row.id)];
    const chemistry = subjects[9].id;
    const council = randomUUID();
    const rows = data.students.flatMap((pupil,index) => all.filter(subject => !(index === 29 && subject === chemistry))
      .map((subject,position) => [pupil.id,subject,subject === data.math && index < 12 ? 1 : 2 + ((index + position) % 4)]));
    sqlMany([["set local session_replication_role='replica'"],
      [`insert into class_council_sessions(id,school_id,class_id,term,held_on,status,closed_by,closed_at,decisions) values($1,$2,$3,'2',current_date,'closed',$4,now(),$5)`,
        [council,data.school,data.classId,data.teacher,JSON.stringify([{unrated:true,student_id:data.students[29].id,subject_id:chemistry}])]],
      [`insert into final_grades(school_id,class_id,student_id,subject_id,term,proposed_value,final_value,proposed_by,confirmed_by,confirmed_at,council_session_id)
        select $1,$2,p,s,'2',v,v,$3,$3,now(),$4 from unnest($5::uuid[],$6::uuid[],$7::int[]) x(p,s,v)`,
        [data.school,data.classId,data.teacher,council,rows.map(row => row[0]),rows.map(row => row[1]),rows.map(row => row[2])]]]);
    const secretary = seedRole(data.school,'secretary',['Милица','Секретаревић']);
    const director = apiSession(data.director);
    const desk = office(request,secretary,scope);
    const year = examYear();

    // Exams: one period in preparation, one open with registrations and some results, one closed, one annual record.
    const planned = await examPeriod(desk,data,{ open:false,starts:year + '-08-18',ends:year + '-08-19' });
    await ok(planned.send('commission',{ user:staff[0].id,duty:'member' }));
    const open = await examPeriod(desk,data,{ starts:year + '-08-24',ends:year + '-08-26' });
    open.start();
    for (const pupil of data.students.slice(0,5)) await ok(open.send('register',{ student:pupil.id,subject:data.math }));
    await ok(open.send('result',{ student:data.students[0].id,subject:data.math,grade:3,passed:true }));
    await ok(open.send('result',{ student:data.students[1].id,subject:data.math,grade:1,passed:false }));
    const closed = await examPeriod(desk,data,{ kind:'class',term:'june' });
    closed.start();
    await ok(closed.send('register',{ student:data.students[29].id,subject:chemistry }));
    await ok(closed.send('result',{ student:data.students[29].id,subject:chemistry,grade:4,passed:true }));
    await closed.publish();
    await examPeriod(desk,data,{ kind:'final',term:'june',starts:today(),open:false,
      format:'Демо модел за ову школску годину: три теста (српски језик, математика, комбиновани тест), бодови по правилнику – верификовати' });

    // Transfers in every state, in both directions.
    const there = seedRole(other.school,'secretary',['Прима','Примић']);
    const away = office(request,there,scopeOf(other));
    const incoming = pupil => away.post('register/transfer',{ student:pupil.id,class:data.classId,date:today() });
    const outgoing = pupil => desk.post('register/transfer',{ student:pupil.id,class:other.classId,date:today() });
    seedGrade({ student:other.students[0].id,classId:other.classId,teacher:other.teacher,value:5,date:shiftDate(today(),-4) });
    seedGrade({ student:other.students[0].id,classId:other.classId,teacher:other.teacher,value:3,date:shiftDate(today(),-9) });
    acceptedGuardian(other.students[0].id,{ name:['Радослава','Станисављевић-Петронијевић'] });
    const accepted = await ok(incoming(other.students[0]));
    await ok(desk.post('register/transfer/decision',{ transfer:accepted.id,action:'accept' }));
    await ok(incoming(other.students[1]));
    const refused = await ok(incoming(other.students[2]));
    await ok(desk.post('register/transfer/decision',{ transfer:refused.id,action:'rejected' }));
    const lapsed = await ok(incoming(other.students[3]));
    sql("update student_transfers set created_at=now()-interval '31 days' where id=$1",[lapsed.id]);
    await ok(outgoing(data.students[27]));
    const withdrawn = await ok(outgoing(data.students[28]));
    await ok(desk.post('register/transfer/decision',{ transfer:withdrawn.id,action:'withdrawn' }));

    // Documents: three originals, a duplicate and a cancellation in the log.
    const issue = input => desk.post('documents/issue',{ form:'certificate',term:'2',script:'cyrl',id:randomUUID(),...input });
    const certificate = await ok(issue({ student:data.students[0].id }));
    const booklet = await ok(issue({ student:data.students[0].id,form:'report_card' }));
    await ok(issue({ student:data.students[2].id,form:'attestation' }));
    await ok(issue({ student:data.students[0].id,duplicate:certificate.id }));
    await ok(desk.post('documents/cancel',{ id:booklet.id,reason:'Погрешно уписана закључна оцена из предмета Физичко и здравствено васпитање; издаје се нова исправа.' },director));
    await pdfOf(request,secretary,scope,certificate.id,{ timeout:60000 });

    // ----- Secretary -----
    await authenticator(context,page);
    await staffSignIn(page,setupLink(secretary.id));
    await capture(page,'ctx-top-bar-long-school-name',{ axe:false });
    await button(page,'Школа, година и одељење').click();
    // On a phone the open panel lies over the script toggle (BUG-072), so the Latin picture is taken on the desktop only.
    await capture(page,'ctx-switcher-open',{ latin:!mobile });
    await button(page,'Затвори избор').click();
    await tile(page,'Управа школе');
    await capture(page,'office-home-secretary');

    await tile(page,'Матична књига');
    await expect(page.getByRole('table')).toBeVisible();
    await capture(page,'s26-register-30');
    await page.getByRole('searchbox').fill('Станисављевић');
    await button(page,'Претражи').click();
    await expect(page.getByRole('row')).toHaveCount(4);
    await capture(page,'s26-register-search',{ axe:false });
    await button(page,'Упиши ученика').click();
    await page.getByLabel('Име',{ exact:true }).fill('Александра-Милица-Јелисавета-Петра-Исидора');
    await page.getByLabel('Презиме',{ exact:true }).fill('Станисављевић-Петронијевић-Радосављевић-Љубисављевић');
    await page.getByLabel('ЈОБ',{ exact:true }).fill(job());
    await page.getByLabel('Одељење',{ exact:true }).selectOption(data.classId);
    await page.getByLabel('Адреса').fill('Булевар краља Александра 73, улаз 2, стан 14, 11120 Београд (Звездара)');
    await capture(page,'s26-enrol-filled');
    await button(page,'Сачувај упис').click();
    await expect(page.getByText('Историја школовања')).toBeVisible();
    await capture(page,'s26-pupil-after-enrol');
    await button(page,'Предложи прелазак').click();
    await expect(page.getByText('Учитавање…',{ exact:true })).toHaveCount(0);
    await page.getByRole('searchbox').fill(other.school);
    await page.getByLabel('Школа пријема').selectOption(other.school);
    await expect(button(page,'Пошаљи захтев')).toBeEnabled();
    await capture(page,'s26-transfer-form');
    await button(page,'Одлазак из школе').click();
    await page.getByLabel('Разлог одласка').fill('Породица се сели у другу општину; родитељ је поднео писани захтев за испис 12. децембра.');
    await capture(page,'s26-leave-form');
    // The pupil who arrived by transfer: history over two schools and marks from the previous one.
    await button(page,'Списак ученика').click();
    await page.getByRole('searchbox').fill(other.students[0].last_name);
    await button(page,'Претражи').click();
    await page.getByRole('button',{ name:other.students[0].first_name + ' ' + other.students[0].last_name,exact:true }).click();
    await expect(page.getByText('Оцене из претходне школе')).toBeVisible();
    await capture(page,'s26-pupil-transferred-in');
    await button(page,'Преласци између школа').click();
    await expect(page.getByRole('heading',{ name:'Захтеви за прелазак' })).toBeVisible();
    await capture(page,'s26-transfers-all-states');
    await back(page);

    await tile(page,'Испити');
    await capture(page,'s24-periods');
    await button(page,'Нови испитни рок').click();
    await capture(page,'s24-new-period',{ axe:false });
    await button(page,'Нови испитни рок').click();
    const periodRows = page.getByRole('row');
    const openPeriod = async text => { await periodRows.filter({ hasText:text }).getByRole('button').click(); await expect(page.getByRole('heading',{ name:'Испитна комисија' })).toBeVisible(); };
    await openPeriod('У припреми');
    await page.getByLabel('Запослени',{ exact:true }).selectOption(staff[1].id);
    await capture(page,'s24-planned-commission');
    await button(page,'Списак рокова').click();
    await openPeriod('Отворен');
    await page.getByLabel('Ученик и предмет').selectOption({ index:1 });
    await expect(button(page,'Упиши резултат')).toHaveCount(0);
    await capture(page,'s24-open-registrations-results');
    await button(page,'Списак рокова').click();
    await openPeriod('Закључен');
    await capture(page,'s24-closed');
    await back(page);
    await tile(page,'Завршни испит и матура');
    await capture(page,'s25-periods');
    await page.getByRole('row').filter({ hasText:'У припреми' }).getByRole('button').click();
    await expect(page.getByRole('heading',{ name:'Испитна комисија' })).toBeVisible();
    await capture(page,'s25-period-format');
    await back(page);

    await tile(page,'Јавне исправе');
    await expect(page.getByRole('heading',{ name:'Дневник издатих докумената' })).toBeVisible();
    await capture(page,'s27-log-and-form');
    await page.getByLabel('Ученик',{ exact:true }).selectOption(data.students[1].id);
    await page.getByLabel('Врста документа').selectOption('certificate');
    await page.getByLabel('Полугодиште',{ exact:true }).selectOption('2');
    await button(page,'Прикажи нацрт').click();
    await expect(page.getByRole('article',{ name:'Преглед документа' })).toBeVisible();
    await capture(page,'s27-preview-16-subjects');
    await button(page,'Издај документ').click();
    await capture(page,'s27-issue-confirmation',{ axe:false });
    await button(page,'Потврди издавање').click();
    await expect(page.getByRole('article',{ name:'Преглед документа' })).toHaveCount(0);
    await capture(page,'s27-log-after-issue',{ axe:false });
    await page.getByLabel('Ученик',{ exact:true }).selectOption(data.students[29].id);
    await page.getByLabel('Врста документа').selectOption('report_card');
    await page.getByLabel('Полугодиште',{ exact:true }).selectOption('1');
    await button(page,'Прикажи нацрт').click();
    await expect(page.getByText('Нацрт није доступан. Проверите упис и закључено полугодиште.')).toBeVisible();
    await capture(page,'s27-preview-unavailable',{ axe:false });

    // ----- Director: cancellation form, teacher summary -----
    const lead = await secondPerson(browser,guard,info,data.director);
    await tile(lead.page,'Управа школе');
    await capture(lead.page,'office-home-director',{ axe:false });
    await tile(lead.page,'Јавне исправе');
    await lead.page.getByRole('button',{ name:'Поништи документ' }).first().click();
    await lead.page.getByLabel('Разлог поништавања').fill('Погрешно уписано презиме ученика у матичној књизи.');
    await capture(lead.page,'s27-director-cancel-form');
    await back(lead.page);
    await tile(lead.page,'Преглед рада школе');
    await button(lead.page,'Преглед свих наставника').click();
    await expect(lead.page.getByRole('cell',{ name:LONG }).first()).toBeVisible();
    await capture(lead.page,'dashboard-teacher-summary-40');
    await lead.context.close();

    // ----- Class teacher: the card with data, photo form and notes -----
    const tutor = await secondPerson(browser,guard,info,data.teacher);
    await button(tutor.page,'Именик').click();
    await tutor.page.getByRole('button',{ name:new RegExp('Јелисавета ' + PUPILS[0][1] + '(?!-)') }).click();
    await tutor.page.getByRole('tab',{ name:'Подаци' }).click();
    await expect(tutor.page.getByText(/Булевар краља Александра/)).toBeVisible();
    await capture(tutor.page,'s06-card-data');
    await tutor.context.close();

    writeFileSync(resolve(folder,'findings.json'),JSON.stringify(findings,null,2));
    expect(shots,'screens captured').toBeGreaterThanOrEqual(45);
    expect(blocking,'raw values or sideways scrolling').toEqual([]);
  });
});
