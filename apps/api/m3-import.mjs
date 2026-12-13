import { randomUUID } from "node:crypto";
import { z } from 'zod';
import { date } from '../../packages/domain/write.mjs';
import { translate } from '../../packages/domain/serbian.mjs';
import { Failure,hash,randomToken } from './request.mjs';
import { seal } from '../../packages/domain/deployment.mjs';

const label = z.string().trim().min(1).max(80);
const email = z.email().max(200).transform(value=>value.toLowerCase());
const grade = z.coerce.number().int().min(1).max(8);
const shift = z.enum(['A','B']).transform(value=>value==='A'?'morning':'afternoon');
const optional = schema => z.preprocess(value=>value || undefined,schema.optional());
export const importKinds = ['classes','subjects','staff','pupils','guardians','groups','members','assignments','timetable','calendar'];
const formats = {
  classes:{ label,grade,shift },
  subjects:{ code:label },
  staff:{ first:label,last:label,email,workload:z.coerce.number().min(0).max(100) },
  pupils:{ first:label,last:label,class:label,roll:z.coerce.number().int().min(1).max(999) },
  guardians:{ first:label,last:label,class:label,email },
  groups:{ class:label,name:label },
  members:{ class:label,group:label,first:label,last:label,from:date,to:optional(date) },
  assignments:{ class:label,subject:label,teacher:email,group:optional(label) },
  timetable:{ class:label,subject:label,teacher:email,group:optional(label),weekday:z.coerce.number().int().min(1).max(6),
    period:z.coerce.number().int().min(0).max(12),shift,room:optional(label),from:date,to:optional(date) },
  calendar:{ date,kind:z.enum(['school','holiday','saturday_as']),
    weekday:optional(z.coerce.number().int().min(1).max(5)) },
};

const normalized = text => translate(text.normalize('NFKC')).toLocaleLowerCase('sr').trim().replace(/\s+/gu,' ');
const bad = code => { throw new Failure(409,code); };
const first = async (client,sql,args) => (await client.query(sql,args)).rows[0];
function unique(rows,code) {
  if (rows.length!==1) bad(rows.length?'ambiguous_match':code);
  return rows[0];
}

function csvRecords(csv) {
  const records = [];
  let row = [], field = '', mode = 'plain', line = 1, start = 1;
  for (const char of csv.replace(/^\uFEFF/u,'').replace(/\r\n?/gu,'\n')+'\n') {
    if (mode==='quoted' && char!=='"') field+=char;
    else if (char==='"') {
      if (mode==='closed') { field+='"'; mode='quoted'; }
      else if (mode==='quoted') mode='closed';
      else if (!field) mode='quoted';
      else bad('csv_format');
    } else if (char===',' || char==='\n') {
      row.push(field);
      field=''; mode='plain';
      if (char==='\n') {
        if (row.some(Boolean)) records.push({ line:start,cells:row });
        row=[]; start=line+1;
      }
    } else if (mode==='closed') bad('csv_format');
    else field+=char;
    if (char==='\n') line++;
    if (records.length>501) bad('csv_limit');
  }
  if (mode==='quoted') bad('csv_format');
  return records;
}

async function classId(client,school,year,label) {
  const { rows } = await client.query('select id,label from classes where school_id=$1 and school_year_id=$2',[school,year]);
  return unique(rows.filter(row=>normalized(row.label)===normalized(label)),'class_unavailable').id;
}
async function groupId(client,school,room,name) {
  if (!name) return null;
  const { rows } = await client.query('select id,name from class_groups where school_id=$1 and class_id=$2',[school,room]);
  return unique(rows.filter(row=>normalized(row.name)===normalized(name)),'group_unavailable').id;
}
async function pupilMatches(client,school,room,input) {
  const { rows } = await client.query(`
    select distinct s.id,s.first_name,s.last_name from students s join enrollments e on e.student_id=s.id
    where e.school_id=$1 and e.class_id=$2 and e.status='active'`,[school,room]);
  return rows.filter(row=>normalized(row.first_name)===normalized(input.first) && normalized(row.last_name)===normalized(input.last));
}
async function assignmentParts(client,school,room,input) {
  const { rows:subjects } = await client.query('select id,name,short_name from subjects where school_id=$1',[school]);
  const subject = unique(subjects.filter(row=>[row.name,row.short_name].some(name=>normalized(name)===normalized(input.subject))),'subject_unavailable');
  const teacher = await first(client,`select id from app.school_directory($1) where email=$2 and roles && '{teacher,class_teacher}'::member_role[]`,
    [school,input.teacher]);
  if (!teacher) bad('teacher_unavailable');
  return [school,room,subject.id,teacher.id,await groupId(client,school,room,input.group)];
}
export async function saveCalendar(client,{ school,year,date,kind,weekday }) {
  return client.query(`insert into calendar_days(school_id,school_year_id,day,kind,follows_weekday)
    values($1,$2,$3,$4,$5) on conflict(school_year_id,school_id,day) do update
    set kind=excluded.kind,follows_weekday=excluded.follows_weekday
    where (calendar_days.kind,calendar_days.follows_weekday) is distinct from (excluded.kind,excluded.follows_weekday)`,
  [school,year,date,kind,weekday]);
}
export async function saveMember(client,{school,group,student,from,to}) {
  return client.query(`insert into class_group_members(school_id,group_id,student_id,starts_on,ends_on)
    values($1,$2,$3,$4,$5) on conflict(group_id,student_id) do update
    set starts_on=excluded.starts_on,ends_on=excluded.ends_on
    where (class_group_members.starts_on,class_group_members.ends_on) is distinct from (excluded.starts_on,excluded.ends_on)`,
  [school,group,student,from,to]);
}
export async function saveWorkload(client,{school,user,workload,starts}) {
  return client.query(`insert into staff_members(school_id,user_id,roles,workload,starts_on)
    select $1,id,roles,$3,$4 from app.school_directory($1) where id=$2
    on conflict(school_id,user_id,starts_on) do update set roles=excluded.roles,workload=excluded.workload
    where (staff_members.roles,staff_members.workload) is distinct from (excluded.roles,excluded.workload)`,[school,user,workload,starts]);
}

async function applyRow(client,scope,kind,input) {
  const { school,year,starts_on } = scope;
  const room = input.class && await classId(client,school,year,input.class);
  switch (kind) {
    case 'classes': {
      const { rows } = await client.query('select label,grade_level,shift from classes where school_id=$1 and school_year_id=$2',[school,year]);
      const matches = rows.filter(row=>normalized(row.label)===normalized(input.label));
      if (matches.length) {
        const existing=unique(matches,'class_unavailable');
        if (existing.grade_level!==input.grade || existing.shift!==input.shift) bad('record_conflict');
        return 'unchanged';
      }
      await client.query('insert into classes(school_id,school_year_id,label,grade_level,shift) values($1,$2,$3,$4,$5)',
        [school,year,input.label,input.grade,input.shift]);
      break;
    }
    case 'subjects': {
      const item = await first(client,`select entry from codebook_versions c,
        lateral jsonb_array_elements(case when jsonb_typeof(c.entries)='array' then c.entries else '[]' end) entry
        where c.codebook='subjects' and entry->>'code'=$1 order by c.published_on desc,c.version desc limit 1`,[input.code]);
      if (!item) bad('codebook_code');
      const result = await client.query(`insert into subjects(school_id,name,short_name,graded_numerically)
        values($1,$2,$3,$4) on conflict(school_id,name) do nothing`,[school,item.entry.name,item.entry.short,item.entry.numeric]);
      return result.rowCount?'create':'unchanged';
    }
    case 'staff': {
      const existing = await first(client,'select * from app.school_directory($1) where email=$2',[school,input.email]);
      if (existing && (normalized(existing.first_name)!==normalized(input.first) ||
          normalized(existing.last_name)!==normalized(input.last))) bad('record_conflict');
      const user = existing?.id ?? (await first(client,'select app.create_school_teacher($1,$2,$3,$4) as id',
        [school,input.first,input.last,input.email])).id;
      const result=await saveWorkload(client,{school,user,workload:input.workload,starts:starts_on});
      return result.rowCount?(existing?'update':'create'):'unchanged';
    }
    case 'pupils': {
      const matches = await pupilMatches(client,school,room,input);
      if (matches.length) {
        const pupil = unique(matches,'student_unavailable');
        const enrollment = await first(client,`select roll_no from enrollments where school_id=$1 and class_id=$2 and student_id=$3 and status='active'`,
          [school,room,pupil.id]);
        if (enrollment.roll_no!==input.roll) bad('record_conflict');
        return 'unchanged';
      }
      if (await first(client,"select id from enrollments where school_id=$1 and class_id=$2 and roll_no=$3 and status='active'",
        [school,room,input.roll])) bad('record_conflict');
      // Generate the ID here. A new pupil has no readable enrollment until the next insert.
      const id = randomUUID();
      await client.query('insert into students(id,school_id,first_name,last_name) values($1,$2,$3,$4)',[id,school,input.first,input.last]);
      await client.query('insert into enrollments(school_id,class_id,student_id,enrolled_on,roll_no) values($1,$2,$3,$4,$5)',
        [school,room,id,starts_on,input.roll]);
      break;
    }
    case 'guardians': {
      const pupil = unique(await pupilMatches(client,school,room,input),'student_unavailable');
      if (await first(client,'select id from guardians where school_id=$1 and student_id=$2 and invite_email=$3',[school,pupil.id,input.email]))
        return 'unchanged';
      const invite = randomToken(), digest = hash(invite);
      const { id } = await first(client,"select app.issue_guardian_invite($1,$2,$3,'parent',$4) as id",[school,pupil.id,input.email,digest]);
      await client.query('select app.mark_imported_guardian($1,$2,$3)',[school,id,digest]);
      await client.query('select app.queue_guardian_email($1,$2,$3)',[id,digest,seal(invite)]);
      break;
    }
    case 'groups': {
      const { rows } = await client.query('select name from class_groups where school_id=$1 and class_id=$2',[school,room]);
      if (rows.some(row=>normalized(row.name)===normalized(input.name))) return 'unchanged';
      await client.query('insert into class_groups(school_id,class_id,name) values($1,$2,$3)',[school,room,input.name]);
      break;
    }
    case 'members': {
      const group = await groupId(client,school,room,input.group);
      const pupil = unique(await pupilMatches(client,school,room,input),'student_unavailable');
      return (await saveMember(client,{school,group,student:pupil.id,from:input.from,to:input.to})).rowCount?'update':'unchanged';
    }
    case 'assignments':
    case 'timetable': {
      const args = await assignmentParts(client,school,room,input);
      const matches = (await client.query(`
        select id from teaching_assignments where (school_id,class_id,subject_id,teacher_id)=($1,$2,$3,$4)
          and group_id is not distinct from $5`,args)).rows;
      if (kind==='timetable') {
        const assignment = unique(matches,'assignment_unavailable');
        return (await client.query('select app.save_timetable_slot($1,$2,null,$3,$4,$5,$6,$7,$8,$9) as changed',
          [school,year,assignment.id,input.weekday,input.period,input.shift,input.room,input.from,input.to])).rows[0].changed?'create':'unchanged';
      }
      if (matches.length) return 'unchanged';
      await client.query('insert into teaching_assignments(school_id,class_id,subject_id,teacher_id,group_id) values($1,$2,$3,$4,$5)',args);
      break;
    }
    case 'calendar':
      return (await saveCalendar(client,{ school,year,...input })).rowCount?'update':'unchanged';
  }
  return 'create';
}

export async function importCsv(client,scope,{ kind,csv,confirm }) {
  await client.query('select app.lock_school_setup($1)',[scope.school]);
  const format = formats[kind];
  const schema = z.strictObject(format);
  const [header,...records] = csvRecords(csv);
  const fields = Object.keys(format);
  if (!header || !records.length || header.cells.length!==fields.length ||
      new Set(header.cells).size!==fields.length || !header.cells.every(cell=>Object.hasOwn(format,cell))) bad('csv_header');
  const rows = [];
  await client.query('savepoint csv_batch');
  for (const record of records) {
    const parsed = schema.safeParse(Object.fromEntries(header.cells.map((key,index)=>[key,record.cells[index]])));
    if (!parsed.success || record.cells.length!==fields.length) {
      rows.push({ line:record.line,error:'invalid_input' });
      continue;
    }
    await client.query('savepoint csv_row');
    try {
      rows.push({ line:record.line,action:await applyRow(client,scope,kind,parsed.data) });
    } catch (error) {
      await client.query('rollback to csv_row');
      if (!(error instanceof Failure) && !['23503','23505','23514','23P01','42501'].includes(error.code)) throw error;
      rows.push({ line:record.line,error:error.publicCode ?? (error.code==='23P01'?'timetable_conflict':'register_rule') });
    }
    await client.query('release savepoint csv_row');
  }
  const committed = confirm && !rows.some(row=>row.error);
  if (!committed) await client.query('rollback to csv_batch');
  return { rows,committed,applied:committed?rows.filter(row=>row.action!=='unchanged').length:0 };
}
