import { randomUUID } from "node:crypto";
import { z } from 'zod';
import { date } from '../../packages/domain/write.mjs';
import { translate } from '../../packages/domain/serbian.mjs';
import { Failure,hash,randomToken } from './request.mjs';
import { seal } from '../../packages/domain/deployment.mjs';

const label = z.string().trim().min(1).max(80).refine(value=>!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ufffd]/u.test(value));
const email = z.email().max(200).transform(value=>value.toLowerCase());
const grade = z.coerce.number().int().min(1).max(8);
const shift = z.enum(['A','B']).transform(value=>value==='A'?'morning':'afternoon');
const optional = schema => z.preprocess(value=>value || undefined,schema.optional());
const identity={ job:optional(label),birth_date:optional(date) };
const optionalHeaders = { classes:['profile'],pupils:Object.keys(identity),guardians:[...Object.keys(identity),'guardian_first','guardian_last'],members:Object.keys(identity) };
export const importKinds = ['classes','subjects','staff','pupils','guardians','groups','members','assignments','timetable','calendar'];
const formats = {
  classes:{ label,grade,shift,profile:optional(z.string().regex(/^[A-Z0-9_-]{1,24}$/u)) },
  subjects:{ code:label },
  staff:{ first:label,last:label,email,workload:z.coerce.number().min(0).max(100) },
  pupils:{ first:label,last:label,class:label,roll:z.coerce.number().int().min(1).max(999),...identity },
  guardians:{ first:label,last:label,class:label,email,...identity,guardian_first:optional(label),guardian_last:optional(label) },
  groups:{ class:label,name:label },
  members:{ class:label,group:label,first:label,last:label,from:date,to:optional(date),...identity },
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
  const delimiter=csv.split(/\r?\n/u,1)[0].includes(';')?';':',';
  let row = [], field = '', mode = 'plain', line = 1, start = 1;
  for (const char of csv.replace(/^\uFEFF/u,'').replace(/\r\n?/gu,'\n')+'\n') {
    if (mode==='quoted' && char!=='"') field+=char;
    else if (char==='"') {
      if (mode==='closed') { field+='"'; mode='quoted'; }
      else if (mode==='quoted') mode='closed';
      else if (!field) mode='quoted';
      else bad('csv_format');
    } else if (char===delimiter || char==='\n') {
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

function classId(rooms,label) {
  return unique(rooms.filter(row=>normalized(row.label)===normalized(label)),'class_unavailable').id;
}
function groupId(groups,room,name) {
  if (!name) return null;
  return unique(groups.filter(row=>row.class_id===room && normalized(row.name)===normalized(name)),'group_unavailable').id;
}
function pupilMatches(rows,input) {
  if (input.job) return rows.filter(row=>row.job===input.job);
  const nameMatches=rows.filter(row=>normalized(row.first_name)===normalized(input.first) &&
    normalized(row.last_name)===normalized(input.last));
  if (input.birth_date) return nameMatches.filter(row=>!row.job && row.birth_date===input.birth_date);
  return nameMatches;
}
async function loadPupils(client,scope) {
  const {rows}=await client.query('select * from app.import_pupil_identity($1,$2)',[scope.school,scope.year]);
  return Map.groupBy(rows,row=>row.class_id);
}
async function applyPupils(client,scope,records,{rooms}) {
  const byClass=await loadPupils(client,scope);
  const added=[];
  for (const {input,row} of records) {
    try {
      const room=classId(rooms,input.class);
      if (!byClass.has(room)) byClass.set(room,[]);
      const pupils=byClass.get(room);
      const matches=pupilMatches(pupils,input);
      if (matches.length) {
        const pupil=unique(matches,'student_unavailable');
        if (pupil.roll_no!==input.roll || normalized(pupil.first_name)!==normalized(input.first) ||
            normalized(pupil.last_name)!==normalized(input.last)) bad('record_conflict');
        row.action='unchanged';
        continue;
      }
      if (pupils.some(pupil=>pupil.roll_no===input.roll)) bad('register_roll_taken');
      if (input.job && [...byClass.values()].some(list=>list.some(pupil=>pupil.job===input.job))) bad('record_conflict');
      const pupil={id:randomUUID(),class_id:room,roll_no:input.roll,first_name:input.first,last_name:input.last,
        job:input.job,birth_date:input.birth_date};
      pupils.push(pupil);
      added.push({pupil,row});
      row.action='create';
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      row.error=error.publicCode;
    }
  }
  if (!added.length || records.some(({row})=>row.error)) return;
  const data=JSON.stringify(added.map(({pupil})=>pupil));
  await client.query('savepoint csv_pupils');
  try {
    await client.query(`insert into students(id,school_id,first_name,last_name)
      select r.id,$1,r.first_name,r.last_name from jsonb_to_recordset($2) r(id uuid,first_name text,last_name text)`,
    [scope.school,data]);
    await client.query(`insert into enrollments(school_id,class_id,student_id,enrolled_on,roll_no)
      select $1,r.class_id,r.id,$3,r.roll_no from jsonb_to_recordset($2) r(id uuid,class_id uuid,roll_no int)`,
    [scope.school,data,scope.starts_on]);
    await client.query(`insert into student_private(school_id,student_id,birth_date)
      select $1,r.id,r.birth_date from jsonb_to_recordset($2) r(id uuid,birth_date date) where r.birth_date is not null`,
    [scope.school,data]);
    await client.query('select app.import_pupil_identifiers($1,$2)',[scope.school,data]);
  } catch (error) {
    await client.query('rollback to csv_pupils');
    const code=rowError(error);
    for (const {row} of added) { delete row.action; row.error=code; }
  }
  await client.query('release savepoint csv_pupils');
}
function assignmentParts({subjects,staff,groups},room,input) {
  const subject=unique(subjects.filter(row=>[row.name,row.short_name].some(name=>normalized(name)===normalized(input.subject))),
    'subject_unavailable');
  const teacher=staff.find(row=>row.email===input.teacher && row.teaches);
  if (!teacher) bad('teacher_unavailable');
  return [room,subject.id,teacher.id,groupId(groups,room,input.group)];
}

async function loadReferences(client,{school,year},kind) {
  const references={};
  if (Object.hasOwn(formats[kind],'class') || kind==='classes') {
    references.rooms=(await client.query('select c.id,c.label,c.grade_level,c.shift,p.code as profile from classes c left join programs p on p.id=c.program_id where c.school_id=$1 and c.school_year_id=$2',
      [school,year])).rows;
  }
  if (Object.hasOwn(formats[kind],'group') || kind==='groups') {
    references.groups=(await client.query('select id,class_id,name from class_groups where school_id=$1',[school])).rows;
  }
  if (['subjects','assignments','timetable'].includes(kind)) {
    references.subjects=(await client.query('select id,name,short_name,codebook_code from subjects where school_id=$1',[school])).rows;
  }
  if (['staff','assignments','timetable'].includes(kind)) {
    references.staff=(await client.query(`select *,roles && '{teacher,class_teacher}'::member_role[] as teaches
      from app.school_directory($1)`,[school])).rows;
  }
  if (['assignments','timetable'].includes(kind)) {
    references.assignments=(await client.query(`select a.id,a.class_id,a.subject_id,a.teacher_id,a.group_id
      from teaching_assignments a join classes c on c.id=a.class_id where a.school_id=$1 and c.school_year_id=$2`,[school,year])).rows;
  }
  return references;
}
export async function saveCalendar(client,{ school,year,date,kind,weekday }) {
  return (await first(client,'select app.submit_calendar_day($1,$2,$3,$4,$5) as action',
    [school,year,date,kind,weekday])).action;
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

const batchStatements={
  classes:`insert into classes(school_id,school_year_id,label,grade_level,shift,program_id)
    select $1,$2,r.label,r.grade,r.shift,app.class_program($1,$2,r.grade,r.profile)
    from jsonb_to_recordset($3) r(label text,grade smallint,shift shift_kind,profile text)
    on conflict (school_id,school_year_id,label) do update set program_id=excluded.program_id
      where classes.grade_level=excluded.grade_level and classes.shift=excluded.shift
        and classes.program_id is distinct from excluded.program_id`,
  subjects:`insert into subjects(school_id,name,short_name,graded_numerically,codebook_code)
    select $1,r.name,r.short,r.numeric,r.code from jsonb_to_recordset($2) r(name text,short text,numeric boolean,code text)
    on conflict (school_id,name) do update set codebook_code=excluded.codebook_code where subjects.codebook_code is null`,
  groups:`insert into class_groups(school_id,class_id,name)
    select $1,r.class_id,r.name from jsonb_to_recordset($2) r(class_id uuid,name text)`,
  assignments:`insert into teaching_assignments(school_id,class_id,subject_id,teacher_id,group_id)
    select $1,r.class_id,r.subject_id,r.teacher_id,r.group_id
    from jsonb_to_recordset($2) r(class_id uuid,subject_id uuid,teacher_id uuid,group_id uuid)`,
};

function batchRecord(kind,input,refs) {
  switch (kind) {
    case 'classes': {
      const matches=refs.rooms.filter(row=>normalized(row.label)===normalized(input.label));
      if (matches.length) {
        const existing=unique(matches,'class_unavailable');
        if (existing.grade_level!==input.grade || existing.shift!==input.shift) bad('record_conflict');
        if (input.profile&&input.profile!==existing.profile) {
          if (existing.profilePending) bad('record_conflict');
          existing.profile=input.profile;
          existing.profilePending=true;
          return {...input,label:existing.label,action:'update'};
        }
        return;
      }
      refs.rooms.push({label:input.label,grade_level:input.grade,shift:input.shift,profile:input.profile,profilePending:true});
      return input;
    }
    case 'subjects': {
      const item=refs.codebook.get(input.code);
      if (!item) bad('codebook_code');
      const existing=refs.subjects.find(row=>row.name===item.name || row.codebook_code===item.code);
      if (existing?.codebook_code) return;
      const subject={...item,short:item.short??item.code,short_name:item.short??item.code,codebook_code:item.code};
      if (existing) {
        existing.codebook_code=item.code;
        return {...subject,action:'update'};
      }
      refs.subjects.push(subject);
      return subject;
    }
    case 'groups': {
      const room=classId(refs.rooms,input.class);
      if (refs.groups.some(row=>row.class_id===room && normalized(row.name)===normalized(input.name))) return;
      const item={class_id:room,name:input.name};
      refs.groups.push(item);
      return item;
    }
    case 'assignments': {
      const [class_id,subject_id,teacher_id,group_id]=assignmentParts(refs,classId(refs.rooms,input.class),input);
      if (refs.assignments.some(row=>row.class_id===class_id && row.subject_id===subject_id &&
        row.teacher_id===teacher_id && row.group_id===group_id)) return;
      const item={class_id,subject_id,teacher_id,group_id};
      refs.assignments.push(item);
      return item;
    }
  }
}

async function applyBatch(client,{school,year},kind,records,refs) {
  if (kind==='subjects') {
    const {rows:[row]}=await client.query('select app.subject_codebook($1,$2) as entries',[school,year]);
    refs.codebook=new Map((Array.isArray(row?.entries)?row.entries:[]).map(entry=>[entry.code,entry]));
  }
  const pending=[];
  for (const {row,input} of records) {
    try {
      const item=batchRecord(kind,input,refs);
      row.action=item?.action??(item?'create':'unchanged');
      if (item) pending.push({item,row});
    } catch (error) {
      row.error=rowError(error);
    }
  }
  if (!pending.length || records.some(({row})=>row.error)) return;
  await client.query('savepoint csv_insert');
  const insert=items=>client.query(batchStatements[kind],
    [school,...(kind==='classes'?[year]:[]),JSON.stringify(items)]);
  try {
    await insert(pending.map(({item})=>item));
  } catch (error) {
    await client.query('rollback to csv_insert');
    rowError(error);
    // Attribute a concurrent constraint failure to its input line.
    for (const {item,row} of pending) {
      await client.query('savepoint csv_row');
      try { await insert([item]); } catch (rowFailure) {
        await client.query('rollback to csv_row');
        delete row.action;
        row.error=rowError(rowFailure);
      }
      await client.query('release savepoint csv_row');
    }
  }
  await client.query('release savepoint csv_insert');
}

async function applyRow(client,scope,kind,input,refs) {
  const { school,year,starts_on } = scope;
  const room = input.class && classId(refs.rooms,input.class);
  switch (kind) {
    case 'staff': {
      const existing = refs.staff.find(row=>row.email===input.email);
      if (existing && (normalized(existing.first_name)!==normalized(input.first) ||
          normalized(existing.last_name)!==normalized(input.last))) bad('record_conflict');
      const user = existing?.id ?? (await first(client,'select app.create_school_teacher($1,$2,$3,$4) as id',
        [school,input.first,input.last,input.email])).id;
      if (!existing) {
        const setup=randomToken();
        await client.query('select app.first_staff_setup($1,$2,$3,$4,false)',[school,user,hash(setup),seal(setup)]);
      }
      const result=await saveWorkload(client,{school,user,workload:input.workload,starts:starts_on});
      if (!existing) refs.staff.push({id:user,email:input.email,first_name:input.first,last_name:input.last});
      return result.rowCount?(existing?'update':'create'):'unchanged';
    }
    case 'guardians': {
      const pupil = unique(pupilMatches(refs.pupils.get(room) ?? [],input),'student_unavailable');
      const existing=await first(client,`select accepted_at is not null or user_id is not null or not access_enabled or
        invite_expires_at>statement_timestamp() as unchanged from guardians
        where school_id=$1 and student_id=$2 and invite_email=$3`,[school,pupil.id,input.email]);
      if (existing?.unchanged) return 'unchanged';
      const invite = randomToken(), digest = hash(invite);
      const { id } = await first(client,"select app.issue_guardian_invite($1,$2,$3,'parent',$4) as id",[school,pupil.id,input.email,digest]);
      await client.query('select app.set_imported_guardian_name($1,$2,$3,$4,$5)',[school,id,digest,input.guardian_first,input.guardian_last]);
      await client.query('select app.queue_guardian_email($1,$2,$3)',[id,digest,seal(invite)]);
      return existing?'renew':'create';
    }
    case 'members': {
      const group = groupId(refs.groups,room,input.group);
      const pupil = unique(pupilMatches(refs.pupils.get(room) ?? [],input),'student_unavailable');
      return (await saveMember(client,{school,group,student:pupil.id,from:input.from,to:input.to})).rowCount?'update':'unchanged';
    }
    case 'timetable': {
      const [classId,subject,teacher,group]=assignmentParts(refs,room,input);
      const assignment=unique(refs.assignments.filter(row=>row.class_id===classId && row.subject_id===subject &&
        row.teacher_id===teacher && row.group_id===group),'assignment_unavailable');
      return (await first(client,'select app.save_timetable_slot($1,$2,null,$3,$4,$5,$6,$7,$8,$9) as changed',
        [school,year,assignment.id,input.weekday,input.period,input.shift,input.room,input.from,input.to])).changed?'create':'unchanged';
    }
    case 'calendar':
      return saveCalendar(client,{ school,year,...input });
  }
}

function rowError(error) {
  if (!(error instanceof Failure) && !['23503','23505','23514','23P01','42501'].includes(error.code)) throw error;
  if (error.code==='23514' && /^(calendar|codebook)_/.test(error.message)) return error.message;
  return error.publicCode ?? (error.code==='23P01'?'timetable_conflict':'register_rule');
}

export async function importCsv(client,scope,{ kind,csv,confirm }) {
  const format = formats[kind];
  const schema = z.strictObject(format);
  const [header,...records] = csvRecords(csv);
  const required = Object.keys(format).filter(key=>!optionalHeaders[kind]?.includes(key));
  if (!header || !records.length || new Set(header.cells).size!==header.cells.length ||
      !header.cells.every(cell=>Object.hasOwn(format,cell)) || !required.every(key=>header.cells.includes(key))) bad('csv_header');
  const prepared=records.map(record=>{
    const values=Object.fromEntries(header.cells.map((key,index)=>[key,(record.cells[index] ?? '').replaceAll('\0','\uFFFD')]));
    const parsed=schema.safeParse(values);
    const row={line:record.line,values};
    if (!parsed.success || record.cells.length!==header.cells.length) {
      row.error='invalid_input';
      if (!parsed.success) row.fields=parsed.error.issues.map(issue=>issue.path[0]).filter(Boolean);
    }
    return {row,input:parsed.data};
  });
  const rows=prepared.map(({row})=>row);
  const valid=prepared.filter(({row})=>!row.error);
  await client.query('select app.lock_school_setup($1)',[scope.school]);
  await client.query('savepoint csv_batch');
  const references=await loadReferences(client,scope,kind);
  if (kind==='pupils') await applyPupils(client,scope,valid,references);
  else if (Object.hasOwn(batchStatements,kind)) await applyBatch(client,scope,kind,valid,references);
  else {
    if (['members','guardians'].includes(kind)) references.pupils=await loadPupils(client,scope);
    for (const {row,input} of valid) {
      await client.query('savepoint csv_row');
      try {
        row.action=await applyRow(client,scope,kind,input,references);
      } catch (error) {
        await client.query('rollback to csv_row');
        row.error=rowError(error);
      }
      await client.query('release savepoint csv_row');
    }
  }
  const committed=confirm && !rows.some(row=>row.error);
  if (!committed) await client.query('rollback to csv_batch');
  return { rows,committed,applied:committed?rows.filter(row=>row.action!=='unchanged').length:0 };
}
