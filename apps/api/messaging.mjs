import { z } from 'zod';
import { jsonbText,uuid } from '../../packages/domain/write.mjs';
import { body,noInput,params } from './routes.mjs';
import { Failure } from './request.mjs';

export const quietHours = z.strictObject({
  start:z.iso.time({ precision:-1 }).nullable(),
  end:z.iso.time({ precision:-1 }).nullable(),
}).refine(value => value.start === null ? value.end === null : value.end !== null && value.start !== value.end);

export function messageRoutes(app,prefix,{ security,plane }) {
  const parent = plane === 'parent';
  const threads = parent ? 'parent_message_threads' : 'message_threads';
  const messages = parent ? 'parent_messages' : 'messages';
  const get = (path,schema,handler) => app.get(prefix+path,schema,(request,reply) => security.run(request,(client,_keys,source) => {
    if (parent) reply.header('x-data-source',source);
    return handler(client,request);
  },{ messageThread:parent && path==='/message-threads/:id' ? request.params.id : undefined }));
  const post = (path,schema,handler) => app.post(prefix+path,body(schema),req =>
    security.run(req,client => handler(client,req.body),{ write:true,messageThread:parent && path==='/messages' ? req.body.thread : undefined }));

  get('/students/:id/messages',params(['id']),async (client,req) => {
    const pupilTable=parent?'parent_students':'students';
    const {rowCount}=await client.query(`select id from ${pupilTable} where id=$1`,[req.params.id]);
    if (!rowCount) throw new Failure(404,'student_unavailable');
    const { rows:contacts } = await client.query('select * from app.message_contacts($1) order by display_name',[req.params.id]);
    const { rows:list } = await client.query(`
      select id,school_id,${parent ? 'staff_user_id' : 'parent_user_id'} as recipient,closed_at
      from ${threads} where student_id=$1`,[req.params.id]);
    return { contacts,threads:list };
  });
  get('/message-threads/:id',params(['id']),async (client,req) => {
    const { rowCount } = await client.query(`select id from ${threads} where id=$1`,[req.params.id]);
    if (!rowCount) throw new Failure(404,'thread_unavailable');
    const { rows } = await client.query(`
      select id,body,created_at,sender_id=app.current_user() as own from (
        select id,body,created_at,sender_id from ${messages} where thread_id=$1 order by created_at desc,id desc limit 100
      ) recent order by created_at,id`,[req.params.id]);
    return rows;
  });
  post('/message-threads',z.strictObject({ student:uuid,school:uuid,recipient:uuid }),async (client,input) => {
    const { rows:[row] } = await client.query('select app.open_message_thread($1,$2,$3) as id',[input.student,input.school,input.recipient]);
    return row;
  });
  post('/messages',z.strictObject({ thread:uuid,text:jsonbText.pipe(z.string().trim().min(1).max(10000)) }),async (client,input) => {
    const { rowCount } = await client.query(`
      insert into messages(school_id,thread_id,body) select school_id,id,$2 from ${threads} where id=$1`,[input.thread,input.text]);
    if (!rowCount) throw new Failure(404,'thread_unavailable');
    return { sent:true };
  });

  const set = z.strictObject({ locale:z.enum(['sr-Cyrl','sr-Latn']) });
  post('/me/locale',set,async (client,input) => {
    const { rows:[result] } = await client.query('select app.account_locale($1) as locale',[input.locale]);
    return result;
  });
  post('/me/quiet-hours',quietHours,async (client,input) => {
    await client.query(`
      insert into notification_prefs(user_id,quiet_start,quiet_end) values(app.current_user(),$1,$2)
      on conflict(user_id) do update set quiet_start=excluded.quiet_start,quiet_end=excluded.quiet_end`,[input.start,input.end]);
    return input;
  });
  get('/me/preferences',noInput,async client => {
    const { rows:[result] } = await client.query(`
      select app.account_locale() as locale,to_char(p.quiet_start,'HH24:MI') as start,to_char(p.quiet_end,'HH24:MI') as end
      from (select app.current_user() as user_id) u left join notification_prefs p using(user_id)`);
    return result;
  });
}
