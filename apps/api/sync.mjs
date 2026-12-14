import { chargeDemoWrites } from './demo-quota.mjs';
import { demoOperationAllowed,requireDemoOperationDecisions } from './demo-policy.mjs';
import { demoSyncPayload } from '../../packages/domain/demo-text.mjs';
import { body,params } from './routes.mjs';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { envelope, jsonbText, payload } from '../../packages/domain/write.mjs';
import { rawToDer, signatureMessage } from '../../packages/sync/signature.mjs';
import { transaction } from './db.mjs';
import { Failure } from './request.mjs';
import { assignmentEntry, independentEntry } from './m2-write.mjs';

const retryable = new Set(['40001','40P01','55P03']);
const domainErrors = new Set(['23503','23505','23514','23P01','42501','22023','P0001','22001']);

async function apply(client, op, operation) {
  if (operation.type === 'council_close') {
    await client.query('select app.submit_council_close($1,$2,$3,$4,$5,$6,$7)',
      [op.school,op.year,operation.council,operation.minutes,JSON.stringify(operation.finals),JSON.stringify(operation.behaviour),JSON.stringify(operation.unrated??[])]);
    return;
  }
  if (operation.type === 'change_request') {
    await client.query(`
      insert into change_requests(id,school_id,school_year_id,grade_id,lesson_id,absence_id,action,requested_by,reason)
      values($1,$2,$3,$4,$5,$6,$7,app.current_user(),$8)`,[op.id,op.school,op.year,
      operation.recordType==='grade'?operation.record:null,operation.recordType==='lesson'?operation.record:null,
      operation.recordType==='absence'?operation.record:null,operation.action,operation.reason]);
    return;
  }
  if (operation.type === 'change_decision') {
    const result = await client.query(`
      update change_requests set status=$4,approver_id=case when $4='forwarded' then null else app.current_user() end,
        decided_at=case when $4='forwarded' then null else statement_timestamp() end
      where (school_id,school_year_id,id)=($1,$2,$3)`,[op.school,op.year,operation.request,operation.status]);
    if (!result.rowCount) throw new Failure(403,'change_denied');
    return;
  }
  if (await independentEntry(client,op,operation)) return;
  const { rows: [assignment] } = await client.query(`
    select a.id,a.class_id,a.subject_id,a.group_id,c.shift,
      app.current_user() as actor from teaching_assignments a join classes c on c.id=a.class_id
    where a.id=$1 and a.school_id=$2 and c.school_year_id=$3 and a.teacher_id=app.current_user()`,
    [operation.assignment,op.school,op.year]);
  if (!assignment) throw new Failure(403,'assignment_denied');

  if (['lesson','grade','activity'].includes(operation.type)) {
    const { rows:[{ future }] } = await client.query(
      "select $1::date > (statement_timestamp() at time zone 'Europe/Belgrade')::date as future", [operation.date]);
    if (future) throw new Failure(422,'future_date');
  }
  if (await assignmentEntry(client,op,operation,assignment)) return;
  if (['lesson_update','lesson_delete'].includes(operation.type)) {
    const key=[op.school,op.year,operation.lesson,assignment.id];
    const change=operation.type==='lesson_update'
      ? await client.query(`update lessons set topic=$5 where (school_id,school_year_id,id,assignment_id)=($1,$2,$3,$4)
          and deleted_at is null`,[...key,operation.topic])
      : await client.query(`update lessons set deleted_at=statement_timestamp(),deleted_by=app.current_user()
          where (school_id,school_year_id,id,assignment_id)=($1,$2,$3,$4) and deleted_at is null`,key);
    if (!change.rowCount) throw new Failure(403,'lesson_change_denied');
    return;
  }

  if (operation.type === 'lesson') {
    if (assignment.shift && operation.shift && assignment.shift !== operation.shift) throw new Failure(422,'shift_unavailable');
    const requestedMonitors = operation.monitors ?? [];
    const { rows:monitors } = requestedMonitors.length ? await client.query(`
      select requested.id from unnest($2::uuid[]) with ordinality as requested(id,position)
      where exists(select from enrollments e where e.class_id=$1 and e.student_id=requested.id
        and $3::date between e.enrolled_on and coalesce(e.left_on,'infinity'))
      and ($4::uuid is null or exists(select from class_group_members g where g.group_id=$4 and g.student_id=requested.id))
      order by requested.position`,
    [assignment.class_id,requestedMonitors,operation.date,assignment.group_id]) : { rows:[] };
    await client.query(`
      insert into lessons(id,school_year_id,school_id,assignment_id,class_id,group_id,teacher_id,
        lesson_date,period_no,is_block,shift,topic,monitors)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [op.id,op.year,op.school,assignment.id,assignment.class_id,assignment.group_id,assignment.actor,
        operation.date,operation.period,operation.block,assignment.shift ?? operation.shift,operation.topic,monitors.map(pupil=>pupil.id)]);
    const skipped = [];
    for (const student of operation.absences) {
      await client.query('SAVEPOINT apply_absence');
      try {
        await client.query('insert into absences(school_year_id,school_id,lesson_id,student_id) values($1,$2,$3,$4)',
          [op.year,op.school,op.id,student]);
      } catch (error) {
        if (error.code !== '23514' || error.message !== 'Pupil was not enrolled for this lesson') throw error;
        await client.query('ROLLBACK TO SAVEPOINT apply_absence');
        skipped.push(student);
      }
      await client.query('RELEASE SAVEPOINT apply_absence');
    }
    return skipped.length ? skipped : null;
  }
  await client.query(`
    insert into grades(id,school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on,note,corrects_grade_id)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [op.id,op.year,op.school,operation.student,assignment.class_id,assignment.subject_id,
      assignment.actor,operation.value,operation.kind,operation.date,operation.note,operation.corrects]);
}

async function ingest(client, op, keys, demoScript, countApplied) {
  const params = [op.school,op.year,op.id,op.device,op.seq,new Date(op.time*1000),JSON.stringify(op.payload)];
  const der = rawToDer(Buffer.from(op.signature,'base64url'));
  const validated = payload.safeParse(op.payload);
  if (demoScript && validated.success) validated.data = demoSyncPayload(validated.data,demoScript);
  const verifyFrame = (material, message) => {
    if (!material || !verify('sha256',message,
      createPublicKey({ key:material.public_key,format:'der',type:'spki' }),der)) {
      throw new Failure(401,'invalid_signature');
    }
  };

  async function transformed(message, clean, reason) {
    const digest = createHash('sha256').update(message).digest();
    const { rows:[row] } = await client.query(`
      select status,conflict_reason as reason,skipped_absences as "skippedAbsences" from app.ingest_transformed_sync_frame($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [...params.slice(0,5),der,params[5],...keys,digest,JSON.stringify(clean),reason]);
    return row;
  }

  let receipt;
  await client.query('SAVEPOINT ingest_operation');
  try {
    let invalidEncoding = false;
    let hasControls = false;
    JSON.stringify(op.payload, (key,value) => {
      if (!jsonbText.safeParse(key).success || (typeof value === 'string' && !jsonbText.safeParse(value).success)) {
        invalidEncoding = true;
      }
      if (/\p{Cc}/u.test(key) || (typeof value === 'string' && /\p{Cc}/u.test(value))) hasControls = true;
      return value;
    });
    try {
      if (invalidEncoding) throw new Failure(422,'invalid_operation_encoding');
      const { rows:[material] } = await client.query(`
        select public_key,app.sync_signature_message($1,$2,$3,$4,$5,$6,$7) as message
        from devices where id=$4 and revoked_at is null`,params);
      verifyFrame(material,material?.message);
      const priorRaw = hasControls && (await client.query(
        'select 1 from sync_envelopes where school_year_id=$1 and op_id=$2 and payload=$3',
        [op.year,op.id,params[6]])).rowCount;
      if (demoScript || (hasControls && !priorRaw)) {
        receipt = await transformed(material.message,validated.success ? validated.data : {},
          validated.success ? null : 'invalid_operation');
      } else {
        const { rows } = await client.query(`
          select status,conflict_reason as reason,skipped_absences as "skippedAbsences" from app.ingest_sync_envelope($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [...params.slice(0,5),der,params[6],params[5],...keys]);
        [receipt] = rows;
      }
    } catch (error) {
      if (!invalidEncoding && !['22P05','22021'].includes(error.code)) throw error;
      await client.query('ROLLBACK TO SAVEPOINT ingest_operation');
      const { rows:[device] } = await client.query('select public_key from devices where id=$1 and revoked_at is null',[op.device]);
      let message;
      try { message = Buffer.from(signatureMessage(op)); }
      catch { throw new Failure(401,'invalid_signature'); }
      verifyFrame(device,message);
      receipt = await transformed(message,{},'invalid_operation_encoding');
    }
  } catch (error) {
    if (error.code === '23514') throw new Failure(409,'sequence_or_year');
    if (error.code === '23505') throw new Failure(409,'reused_operation');
    throw error;
  }
  await client.query('RELEASE SAVEPOINT ingest_operation');
  if (receipt.status !== 'received') return { id: op.id, ...receipt };

  await client.query('SAVEPOINT apply_operation');
  let status = 'applied';
  let reason = null;
  let skippedAbsences = null;
  try {
    await client.query('select app.begin_sync_operation($1,$2,$3,$4)', [op.year,op.id,...keys]);
    await client.query('SET LOCAL ROLE api_staff');
    if (!validated.success) throw new Failure(422,'invalid_operation');
    skippedAbsences = await apply(client, op, validated.data) ?? null;
    await client.query('RESET ROLE');
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT apply_operation');
    if (!(error instanceof Failure) && !domainErrors.has(error.code)) throw error;
    skippedAbsences = null;
    status = error.code === '23P01' ? 'conflict' : 'rejected';
    reason = error.publicCode || (/^council_(window:\d{4}-\d{2}-\d{2}:\d{4}-\d{2}-\d{2}|calendar_missing|reopen_until:\d{4}-\d{2}-\d{2})$/.test(error.message) ? error.message : null) || (status === 'conflict' ? 'slot_taken' : 'register_rule');
  }
  await client.query('RELEASE SAVEPOINT apply_operation');
  await client.query('select app.finish_sync_operation($1,$2,$3,$4,$5)', [op.year,op.id,status,reason,skippedAbsences]);
  if (status==='applied') countApplied();
  return { id: op.id,status,reason,skippedAbsences };
}

export function syncRoutes(app, prefix, { security, db }) {
  const publicDemo = process.env.D3_PUBLIC_DEMO === '1';
  if (publicDemo) requireDemoOperationDecisions(payload.options.map(option => option.shape.type.value));
  async function push(request, envelopes, expected) {
    if (publicDemo && envelopes.some(op => !demoOperationAllowed.has(op.payload.type))) {
      throw new Failure(403,'demo_restricted');
    }
    const keys = security.authenticate(request);
    await security.sessionRate(keys);
    let rateChecked = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return await transaction(db.sync, async client => {
          if (!rateChecked) {
            const { rows:[identity] } = await client.query('select * from app.sync_rate_identity($1,$2)',keys);
            if (identity) await security.identityRate(identity);
            rateChecked = true;
          }
          const results = [];
          let applied = 0;
          for (const op of envelopes) {
            if (op.device !== envelopes[0].device) throw new Failure(400,'mixed_devices');
            if (expected && op.payload.type !== expected) throw new Failure(400,'wrong_operation_type');
            results.push(await ingest(client, op, keys, publicDemo
              ? request.headers['x-dnevnik3-script'] ?? 'cyrl' : null, () => applied++));
          }
          await client.query('select app.complete_device_sync($1,$2,$3)', [envelopes[0].device,...keys]);
          if (publicDemo) await chargeDemoWrites(client,request,applied);
          return { results };
        });
      } catch (error) {
        if (attempt === 2 || !retryable.has(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
  }

  app.post(prefix + '/sync/push',body(z.strictObject({ operations:z.array(envelope).min(1).max(25) })),
    request => push(request,request.body.operations));
  app.post(prefix + '/lessons',body(envelope), request => push(request, [envelope.parse(request.body)], 'lesson'));
  app.post(prefix + '/grades',body(envelope), request => push(request, [envelope.parse(request.body)], 'grade'));
  app.post(prefix + '/change-requests',body(envelope), request => push(request,[envelope.parse(request.body)],'change_request'));
  for (const [path,type,field] of [
    ['/councils/:id/close','council_close','council'],['/change-requests/:id/decide','change_decision','request'],
  ]) app.post(prefix + path,{ schema:{ ...params(['id']).schema,body:envelope } },request => {
    const op = envelope.parse(request.body);
    if (op.payload[field] !== request.params.id) throw new Failure(400,'operation_path_mismatch');
    return push(request,[op],type);
  });
}
