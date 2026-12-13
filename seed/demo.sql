-- Synthetic demo fixtures. Links printed by the provisioning command are one-time credentials.
begin;
set local role migrator;
create function app.demo_id(n int) returns uuid language sql immutable
  return ('60000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid;
revoke all on function app.demo_id(int) from public;
insert into regions(id,name) values (app.demo_id(1),'Демо школска управа');
insert into schools(id,region_id,name,city) values
  (app.demo_id(2),app.demo_id(1),'ОШ „Звездани луг”','Демо насеље'),
  (app.demo_id(3010),app.demo_id(1),'ОШ „Сунчани брег”','Демо насеље');
insert into school_years(id,label,starts_on,term2_starts_on,ends_on,is_current)
values (app.demo_id(3), 'ДЕМО',current_date-180,current_date+30,current_date+180,true);
insert into calendar_days(school_year_id,day,kind) values
  (app.demo_id(3),current_date+10,'school'),(app.demo_id(3),current_date+175,'school');
select app.create_year_partitions(app.demo_id(3));
insert into users(id,first_name,last_name) values
  (app.demo_id(4),'Јована','Звездарић'),(app.demo_id(5),'Тања','Искрић'),
  (app.demo_id(6),'Милан','Лугарић'),(app.demo_id(7),'Вида','Јутрић'),(app.demo_id(8),'Нина','Зорјанић'),
  (app.demo_id(9),'Лана','Лугарић'),(app.demo_id(2010),'Јелица','Саветић'),
  (app.demo_id(2011),'Горан','Надзорић'),
  (app.demo_id(3011),'Даница','Зорјанић'),(app.demo_id(3012),'Невена','Сунчарић');
insert into memberships(region_id,user_id,role) values(app.demo_id(1),app.demo_id(2011),'region');
insert into memberships(school_id,user_id,role) values(app.demo_id(2),app.demo_id(2010),'pedagogue');
insert into codebook_versions(codebook,version,published_on,entries)
values ('subjects','demo-1',current_date,'[
  {"code":"MAT","name":"Математика","short":"МАТ","numeric":true},
  {"code":"SRP","name":"Српски језик","short":"СРП","numeric":true},
  {"code":"PRI","name":"Природа и друштво","short":"ПИД","numeric":true},
  {"code":"LIK","name":"Ликовна култура","short":"ЛИК","numeric":true},
  {"code":"ENG","name":"Енглески језик","short":"ЕНГ","numeric":true},
  {"code":"IZB","name":"Грађанско васпитање","short":"ГВ","numeric":false}
]');
insert into memberships(school_id,user_id,role) values
  (app.demo_id(2),app.demo_id(4),'teacher'),(app.demo_id(2),app.demo_id(4),'class_teacher'),
  (app.demo_id(2),app.demo_id(6),'coordinator'),(app.demo_id(2),app.demo_id(7),'teacher'),(app.demo_id(2),app.demo_id(7),'class_teacher'),(app.demo_id(2),app.demo_id(8),'director'),
  (app.demo_id(2),app.demo_id(9),'student'),
  (app.demo_id(2),app.demo_id(3011),'secretary'),(app.demo_id(3010),app.demo_id(3012),'secretary');
insert into app.verified_addresses(user_id,email) values (app.demo_id(5),'roditelj@example.invalid'),(app.demo_id(4),'nastavnik@example.invalid');
insert into classes(id,school_id,school_year_id,grade_level,label,class_teacher_id,shift)
select app.demo_id(10+i),app.demo_id(2),app.demo_id(3),i,
  (array['I','II','III','IV','V','VI','VII','VIII'])[i]||'-1',
  case i when 4 then app.demo_id(4) when 1 then app.demo_id(7) end,'morning' from generate_series(1,8) i;
insert into classes(id,school_id,school_year_id,grade_level,label,shift)
values (app.demo_id(3013),app.demo_id(3010),app.demo_id(3),4,'IV-1','morning'),
       (app.demo_id(3014),app.demo_id(3010),app.demo_id(3),5,'V-1','morning');
insert into subjects(id,school_id,name,short_name) values
  (app.demo_id(20),app.demo_id(2),'Математика','МАТ'), (app.demo_id(21),app.demo_id(2),'Српски језик','СРП');
insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id)
values(app.demo_id(30),app.demo_id(2),app.demo_id(14),app.demo_id(20),app.demo_id(4)),
      (app.demo_id(31),app.demo_id(2),app.demo_id(15),app.demo_id(20),app.demo_id(7)),
      (app.demo_id(32),app.demo_id(2),app.demo_id(11),app.demo_id(20),app.demo_id(7));
insert into students(id,school_id,first_name,last_name)
select app.demo_id(100+i),app.demo_id(2),
  (array['Лана','Вук','Јана','Растко','Маша','Павле','Уна','Вида','Мина','Огњен',
  'Ника','Филип','Лара','Вељко','Ања','Марко','Теодора','Урош','Дуња','Алекса',
  'Ема','Милош','Мила','Тара','Лазар'])[(i-1)%25+1],
  (array['Искрић','Зорјанић','Сунчарић','Лугарић','Звездарић','Бистричић','Роснић','Јутрић'])[(i-1)/25+1]
from generate_series(1,200) i;
insert into student_identifiers(student_id,job)
select app.demo_id(100+i),'DEMO'||lpad(i::text,12,'0') from generate_series(1,200) i;
update students set user_id=app.demo_id(9) where id=app.demo_id(176);
insert into enrollments(school_id,student_id,class_id,enrolled_on,roll_no)
select app.demo_id(2),app.demo_id(100+i),app.demo_id(11+(i-1)/25),current_date-180,(i-1)%25+1
from generate_series(1,200) i;

create function app.provision_demo_links() returns table (staff_setup text, guardian_invite text)
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
begin
  staff_setup := encode(gen_random_bytes(32),'hex');
  guardian_invite := encode(gen_random_bytes(32),'hex');
  insert into app.passkey_setups(token_hash,user_id,expires_at)
  values(sha256(convert_to(staff_setup,'UTF8')),app.demo_id(4),now()+interval '72 hours');
  insert into guardians(school_id,student_id,invite_email,invited_at,invite_token_hash,invite_expires_at)
  values(app.demo_id(2),app.demo_id(176),'roditelj@example.invalid',now(),
    sha256(convert_to(guardian_invite,'UTF8')),now()+interval '72 hours')
  on conflict (school_id,student_id,invite_email) do update
    set invite_token_hash=excluded.invite_token_hash,invite_expires_at=excluded.invite_expires_at
  where guardians.accepted_at is null;
  if not found then guardian_invite := null; end if;
  return next;
end $$;
revoke all on function app.provision_demo_links() from public;

create function app.provision_m2_demo_links() returns table (role_label text,setup text)
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare
  account record;
begin
  for account in select * from (values (7,'first-grade'),(8,'director'),(9,'learner'),(6,'coordinator'),(2010,'support'),(2011,'inspector'),(3011,'secretary'),(3012,'intake')) as u(id,label) loop
    role_label := account.label;
    setup := encode(gen_random_bytes(32),'hex');
    insert into app.passkey_setups(token_hash,user_id,expires_at)
    values(sha256(convert_to(setup,'UTF8')),app.demo_id(account.id),now()+interval '72 hours');
    return next;
  end loop;
end $$;
revoke all on function app.provision_m2_demo_links() from public;
commit;
