import { test,expect,seedTeacher,authenticator,setupLink,staffSignIn,sql,one,scan,m2Screenshot,expectOutbox } from './support/qa.mjs';
import { apiSession,call,push,applied,scopeOf,guardianSession,parentGet,proposeAll,termOf,today } from './support/m2.mjs';

const button = (page,name) => page.getByRole('button',{ name,exact:true });
async function closedCouncil(http) {
  const data = seedTeacher({ pupils:[['Ђорђе','Џајић']] });
  const teacher = apiSession(data.teacher);
  const scope = scopeOf(data);
  const [proposal] = await proposeAll(http,teacher,data);
  const id = await applied(http,teacher,scope,{ type:'council_open',classId:data.classId,term:1,date:today() });
  const close = { type:'council_close',council:id,minutes:'Оцене су утврђене на седници.',
    finals:[{ proposal_id:proposal,value:4 }],behaviour:[{ student_id:data.students[0].id,value:5 }] };
  await applied(http,teacher,scope,close);
  return { data,teacher,scope,id,close };
}

test('F05-R1 [BUG-020] reopen requires two distinct admins, audits the change, notifies parents and lets the teacher revise',async ({ request:http }) => {
  const { data,teacher,scope,id,close } = await closedCouncil(http);
  const director = apiSession(data.director);
  const coordinator = apiSession(data.coordinator);
  const unrelated = seedTeacher();
  const outside = apiSession(unrelated.director);
  const parent = guardianSession(data.students[0].id);
  const otherParent = guardianSession(unrelated.students[0].id);
  const path = '/children/'+data.students[0].id+'/schoolwork';
  const ask = { type:'council_reopen_request',council:id,reason:'Потребно је исправити закључну оцену.' };
  expect((await parentGet(http,parent,path,result=>result.body?.finals?.length===1)).body.finals).toHaveLength(1);
  expect((await call(http,teacher,'GET','/council-administration')).status).toBe(403);
  expect((await call(http,parent,'GET','/council-administration')).status).toBe(404);
  expect((await call(http,director,'GET','/council-administration?unexpected=true')).status).toBe(400);
  const foreign = await call(http,outside,'GET','/council-administration');
  expect(foreign.body.councils).toEqual([]);

  for (const actor of [teacher,coordinator]) expect((await push(http,actor,scope,ask)).status).toBe('rejected');
  expect((await push(http,outside,scopeOf(unrelated),ask)).status).toBe('rejected');
  expect((await push(http,director,scope,{ ...ask,reason:'   ' })).reason).toBe('invalid_operation');
  const idOfRequest = await applied(http,director,scope,ask);
  expect((await push(http,director,scope,ask)).status).toBe('rejected');
  expect(one('select status from class_council_sessions where id=$1',[id]).status).toBe('closed');

  const approve = { type:'council_reopen_approve',request:idOfRequest };
  for (const actor of [teacher,director]) expect((await push(http,actor,scope,approve)).status).toBe('rejected');
  expect((await push(http,outside,scopeOf(unrelated),approve)).status).toBe('rejected');
  sql("insert into memberships(school_id,user_id,role) values($1,$2,'coordinator')",[data.school,data.director]);
  expect((await push(http,director,scope,approve)).status,'the same person with both roles').toBe('rejected');
  const approved = await push(http,coordinator,scope,approve);
  expect(approved.status).toBe('applied');
  expect((await call(http,coordinator,'POST','/sync/push',{ operations:[approved.op] })).body.results[0].status).toBe('applied');
  expect((await push(http,coordinator,scope,approve)).status).toBe('rejected');
  expect(sql('select actor_id,action from audit_log where table_name=$1 and row_id=$2 order by id',
    ['council_reopen_requests',idOfRequest])).toEqual([{ actor_id:data.director,action:'insert' },{ actor_id:data.coordinator,action:'update' }]);
  const notices = await parentGet(http,parent,'/notifications',result=>result.body?.some?.(row=>row.kind==='term_results_revising'));
  expect(notices.body.filter(row=>row.kind==='term_results_revising')).toHaveLength(1);
  expect((await parentGet(http,otherParent,'/notifications')).body).toEqual([]);
  const revising = await parentGet(http,parent,path,result=>result.body?.revising?.includes('1'));
  expect(revising.body).toMatchObject({ finals:[],behaviour:[],revising:['1'] });

  await applied(http,teacher,scope,{ type:'proposal_update',assignment:data.assignment,term:1,student:data.students[0].id,value:5 });
  await applied(http,teacher,scope,{ ...close,finals:[{ ...close.finals[0],value:5 }] });
  const revised = await parentGet(http,parent,path,result=>result.body?.finals?.some?.(row=>row.final_value===5));
  expect(revised.body.revising).toEqual([]);
});

test('F05-R2 [BUG-020] the next term blocks new requests and pending approvals',async ({ request:http }) => {
  const { data,scope,id } = await closedCouncil(http);
  const director = apiSession(data.director);
  const coordinator = apiSession(data.coordinator);
  const ask = { type:'council_reopen_request',council:id,reason:'Потребно је проверити записник.' };
  const request = await applied(http,director,scope,ask);
  const year = termOf();
  try {
    sql('update school_years set term2_starts_on=$2 where id=$1',[scope.year,today()]);
    expect((await push(http,director,scope,ask)).reason).toMatch(/^council_reopen_until:/);
    expect((await push(http,coordinator,scope,{ type:'council_reopen_approve',request })).reason).toMatch(/^council_reopen_until:/);
    expect(one('select status from class_council_sessions where id=$1',[id]).status).toBe('closed');
  } finally {
    sql('update school_years set term2_starts_on=$2 where id=$1',[scope.year,year.term2]);
  }
});

test('F05-R3 [BUG-020] director requests reopening in the admin view and the coordinator approves',async ({ page,context,browser,guard,request:http },info) => {
  const { data } = await closedCouncil(http);
  await authenticator(context,page);
  await staffSignIn(page,setupLink(data.director));
  await button(page,'Управљање полугодиштима').click();
  await expect(page.getByText('верификовати по правилнику',{ exact:false })).toHaveCount(2);
  await button(page,'Затражи поновно отварање').click();
  await page.getByLabel('Разлог поновног отварања').fill('Потребно је проверити закључну оцену из математике.');
  await scan(page,'Council reopen request');
  await m2Screenshot(page,info,'s23-reopen-request');
  await button(page,'Пошаљи захтев').click();
  await expectOutbox(page,['applied']);
  await expect(page.getByText('Чека одобрење координатора')).toBeVisible();
  await expect(button(page,'Одобри поновно отварање')).toHaveCount(0);

  const coordinator = await browser.newContext({ ...info.project.use });
  guard.watchContext(coordinator);
  try {
    const approval = await coordinator.newPage();
    await authenticator(coordinator,approval);
    await staffSignIn(approval,setupLink(data.coordinator));
    await button(approval,'Управљање полугодиштима').click();
    await expect(button(approval,'Одобри поновно отварање')).toBeVisible();
    await scan(approval,'Council reopen approval');
    await m2Screenshot(approval,info,'s23-reopen-approval');
    approval.once('dialog',dialog=>dialog.accept());
    await button(approval,'Одобри поновно отварање').click();
    await expectOutbox(approval,['applied']);
    await expect(approval.getByText('Полугодиште је поново отворено.')).toBeVisible();
    await m2Screenshot(approval,info,'s23-reopened');
  } finally {
    await coordinator.close();
  }
});
