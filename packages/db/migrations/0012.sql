begin;
set local role migrator;

alter table timetable_slots add column room text;
alter table timetable_slots add constraint timetable_room_conflict exclude using gist (
  school_id with =,(lower(room)) with =,weekday with =,period_no with =,
  (app.shift_range(shift,shift,'[]')) with &&,(daterange(valid_from,valid_to,'[]')) with &&
) where (room is not null);
grant update(room),insert(room) on timetable_slots to api_staff;

create table app.timetable_drafts (like timetable_slots including defaults including constraints including indexes);
alter table app.timetable_drafts enable row level security;
create table app.timetable_versions (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id),
  school_year_id uuid not null references school_years(id),
  version int not null,
  slots jsonb not null,
  publisher uuid not null references users(id),
  created_at timestamptz not null default now(),
  unique(school_id,school_year_id,version)
);
alter table app.timetable_versions enable row level security;
create trigger audit_timetable_version after insert on app.timetable_versions
for each row execute function app.write_audit('timetable_versions');

create function app.ensure_timetable_draft(p_school uuid,p_year uuid) returns void language plpgsql
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not exists (select from app.timetable_versions where school_id=p_school and school_year_id=p_year) then
    insert into app.timetable_drafts
    select t.* from timetable_slots t join classes c on c.id=t.class_id
    where t.school_id=p_school and c.school_year_id=p_year on conflict(id) do nothing;
    insert into app.timetable_versions(school_id,school_year_id,version,slots,publisher)
    values(p_school,p_year,0,'[]',app.current_user());
  end if;
end $$;

create function app.read_timetable(p_school uuid,p_year uuid)
returns table(id uuid,assignment_id uuid,weekday smallint,period_no smallint,shift shift_kind,
  room text,valid_from date,valid_to date,version int)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  with version as (select max(v.version) as number from app.timetable_versions v
    where v.school_id=p_school and v.school_year_id=p_year),
  slots as (
    select t.* from app.timetable_drafts t where (select number from version) is not null
    union all
    select t.* from timetable_slots t where (select number from version) is null
  )
  select t.id,t.assignment_id,t.weekday,t.period_no,t.shift,t.room,t.valid_from,t.valid_to,coalesce(v.number,0)
  from slots t join classes c on c.id=t.class_id cross join version v
  where c.school_year_id=p_year and t.school_id=p_school and app.is_school_admin(p_school)
  order by t.weekday,t.period_no,t.id
$$;

create function app.save_timetable_slot(p_school uuid,p_year uuid,p_id uuid,p_assignment uuid,
  p_day int,p_period int,p_shift shift_kind,p_room text,p_start date,p_end date)
returns boolean language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  a teaching_assignments%rowtype;
  final_day date;
begin
  perform app.lock_school_setup(p_school);
  select t.* into strict a from teaching_assignments t join classes c on c.id=t.class_id
    where t.id=p_assignment and t.school_id=p_school and c.school_year_id=p_year;
  select y.ends_on into final_day from school_years y where y.id=p_year and y.is_current
    and p_start between y.starts_on and y.ends_on and coalesce(p_end,y.ends_on) between p_start and y.ends_on;
  if final_day is null or length(p_room)>80 then raise check_violation; end if;
  p_end:=coalesce(p_end,final_day);
  perform app.ensure_timetable_draft(p_school,p_year);
  if p_id is null and exists (select from app.timetable_drafts d where
    (d.assignment_id,d.weekday,d.period_no,d.shift,d.valid_from)=(p_assignment,p_day,p_period,p_shift,p_start)
    and (d.room,d.valid_to) is not distinct from (p_room,p_end)) then return false; end if;
  insert into app.timetable_drafts(id,school_id,class_id,assignment_id,teacher_id,group_id,
    weekday,period_no,shift,room,valid_from,valid_to)
  values(coalesce(p_id,gen_random_uuid()),p_school,a.class_id,a.id,a.teacher_id,a.group_id,p_day,p_period,p_shift,p_room,p_start,p_end)
  on conflict(id) do update set class_id=excluded.class_id,assignment_id=excluded.assignment_id,
    teacher_id=excluded.teacher_id,group_id=excluded.group_id,weekday=excluded.weekday,period_no=excluded.period_no,
    shift=excluded.shift,room=excluded.room,valid_from=excluded.valid_from,valid_to=excluded.valid_to
  where timetable_drafts.school_id=p_school and exists(select from classes c where c.id=timetable_drafts.class_id and c.school_year_id=p_year);
  return found;
exception when no_data_found then raise foreign_key_violation;
end $$;

create function app.remove_timetable_slot(p_school uuid,p_year uuid,p_id uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  perform app.lock_school_setup(p_school);
  perform app.ensure_timetable_draft(p_school,p_year);
  delete from app.timetable_drafts d using classes c
    where (d.id,d.school_id,d.class_id,c.school_year_id)=(p_id,p_school,c.id,p_year);
  return found;
end $$;

create function app.publish_timetable(p_school uuid,p_year uuid) returns int
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare
  snapshot jsonb;
  last_version app.timetable_versions%rowtype;
begin
  perform app.lock_school_setup(p_school);
  if not exists (select from school_years where id=p_year and is_current) then raise check_violation; end if;
  perform app.ensure_timetable_draft(p_school,p_year);
  select * into strict last_version from app.timetable_versions where school_id=p_school and school_year_id=p_year
    order by version desc limit 1;
  select coalesce(jsonb_agg(to_jsonb(d) order by d.id),'[]') into snapshot
    from app.timetable_drafts d join classes c on c.id=d.class_id where d.school_id=p_school and c.school_year_id=p_year;
  if last_version.version>0 and last_version.slots=snapshot then return last_version.version; end if;
  delete from timetable_slots t using classes c where t.class_id=c.id and t.school_id=p_school and c.school_year_id=p_year;
  insert into timetable_slots select (jsonb_populate_record(null::timetable_slots,slot)).*
    from jsonb_array_elements(snapshot) slot;
  insert into app.timetable_versions(school_id,school_year_id,version,slots,publisher)
    values(p_school,p_year,last_version.version+1,snapshot,app.current_user());
  return last_version.version+1;
end $$;

create function app.timetable_version(p_school uuid,p_year uuid) returns int
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select max(version) from app.timetable_versions where school_id=p_school and school_year_id=p_year and app.is_school_admin(p_school)
$$;
revoke all on function app.timetable_version(uuid,uuid) from public;
grant execute on function app.timetable_version(uuid,uuid) to api_staff;

revoke all on function app.ensure_timetable_draft(uuid,uuid),app.read_timetable(uuid,uuid),
  app.save_timetable_slot(uuid,uuid,uuid,uuid,int,int,shift_kind,text,date,date),
  app.remove_timetable_slot(uuid,uuid,uuid),app.publish_timetable(uuid,uuid) from public;
grant execute on function app.read_timetable(uuid,uuid),
  app.save_timetable_slot(uuid,uuid,uuid,uuid,int,int,shift_kind,text,date,date),
  app.remove_timetable_slot(uuid,uuid,uuid),app.publish_timetable(uuid,uuid) to api_staff;
commit;
