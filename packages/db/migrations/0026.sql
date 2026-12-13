begin;
set local role migrator;

create table app.enrol_requests (
  id uuid primary key,
  school_id uuid not null references schools(id),
  student_id uuid not null references students(id),
  payload_hash bytea not null
);

create or replace function app.enrol_pupil(p_school uuid,p_year uuid,p_id uuid,p_class uuid,p_job text,
  p_first text,p_last text,p_date date,p_roll smallint,p_birth date,p_address text)
returns uuid language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp set timezone='Europe/Belgrade' as $$
declare
  room classes%rowtype;
  pupil students%rowtype;
  pupil_id uuid;
  replay app.enrol_requests%rowtype;
  request_hash bytea := sha256(convert_to(jsonb_build_array(p_class,p_job,p_first,p_last,p_date,p_roll,p_birth,p_address)::text,'UTF8'));
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  perform app.require_writable_year(p_year);
  select * into room from classes where (school_id,school_year_id,id)=(p_school,p_year,p_class) for update;
  if not found or p_job !~ '^[A-Z0-9]{16}$' or p_date>current_date or p_birth>=p_date or not exists (
    select from school_years where id=p_year and p_date between starts_on and ends_on
  ) then raise check_violation; end if;
  perform pg_advisory_xact_lock(hashtextextended('enrol:'||p_id,0));
  select * into replay from app.enrol_requests where id=p_id;
  if found then
    if replay.school_id=p_school and replay.payload_hash=request_hash then return replay.student_id; end if;
    raise check_violation;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('enrol-job:'||p_job,0));
  select s.* into pupil from students s join student_identifiers i on i.student_id=s.id where i.job=p_job for update of s;
  if found then
    pupil_id:=pupil.id;
    if exists(select from enrollments where student_id=pupil_id and status='active') then
      if pupil.school_id=p_school and (pupil.id,pupil.first_name,pupil.last_name)=(p_id,p_first,p_last)
        and exists(select from enrollments where (student_id,class_id,enrolled_on)=(p_id,p_class,p_date)) then
        return p_id; -- replay of an enrolment written before this migration
      end if;
      raise check_violation using message=case when pupil.school_id=p_school then 'register_job_exists' else 'register_job_transfer' end;
    end if;
    if (pupil.first_name,pupil.last_name) is distinct from (p_first,p_last)
      or not coalesce((select status='left' and left_on<p_date from enrollments
        where student_id=pupil_id order by enrolled_on desc limit 1),false) then
      raise check_violation using message='register_job_exists';
    end if;
    if pupil.school_id<>p_school then
      update students set school_id=p_school,program_id=room.program_id,photo_path=null where id=pupil_id;
      insert into guardians(school_id,student_id,user_id,invite_email,relation,accepted_at)
      select p_school,g.student_id,g.user_id,g.invite_email,g.relation,g.accepted_at
      from guardians g join memberships m on (m.school_id,m.user_id,m.role)=(g.school_id,g.user_id,'guardian'::member_role)
      where (g.school_id,g.student_id)=(pupil.school_id,pupil_id) and g.accepted_at is not null and g.access_enabled and m.active
      on conflict (school_id,student_id,invite_email) do nothing;
      insert into memberships(school_id,user_id,role)
      select p_school,g.user_id,'guardian'::member_role from guardians g
      where (g.school_id,g.student_id)=(p_school,pupil_id) and g.accepted_at is not null and g.access_enabled
      on conflict (school_id,region_id,user_id,role) do nothing;
    end if;
  else
    pupil_id:=p_id;
    insert into students(id,school_id,program_id,first_name,last_name)
      values(pupil_id,p_school,room.program_id,p_first,p_last);
    insert into student_identifiers(student_id,job) values(pupil_id,p_job);
  end if;
  if p_roll is not null and exists(select from enrollments where (class_id,roll_no)=(p_class,p_roll) and status='active') then
    raise check_violation using message='register_roll_taken';
  end if;
  insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no)
    values(p_school,pupil_id,p_class,p_date,p_roll);
  if p_birth is not null or p_address is not null then
    insert into student_private(school_id,student_id,birth_date,address) values(p_school,pupil_id,p_birth,p_address)
    on conflict (school_id,student_id) do update set
      birth_date=coalesce(excluded.birth_date,student_private.birth_date),
      address=coalesce(excluded.address,student_private.address);
  end if;
  insert into app.enrol_requests values(p_id,p_school,pupil_id,request_hash);
  return pupil_id;
end $$;

create or replace function app.leave_school(p_school uuid,p_year uuid,p_student uuid,p_date date,p_status text,p_reason text)
returns void language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp set timezone='Europe/Belgrade' as $$
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  perform app.require_writable_year(p_year);
  perform from students where (id,school_id)=(p_student,p_school) for update;
  if not found then raise insufficient_privilege; end if;
  if p_status not in ('left','completed') or p_date>current_date or not exists (
    select from school_years where id=p_year and p_date between starts_on and ends_on
  ) then raise check_violation; end if;
  if exists(select from grades where (school_id,school_year_id,student_id)=(p_school,p_year,p_student) and graded_on>p_date
    union all select from absences a join lessons l on (a.school_year_id,a.lesson_id)=(l.school_year_id,l.id)
      where (a.school_id,a.school_year_id,a.student_id)=(p_school,p_year,p_student) and l.lesson_date>p_date
    union all select from descriptive_assessments d join classes c on c.id=d.class_id
      where (d.school_id,c.school_year_id,d.student_id)=(p_school,p_year,p_student) and d.assessment_date>p_date
    union all select from activities a join classes c on c.id=a.class_id
      where (a.school_id,c.school_year_id,a.student_id)=(p_school,p_year,p_student) and a.happened_on>p_date
  ) then raise check_violation; end if;
  update enrollments e set status=p_status,left_on=p_date,left_reason=p_reason from classes c
    where c.id=e.class_id and c.school_year_id=p_year and (e.school_id,e.student_id)=(p_school,p_student)
      and e.status='active' and e.enrolled_on<=p_date;
  if not found and not exists(select from enrollments e join classes c on c.id=e.class_id
    where (e.school_id,e.student_id,c.school_year_id,e.status,e.left_on,e.left_reason)
      =(p_school,p_student,p_year,p_status,p_date,p_reason)) then raise check_violation; end if;
  delete from app.pupil_photos where (school_id,student_id)=(p_school,p_student)
    and not exists(select from enrollments where (school_id,student_id)=(p_school,p_student) and status='active');
end $$;

create or replace function app.save_pupil_photo(p_student uuid,p_image bytea) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare school uuid;
begin
  select school_id into school from students where id=p_student for update;
  if not app.can_read_pupil_photo(school,p_student) or
     not (app.has_role(school,'secretary') or app.is_pupil_class_teacher(school,p_student)) then
    raise insufficient_privilege;
  end if;
  if p_image is null then
    delete from app.pupil_photos where (school_id,student_id)=(school,p_student);
    return;
  end if;
  insert into app.pupil_photos(school_id,student_id,image) values(school,p_student,p_image)
  on conflict(school_id,student_id) do update set image=excluded.image;
end $$;

alter table schools add column school_code text unique;

create function app.search_transfer_schools(p_school uuid,p_search text,p_page int)
returns table (school uuid,school_name text,city text,code text)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select s.id,s.name,s.city,coalesce(s.school_code,s.id::text)
  from schools s
  where s.id<>p_school and app.has_role(p_school,'secretary')
    and not exists(select from regexp_split_to_table(app.room_key(p_search),'[[:space:]]+') term
      where strpos(app.room_key(concat_ws(' ',s.name,s.city,s.school_code,s.id)),term)=0)
  order by s.name,s.id offset (greatest(p_page,0)::bigint*25) limit 26
$$;
grant execute on function app.search_transfer_schools(uuid,text,int) to api_staff;

create function app.move_transfer_photo() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  update app.pupil_photos set school_id=new.destination_school_id
    where (school_id,student_id)=(new.school_id,new.student_id);
  return null;
end $$;
create trigger transfer_photo after update on student_transfers for each row
  when (old.accepted_at is null and new.accepted_at is not null) execute function app.move_transfer_photo();

-- Recover the photo from the last accepted transfer if the receiving school
-- has not already uploaded its own. Remove copies outside current enrolments.
with latest as (
  select distinct on (student_id) student_id,school_id,destination_school_id
  from student_transfers where accepted_at is not null order by student_id,accepted_at desc,id
)
update app.pupil_photos old_photo set school_id=t.destination_school_id
from latest t join students s on (s.id,s.school_id)=(t.student_id,t.destination_school_id)
where (old_photo.school_id,old_photo.student_id)=(t.school_id,t.student_id)
  and exists(select from enrollments e where (e.school_id,e.student_id)=(s.school_id,s.id) and e.status='active')
  and not exists(select from app.pupil_photos p where (p.school_id,p.student_id)=(s.school_id,s.id));

delete from app.pupil_photos photo where not exists(
  select from enrollments e where (e.school_id,e.student_id)=(photo.school_id,photo.student_id) and e.status='active'
);

-- Audit only the metadata of the image row.
create or replace function app.write_audit() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp
set timezone = 'UTC' set datestyle = 'ISO, YMD' set bytea_output = 'hex' as $$
declare
  before_row jsonb;
  after_row jsonb;
  data_row jsonb;
  event_payload jsonb;
  event_hash bytea;
  school uuid;
  year uuid;
  stream text;
  scope uuid;
  context jsonb := app.request_context();
  private_fields constant text[] := array['class_teacher_notes','health_reason_ciphertext',
    'image','secret_ciphertext','token_hash','ip_hash','invite_token_hash','invite_email','credential_id','public_key'];
begin
  if tg_op <> 'INSERT' then before_row := to_jsonb(old); end if;
  if tg_op <> 'DELETE' then after_row := to_jsonb(new); end if;
  data_row := coalesce(after_row,before_row);
  if session_user='svc_auth' and tg_argv[0] in ('devices','webauthn_credentials','totp_secrets')
     and ((context->>3)::uuid is distinct from (data_row->>'user_id')::uuid or context->>4 is null) then
    raise invalid_authorization_specification using message = 'Credential changes require the account session';
  end if;
  school := (case when tg_argv[0]='schools' then data_row->>'id' else data_row->>'school_id' end)::uuid;
  if tg_argv[0] in ('users','devices','webauthn_credentials','totp_secrets')
      or (tg_argv[0]='memberships' and school is null) then
    stream := 'user';
    scope := (case when tg_argv[0]='users' then data_row->>'id' else data_row->>'user_id' end)::uuid;
    school := null;
  elsif school is not null then
    stream := case when context->>2='api_parent' then 'parent' else 'staff' end;
    scope := school;
    year := (data_row->>'school_year_id')::uuid;
    if year is null and data_row ? 'class_id' then
      select c.school_year_id into year from classes c where c.id=(data_row->>'class_id')::uuid;
    end if;
    if year is null then select y.id into year from school_years y where y.is_current; end if;
  else
    return null;
  end if;

  event_payload := jsonb_build_array(before_row-private_fields,after_row-private_fields);
  if tg_argv[0]='messages' then
    select hmac(convert_to(event_payload::text,'UTF8'),key,'sha256') into strict event_hash
    from app.audit_message_key;
    event_payload := null;
  else
    event_hash := sha256(convert_to(event_payload::text,'UTF8'));
  end if;
  insert into app.audit_pending (stream_kind,stream_id,school_id,school_year_id,
    actor_id,session_id,device_id,operation_id,table_name,row_id,action,payload,payload_hash)
  values (stream,scope,school,year,(context->>3)::uuid,(context->>4)::uuid,(context->>5)::uuid,
    (context->>6)::uuid,tg_argv[0],coalesce(data_row->>'id',data_row->>'student_id',data_row->>'user_id',data_row->>'class_id')::uuid,
    lower(tg_op),event_payload,event_hash);
  return null;
end $$;


create trigger audit_pupil_photos after insert or update or delete on app.pupil_photos
  for each row execute function app.write_audit('pupil_photos');

commit;
