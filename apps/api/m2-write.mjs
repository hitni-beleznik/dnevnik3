import { Failure } from './request.mjs';

function requireChange(result,code = 'record_unavailable') {
  if (!result.rowCount) throw new Failure(403,code);
}

export async function independentEntry(client,op,input) {
  switch (input.type) {
    case 'council_open':
      requireChange(await client.query(`
        insert into class_council_sessions(id,school_id,class_id,term,held_on,decisions)
        select $1,c.school_id,c.id,$5,$6,'[{"managed":true}]'
        from classes c join school_years y on y.id=c.school_year_id
        where (c.school_id,c.school_year_id,c.id)=($2,$3,$4)
          and $6::date between y.starts_on and least(y.ends_on,(statement_timestamp() at time zone 'Europe/Belgrade')::date)`,
      [op.id,op.school,op.year,input.classId,input.term,input.date]));
      return true;
    case 'absence_decision': {
      await client.query('select app.lock_absence_decision($1,$2,$3)',[op.school,op.year,input.absence]);
      const { rows:[pending] } = input.request ? { rows:[] } : await client.query(
        "select id from justification_requests where (school_id,school_year_id,absence_id)=($1,$2,$3) and status='pending'",
        [op.school,op.year,input.absence]);
      const request = input.request ?? pending?.id;
      if (request) requireChange(await client.query(`
        update justification_requests set status=$5,decided_by=app.current_user(),decided_at=statement_timestamp()
        where (school_id,school_year_id,absence_id,id)=($1,$2,$3,$4) and status='pending'`,
      [op.school,op.year,input.absence,request,input.decision === 'justified' ? 'approved' : 'rejected']));
      else requireChange(await client.query(`
        update absences set status=$4,decided_by=app.current_user(),decided_at=statement_timestamp()
        where (school_id,school_year_id,id)=($1,$2,$3) and status='unresolved'`,
      [op.school,op.year,input.absence,input.decision]));
      return true;
    }
    case 'council_reopen_request':
      await client.query('select app.request_council_reopen($1,$2,$3,$4,$5)',[op.id,op.school,op.year,input.council,input.reason]);
      return true;
    case 'council_reopen_approve':
      await client.query('select app.approve_council_reopen($1,$2,$3)',[op.school,op.year,input.request]);
      return true;
    case 'discipline_open':
      requireChange(await client.query(`
        insert into disciplinary_cases(id,school_id,class_id,student_id,opened_by,offence_type)
        select $1,c.school_id,c.id,e.student_id,app.current_user(),$6
        from classes c join enrollments e on e.class_id=c.id
        where (c.school_id,c.school_year_id,c.id,e.student_id)=($2,$3,$4,$5) and e.status='active'`,
      [op.id,op.school,op.year,input.classId,input.student,input.offence]));
      await addStep(client,op.school,op.id,'notice',input.note);
      return true;
    case 'discipline_hearing':
    case 'discipline_decision':
    case 'discipline_execution':
      await client.query('select app.advance_disciplinary_case($1,$2,$3,$4,$5,$6,$7,$8)',[
        op.school,op.year,input.caseId,input.type,input.note,input.measure,input.work,input.minutes === undefined ? input.hours : input.minutes / 60,
      ]);
      return true;
    default:
      return false;
  }
}

async function addStep(client,school,caseId,kind,note) {
  await client.query(`
    insert into disciplinary_steps(school_id,case_id,recorded_by,kind,happened_at,notes)
    values($1,$2,app.current_user(),$3,statement_timestamp(),$4)`,[school,caseId,kind,note]);
}

export async function assignmentEntry(client,op,input,assignment) {
  const { class_id:classId,subject_id:subject,actor } = assignment;
  switch (input.type) {
    case 'grade_delete':
      requireChange(await client.query(`
        update grades set deleted_at=statement_timestamp(),deleted_by=app.current_user(),delete_reason=$6
        where (school_id,school_year_id,id,class_id,subject_id)=($1,$2,$3,$4,$5)`,
      [op.school,op.year,input.grade,classId,subject,input.reason]));
      return true;
    case 'bulk_grades':
      await client.query('select app.record_bulk_grades($1,$2,$3,$4,$5)',[
        op.school,op.year,assignment.id,input.test,JSON.stringify(input.entries),
      ]);
      return true;
    case 'test_create':
      await client.query(`
        insert into written_tests(id,school_id,class_id,subject_id,teacher_id,test_date,kind,note,assignment_id)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[op.id,op.school,classId,subject,actor,input.date,input.kind,input.note,assignment.id]);
      return true;
    case 'test_update':
      requireChange(await client.query(`
        update written_tests set test_date=$4,kind=$5,note=$6
        where id=$1 and teacher_id=$2 and assignment_id=$3`,
      [input.test,actor,assignment.id,input.date,input.kind,input.note]));
      return true;
    case 'test_delete': {
      const { rows:[row] } = await client.query(`
        select app.delete_staff_record('written_tests',id) as removed
        from written_tests where id=$1 and teacher_id=$2 and assignment_id=$3`,[input.test,actor,assignment.id]);
      if (!row?.removed) throw new Failure(403,'record_unavailable');
      return true;
    }
    case 'activity':
      await client.query(`
        insert into activities(id,school_id,class_id,subject_id,teacher_id,student_id,kind,happened_on,note)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[op.id,op.school,classId,subject,actor,input.student,input.kind,input.date,input.note]);
      return true;
    case 'homework':
      await client.query(`
        insert into homework(id,school_id,assignment_id,given_on,due_on,body) values($1,$2,$3,$4,$5,$6)`,
      [op.id,op.school,assignment.id,input.date,input.due,input.note]);
      return true;
    case 'homework_update':
      requireChange(await client.query(`
        update homework set given_on=$4,due_on=$5,body=$6 where (school_id,assignment_id,id)=($1,$2,$3)`,
      [op.school,assignment.id,input.homework,input.date,input.due,input.note]));
      return true;
    case 'homework_delete': {
      const { rows:[row] } = await client.query(`
        select app.delete_staff_record('homework',id) as removed from homework
        where (school_id,assignment_id,id)=($1,$2,$3)`,[op.school,assignment.id,input.homework]);
      if (!row?.removed) throw new Failure(403,'record_unavailable');
      return true;
    }
    case 'proposal_update':
      requireChange(await client.query(`
        update final_grades set proposed_value=$7,proposed_descriptive=$8,proposed_at=statement_timestamp()
        where (school_id,class_id,subject_id,student_id,term,proposed_by)=($1,$2,$3,$4,$5,$6)
          and exists(select from teaching_assignments a where a.id=$9 and (a.group_id is null or exists(
            select from class_group_members g where g.group_id=a.group_id and g.student_id=$4)))`,
      [op.school,classId,subject,input.student,input.term,actor,input.value,input.descriptive,assignment.id]));
      return true;
    case 'descriptive':
      await client.query('select app.record_descriptive($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[
        op.school,op.year,op.id,assignment.id,input.student,input.date,input.term,input.state,input.note,input.outcomes,input.draft,
      ]);
      return true;
    case 'proposal':
      await client.query(`
        insert into final_grades(id,school_id,class_id,subject_id,proposed_by,student_id,term,proposed_value,proposed_descriptive)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[op.id,op.school,classId,subject,actor,input.student,input.term,input.value,input.descriptive]);
      return true;
    default:
      return false;
  }
}
