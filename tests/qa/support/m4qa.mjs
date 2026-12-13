import { apiSession } from './m2.mjs';
// Helpers for the M4 QA specs written in review round 1 (exams, transfers, documents, card).
// They sit next to the author's `m4.mjs` and use the same synthetic schools as every other case.
import { randomUUID } from 'node:crypto';
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect,sql,sqlMany,one,origin,YEAR } from './qa.mjs';
import { office,scopeOf } from './m3.mjs';

export const job = () => randomUUID().replaceAll('-','').slice(0,16).toUpperCase();
export const ok = async pending => {
  const response = await pending;
  expect(response.status,JSON.stringify(response.body)).toBe(200);
  return response.body;
};
export const status = async pending => (await pending).status;
export const out = (info,...parts) => {
  const folder = resolve(process.env.QA_OUTPUT ?? 'test-results/qa','m4-review',...parts.slice(0,-1));
  mkdirSync(folder,{ recursive:true });
  return resolve(folder,parts.at(-1));
};

/** Calendar year in which the second term of the demo school year starts (June and August exam periods). */
export const examYear = () => one('select extract(year from term2_starts_on)::int as year from school_years where id=$1',[YEAR]).year;

/** One more subject in the school, taught in the class by the colleague. */
export function addSubject(data,name,{ teacher = data.colleague,numeric = true } = {}) {
  const id = randomUUID();
  sqlMany([
    ['insert into subjects(id,school_id,name,short_name,graded_numerically) values($1,$2,$3,$4,$5)',[id,data.school,name,name.slice(0,3).toUpperCase(),numeric]],
    ['insert into teaching_assignments(school_id,class_id,subject_id,teacher_id) values($1,$2,$3,$4)',[data.school,data.classId,id,teacher]],
  ]);
  return id;
}

/**
 * A closed class council with finals, written as a fixture (the real closing flow and its guards
 * are covered by m2-f05). `finals` is a list of [student, subject, value].
 */
export function closedCouncil(data,finals,{ term = '2',unrated = [] } = {}) {
  const council = randomUUID();
  sqlMany([
    ["set local session_replication_role='replica'"],
    [`insert into class_council_sessions(id,school_id,class_id,term,held_on,status,closed_by,closed_at,decisions)
      values($1,$2,$3,$5,current_date,'closed',$4,now(),$6)`,[council,data.school,data.classId,data.teacher,term,JSON.stringify(unrated.map(([student_id,subject_id])=>({student_id,subject_id,unrated:true})))]],
    ...finals.map(([student,subject,value]) => [`insert into final_grades(school_id,class_id,student_id,subject_id,term,
      proposed_value,final_value,proposed_by,confirmed_by,confirmed_at,council_session_id) values($1,$2,$3,$4,$8,$5,$5,$6,$6,now(),$7)`,
    [data.school,data.classId,student,subject,value,data.teacher,council,term]]),
  ]);
  return council;
}

/** An exam period with a full commission (director chairs, the teacher examines, the colleague is a member). */
export async function examPeriod(desk,data,{ kind = 'makeup',term = 'august',starts,ends,format,open = true } = {}) {
  const period = randomUUID();
  const year = examYear();
  const first = starts ?? (term === 'june' ? year + '-06-20' : year + '-08-20');
  const send = (action,input = {},who) => desk.post('exams',{ period,action,...input },
    who ?? (action==='result'?apiSession(data.teacher):action==='close'?apiSession(data.director):undefined));
  await ok(send('create',{ kind,term,starts:first,ends:ends ?? first,...(format ? { format } : {}) }));
  for (const [user,duty] of [[data.director,'chair'],[data.teacher,'examiner'],[data.colleague,'member']]) await ok(send('commission',{ user,duty }));
  if (open) await ok(send('open'));
  const view = async who => (await desk.get('exams',{ period },who)).body;
  const start = () => sql('update exam_periods set starts_on=least(starts_on,current_date) where id=$1',[period]);
  const confirm = async (target,who) => {
    const {entries}=await view();
    const row=entries.find(item=>item.student_id===target.student&&item.subject_id===target.subject);
    return send('confirm',{...target,version:row.version},who);
  };
  const publish = async () => {
    for (const row of (await view()).entries) {
      const entry={student:row.student_id,subject:row.subject_id};
      for (const who of [data.teacher,data.colleague]) await ok(confirm(entry,apiSession(who)));
    }
    await ok(send('close'));
  };
  return { period,send,view,start,confirm,publish };
}

export const effectiveFinal = (student,subject) =>
  one("select final_value from app.effective_finals where (student_id,subject_id,term)=($1,$2,'2')",[student,subject])?.final_value;

/** Waits for the worker and returns the PDF bytes of one issued document. */
export async function pdfOf(request,who,scope,id,{ timeout = 45000 } = {}) {
  const url = origin + '/api/v1/school-office/documents/pdf?' + new URLSearchParams({ ...scope,id });
  let response;
  await expect.poll(async () => {
    response = await request.get(url,{ headers:{ cookie:who.cookie } });
    return response.status();
  },{ timeout,intervals:[500,1000,2000] }).toBe(200);
  return { bytes:await response.body(),headers:response.headers() };
}

export const savePdf = (info,name,bytes) => writeFileSync(out(info,'pdf',info.project.name + '-' + name + '.pdf'),bytes);
/** Page count of a Chromium-made PDF (one /Type /Page object per page). */
export const pages = bytes => (bytes.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;

export { office,scopeOf,sql,sqlMany,one };
