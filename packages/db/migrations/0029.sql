begin;
set local role migrator;

alter table student_transfers alter column destination_class_id drop not null;
alter table student_transfers add column destination_year_id uuid references school_years(id);
alter table student_transfers add check(destination_class_id is not null or destination_year_id is not null);
alter table student_transfers add check(accepted_at is null or destination_class_id is not null);

create function app.propose_school_transfer(p_school uuid,p_year uuid,p_student uuid,p_destination uuid,p_date date)
returns uuid language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp set timezone='Europe/Belgrade' as $$
declare transfer_id uuid;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(hashtextextended('transfer:'||p_student,0));
  select id into transfer_id from student_transfers
    where (school_id,student_id,destination_school_id,destination_year_id,transfer_date)=(p_school,p_student,p_destination,p_year,p_date)
      and closed_at is null and (accepted_at is not null or created_at+interval '720 hours'>clock_timestamp());
  if found then return transfer_id; end if;
  perform from students where (id,school_id)=(p_student,p_school) for update;
  if not found then raise insufficient_privilege; end if;
  if p_school=p_destination or not exists(select from schools where id=p_destination)
    or p_date>current_date or not exists(select from school_years where id=p_year and p_date between starts_on and ends_on)
    or not exists(select from enrollments where (school_id,student_id)=(p_school,p_student)
      and status='active' and enrolled_on<p_date and (left_on is null or left_on>=p_date))
    or exists(select from student_transfers where (school_id,student_id)=(p_school,p_student)
      and accepted_at is null and closed_at is null and created_at+interval '720 hours'>clock_timestamp()) then
    raise check_violation;
  end if;
  insert into student_transfers(school_id,student_id,destination_school_id,destination_year_id,transfer_date,proposed_by)
    values(p_school,p_student,p_destination,p_year,p_date,app.current_user()) returning id into transfer_id;
  return transfer_id;
end $$;

create or replace function app.accept_student_transfer(p_transfer uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp set timezone = 'Europe/Belgrade' as $$
declare
  proposal student_transfers%rowtype;
  source students%rowtype;
  destination classes%rowtype;
begin
  -- Refresh the snapshot after waiting for any concurrent dated register writes.
  if current_setting('transaction_isolation')<>'read committed' then
    raise feature_not_supported using message = 'Accept transfers at READ COMMITTED';
  end if;
  select * into proposal from student_transfers where id=p_transfer for update;
  if not found or not app.is_registrar(proposal.destination_school_id)
     or proposal.proposed_by=app.current_user() then
    raise insufficient_privilege using message = 'A different registrar at the destination school must accept the transfer';
  end if;
  select * into source from students where id=proposal.student_id for update;
  if source.school_id is distinct from proposal.school_id then
    raise check_violation using message = 'The pupil no longer belongs to the source school';
  end if;
  if proposal.accepted_at is not null or proposal.closed_at is not null
     or proposal.created_at+interval '720 hours'<=clock_timestamp() then
    raise check_violation using message = 'The transfer is no longer pending';
  end if;
  select * into destination from classes where id=proposal.destination_class_id for share;
  if not found or proposal.destination_year_id is not null and destination.school_year_id<>proposal.destination_year_id then
    raise check_violation;
  end if;
  perform app.require_writable_year(destination.school_year_id);
  if not exists (select from school_years where id=destination.school_year_id
                 and proposal.transfer_date between starts_on and ends_on) then
    raise check_violation using message = 'Transfer date must be in the destination school year';
  end if;
  if exists (
    select from grades g where (g.school_id,g.student_id)=(source.school_id,source.id)
      and g.graded_on>=proposal.transfer_date
    union all
    select from absences a join lessons l on (l.school_year_id,l.id)=(a.school_year_id,a.lesson_id)
      where (a.school_id,a.student_id)=(source.school_id,source.id) and l.lesson_date>=proposal.transfer_date
    union all
    select from descriptive_assessments d where (d.school_id,d.student_id)=(source.school_id,source.id)
      and d.assessment_date>=proposal.transfer_date
    union all
    select from activities a where (a.school_id,a.student_id)=(source.school_id,source.id)
      and a.happened_on>=proposal.transfer_date
    union all
    select from final_grades f left join class_council_sessions c on c.id=f.council_session_id
      where (f.school_id,f.student_id)=(source.school_id,source.id)
        and greatest(f.proposed_at::date,c.held_on)>=proposal.transfer_date
    union all
    select from behaviour_grades b join class_council_sessions c on c.id=b.council_session_id
      where (b.school_id,b.student_id)=(source.school_id,source.id) and c.held_on>=proposal.transfer_date
  ) then
    raise check_violation using message='transfer_source_entries';
  end if;
  update enrollments set status='left',left_on=proposal.transfer_date-1,left_reason='transfer'
  where student_id=source.id and school_id=source.school_id and status='active'
    and enrolled_on<proposal.transfer_date and (left_on is null or left_on>=proposal.transfer_date);
  if not found then raise check_violation using message = 'No active source enrollment for transfer'; end if;
  update students set school_id=destination.school_id,program_id=destination.program_id,photo_path=null
    where id=source.id;
  insert into enrollments(school_id,student_id,class_id,enrolled_on,reason)
  values(destination.school_id,source.id,destination.id,proposal.transfer_date,'transfer');
  insert into guardians(school_id,student_id,user_id,invite_email,relation,accepted_at)
  select destination.school_id,g.student_id,g.user_id,g.invite_email,g.relation,g.accepted_at
  from guardians g join memberships m on (m.school_id,m.user_id,m.role)=(g.school_id,g.user_id,'guardian'::member_role)
  where (g.school_id,g.student_id)=(source.school_id,source.id)
    and g.accepted_at is not null and g.access_enabled and m.active
  order by g.id
  for share of g,m
  on conflict (school_id,student_id,invite_email) do update
    set user_id=excluded.user_id,relation=excluded.relation,accepted_at=excluded.accepted_at,
        invite_token_hash=null,invite_expires_at=null
    where guardians.user_id is null and guardians.accepted_at is null and guardians.access_enabled;

  insert into memberships(school_id,user_id,role)
  select destination.school_id,g.user_id,'guardian'::member_role from guardians g
  where (g.school_id,g.student_id)=(destination.school_id,source.id)
    and g.accepted_at is not null and g.access_enabled and g.user_id is not null
  union all
  select destination.school_id,m.user_id,'student'::member_role from memberships m
  where (m.school_id,m.user_id,m.role)=(source.school_id,source.user_id,'student'::member_role) and m.active
  on conflict (school_id,region_id,user_id,role) do nothing;
  update student_transfers set accepted_at=clock_timestamp(),accepted_by=app.current_user()
  where id=p_transfer and created_at+interval '720 hours'>clock_timestamp();
  if not found then raise check_violation using message = 'The transfer has expired'; end if;
end $$;

create function app.decide_register_transfer(p_school uuid,p_year uuid,p_transfer uuid,p_action text,p_destination_class uuid)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare proposal student_transfers%rowtype;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  select t.* into proposal from student_transfers t left join classes c on c.id=t.destination_class_id
    where t.id=p_transfer and coalesce(t.destination_year_id,c.school_year_id)=p_year and
      (case when p_action='withdrawn' then t.school_id else t.destination_school_id end)=p_school
    for update of t;
  if not found or (p_action='accept' and proposal.proposed_by=app.current_user()) then
    raise no_data_found;
  end if;
  if p_action='accept' and proposal.accepted_at is not null then
    if p_destination_class is not null and p_destination_class is distinct from proposal.destination_class_id then raise check_violation; end if;
    return;
  end if;
  if p_action=proposal.closed_action then return; end if;
  if p_action='accept' and p_destination_class is not null then
    if not exists(select from classes where (school_id,school_year_id,id)=(p_school,p_year,p_destination_class)) then
      raise check_violation;
    end if;
    update student_transfers set destination_class_id=p_destination_class where id=p_transfer;
  end if;
  if p_action='accept' then perform app.accept_student_transfer(p_transfer);
  else perform app.close_student_transfer(p_transfer,p_action); end if;
end $$;

create or replace function app.transfer_inbox(p_school uuid,p_year uuid)
returns table (id uuid,first_name text,last_name text,other_school text,class_label text,source_label text,
  transfer_date date,expires_at timestamptz,direction text,status text,own boolean)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select t.id,case when t.school_id=p_school or t.accepted_at is not null then p.first_name else intake.first_name end,
    case when t.school_id=p_school or t.accepted_at is not null then p.last_name else intake.last_name end,
    s.name,c.label,intake.source_class_label,t.transfer_date,t.created_at+interval '720 hours',
    case when t.school_id=p_school then 'out' else 'in' end,
    case when t.accepted_at is not null then 'accepted' when t.closed_action is not null then t.closed_action
      when t.created_at+interval '720 hours'<=statement_timestamp() then 'expired' else 'pending' end,
    t.proposed_by=app.current_user()
  from student_transfers t left join classes c on c.id=t.destination_class_id
  join students p on p.id=t.student_id
  join schools s on s.id=case when t.school_id=p_school then t.destination_school_id else t.school_id end
  left join lateral app.pending_student_transfer(t.id) intake on t.destination_school_id=p_school
  where p_school in (t.school_id,t.destination_school_id) and coalesce(t.destination_year_id,c.school_year_id)=p_year and app.is_registrar(p_school)
  order by t.created_at desc,t.id limit 100
$$;


grant execute on function app.propose_school_transfer(uuid,uuid,uuid,uuid,date),
  app.decide_register_transfer(uuid,uuid,uuid,text,uuid) to api_staff;

alter table app.hardware_requests add column expired_at timestamptz;
drop index app.hardware_pending;
create unique index hardware_pending on app.hardware_requests(school_id,school_year_id,user_id)
  where approved_at is null and expired_at is null;

create or replace function app.queue_hardware_setup(p_school uuid,p_user uuid,p_hash bytea,p_secret text) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare address text;
begin
  perform app.lock_account(p_user);
  select email into address from app.verified_addresses where user_id=p_user;
  if not found then raise check_violation using message='hardware_address_required'; end if;
  update app.passkey_setups set used_at=now() where user_id=p_user and hardware and used_at is null;
  insert into app.passkey_setups(token_hash,user_id,expires_at,hardware)
    values(p_hash,p_user,now()+interval '72 hours',true);
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe,secret)
    values(p_school,address,'setup','setup:'||encode(p_hash,'hex'),p_secret);
end $$;

create or replace function app.request_hardware_setup(p_school uuid,p_year uuid,p_user uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare request_id uuid;
begin
  if not app.has_role(p_school,'director') or not exists(
    select from memberships where school_id=p_school and user_id=p_user and active
      and role in ('director','coordinator','secretary','pedagogue')
  ) then raise insufficient_privilege; end if;
  update app.hardware_requests set expired_at=statement_timestamp()
  where (school_id,school_year_id,user_id)=(p_school,p_year,p_user) and approved_at is null and expired_at is null
    and requested_at<=statement_timestamp()-interval '7 days';
  insert into app.hardware_requests(school_id,school_year_id,user_id,requested_by)
    values(p_school,p_year,p_user,app.current_user())
  on conflict(school_id,school_year_id,user_id) where approved_at is null and expired_at is null do nothing returning id into request_id;
  if request_id is null then select id into request_id from app.hardware_requests
    where (school_id,school_year_id,user_id)=(p_school,p_year,p_user) and approved_at is null and expired_at is null;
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
  if request.expired_at is not null or request.requested_at<=statement_timestamp()-interval '7 days' then
    raise check_violation using message='hardware_request_expired';
  end if;
  perform app.queue_hardware_setup(p_school,request.user_id,p_hash,p_secret);
  update app.hardware_requests set approved_by=app.current_user(),approved_at=statement_timestamp() where id=p_request;
end $$;

create or replace function app.pending_hardware_setup(p_school uuid,p_year uuid)
returns table(id uuid,user_id uuid,label text,can_approve boolean)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select r.id,r.user_id,concat_ws(' ',u.first_name,u.last_name),
    app.can_approve_hardware(p_school) and app.current_user() not in (r.user_id,r.requested_by)
  from app.hardware_requests r join users u on u.id=r.user_id
  where (r.school_id,r.school_year_id)=(p_school,p_year) and r.approved_at is null and r.expired_at is null and r.requested_at>statement_timestamp()-interval '7 days'
    and (app.has_role(p_school,'director') or app.can_approve_hardware(p_school))
  order by r.requested_at,r.id
$$;
commit;
