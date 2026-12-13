\set ON_ERROR_STOP on
-- Run in a fresh database. IDs are local to the synthetic fixture.
create function pg_temp.b(i int) returns uuid language sql immutable as $$
  select ('10000000-0000-0000-0000-' || lpad(i::text,12,'0'))::uuid
$$;
begin;
insert into regions(id,name) values (pg_temp.b(1),'Benchmark region');
insert into schools(id,region_id,name) values (pg_temp.b(2),pg_temp.b(1),'Benchmark school');
insert into school_years(id,label,starts_on,term2_starts_on,ends_on,is_current)
values (pg_temp.b(3),'Benchmark year',current_date-180,current_date-30,current_date+180,true);
select app.create_year_partitions(pg_temp.b(3));
insert into users(id,first_name,last_name)
select pg_temp.b(i),'Benchmark',i::text from generate_series(4,7) i;
insert into memberships(school_id,user_id,role) values
  (pg_temp.b(2),pg_temp.b(4),'class_teacher'),(pg_temp.b(2),pg_temp.b(5),'pedagogue'),
  (pg_temp.b(2),pg_temp.b(6),'guardian'),(pg_temp.b(2),pg_temp.b(7),'teacher');
insert into classes(id,school_id,school_year_id,grade_level,label,class_teacher_id)
select pg_temp.b(i),pg_temp.b(2),pg_temp.b(3),4,i::text,case when i=100 then pg_temp.b(4) end
from generate_series(100,119) i;
insert into subjects(id,school_id,name,short_name) values (pg_temp.b(8),pg_temp.b(2),'Math','M');
select exists (select from pg_attribute where attrelid='students'::regclass
  and attname='job' and not attisdropped) as baseline \gset
\if :baseline
  insert into students(id,school_id,job,first_name,last_name)
  select pg_temp.b(i),pg_temp.b(2),i::text,'Pupil',i::text from generate_series(1000,1499) i;
\else
  insert into students(id,school_id,first_name,last_name)
  select pg_temp.b(i),pg_temp.b(2),'Pupil',i::text from generate_series(1000,1499) i;
\endif
insert into enrollments(school_id,student_id,class_id,enrolled_on)
select pg_temp.b(2),pg_temp.b(i),pg_temp.b(100+(i-1000)/25),current_date-90
from generate_series(1000,1499) i;
insert into guardians(school_id,student_id,user_id,invite_email,accepted_at)
values (pg_temp.b(2),pg_temp.b(1000),pg_temp.b(6),'benchmark@example.invalid',now());
insert into teaching_assignments(school_id,class_id,subject_id,teacher_id)
select pg_temp.b(2),pg_temp.b(i),pg_temp.b(8),pg_temp.b(7) from generate_series(100,119) i;
-- One lesson timeline with 302 rows in the benchmark school.
\if :baseline
\else
  alter table lessons disable trigger user;
  insert into lessons(school_id,school_year_id,assignment_id,class_id,teacher_id,lesson_date,period_no,topic)
  select a.school_id,pg_temp.b(3),a.id,a.class_id,a.teacher_id,current_date-80+i/5,1+i%5,'Benchmark lesson'
  from teaching_assignments a cross join generate_series(0,301) i where a.class_id=pg_temp.b(100);
  alter table lessons enable trigger user;
\endif
-- The benchmark targets reads. Skip unrelated per-row write cost while loading.
alter table grades disable trigger user;
insert into grades(school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
select pg_temp.b(2),pg_temp.b(3),pg_temp.b(i),pg_temp.b(100+(i-1000)/25),pg_temp.b(8),pg_temp.b(7),4,'oral',current_date-1
from generate_series(1000,1499) i cross join generate_series(1,61);
alter table grades enable trigger user;
\if :baseline
  alter role api_staff login;
  alter role api_parent login;
\else
  insert into devices(id,user_id,public_key)
  select pg_temp.b(i+20),pg_temp.b(i),decode('01','hex') from generate_series(4,6) i;
  insert into sessions(id,user_id,device_id,plane,token_hash,expires_at)
  select pg_temp.b(i+30),pg_temp.b(i),pg_temp.b(i+20),case when i=6 then 'parent' else 'staff' end,
    sha256(convert_to(repeat(i::text,64),'UTF8')),now()+interval '1 hour' from generate_series(4,6) i;
\endif
commit;
analyze;

\connect - api_staff
begin;
\if :baseline
  set local app.user_id='10000000-0000-0000-0000-000000000004';
\else
  select app.begin_request('10000000-0000-0000-0000-000000000034',repeat('4',64));
\endif
\echo class teacher (1525)
select count(*) from grades where class_id='10000000-0000-0000-0000-000000000100';
select $plan$explain (analyze, timing off, summary on) select * from grades where class_id='10000000-0000-0000-0000-000000000100'$plan$
from generate_series(1,15) \gexec
commit;
\connect - api_staff
begin;
\if :baseline
  set local app.user_id='10000000-0000-0000-0000-000000000005';
\else
  select app.begin_request('10000000-0000-0000-0000-000000000035',repeat('5',64));
\endif
\echo pedagogue (30500)
select count(*) from grades;
select $plan$explain (analyze, timing off, summary on) select * from grades$plan$
from generate_series(1,15) \gexec
commit;
\connect - api_parent
begin;
\if :baseline
  set local app.user_id='10000000-0000-0000-0000-000000000006';
\else
  select app.begin_request('10000000-0000-0000-0000-000000000036',repeat('6',64));
\endif
\echo parent (61)
select count(*) from parent_grades;
select $plan$explain (analyze, timing off, summary on) select * from parent_grades$plan$
from generate_series(1,15) \gexec
commit;
