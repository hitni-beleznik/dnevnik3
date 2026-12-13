// F13 — Public documents (S27): content from closed-term finals, serial numbers, duplicates,
// cancellation by the director, PDF from the worker, and who can reach a document.
// The author's happy path is in m4-office.spec.mjs (`F13 PDF snapshots …`).
import { randomUUID } from 'node:crypto';
import { test,expect,seedTeacher,acceptedGuardian,sql,sqlMany,one,origin,compose } from './support/qa.mjs';
import { apiSession,call,parentGet } from './support/m2.mjs';
import { office,scopeOf,seedRole,seedRegional } from './support/m3.mjs';
import { ok,status,job,addSubject,closedCouncil,pdfOf,savePdf,pages } from './support/m4qa.mjs';

function school(request,options) {
  const data = seedTeacher(options);
  const secretary = seedRole(data.school,'secretary');
  const director = apiSession(data.director);
  const desk = office(request,secretary,scopeOf(data));
  const issue = (input,who) => desk.post('documents/issue',{ form:'certificate',term:'2',script:'cyrl',id:randomUUID(),...input },who);
  const log = async () => (await ok(desk.get('documents'))).documents;
  return { data,secretary,director,desk,issue,log,scope:scopeOf(data) };
}
const preview = (desk,input,who) => desk.get('documents/preview',{ form:'certificate',term:'2',...input },who);

test.describe('F13 public documents',() => {
  test('F13-E1 a booklet or certificate takes only finals of a closed term: no council, an open council and a bare proposal give nothing',async ({ request }) => {
    const s = school(request);
    const { data } = s;
    const [pupil,second] = data.students;
    data.physics = addSubject(data,'Физика');
    data.civics = addSubject(data,'Грађанско васпитање',{ numeric:false });
    const forms = ['report_card','certificate'];
    for (const form of forms) expect(await status(preview(s.desk,{ student:pupil.id,form })),form + ' before any council').toBe(409);
    // An open council with proposals is not a closed term.
    const open = randomUUID();
    sqlMany([["set local session_replication_role='replica'"],
      [`insert into class_council_sessions(id,school_id,class_id,term,held_on,status) values($1,$2,$3,'2',current_date,'open')`,[open,data.school,data.classId]],
      [`insert into final_grades(school_id,class_id,student_id,subject_id,term,proposed_value,proposed_by) values($1,$2,$3,$4,'2',5,$5)`,
        [data.school,data.classId,pupil.id,data.math,data.teacher]]]);
    for (const form of forms) expect(await status(preview(s.desk,{ student:pupil.id,form })),form + ' with an open council').toBe(409);
    expect(await status(s.issue({ student:pupil.id }))).toBe(409);
    sqlMany([["set local session_replication_role='replica'"],['delete from final_grades where class_id=$1',[data.classId]],['delete from class_council_sessions where id=$1',[open]]]);

    closedCouncil(data,[[pupil.id,data.math,4],[pupil.id,data.physics,2],[second.id,data.math,5]],{ term:'1' });
    sqlMany([["set local session_replication_role='replica'"],
      [`insert into final_grades(school_id,class_id,student_id,subject_id,term,proposed_descriptive,final_descriptive,proposed_by,confirmed_by,confirmed_at,council_session_id)
        select $1,$2,$3,$4,'1','истиче се','истиче се',$5,$5,now(),id from class_council_sessions where class_id=$2 and term='1'`,
      [data.school,data.classId,pupil.id,data.civics,data.teacher]],
      // A proposal for the second term that no council has confirmed.
      [`insert into final_grades(school_id,class_id,student_id,subject_id,term,proposed_value,proposed_by) values($1,$2,$3,$4,'2',5,$5)`,
        [data.school,data.classId,pupil.id,data.math,data.teacher]]]);
    const first = await ok(preview(s.desk,{ student:pupil.id,form:'report_card',term:'1' }));
    expect(first.content.grades,'sorted by subject, descriptive finals as text').toEqual([
      { subject:'Грађанско васпитање',grade:'истиче се' },{ subject:'Математика',grade:'4' },{ subject:'Физика',grade:'2' }]);
    expect(first.content).toMatchObject({ name:pupil.first_name + ' ' + pupil.last_name,classLabel:data.label,term:'1',form:'report_card' });
    expect(first.demo).toBe(true);
    expect(await status(preview(s.desk,{ student:pupil.id,form:'certificate',term:'1' })),'a certificate is for the whole year').toBe(409);
    expect(await status(preview(s.desk,{ student:pupil.id,form:'report_card',term:'2' })),'the second term is not closed').toBe(409);
    expect(await status(preview(s.desk,{ student:data.students[2].id,form:'report_card',term:'1' })),'a pupil without finals').toBe(409);
    expect(await status(preview(s.desk,{ student:pupil.id,form:'diploma',term:'2' })),'no diploma in a primary school').toBe(409);
    expect(await status(preview(s.desk,{ student:randomUUID(),form:'attestation',term:'1' }))).toBe(409);
    for (const bad of [{ form:'passport' },{ term:'3' },{ student:'x' }]) expect(await status(preview(s.desk,{ student:pupil.id,...bad }))).toBe(400);
    // The issued document is a snapshot: a later change of the register does not change it.
    const issued = await ok(s.issue({ student:pupil.id,form:'report_card',term:'1' }));
    sqlMany([["set local session_replication_role='replica'"],['update final_grades set final_value=5 where student_id=$1 and subject_id=$2',[pupil.id,data.physics]]]);
    expect(one('select content from app.document_artifacts where id=$1',[issued.id]).content.grades[2]).toEqual({ subject:'Физика',grade:'2' });
  });

  test('F13-E2 serial numbers under load: 30 documents at once get 30 different numbers, one original per pupil, form and term',async ({ request }) => {
    const s = school(request,{ pupils:Array.from({ length:10 },(_,index) => ['Ученик','Број' + index]) });
    const { data } = s;
    closedCouncil(data,data.students.map(pupil => [pupil.id,data.math,3]));
    const commands = data.students.flatMap(pupil => ['certificate','report_card','attestation'].map(form => ({ student:pupil.id,form,id:randomUUID() })));
    const first = await Promise.all(commands.map(command => s.issue(command)));
    expect(first.map(response => response.status)).toEqual(commands.map(() => 200));
    const again = await Promise.all(commands.map(command => s.issue(command)));
    expect(again.map(response => response.body?.id)).toEqual(commands.map(command => command.id));
    const race = await Promise.all(Array.from({ length:8 },() => s.issue({ student:data.students[0].id,form:'certificate' })));
    expect(race.map(response => response.status),'the original exists; a second one is refused').toEqual(race.map(() => 409));
    const log = await s.log();
    expect(log).toHaveLength(30);
    for (const form of ['certificate','report_card','attestation']) {
      expect(log.filter(row=>row.form_type===form).map(row=>Number(row.serial_no)).sort((a,b)=>a-b))
        .toEqual(Array.from({length:10},(_,i)=>i+1));
    }
    expect(one(`select count(*)::int as rows from (select school_id,form_type,school_year_id,serial_no from document_serials
      group by 1,2,3,4 having count(*)>1) twice`).rows,'no number twice within a school, form and year').toBe(0);
    // A command id cannot be reused for another pupil or form.
    expect(await status(s.issue({ student:data.students[1].id,form:'certificate',id:commands[0].id }))).toBe(409);
    for (const [who,code] of [[s.director,403],[apiSession(data.coordinator),403],[apiSession(data.teacher),403]])
      expect(await status(s.issue({ student:data.students[0].id,form:'attestation',term:'1' },who)),'only the secretary issues').toBe(code);
  });

  test('F13-E3 cancellation: the director only, with a reason, once; the number stays in the log and a new original gets a new number',async ({ request },info) => {
    test.setTimeout(150000);
    const s = school(request);
    const { data } = s;
    const pupil = data.students[0];
    closedCouncil(data,[[pupil.id,data.math,4]]);
    const { id } = await ok(s.issue({ student:pupil.id }));
    const before = await pdfOf(request,s.secretary,s.scope,id);
    const cancel = (input,who = s.director) => s.desk.post('documents/cancel',{ id,reason:'Погрешно уписана оцена.',...input },who);
    const other = seedTeacher();
    for (const [role,who] of Object.entries({ secretary:s.secretary,coordinator:apiSession(data.coordinator),teacher:apiSession(data.teacher),
      pedagogue:seedRole(data.school,'pedagogue'),region:seedRegional(),'director of another school':apiSession(other.director) }))
      expect(await status(cancel({},who)),role).toBe(403);
    expect(await status(office(request,apiSession(other.director),scopeOf(other)).post('documents/cancel',{ id,reason:'Туђи документ.' })),'through the own school').toBe(403);
    for (const reason of ['',' ','ж'.repeat(2001)]) expect(await status(cancel({ reason }))).toBe(400);
    expect(await status(cancel({ id:randomUUID() }))).toBe(403);
    expect((await s.log())[0].status).toBe('issued');
    const both = await Promise.all([cancel(),cancel()]);
    expect(both.map(response => response.status)).toEqual([200,200]);
    expect(await status(cancel({ reason:'Други разлог.' })),'the recorded reason cannot be replaced').toBe(409);
    const [row] = await s.log();
    expect(row).toMatchObject({ id,status:'cancelled',cancel_reason:'Погрешно уписана оцена.',duplicate_of:null });
    expect(one('select cancelled_by from app.document_artifacts where id=$1',[id]).cancelled_by).toBe(data.director);
    const after = await pdfOf(request,s.secretary,s.scope,id);
    expect(after.bytes.equals(before.bytes),'the stored PDF is replaced by one that says it is cancelled').toBe(false);
    savePdf(info,'cancelled',after.bytes);
    const next = await ok(s.issue({ student:pupil.id }));
    const log = await s.log();
    expect(log.map(entry => entry.status)).toEqual(['issued','cancelled']);
    expect(Number(log[0].serial_no)).toBeGreaterThan(Number(log[1].serial_no));
    expect(next.id).not.toBe(id);
    expect(one("select count(*)::int as rows from audit_log where school_id=$1 and table_name='public_documents' and action='update'",[data.school]).rows).toBe(1);
  });

  test('F13-E4 a duplicate repeats the original snapshot under its own number; no duplicate of a duplicate, of a cancelled or of a foreign document',async ({ request }) => {
    const s = school(request);
    const { data } = s;
    const [pupil,second] = data.students;
    closedCouncil(data,[[pupil.id,data.math,4],[second.id,data.math,2]]);
    const original = await ok(s.issue({ student:pupil.id }));
    const foreign = await ok(s.issue({ student:second.id }));
    sqlMany([["set local session_replication_role='replica'"],['update final_grades set final_value=5 where student_id=$1',[pupil.id]]]);
    const duplicate = await ok(s.issue({ student:pupil.id,duplicate:original.id,script:'latn' }));
    const snapshot = id => one('select content,script,duplicate_of from app.document_artifacts where id=$1',[id]);
    expect(snapshot(duplicate.id)).toEqual({ content:snapshot(original.id).content,script:'latn',duplicate_of:original.id });
    expect(snapshot(duplicate.id).content.grades).toEqual([{ subject:'Математика',grade:'4' }]);
    const log = await s.log();
    expect(new Set(log.map(row => row.serial_no)).size).toBe(3);
    await ok(s.issue({ student:pupil.id,duplicate:original.id }));
    for (const [input,why] of [[{ duplicate:duplicate.id },'of a duplicate'],[{ duplicate:foreign.id },'of another pupil’s document'],
      [{ duplicate:original.id,form:'report_card' },'as another form'],[{ duplicate:original.id,term:'1' },'for another term'],[{ duplicate:randomUUID() },'of nothing']])
      expect(await status(s.issue({ student:pupil.id,...input })),why).toBe(409);
    expect(await status(s.issue({ student:pupil.id,duplicate:original.id },s.director)),'the director does not issue').toBe(403);
    await ok(s.desk.post('documents/cancel',{ id:foreign.id,reason:'Грешка.' },s.director));
    expect(await status(s.issue({ student:second.id,duplicate:foreign.id })),'of a cancelled document').toBe(409);
  });

  test('F13-E5 cancelling an original does not leave its duplicates valid',async ({ request }) => {
    const s = school(request);
    const pupil = s.data.students[0];
    closedCouncil(s.data,[[pupil.id,s.data.math,4]]);
    const original = await ok(s.issue({ student:pupil.id }));
    const duplicate = await ok(s.issue({ student:pupil.id,duplicate:original.id }));
    await ok(s.desk.post('documents/cancel',{ id:original.id,reason:'Погрешна оцена у оригиналу.' },s.director));
    const log = await s.log();
    expect(log.find(row => row.id === duplicate.id).status,'the duplicate carries the same wrong content').toBe('cancelled');
  });

  test('F13-N3 a diploma is not issued to a pupil who has not finished the school',async ({ request }) => {
    const s = school(request,{ gradeLevel:1 });
    sql("update schools set level='secondary' where id=$1",[s.data.school]);
    // First year of a secondary school, no closed term, no finals.
    expect(await status(s.issue({ student:s.data.students[0].id,form:'diploma' }))).toBe(409);
    expect(await ok(s.desk.get('documents/preview',{student:s.data.students[0].id,form:'diploma'})))
      .toMatchObject({content:{form:'diploma',term:null}});
    expect(await s.log()).toEqual([]);
  });

  test('F13-E7 one classroom batch issues separate attestations and safely replays',async ({request})=>{
    const s=school(request,{pupils:[['Ана','Анић'],['Мина','Перић']]});
    const input={id:randomUUID(),class:s.data.classId,form:'attestation',script:'cyrl'};
    const issue=who=>s.desk.post('documents/issue/class',input,who);
    expect(await status(issue(s.director))).toBe(403);
    expect(await ok(issue())).toEqual({issued:2});
    expect(await ok(issue())).toEqual({issued:2});
    const documents=await s.log();
    expect(documents.map(row=>Number(row.serial_no)).sort()).toEqual([1,2]);
    expect(documents.every(row=>row.form_type==='attestation'&&row.term===null)).toBe(true);
    const id=documents[0].id;
    sql("update app.document_artifacts set pdf=null,render_attempts=3 where id=$1",[id]);
    const retry=who=>s.desk.post('documents/retry',{id},who);
    expect(await status(retry(apiSession(s.data.coordinator)))).toBe(403);
    await ok(retry());
    expect((await pdfOf(request,s.secretary,s.scope,id)).bytes.subarray(0,5).toString()).toBe('%PDF-');
  });

  test('F13-M1 a demo PDF has a tiled watermark even with the legacy runtime flag at zero',async ({ request }) => {
    const s=school(request);
    const pupil=s.data.students[0];
    closedCouncil(s.data,[[pupil.id,s.data.math,4]]);
    for (const service of ['api-staff','worker'])
      expect(compose('exec','-T',service,'node','-p','process.env.D3_DEMO_DOCUMENTS').trim()).toBe('0');
    const {id}=await ok(s.issue({student:pupil.id}));
    const {bytes}=await pdfOf(request,s.secretary,s.scope,id);
    const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task=getDocument({data:new Uint8Array(bytes),useSystemFonts:false,isEvalSupported:false});
    try {
      const first=await (await task.promise).getPage(1);
      const {items}=await first.getTextContent();
      const tiles=items.filter(item=>item.str==='ДЕМО'&&Math.abs(item.transform[1])>1);
      expect(tiles.length).toBeGreaterThan(15);
      expect(Math.max(...tiles.map(item=>item.transform[5]))).toBeGreaterThan(700);
      expect(Math.min(...tiles.map(item=>item.transform[5]))).toBeLessThan(160);
      expect(items.map(item=>item.str).join(' ').replace(/\s+/g,' ')).toContain(pupil.first_name+' '+pupil.last_name);
      const serial=String((await s.log())[0].serial_no);
      for (const value of [pupil.first_name,serial]) {
        const fields=items.filter(item=>item.str===value);
        expect(fields.some(field=>tiles.some(tile=>Math.abs(tile.transform[5]-field.transform[5])<15&&
          Math.abs(tile.transform[4]-field.transform[4])<40)),value+' overlaps a diagonal watermark').toBe(true);
      }
    } finally { await task.destroy(); }
  });

  test('F13-M2 the renderer has the Chromium sandbox and only the internal render network',async () => {
    const container=compose('ps','-q','renderer').trim();
    expect(container).toBeTruthy();
    const flags=JSON.parse(compose('exec','-T','renderer','node','--input-type=module','-e',String.raw`
      import { readdir, readFile } from 'node:fs/promises';
      const response=await fetch('http://127.0.0.1:8080/render',{method:'POST',
        headers:{'content-type':'text/html; charset=utf-8'},body:'<!doctype html><h1>Проба</h1>'});
      if(!response.ok) process.exit(1);
      const processes=[];
      for(const path of (await readdir('/proc')).filter(value=>/^\d+$/.test(value))) {
        const args=(await readFile('/proc/'+path+'/cmdline','utf8').catch(()=>'' )).split('\x00');
        if(args[0]==='/usr/lib/chromium/chromium') processes.push(args);
      }
      console.log(JSON.stringify({processes,env:Object.keys(process.env),
        status:await readFile('/proc/self/status','utf8'),route:await readFile('/proc/net/route','utf8')}));
    `));
    expect(flags.processes.length).toBeGreaterThan(0);
    expect(flags.processes.flat()).not.toContain('--no-sandbox');
    expect(flags.env.join(' ')).not.toMatch(/_DB|SMTP|MAIL_LINK_KEY|REDIS_URL/);
    expect(flags.status).toMatch(/NoNewPrivs:\s+1/);
    expect(flags.status).toMatch(/Seccomp:\s+2/);
    expect(flags.route).not.toMatch(/\s00000000\s+\S+\s+0003/);
  });

  test('F13-N1 who reaches a document: the secretary and the director of the school; nobody else, in no other school, on no other plane, with no dead session',async ({ request }) => {
    test.setTimeout(150000);
    const s = school(request);
    const { data } = s;
    const pupil = data.students[0];
    closedCouncil(data,[[pupil.id,data.math,4]]);
    const { id } = await ok(s.issue({ student:pupil.id }));
    const file = await pdfOf(request,s.secretary,s.scope,id);
    expect(file.headers['cache-control']).toBe('no-store');
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(file.headers['content-disposition'],'no pupil name in the file name').toMatch(/^attachment; filename="dnevnik3-\d+\.pdf"$/);
    expect(file.headers.etag ?? file.headers['last-modified']).toBeUndefined();
    expect(file.bytes.subarray(0,5).toString()).toBe('%PDF-');
    await ok(s.desk.get('documents/pdf',{ id },s.director));
    const other = seedTeacher();
    const outsiders = { 'class teacher':apiSession(data.teacher),colleague:apiSession(data.colleague),coordinator:apiSession(data.coordinator),
      pedagogue:seedRole(data.school,'pedagogue'),region:seedRegional(),'secretary of another school':seedRole(other.school,'secretary'),
      'director of another school':apiSession(other.director) };
    for (const [role,who] of Object.entries(outsiders)) {
      for (const [path,query] of [['documents',{}],['documents/pdf',{ id }],['documents/preview',{ student:pupil.id,form:'certificate',term:'2' }]])
        expect(await status(s.desk.get(path,query,who)),role + ' ' + path).toBe(403);
    }
    const there = office(request,outsiders['secretary of another school'],scopeOf(other));
    expect(await status(there.get('documents/pdf',{ id })),'asked through the own school').toBe(404);
    expect((await ok(there.get('documents'))).documents).toEqual([]);
    expect(await status(there.get('documents/preview',{ student:pupil.id,form:'certificate',term:'2' }))).toBe(409);
    expect(await status(there.post('documents/issue',{ student:pupil.id,form:'certificate',term:'2',script:'cyrl',id:randomUUID() }))).toBe(409);
    const guardian = apiSession(acceptedGuardian(pupil.id).parent,'parent');
    const query = '?' + new URLSearchParams({ ...s.scope,id });
    expect((await parentGet(request,guardian,'/school-office/documents/pdf' + query,() => true)).status,'the family plane has no such route').toBe(404);
    expect(await status(call(request,{ ...guardian,plane:'staff' },'GET','/school-office/documents/pdf' + query)),'a family session on the staff plane').toBe(401);
    expect((await request.get(origin + '/api/v1/school-office/documents/pdf' + query,{ failOnStatusCode:false })).status(),'no session').toBe(401);
    const gone = apiSession(data.director);
    sql('update sessions set revoked_at=now() where id=$1',[gone.session]);
    expect(await status(s.desk.get('documents/pdf',{ id },gone))).toBe(401);
    sql("update memberships set active=false where user_id=$1 and role='secretary'",[s.secretary.id]);
    expect(await status(s.desk.get('documents/pdf',{ id })),'a secretary who no longer works here').toBe(403);
  });

  test('F13-E6 PDF at real size: a five-part name, sixteen subjects, a long school name, both scripts, markup typed into a name stays text',async ({ request },info) => {
    test.setTimeout(240000);
    const s = school(request,{ pupils:[
      ['Александра-Милица-Јелисавета-Петра-Исидора','Станисављевић-Петронијевић-Радосављевић-Љубисављевић'],
      ['<img src=x onerror=alert(1)>','</style><script>alert(2)</script>&amp;'],
      ['Ђорђе','Џајић-Њежић-Љубичић'],
    ] });
    const { data } = s;
    sql('update schools set name=$2,city=$3 where id=$1',[data.school,
      'Основна школа „Проф. др Јован Јовановић Змај и браћа Рибникар – издвојено одељење у Доњем Милановцу”','Горњи Милановац <b>']);
    const names = ['Српски језик и књижевност','Енглески језик – први страни језик','Немачки језик – други страни језик','Ликовна култура',
      'Музичка култура','Историја','Географија','Физика','Биологија','Хемија','Техника и технологија','Информатика и рачунарство',
      'Физичко и здравствено васпитање – обавезне физичке активности','Верска настава – православни катихизис','Слободне наставне активности: чувари природе'];
    const subjects = [data.math,...names.map(name => addSubject(data,name))];
    for (const pupil of data.students) sql('insert into student_identifiers(student_id,job) values($1,$2)',[pupil.id,job()]);
    closedCouncil(data,data.students.flatMap(pupil => subjects.map((subject,index) => [pupil.id,subject,1 + (index % 5)])));
    const wanted = [[0,'certificate','cyrl'],[0,'report_card','latn'],[0,'attestation','latn'],[1,'certificate','cyrl'],[2,'certificate','latn']];
    for (const [index,form,script] of wanted) {
      const { id } = await ok(s.issue({ student:data.students[index].id,form,script }));
      const file = await pdfOf(request,s.secretary,s.scope,id,{ timeout:60000 });
      expect(pages(file.bytes),form + ' ' + script + ' pages').toBeGreaterThanOrEqual(1);
      expect(file.bytes.length).toBeLessThan(4194304);
      savePdf(info,'real-' + index + '-' + form + '-' + script,file.bytes);
    }
    const log = await s.log();
    expect(log.filter(row => row.failed)).toEqual([]);
    expect(log.every(row => row.ready)).toBe(true);
    expect(log.find(row => row.student_id === data.students[1].id).name,'stored as typed').toBe('<img src=x onerror=alert(1)> </style><script>alert(2)</script>&amp;');
  });
});
