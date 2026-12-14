-- Optional synthetic scale fixture. All generated identifiers and names are examples.
\if :{?scale}
\else
\set scale 1
\endif
\if :{?public_demo}
\set school_count 6
\set belgrade_region 1
\set scale_fixture false
\else
\if :{?verify_fixture}
\set school_count 2
\else
\set school_count 297
\endif
\set belgrade_region 20001
\set scale_fixture true
\endif
begin;
set local work_mem='48MB';

-- Skip per-row audit records during this owner-only synthetic fixture load.
-- Business triggers still run. The trigger state and data commit together.
alter table regions disable trigger m_audit;
alter table schools disable trigger m_audit;
alter table memberships disable trigger m_audit;
alter table classes disable trigger m_audit;
alter table subjects disable trigger m_audit;
alter table teaching_assignments disable trigger m_audit;
alter table timetable_slots disable trigger m_audit;
alter table students disable trigger m_audit;
alter table enrollments disable trigger m_audit;
alter table lessons disable trigger m_audit;
alter table grades disable trigger m_audit;
alter table grades disable trigger z_refresh_summary;
alter table grades disable trigger z_notify_grade;
alter table absences disable trigger m_audit;
alter table absences disable trigger z_notify_absence;

\if :scale_fixture
insert into regions(id,name)
select app.demo_id(20000+i),case when i=1 then 'Београд · синтетички узорак'
  else 'Пробна школска управа '||lpad(i::text,2,'0') end
from generate_series(1,16) i on conflict do nothing;
\endif

create temporary table synthetic_schools on commit drop as
select i,app.demo_id(21000+i) as school,
  case when i<=179 or i>282 then 'primary'::school_level when i<=277 then 'secondary'::school_level
    else 'other'::school_level end as level,
  case when i<=179 then 747 when i<=277 then 608 when i<=282 then 105 else 12 end as pupils
from generate_series(1,:school_count) i;
\if :{?public_demo}
update synthetic_schools set pupils=60;
\endif

insert into schools(id,region_id,name,city,level)
select school,app.demo_id(case when i<=282 then :belgrade_region else 20000+i-281 end),
  (case level when 'primary' then 'ОШ' when 'secondary' then 'Средња школа' else 'Школа за подршку' end)
  ||' „'||(array['Зрачни врт','Бисерна стаза','Јутарњи гај','Ветрова ливада','Искрина долина','Летњи облак'])[(i-1)%6+1]
  ||' '||i||'”',
  (array['Звездана тераса','Росни луг','Брезовити венац','Глинени поток','Сребрна зараван'])[(i-1)%5+1],level
from synthetic_schools on conflict do nothing;

insert into users(id,first_name,last_name)
select app.demo_id(25000+i),'Данило','Узорковић '||i from synthetic_schools on conflict do nothing;
insert into memberships(school_id,user_id,role)
select school,app.demo_id(25000+i),'teacher' from synthetic_schools on conflict do nothing;
\if :scale_fixture
insert into users(id,first_name,last_name) values
  (app.demo_id(29989),'Даница','Узорачкић'),(app.demo_id(29990),'Мина','Узорковић') on conflict do nothing;
insert into memberships(region_id,user_id,role) values
  (app.demo_id(20001),app.demo_id(29989),'region'),(null,app.demo_id(29990),'ministry') on conflict do nothing;
\endif

create temporary table synthetic_classes on commit drop as
select s.*,n,app.demo_id(100000+i*100+n) as class,app.demo_id(3000000+i*100+n) as teacher
from synthetic_schools s cross join lateral generate_series(1,(pupils+29)/30) n;
insert into users(id,first_name,last_name)
select teacher,'Данило','Предавач '||i||'–'||n from synthetic_classes on conflict do nothing;
insert into memberships(school_id,user_id,role)
select school,teacher,'teacher' from synthetic_classes on conflict do nothing;
insert into classes(id,school_id,school_year_id,grade_level,label,shift)
select class,school,app.demo_id(3),case when level='primary' then 2+(n-1)%7 else 1+(n-1)%4 end,
  'Одељење '||n,'morning' from synthetic_classes on conflict do nothing;

create temporary table synthetic_assignments on commit drop as
select c.*,k,app.demo_id(4000000+c.i*10+k) as subject,app.demo_id(5000000+c.i*1000+c.n*10+k) as assignment
from synthetic_classes c cross join generate_series(1,8) k;
insert into subjects(id,school_id,name,short_name)
select distinct subject,school,(array['Математика','Српски језик','Енглески језик','Географија','Историја',
  'Биологија','Физичко васпитање','Информатика'])[k],'П'||k from synthetic_assignments on conflict do nothing;
insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id)
select assignment,school,class,subject,teacher from synthetic_assignments on conflict do nothing;
insert into timetable_slots(id,school_id,class_id,assignment_id,teacher_id,weekday,period_no,shift,valid_from)
select app.demo_id(70000000+(a.i*100+a.n)*40+(w-1)*7+slot),a.school,a.class,a.assignment,a.teacher,w,slot,'morning',y.starts_on
from synthetic_assignments a cross join school_years y cross join generate_series(1,5) w cross join generate_series(1,7) slot
where y.id=app.demo_id(3) and a.k=1+(w+slot-2)%8 on conflict (id) do nothing;

create temporary table synthetic_pupils on commit drop as
select i,school,class,p,(n-1)*30+p as number,app.demo_id(1000000+i*1000+(n-1)*30+p) as pupil
from synthetic_classes cross join lateral generate_series(1,least(30,pupils-(n-1)*30)) p;
insert into students(id,school_id,first_name,last_name)
select pupil,school,(array['Лана','Растко','Мина','Урош','Дуња','Павле','Уна','Вук'])[(number-1)%8+1],
  (array['Зорјанић','Сунчарић','Лугарић','Звездарић','Бистричић','Роснић','Јутрић'])[(number/8)%7+1]||' Демо '||number
from synthetic_pupils on conflict do nothing;
insert into student_identifiers(student_id,job)
select pupil,'D3-SYN-'||i||'-'||number from synthetic_pupils on conflict do nothing;
insert into enrollments(id,school_id,student_id,class_id,enrolled_on,roll_no)
select app.demo_id(2000000+i*1000+number),school,pupil,class,y.starts_on,p
from synthetic_pupils cross join school_years y where y.id=app.demo_id(3) on conflict(id) do nothing;
-- Eighty-five weekdays span the synthetic term. The capped default records
-- every fourth teaching day, with scale=4 recording every day.
create temporary table synthetic_days on commit drop as
select d.day::date as day,row_number() over(order by d.day)::int as n,extract(isodow from d.day)::int as weekday
from school_years y cross join lateral generate_series(current_date-120,current_date,interval '1 day') d(day)
where y.id=app.demo_id(3) and extract(isodow from d.day)<=5;
-- This is an owner-only synthetic fixture. IDs and references come from the
-- temporary tables above. Avoid row notification and validation work on the
-- generated fact sets. Constraints and indexes still apply.
set local session_replication_role='replica';
insert into lessons(id,school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic)
select app.demo_id(10000000+a.i*70000+a.n*700+d.n*7+p),app.demo_id(3),a.school,a.assignment,a.class,a.teacher,
  d.day,p,'morning','Пробни наставни час'
from synthetic_days d cross join synthetic_assignments a
cross join lateral (select 1+mod(a.k-d.weekday+8,8) as p) period
where p<=7 and mod(d.n-1,4)<:scale
order by a.i,a.n,d.n,p on conflict (school_year_id,id) do nothing;

insert into grades(id,school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
select app.demo_id(40000000+p.i*40000+p.number*40+g),app.demo_id(3),p.school,p.pupil,p.class,a.subject,a.teacher,
  1+(p.number+g)%5,'oral',current_date-119+(g-1)*119/35
from synthetic_assignments a join synthetic_pupils p using(class)
cross join generate_series(1,36) g where a.k=1+(g-1)%8 and mod(g-1+(g-1)/8,4)<:scale
order by p.i,p.number,g on conflict (school_year_id,id) do nothing;

insert into absences(id,school_year_id,school_id,lesson_id,student_id,status,decided_by,decided_at)
select app.demo_id(55000000+p.i*20000+p.number*20+g),app.demo_id(3),p.school,
  app.demo_id(10000000+p.i*70000+c.n*700+d.n*7+1),p.pupil,'unjustified',c.teacher,d.day
from synthetic_pupils p join synthetic_classes c using(class)
cross join generate_series(1,12) g
join synthetic_days d on d.n=1+((g-1)/4)*28+mod(g-1,4)*5
where mod(g-1,4)<:scale
order by p.i,p.number,g on conflict (school_year_id,id) do nothing;

set local session_replication_role='origin';
alter table absences enable trigger z_notify_absence;
alter table absences enable trigger m_audit;
alter table grades enable trigger z_notify_grade;
alter table grades enable trigger z_refresh_summary;
alter table grades enable trigger m_audit;
alter table lessons enable trigger m_audit;
alter table enrollments enable trigger m_audit;
alter table students enable trigger m_audit;
alter table timetable_slots enable trigger m_audit;
alter table teaching_assignments enable trigger m_audit;
alter table subjects enable trigger m_audit;
alter table classes enable trigger m_audit;
alter table memberships enable trigger m_audit;
alter table schools enable trigger m_audit;
alter table regions enable trigger m_audit;
commit;
analyze;
\timing on
begin;
select pg_advisory_xact_lock(hashtextextended('oversight-refresh',0));
select app.refresh_oversight(1000);
commit;
select (select count(*) from lessons where id>app.demo_id(10000000)) as lessons,
  (select count(*) from grades where id>app.demo_id(40000000)) as marks,
  (select count(*) from absences where id>app.demo_id(55000000)) as absences;
