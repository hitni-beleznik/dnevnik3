\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\o /dev/null
begin;
create schema test;
create table test.results (name text, passed boolean);
grant usage on schema test to api_staff,api_parent,svc_auth,svc_sync,svc_jobs;
create function test.check_test(name text, outcome boolean) returns void language plpgsql security definer set search_path=pg_catalog,test as $$
begin
  insert into test.results values (name, coalesce(outcome, false));
  raise notice '% %', case when outcome then 'PASS' else 'FAIL' end, name;
end $$;
create function test.reject(name text, state text, statement text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception using errcode='P7701', message='Statement unexpectedly succeeded';
exception
  when sqlstate 'P7701' then perform test.check_test(name || ' (statement succeeded)', false);
  when others then perform test.check_test(name || ' (SQLSTATE ' || sqlstate || ')', sqlstate = state);
end $$;
create function test.publish_tips() returns void language sql set search_path=pg_catalog,public,app as $$
  insert into audit_anchors(school_id,school_year_id,stream_kind,stream_id,audit_id,hash,signature,
    signing_key_id,published_at,publication_uri)
  select school_id,school_year_id,stream_kind,stream_id,audit_id,hash,decode('01','hex'),
    'test key',clock_timestamp(),'fixture:published' from app.audit_tips
  on conflict do nothing
$$;
revoke execute on function test.publish_tips() from public;
create function test.u(i int) returns uuid language sql immutable as $$
  select ('00000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid
$$;
-- Shift the synthetic 2026/27 calendar with the run date.
create function test.day(reference date) returns date language sql stable as $$
  select current_date + (reference-date '2026-12-12')
$$;
select test.check_test('PostgreSQL 17', current_setting('server_version_num')::int / 10000 = 17);
select test.check_test('transaction identity helper exists', to_regprocedure('app.current_user()') is not null);

insert into regions(id, name) values (test.u(1), 'Test region');
insert into schools(id, region_id, name) values
  (test.u(2), test.u(1), 'School A'), (test.u(3), test.u(1), 'School B');
insert into school_years(id,label,starts_on,term2_starts_on,ends_on,is_current) values
  (test.u(4),'2026/27',test.day('2026-09-01'),test.day('2027-01-15'),test.day('2027-08-31'),true),
  (test.u(5),'2027/28',test.day('2027-09-01'),'2028-01-15','2028-08-31',false);
select app.create_year_partitions(test.u(4));
select app.create_year_partitions(test.u(5));
insert into calendar_days(school_id,school_year_id,day,kind)
values(test.u(3),test.u(5),test.day('2027-09-10'),'school');
select app.create_year_partitions(test.u(4));
select test.check_test('five partitions per academic year', (
  select count(*) = 10 from pg_inherits
  where inhparent in ('lessons'::regclass, 'absences'::regclass, 'grades'::regclass,
                      'audit_log'::regclass, 'sync_envelopes'::regclass)
    and pg_get_expr((select relpartbound from pg_class where oid = inhrelid), inhrelid) <> 'DEFAULT'
));

insert into users(id,first_name,last_name)
select test.u(n), 'User', n::text from generate_series(10,23) n;
insert into memberships(school_id,user_id,role)
select test.u(school), test.u(account), role::member_role
from (values (2,10,'teacher'),(2,11,'class_teacher'),(2,12,'pedagogue'),(2,13,'secretary'),
             (2,14,'coordinator'),(2,15,'director'),(2,18,'guardian'),(2,19,'student'),
             (3,20,'teacher'),(3,21,'guardian'),(2,22,'teacher'),(3,23,'student'))
  as m(school,account,role);
insert into memberships(region_id,user_id,role) values(test.u(1),test.u(16),'region');
insert into memberships(user_id,role) values(test.u(17),'ministry');

insert into classes(id, school_id, school_year_id, grade_level, label, class_teacher_id) values
  (test.u(30),test.u(2),test.u(4),4,'A-IV',test.u(11)),
  (test.u(31),test.u(2),test.u(4),1,'A-I',test.u(11)),
  (test.u(32),test.u(3),test.u(4),4,'B-IV',null);
insert into students(id,school_id,user_id,first_name,last_name) values
  (test.u(40),test.u(2),test.u(19),'Pupil','A'),
  (test.u(41),test.u(2),null,'Pupil','First'),
  (test.u(42),test.u(3),test.u(23),'Pupil','B');
insert into student_identifiers(student_id,job) values (test.u(40),'TEST40'),(test.u(41),'TEST41'),(test.u(42),'TEST42');
insert into enrollments(school_id,student_id,class_id,enrolled_on) values
  (test.u(2),test.u(40),test.u(30),test.day('2026-09-01')),
  (test.u(2),test.u(41),test.u(31),test.day('2026-09-01')),
  (test.u(3),test.u(42),test.u(32),test.day('2026-09-01'));
insert into guardians(school_id,student_id,user_id,invite_email,accepted_at) values
  (test.u(2),test.u(40),test.u(18),'guardian-a@example.invalid',now()),
  (test.u(3),test.u(42),test.u(21),'guardian-b@example.invalid',now());
insert into subjects(id,school_id,name,short_name) values
  (test.u(50),test.u(2),'Math','M'), (test.u(51),test.u(2),'History','H'),
  (test.u(52),test.u(3),'Math','M');
insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) values
  (test.u(60),test.u(2),test.u(30),test.u(50),test.u(10)),
  (test.u(61),test.u(2),test.u(30),test.u(51),test.u(22)),
  (test.u(62),test.u(3),test.u(32),test.u(52),test.u(20)),
  (test.u(63),test.u(2),test.u(31),test.u(50),test.u(10));

insert into lessons(id,school_id,school_year_id,assignment_id,class_id,teacher_id,lesson_date,period_no,is_block,topic)
values(test.u(70),test.u(2),test.u(4),test.u(60),test.u(30),test.u(10),test.day('2026-09-02'),2,true,'Fractions');
select test.reject('same lesson slot rejected','23P01', $q$
  insert into lessons(school_id,school_year_id,assignment_id,class_id,teacher_id,lesson_date,period_no,topic)
  values(test.u(2),test.u(4),test.u(60),test.u(30),test.u(10),test.day('2026-09-02'),2,'Duplicate')$q$);
select test.reject('block reserves subsequent period','23P01', $q$
  insert into lessons(school_id,school_year_id,assignment_id,class_id,teacher_id,lesson_date,period_no,topic)
  values(test.u(2),test.u(4),test.u(60),test.u(30),test.u(10),test.day('2026-09-02'),3,'Overlap')$q$);
insert into absences(id,school_id,school_year_id,lesson_id,student_id)
values(test.u(71),test.u(2),test.u(4),test.u(70),test.u(40));
select test.reject('one absence per pupil and lesson','23505', $q$
  insert into absences(school_id,school_year_id,lesson_id,student_id)
  values(test.u(2),test.u(4),test.u(70),test.u(40))$q$);
select test.reject('absence cannot borrow another school lesson','23503', $q$
  insert into absences(school_id,school_year_id,lesson_id,student_id)
  values(test.u(3),test.u(4),test.u(70),test.u(42))$q$);

insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on) values
  (test.u(80),test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),4,'oral',test.day('2026-09-02')),
  (test.u(81),test.u(2),test.u(4),test.u(40),test.u(30),test.u(51),test.u(22),5,'oral',test.day('2026-09-02')),
  (test.u(82),test.u(3),test.u(4),test.u(42),test.u(32),test.u(52),test.u(20),5,'oral',test.day('2026-09-02'));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,descriptive,kind,graded_on)
values(test.u(83),test.u(2),test.u(4),test.u(41),test.u(31),test.u(50),test.u(10),'Working independently','oral',test.day('2026-09-02'));
select test.check_test('first grade supports descriptive assessment',
  (select value is null and descriptive is not null from grades where id=test.u(83)));
select test.reject('first grade rejects numeric value','23514', $q$
  update grades set value=3, descriptive=null where id=test.u(83)$q$);
select test.reject('numeric class rejects descriptive value','23514', $q$
  update grades set value=null, descriptive='Text' where id=test.u(80)$q$);
select test.reject('existing grades prevent an incompatible class assessment change','23514',$q$
  update classes set grade_level=1 where id=test.u(30)$q$);
select test.reject('existing grades prevent an incompatible subject assessment change','23514',$q$
  update subjects set graded_numerically=false where id=test.u(50)$q$);
select test.reject('grade date must be in its partition year','23514',$q$
  update grades set graded_on=test.day('2027-10-04') where id=test.u(80)$q$);
select test.reject('numeric value must be 1 to 5','23514', $q$
  update grades set value=6 where id=test.u(80)$q$);
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on,corrects_grade_id)
values(test.u(84),test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),3,'oral',test.day('2026-09-02'),test.u(80));
select test.reject('superseded grade rejects second correction','23505', $q$
  insert into grades(school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on,corrects_grade_id)
  values(test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),2,'oral',test.day('2026-09-02'),test.u(80))$q$);
savepoint correction_chain;
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on,corrects_grade_id)
values(test.u(85),test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),2,'oral',test.day('2026-09-02'),test.u(84));
select count(*)=1 as correction_chain_pass from grades where id=test.u(85) and corrects_grade_id=test.u(84) \gset
rollback to correction_chain;
select test.check_test('a corrective grade can be corrected',:'correction_chain_pass'::boolean);

insert into class_council_sessions(id,school_id,class_id,term,held_on)
values(test.u(90),test.u(2),test.u(30),'1',test.day('2026-12-20'));
insert into final_grades(id,school_id,student_id,class_id,subject_id,term,proposed_value,proposed_by)
values(test.u(91),test.u(2),test.u(40),test.u(30),test.u(50),'1',4,test.u(10));
set constraints all immediate;
select test.reject('a final cannot commit while the council stays open','23503', $q$
  update final_grades set final_value=4,council_session_id=test.u(90),confirmed_by=test.u(11),confirmed_at=now()
  where id=test.u(91)$q$);
set constraints all deferred;
update final_grades set final_value=4,council_session_id=test.u(90),confirmed_by=test.u(11),confirmed_at=now()
where id=test.u(91);
update class_council_sessions set status='closed',closed_by=test.u(11),closed_at=now() where id=test.u(90);
select test.check_test('closed council permits final', (select final_value=4 from final_grades where id=test.u(91)));
select test.reject('council carrying finals cannot reopen','23514', $q$
  update class_council_sessions set status='open',closed_by=null,closed_at=null where id=test.u(90)$q$);

insert into document_serials(id,school_id,school_year_id,form_type,serial_no) overriding system value
values(test.u(92),test.u(2),test.u(4),'diploma',1);
select test.reject('document serial is unique per form and national year','23505', $q$
  insert into document_serials(school_id,school_year_id,form_type,serial_no) overriding system value
  values(test.u(3),test.u(4),'diploma',1)$q$);
insert into document_serials(school_id,school_year_id,form_type,serial_no) overriding system value
values(test.u(3),test.u(4),'certificate',1),(test.u(3),test.u(5),'diploma',1);
select test.check_test('same serial allowed for another year or form',
  (select count(*)=3 from document_serials));
insert into exam_periods(id,school_id,school_year_id,kind,term,starts_on,ends_on)
values(test.u(93),test.u(2),test.u(4),'makeup','june',test.day('2027-06-01'),test.day('2027-06-15'));
select test.reject('unregistered exam result rejected','23503', $q$
  insert into exam_results(school_id,period_id,student_id,subject_id,grade,passed)
  values(test.u(2),test.u(93),test.u(40),test.u(50),4,true)$q$);
select test.reject('exam registration requires a pupil in the school and year','23514',$q$
  insert into exam_registrations(school_id,period_id,student_id)
  values(test.u(2),test.u(93),test.u(42))$q$);
insert into exam_registrations(school_id,period_id,student_id) values(test.u(2),test.u(93),test.u(40));
update exam_periods set status='open' where id=test.u(93);
insert into exam_results(school_id,period_id,student_id,subject_id,grade,passed)
values(test.u(2),test.u(93),test.u(40),test.u(50),4,true);
select test.check_test('registered pupil receives exam result',(select count(*)=1 from exam_results));

insert into message_threads(id, school_id, student_id, staff_user_id, parent_user_id)
values (test.u(94),test.u(2),test.u(40),test.u(11),test.u(18));
insert into devices(id,user_id,public_key) values(test.u(95),test.u(10),decode('01','hex'));
insert into devices(id,user_id,public_key) values(test.u(98),test.u(10),decode('02','hex'));
insert into app.device_state(device_id,last_online_sync_at) values(test.u(98),now()-interval '2 hours');
insert into devices(id,user_id,public_key)
select test.u(i+1000),test.u(i),decode('01','hex') from generate_series(10,23) i;
insert into sessions(id,user_id,device_id,plane,token_hash,expires_at)
select test.u(i+2000),test.u(i),test.u(i+1000),
  case when i in (18,19,21,23) then 'parent' else 'staff' end,
  sha256(convert_to(repeat(i::text,32),'UTF8')),now()+interval '1 hour' from generate_series(10,23) i;
insert into sessions(id,user_id,device_id,plane,token_hash,expires_at) values
  (test.u(2095),test.u(10),test.u(95),'staff',sha256(convert_to(repeat('95',32),'UTF8')),now()+interval '1 hour'),
  (test.u(2098),test.u(10),test.u(98),'staff',sha256(convert_to(repeat('98',32),'UTF8')),now()+interval '1 hour');
insert into app.health_keys(school_id,key_id,public_key)
values(test.u(2),test.u(2500),decode(:'test_public_key','hex'));
commit;

\connect - api_staff
begin;
select test.reject('N1 staff without a request cannot lock shared catalog tables','42501',$q$
  lock table classes,subjects,teaching_assignments in access exclusive mode$q$);
select test.reject('N1 staff cannot explicitly take ROW EXCLUSIVE with insert privileges','42501',$q$
  lock table classes in row exclusive mode$q$);
commit;

\connect - api_parent
begin read only;
select app.begin_request(test.u(2018),repeat('18',32));
select pg_current_xact_id_if_assigned() is null and exists (select from parent_students) as xid_free \gset
commit;
select test.check_test('N2 a read-only parent request reads without assigning an xid',:'xid_free'::boolean);
select test.reject('N1 parent cannot terminate a same-role backend','42501',$q$
  select pg_terminate_backend(0)$q$);
select test.reject('N1 parent cannot cancel a same-role backend','42501',$q$
  select pg_cancel_backend(0)$q$);
select test.reject('m4 parent cannot create large objects','42501',$q$
  select lo_from_bytea(0,decode('01','hex'))$q$);
select test.reject('m4 parent cannot override the fixed temp-file cap','42501',$q$
  set temp_file_limit=-1$q$);
begin;
select app.begin_request(test.u(2018),repeat('18',32));
select test.reject('Request context cannot switch to a different authenticated user','28000',$q$
  select app.begin_request(test.u(2021),repeat('21',32))$q$);
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2010),repeat('10',32));
select test.reject('N4 a subject teacher cannot decide an absence in their own lesson','42501',$q$
  update absences set status='justified' where id=test.u(71)$q$);
commit;

\connect - postgres
select test.check_test('m1 a populated stream without a published anchor fails verification',
  not app.verify_audit_chain(test.u(2),test.u(4)));

\connect - svc_sync
begin isolation level repeatable read;
select test.reject('N3 sync cannot use a snapshot that hides a committed revocation','25000',$q$
  select app.ingest_sync_envelope(test.u(2),test.u(4),test.u(96),test.u(95),1,
    decode('01','hex'),'{}',now(),test.u(2095),repeat('95',32))$q$);
commit;
begin;
select test.reject('N3 sync cannot ingest with an invalid session bearer','28000',$q$
  select app.ingest_sync_envelope(test.u(2),test.u(4),test.u(96),test.u(95),1,
    decode('01','hex'),'{}',now(),test.u(2095),repeat('00',32))$q$);
select test.reject('N3 a staff token cannot ingest an envelope for the director device','28000',$q$
  select app.ingest_sync_envelope(test.u(2),test.u(4),test.u(96),test.u(1015),1,
    decode('deadbeef','hex'),'{}',now(),test.u(2095),repeat('95',32))$q$);
select test.reject('N3 sync rejects a valid parent-plane session','28000',$q$
  select app.ingest_sync_envelope(test.u(2),test.u(4),test.u(96),test.u(1018),1,
    decode('01','hex'),'{}',now(),test.u(2018),repeat('18',32))$q$);
select test.check_test('sync receives first operation',
  (select status='received' from app.ingest_sync_envelope(test.u(2),test.u(4),test.u(96),
    test.u(95),1,decode('01','hex'),'{"type":"lesson"}','2026-09-02T10:00:00Z',test.u(2095),repeat('95',32))));
select test.check_test('sync replay returns the same recorded result',
  (select client_seq=1 and op_id=test.u(96) from app.ingest_sync_envelope(test.u(2),test.u(4),test.u(96),
    test.u(95),1,decode('01','hex'),'{"type":"lesson"}','2026-09-02T10:00:00Z',test.u(2095),repeat('95',32))));
select test.reject('op ID cannot be reused across partitions','23505',$q$
  select app.ingest_sync_envelope(test.u(2),test.u(5),test.u(96),test.u(95),2,
    decode('01','hex'),'{"type":"lesson"}','2026-09-02T10:00:00Z',test.u(2095),repeat('95',32))$q$);
select test.reject('sync sequence gap rejected','23514',$q$
  select app.ingest_sync_envelope(test.u(2),test.u(4),test.u(97),test.u(95),3,
    decode('01','hex'),'{"type":"lesson"}','2026-09-02T10:00:00Z',test.u(2095),repeat('95',32))$q$);
select test.check_test('sequence gap did not consume the next sequence',
  (select client_seq=2 from app.ingest_sync_envelope(test.u(2),test.u(4),test.u(97),
    test.u(95),2,decode('01','hex'),'{"type":"lesson"}','2026-09-02T10:00:00Z',test.u(2095),repeat('95',32))));
select app.finish_sync_operation(test.u(4),test.u(96),'applied');
select app.finish_sync_operation(test.u(4),test.u(97),'rejected','fixture rejection');
select test.check_test('replay returns the original applied outcome',
  (select status='applied' and applied_at is not null from app.ingest_sync_envelope(test.u(2),test.u(4),
    test.u(96),test.u(95),1,decode('01','hex'),'{"type":"lesson"}','2026-09-02T10:00:00Z',test.u(2095),repeat('95',32))));
select pg_current_xact_id();
select transaction_timestamp()-interval '1 hour' as sync_client_time \gset
select test.check_test('verified receipt inside 72 hours preserves client time',
  (select effective_at=:'sync_client_time'::timestamptz from app.ingest_sync_envelope(test.u(2),test.u(4),
    test.u(99),test.u(98),1,decode('02','hex'),'{"type":"lesson"}',:'sync_client_time',test.u(2098),repeat('98',32))));
select test.check_test('verified receipt outside 72 hours uses server time',
  (select effective_at=received_at from app.ingest_sync_envelope(test.u(2),test.u(4),
    test.u(100),test.u(98),2,decode('02','hex'),'{"type":"lesson"}',now()+interval '3 days',test.u(2098),repeat('98',32))));
select test.reject('N3 an open receipt does not authenticate a sync caller with a bad bearer','28000',$q$
  select app.begin_sync_operation(test.u(4),test.u(99),test.u(2098),repeat('00',32))$q$);
select test.reject('N3 a different valid session cannot begin this receipt','28000',$q$
  select app.begin_sync_operation(test.u(4),test.u(99),test.u(2095),repeat('95',32))$q$);
select app.begin_sync_operation(test.u(4),test.u(99),test.u(2098),repeat('98',32));
set local role api_staff;
select test.reject('N3 the sync login cannot open an unscoped staff context','28000',$q$
  select app.begin_request(test.u(2098),repeat('98',32))$q$);
select test.check_test('edit window uses a verified receipt from the current transaction',
  app.within_edit_window(test.u(2),:'sync_client_time'::timestamptz-interval '15 minutes'));
reset role;
select app.finish_sync_operation(test.u(4),test.u(99),'applied');
select app.finish_sync_operation(test.u(4),test.u(100),'applied');
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2010),repeat('10',32));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
  values('019b5d27-ec00-7000-8000-000000000001',test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),5,'oral',test.day('2026-09-02'));
select test.check_test('teacher can enter a grade with a client UUIDv7',
  (select value=5 from grades where id='019b5d27-ec00-7000-8000-000000000001'));
select test.check_test('roles derive from the transaction user membership',
  app.current_roles()=array['teacher']::member_role[]);
select test.check_test('teacher can read assigned subject grades',(select count(*)=4 from grades));
select test.check_test('teacher cannot read unassigned subject grades',
  (select count(*)=0 from grades where subject_id=test.u(51)));
select test.check_test('teacher cannot read other school grades',
  (select count(*)=0 from grades where school_id=test.u(3)));
select test.reject('teacher cannot enter another subject grade','42501',$q$
  insert into grades(school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
  values(test.u(2),test.u(4),test.u(40),test.u(30),test.u(51),test.u(10),4,'oral',test.day('2026-09-02'))$q$);

commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2011),repeat('11',32));
select test.check_test('class teacher sees all subjects in own class',
  (select count(distinct subject_id)=2 from grades where class_id=test.u(30)));
select test.check_test('class teacher cannot see another school',(select count(*)=0 from grades where class_id=test.u(32)));

commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2012),repeat('12',32));
select test.check_test('pedagogue sees own-school grades',(select count(*)=5 from grades));
select test.check_test('pedagogue cannot see other-school pupils',(select count(*)=0 from students where id=test.u(42)));

commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2013),repeat('13',32));
select test.check_test('secretary sees own-school pupils',(select count(*)=2 from students));
select test.reject('secretary cannot attach a guardian to another school pupil','23514',$q$
  select app.issue_guardian_invite(test.u(2),test.u(42),'cross-school@example.invalid','parent',
    sha256(convert_to(repeat('a',64),'UTF8')))$q$);
select test.reject('Guardian direct inserts cannot set acceptance or membership','42501',$q$
  insert into guardians(school_id,student_id,user_id,invite_email,accepted_at)
  values(test.u(2),test.u(40),test.u(21),'direct@example.invalid',now())$q$);
select test.check_test('secretary cannot see other-school pupils',(select count(*)=0 from students where id=test.u(42)));

commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2014),repeat('14',32));
select test.reject('m7 the inspected school cannot post a remark','42501',$q$
  insert into inspection_remarks(school_id,class_id,body) values(test.u(2),test.u(30),'fixture')$q$);
select test.check_test('coordinator sees own-school assignments',(select count(*)=3 from teaching_assignments));
select test.check_test('coordinator cannot see other-school assignments',
  (select count(*)=0 from teaching_assignments where school_id=test.u(3)));
select test.reject('coordinator cannot mint a national ministry membership','42501',$q$
  insert into memberships(user_id,role) values(test.u(14),'ministry')$q$);

commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2015),repeat('15',32));
select test.check_test('director can inspect own school audit',(select count(*)>0 from audit_log));
select test.check_test('director cannot inspect other school audit',
  (select count(*)=0 from audit_log where school_id=test.u(3)));

commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2016),repeat('16',32));
select test.check_test('region sees regional totals',
  (select count(*)=1 and max(student_count)=3 from region_statistics));
select test.check_test('region cannot read pupil names',(select count(*)=0 from students));
select test.check_test('region cannot read national oversight view',(select count(*)=0 from national_statistics));

commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2017),repeat('17',32));
select test.check_test('ministry sees national totals',
  (select count(*)=1 and max(student_count)=3 from national_statistics));
select test.check_test('ministry cannot read pupil grades',(select count(*)=0 from grades));
select test.check_test('ministry cannot read pupil names',(select count(*)=0 from students));

commit;
\connect - api_parent
begin;
select app.begin_request(test.u(2018),repeat('18',32));
select test.check_test('guardian views accepted child account',(select count(*)=1 from parent_students where id=test.u(40)));
select test.check_test('guardian cannot view unrelated children',(select count(*)=1 from parent_students));
select test.check_test('guardian reads trigger-maintained math average',
  (select grade_count=3 and average=4.00 from parent_subject_summary where subject_id=test.u(50)));
select test.reject('parent has no access to base grade table','42501',$q$select * from grades$q$);
select test.reject('parent cannot write grades','42501',$q$
  insert into grades(school_id) values(test.u(2))$q$);
select test.reject('parent cannot update absences','42501',$q$
  update absences set status='justified'$q$);
select test.reject('parent cannot store free-form medical details as a plaintext category','23514',$q$
  insert into justification_requests(school_id,school_year_id,absence_id,reason)
  values(test.u(2),test.u(4),test.u(71),'Private diagnosis')$q$);
select test.check_test('Parent obtains the public key for an authorized absence',
  (select key_id=test.u(2500) and public_key=decode(:'test_public_key','hex')
   from app.justification_public_key(test.u(2),test.u(4),test.u(71))));
select test.reject('Justification has no plaintext input column','42703',$q$
  insert into justification_requests(school_id,school_year_id,absence_id,health_reason_input)
  values(test.u(2),test.u(4),test.u(71),'fixture reason')$q$);
select test.reject('Justification rejects non-OpenPGP input in the ciphertext column','39000',$q$
  insert into justification_requests(school_id,school_year_id,absence_id,key_id,health_reason_ciphertext)
  values(test.u(2),test.u(4),test.u(71),test.u(2500),convert_to('fixture reason','UTF8'))$q$);
insert into justification_requests(school_id,school_year_id,absence_id,reason,key_id,health_reason_ciphertext)
values(test.u(2),test.u(4),test.u(71),'medical',test.u(2500),decode(:'test_ciphertext','hex'));
insert into messages(school_id,thread_id,body) values(test.u(2),test.u(94),'Parent message');
select test.check_test('guardian can add a message to an assigned thread',
  (select count(*)=1 from parent_messages where body='Parent message'));
commit;
\connect - api_parent
begin;
select app.begin_request(test.u(2021),repeat('21',32));
select test.reject('unrelated guardian cannot justify the absence','42501',$q$
  insert into justification_requests(school_id,school_year_id,absence_id,reason)
  values(test.u(2),test.u(4),test.u(71),'other')$q$);
select test.reject('unrelated guardian cannot post to the thread','42501',$q$
  insert into messages(school_id,thread_id,body) values(test.u(2),test.u(94),'Unrelated')$q$);
commit;
\connect - api_parent
begin;
select app.begin_request(test.u(2019),repeat('19',32));
select test.check_test('student sees own grades',(select count(*)=4 from parent_grades));
select test.check_test('student cannot see other pupil grades',
  (select count(*)=0 from parent_grades where student_id<>test.u(40)));
commit;
\connect - postgres
begin;
select test.check_test('health reason is stored as supplied ciphertext',
  (select health_reason_ciphertext=decode(:'test_ciphertext','hex')
     and position('Sensitive test detail' in encode(health_reason_ciphertext,'escape'))=0
   from justification_requests));
select id as request_id from justification_requests \gset
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2011),repeat('11',32));
select test.check_test('Health ciphertext stays closed before director confirmation',
  app.justification_health_ciphertext(test.u(4),:'request_id',test.u(2500)) is null);
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2014),repeat('14',32));
select test.reject('Coordinator cannot confirm class teacher health access','42501',$q$
  select app.confirm_class_teacher_health_access(test.u(30),test.u(11))$q$);
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2015),repeat('15',32));
select test.reject('Director cannot confirm a stale class teacher appointment','23514',$q$
  select app.confirm_class_teacher_health_access(test.u(30),test.u(22))$q$);
select app.confirm_class_teacher_health_access(test.u(30),test.u(11));
update classes set class_teacher_id=null where id=test.u(30);
update classes set class_teacher_id=test.u(11) where id=test.u(30);
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2011),repeat('11',32));
select test.check_test('Reappointing the same teacher requires a fresh health confirmation',
  app.justification_health_ciphertext(test.u(4),:'request_id',test.u(2500)) is null);
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2015),repeat('15',32));
select app.confirm_class_teacher_health_access(test.u(30),test.u(11));
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2011),repeat('11',32));
select test.check_test('Class teacher can retrieve exactly the ciphertext encrypted outside PostgreSQL',
  (select app.justification_health_ciphertext(school_year_id,id,key_id)=decode(:'test_ciphertext','hex')
   from justification_requests));
select test.check_test('Health ciphertext lookup requires the stored key version',
  (select app.justification_health_ciphertext(school_year_id,id,null) is null from justification_requests));
select test.check_test('Health ciphertext lookup refuses a wrong key version',
  (select app.justification_health_ciphertext(school_year_id,id,test.u(2501)) is null from justification_requests));
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2015),repeat('15',32));
select test.check_test('director cannot decrypt justification health details',
  app.justification_health_ciphertext(test.u(4),:'request_id',test.u(2500)) is null);
commit;
\connect - postgres
begin;
update schools set corrected_grade_counts=false where id=test.u(2);
select test.check_test('summary recomputes when a school excludes the superseded grade',
  (select grade_count=2 and average=4.00 from student_subject_summary
   where student_id=test.u(40) and subject_id=test.u(50)));
select test.publish_tips();
select test.reject('anchor rejects a hash other than the recorded audit hash','23514',$q$
  insert into audit_anchors(school_id,school_year_id,stream_id,audit_id,hash,signature,signing_key_id)
  select school_id,school_year_id,stream_id,id,decode(repeat('00',32),'hex'),decode('01','hex'),'test key'
  from audit_log where school_id=test.u(2) and stream_kind='staff' order by id desc limit 1$q$);
select test.check_test('audit chain verifies for both schools',
  app.verify_audit_chain(test.u(2),test.u(4)) and app.verify_audit_chain(test.u(3),test.u(4)));
set local timezone = 'Pacific/Auckland';
set local datestyle = 'SQL, DMY';
select test.check_test('audit hash is independent of session formatting',
  app.verify_audit_chain(test.u(2),test.u(4)));
select test.check_test('audit chain verifies across school years',
  app.verify_audit_chain(test.u(3),test.u(5)));
select test.check_test('sync replay adds no duplicate envelope',(select count(*)=4 from sync_envelopes));
select test.check_test('audit before/after record omits the plaintext health reason',
  (select count(*)=1 from audit_log where table_name='justification_requests'
    and action='insert' and payload::text not like '%Sensitive test detail%'));
-- Review regressions. Independent fixtures keep the original acceptance checks intact.
commit;
insert into users(id,first_name,last_name,phone) values (test.u(24),'Receiving','Registrar','TEST-PHONE');
insert into memberships(school_id,user_id,role) values
  (test.u(3),test.u(24),'secretary'),(test.u(2),test.u(11),'coordinator');
insert into devices(id,user_id,public_key,revoked_at) values
  (test.u(1024),test.u(24),decode('01','hex'),null),
  (test.u(1040),test.u(10),decode('01','hex'),now()),
  (test.u(1041),test.u(10),decode('01','hex'),null);
insert into app.device_state(device_id,last_online_sync_at) values(test.u(1041),now()-interval '90 days');
insert into sessions(id,user_id,device_id,plane,token_hash,expires_at,created_at,revoked_at) values
  (test.u(2024),test.u(24),test.u(1024),'staff',sha256(convert_to(repeat('24',32),'UTF8')),now()+interval '1 hour',now(),null),
  (test.u(2040),test.u(10),test.u(1040),'staff',sha256(convert_to(repeat('40',32),'UTF8')),now()+interval '1 hour',now(),null),
  (test.u(2041),test.u(10),test.u(1010),'staff',sha256(convert_to(repeat('41',32),'UTF8')),now()+interval '1 hour',now(),now()),
  (test.u(2043),test.u(10),test.u(1041),'staff',sha256(convert_to(repeat('43',32),'UTF8')),now()+interval '1 hour',now(),null),
  (test.u(2042),test.u(10),test.u(1010),'staff',sha256(convert_to(repeat('42',32),'UTF8')),now()-interval '1 day',now()-interval '1 day 1 hour',null);
update schools set level='secondary' where id=test.u(3);
insert into classes(id,school_id,school_year_id,grade_level,label) values
  (test.u(110),test.u(2),test.u(4),4,'A-IV Other'),(test.u(111),test.u(3),test.u(4),1,'B-I'),
  (test.u(112),test.u(2),test.u(5),4,'A-IV Next'),(test.u(113),test.u(2),test.u(4),4,'A-IV Records');
insert into classes(id,school_id,school_year_id,grade_level,label)
values(test.u(114),test.u(2),test.u(4),4,'Inspection test class');
insert into students(id,school_id,first_name,last_name) values
  (test.u(140),test.u(2),'Pupil','Other'),(test.u(141),test.u(3),'Pupil','Secondary'),
  (test.u(142),test.u(2),'Pupil','Left'),(test.u(143),test.u(2),'Pupil','Group Two'),
  (test.u(144),test.u(2),'Pupil','Next Year');
insert into enrollments(school_id,student_id,class_id,enrolled_on,status,left_on) values
  (test.u(2),test.u(140),test.u(110),test.day('2026-09-01'),'active',null),
  (test.u(3),test.u(141),test.u(111),test.day('2026-09-01'),'active',null),
  (test.u(2),test.u(142),test.u(30),test.day('2026-09-01'),'left',test.day('2026-09-10')),
  (test.u(2),test.u(143),test.u(30),test.day('2026-09-01'),'active',null),
  (test.u(2),test.u(144),test.u(112),test.day('2027-09-01'),'active',null);
insert into student_private(school_id,student_id,address,iop_level,class_teacher_notes)
values(test.u(2),test.u(140),'TEST-OLD-ADDRESS',1,'Private test note');
insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id) values
  (test.u(160),test.u(2),test.u(110),test.u(51),test.u(22)),
  (test.u(161),test.u(3),test.u(111),test.u(52),test.u(20)),
  (test.u(162),test.u(2),test.u(112),test.u(50),test.u(10)),
  (test.u(163),test.u(2),test.u(112),test.u(51),test.u(22)),
  (test.u(164),test.u(2),test.u(110),test.u(50),test.u(10));
insert into subjects(id,school_id,name,short_name) values(test.u(53),test.u(2),'Group subject','G');
insert into class_groups(id,school_id,class_id,name) values
  (test.u(130),test.u(2),test.u(30),'Group 1'),(test.u(131),test.u(2),test.u(30),'Group 2');
insert into class_group_members(group_id,student_id,school_id) values
  (test.u(130),test.u(40),test.u(2)),(test.u(131),test.u(143),test.u(2));
insert into teaching_assignments(id,school_id,class_id,subject_id,teacher_id,group_id)
values(test.u(165),test.u(2),test.u(30),test.u(53),test.u(10),test.u(130)),
  (test.u(166),test.u(2),test.u(30),test.u(53),test.u(22),test.u(130));
insert into lessons(id,school_id,school_year_id,assignment_id,class_id,teacher_id,lesson_date,period_no,topic,created_at) values
  (test.u(170),test.u(2),test.u(4),test.u(160),test.u(110),test.u(22),test.day('2026-09-02'),4,'Other class',now()),
  (test.u(171),test.u(2),test.u(4),test.u(60),test.u(30),test.u(10),test.day('2026-09-03'),2,'Old lesson',now()-interval '60 days'),
  (test.u(172),test.u(2),test.u(4),test.u(60),test.u(30),test.u(10),test.day('2026-09-03'),3,'Recent lesson',now()),
  (test.u(174),test.u(2),test.u(4),test.u(60),test.u(30),test.u(10),test.day('2026-09-03'),4,'Old delete target',now()-interval '60 days');
insert into absences(id,school_id,school_year_id,lesson_id,student_id) values
  (test.u(175),test.u(2),test.u(4),test.u(170),test.u(140)),
  (test.u(176),test.u(2),test.u(4),test.u(172),test.u(40));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on,created_at) values
  (test.u(180),test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),4,'oral',test.day('2026-09-03'),now()-interval '60 days'),
  (test.u(181),test.u(2),test.u(4),test.u(143),test.u(30),test.u(53),test.u(10),4,'oral',test.day('2026-09-03'),now());
insert into class_council_sessions(id,school_id,class_id,term,held_on,minutes)
values (test.u(190),test.u(2),test.u(30),'2',test.day('2027-06-01'),'Council draft');
insert into exam_results(school_id,period_id,student_id,subject_id,grade,passed)
values(test.u(2),test.u(93),test.u(40),test.u(51),4,true);
insert into minutes(school_id,class_id,kind,held_on,body,author_id)
values(test.u(2),test.u(113),'class_council',test.day('2026-09-03'),'Record to retain',test.u(11));

select test.reject('whole-class and group lesson overlap is rejected','23P01',$q$
  insert into lessons(school_id,school_year_id,assignment_id,class_id,teacher_id,group_id,lesson_date,period_no,topic)
  values(test.u(2),test.u(4),test.u(166),test.u(30),test.u(22),test.u(130),test.day('2026-09-02'),2,'Overlap')$q$);
select test.reject('a teacher cannot teach overlapping lessons in different classes','23P01',$q$
  insert into lessons(school_id,school_year_id,assignment_id,class_id,teacher_id,lesson_date,period_no,topic)
  values(test.u(2),test.u(4),test.u(164),test.u(110),test.u(10),test.day('2026-09-02'),2,'Overlap')$q$);
insert into timetable_slots(school_id,class_id,assignment_id,weekday,period_no,valid_from)
values(test.u(2),test.u(30),test.u(60),1,2,test.day('2026-09-01'));
select test.reject('timetable rejects overlapping assignment dates and periods','23P01',$q$
  insert into timetable_slots(school_id,class_id,assignment_id,weekday,period_no,valid_from)
  values(test.u(2),test.u(30),test.u(166),1,2,test.day('2026-10-01'))$q$);
select test.reject('failing numeric exam result cannot be marked passed','23514',$q$
  insert into exam_results(school_id,period_id,student_id,subject_id,grade,passed)
  values(test.u(2),test.u(93),test.u(40),test.u(50),1,true)$q$);
update exam_periods set status='closed' where id=test.u(93);
select test.reject('closed exam period cannot be reopened','23514',$q$
  update exam_periods set status='open' where id=test.u(93)$q$);
select test.reject('closed exam period cannot accept results','23514',$q$
  update exam_results set grade=5 where subject_id=test.u(50)$q$);
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(183),test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),4,'oral',test.day('2026-09-03'));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on,corrects_grade_id)
values(test.u(184),test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),3,'oral',test.day('2026-09-03'),test.u(183));
insert into change_requests(id,school_id,school_year_id,lesson_id,action,requested_by,reason,approver_id,status,decided_at)
values(test.u(198),test.u(2),test.u(4),test.u(174),'delete',test.u(10),'expired approval',test.u(15),'approved',now()-interval '8 days');

\connect - api_parent
begin;
select test.check_test('parent connection has a real login and configured timeout',
  session_user='api_parent' and current_setting('statement_timeout')='10s');
select set_config('app.user_id',test.u(18)::text,true);
select test.check_test('B1 raw identity setting grants no parent rows',
  app.current_user() is null and not exists (select from parent_students));
select test.reject('B1 a public session ID alone is insufficient','28000',$q$
  select app.begin_request(test.u(2018),test.u(2018)::text)$q$);
select test.reject('B1 parent plane rejects staff credentials','28000',$q$
  select app.begin_request(test.u(2010),repeat('10',32))$q$);
select test.reject('B1 invalid bearer does not authenticate','28000',$q$
  select app.begin_request(test.u(2018),repeat('a',64))$q$);
select app.begin_request(test.u(2018),repeat('18',32));
select current_setting('app.request_context') as context, current_setting('app.request_mac') as mac \gset
-- A disposable GUC cannot unlock the transaction for a different bearer.
select set_config('app.request_context','',true),set_config('app.request_mac','',true);
reset all;
select test.reject('R1 blanking the context and resetting settings cannot switch accounts','28000',$q$
  select app.begin_request(test.u(2019),repeat('19',32))$q$);
select app.begin_request(test.u(2018),repeat('18',32));
select test.reject('R2 text logical WAL emission is blocked without table access','42501',$q$
  select pg_logical_emit_message(true,'fixture','fixture'::text,true)$q$);
select test.reject('R2 bytea logical WAL emission is blocked without table access','42501',$q$
  select pg_logical_emit_message(true,'fixture',decode('01','hex'),true)$q$);
select test.check_test('B2 parent has no usable decryption function or health key setting',
  not has_function_privilege(current_user,'app.justification_health_ciphertext(uuid,uuid,uuid)','execute')
  and current_setting('app.enc_key',true) is null);
select test.check_test('Hardening parent has no temp, sleep, advisory or pgcrypto access',
  not has_database_privilege(current_user,current_database(),'temporary')
  and not has_function_privilege(current_user,'pg_catalog.pg_sleep(double precision)','execute')
  and not has_function_privilege(current_user,'public.pgp_pub_decrypt(bytea,bytea)','execute')
  and not exists (select from pg_proc p where p.pronamespace='pg_catalog'::regnamespace
    and (p.proname like 'pg_advisory_%' or p.proname like 'pg_try_advisory_%')
    and has_function_privilege(current_user,p.oid,'execute')));
commit;
begin;
savepoint before_auth;
select app.begin_request(test.u(2018),repeat('18',32));
rollback to before_auth;
select test.reject('R1 rolling back authentication to a savepoint cannot switch accounts','28000',$q$
  select app.begin_request(test.u(2019),repeat('19',32))$q$);
select app.begin_request(test.u(2018),repeat('18',32));
select test.check_test('R1 the original account may reauthenticate after a savepoint rollback',
  app.current_user()=test.u(18));
commit;
\connect - api_parent
begin;
select set_config('app.request_context',:'context',true),set_config('app.request_mac',:'mac',true);
select test.check_test('B1 a signed context is invalid on another transaction and connection',
  app.current_user() is null and not exists (select from parent_students));
commit;

\connect - api_staff
begin;
select test.reject('B1 revoked device is rejected at begin_request','28000',$q$
  select app.begin_request(test.u(2040),repeat('40',32))$q$);
select test.reject('B1 revoked session is rejected','28000',$q$
  select app.begin_request(test.u(2041),repeat('41',32))$q$);
select test.reject('B1 expired session is rejected','28000',$q$
  select app.begin_request(test.u(2042),repeat('42',32))$q$);
select app.begin_request(test.u(2010),repeat('10',32));
select set_config('app.user_id',test.u(15)::text,true),
  set_config('app.session_id',test.u(2015)::text,true),set_config('app.device_id',test.u(1015)::text,true),
  set_config('app.op_id',test.u(96)::text,true);
select test.check_test('B1 staff privileges follow the verified account',
  app.current_user()=test.u(10) and not exists (select from audit_log));
select test.check_test('B1 API staff cannot read session token hashes',
  not has_column_privilege(current_user,'sessions','token_hash','select'));
select test.check_test('M3 no unrelated class absences',
  not exists (select from absences where id=test.u(175)));
select test.check_test('M3 no unrelated exam subjects',
  (select count(*)=1 and bool_and(subject_id=test.u(50)) from exam_results));
select test.check_test('M3 no expired pupil enrollment or private identifiers',
  not exists (select from students where id=test.u(142))
  and not exists (select from student_identifiers)
  and not exists (select from student_private));
select test.check_test('M3 phone numbers require the own-profile accessor',
  not has_column_privilege(current_user,'users','phone','select')
  and not exists (select from users where id=test.u(18)));
select test.check_test('M3 other class minutes are hidden',not exists (select from minutes));
select test.check_test('Group teacher does not read other-group grades',
  not exists (select from grades where id=test.u(181)));
select test.reject('Group teacher cannot enter grades for a pupil outside the group','42501',$q$
  insert into grades(school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
  values(test.u(2),test.u(4),test.u(143),test.u(30),test.u(53),test.u(10),5,'oral',test.day('2026-09-03'))$q$);
select test.reject('Thread requires a guardian linked to the pupil','42501',$q$
  insert into message_threads(school_id,student_id,staff_user_id,parent_user_id)
  values(test.u(2),test.u(40),test.u(10),test.u(21))$q$);
insert into message_threads(school_id,student_id,staff_user_id,parent_user_id)
values(test.u(2),test.u(40),test.u(10),test.u(18));
select test.check_test('Staff can open a thread for their own pupil and guardian',
  exists(select from message_threads where staff_user_id=test.u(10)));
with changed as (update lessons set topic='Late edit' where id=test.u(171) returning 1)
select test.check_test('M5 elapsed edit window blocks the old lesson edit',count(*)=0) from changed;
select test.check_test('M5 elapsed edit window leaves the old lesson untouched',
  (select topic='Old lesson' from lessons where id=test.u(171)));
with changed as (update lessons set deleted_at=now(),deleted_by=test.u(10) where id=test.u(174) returning 1)
select test.check_test('M5 expired approval cannot authorize deletion',count(*)=0) from changed;
select test.reject('M5 deletion actor must match the verified teacher','23514',$q$
  update lessons set deleted_at=now(),deleted_by=test.u(15) where id=test.u(172)$q$);
update lessons set topic='Recent edit' where id=test.u(172);
select test.check_test('Teacher can edit within the online window',
  (select topic='Recent edit' from lessons where id=test.u(172)));
update grades set deleted_at=now(),deleted_by=test.u(10) where id=test.u(184);
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on,corrects_grade_id)
values(test.u(185),test.u(2),test.u(4),test.u(40),test.u(30),test.u(50),test.u(10),5,'oral',test.day('2026-09-03'),test.u(183));
select test.check_test('A deleted correction permits a replacement',
  (select value=5 and corrects_grade_id=test.u(183) from grades where id=test.u(185)));
update grades set deleted_at=now(),deleted_by=test.u(10) where id=test.u(183);
update grades set deleted_at=now(),deleted_by=test.u(10) where id=test.u(185);
select test.check_test('A correction can be soft-deleted after its original',
  (select deleted_at is not null and deleted_by=test.u(10) from grades where id=test.u(185)));
select test.reject('M4 a proposal must be attributed to the assigned teacher who submits it','42501',$q$
  insert into final_grades(school_id,student_id,class_id,subject_id,term,proposed_value,proposed_by)
  values(test.u(2),test.u(40),test.u(30),test.u(50),'2',5,test.u(22))$q$);
insert into final_grades(id,school_id,student_id,class_id,subject_id,term,proposed_value,proposed_by)
values(test.u(191),test.u(2),test.u(40),test.u(30),test.u(50),'2',5,test.u(10));
insert into change_requests(id,school_id,school_year_id,lesson_id,action,requested_by,reason) values
  (test.u(192),test.u(2),test.u(4),test.u(171),'correct',test.u(10),'Correct topic'),
  (test.u(193),test.u(2),test.u(4),test.u(174),'delete',test.u(10),'Delete mistaken lesson');
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2014),repeat('14',32));
select test.reject('M6 coordinator cannot create their own class teacher role','42501',$q$
  insert into memberships(school_id,user_id,role) values(test.u(2),test.u(14),'class_teacher')$q$);
select test.reject('M6 coordinator cannot assign their own teaching subject','42501',$q$
  insert into teaching_assignments(school_id,class_id,subject_id,teacher_id)
  values(test.u(2),test.u(30),test.u(51),test.u(14))$q$);
select test.reject('M6 coordinator cannot set themselves as class teacher','23514',$q$
  update classes set class_teacher_id=test.u(14) where id=test.u(110)$q$);
update classes set class_teacher_id=test.u(11) where id=test.u(110);
select test.reject('Class deletion preserves permanent minutes','23503',$q$
  select app.delete_staff_record('classes',test.u(113))$q$);
update change_requests set status='forwarded' where id=test.u(192);
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2015),repeat('15',32));
select test.reject('M6 director cannot assign their own teaching subject','42501',$q$
  insert into teaching_assignments(school_id,class_id,subject_id,teacher_id)
  values(test.u(2),test.u(30),test.u(51),test.u(15))$q$);
insert into change_requests(id,school_id,school_year_id,lesson_id,action,requested_by,reason)
values(test.u(194),test.u(2),test.u(4),test.u(174),'correct',test.u(15),'Own request');
with changed as (update change_requests set status='approved',approver_id=test.u(15)
  where id=test.u(194) returning 1)
select test.check_test('M5 director cannot approve own request',count(*)=0) from changed;
update change_requests set status='approved',approver_id=test.u(15) where id in (test.u(192),test.u(193));
select test.check_test('M7 director cannot read message body or private note via audit',
  exists (select from audit_log where table_name='messages' and payload is null)
  and not exists (select from audit_log where payload::text like '%Private test note%')
  and app.class_teacher_notes(test.u(2),test.u(140)) is null);
select test.check_test('M6 class teacher reassignment alerts the director',
  exists (select from notifications where kind='class_teacher_changed' and payload->>'class_id'=test.u(110)::text));
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2010),repeat('10',32));
select test.reject('M5 correction approval cannot be used for deletion','42501',$q$
  update lessons set deleted_at=now(),deleted_by=test.u(10) where id=test.u(171)$q$);
select test.reject('M5 lesson date cannot be moved using a correction approval','23514',$q$
  update lessons set lesson_date=test.day('2026-09-04') where id=test.u(171)$q$);
update lessons set topic='Approved correction' where id=test.u(171);
select test.check_test('M5 successful correction consumes its approval',
  (select status='applied' from change_requests where id=test.u(192)));
with changed as (update lessons set topic='Repeated edit' where id=test.u(171) returning 1)
select test.check_test('M5 consumed approval cannot be reused',count(*)=0) from changed;
select test.reject('M5 a deletion approval cannot change the lesson topic','42501',$q$
  update lessons set topic='Unapproved edit' where id=test.u(174)$q$);
update lessons set deleted_at=now(),deleted_by=test.u(10) where id=test.u(174);
select test.check_test('M5 approved soft-delete records the verified actor',
  (select deleted_at is not null and deleted_by=test.u(10) from lessons where id=test.u(174)));
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2011),repeat('11',32));
select test.reject('M6 an existing class teacher cannot assign themselves another class','42501',$q$
  update classes set class_teacher_id=test.u(11) where id=test.u(113)$q$);
select test.reject('M4 council cannot start closed','23514',$q$
  insert into class_council_sessions(school_id,class_id,term,held_on,status,closed_by,closed_at)
  values(test.u(2),test.u(30),'2',test.day('2027-06-01'),'closed',test.u(11),now())$q$);
select test.reject('M4 council cannot finalize without a proposal','23514',$q$
  select app.close_council(test.u(190),jsonb_build_array(jsonb_build_object('proposal_id',test.u(199),'value',4)))$q$);
select app.close_council(test.u(190),
  jsonb_build_array(jsonb_build_object('proposal_id',test.u(191),'value',5)));
select test.check_test('M4 council marks authorized proposal final',
  (select final_value=5 and confirmed_by=test.u(11) from final_grades where id=test.u(191)));
select test.reject('M4 staff cannot directly edit a final','42501',$q$
  update final_grades set final_value=2 where id=test.u(191)$q$);
with changed as (update class_council_sessions set minutes='Rewritten' where id=test.u(190) returning 1)
select test.check_test('M4 closed council minutes cannot be rewritten',count(*)=0) from changed;
update justification_requests set status='approved' where id=:'request_id';
select test.check_test('Approving a justification updates the absence',
  (select status='justified' and decided_by=test.u(11) from absences where id=test.u(71)));
with changed as (update absences set status='unjustified' where id=test.u(71) returning 1)
select test.check_test('Already-decided absence cannot be flipped',count(*)=0) from changed;
with changed as (update justification_requests set status='rejected' where id=:'request_id' returning 1)
select test.check_test('Already-decided justification cannot be flipped',count(*)=0) from changed;
update absences set status='unjustified' where id=test.u(176);
select test.check_test('Class teacher can decide an unresolved absence',
  (select status='unjustified' and decided_by=test.u(11) from absences where id=test.u(176)));
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2020),repeat('20',32));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(182),test.u(3),test.u(4),test.u(141),test.u(111),test.u(52),test.u(20),5,'oral',test.day('2026-09-03'));
select test.check_test('M8 first-year secondary class accepts numeric grades',
  (select value=5 and descriptive is null from grades where id=test.u(182)));
commit;

\connect - postgres
update students set user_id=test.u(19) where id=test.u(140);
insert into students(id,school_id,first_name,last_name) values(test.u(2630),test.u(2),'Pupil','Absence');
insert into enrollments(school_id,student_id,class_id,enrolled_on)
values(test.u(2),test.u(2630),test.u(110),test.day('2026-09-01'));
insert into absences(id,school_id,school_year_id,lesson_id,student_id)
values(test.u(2631),test.u(2),test.u(4),test.u(170),test.u(2630));
insert into guardians(school_id,student_id,user_id,invite_email,accepted_at)
values(test.u(2),test.u(140),test.u(18),'transfer@example.invalid',now());
insert into guardians(school_id,student_id,invite_email)
values(test.u(2),test.u(140),'pending@example.invalid');
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(2620),test.u(2),test.u(4),test.u(140),test.u(110),test.u(50),test.u(10),4,'oral',test.day('2026-09-04'));

\connect - api_staff
begin;
select app.begin_request(test.u(2013),repeat('13',32));
select test.check_test('Secretary cannot update or delete recorded exam results',
  not has_table_privilege(current_user,'exam_results','update')
  and not has_table_privilege(current_user,'exam_results','delete'));
select test.reject('Registrar cannot supply a document serial number','42501',$q$
  insert into document_serials(school_id,school_year_id,form_type,serial_no)
  overriding system value values(test.u(2),test.u(4),'report_card',99999)$q$);
insert into document_serials(id,school_id,school_year_id,form_type) values
  (test.u(210),test.u(2),test.u(4),'report_card'),(test.u(211),test.u(2),test.u(4),'report_card'),
  (test.u(212),test.u(2),test.u(4),'attestation');
insert into public_documents(id,school_id,document_serial_id,student_id)
values(test.u(213),test.u(2),test.u(210),test.u(40));
select test.check_test('Document is issued by the verified actor with a server date',
  (select issued_by=test.u(13) and issued_at>=transaction_timestamp() from public_documents where id=test.u(213)));
select test.reject('Replacement document must match the prior form','23514',$q$
  insert into public_documents(school_id,document_serial_id,student_id,cancels_id)
  values(test.u(2),test.u(212),test.u(40),test.u(213))$q$);
select test.reject('Replacement document must match the prior pupil','23514',$q$
  insert into public_documents(school_id,document_serial_id,student_id,cancels_id)
  values(test.u(2),test.u(211),test.u(143),test.u(213))$q$);
insert into public_documents(id,school_id,document_serial_id,student_id,cancels_id)
values(test.u(214),test.u(2),test.u(211),test.u(40),test.u(213));
select test.reject('Cancelled document cannot be reissued','23514',$q$
  update public_documents set status='issued' where id=test.u(213)$q$);
select app.propose_student_transfer(test.u(140),test.u(111),current_date) as transfer_id \gset
select app.propose_student_transfer(test.u(140),test.u(111),current_date) as withdrawal \gset
select app.propose_student_transfer(test.u(140),test.u(111),current_date) as rejection \gset
select app.propose_student_transfer(test.u(140),test.u(111),current_date) as expired_transfer \gset
select app.propose_student_transfer(test.u(140),test.u(111),test.day('2026-09-04')) as grade_conflict \gset
select app.propose_student_transfer(test.u(2630),test.u(111),test.day('2026-09-02')) as absence_conflict \gset
select test.reject('R3 source cannot reject as the destination','42501',format(
  'select app.close_student_transfer(%L,%L)',:'rejection','rejected'));
select app.close_student_transfer(:'withdrawal','withdrawn');
select test.check_test('R3 source withdrawal records the actor and action',
  (select closed_action='withdrawn' and closed_by=test.u(13) from student_transfers where id=:'withdrawal'));
select test.check_test('Transfer proposal preserves the source school and its enrollment',
  exists(select from students where id=test.u(140) and school_id=test.u(2)));
select test.reject('Transfer proposal cannot be accepted by the source registrar','42501',format(
  'select app.accept_student_transfer(%L)',:'transfer_id'));
commit;

\connect - postgres
update student_transfers set created_at=now()-interval '720 hours' where id=:'expired_transfer';
\connect - api_staff
begin;
select app.begin_request(test.u(2020),repeat('20',32));
select test.check_test('R3 destination teacher cannot see pending intake details',
  not exists(select from app.pending_student_transfer(:'transfer_id')));
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2024),repeat('24',32));
select test.check_test('Transfer hides the pupil from the destination before acceptance',
  not exists(select from students where id=test.u(140)));
select test.reject('Transfer cannot be bypassed with a direct destination enrollment','42501',$q$
  insert into enrollments(school_id,student_id,class_id,enrolled_on)
  values(test.u(3),test.u(140),test.u(111),current_date)$q$);
select test.check_test('R3 destination registrar sees the pending pupil name and source class only through the accessor',
  (select first_name='Pupil' and last_name='Other' and source_class_label='A-IV Other' and source_grade_level=4
    from app.pending_student_transfer(:'transfer_id'))
  and not exists(select from guardians where student_id=test.u(140)));
select test.reject('R3 destination cannot withdraw as the source','42501',format(
  'select app.close_student_transfer(%L,%L)',:'rejection','withdrawn'));
select app.close_student_transfer(:'rejection','rejected');
select test.check_test('R3 rejection records the receiving registrar',
  (select closed_action='rejected' and closed_by=test.u(24) from student_transfers where id=:'rejection'));
select test.reject('R3 withdrawal prevents acceptance','23514',format(
  'select app.accept_student_transfer(%L)',:'withdrawal'));
select test.reject('R3 rejection prevents acceptance','23514',format(
  'select app.accept_student_transfer(%L)',:'rejection'));
select test.reject('R3 proposal expires after 30 days','23514',format(
  'select app.accept_student_transfer(%L)',:'expired_transfer'));
select test.check_test('R3 closed and expired proposals stop exposing name and class',
  not exists(select from app.pending_student_transfer(:'withdrawal'))
  and not exists(select from app.pending_student_transfer(:'rejection'))
  and not exists(select from app.pending_student_transfer(:'expired_transfer')));
select test.reject('R3 a source grade on the transfer date prevents acceptance','23514',format(
  'select app.accept_student_transfer(%L)',:'grade_conflict'));
select test.reject('R3 a source absence on the transfer date prevents acceptance','23514',format(
  'select app.accept_student_transfer(%L)',:'absence_conflict'));
select app.accept_student_transfer(:'transfer_id');
select test.check_test('R3 an accepted proposal no longer exposes pending intake details',
  not exists(select from app.pending_student_transfer(:'transfer_id')));
select test.check_test('R3 destination can invite the same address as an unaccepted source invitation',
  app.issue_guardian_invite(test.u(3),test.u(140),'pending@example.invalid','parent',
    sha256(convert_to(repeat('c',64),'UTF8'))) is not null);
select test.reject('Accepted transfer cannot be applied twice','23514',format(
  'select app.accept_student_transfer(%L)',:'transfer_id'));
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2013),repeat('13',32));
select test.check_test('Transfer removes former school registrar access to live pupil profile',
  not exists(select from students where id=test.u(140)));
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2024),repeat('24',32));
insert into student_private(school_id,student_id,address) values(test.u(3),test.u(140),'TEST-NEW-ADDRESS');
select test.check_test('Transfer allows a receiving-school private record and protects the old record',
  (select count(*)=1 and bool_and(address='TEST-NEW-ADDRESS') from student_private where student_id=test.u(140)));
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2020),repeat('20',32));
insert into grades(id,school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
values(test.u(2621),test.u(3),test.u(4),test.u(140),test.u(111),test.u(52),test.u(20),5,'oral',current_date);
commit;

\connect - api_parent
begin;
select app.begin_request(test.u(2018),repeat('18',32));
select test.check_test('R3 transferred guardian reads old history, new grades and new notifications',
  (select count(*)=2 from parent_grades where student_id=test.u(140) and id in (test.u(2620),test.u(2621)))
  and exists(select from parent_notifications where school_id=test.u(3) and student_id=test.u(140)
    and kind='grade'));
commit;

\connect - api_parent
begin;
select app.begin_request(test.u(2019),repeat('19',32));
select test.check_test('R3 transferred pupil login reads grades from both schools',
  (select count(*)=2 from parent_grades where student_id=test.u(140) and id in (test.u(2620),test.u(2621))));
commit;

\connect - postgres
select test.reject('R3 source register cannot add a dated grade after the enrollment was closed','23514',$q$
  insert into grades(school_id,school_year_id,student_id,class_id,subject_id,teacher_id,value,kind,graded_on)
  values(test.u(2),test.u(4),test.u(140),test.u(110),test.u(50),test.u(10),4,'oral',current_date)$q$);
insert into memberships(school_id,user_id,role) values(test.u(3),test.u(10),'director');
insert into regions(id,name) values(test.u(2610),'Inspection test region');
insert into schools(id,region_id,name) values(test.u(2611),test.u(2610),'Inspection test school');
insert into classes(id,school_id,school_year_id,grade_level,label)
values(test.u(2612),test.u(2611),test.u(4),4,'Inspection test class');
insert into guardians(school_id,student_id,invite_email,invite_token_hash,invite_expires_at)
values(test.u(2),test.u(40),'expired@example.invalid',sha256(convert_to(repeat('e',64),'UTF8')),
  clock_timestamp()-interval '1 second');
\connect - api_staff
begin;
select app.begin_request(test.u(2013),repeat('13',32));
select app.issue_guardian_invite(test.u(2),test.u(40),'new@example.invalid','parent',
  sha256(convert_to(repeat('b',64),'UTF8'))) as invite_id \gset
select test.reject('Guardian token hashes are hidden from staff','42501',$q$
  select invite_token_hash from guardians$q$);
commit;

\connect - svc_auth
select test.reject('Guardian invite cannot accept an expired token','28000',$q$
  select app.accept_guardian_invite(repeat('e',64),test.u(2021),repeat('21',32),'expired@example.invalid')$q$);
select test.reject('Guardian invite requires the authenticated parent session bearer','28000',$q$
  select app.accept_guardian_invite(repeat('b',64),test.u(2021),repeat('00',32),'new@example.invalid')$q$);
select test.reject('Guardian invite requires the verified recipient email','28000',$q$
  select app.accept_guardian_invite(repeat('b',64),test.u(2021),repeat('21',32),'other@example.invalid')$q$);
select test.check_test('Guardian invite creates an association through the auth login',
  app.accept_guardian_invite(repeat('b',64),test.u(2021),repeat('21',32),' NEW@EXAMPLE.INVALID ')=:'invite_id'::uuid);
select test.reject('Guardian invite redemption is single-use','28000',$q$
  select app.accept_guardian_invite(repeat('b',64),test.u(2021),repeat('21',32),' NEW@EXAMPLE.INVALID ')$q$);
select test.reject('Guardian acceptance cannot use a direct auth table update','42501',$q$
  update guardians set accepted_at=now()$q$);
select test.reject('m3 auth cannot un-revoke a session','23514',$q$
  update sessions set revoked_at=null where id=test.u(2041)$q$);
select test.reject('m3 auth cannot un-revoke a device','23514',$q$
  update devices set revoked_at=null where id=test.u(1040)$q$);
select test.reject('m3 staff session duration is capped at eight hours','23514',$q$
  insert into sessions(user_id,device_id,plane,token_hash,expires_at)
  values(test.u(10),test.u(1010),'staff',sha256(convert_to(repeat('f',64),'UTF8')),now()+interval '8 hours 1 second')$q$);
select test.reject('m3 parent session duration is capped at thirty days','23514',$q$
  insert into sessions(user_id,device_id,plane,token_hash,expires_at)
  values(test.u(21),test.u(1021),'parent',sha256(convert_to(repeat('f',64),'UTF8')),now()+interval '30 days 1 second')$q$);
select test.reject('m3 auth cannot backdate or forward-date session creation','42501',$q$
  insert into sessions(user_id,device_id,plane,token_hash,expires_at,created_at)
  values(test.u(10),test.u(1010),'staff',sha256(convert_to(repeat('f',64),'UTF8')),'9999-01-01 01:00Z','9999-01-01 00:00Z')$q$);
select test.reject('Auth cannot enroll a credential without an account session','28000',$q$
  insert into totp_secrets(user_id,secret_ciphertext) values(test.u(10),decode('0316','hex'))$q$);
begin;
select app.begin_credential_request(test.u(2010),repeat('10',32),'staff');
select test.reject('Auth cannot attribute another account credential to this session','28000',$q$
  insert into totp_secrets(user_id,secret_ciphertext) values(test.u(11),decode('0316','hex'))$q$);
insert into devices(id,user_id,public_key) values(test.u(2622),test.u(10),decode('01','hex'));
update devices set revoked_at=clock_timestamp() where id=test.u(2622);
insert into webauthn_credentials(id,user_id,credential_id,public_key)
values(test.u(2601),test.u(10),decode('0116','hex'),decode('0216','hex'));
insert into totp_secrets(user_id,secret_ciphertext,enabled_at)
values(test.u(10),decode('0316','hex'),clock_timestamp());
update webauthn_credentials set revoked_at=clock_timestamp() where id=test.u(2601);
update totp_secrets set revoked_at=clock_timestamp() where user_id=test.u(10);
select test.reject('m3 passkey revocation is irreversible','23514',$q$
  update webauthn_credentials set revoked_at=null where id=test.u(2601)$q$);
select test.reject('m3 TOTP revocation is irreversible','23514',$q$
  update totp_secrets set revoked_at=null where user_id=test.u(10)$q$);
insert into totp_secrets(user_id,secret_ciphertext,enabled_at)
values(test.u(10),decode('0416','hex'),clock_timestamp());
select test.check_test('TOTP can be enrolled after revocation while retaining the old record',
  (select count(*)=2 and count(*) filter (where revoked_at is null)=1
   from totp_secrets where user_id=test.u(10)));
select test.reject('TOTP allows only one current enrollment','23505',$q$
  insert into totp_secrets(user_id,secret_ciphertext) values(test.u(10),decode('0516','hex'))$q$);
commit;

\connect - api_parent
begin;
select app.begin_request(test.u(2021),repeat('21',32));
select test.check_test('Guardian invite grants parent visibility through the membership and accepted link',
  exists(select from parent_students where id=test.u(40)));
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2010),repeat('10',32));
update users set first_name='Renamed' where id=test.u(10);
commit;

\connect - api_staff
begin;
select app.begin_request(test.u(2016),repeat('16',32));
insert into inspection_remarks(id,school_id,class_id,body)
values(test.u(2602),test.u(2),test.u(114),'Scoped inspection');
select test.check_test('m7 region can add a remark attributed to the authenticated inspector',
  (select author_id=test.u(16) from inspection_remarks where id=test.u(2602)));
select test.reject('m7 region cannot add a remark to an out-of-region school','42501',$q$
  insert into inspection_remarks(school_id,class_id,body) values(test.u(2611),test.u(2612),'Wrong region')$q$);
select test.reject('m7 region cannot provide a forged author','42501',$q$
  insert into inspection_remarks(school_id,class_id,author_id,body)
  values(test.u(2),test.u(30),test.u(11),'Wrong author')$q$);
select test.reject('m7 region cannot update a remark','42501',$q$
  update inspection_remarks set body='Changed' where id=test.u(2602)$q$);
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2014),repeat('14',32));
select test.reject('m7 inspected school cannot delete a remark','42501',$q$
  delete from inspection_remarks where id=test.u(2602)$q$);
select test.reject('m7 class deletion cannot cascade into an inspection remark','23503',$q$
  select app.delete_staff_record('classes',test.u(114))$q$);
insert into class_groups(id,school_id,class_id,name) values(test.u(2603),test.u(2),test.u(30),'Delete fixture');
select test.check_test('N1 definer deletion can remove a permitted catalog row',
  app.delete_staff_record('class_groups',test.u(2603)));
commit;

\connect - svc_sync
begin;
select test.reject('N3 a revoked staff session cannot ingest','28000',$q$
  select app.ingest_sync_envelope(test.u(2),test.u(4),test.u(220),test.u(1010),1,
    decode('01','hex'),'{}',now(),test.u(2041),repeat('41',32))$q$);
select test.reject('Sync rejects revoked devices','28000',$q$
  select app.ingest_sync_envelope(test.u(2),test.u(4),test.u(220),test.u(1040),1,
    decode('01','hex'),'{}',now(),test.u(2040),repeat('40',32))$q$);
select test.check_test('B3 stale device times fall back to server receipt time',
  (select effective_at=received_at from app.ingest_sync_envelope(test.u(2),test.u(4),test.u(221),test.u(1041),1,
    decode('01','hex'),'{}',now()-interval '89 days',test.u(2043),repeat('43',32))));
select app.begin_sync_operation(test.u(4),test.u(221),test.u(2043),repeat('43',32));
set local role api_staff;
select test.reject('N3 valid sync credentials cannot write to a second school','42501',$q$
  update schools set name='Out of envelope scope' where id=test.u(3)$q$);
with changed as (update grades set deleted_at=now(),deleted_by=test.u(10) where id=test.u(180) returning 1)
select test.check_test('B3 stale device cannot extend grade deletion window',count(*)=0) from changed;
reset role;
select app.finish_sync_operation(test.u(4),test.u(221),'rejected','Edit window elapsed');
commit;

\connect - svc_auth
select test.check_test('M9 auth is a real login and can write sessions but cannot ingest or render jobs',
  session_user='svc_auth' and has_any_column_privilege(current_user,'sessions','insert')
  and not has_function_privilege(current_user,'app.ingest_sync_envelope(uuid,uuid,uuid,uuid,bigint,bytea,jsonb,timestamptz,uuid,text)','execute')
  and not has_column_privilege(current_user,'jisp_exports','status','update'));
insert into login_events(user_id,method,status) values(test.u(10),'passkey','success');
\connect - svc_jobs
select test.check_test('M9 jobs cannot issue auth credentials, mutate sync state or read audit bodies',
  session_user='svc_jobs' and not has_any_column_privilege(current_user,'sessions','insert')
  and not has_table_privilege(current_user,'webauthn_credentials','insert')
  and not has_table_privilege(current_user,'totp_secrets','insert')
  and not has_table_privilege(current_user,'audit_log','select')
  and not has_function_privilege(current_user,'app.begin_sync_operation(uuid,uuid,uuid,text)','execute')
  and has_table_privilege(current_user,'app.audit_tips','select'));
select test.check_test('N3 jobs can re-check the versioned message digest, signature and device key',
  (select signed_digest=sha256(convert_to(jsonb_build_array(1,test.u(2),test.u(4),test.u(96),test.u(95),1,
    extract(epoch from '2026-09-02T10:00:00Z'::timestamptz),'{"type":"lesson"}'::jsonb)::text,'UTF8'))
    and signature=decode('01','hex') and public_key=decode('01','hex')
    from app.sync_signature_material(test.u(4),test.u(96))));
\connect - svc_sync
select test.check_test('M9 sync cannot issue sessions or change notified status',
  session_user='svc_sync' and not has_any_column_privilege(current_user,'sessions','insert')
  and not has_column_privilege(current_user,'notifications','emailed_at','update'));

\connect - postgres
begin;
select test.check_test('Guardian invite use is audited with the future guardian and verified session',
  (select user_id=test.u(21) and accepted_at is not null and invite_token_hash is null
    from guardians where id=:'invite_id')
  and exists(select from audit_log where table_name='guardians' and row_id=:'invite_id'
    and action='update' and actor_id=test.u(21) and session_id=test.u(2021)
    and payload::text not like '%invite_token_hash%'));
select test.check_test('m2 device, passkey, TOTP and rename events are chained to the affected user',
  (select count(distinct table_name)=4 and bool_and(school_id is null and school_year_id is null)
   from audit_log where stream_kind='user' and stream_id=test.u(10)
     and table_name in ('users','devices','webauthn_credentials','totp_secrets'))
  and not exists(select from audit_log where stream_kind='user' and
    (payload::text like '%secret_ciphertext%' or payload::text like '%credential_id%')));
select test.check_test('Credential enrollments and revocations record the actor and live session',
  (select count(*)=7 and bool_and(actor_id=test.u(10) and session_id=test.u(2010))
   from audit_log where stream_kind='user' and stream_id=test.u(10)
     and ((table_name='devices' and row_id=test.u(2622))
       or table_name in ('webauthn_credentials','totp_secrets'))));
select test.check_test('Health confirmation is audited with the confirming director and session',
  exists(select from audit_log where table_name='class_health_confirmations' and action='insert'
    and row_id=test.u(30) and actor_id=test.u(15) and session_id=test.u(2015)));
select test.check_test('All runtime logins have explicit transaction timeout defaults',
  (select count(*)=5 from pg_db_role_setting d join pg_roles r on r.oid=d.setrole
   where r.rolname in ('api_staff','api_parent','svc_auth','svc_sync','svc_jobs')
     and format('transaction_timeout=%s',case r.rolname when 'svc_jobs' then '120s'
       when 'svc_sync' then '60s' else '45s' end)=any(d.setconfig)));
select test.check_test('m4 runtime logins lack every large object function and have a fixed temp limit',
  not exists (select from pg_proc p cross join
    (values ('api_staff'),('api_parent'),('svc_auth'),('svc_sync'),('svc_jobs')) r(login)
    where p.pronamespace='pg_catalog'::regnamespace
      and (left(p.proname,3)='lo_' or p.proname in ('loread','lowrite'))
      and has_function_privilege(r.login,p.oid,'execute'))
  and not has_function_privilege('migrator','lo_import(text)','execute')
  and not has_function_privilege('migrator','lo_export(oid,text)','execute')
  and (select count(*)=5 from pg_db_role_setting d join pg_roles r on r.oid=d.setrole
    where r.rolname in ('api_staff','api_parent','svc_auth','svc_sync','svc_jobs')
      and 'temp_file_limit=64MB'=any(d.setconfig)));
select test.check_test('m6 message audit uses private HMAC instead of an unkeyed digest',
  exists (select from audit_log a join messages m on m.id=a.row_id cross join app.audit_message_key k
    cross join lateral (select convert_to(jsonb_build_array(null,to_jsonb(m))::text,'UTF8') bytes) data
    where a.table_name='messages' and m.body='Parent message' and a.payload is null
      and a.payload_hash=hmac(data.bytes,k.key,'sha256') and a.payload_hash<>sha256(data.bytes)));
select test.check_test('B1 audit identifies verified staff session and device despite raw settings',
  exists (select from audit_log where table_name='lessons' and row_id=test.u(172)
    and actor_id=test.u(10) and session_id=test.u(2010) and device_id=test.u(1010) and operation_id is null));
select test.check_test('R2 both WAL message overloads are denied to all runtime logins',
  (select count(*)=2 from pg_proc where pronamespace='pg_catalog'::regnamespace and proname='pg_logical_emit_message')
  and not exists (
    select from pg_proc p cross join (values ('api_staff'),('api_parent'),('svc_auth'),('svc_sync'),('svc_jobs')) r(login)
    where p.pronamespace='pg_catalog'::regnamespace and p.proname='pg_logical_emit_message'
      and has_function_privilege(r.login,p.oid,'execute')));
select test.check_test('M1 advisory functions are private for all runtime logins',not exists (
  select from pg_proc p cross join (values ('api_staff'),('api_parent'),('svc_auth'),('svc_sync'),('svc_jobs')) r(login)
  where p.pronamespace='pg_catalog'::regnamespace
    and (p.proname like 'pg_advisory_%' or p.proname like 'pg_try_advisory_%')
    and has_function_privilege(r.login,p.oid,'execute')));
select test.check_test('Partition index counts stay below the reviewed hot-table counts',
  (select count(*)<12 from pg_index where indrelid='lessons_y00000000000000000000000000000004'::regclass)
  and (select count(*)<11 from pg_index where indrelid='grades_y00000000000000000000000000000004'::regclass));
select test.check_test('B5/M10 operational bookkeeping creates no chain entries',
  not exists (select from audit_log where table_name in ('device_state','sessions','sync_envelopes',
    'notifications','login_events')) and not exists (select from audit_log
    where table_name in ('users','devices','webauthn_credentials','totp_secrets') and stream_kind<>'user'));
select test.check_test('B4/M10 a grade has a single chained insert',
  (select count(*)=1 from audit_log where action='insert' and table_name='grades' and row_id=test.u(182)));
select test.check_test('B2 ciphertext records a per-school key version',
  exists (select from justification_requests where id=:'request_id' and key_id=test.u(2500)
    and school_id=test.u(2) and health_reason_ciphertext is not null));
update app.health_keys set active=false where school_id=test.u(2);
insert into app.health_keys(school_id,key_id,public_key)
values(test.u(2),test.u(2501),decode(:'test_rotated_public_key','hex'));
select test.check_test('B2 rotation preserves historical ciphertext references',
  exists (select from justification_requests j join app.health_keys k using (school_id,key_id)
    where j.id=:'request_id' and not k.active and k.key_id=test.u(2500)));
insert into lessons(id,school_id,school_year_id,assignment_id,class_id,teacher_id,lesson_date,period_no,topic)
values(test.u(173),test.u(2),test.u(4),test.u(60),test.u(30),test.u(10),test.day('2026-09-04'),2,'Rotation fixture');
insert into absences(id,school_id,school_year_id,lesson_id,student_id)
values(test.u(177),test.u(2),test.u(4),test.u(173),test.u(40));
commit;
\connect - api_parent
begin;
select app.begin_request(test.u(2018),repeat('18',32));
select test.reject('Health submission refuses a retired OpenPGP recipient','23514',format($q$
  insert into justification_requests(school_id,school_year_id,absence_id,key_id,health_reason_ciphertext)
  values(test.u(2),test.u(4),test.u(177),test.u(2500),decode(%L,'hex'))$q$,:'test_ciphertext'));
insert into justification_requests(school_id,school_year_id,absence_id,reason,key_id,health_reason_ciphertext)
values(test.u(2),test.u(4),test.u(177),'medical',test.u(2501),decode(:'test_rotated_ciphertext','hex'));
commit;
\connect - api_staff
begin;
select app.begin_request(test.u(2011),repeat('11',32));
select test.check_test('B2 new reasons use the active key after rotation',
  (select key_id=test.u(2501) from justification_requests where absence_id=test.u(177)));
select test.check_test('B2 the class teacher can fetch ciphertext for the rotated key',
  (select app.justification_health_ciphertext(school_year_id,id,key_id)
    =decode(:'test_rotated_ciphertext','hex') from justification_requests where absence_id=test.u(177)));
select test.check_test('B2 class teacher can fetch ciphertext for the retained key after rotation',
  app.justification_health_ciphertext(test.u(4),:'request_id',test.u(2500))
    =decode(:'test_ciphertext','hex'));
commit;
\connect - postgres
begin;
alter table audit_log add column future_column text not null default 'v2';
select test.check_test('B4 added audit column leaves historical verification intact',
  app.verify_audit_chain(test.u(2),test.u(4)));
update audit_log set payload=null where school_id=test.u(2) and row_id=test.u(172);
select test.check_test('B4 erasing payload preserves verification',
  exists (select from audit_log where row_id=test.u(172) and payload is null)
  and app.verify_audit_chain(test.u(2),test.u(4)));
savepoint bad_payload;
update audit_log set payload='{}' where table_name='grades' and row_id=test.u(182);
select not app.verify_audit_chain(test.u(3),test.u(4)) as payload_detected \gset
rollback to bad_payload;
select test.check_test('B4 verification detects payload changes before erasure',:'payload_detected'::boolean);
savepoint missing_tail;
delete from audit_log where id=(select max(id) from audit_log
  where stream_kind='staff' and school_id=test.u(2) and school_year_id=test.u(4));
select not app.verify_audit_chain(test.u(2),test.u(4)) as tail_detected \gset
rollback to missing_tail;
select test.check_test('B4 verification detects tail deletion',:'tail_detected'::boolean);
select test.publish_tips();
savepoint consistent_truncation;
with removed as (
  delete from audit_log where id=(select last_id from app.audit_heads
    where stream_kind='staff' and stream_id=test.u(2) and year_key=test.u(4))
  returning prev_hash
)
update app.audit_heads h set hash=removed.prev_hash,last_id=(
  select id from audit_log where stream_kind='staff' and stream_id=test.u(2)
    and school_year_id=test.u(4) and hash=removed.prev_hash)
from removed where h.stream_kind='staff' and h.stream_id=test.u(2) and h.year_key=test.u(4);
select not app.verify_audit_chain(test.u(2),test.u(4)) as anchored_truncation_detected \gset
delete from audit_anchors where stream_kind='staff' and stream_id=test.u(2) and school_year_id=test.u(4);
select not app.verify_audit_chain(test.u(2),test.u(4)) as unanchored_truncation_detected \gset
rollback to consistent_truncation;
select test.check_test('m1 a truncated tail and reset head fail with or without a published anchor',
  :'anchored_truncation_detected'::boolean and :'unanchored_truncation_detected'::boolean);

savepoint stale_anchor;
delete from audit_anchors where stream_kind='staff' and stream_id=test.u(2) and school_year_id=test.u(4);
insert into audit_anchors(school_id,school_year_id,stream_kind,stream_id,audit_id,hash,signature,
  signing_key_id,created_at,published_at,publication_uri)
select school_id,school_year_id,stream_kind,stream_id,audit_id,hash,decode('01','hex'),
  'test key',now()-interval '26 hours',now()-interval '25 hours','fixture:stale'
from app.audit_tips where stream_kind='staff' and stream_id=test.u(2) and school_year_id=test.u(4);
select not app.verify_audit_chain(test.u(2),test.u(4)) as stale_anchor_detected \gset
rollback to stale_anchor;
select test.check_test('m1 a matching published anchor older than 24 hours fails verification',
  :'stale_anchor_detected'::boolean);
savepoint bad_genesis;
update audit_log set prev_hash=decode(repeat('01',32),'hex') where id=(
  select min(id) from audit_log where stream_kind='staff' and school_id=test.u(2) and school_year_id=test.u(4));
select not app.verify_audit_chain(test.u(2),test.u(4)) as genesis_detected \gset
rollback to bad_genesis;
select test.check_test('B4 verification rejects an invalid genesis hash',:'genesis_detected'::boolean);
commit;
begin;

update audit_log set table_name='tampered' where id=(
  select min(id) from audit_log where school_id=test.u(2) and school_year_id=test.u(4)
) and school_year_id=test.u(4);
select test.check_test('audit chain detects tamper in a stored row',not app.verify_audit_chain(test.u(2),test.u(4)));
select test.check_test('tampering does not invalidate another school',app.verify_audit_chain(test.u(3),test.u(4)));

update school_years set is_current=false,locked_at=now() where id=test.u(4);
select test.reject('locked year prevents writes to old lesson partitions','25006',$q$
  update lessons set topic='Old year edit' where id=test.u(70)$q$);

select test.check_test('every table and attached partition has RLS', not exists (
  select from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('public','app') and c.relkind in ('r','p') and not c.relrowsecurity
));
select test.check_test('parent SELECT grants cover only security-barrier views', (
  select count(*)=9 and bool_and(c.relkind='v' and c.reloptions @> array['security_barrier=true'])
  from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('public','app') and c.relkind in ('r','p','v')
    and has_any_column_privilege('api_parent',c.oid,'select')
));
select test.check_test('every table and partition has both timestamptz tracking columns', not exists (
  select from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('public','app') and c.relkind in ('r','p')
    and (select count(*) from pg_attribute a where a.attrelid=c.oid and not a.attisdropped
      and a.attname in ('created_at','updated_at') and a.atttypid='timestamptz'::regtype)<>2
));
select test.check_test('every FK has indexed leading columns and an explicit delete action', not exists (
  select from pg_constraint f join pg_class c on c.oid=f.conrelid
  join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('public','app') and f.contype='f'
    and (f.confdeltype='a' or not exists (
      select from pg_index i where i.indrelid=f.conrelid and i.indisvalid and i.indpred is null
      and (i.indkey::smallint[])[0:cardinality(f.conkey)-1]=f.conkey
    ))
));
commit;
