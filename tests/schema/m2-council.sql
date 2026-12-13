-- These checks run against the bootstrapped database, with every migration applied.
-- Keep the demo and the rest of the verification fixtures isolated from the cases.
begin;
do $$
declare
  school uuid := app.demo_id(2);
  year_id uuid := app.demo_id(3);
  teacher uuid := app.demo_id(4);
  class_id_value uuid := app.demo_id(14);
  assignment uuid := app.demo_id(30);
  subject uuid := app.demo_id(20);
  session_id uuid := gen_random_uuid();
  secret text := repeat('a',64);
  device uuid := gen_random_uuid();
  council uuid := gen_random_uuid();
  today date := (statement_timestamp() at time zone 'Europe/Belgrade')::date;
  next_term date := (select term2_starts_on from school_years where id=year_id);
  pupil uuid := (select student_id from enrollments where class_id=class_id_value order by roll_no limit 1);
  hw_before uuid := gen_random_uuid();
  hw_after uuid := gen_random_uuid();
  lesson_before uuid := gen_random_uuid();
  finals jsonb;
  behaviour jsonb;
begin
  insert into devices(id,user_id,public_key,label) values(device,teacher,decode('01','hex'),'Council schema fixture');
  insert into sessions(id,user_id,device_id,plane,token_hash,expires_at)
  values(session_id,teacher,device,'staff',sha256(convert_to(secret,'UTF8')),now()+interval '1 hour');

  update enrollments set left_on=today-20,status='left' where class_id=class_id_value and student_id=pupil;
  insert into enrollments(school_id,class_id,student_id,enrolled_on,roll_no)
    values(school,class_id_value,pupil,today-10,1);
  insert into homework(id,school_id,assignment_id,given_on,body) values
    (hw_before,school,assignment,today,'Before'),(hw_after,school,assignment,next_term,'After');
  insert into lessons(school_year_id,id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,is_block,shift,topic)
    values(year_id,lesson_before,school,assignment,class_id_value,teacher,today,3,false,'morning','Freeze fixture');

  execute 'set local session authorization api_staff';
  perform app.begin_request(session_id,secret);
  insert into final_grades(school_id,class_id,subject_id,student_id,term,proposed_value,proposed_by)
    select school,class_id_value,subject,e.student_id,'1',4,teacher
    from enrollments e where e.class_id=class_id_value and e.status='active';
  select jsonb_agg(jsonb_build_object('proposal_id',id,'value',4)) into finals
    from final_grades where class_id=class_id_value;
  select jsonb_agg(jsonb_build_object('student_id',student_id,'value',5)) into behaviour
    from enrollments where class_id=class_id_value and status='active';
  insert into class_council_sessions(id,school_id,class_id,term,held_on,minutes,decisions)
    values(council,school,class_id_value,'1',today,'Minutes','[{"managed":true}]');
  perform app.close_council(council,finals,behaviour);
  if (select count(*) from behaviour_grades where council_session_id=council and student_id=pupil)<>1 then
    raise exception 'BUG-022: expected one result for the returning pupil';
  end if;
  raise notice 'PASS BUG-022: returning pupil receives one behaviour result';

  execute 'reset session authorization';
  begin
    update homework set given_on=next_term where id=hw_before;
    raise exception 'BUG-023: homework left a closed term';
  exception when check_violation then
    if sqlerrm<>'Council already closed this term' then raise; end if;
  end;
  begin
    update homework set given_on=today where id=hw_after;
    raise exception 'BUG-023: homework entered a closed term';
  exception when check_violation then
    if sqlerrm<>'Council already closed this term' then raise; end if;
  end;
  begin
    update lessons set lesson_date=next_term where id=lesson_before;
    raise exception 'BUG-023: lesson left a closed term';
  exception when check_violation then
    if sqlerrm<>'Council already closed this term' then raise; end if;
  end;
  raise notice 'PASS BUG-023: date updates cannot leave or enter the closed term';
end $$;
rollback;
