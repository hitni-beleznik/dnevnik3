import nodemailer from 'nodemailer';
import { unseal, planeOrigin } from '../../packages/domain/deployment.mjs';
import { translate } from '../../packages/domain/serbian.mjs';
import { transaction } from '../api/db.mjs';

export function mailText(kind, secret, locale) {
  const title = 'Дневник3';
  const staff = planeOrigin('staff');
  const parent = planeOrigin('parent');
  const messages = {
    invite:['Позив за родитеље','Школа вас позива да приступите школском дневнику. Позив важи 72 сата.\n\n' +
      parent + '/?plane=parent#invite=' + secret],
    setup:['Подесите приступ','Овај уређај ће бити ваш кључ. Без лозинке. Веза важи 72 сата.\n\n' +
      staff + '/#setup=' + secret],
    login:['Нова пријава на ваш налог','Неко се управо пријавио на ваш налог. Ако то нисте ви, притисните „Нисам ја“.\n\n' + staff + '/#security'],
    eid_linked:['еИД повезан','Електронски идентитет је повезан са вашим налогом. Ако то нисте ви, притисните „Нисам ја“.\n\n' + staff + '/#security'],
    incident:['Пријава је пријављена као сумњива','Одјавили смо све уређаје и опозвали приступне кључеве. ' +
      'Обавестили смо школу. За нови приступ обратите се координатору или, за родитељски приступ, затражите нови позив школе.'],
    recovery:['Опоравак приступа','По захтеву за опоравак одјавили смо све уређаје и опозвали старе приступне кључеве. ' +
      'Нова веза за подешавање стиже засебно. Ако нисте тражили опоравак, јавите се координатору.'],
    digest:['Дневни преглед','Имате нове уносе у школском дневнику. Пријавите се да бисте их погледали.\n\n' + parent + '/?plane=parent'],
  };
  const [subject,body] = messages[kind];
  const t = locale === 'sr-Latn' ? translate : value => value;
  return { subject:t(title + ' · ' + subject),text:t(body + '\n\n' + title + ' — школски дневник отвореног кода') };
}

export function mailTasks(db, deadLetter) {
  const publicDemo = process.env.D3_PUBLIC_DEMO === '1';
  const transport = nodemailer.createTransport(publicDemo ? {
    host:'mailpit',port:1025,ignoreTLS:true,connectionTimeout:5000,greetingTimeout:5000,socketTimeout:8000,
  } : {
    host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT ?? 587),secure:process.env.SMTP_SECURE === '1',
    requireTLS:process.env.SMTP_REQUIRE_TLS !== '0',connectionTimeout:5000,greetingTimeout:5000,socketTimeout:8000,
    ...(process.env.SMTP_USER ? { auth:{ user:process.env.SMTP_USER,pass:process.env.SMTP_PASSWORD } } : {}),
  });
  const hourly = Number(process.env.MAIL_PER_SCHOOL_HOUR ?? 600);
  const burst = Number(process.env.MAIL_PER_SCHOOL_BURST ?? 900);
  if (![hourly,burst].every(value => Number.isSafeInteger(value) && value >= 1 && value <= 1000000)) {
    throw new Error('Invalid mail quota');
  }
  async function sendNext() {
    return transaction(db, async client => {
      const { rows:[row] } = await client.query(`
        select o.*,app.mail_locale(o.recipient) as locale from jobs.mail_outbox o where sent_at is null and attempts<3 and available_at<=now()
        and (secret is null or available_at < now() and exists (
          select 1 from app.deliverable_mail_links where dedupe=o.dedupe
        ))
        and not exists(select from jobs.mail_quota q where q.school_id is not distinct from o.school_id
          and jobs.mail_debt(q.count,q.started_at,$1,now())+1>$2)
        order by case o.kind when 'recovery' then 0 when 'incident' then 0
          when 'setup' then 1 when 'invite' then 1 else 2 end,
          available_at,id for update skip locked limit 1`,[hourly,burst]);
      if (!row) return false;
      const quota = await client.query(`
        insert into jobs.mail_quota as q values($1,now(),1)
        on conflict(school_id) do update set
          started_at=greatest(q.started_at,excluded.started_at),
          count=jobs.mail_debt(q.count,q.started_at,$2,excluded.started_at)+1
        where jobs.mail_debt(q.count,q.started_at,$2,excluded.started_at)+1<=$3`,[row.school_id,hourly,burst]);
      if (!quota.rowCount) return false;
      try {
        await transport.sendMail({ from:process.env.SMTP_FROM,to:row.recipient,
          messageId:'<' + row.id + '@' + new URL(planeOrigin('staff')).hostname + '>',
          ...mailText(row.kind,row.secret && unseal(row.secret),row.locale) });
      } catch {
        const attempts = row.attempts+1;
        await client.query(`update jobs.mail_outbox set attempts=$2::int,available_at=now()+$2::int*interval '30 seconds',
          secret=case when $2>=3 then null else secret end,
          recipient=case when $2>=3 then null else recipient end where id=$1`,[row.id,attempts]);
        if (attempts===3) await deadLetter(client,'mail:'+row.id,'mail',attempts);
        return true;
      }
      await client.query('update jobs.mail_outbox set sent_at=now(),secret=null,recipient=null where id=$1',[row.id]);
      return true;
    });
  }
  return async () => {
    await db.query('select app.queue_daily_digest()');
    await db.query(`delete from jobs.mail_outbox where secret is not null
      and not exists(select from app.deliverable_mail_links l where l.dedupe=mail_outbox.dedupe)`);
    for (let count=0;count<10 && await sendNext();count++) {}
  };
}
