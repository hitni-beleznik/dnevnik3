import { body,noInput,params } from './routes.mjs';
import { z } from 'zod';
import { uuid } from '../../packages/domain/write.mjs';
import { Failure } from './request.mjs';
import { encryptHealth } from './health.mjs';

export function approvedPushEndpoint(value, test = process.env.DEMO_TEST_PUSH === '1') {
  const url = new URL(value);
  if (url.username || url.password || url.hash) return false;
  if (test && url.origin === 'http://push-sink:8080') return true;
  return url.protocol === 'https:' && !url.port && (
    ['fcm.googleapis.com','updates.push.services.mozilla.com','web.push.apple.com'].includes(url.hostname)
    || url.hostname.endsWith('.push.apple.com'));
}

const preferences = z.strictObject({ email_mode:z.enum(['off','instant','daily']), push_enabled:z.boolean() });
const endpointInput = z.strictObject({ endpoint:z.url().max(2048) });
const subscription = endpointInput.extend({ keys:z.strictObject({
  p256dh:z.base64url().length(87),auth:z.base64url().length(22),
}) });
const justification = z.strictObject({ school:uuid,year:uuid,absence:uuid,
  reason:z.enum(['medical','family','school_activity','other']).optional(),
  healthDetail:z.string().trim().min(1).refine(value=>Buffer.byteLength(value,'utf8')<=8192).optional(),
}).refine(info => info.reason || info.healthDetail);

export function pushRoutes(app,prefix,{ security,redis }) {
  app.get(prefix+'/push-key',noInput,request=>security.run(request,async () => {
    const keys = JSON.parse(await redis.get('push:vapid'));
    if (!keys) throw new Failure(503,'push_unavailable');
    return { publicKey:keys.publicKey };
  }));
  app.post(prefix+'/push-subscriptions/status',body(endpointInput),request=>security.run(request,async client => {
    const { rowCount } = await client.query(
      'select 1 from push_subscriptions where user_id=app.current_user() and endpoint=$1',[request.body.endpoint]);
    return { subscribed:rowCount > 0 };
  }));
  app.delete(prefix+'/push-subscriptions',body(endpointInput),request=>security.run(request,async client => {
    await client.query('delete from push_subscriptions where user_id=app.current_user() and endpoint=$1',[request.body.endpoint]);
    return { subscribed:false };
  },{ write:true }));
  app.post(prefix+'/push-subscriptions',body(subscription),request=>security.run(request,async client => {
    const input = request.body;
    if (!approvedPushEndpoint(input.endpoint)) throw new Failure(422,'push_endpoint_unavailable');
    await client.query(`insert into push_subscriptions(user_id,endpoint,p256dh,auth)
      values(app.current_user(),$1,$2,$3)
      on conflict(endpoint) do update set p256dh=excluded.p256dh,auth=excluded.auth`,
      [input.endpoint,input.keys.p256dh,input.keys.auth]);
    return { subscribed:true };
  },{ write:true }));
}

export function parentRoutes(app, prefix, { security }) {
  const read = (path, schema,handler) => app.get(prefix + path,schema, (request, reply) => security.run(request, async (client,_keys,source) => {
    reply.header('x-data-source',source);
    return handler(client,request);
  }));
  const write = (method,path,schema,handler) => app.route({ method, url: prefix + path, ...body(schema),
    handler: request => security.run(request, client => handler(client,request), { write:true }) });

  async function child(client, request) {
    const id = uuid.parse(request.params.id);
    const { rowCount } = await client.query('select id from parent_students where id=$1',[id]);
    if (!rowCount) throw new Failure(404,'child_unavailable');
    return id;
  }
  read('/children',noInput, async client => (await client.query('select * from parent_students order by last_name,first_name')).rows);
  read('/children/:id/grades',params(['id']), async (client,request) => (await client.query(`
    select g.*,s.subject_name,s.average,s.grade_count from parent_grades g
    left join parent_subject_summary s using(school_id,school_year_id,class_id,student_id,subject_id)
    where g.student_id=$1 order by g.graded_on desc,g.id desc`,[await child(client,request)])).rows);
  read('/children/:id/absences',params(['id']), async (client,request) => (await client.query(
    'select * from parent_absences where student_id=$1 order by lesson_date desc,period_no',[await child(client,request)])).rows);
  read('/children/:id/schoolwork',params(['id']),async (client,request) => {
    const args = [await child(client,request)];
    const { rows:work } = await client.query('select * from parent_schoolwork where student_id=$1 order by date desc',args);
    const { rows:finals } = await client.query('select * from parent_term_results where student_id=$1 order by term,subject',args);
    const { rows:behaviour } = await client.query('select * from parent_behaviour where student_id=$1 order by term',args);
    const { rows:timetable } = await client.query('select * from parent_timetable where student_id=$1 order by weekday,period_no',args);
    const { rows:revising } = await client.query('select term from parent_revising_terms where student_id=$1 order by term',args);
    const { rows:consultations } = await client.query('select * from parent_consultations where student_id=$1 order by last_name,first_name',args);
    const {rows:finalHistory}=await client.query('select * from app.pupil_final_history($1,null) where exam or council_value=$2',[...args,'Неоцењен']);
    return { work,finals,finalHistory,behaviour,timetable,consultations,revising:revising.map(row=>row.term) };
  });
  read('/children/:id/justifications',params(['id']),async (client,request) => (await client.query(`
    select j.absence_id,j.status from parent_justification_requests j join parent_absences a
      on (a.school_year_id,a.id)=(j.school_year_id,j.absence_id) where a.student_id=$1 order by j.created_at desc`,
    [await child(client,request)])).rows);
  read('/notifications',noInput, async client => (await client.query('select * from parent_notifications order by created_at desc limit 30')).rows);
  read('/children/:id/notification-prefs',params(['id']),async (client,request)=>
    (await client.query('select kind,push_enabled,digest_enabled from child_notification_prefs where student_id=$1',
      [await child(client,request)])).rows);
  write('PUT','/child-notification-prefs',z.strictObject({
    student:uuid,kind:z.enum(['grade','absence','message','test_scheduled','final_grade','term_results_revising']),
    push_enabled:z.boolean(),digest_enabled:z.boolean(),
  }),async (client,{body:input})=>{
    await client.query(`insert into child_notification_prefs(student_id,kind,push_enabled,digest_enabled) values($1,$2,$3,$4)
      on conflict(user_id,student_id,kind) do update set push_enabled=excluded.push_enabled,digest_enabled=excluded.digest_enabled`,
    [input.student,input.kind,input.push_enabled,input.digest_enabled]);
    return input;
  });
  read('/notification-prefs',noInput, async client => {
    const { rows } = await client.query('select email_mode,push_enabled from notification_prefs where user_id=app.current_user()');
    return rows[0] ?? { email_mode:'off',push_enabled:true };
  });

  write('PUT','/notification-prefs',preferences, async (client,request) => {
    const prefs = request.body;
    await client.query(`insert into notification_prefs(user_id,email_mode,push_enabled) values(app.current_user(),$1,$2)
      on conflict(user_id) do update set email_mode=excluded.email_mode,push_enabled=excluded.push_enabled`,
      [prefs.email_mode,prefs.push_enabled]);
    return prefs;
  });

  write('POST','/justifications',justification, async (client,request) => {
    const input = request.body;
    let key = null;
    let ciphertext = null;
    if (input.healthDetail) {
      const { rows: [recipient] } = await client.query('select * from app.justification_public_key($1,$2,$3)',
        [input.school,input.year,input.absence]);
      if (!recipient) throw new Failure(409,'health_key_unavailable');
      key = recipient.key_id;
      ciphertext = await encryptHealth(input.healthDetail,recipient.public_key);
    }
    await client.query(`insert into justification_requests(school_id,school_year_id,absence_id,reason,key_id,health_reason_ciphertext)
      values($1,$2,$3,$4,$5,$6)`, [input.school,input.year,input.absence,input.reason,key,ciphertext]);
    return { submitted:true };
  });
}
