-- Optional synthetic scale fixture. All generated identifiers and names are examples.
begin;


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

insert into regions(id,name)
select app.demo_id(20000+i),case when i=1 then 'Београд · синтетички узорак'
  else 'Пробна школска управа '||lpad(i::text,2,'0') end
from generate_series(1,16) i on conflict do nothing;

create temporary table synthetic_schools on commit drop as
select i,app.demo_id(21000+i) as school,
  case when i<=179 or i>282 then 'primary'::school_level when i<=277 then 'secondary'::school_level
    else 'other'::school_level end as level,
  case when i<=179 then 747 when i<=277 then 608 when i<=282 then 105 else 12 end as pupils
from generate_series(1,297) i;

insert into schools(id,region_id,name,city,level)
select school,app.demo_id(case when i<=282 then 20001 else 20000+i-281 end),
  (case level when 'primary' then 'ОШ' when 'secondary' then 'Средња школа' else 'Школа за подршку' end)
  ||' „'||(array['Зрачни врт','Бисерна стаза','Јутарњи гај','Ветрова ливада','Искрина долина','Летњи облак'])[(i-1)%6+1]
  ||' '||i||'”',
  (array['Звездана тераса','Росни луг','Брезовити венац','Глинени поток','Сребрна зараван'])[(i-1)%5+1],level
from synthetic_schools on conflict do nothing;

insert into users(id,first_name,last_name)
select app.demo_id(25000+i),'Данило','Узорковић '||i from synthetic_schools on conflict do nothing;
insert into memberships(school_id,user_id,role)
select school,app.demo_id(25000+i),'teacher' from synthetic_schools on conflict do nothing;
insert into users(id,first_name,last_name) values
  (app.demo_id(29989),'Даница','Узорачкић'),(app.demo_id(29990),'Мина','Узорковић') on conflict do nothing;
insert into memberships(region_id,user_id,role) values
  (app.demo_id(20001),app.demo_id(29989),'region'),(null,app.demo_id(29990),'ministry') on conflict do nothing;

create temporary table synthetic_classes on commit drop as
select s.*,n,app.demo_id(100000+i*100+n) as class,app.demo_id(25000+i) as teacher,
  app.demo_id(26000+i) as subject,app.demo_id(200000+i*100+n) as assignment
from synthetic_schools s cross join lateral generate_series(1,(pupils+29)/30) n;
insert into classes(id,school_id,school_year_id,grade_level,label,shift)
select class,school,app.demo_id(3),case when level='primary' then 2+(n-1)%7 else 1+(n-1)%4 end,
  'Одељење '||n,'morning' from synthetic_classes on conflict do nothing;
insert into subjects(id,school_id,name,short_name)
select app.demo_id(26000+i),school,'Математика','МАТ' from synthetic_schools on conflict do nothing;
insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id)
select assignment,school,class,subject,teacher from synthetic_classes on conflict do nothing;
-- One teacher per school, with varied slots spread across the week.
insert into timetable_slots(id,school_id,class_id,assignment_id,teacher_id,weekday,period_no,shift,valid_from)
select app.demo_id(300000+c.i*100+c.n),c.school,c.class,c.assignment,c.teacher,1+(c.n-1)%5,1+(c.n-1)/5,'morning',y.starts_on
from synthetic_classes c cross join school_years y where y.id=app.demo_id(3) on conflict(id) do nothing;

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
insert into lessons(id,school_year_id,school_id,assignment_id,class_id,teacher_id,lesson_date,period_no,shift,topic)
select app.demo_id(400000+c.i*100+c.n),y.id,c.school,c.assignment,c.class,c.teacher,
  y.starts_on+7+(c.n-1)%5,1+(c.n-1)/5,'morning','Пробни наставни час'
from synthetic_classes c cross join school_years y where y.id=app.demo_id(3)
on conflict (school_year_id,id) do nothing;
insert into grades(id,school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
select app.demo_id(500000+c.i*100+c.n),y.id,c.school,p.pupil,c.class,c.subject,c.teacher,4,'oral',y.starts_on+8
from synthetic_classes c join synthetic_pupils p on p.class=c.class and p.p=1
cross join school_years y where y.id=app.demo_id(3) on conflict(school_year_id,id) do nothing;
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
