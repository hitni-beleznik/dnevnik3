begin;
set local role migrator;

create function app.can_approve_hardware(p_school uuid) returns boolean
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select app.has_role(p_school,'coordinator')
    or (app.has_regional_office() and app.can_inspect_school(p_school))
$$;
grant execute on function app.can_approve_hardware(uuid) to api_staff;

alter policy hardware_director_read on app.hardware_requests
  using(app.has_role(school_id,'director') or app.can_approve_hardware(school_id));

-- The director can initiate replacement of their own key. Another authorized
-- person must still approve, and the recipient can never be the final approver.
alter table app.hardware_requests drop constraint hardware_requests_check,
  add constraint hardware_distinct_approval check(approved_by<>user_id and approved_by<>requested_by);

create or replace function app.request_hardware_setup(p_school uuid,p_year uuid,p_user uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare request_id uuid;
begin
  if not app.has_role(p_school,'director') or not exists(
    select from memberships where school_id=p_school and user_id=p_user and active
      and role in ('director','coordinator','secretary','pedagogue')
  ) then raise insufficient_privilege; end if;
  insert into app.hardware_requests(school_id,school_year_id,user_id,requested_by)
    values(p_school,p_year,p_user,app.current_user())
  on conflict(school_id,school_year_id,user_id) where approved_at is null do nothing returning id into request_id;
  if request_id is null then select id into request_id from app.hardware_requests
    where (school_id,school_year_id,user_id)=(p_school,p_year,p_user) and approved_at is null;
  end if;
  return request_id;
end $$;

create or replace function app.approve_hardware_setup(p_school uuid,p_year uuid,p_request uuid,p_hash bytea,p_secret text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare request app.hardware_requests%rowtype;
begin
  if not app.can_approve_hardware(p_school) then raise insufficient_privilege; end if;
  select * into request from app.hardware_requests where (school_id,school_year_id,id)=(p_school,p_year,p_request) for update;
  if not found or app.current_user() in (request.requested_by,request.user_id) or not exists(
    select from memberships where school_id=p_school and user_id=request.requested_by and active and role='director'
  ) or not exists(
    select from memberships where school_id=p_school and user_id=request.user_id and active
      and role in ('director','coordinator','secretary','pedagogue')
  ) then raise insufficient_privilege; end if;
  if request.approved_at is not null then return; end if;
  perform app.queue_hardware_setup(p_school,request.user_id,p_hash,p_secret);
  update app.hardware_requests set approved_by=app.current_user(),approved_at=statement_timestamp() where id=p_request;
end $$;

create function app.pending_hardware_setup(p_school uuid,p_year uuid)
returns table(id uuid,user_id uuid,label text,can_approve boolean)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select r.id,r.user_id,concat_ws(' ',u.first_name,u.last_name),
    app.can_approve_hardware(p_school) and app.current_user() not in (r.user_id,r.requested_by)
  from app.hardware_requests r join users u on u.id=r.user_id
  where (r.school_id,r.school_year_id)=(p_school,p_year) and r.approved_at is null
    and (app.has_role(p_school,'director') or app.can_approve_hardware(p_school))
  order by r.requested_at,r.id
$$;
grant execute on function app.pending_hardware_setup(uuid,uuid) to api_staff;

commit;
