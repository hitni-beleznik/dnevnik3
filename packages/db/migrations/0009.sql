begin;
set local role migrator;

create function app.passkey_display_name(p_user uuid,p_invite bytea) returns text
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select concat_ws(' · ',concat_ws(' ',u.first_name,u.last_name),
    (select s.name from schools s where s.id=coalesce(
      (select g.school_id from guardians g where g.invite_token_hash=p_invite limit 1),
      (select m.school_id from memberships m where m.user_id=u.id and m.active and m.school_id is not null
        order by m.school_id limit 1))))
  from users u where u.id=p_user
$$;

create function app.account_locale(p_locale text default null) returns text
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare actor uuid := app.current_user();
declare result text;
begin
  if actor is null then raise insufficient_privilege using message='Account required'; end if;
  if p_locale is not null then
    if p_locale not in ('sr-Cyrl','sr-Latn') then raise check_violation using message='Unknown script'; end if;
    update users set locale=p_locale where id=actor;
    return p_locale;
  end if;
  select locale into result from users where id=actor;
  return result;
end $$;

create function app.mail_locale(p_address text) returns text
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select u.locale from app.verified_addresses v join users u on u.id=v.user_id where v.email=p_address
$$;

alter table notification_prefs add column quiet_start time, add column quiet_end time,
  add constraint both_quiet_hours check ((quiet_start is null)=(quiet_end is null) and quiet_start is distinct from quiet_end
    or quiet_start is null and quiet_end is null);
grant insert (quiet_start,quiet_end),update (quiet_start,quiet_end) on notification_prefs to api_staff,api_parent;

create function app.outside_quiet_hours(p_start time,p_end time) returns boolean
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select case when p_start is null then true
    when p_start<p_end then not (t>=p_start and t<p_end)
    else t>=p_end and t<p_start end
  from (select (now() at time zone 'Europe/Belgrade')::time t) local
$$;

create function app.message_contacts(p_student uuid)
returns table (recipient uuid, display_name text, school_id uuid)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select distinct g.user_id,concat_ws(' ',u.first_name,u.last_name),g.school_id
  from guardians g join users u on u.id=g.user_id join enrollments e using(school_id,student_id)
  where app.request_role()='api_staff' and g.student_id=p_student
    and e.status='active' and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
    and app.allowed_thread_guardian(g.school_id,g.student_id,g.user_id)
    and (app.is_class_teacher(e.class_id) or exists(select from teaching_assignments a where a.class_id=e.class_id
      and a.teacher_id=app.current_user() and app.teaches_pupil(a.class_id,a.subject_id,g.student_id)))
  union
  select distinct u.id,concat_ws(' ',u.first_name,u.last_name),e.school_id
  from enrollments e join classes c on c.id=e.class_id
  join users u on u.id=c.class_teacher_id or u.id in (select a.teacher_id from teaching_assignments a
    where a.class_id=c.id and (a.group_id is null or exists(select from class_group_members g
      where g.group_id=a.group_id and g.student_id=e.student_id)))
  where app.request_role()='api_parent' and e.student_id=p_student and e.status='active'
    and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
    and app.is_guardian_of(e.student_id,e.school_id)
    and exists(select from memberships m where m.user_id=u.id and m.school_id=e.school_id and m.active
      and m.role in ('teacher','class_teacher'))
$$;

create function app.open_message_thread(p_student uuid,p_school uuid,p_recipient uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare actor uuid := app.current_user();
declare staff uuid := case when app.request_role()='api_staff' then actor else p_recipient end;
declare guardian uuid := case when app.request_role()='api_parent' then actor else p_recipient end;
declare result uuid;
begin
  if not exists(select from app.message_contacts(p_student) c where (c.recipient,c.school_id)=(p_recipient,p_school)) then
    raise insufficient_privilege using message='Recipient unavailable';
  end if;
  insert into message_threads(school_id,student_id,staff_user_id,parent_user_id)
  values(p_school,p_student,staff,guardian) on conflict(school_id,student_id,staff_user_id,parent_user_id)
  do nothing returning id into result;
  if result is null then
    select id into result from message_threads where (school_id,student_id,staff_user_id,parent_user_id)=(p_school,p_student,staff,guardian);
  end if;
  return result;
end $$;

create function app.message_notification() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  insert into notifications(school_id,user_id,student_id,kind,dedupe_key)
  select t.school_id,case when new.sender_id=t.staff_user_id then t.parent_user_id else t.staff_user_id end,
    t.student_id,'message','message:'||new.id from message_threads t where t.id=new.thread_id;
  return null;
end $$;
create trigger z_notify_message after insert on messages for each row execute function app.message_notification();

create or replace function app.deliverable_push() returns table (
  id uuid, kind text, endpoint text, p256dh text, auth text
) language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select n.id,n.kind,s.endpoint,s.p256dh,s.auth
  from notifications n join push_subscriptions s using(user_id)
  left join notification_prefs p using(user_id)
  where n.pushed_at is null and n.created_at>now()-interval '7 days'
    and coalesce(p.push_enabled,true)
    and (n.kind in ('login_alert','security_incident') or app.outside_quiet_hours(p.quiet_start,p.quiet_end))
    and (n.kind<>'message' or exists (select from message_threads t where t.student_id=n.student_id
      and t.school_id=n.school_id and (t.staff_user_id=n.user_id and exists(select from memberships m where (m.school_id,m.user_id)=(n.school_id,n.user_id) and m.role in ('teacher','class_teacher') and m.active)
        or t.parent_user_id=n.user_id and exists(select from guardians g join memberships m using(school_id,user_id)
          where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
            and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian'))))
    and (n.kind not in ('grade','absence') or exists (
      select from guardians g join memberships m using(school_id,user_id)
      where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
        and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian'
    ))
  order by n.created_at,n.id,s.id
$$;

create or replace function app.queue_daily_digest() returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
  select distinct n.school_id,v.email,'digest',
    'digest:'||n.school_id||':'||n.user_id||':'||local.day
  from notifications n join notification_prefs p using(user_id)
  join app.verified_addresses v using(user_id)
  cross join lateral (select (now() at time zone 'Europe/Belgrade')::date as day) local
  where app.outside_quiet_hours(p.quiet_start,p.quiet_end) and p.email_mode='daily' and n.kind in ('grade','absence','message')
    and (n.created_at at time zone 'Europe/Belgrade')::date=local.day-1
    and exists(select from guardians g join memberships m using(school_id,user_id)
      where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
        and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian')
  on conflict do nothing
$$;


create view parent_timetable with (security_barrier=true) as
select distinct p.student_id,t.id,t.weekday,t.period_no,coalesce(t.shift,c.shift) as shift,s.name as subject
from app.parent_pupils() p join enrollments e using(school_id,student_id)
join classes c on c.id=e.class_id join school_years y on y.id=c.school_year_id
join teaching_assignments a on a.class_id=e.class_id join timetable_slots t on t.assignment_id=a.id
join subjects s on s.id=a.subject_id
where y.is_current and (statement_timestamp() at time zone 'Europe/Belgrade')::date
  between e.enrolled_on and coalesce(e.left_on,'infinity')
  and (statement_timestamp() at time zone 'Europe/Belgrade')::date between t.valid_from and coalesce(t.valid_to,'infinity')
  and (a.group_id is null or exists(select from class_group_members g where g.group_id=a.group_id and g.student_id=e.student_id));
grant select on parent_timetable to api_parent;

revoke all on function app.passkey_display_name(uuid,bytea),app.account_locale(text),app.mail_locale(text),
  app.outside_quiet_hours(time,time),app.message_contacts(uuid),app.open_message_thread(uuid,uuid,uuid),
  app.message_notification() from public;
grant execute on function app.passkey_display_name(uuid,bytea) to svc_auth;
grant execute on function app.mail_locale(text) to svc_jobs;
grant execute on function app.account_locale(text),app.message_contacts(uuid),app.open_message_thread(uuid,uuid,uuid) to api_parent,api_staff;
commit;
