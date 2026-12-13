// F16 (M3 part) — after an account takeover the director asks for everything from the
// compromised session to be undone and the coordinator approves (S42). Review round 1 of M3.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,authenticator,staffSignIn,setupLink,sql,one,scan,expectNoSideScroll,auditOk,YEAR } from './support/qa.mjs';
import { apiSession,call,push,applied,today,proposeAll,guardianSession } from './support/m2.mjs';
import { scopeOf,office,seedRole,rollbackSession,logout,secondPerson,openOffice,button } from './support/m3.mjs';

function school(options) {
  const data = seedTeacher(options);
  return { data,scope:scopeOf(data),teacher:apiSession(data.teacher),director:apiSession(data.director),coordinator:apiSession(data.coordinator) };
}
const grade = (request,ctx,pupil = 0,value = 1) => push(request,ctx.teacher,ctx.scope,
  { type:'grade',assignment:ctx.data.assignment,student:ctx.data.students[pupil].id,value,kind:'oral',date:today(),note:'Упис из преузете пријаве' });
const lesson = (request,ctx,period,absences = []) => push(request,ctx.teacher,ctx.scope,
  { type:'lesson',assignment:ctx.data.assignment,date:today(),period,block:false,topic:'Час из преузете пријаве',absences });
const deleted = (table,id) => one('select (deleted_at is not null) as gone from ' + table + ' where id=$1',[id]).gone;

test.describe('F16 rollback of a compromised session',() => {
  test('F16-R1 the director asks on the audit screen, the coordinator approves, the records are withdrawn and the chain verifies',async ({ page,context,browser,request,guard },info) => {
    test.setTimeout(180000);
    const ctx = school();
    const first = await grade(request,ctx,0);
    const hour = await lesson(request,ctx,2,[ctx.data.students[1].id]);
    expect([first.status,hour.status]).toEqual(['applied','applied']);
    await logout(request,ctx.teacher);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(ctx.data.director));
    await openOffice(page,'Траг измена');
    await expect(page.getByText('Школски траг је проверен.')).toBeVisible({ timeout:30000 });
    await scan(page,'S42 audit viewer');
    await expectNoSideScroll(page);
    const entry = page.getByRole('listitem').filter({ hasText:'Оцене · Додато' });
    await expect(entry).toHaveCount(1);
    await entry.getByText('Детаљи измене').click();
    await expect(entry.getByRole('table')).toContainText('Вредност');
    await expect(entry,'free text is not shown').not.toContainText('Упис из преузете пријаве');
    await entry.getByRole('button',{ name:'Измене из ове пријаве' }).click();
    await expect(page.getByRole('listitem').filter({ hasText:'Проба Проверић' })).toHaveCount(3);
    await expect(page.getByRole('listitem').filter({ hasText:'Нина Директорић' })).toHaveCount(0);
    await page.getByLabel('Врста записа').selectOption({ label:'Оцене' });
    await button(page,'Примени филтере').click();
    await expect(page.getByRole('listitem').filter({ hasText:'Оцене · Додато' })).toHaveCount(1);
    await page.getByRole('button',{ name:'Затражи враћање промена' }).first().click();
    await page.getByLabel('Разлог').fill('Наставник је пријавио да пријава није његова.');
    await scan(page,'S42 rollback request');
    await page.getByLabel('Власник налога је пријавио преузимање ове пријаве.').check();
    await button(page,'Пошаљи захтев').click();
    await expect(page.getByText(/На чекању/)).toBeVisible();
    await expect(button(page,'Одобри враћање'),'the director cannot approve their own request').toHaveCount(0);

    const second = await secondPerson(browser,guard,info,ctx.data.coordinator);
    await openOffice(second.page,'Траг измена');
    await expect(second.page.getByText('Школски траг је проверен.')).toBeVisible({ timeout:30000 });
    await button(second.page,'Одобри враћање').click();
    await scan(second.page,'S42 rollback approval');
    await button(second.page,'Потврди враћање').click();
    await expect(second.page.getByText(/Промене враћене · 3/)).toBeVisible();
    await second.context.close();

    expect(deleted('grades',first.id)).toBe(true);
    expect(deleted('lessons',hour.id)).toBe(true);
    expect(one('select count(*)::int as live from absences where lesson_id=$1 and deleted_at is null',[hour.id]).live).toBe(0);
    await expect.poll(() => auditOk(ctx.data.school),{ timeout:30000 }).toBe(true);
    // The compensating changes are signed by the approver, and the request itself is in the trail.
    const trail = sql(`select table_name,action,actor_id from audit_log where school_id=$1 and (action='update' or table_name='session_rollbacks') order by id`,[ctx.data.school]);
    expect(trail.filter(row => row.table_name !== 'session_rollbacks').every(row => row.actor_id === ctx.data.coordinator)).toBe(true);
    expect(trail.filter(row => row.table_name === 'session_rollbacks').map(row => row.action)).toEqual(['insert','update']);
  });

  test('F16-R2 two different people: the roles cannot be swapped, merged or borrowed from another school',async ({ request }) => {
    const ctx = school();
    const other = school();
    const both = seedRole(ctx.data.school,'director',['Оба','Улогић']);
    sql("insert into memberships(school_id,user_id,role) values($1,$2,'coordinator')",[ctx.data.school,both.id]);
    await grade(request,ctx);
    await logout(request,ctx.teacher);
    const ask = { session:ctx.teacher.session,reason:'Преузет налог',reported:true };
    const desk = office(request,ctx.director,ctx.scope);
    for (const [name,who] of [['coordinator',ctx.coordinator],['teacher',apiSession(ctx.data.teacher)],['pedagogue',seedRole(ctx.data.school,'pedagogue')],
      ['director of another school',other.director]]) {
      expect((await desk.post('rollback',ask,who)).status,name + ' asks').toBe(403);
    }
    expect((await desk.post('rollback',{ ...ask,reason:' ' })).status).toBe(400);
    const own = await desk.post('rollback',ask,both);
    expect(own.status).toBe(200);
    expect((await desk.post('rollback',ask)).body.id,'one request per session').toBe(own.body.id);
    await expect.poll(async () => (await desk.get('audit')).body.status.staff,{ timeout:30000 }).toBe(true);
    const approve = who => desk.post('rollback/approve',{ request:own.body.id },who);
    expect((await approve(both)).status,'the requester, who is also a coordinator').toBe(403);
    expect((await approve(ctx.director)).status,'a director').toBe(403);
    expect((await approve(other.coordinator)).status,'a coordinator of another school').toBe(403);
    expect((await call(request,other.coordinator,'POST','/school-office/rollback/approve',{ ...other.scope,request:own.body.id })).status,
      'the request under another school').toBe(403);
    expect(one('select approved_at from app.session_rollbacks where id=$1',[own.body.id]).approved_at).toBeNull();
    expect((await approve(ctx.coordinator)).body).toEqual({ changes:1 });
    expect((await approve(ctx.coordinator)).body,'a second approval changes nothing').toEqual({ changes:1 });
    expect(one("select count(*)::int as count from audit_log where school_id=$1 and table_name='grades' and action='update'",[ctx.data.school]).count).toBe(1);
  });

  test('F16-R3 only a closed staff session of this school can be rolled back',async ({ request }) => {
    const ctx = school();
    const other = school();
    await grade(request,ctx);
    await grade(request,other);
    await logout(request,other.teacher);
    const desk = office(request,ctx.director,ctx.scope);
    const parent = guardianSession(ctx.data.students[0].id);
    for (const [name,session] of [['a session that is still open',ctx.teacher.session],['a session of another school',other.teacher.session],
      ['an unknown session',randomUUID()],['a parent session',parent.session],['a session without changes',ctx.coordinator.session]]) {
      expect((await desk.post('rollback',{ session,reason:'Провера',reported:true })).status,name).toBe(409);
    }
    expect(one('select count(*)::int as count from app.session_rollbacks where school_id=$1',[ctx.data.school]).count).toBe(0);
  });

  test('F16-R4 a term that was closed in the meantime stops the rollback and nothing changes',async ({ request }) => {
    const ctx = school({ pupils:[['Ђорђе','Џајић']] });
    const first = await grade(request,ctx);
    await logout(request,ctx.teacher);
    const again = apiSession(ctx.data.teacher);
    const [proposal] = await proposeAll(request,again,ctx.data);
    const council = await applied(request,again,ctx.scope,{ type:'council_open',classId:ctx.data.classId,term:1,date:today() });
    await applied(request,again,ctx.scope,{ type:'council_close',council,minutes:'Оцене су утврђене на седници.',
      finals:[{ proposal_id:proposal,value:4 }],behaviour:[{ student_id:ctx.data.students[0].id,value:5 }] });
    const result = await rollbackSession(request,ctx,ctx.teacher.session);
    expect(result.approved.status).toBe(409);
    expect(deleted('grades',first.id)).toBe(false);
    expect(one('select approved_at from app.session_rollbacks where id=$1',[result.asked.body.id]).approved_at).toBeNull();
  });

  test('F16-R5 a later absence decision is preserved while unrelated items are restored',async ({ request }) => {
    const ctx = school();
    const hour = await lesson(request,ctx,3,[ctx.data.students[0].id,ctx.data.students[1].id]);
    await logout(request,ctx.teacher);
    const again = apiSession(ctx.data.teacher);
    const absence = one('select id from absences where lesson_id=$1 and student_id=$2',[hour.id,ctx.data.students[0].id]).id;
    await applied(request,again,ctx.scope,{ type:'absence_decision',absence,decision:'justified' });
    const result = await rollbackSession(request,ctx,ctx.teacher.session);
    expect(result.approved.body).toEqual({changes:1});
    expect(one('select status::text,deleted_at from absences where id=$1',[absence])).toEqual({ status:'justified',deleted_at:null });
    expect(deleted('lessons',hour.id)).toBe(false);
  });

  test('F16-R6 a later correction of a grade from the session stops the rollback',async ({ request }) => {
    const ctx = school();
    const first = await grade(request,ctx,0,1);
    await logout(request,ctx.teacher);
    const again = apiSession(ctx.data.teacher);
    const fix = await push(request,again,ctx.scope,{ type:'grade',assignment:ctx.data.assignment,student:ctx.data.students[0].id,value:4,kind:'oral',date:today(),corrects:first.id });
    expect(fix.status).toBe('applied');
    const result = await rollbackSession(request,ctx,ctx.teacher.session);
    expect(result.approved.status).toBe(409);
    expect(deleted('grades',first.id)).toBe(false);
    expect(deleted('grades',fix.id)).toBe(false);
  });

  test('F16-R7 a lesson topic changed in the session goes back to the earlier text',async ({ request }) => {
    const ctx = school();
    const before = apiSession(ctx.data.teacher);
    const hour = await push(request,before,ctx.scope,{ type:'lesson',assignment:ctx.data.assignment,date:today(),period:4,block:false,topic:'Разломци',absences:[] });
    expect(hour.status).toBe('applied');
    const change = await push(request,ctx.teacher,ctx.scope,{ type:'lesson_update',assignment:ctx.data.assignment,lesson:hour.id,topic:'Измењено из преузете пријаве' });
    expect(change.status).toBe('applied');
    await logout(request,ctx.teacher);
    const result = await rollbackSession(request,ctx,ctx.teacher.session);
    expect(result.approved.body).toEqual({ changes:1 });
    expect(one('select topic,deleted_at from lessons where id=$1',[hour.id])).toEqual({ topic:'Разломци',deleted_at:null });
    expect(auditOk(ctx.data.school)).toBe(true);
  });

  test('F16-R8 a session in which the intruder also deleted a grade can be rolled back',async ({ request }) => {
    const ctx = school();
    const before = apiSession(ctx.data.teacher);
    const honest = await push(request,before,ctx.scope,{ type:'grade',assignment:ctx.data.assignment,student:ctx.data.students[2].id,value:5,kind:'oral',date:today() });
    const planted = await grade(request,ctx,0,1);
    const removal = await push(request,ctx.teacher,ctx.scope,{ type:'grade_delete',assignment:ctx.data.assignment,grade:honest.id,reason:'Брисање из преузете пријаве' });
    expect([honest.status,planted.status,removal.status]).toEqual(['applied','applied','applied']);
    await logout(request,ctx.teacher);
    const result = await rollbackSession(request,ctx,ctx.teacher.session);
      expect(result.approved.status).toBe(200);
    expect(deleted('grades',planted.id),'the planted grade is withdrawn').toBe(true);
    expect(deleted('grades',honest.id),'the deleted grade is back').toBe(false);
  });

  test('F16-R9 the rest of the session can still be rolled back after the teacher removed one planted grade by hand',async ({ request }) => {
    const ctx = school();
    const one_ = await grade(request,ctx,0,1);
    const two = await grade(request,ctx,1,1);
    await logout(request,ctx.teacher);
    const again = apiSession(ctx.data.teacher);
    expect((await push(request,again,ctx.scope,{ type:'grade_delete',assignment:ctx.data.assignment,grade:two.id,reason:'Нисам ја уписао ову оцену' })).status).toBe('applied');
    const result = await rollbackSession(request,ctx,ctx.teacher.session);
    expect(result.approved.status).toBe(200);
    expect(deleted('grades',one_.id)).toBe(true);
  });

  test('F16-R9b the plan permits a selected absence decision and preserves an unselected grade',async ({request})=>{
    const ctx=school();
    const honest=apiSession(ctx.data.teacher);
    const lesson=await applied(request,honest,ctx.scope,{type:'lesson',assignment:ctx.data.assignment,
      date:today(),period:6,block:false,topic:'Час',absences:[ctx.data.students[0].id]});
    const absence=one('select id from absences where lesson_id=$1',[lesson]).id;
    const planted=await grade(request,ctx);
    await applied(request,ctx.teacher,ctx.scope,{type:'absence_decision',absence,decision:'justified'});
    await logout(request,ctx.teacher);
    const directors=office(request,ctx.director,ctx.scope);
    expect((await directors.post('rollback',{session:ctx.teacher.session,reason:'Преузет налог'})).status).toBe(409);
    const ask=await directors.post('rollback',{session:ctx.teacher.session,reason:'Преузет налог',reported:true});
    const desk=office(request,ctx.coordinator,ctx.scope);
    const requestId=ask.body.id;
    const plan=(await desk.get('rollback/plan',{request:requestId})).body;
    const item=plan.find(item=>item.table==='absences');
    expect(item).toMatchObject({status:'ready',payload:[{status:'justified'},{status:'unresolved'}]});
    await expect.poll(async ()=>(await desk.get('audit')).body.status.staff,{timeout:30000}).toBe(true);
    expect((await desk.post('rollback/approve',{request:requestId,items:[item.id]})).body).toEqual({changes:1});
    expect(one('select status from absences where id=$1',[absence]).status).toBe('unresolved');
    expect(deleted('grades',planted.id)).toBe(false);
    expect(auditOk(ctx.data.school)).toBe(true);
  });

  test('F16-R10 school-office changes made from a compromised coordinator session can be rolled back',async ({ request }) => {
    const ctx = school();
    const intruder = apiSession(ctx.data.coordinator);
    expect((await office(request,intruder,ctx.scope).post('calendar',{ date:today(),kind:'holiday' })).status).toBe(200);
    await logout(request,intruder);
    const approver = seedRole(ctx.data.school,'coordinator',['Друга','Координаторић']);
    const result = await rollbackSession(request,{ ...ctx,coordinator:approver },intruder.session);
    expect(result.asked.status).toBe(200);
    expect(result.approved.status).toBe(200);
    expect(one('select count(*)::int as count from calendar_days where school_id=$1',[ctx.data.school]).count).toBe(0);
  });

  test('F16-R11 the coordinator sees why a rollback was refused',async ({ page,context,request,guard }) => {
    guard.allow(/status of 409/);
    const ctx = school();
    await grade(request,ctx,0,1);
    const second = await grade(request,ctx,1,1);
    await push(request,ctx.teacher,ctx.scope,{ type:'grade_delete',assignment:ctx.data.assignment,grade:second.id,reason:'Брисање' });
    await logout(request,ctx.teacher);
    const desk = office(request,ctx.director,ctx.scope);
    expect((await desk.post('rollback',{ session:ctx.teacher.session,reason:'Преузет налог',reported:true })).status).toBe(200);
    await expect.poll(async () => (await desk.get('audit')).body.status.staff,{ timeout:30000 }).toBe(true);
    await authenticator(context,page);
    await staffSignIn(page,setupLink(ctx.data.coordinator));
    await openOffice(page,'Траг измена');
    await expect(page.getByText('Школски траг је проверен.')).toBeVisible({ timeout:30000 });
    await button(page,'Одобри враћање').click();
    await expect(page.getByText('Преузет налог')).toBeVisible();
    await expect(page.getByText(/Може да се врати/).first()).toBeVisible();
    await button(page,'Потврди враћање').click();
    await expect(page.getByRole('status')).not.toHaveText('Проверите датуме и могуће преклапање записа.');
    await expect(page.getByRole('status')).toContainText(/пријав|ручн|запис/i);
  });

  test('F16-R12 the audit screen and its CSV show no free text, health data or confidential notes',async ({ page,context,request }) => {
    const ctx = school({ pupils:[['=cmd|calc','Белић'],['Ана','Анић']] });
    sql("update users set first_name='=HYPERLINK(1)',last_name='+Проверић' where id=$1",[ctx.data.teacher]);
    await grade(request,ctx,0,2);
    await lesson(request,ctx,5,[ctx.data.students[1].id]);
    const pedagogue = seedRole(ctx.data.school,'pedagogue');
    expect((await office(request,pedagogue,ctx.scope).post('support',{ student:ctx.data.students[1].id,flagged:true,note:'Поверљив разговор са породицом' })).status).toBe(200);
    const desk = office(request,ctx.director,ctx.scope);
    const body = (await desk.get('audit')).body;
    const raw = JSON.stringify(body);
    for (const secret of ['Упис из преузете пријаве','Час из преузете пријаве','Поверљив разговор','"note"','"topic"','"body"','"first_name":"Ана"']) {
      expect(raw,'audit answer contains ' + secret).not.toContain(secret);
    }
    const allowed = new Set(['value','status','action','period_no','lesson_date','graded_on','shift','grade_level','label','kind','day','follows_weekday',
      'weekday','room','workload','starts_on','ends_on','week','operation_count','created_at','deleted_at','approved_at','version','graded_numerically','short_name','is_block']);
    for (const row of body.rows) for (const part of row.payload ?? []) for (const key of Object.keys(part ?? {})) expect(allowed.has(key),'payload field ' + key).toBe(true);
    expect(body.rows.find(row => row.table_name === 'support_notes').payload ?? null).toBeNull();
    await authenticator(context,page);
    await staffSignIn(page,setupLink(ctx.data.director));
    await openOffice(page,'Траг измена');
    await expect(page.getByText('Школски траг је проверен.')).toBeVisible({ timeout:30000 });
    const download = page.waitForEvent('download');
    await button(page,'Преузми приказане редове као CSV').click();
    const file = readFileSync(await (await download).path(),'utf8');
    expect(file.charCodeAt(0)).toBe(0xFEFF);
    const lines = file.slice(1).split('\r\n');
    expect(lines[0]).toBe('"Време","Налог","Уређај","Радња","Запис","Пријава"');
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) for (const cell of line.slice(1,-1).split('","')) expect(cell,'no cell starts a formula').not.toMatch(/^[\s]*[=+@-]/);
    expect(file).toContain(`"'=HYPERLINK(1) +Проверић"`);
    expect(file).not.toContain('Поверљив');
    expect(file).not.toContain('=cmd|calc');
  });

  test('F16-R14 times in the change details are shown as local date and time',async ({ page,context,request }) => {
    const ctx = school();
    const first = await grade(request,ctx,0,2);
    expect((await push(request,ctx.teacher,ctx.scope,{ type:'grade_delete',assignment:ctx.data.assignment,grade:first.id,reason:'Грешка у упису' })).status).toBe('applied');
    await authenticator(context,page);
    await staffSignIn(page,setupLink(ctx.data.director));
    await openOffice(page,'Траг измена');
    const entry = page.getByRole('listitem').filter({ hasText:'Оцене · Измењено' });
    await entry.getByText('Детаљи измене').click();
    await expect(entry.getByRole('table')).toContainText('Време брисања');
    // Today: „2026-12-13T11:32:28.004808+00:00”, in UTC and with microseconds.
    await expect(entry.getByRole('table')).not.toContainText(/\d{4}-\d{2}-\d{2}T\d{2}:/);
  });

  test('F16-R13 audit filters, paging and roles',async ({ request }) => {
    const ctx = school();
    const other = school();
    for (let index = 0;index < 4;index++) await grade(request,ctx,index,3);
    const desk = office(request,ctx.director,ctx.scope);
    const all = (await desk.get('audit')).body;
    expect(all.rows.length).toBeGreaterThan(20);
    expect((await desk.get('audit',{ type:'grades' })).body.rows).toHaveLength(4);
    expect((await desk.get('audit',{ session:ctx.teacher.session })).body.rows).toHaveLength(4);
    expect((await desk.get('audit',{ actor:ctx.data.teacher,type:'grades' })).body.rows).toHaveLength(4);
    expect((await desk.get('audit',{ class:ctx.data.classId,type:'grades' })).body.rows).toHaveLength(4);
    expect((await desk.get('audit',{ class:other.data.classId })).body.rows).toHaveLength(0);
    expect((await desk.get('audit',{ type:'grades',from:today(),to:today() })).body.rows).toHaveLength(4);
    expect((await desk.get('audit',{ type:'grades',to:'2020-01-01' })).body.rows).toHaveLength(0);
    const newest = all.rows[0].id;
    expect((await desk.get('audit',{ before:newest })).body.rows[0].id).not.toBe(newest);
    for (const bad of [{ before:'0' },{ before:'abc' },{ from:'2026-13-40' },{ from:today(),to:'2020-01-01' },{ type:'users' },{ session:'x' },{ extra:'1' }]) {
      expect((await desk.get('audit',bad)).status,JSON.stringify(bad)).toBe(400);
    }
    for (const [name,who,status] of [['coordinator',ctx.coordinator,200],['teacher',ctx.teacher,403],['pedagogue',seedRole(ctx.data.school,'pedagogue'),403],
      ['secretary',seedRole(ctx.data.school,'secretary'),403],['director of another school',other.director,403]]) {
      expect((await desk.get('audit',{},who)).status,name).toBe(status);
    }
  });
});
