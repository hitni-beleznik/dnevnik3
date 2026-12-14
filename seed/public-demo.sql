-- Public evaluation fixture. Every account, school and record is synthetic.
begin;
update regions set name='Београд · пробна школска управа' where id=app.demo_id(1);
update school_years set starts_on=date_trunc('week',current_date-119)::date,
  term2_starts_on=current_date+30 where id=app.demo_id(3);
update enrollments set enrolled_on=(select starts_on from school_years where id=app.demo_id(3))
where school_id=app.demo_id(2);
insert into calendar_days(school_year_id,day,kind)
select y.id,d::date,'school' from school_years y
cross join lateral generate_series(y.starts_on,current_date,interval '1 day') d
where y.id=app.demo_id(3) and extract(isodow from d)<=5
on conflict do nothing;

insert into users(id,first_name,last_name) values
  (app.demo_id(12),'Вук','Јаснић'),(app.demo_id(13),'Мина','Узорковић');
insert into memberships(school_id,user_id,role) values
  (app.demo_id(2),app.demo_id(12),'teacher'),(app.demo_id(2),app.demo_id(5),'guardian'),
  (null,app.demo_id(13),'ministry');
update teaching_assignments set teacher_id=app.demo_id(12) where id=app.demo_id(31);
insert into guardians(school_id,student_id,user_id,invite_email,accepted_at)
values(app.demo_id(2),app.demo_id(176),app.demo_id(5),'roditelj@example.invalid',now());

insert into users(id,first_name,last_name)
select app.demo_id(810+grade), 'Даница','Роснић '||grade from generate_series(1,8) grade;
insert into memberships(school_id,user_id,role)
select app.demo_id(2),app.demo_id(810+grade),'teacher' from generate_series(1,8) grade;
insert into subjects(id,school_id,name,short_name) values
  (app.demo_id(22),app.demo_id(2),'Енглески језик','ЕНГ'),
  (app.demo_id(23),app.demo_id(2),'Ликовна култура','ЛИК'),
  (app.demo_id(24),app.demo_id(2),'Физичко васпитање','ФИЗ');
insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id)
select app.demo_id(850+grade*10+p),app.demo_id(2),app.demo_id(10+grade),app.demo_id(19+p),
  app.demo_id(810+grade)
from generate_series(1,8) grade cross join generate_series(1,5) p
where p<>1 or grade not in (1,4,5);

create temporary table demo_schedule on commit drop as
select a.*,c.grade_level,
  row_number() over(partition by a.class_id order by a.subject_id)::int as period
from teaching_assignments a join classes c on c.id=a.class_id where a.school_id=app.demo_id(2);

insert into timetable_slots(school_id,class_id,assignment_id,teacher_id,weekday,period_no,shift,valid_from)
select a.school_id,a.class_id,a.id,a.teacher_id,weekday,a.period,'morning',y.starts_on
from demo_schedule a cross join generate_series(1,5) weekday cross join school_years y where y.id=app.demo_id(3);

-- Historical fixtures have already been validated by construction. Avoid triggering
-- alerts for each synthetic historical grade and absence during initialization.
set local session_replication_role='replica';
insert into lessons(school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic,lesson_ordinal)
select y.id,a.school_id,a.id,a.class_id,a.teacher_id,d::date,a.period,'morning',
  (array['Увод у наставну тему','Вежбање и примена','Рад у пару','Утврђивање градива','Понављање и осврт'])[
    extract(isodow from d)::int],row_number() over(partition by a.id order by d)
from demo_schedule a cross join school_years y
cross join lateral generate_series(y.starts_on,current_date-1,interval '1 day') d
where y.id=app.demo_id(3) and extract(isodow from d)<=5;

insert into grades(school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,descriptive,kind,graded_on,note)
select y.id,a.school_id,e.student_id,a.class_id,a.subject_id,a.teacher_id,
  case when a.grade_level>1 then 2+(e.roll_no+n)%4 end,
  case when a.grade_level=1 then 'Самостално решава задатке уз познате примере.' end,
  'oral',y.starts_on+7+n*21,case when n=4 and e.roll_no=1 then 'Сигурно образлаже поступак.' end
from demo_schedule a join enrollments e on e.class_id=a.class_id
cross join generate_series(1,4) n cross join school_years y where y.id=app.demo_id(3);

insert into absences(school_year_id,school_id,lesson_id,student_id)
select l.school_year_id,l.school_id,l.id,e.student_id
from lessons l join enrollments e on e.class_id=l.class_id
where l.school_id=app.demo_id(2) and l.lesson_ordinal in (19,42,71)
  and (e.roll_no+l.period_no)%7=2;
insert into homework(school_id,assignment_id,given_on,due_on,body)
select school_id,id,current_date-7,current_date+1,'Поновите градиво и припремите два примера за следећи час.'
from demo_schedule where period=1;

set local session_replication_role='origin';
do $$
begin
  perform app.refresh_student_subject(a.school_id,app.demo_id(3),a.class_id,e.student_id,a.subject_id)
  from demo_schedule a join enrollments e on e.class_id=a.class_id;
end $$;

create function app.public_demo_account(p_plane text,p_role text) returns uuid
language sql stable security definer set search_path=pg_catalog,public,app,pg_temp
return app.demo_id(case (p_plane || ':' || p_role)
  when 'staff:teacher' then 12 when 'staff:class_teacher' then 4 when 'staff:director' then 8
  when 'staff:secretary' then 3011 when 'staff:region' then 2011 when 'staff:ministry' then 13
  when 'parent:parent' then 5 end);
revoke all on function app.public_demo_account(text,text) from public;
grant execute on function app.public_demo_account(text,text) to svc_auth;
commit;
