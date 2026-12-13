// VIS — visual sweep of every M2 screen in both scripts, with a class of realistic size
// (30 pupils with long names, 12 subjects). Each screen is saved to
// test-results/qa/m2-visual/<viewport>/ and measured: clipped text in selects and buttons,
// content beyond the viewport, small touch targets, raw values, Cyrillic left after the
// switch to Latin. The measurements go to findings-<viewport>.json for a person to read;
// the case itself fails only on raw values and on sideways scrolling of the page.
import { test,expect,origin,seedTeacher,seedLesson,seedGrade,seedGuardian,authenticator,staffSignIn,parentSignIn,setupLink,openCard,
  sqlMany,one,healthKey,YEAR } from './support/qa.mjs';
import { apiSession,call,applied,scopeOf,seedTest,guardianSession,today,shiftDate } from './support/m2.mjs';
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const FIRST = ['Александар','Анастасија','Богдан','Валентина','Вукашин','Гордана','Димитрије','Ђурђина','Емилија','Живорад','Златибор','Исидора','Јелисавета','Константин',
  'Лазар','Љубомир','Магдалена','Немања','Његош','Огњен','Петронела','Радомир','Светозар','Теодора','Ћирило','Урош','Филип','Христина','Часлав','Џенана'];
const LAST = ['Станисављевић-Петронијевић','Џамбасовић','Ђурђевић','Његовановић','Љубисављевић','Чађеновић','Шћепановић','Живадиновић','Ћирковић','Жегарац'];
const PUPILS = FIRST.map((name,index) => [name,LAST[index % LAST.length]]);
const SUBJECTS = ['Енглески језик','Историја','Географија','Биологија','Физичко и здравствено васпитање','Музичка култура','Ликовна култура',
  'Техника и технологија','Информатика и рачунарство','Грађанско васпитање'];
const button = (page,name) => page.getByRole('button',{ name,exact:true });

/** Measures the current screen. Returns a list of { kind, ... }. */
const measure = page => page.evaluate(() => {
  const issues = [];
  const shown = element => { const box = element.getBoundingClientRect(); const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
  const pen = document.createElement('canvas').getContext('2d');
  const coarse = matchMedia('(pointer: coarse)').matches;
  for (const element of document.querySelectorAll('select')) {
    if (!shown(element)) continue;
    const style = getComputedStyle(element);
    pen.font = [style.fontStyle,style.fontWeight,style.fontSize,style.fontFamily].join(' ');
    const room = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
    const chosen = element.selectedOptions[0]?.textContent ?? '';
    const longest = [...element.options].map(option => option.textContent).sort((a,b) => pen.measureText(b).width - pen.measureText(a).width)[0] ?? '';
    const name = element.getAttribute('aria-label') || element.closest('label')?.firstChild?.textContent || element.name;
    if (pen.measureText(chosen).width > room + 1) issues.push({ kind:'select-clipped',where:name,text:chosen,needs:Math.round(pen.measureText(chosen).width),room:Math.round(room) });
    else if (pen.measureText(longest).width > room + 1) issues.push({ kind:'select-option-would-clip',where:name,text:longest,needs:Math.round(pen.measureText(longest).width),room:Math.round(room) });
  }
  for (const element of document.querySelectorAll('button,.badge,th,td,h1,h2,h3,summary,a,strong,small,p,label,span')) {
    if (!shown(element) || !element.clientWidth) continue;
    const style = getComputedStyle(element);
    if ((style.overflowX !== 'visible' || style.textOverflow === 'ellipsis') && element.scrollWidth > element.clientWidth + 1 && !element.matches('.table-scroll')) {
      issues.push({ kind:'text-clipped',where:element.tagName.toLowerCase(),text:element.textContent.trim().slice(0,70) });
    }
  }
  const width = document.documentElement.clientWidth;
  for (const element of document.querySelectorAll('main *')) {
    if (!shown(element) || element.closest('.table-scroll')) continue;
    const box = element.getBoundingClientRect();
    if (box.right > width + 1 || box.left < -1) issues.push({ kind:'beyond-viewport',where:element.tagName.toLowerCase(),text:(element.textContent || '').trim().slice(0,50),right:Math.round(box.right),width });
  }
  if (coarse) for (const element of document.querySelectorAll('button,select,summary,a,textarea,input:not([type=checkbox]):not([type=radio])')) {
    if (!shown(element)) continue;
    const box = element.getBoundingClientRect();
    if (box.height < 43.5 || box.width < 43.5) issues.push({ kind:'small-target',text:(element.getAttribute('aria-label') || element.textContent || element.name || element.type || '').trim().slice(0,40),w:Math.round(box.width),h:Math.round(box.height) });
  }
  for (const scroller of document.querySelectorAll('.table-scroll')) {
    if (shown(scroller) && scroller.scrollWidth > scroller.clientWidth + 1) issues.push({ kind:'table-scrolls-sideways',columns:scroller.querySelectorAll('thead th').length,needs:scroller.scrollWidth,room:scroller.clientWidth });
  }
  const text = document.body.innerText;
  for (const raw of text.match(/\b(undefined|NaN|\[object Object\]|null|Invalid Date)\b/g) ?? []) issues.push({ kind:'raw-value',text:raw });
  for (const raw of text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []) issues.push({ kind:'raw-value',text:raw });
  for (const raw of text.match(/[\wА-Яа-яЂ-џ]*-[0-9a-f]{6}\b/g) ?? []) if (/[a-f]/.test(raw) && /\d/.test(raw)) issues.push({ kind:'test-id',text:raw });
  const overflow = document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth;
  if (overflow > 1) issues.push({ kind:'page-scrolls-sideways',by:overflow });
  return issues;
});

const cyrillicLeft = page => page.evaluate(() => document.body.innerText.split('\n').map(line => line.trim())
  .filter(line => /[Ѐ-ӿ]/.test(line) && line !== 'Ћир'));

test.describe('VIS visual sweep of the M2 screens',() => {
  test('VIS-H1 every new screen, both scripts, realistic class size',async ({ page,context,browser,request:http,guard },info) => {
    test.setTimeout(420000);
    const folder = resolve(process.env.QA_OUTPUT??'test-results/qa','m2-visual',info.project.name);
    mkdirSync(folder,{ recursive:true });
    const findings = {};
    const blocking = [];
    let shots = 0;
    async function capture(target,name,{ latin = true } = {}) {
      for (const script of latin ? ['cyr','lat'] : ['cyr']) {
        if (script === 'lat') await target.getByRole('button',{ name:'Latinica',exact:true }).click();
        await target.waitForTimeout(150);
        const issues = await measure(target);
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
    const classScreen = async (target,title,heading = title) => {
      await target.getByText('Одељење и предмет',{ exact:true }).first().click();
      await button(target,title).first().click();
      await expect(target.getByRole('heading',{ name:heading })).toBeVisible();
    };
    const home = async target => {
      for (let step = 0;step < 6 && !await target.getByRole('heading',{ name:'Моја одељења' }).isVisible();step++) await button(target,'Назад').click();
    };

    // A fifth-grade class of 30 with twelve subjects; the class teacher teaches Математика.
    const data = seedTeacher({ pupils:PUPILS,gradeLevel:5 });
    const subjects = SUBJECTS.map(name => ({ id:randomUUID(),name,assignment:randomUUID() }));
    sqlMany([
      [`insert into subjects(id,school_id,name,short_name) select id,$1,name,left(name,3) from unnest($2::uuid[],$3::text[]) s(id,name)`,
        [data.school,subjects.map(row => row.id),subjects.map(row => row.name)]],
      [`insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) select a,$1,$2,s,$3 from unnest($4::uuid[],$5::uuid[]) t(a,s)`,
        [data.school,data.classId,data.colleague,subjects.map(row => row.assignment),subjects.map(row => row.id)]],
      ['insert into teaching_assignments(school_id,class_id,subject_id,teacher_id) values($1,$2,$3,$4)',[data.school,data.classId,data.serbian,data.colleague]],
      [`insert into final_grades(school_id,class_id,subject_id,proposed_by,student_id,term,proposed_value)
        select $1,$2,a.subject_id,a.teacher_id,e.student_id,'1',3+(e.roll_no % 3) from teaching_assignments a join enrollments e on e.class_id=a.class_id where a.class_id=$2`,
        [data.school,data.classId]],
    ]);
    const first = data.students[0];
    const firstName = PUPILS[0].join(' ');
    for (const value of [5,4,3]) seedGrade({ student:first.id,classId:data.classId,subject:data.math,teacher:data.teacher,value });
    const lesson = seedLesson({ assignment:data.assignment,classId:data.classId,teacher:data.teacher,topic:'Сабирање и одузимање разломака са различитим имениоцима',absent:data.students.slice(0,4).map(pupil => pupil.id) });
    seedLesson({ assignment:data.assignment,classId:data.classId,teacher:data.teacher,period:2,topic:'Утврђивање',absent:[first.id] });
    healthKey(data);
    const parent = guardianSession(first.id,{ name:['Александра-Марија','Станисављевић-Петронијевић'] });
    const absence = one('select id from absences where lesson_id=$1 and student_id=$2',[lesson,first.id]).id;
    expect((await call(http,parent,'POST','/justifications',{ school:data.school,year:YEAR,absence,reason:'medical',healthDetail:'Дете је имало температуру и било је код лекара; потврда је код разредног старешине.' })).status).toBe(200);
    seedTest(data,{ date:shiftDate(today(),-1),kind:'written_assignment',note:'Први школски писмени задатак: разломци и децимални бројеви' });
    seedTest(data,{ date:shiftDate(today(),2),kind:'test',note:'Контролна вежба' });
    const teacher = apiSession(data.teacher);
    await applied(http,teacher,scopeOf(data),{ type:'homework',assignment:data.assignment,date:today(),due:shiftDate(today(),2),note:'Збирка задатака, страна 42, задаци 1–12; обавезно урадити и задатке са звездицом.' });
    await applied(http,teacher,scopeOf(data),{ type:'activity',assignment:data.assignment,student:first.id,date:today(),kind:'praise',note:'Самостално је решио задатак на табли.' });
    const caseId = await applied(http,teacher,scopeOf(data),{ type:'discipline_open',classId:data.classId,student:first.id,offence:'serious',note:'Ометање наставе и непримерено обраћање другу из одељења.' });
    await applied(http,teacher,scopeOf(data),{ type:'discipline_hearing',caseId,note:'Ученик и родитељ су саслушани у присуству педагога.' });
    await applied(http,apiSession(data.director),scopeOf(data),{ type:'discipline_decision',caseId,note:'Одлука директора.',measure:'Укор директора',work:'Помоћ у школској библиотеци',hours:4 });
    const thread = (await call(http,parent,'POST','/message-threads',{ student:first.id,school:data.school,recipient:data.teacher })).body.id;
    await call(http,parent,'POST','/messages',{ thread,text:'Поштовани, да ли је могуће да померимо термин отворених врата за следећу недељу? Унапред хвала.' });
    await call(http,teacher,'POST','/messages',{ thread,text:'Може, четвртак у 12 часова.' });
    await applied(http,teacher,scopeOf(data),{ type:'council_open',classId:data.classId,term:1,date:today() });

    // Staff side.
    await authenticator(context,page);
    await page.goto(origin + '/#setup=' + data.setup);
    await capture(page,'s01-setup-shared-option');
    await page.getByLabel('Дељени рачунар').check();
    await capture(page,'s01-shared-checked',{ latin:false });
    await page.getByLabel('Дељени рачунар').uncheck();
    await button(page,'Пријави ме').click();
    await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
    await page.getByText('Одељење и предмет',{ exact:true }).click();
    await capture(page,'s02-home-class-card');
    await button(page,'Дневник').click();
    await expect(page.getByText(/Сабирање и одузимање разломака/)).toBeVisible();
    await capture(page,'s04-lesson-log');
    await home(page);
    await classScreen(page,'Писмени задаци');
    await expect(page.getByText('Контролна вежба',{ exact:true })).toBeVisible();
    await capture(page,'s09-written-tests');
    await button(page,'Закажи проверу').click();
    await capture(page,'s09-new-test');
    await button(page,'Откажи').click();
    await button(page,'Унеси оцене').click();
    await page.getByLabel('Оцена · ' + firstName,{ exact:true }).fill('4');
    await capture(page,'s09-bulk-grades');
    await button(page,'Откажи').click();
    await home(page);
    await classScreen(page,'Домаћи задаци');
    await expect(page.getByText(/Збирка задатака/)).toBeVisible();
    await capture(page,'s40-homework');
    await home(page);
    await classScreen(page,'Извештај о часовима');
    await expect(page.getByRole('table')).toBeVisible();
    await capture(page,'s11-class-report');
    await home(page);
    await classScreen(page,'Предлози закључних оцена');
    await expect(page.getByText(/^Предлог · /).first()).toBeVisible();
    await capture(page,'s13-proposals');
    await home(page);
    await classScreen(page,'Правдање изостанака');
    await button(page,'Прикажи здравствено образложење').click();
    await expect(page.getByText(/температуру/)).toBeVisible();
    await capture(page,'s12-absence-queue');
    await home(page);
    await classScreen(page,'Одељењско веће');
    await page.getByLabel('Владање · ' + firstName,{ exact:true }).selectOption('4');
    await capture(page,'s23-council-open');
    await home(page);
    await classScreen(page,'Поступци у одељењу','Васпитно-дисциплински поступци');
    await expect(page.getByText('Укор директора').first()).toBeVisible();
    await capture(page,'s22-discipline');
    await button(page,'Нови поступак').click();
    await capture(page,'s22-new-case',{ latin:false });
    await home(page);
    await openCard(page,firstName);
    await expect(page.getByRole('heading',{ name:'Историја оцена' })).toBeVisible();
    await capture(page,'s06-pupil-card-history');
    await button(page,'Тражи исправку').first().click().catch(() => button(page,'Исправи оцену').first().click());
    await capture(page,'s07-correction-form',{ latin:false });
    await button(page,'Активности').click();
    await expect(page.getByText('Самостално је решио задатак на табли.')).toBeVisible();
    await capture(page,'s08-activities');
    await button(page,'Назад').click();
    await button(page,'Поруке').click();
    await button(page,'Александра-Марија Станисављевић-Петронијевић').click();
    await expect(page.getByText(/четвртак у 12/)).toBeVisible();
    await capture(page,'s39-messages-teacher');
    await button(page,'Безбедност').click();
    await expect(page.getByLabel('Од',{ exact:true })).toBeVisible();
    await capture(page,'s41-security-quiet-hours');
    await home(page);
    await button(page,'Захтеви за измену').click();
    await expect(page.getByText('Нема захтева за измену.')).toBeVisible();
    await capture(page,'s31-change-requests');

    // First grade: descriptive assessment and descriptive council.
    const young = seedTeacher({ pupils:PUPILS.slice(0,6),gradeLevel:1 });
    const youngContext = await browser.newContext({ ...info.project.use });
    guard.watchContext(youngContext);
    const youngPage = await youngContext.newPage();
    await authenticator(youngContext,youngPage);
    await staffSignIn(youngPage,young.setup);
    await openCard(youngPage,firstName);
    await button(youngPage,'Описно оцењивање').click();
    await youngPage.getByLabel('Користи предложени текст').selectOption({ index:3 });
    await capture(youngPage,'s21-descriptive');
    for (const pupil of young.students) {
      await applied(http,apiSession(young.teacher),scopeOf(young),{ type:'proposal',assignment:young.assignment,student:pupil.id,term:1,descriptive:'Самостално чита и пише кратке реченице; сабира и одузима до 20.' });
    }
    await applied(http,apiSession(young.teacher),scopeOf(young),{ type:'council_open',classId:young.classId,term:1,date:today() });
    await home(youngPage);
    await classScreen(youngPage,'Одељењско веће');
    await expect(youngPage.getByLabel('Владање · ' + firstName,{ exact:true })).toBeVisible();
    await capture(youngPage,'s23-council-first-grade');
    await youngContext.close();

    // Director: decision form.
    const directorContext = await browser.newContext({ ...info.project.use });
    guard.watchContext(directorContext);
    const directorPage = await directorContext.newPage();
    await authenticator(directorContext,directorPage);
    await staffSignIn(directorPage,setupLink(data.director));
    await capture(directorPage,'s02-home-director-no-classes');
    await button(directorPage,'Дисциплински поступци').click();
    await expect(directorPage.getByText('Укор директора').first()).toBeVisible();
    await capture(directorPage,'s22-discipline-director');
    await directorContext.close();

    // Family side.
    const invite = seedGuardian(data.students[1].id,{ name:['Тања','Искрић'] });
    sqlMany([
      ["insert into memberships(school_id,user_id,role) values($1,$2,'guardian') on conflict do nothing",[data.school,invite.parent]],
    ]);
    const family = await browser.newContext({ ...info.project.use });
    guard.watchContext(family);
    // A conversation opened a moment ago may not have reached the read replica yet (TC-13); the page retries.
    guard.allow(/status of 404 .*message-threads/);
    const familyPage = await family.newPage();
    await authenticator(family,familyPage);
    const secondName = PUPILS[1].join(' ');
    seedLesson({ assignment:data.assignment,classId:data.classId,teacher:data.teacher,period:3,topic:'Вежбање',absent:[data.students[1].id] });
    await parentSignIn(familyPage,invite.invite,secondName);
    await capture(familyPage,'s16-parent-summary');
    await button(familyPage,'Образложења изостанака').click();
    await button(familyPage,'Пошаљи оправдање').first().click();
    await familyPage.getByLabel('Разлог изостанка').selectOption('medical');
    await capture(familyPage,'s19-parent-justification');
    await button(familyPage,'Назад').click();
    await button(familyPage,'Школске обавезе').click();
    await expect(familyPage.getByText(/Збирка задатака/)).toBeVisible();
    await capture(familyPage,'s20-family-records');
    await button(familyPage,'Назад').click();
    await button(familyPage,'Поруке').click();
    await expect(button(familyPage,'Проба Проверић')).toBeVisible();
    await button(familyPage,'Проба Проверић').click();
    await expect(familyPage.getByLabel('Порука',{ exact:true })).toBeVisible();
    await capture(familyPage,'s39-messages-parent');
    await button(familyPage,'Безбедност').click();
    await expect(familyPage.getByLabel('Од',{ exact:true })).toBeVisible();
    await capture(familyPage,'s41-parent-security');
    await family.close();

    writeFileSync(resolve(folder,'..','findings-' + info.project.name + '.json'),JSON.stringify(findings,null,1));
    expect(blocking,'raw values or sideways page scroll').toEqual([]);
  });
});
