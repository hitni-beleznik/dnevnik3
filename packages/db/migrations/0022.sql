begin;
set local role migrator;

-- A leaving pupil remains visible in the register for the school that held the enrollment.
create function app.register_pupils(p_school uuid,p_year uuid,p_search text) returns table (
  id uuid, first_name text, last_name text, job text, class_id uuid, class_label text,
  status text, enrolled_on date, left_on date
) language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select s.id,s.first_name,s.last_name,i.job,c.id,c.label,e.status,e.enrolled_on,e.left_on
  from enrollments e join students s on s.id=e.student_id join classes c on c.id=e.class_id
  left join student_identifiers i on i.student_id=s.id and s.school_id=p_school
  where e.school_id=p_school and c.school_year_id=p_year and app.is_registrar(p_school)
    and (p_search='' or strpos(app.room_key(concat_ws(' ',s.first_name,s.last_name,c.label,i.job)),app.room_key(p_search))>0)
  order by s.last_name,s.first_name,e.enrolled_on desc,s.id limit 100
$$;

create function app.enrol_pupil(p_school uuid,p_year uuid,p_id uuid,p_class uuid,p_job text,
  p_first text,p_last text,p_date date,p_roll smallint,p_birth date,p_address text)
returns uuid language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp set timezone='Europe/Belgrade' as $$
declare room classes%rowtype;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  perform app.require_writable_year(p_year);
  select * into room from classes where (school_id,school_year_id,id)=(p_school,p_year,p_class) for share;
  if not found or p_job !~ '^[A-Z0-9]{16}$' or p_date>current_date or p_birth>=p_date or not exists (
    select from school_years where id=p_year and p_date between starts_on and ends_on
  ) then raise check_violation; end if;
  perform pg_advisory_xact_lock(hashtextextended('enrol:'||p_id,0));
  if exists(select from students where id=p_id) then
    if exists(select from students s join student_identifiers i on i.student_id=s.id
      join enrollments e on e.student_id=s.id
      where (s.id,s.school_id,s.first_name,s.last_name,i.job,e.class_id,e.enrolled_on)
        =(p_id,p_school,p_first,p_last,p_job,p_class,p_date)) then return p_id; end if;
    raise check_violation;
  end if;
  insert into students(id,school_id,program_id,first_name,last_name)
    values(p_id,p_school,room.program_id,p_first,p_last);
  insert into student_identifiers(student_id,job) values(p_id,p_job);
  insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no)
    values(p_school,p_id,p_class,p_date,p_roll);
  if p_birth is not null or p_address is not null then
    insert into student_private(school_id,student_id,birth_date,address) values(p_school,p_id,p_birth,p_address);
  end if;
  return p_id;
end $$;

create function app.leave_school(p_school uuid,p_year uuid,p_student uuid,p_date date,p_status text,p_reason text)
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
end $$;

create function app.transfer_destinations(p_school uuid,p_year uuid,p_destination uuid default null)
returns table (school uuid,school_name text,class_id uuid,class_label text)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select s.id,s.name,case when p_destination is not null then c.id end,
    case when p_destination is not null then c.label end
  from schools s join classes c on (c.school_id,c.school_year_id)=(s.id,p_year)
  where s.id<>p_school and (p_destination is null or s.id=p_destination) and app.is_registrar(p_school)
  group by 1,2,3,4 order by 2,4,3 limit 250
$$;

create function app.register_transfer(p_school uuid,p_year uuid,p_student uuid,p_class uuid,p_date date)
returns uuid language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare transfer_id uuid;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(hashtextextended('transfer:'||p_student,0));
  select t.id into transfer_id from student_transfers t join classes c on c.id=t.destination_class_id
    where (t.school_id,c.school_year_id,t.student_id,t.destination_class_id,t.transfer_date)=(p_school,p_year,p_student,p_class,p_date)
      and t.closed_at is null and (t.accepted_at is not null or t.created_at+interval '720 hours'>clock_timestamp());
  if found then return transfer_id; end if;
  perform from students where (id,school_id)=(p_student,p_school) for update;
  if not found or not exists(select from classes where (id,school_year_id)=(p_class,p_year)) then
    raise insufficient_privilege;
  end if;
  if exists(select from student_transfers t where (t.school_id,t.student_id)=(p_school,p_student)
    and t.accepted_at is null and t.closed_at is null and t.created_at+interval '720 hours'>clock_timestamp()) then
    raise check_violation;
  end if;
  return app.propose_student_transfer(p_student,p_class,p_date);
end $$;

create function app.decide_register_transfer(p_school uuid,p_year uuid,p_transfer uuid,p_action text)
returns void language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare proposal student_transfers%rowtype;
begin
  if not app.has_role(p_school,'secretary') then raise insufficient_privilege; end if;
  select t.* into proposal from student_transfers t join classes c on c.id=t.destination_class_id
    where t.id=p_transfer and c.school_year_id=p_year and
      (case when p_action='withdrawn' then t.school_id else t.destination_school_id end)=p_school
    for update of t;
  if not found or (p_action='accept' and proposal.proposed_by=app.current_user()) then
    raise no_data_found;
  end if;
  if p_action='accept' and proposal.accepted_at is not null or p_action=proposal.closed_action then return; end if;
  if p_action='accept' then perform app.accept_student_transfer(p_transfer);
  else perform app.close_student_transfer(p_transfer,p_action); end if;
end $$;

create function app.enrolment_history(p_school uuid,p_student uuid)
returns table (school_name text,class_label text,year_label text,status text,enrolled_on date,left_on date)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select s.name,c.label,y.label,e.status,e.enrolled_on,e.left_on
  from enrollments e join schools s on s.id=e.school_id join classes c on c.id=e.class_id
  join school_years y on y.id=c.school_year_id
  where e.student_id=p_student and app.is_registrar(p_school)
    and (e.school_id=p_school or exists(select from students pupil where (pupil.id,pupil.school_id)=(p_student,p_school)))
    and exists(select from enrollments own where (own.school_id,own.student_id)=(p_school,p_student))
  order by e.enrolled_on desc
$$;

create function app.transferred_marks(p_school uuid,p_year uuid,p_student uuid)
returns table (id uuid,school_name text,subject text,value smallint,descriptive text,graded_on date)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select g.id,s.name,sub.name,g.value,g.descriptive,g.graded_on
  from student_transfers t join classes c on c.id=t.destination_class_id
  join grades g on (g.school_id,g.school_year_id,g.student_id)=(t.school_id,c.school_year_id,t.student_id)
  join subjects sub on sub.id=g.subject_id join schools s on s.id=t.school_id
  where (t.destination_school_id,c.school_year_id,t.student_id)=(p_school,p_year,p_student)
    and app.is_registrar(p_school) and t.accepted_at is not null and g.graded_on<t.transfer_date and g.deleted_at is null
    and exists(select from students pupil where (pupil.id,pupil.school_id)=(p_student,p_school))
    and exists(select from enrollments e where (e.school_id,e.class_id,e.student_id)=(g.school_id,g.class_id,g.student_id)
      and e.left_on=t.transfer_date-1 and g.graded_on between e.enrolled_on and e.left_on)
  order by g.graded_on desc,g.created_at desc limit 500
$$;

create function app.transfer_inbox(p_school uuid,p_year uuid)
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
  from student_transfers t join classes c on c.id=t.destination_class_id
  join students p on p.id=t.student_id
  join schools s on s.id=case when t.school_id=p_school then t.destination_school_id else t.school_id end
  left join lateral app.pending_student_transfer(t.id) intake on t.destination_school_id=p_school
  where p_school in (t.school_id,t.destination_school_id) and c.school_year_id=p_year and app.is_registrar(p_school)
  order by t.created_at desc,t.id limit 100
$$;

create table app.pupil_photos (
  school_id uuid not null references schools(id),
  student_id uuid not null references students(id),
  image bytea not null check(octet_length(image) between 1 and 200000),
  primary key(school_id,student_id)
);

create function app.can_read_pupil_photo(p_school uuid,p_student uuid) returns boolean
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select exists(select from students where (school_id,id)=(p_school,p_student))
    and case app.request_context()->>2
      when 'api_staff' then (p_school,p_student) in (select * from app.readable_pupils())
      when 'api_parent' then (p_school,p_student) in (select * from app.parent_pupils())
      else false end
$$;

create function app.pupil_photo(p_student uuid) returns bytea
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select image from app.pupil_photos p where p.student_id=p_student and app.can_read_pupil_photo(p.school_id,p.student_id)
$$;

create function app.save_pupil_photo(p_student uuid,p_image bytea) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare school uuid;
begin
  select school_id into school from students where id=p_student for update;
  if not app.can_read_pupil_photo(school,p_student) or
     not (app.has_role(school,'secretary') or app.is_pupil_class_teacher(school,p_student)) then
    raise insufficient_privilege;
  end if;
  insert into app.pupil_photos(school_id,student_id,image) values(school,p_student,p_image)
  on conflict(school_id,student_id) do update set image=excluded.image;
end $$;

create function app.pupil_card_details(p_student uuid)
returns table (birth_date date,address text,notes text,photo boolean,edit_photo boolean,edit_notes boolean,contacts jsonb)
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
  select case when private.allowed then d.birth_date end,case when private.allowed then d.address end,
    app.class_teacher_notes(s.school_id,s.id),
    exists(select from app.pupil_photos p where (p.school_id,p.student_id)=(s.school_id,s.id)),
    private.teacher or app.has_role(s.school_id,'secretary'),private.teacher,
    case when private.teacher or app.is_registrar(s.school_id) then (
      select coalesce(jsonb_agg(jsonb_build_object('name',concat_ws(' ',u.first_name,u.last_name),
        'email',g.invite_email) order by u.last_name,u.first_name),'[]')
      from guardians g join users u on u.id=g.user_id join memberships m
        on (m.school_id,m.user_id,m.role)=(g.school_id,g.user_id,'guardian'::member_role)
      where (g.school_id,g.student_id)=(s.school_id,s.id) and g.access_enabled and g.accepted_at is not null and m.active
    ) else '[]'::jsonb end
  from students s left join student_private d on (d.school_id,d.student_id)=(s.school_id,s.id)
  cross join lateral (select app.is_pupil_class_teacher(s.school_id,s.id) as teacher,
    app.is_registrar(s.school_id) or app.has_role(s.school_id,'pedagogue') or app.is_pupil_class_teacher(s.school_id,s.id) as allowed) private
  where s.id=p_student and (s.school_id,s.id) in (select * from app.readable_pupils())
$$;

grant execute on function app.register_pupils(uuid,uuid,text),
  app.enrol_pupil(uuid,uuid,uuid,uuid,text,text,text,date,smallint,date,text),
  app.leave_school(uuid,uuid,uuid,date,text,text),app.transfer_destinations(uuid,uuid,uuid),
  app.register_transfer(uuid,uuid,uuid,uuid,date),app.decide_register_transfer(uuid,uuid,uuid,text),app.enrolment_history(uuid,uuid),
  app.transferred_marks(uuid,uuid,uuid),app.transfer_inbox(uuid,uuid),
  app.save_pupil_photo(uuid,bytea),app.pupil_card_details(uuid) to api_staff;
grant execute on function app.pupil_photo(uuid) to api_staff,api_parent;

create or replace view parent_students with (security_barrier=true) as
select s.id,s.first_name,s.last_name,case when p.school_id=s.school_id then sch.name end as school_name
from students s join schools sch on sch.id=s.school_id
join lateral (select school_id from app.parent_pupils() scope where scope.student_id=s.id
  order by (scope.school_id=s.school_id) desc,scope.school_id limit 1) p on true;

create or replace view parent_grades with (security_barrier=true) as
select g.id,g.school_id,g.school_year_id,g.class_id,g.student_id,g.subject_id,g.value,g.descriptive,
  g.kind,g.graded_on,g.corrects_grade_id,g.note
from app.parent_pupils() p join grades g using (school_id,student_id) where g.deleted_at is null;

commit;
