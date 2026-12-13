// CTX — School, year and class switcher in the top bar for staff of several schools, and
// KEY — hardware key for an administrator: the director plus a different coordinator or regional office.
// The author's cases are in m4-office.spec.mjs (`M4 staff switches school …`) and m3-keys-totp-recovery.spec.mjs (KEY-E1b).
import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,authenticator,staffSignIn,setupLink,scan,expectNoSideScroll,sql,sqlMany,one,today,YEAR,REGION } from './support/qa.mjs';
import { apiSession,call } from './support/m2.mjs';
import { office,scopeOf,seedRole,seedRegional,giveAddress,mailCount,button } from './support/m3.mjs';
import { ok,status,job } from './support/m4qa.mjs';

const nameOf = school => one('select name from schools where id=$1',[school]).name;
const header = page => page.getByRole('banner');
const switcher = page => header(page).getByRole('button',{ name:'Школа, година и одељење' });
const pickSchool = async (page,school) => {
  if (await switcher(page).getAttribute('aria-expanded') !== 'true') await switcher(page).click();
  await header(page).getByLabel('Школа',{ exact:true }).selectOption(school);
  await button(page,'Затвори избор').click();
};
const openRegister = async page => {
  await button(page,'Управа школе').click();
  await button(page,'Матична књига').click();
  await expect(page.getByRole('heading',{ name:'Матична књига',exact:true })).toBeVisible();
};
async function enrol(page,first,last,classId) {
  await button(page,'Упиши ученика').click();
  await page.getByLabel('Име',{ exact:true }).fill(first);
  await page.getByLabel('Презиме',{ exact:true }).fill(last);
  await page.getByLabel('ЈОБ',{ exact:true }).fill(job());
  await page.getByLabel('Одељење',{ exact:true }).selectOption(classId);
}
const schoolOfPupil = last => one('select school_id from students where last_name=$1',[last])?.school_id;

test.describe('CTX school context',() => {
  test('CTX-E1 a secretary of two schools writes into the school chosen in the top bar; changing the school empties a half-filled form',async ({ page,context }) => {
    test.setTimeout(120000);
    const b = seedTeacher(),c = seedTeacher();
    const secretary = seedRole(b.school,'secretary',['Двојна','Секретарка']);
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'secretary')",[c.school,secretary.id]);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(secretary.id));
    await pickSchool(page,c.school);
    await expect(switcher(page)).toHaveText(nameOf(c.school));
    await openRegister(page);
    await expect(page.getByRole('main').getByRole('combobox',{ name:'Школа',exact:true })).toHaveValue(c.school);
    const lastC = 'Цеовић' + randomUUID().slice(0,6);
    await enrol(page,'Мина',lastC,c.classId);
    await button(page,'Сачувај упис').click();
    await expect(page.getByRole('heading',{ name:'Мина ' + lastC })).toBeVisible();
    expect(schoolOfPupil(lastC)).toBe(c.school);
    // Half-filled form for school C, then the school changes in the top bar.
    await button(page,'Списак ученика').click();
    const lastB = 'Беовић' + randomUUID().slice(0,6);
    await enrol(page,'Вук',lastB,c.classId);
    await pickSchool(page,b.school);
    await expect(switcher(page)).toHaveText(nameOf(b.school));
    await expect(page.getByRole('main').getByRole('combobox',{ name:'Школа',exact:true })).toHaveValue(b.school);
    await expect(page.getByLabel('Презиме',{ exact:true }),'the form of the other school is gone').toHaveCount(0);
    await expect(page.getByRole('table')).toContainText(b.students[0].last_name);
    await expect(page.getByRole('table')).not.toContainText(lastC);
    await enrol(page,'Вук',lastB,b.classId);
    await expect(page.getByLabel('Одељење',{ exact:true }).locator('option'),'only classes of the chosen school').toHaveCount(2);
    await button(page,'Сачувај упис').click();
    await expect(page.getByRole('heading',{ name:'Вук ' + lastB })).toBeVisible();
    expect(schoolOfPupil(lastB)).toBe(b.school);
    expect(one('select count(*)::int as rows from students where last_name in ($1,$2)',[lastB,lastC]).rows).toBe(2);
  });

  test('CTX-E2 the top bar names the school the office is working in',async ({ page,context }) => {
    test.setTimeout(120000);
    // Teaches in school A, is the secretary of school B.
    const a = seedTeacher(),b = seedTeacher();
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'secretary')",[b.school,a.teacher]);
    await authenticator(context,page);
    await staffSignIn(page,a.setup);
    await expect(switcher(page)).toHaveText(nameOf(a.school));
    await openRegister(page);
    // The register on the screen belongs to school B (the only office this account has).
    await expect(page.getByRole('table')).toContainText(b.students[0].last_name);
    const last = 'Збуњић' + randomUUID().slice(0,6);
    await enrol(page,'Ана',last,b.classId);
    await button(page,'Сачувај упис').click();
    await expect(page.getByRole('heading',{ name:'Ана ' + last })).toBeVisible();
    expect(schoolOfPupil(last)).toBe(b.school);
    await expect(switcher(page),'the pupil was just enrolled in school B').toHaveText(nameOf(b.school),{ timeout:3000 });
  });

  test('CTX-E3 an earlier school year can be read in the register and documents; nothing can be written into it',async ({ request },info) => {
    test.skip(info.project.name !== 'desktop','adds and removes a school year; once is enough');
    const data = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const past = randomUUID();
    // Far from the demo year and from the past year another spec leaves behind: school years may not overlap.
    try {
      sqlMany([["set local session_replication_role='replica'"],
        [`insert into school_years(id,label,starts_on,term2_starts_on,ends_on,is_current)
          values($1,'2001/02','2001-09-03','2002-01-21','2002-06-14',false)`,[past]]]);
      const now = office(request,secretary,scopeOf(data)),then = office(request,secretary,{ school:data.school,year:past });
      const root = await ok(call(request,secretary,'GET','/school-office'));
      expect(root.years.map(year => year.label)).toContain('2001/02');
      expect(root.year.id).toBe(YEAR);
      for (const path of ['register','exams','documents']) expect(await status(then.get(path)),path + ' of the earlier year').toBe(200);
      expect((await ok(then.get('register'))).pupils,'no enrolments in that year').toEqual([]);
      for (const [path,input] of [
        ['register/enrol',{ id:randomUUID(),class:data.classId,job:job(),first:'А',last:'Б',date:today() }],
        ['register/leave',{ student:data.students[0].id,date:today(),status:'left',reason:'Проба' }],
        ['exams',{ period:randomUUID(),action:'create',kind:'class',term:'june',starts:today(),ends:today() }],
        ['documents/issue',{ student:data.students[0].id,form:'attestation',term:'1',script:'cyrl',id:randomUUID() }],
      ]) expect(await status(then.post(path,input)),path + ' into the earlier year').toBe(403);
      expect(await status(then.get('staff')),'screens outside the register stay on the current year').toBe(403);
    } finally {
      sqlMany([["set local session_replication_role='replica'"],['delete from school_years where id=$1',[past]]]);
    }
  });

  test('CTX-E4 the switcher with a long school name: keyboard, both scripts, 320 px, no axe findings; classes of the other school are not offered',async ({ page,context,mobile }) => {
    test.setTimeout(120000);
    const first = seedTeacher(),other = seedTeacher();
    const long = 'Основна школа „Проф. др Јован Јовановић Змај и браћа Рибникар” – издвојено одељење Доњи Милановац';
    sql('update schools set name=$2 where id=$1',[other.school,long]);
    sqlMany([["insert into memberships(school_id,user_id,role) values($1,$2,'teacher')",[other.school,first.teacher]],
      ['insert into teaching_assignments(school_id,class_id,subject_id,teacher_id) values($1,$2,$3,$4)',[other.school,other.classId,other.serbian,first.teacher]]]);
    await authenticator(context,page);
    await staffSignIn(page,first.setup);
    await switcher(page).focus();
    await page.keyboard.press('Enter');
    await expect(switcher(page)).toHaveAttribute('aria-expanded','true');
    const schoolSelect = header(page).getByLabel('Школа',{ exact:true });
    await schoolSelect.selectOption(other.school);
    await expect(switcher(page)).toHaveText(long);
    await expect(header(page).getByLabel('Одељење',{ exact:true }).locator('option'),'placeholder and the one class taught there').toHaveCount(2);
    await expect(page.getByRole('main').getByText('Српски језик',{ exact:true })).toBeVisible();
    await expect(page.getByRole('main').getByText(first.label,{ exact:true }),'the class of the first school is not on this list').toHaveCount(0);
    await expectNoSideScroll(page);
    await scan(page,'CTX switcher open, long name');
    // On a phone the open panel covers the script toggle (BUG-072): close it, change the script, open it again.
    if (mobile) await button(page,'Затвори избор').click();
    await button(page,'Latinica').click();
    if (mobile) await header(page).getByRole('button',{ name:'Škola, godina i odeljenje' }).click();
    const latinSwitcher = header(page).getByRole('button',{ name:'Škola, godina i odeljenje' });
    await expect(latinSwitcher).toHaveText(/Osnovna škola „Prof\. dr Jovan Jovanović Zmaj/);
    await expectNoSideScroll(page);
    await scan(page,'CTX switcher open, long name, Latin');
    if (mobile) for (const width of [320,360]) {
      await page.setViewportSize({ width,height:780 });
      await expectNoSideScroll(page);
    }
    await button(page,'Zatvori izbor').click();
    await expect(latinSwitcher).toHaveAttribute('aria-expanded','false');
    await expectNoSideScroll(page);
  });
});

test.describe('CTX school context on a phone',() => {
  test('CTX-E5 a long school name leaves the top bar usable on a phone: a compact bar, and the script toggle reachable while the switcher is open',async ({ page,context },info) => {
    test.skip(info.project.name !== 'mobile','phone layout');
    const data = seedTeacher();
    sql('update schools set name=$2 where id=$1',[data.school,'Основна школа „Проф. др Јован Јовановић Змај и браћа Рибникар” – издвојено одељење Доњи Милановац']);
    await authenticator(context,page);
    await staffSignIn(page,data.setup);
    const bar = await header(page).boundingBox();
    expect.soft(bar.height,'height of the top bar in CSS pixels on a 412 px wide phone').toBeLessThanOrEqual(120);
    await switcher(page).click();
    await button(page,'Latinica').click({ timeout:3000 });
    await expect(page.locator('html')).toHaveAttribute('lang','sr-Latn');
  });
});

test.describe('KEY hardware key for an administrator',() => {
  test('KEY-E1d a request expires after seven days and a new request can be approved',async ({request})=>{
    const data=seedTeacher();
    const secretary=seedRole(data.school,'secretary');
    giveAddress(secretary.id);
    const desk=office(request,apiSession(data.director),scopeOf(data));
    const coordinator=apiSession(data.coordinator);
    const start=()=>desk.post('hardware-requests',{user:secretary.id});
    const {id}=await ok(start());
    sql("update app.hardware_requests set requested_at=now()-interval '7 days' where id=$1",[id]);
    expect(await ok(desk.get('hardware-requests'))).toEqual([]);
    expect(await status(desk.post('hardware-requests/approve',{request:id},coordinator))).toBe(409);
    const replacement=await ok(start());
    expect(replacement.id).not.toBe(id);
    await ok(desk.post('hardware-requests/approve',{request:replacement.id},coordinator));
  });

  test('KEY-E1c one person holding two roles is never both sides of the approval',async ({ request }) => {
    const data = seedTeacher();
    const scope = scopeOf(data);
    const secretary = seedRole(data.school,'secretary');
    giveAddress(secretary.id);
    giveAddress(data.coordinator);
    // The same person is director and coordinator of the school.
    const both = seedRole(data.school,'director',['Дуња','Двострука']);
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'coordinator')",[data.school,both.id]);
    giveAddress(both.id);
    const desk = office(request,both,scope);
    const approve = (request_,who) => desk.post('hardware-requests/approve',{ request:request_ },who);
    const forSecretary = (await ok(desk.post('hardware-requests',{ user:secretary.id }))).id;
    expect(await status(approve(forSecretary)),'requested and approved by the same account').toBe(403);
    const own = (await ok(desk.post('hardware-requests',{ user:both.id }))).id;
    expect(await status(approve(own)),'own key, own approval').toBe(403);
    expect((await ok(desk.get('hardware-requests'))).every(row => row.can_approve === false)).toBe(true);
    // The recipient is also a coordinator.
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'coordinator')",[data.school,secretary.id]);
    expect(await status(approve(forSecretary,secretary)),'the recipient approves the own key').toBe(403);
    // A director who also sits in the regional office.
    const regional = seedRole(data.school,'director',['Раде','Регионалац']);
    sql("insert into memberships(user_id,region_id,role) values($1,$2,'region')",[regional.id,REGION]);
    const forCoordinator = (await ok(desk.post('hardware-requests',{ user:data.coordinator },regional))).id;
    expect(await status(approve(forCoordinator,regional)),'requested as director, approved as regional office').toBe(403);
    // Outsiders and roles that are not approvers.
    const outsiders = { 'coordinator of another school':apiSession(seedTeacher().coordinator),'regional office of another region':seedRegional({ outsider:true }),
      'second director':seedRole(data.school,'director'),pedagogue:seedRole(data.school,'pedagogue'),teacher:apiSession(data.teacher) };
    for (const [role,who] of Object.entries(outsiders)) expect(await status(approve(forSecretary,who)),role).toBe(403);
    expect(mailCount(data.school,'setup'),'no key link has left so far').toBe(0);
    // The requester stops being a director before anybody approves.
    sql("update memberships set active=false where user_id=$1 and role='director'",[regional.id]);
    expect(await status(approve(forCoordinator,seedRegional())),'the request of a former director').toBe(403);
    // Two different people: accepted, once.
    const coordinator = apiSession(data.coordinator);
    const twice = await Promise.all([approve(forSecretary,coordinator),approve(forSecretary,coordinator)]);
    expect(twice.map(response => response.status)).toEqual([200,200]);
    await ok(approve(own,seedRegional()));
    expect(mailCount(data.school,'setup')).toBe(2);
    expect(sql('select requested_by<>approved_by and user_id<>approved_by as distinct_people from app.hardware_requests where school_id=$1 and approved_at is not null',[data.school]))
      .toEqual([{ distinct_people:true },{ distinct_people:true }]);
    // Only a director can ask; a teacher is not a recipient of this procedure.
    expect(await status(desk.post('hardware-requests',{ user:secretary.id },coordinator))).toBe(403);
    expect(await status(desk.post('hardware-requests',{ user:data.teacher }))).toBe(403);
  });
});
