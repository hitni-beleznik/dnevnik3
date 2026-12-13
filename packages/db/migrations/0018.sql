begin;
set local role migrator;

create table app.calendar_proposals (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  day date not null,
  kind text check(kind in ('school','holiday','saturday_as')),
  follows_weekday smallint check(follows_weekday between 1 and 5),
  previous_kind text,
  previous_weekday smallint,
  requested_by uuid not null references users(id),
  requested_at timestamptz not null default now(),
  approved_by uuid references users(id),
  approved_at timestamptz,
  decision_xid xid8,
  check ((kind='saturday_as')=(follows_weekday is not null)),
  check (approved_by is distinct from requested_by)
);
alter table app.calendar_proposals enable row level security;
create policy calendar_proposals_read on app.calendar_proposals for select to api_staff using(app.is_school_admin(school_id));
grant select(id,school_id,school_year_id,day,kind,follows_weekday,requested_by,requested_at,approved_at) on app.calendar_proposals to api_staff;
create unique index calendar_pending on app.calendar_proposals(school_id,school_year_id,day) where approved_at is null;
create trigger audit_calendar_proposal after insert or update on app.calendar_proposals
  for each row execute function app.write_audit('calendar_proposals');

-- The national entry is the fallback for a removed school override.
-- First teaching day includes ordinary weekdays. The end of term is explicit.
create function app.calendar_boundary(p_school uuid,p_year uuid,p_day date,p_kind text)
returns table(term term_no,old_first date,new_first date,old_last date,new_last date,start_on date)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  with bounds as (
    select case when p_day<y.term2_starts_on then '1' else '2' end::term_no as term,
      case when p_day<y.term2_starts_on then y.starts_on else y.term2_starts_on end as start_on,
      case when p_day<y.term2_starts_on then y.term2_starts_on-1 else y.ends_on end as end_on
    from school_years y where y.id=p_year
  ), effective as (
    select distinct on (d.day) d.day,d.kind from calendar_days d,bounds b
    where d.school_year_id=p_year and (d.school_id=p_school or d.school_id is null)
      and d.day between b.start_on and b.end_on order by d.day,d.school_id nulls last
  ), days as (
    select d.day::date as day,e.kind as old_kind,
      case when d.day::date=p_day then coalesce(p_kind,(
        select n.kind from calendar_days n where n.school_year_id=p_year and n.school_id is null and n.day=p_day
      )) else e.kind end as new_kind
    from bounds b cross join lateral generate_series(b.start_on,b.end_on,interval '1 day') d(day)
    left join effective e on e.day=d.day::date
  )
  select b.term,
    min(d.day) filter(where coalesce(d.old_kind in ('school','saturday_as'),extract(isodow from d.day)<6)),
    min(d.day) filter(where coalesce(d.new_kind in ('school','saturday_as'),extract(isodow from d.day)<6)),
    max(d.day) filter(where d.old_kind in ('school','saturday_as')),
    max(d.day) filter(where d.new_kind in ('school','saturday_as')),b.start_on
  from bounds b cross join days d group by b.term,b.start_on
$$;

create function app.pending_calendar_days(p_school uuid,p_year uuid)
returns table(id uuid,day date,kind text,follows_weekday smallint,own boolean,
  old_first date,new_first date,old_opens date,old_closes date,new_opens date,new_closes date)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select p.id,p.day,p.kind,p.follows_weekday,p.requested_by=app.current_user(),b.old_first,b.new_first,
    b.old_last-14,b.old_last+30,b.new_last-14,b.new_last+30
  from app.calendar_proposals p cross join lateral app.calendar_boundary(p_school,p_year,p.day,p.kind) b
  where (p.school_id,p.school_year_id)=(p_school,p_year) and p.approved_at is null and app.is_school_admin(p_school)
  order by p.day
$$;
revoke all on function app.pending_calendar_days(uuid,uuid) from public;
grant execute on function app.pending_calendar_days(uuid,uuid) to api_staff;

create function app.calendar_day_lock(p_school uuid,p_year uuid,p_day date) returns void
language sql set search_path=pg_catalog,public,app,pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended('calendar:'||p_school||':'||p_year||':'||p_day,0))
$$;

create function app.check_calendar_edit(p_school uuid,p_year uuid,p_day date,p_kind text,p_weekday smallint)
returns boolean language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare boundary record;
declare today date := (statement_timestamp() at time zone 'Europe/Belgrade')::date;
begin
  if not exists(select from school_years y where y.id=p_year and y.is_current and p_day between y.starts_on and y.ends_on)
    or coalesce(p_kind='saturday_as',false)<>(p_weekday is not null)
    or (p_kind='saturday_as' and extract(isodow from p_day)<>6)
  then raise check_violation; end if;
  perform app.calendar_day_lock(p_school,p_year,p_day);
  if coalesce(p_kind,(select kind from calendar_days where school_id is null and (school_year_id,day)=(p_year,p_day)))='holiday'
    and exists(select from lessons where (school_id,school_year_id,lesson_date)=(p_school,p_year,p_day) and deleted_at is null)
  then raise check_violation using message='calendar_recorded_lessons'; end if;
  select * into boundary from app.calendar_boundary(p_school,p_year,p_day,p_kind);
  if boundary.old_first is not distinct from boundary.new_first and boundary.old_last is not distinct from boundary.new_last then
    return false;
  end if;
  perform app.lock_class_term(c.id,boundary.term) from classes c where (c.school_id,c.school_year_id)=(p_school,p_year) order by c.id;
  if today between greatest(boundary.start_on,boundary.old_last-14) and boundary.old_last+30 or exists(
    select from class_council_sessions co join classes c on c.id=co.class_id
    where (c.school_id,c.school_year_id,co.term)=(p_school,p_year,boundary.term) and co.status='closed'
  ) then raise check_violation using message='calendar_term_locked'; end if;
  return true;
end $$;

create function app.require_calendar_approval() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare target calendar_days%rowtype;
begin
  if app.current_user() is null then return coalesce(new,old); end if;
  if tg_op='UPDATE' and (old.school_id,old.school_year_id,old.day) is distinct from (new.school_id,new.school_year_id,new.day)
    then raise check_violation; end if;
  target:=coalesce(new,old);
  if target.school_id is null then return target; end if;
  -- Serialize boundary changes across days, including direct API-role writes.
  perform from schools where id=target.school_id for no key update;
  if app.check_calendar_edit(target.school_id,target.school_year_id,target.day,new.kind,new.follows_weekday)
    and not exists(select from app.calendar_proposals p where (p.school_id,p.school_year_id,p.day,p.approved_by,p.decision_xid)=
      (target.school_id,target.school_year_id,target.day,app.current_user(),pg_current_xact_id_if_assigned())
      and (p.kind,p.follows_weekday) is not distinct from (new.kind,new.follows_weekday))
  then raise check_violation using message='calendar_approval_required'; end if;
  return target;
end $$;
create trigger calendar_approval before insert or update or delete on calendar_days
  for each row execute function app.require_calendar_approval();

create function app.apply_calendar_day(p_school uuid,p_year uuid,p_day date,p_kind text,p_weekday smallint) returns boolean
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if p_kind is null then
    delete from calendar_days where (school_id,school_year_id,day)=(p_school,p_year,p_day);
  else
    insert into calendar_days(school_id,school_year_id,day,kind,follows_weekday)
      values(p_school,p_year,p_day,p_kind,p_weekday)
    on conflict(school_year_id,school_id,day) do update set kind=excluded.kind,follows_weekday=excluded.follows_weekday
    where (calendar_days.kind,calendar_days.follows_weekday) is distinct from (excluded.kind,excluded.follows_weekday);
  end if;
  return found;
end $$;

create function app.submit_calendar_day(p_school uuid,p_year uuid,p_day date,p_kind text,p_weekday smallint) returns text
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare previous calendar_days%rowtype;
begin
  perform app.lock_school_setup(p_school);
  select * into previous from calendar_days where (school_id,school_year_id,day)=(p_school,p_year,p_day);
  if (previous.kind,previous.follows_weekday) is not distinct from (p_kind,p_weekday) then return 'unchanged'; end if;
  if not app.check_calendar_edit(p_school,p_year,p_day,p_kind,p_weekday) then
    perform app.apply_calendar_day(p_school,p_year,p_day,p_kind,p_weekday);
    return 'update';
  end if;
  insert into app.calendar_proposals(school_id,school_year_id,day,kind,follows_weekday,previous_kind,previous_weekday,requested_by)
    values(p_school,p_year,p_day,p_kind,p_weekday,previous.kind,previous.follows_weekday,app.current_user())
  on conflict(school_id,school_year_id,day) where approved_at is null do update
    set kind=excluded.kind,follows_weekday=excluded.follows_weekday,requested_by=excluded.requested_by,
      requested_at=excluded.requested_at,previous_kind=excluded.previous_kind,previous_weekday=excluded.previous_weekday
    where (calendar_proposals.kind,calendar_proposals.follows_weekday) is distinct from (excluded.kind,excluded.follows_weekday);
  return case when found then 'proposed' else 'unchanged' end;
end $$;

create function app.approve_calendar_day(p_school uuid,p_year uuid,p_id uuid) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare proposal app.calendar_proposals%rowtype;
declare previous calendar_days%rowtype;
declare boundary record;
begin
  if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
  perform from schools where id=p_school for no key update;
  select * into proposal from app.calendar_proposals where (school_id,school_year_id,id)=(p_school,p_year,p_id) for update;
  if not found or proposal.requested_by=app.current_user() then raise insufficient_privilege; end if;
  if proposal.approved_at is not null then return; end if;
  select * into previous from calendar_days where (school_id,school_year_id,day)=(p_school,p_year,proposal.day);
  if (previous.kind,previous.follows_weekday) is distinct from (proposal.previous_kind,proposal.previous_weekday)
    then raise check_violation using message='calendar_proposal_stale'; end if;
  select * into boundary from app.calendar_boundary(p_school,p_year,proposal.day,proposal.kind);
  if boundary.new_last is null or boundary.new_first is null or boundary.new_last-14<=boundary.start_on
    then raise check_violation using message='calendar_invalid_window'; end if;
  update app.calendar_proposals set approved_at=statement_timestamp(),approved_by=app.current_user(),
    decision_xid=pg_current_xact_id() where id=p_id;
  perform app.apply_calendar_day(p_school,p_year,proposal.day,proposal.kind,proposal.follows_weekday);
end $$;

create or replace function app.check_lesson_calendar() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if new.deleted_at is null and (tg_op='INSERT' or new.lesson_date is distinct from old.lesson_date or old.deleted_at is not null) then
    perform app.calendar_day_lock(new.school_id,new.school_year_id,new.lesson_date);
    if (select kind from calendar_days d where d.school_year_id=new.school_year_id and d.day=new.lesson_date
      and (d.school_id=new.school_id or d.school_id is null) order by (d.school_id is not null) desc limit 1)='holiday'
    then raise check_violation using message='The calendar marks this date as a holiday'; end if;
  end if;
  return new;
end $$;
drop trigger lesson_calendar on lessons;
create trigger lesson_calendar before insert or update of lesson_date,deleted_at on lessons
  for each row execute function app.check_lesson_calendar();

revoke all on function app.calendar_boundary(uuid,uuid,date,text),app.calendar_day_lock(uuid,uuid,date),
  app.check_calendar_edit(uuid,uuid,date,text,smallint),app.require_calendar_approval(),
  app.apply_calendar_day(uuid,uuid,date,text,smallint),app.submit_calendar_day(uuid,uuid,date,text,smallint),
  app.approve_calendar_day(uuid,uuid,uuid) from public;
grant execute on function app.submit_calendar_day(uuid,uuid,date,text,smallint),app.approve_calendar_day(uuid,uuid,uuid) to api_staff;
commit;
