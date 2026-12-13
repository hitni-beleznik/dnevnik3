begin;
set local role migrator;

create function app.outside_quiet_hours(p_start time,p_end time,p_clock timestamptz) returns boolean
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select case when p_start is null then true
    when p_start<p_end then not (t>=p_start and t<p_end)
    else t>=p_end and t<p_start end
  from (select (p_clock at time zone 'Europe/Belgrade')::time t) local
$$;

create or replace function app.outside_quiet_hours(p_start time,p_end time) returns boolean
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select app.outside_quiet_hours(p_start,p_end,statement_timestamp())
$$;

create function app.deliverable_push(p_clock timestamptz) returns table (
  id uuid, kind text, endpoint text, p256dh text, auth text
) language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select n.id,n.kind,s.endpoint,s.p256dh,s.auth
  from notifications n join push_subscriptions s using(user_id)
  left join notification_prefs p using(user_id)
  where n.pushed_at is null and n.created_at>now()-interval '7 days'
    and coalesce(p.push_enabled,true)
    and coalesce((select c.push_enabled from child_notification_prefs c
      where (c.user_id,c.student_id,c.kind)=(n.user_id,n.student_id,n.kind)),true)
    and (n.kind in ('login_alert','security_incident') or app.outside_quiet_hours(p.quiet_start,p.quiet_end,p_clock))
    and (n.kind<>'message' or exists (select from message_threads t where t.student_id=n.student_id
      and t.school_id=n.school_id and (t.staff_user_id=n.user_id and exists(select from memberships m where (m.school_id,m.user_id)=(n.school_id,n.user_id) and m.role in ('teacher','class_teacher') and m.active)
        or t.parent_user_id=n.user_id and exists(select from guardians g join memberships m using(school_id,user_id)
          where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
            and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian'))))
    and (n.kind not in ('grade','absence','term_results_revising') or exists (
      select from guardians g join memberships m using(school_id,user_id)
      where (g.school_id,g.student_id,g.user_id)=(n.school_id,n.student_id,n.user_id)
        and g.access_enabled and g.accepted_at is not null and m.active and m.role='guardian'
    ))
  order by n.created_at,n.id,s.id
$$;

create or replace function app.deliverable_push() returns table (
  id uuid, kind text, endpoint text, p256dh text, auth text
) language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select * from app.deliverable_push(statement_timestamp())
$$;

revoke all on function app.deliverable_push(timestamptz) from public;
commit;
