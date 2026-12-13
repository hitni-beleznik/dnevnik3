-- Serbian school e-register, v2. Bootstrap on PostgreSQL 17 as a database administrator.
-- Provision credentials for the five runtime logins outside this file.
-- Authenticate each API transaction with app.begin_request and bound parameters.
begin;
create extension if not exists pgcrypto with schema public;
create extension if not exists btree_gist with schema public;
revoke create on schema public from public;
create role api_staff login;
create role api_parent login;
create role svc_auth login;
create role svc_sync login noinherit;
create role svc_jobs login;
grant api_staff to svc_sync with inherit false, set true;
alter role api_staff set log_parameter_max_length = 0;
alter role api_staff set log_parameter_max_length_on_error = 0;
alter role api_parent set log_parameter_max_length = 0;
alter role api_parent set log_parameter_max_length_on_error = 0;
alter role svc_auth set log_parameter_max_length = 0;
alter role svc_auth set log_parameter_max_length_on_error = 0;
alter role svc_sync set log_parameter_max_length = 0;
alter role svc_sync set log_parameter_max_length_on_error = 0;
alter role api_staff set statement_timeout = '15s';
alter role api_parent set statement_timeout = '10s';
alter role svc_auth set statement_timeout = '10s';
alter role svc_sync set statement_timeout = '30s';
alter role svc_jobs set statement_timeout = '60s';
alter role api_staff set transaction_timeout = '45s';
alter role api_parent set transaction_timeout = '45s';
alter role svc_auth set transaction_timeout = '45s';
alter role svc_sync set transaction_timeout = '60s';
alter role svc_jobs set transaction_timeout = '120s';
alter role api_staff set idle_in_transaction_session_timeout = '30s';
alter role api_parent set idle_in_transaction_session_timeout = '30s';
alter role svc_auth set idle_in_transaction_session_timeout = '30s';
alter role svc_sync set idle_in_transaction_session_timeout = '30s';
alter role svc_jobs set idle_in_transaction_session_timeout = '60s';
alter role api_staff set temp_file_limit = '64MB';
alter role api_parent set temp_file_limit = '64MB';
alter role svc_auth set temp_file_limit = '64MB';
alter role svc_sync set temp_file_limit = '64MB';
alter role svc_jobs set temp_file_limit = '64MB';
create role register_delete nologin;
grant api_staff to register_delete with inherit true, set false;
create role migrator nologin;
grant pg_read_all_stats to migrator;
grant usage, create on schema public to migrator;
create schema app authorization migrator;
grant usage on schema public, app to api_staff, api_parent, svc_auth, svc_sync, svc_jobs;

-- Backend-local state is available in read-only transactions and on a hot standby.
create function app.bind_request_actor(uuid) returns void
as '$libdir/request-identity','bind_request_actor' language c volatile strict;
create function app.request_generation() returns bigint
as '$libdir/request-identity','request_generation' language c stable;
revoke all on function app.bind_request_actor(uuid),app.request_generation() from public;
alter function app.bind_request_actor(uuid) owner to migrator;
alter function app.request_generation() owner to migrator;
do $$
declare
  fn regprocedure;
begin
  revoke execute on function pg_terminate_backend(integer,bigint),pg_cancel_backend(integer),
    pg_logical_emit_message(boolean,text,text,boolean),pg_logical_emit_message(boolean,text,bytea,boolean) from public;
  execute format('revoke temporary on database %I from public',current_database());
  for fn in
    select p.oid::regprocedure from pg_proc p
    where (p.pronamespace='pg_catalog'::regnamespace and
      (p.proname like 'pg_advisory_%' or p.proname like 'pg_try_advisory_%' or p.proname like 'pg_sleep%'))
      or exists (
        select from pg_depend d join pg_extension e on e.oid=d.refobjid
        where d.classid='pg_proc'::regclass and d.objid=p.oid and d.refclassid='pg_extension'::regclass
          and d.deptype='e' and e.extname='pgcrypto')
  loop
    execute format('revoke execute on function %s from public',fn);
    execute format('grant execute on function %s to migrator',fn);
  end loop;
  for fn in
    select p.oid::regprocedure from pg_proc p
    where p.pronamespace='pg_catalog'::regnamespace
      and (left(p.proname,3)='lo_' or p.proname in ('loread','lowrite'))
  loop
    execute format('revoke execute on function %s from public',fn);
  end loop;
end $$;
set local role migrator;
set local search_path = public, pg_catalog;
alter default privileges revoke execute on functions from public;

create type member_role   as enum ('coordinator','director','pedagogue','teacher','class_teacher','secretary','region','ministry','guardian','student');
create type school_level  as enum ('primary','secondary','other');
create type shift_kind    as enum ('morning','afternoon');
create type grade_kind    as enum ('oral','written','test','homework','activity','other');
create type absence_status as enum ('unresolved','justified','unjustified');
create type term_no       as enum ('1','2');
create type minutes_kind  as enum ('class_council','parent_meeting','project');
create type activity_kind as enum ('praise','remark','note');          -- original has 3 kinds; names are a guess

create type form_kind as enum ('report_card','certificate','diploma','attestation');
create type council_status as enum ('open','closed');

create table regions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  name text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table programs (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  level school_level not null,
  code text not null unique,
  name text not null,
  duration smallint not null check (duration between 1 and 8),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table schools (
  id uuid primary key default pg_catalog.gen_random_uuid() check (id <> '00000000-0000-0000-0000-000000000000'),
  region_id uuid not null references regions(id) on delete restrict,
  name text not null,
  level school_level not null default 'primary',
  city text,
  timezone text not null default 'Europe/Belgrade',
  edit_window_minutes int not null default 30 check (edit_window_minutes between 0 and 1440),
  corrected_grade_counts boolean not null default true,  -- original: old and corrected grade both count in the average
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table users (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  first_name text not null,
  last_name text not null,
  phone text,
  locale text not null default 'sr-Cyrl' check (locale in ('sr-Cyrl','sr-Latn','en')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table memberships (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  region_id uuid references regions(id) on delete cascade,
  school_id uuid references schools(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role member_role not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique nulls not distinct (school_id, region_id, user_id, role),
  check (case role
    when 'ministry' then school_id is null and region_id is null
    when 'region' then school_id is null and region_id is not null
    else school_id is not null and region_id is null
  end)
);

create table school_years (
  id uuid primary key default pg_catalog.gen_random_uuid() check (id<>'00000000-0000-0000-0000-000000000000'),
  label text not null,                       -- '2026/27'
  starts_on date not null,
  term2_starts_on date not null,
  ends_on date not null,
  is_current boolean not null default false,
  locked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (label),
  check (not is_current or locked_at is null),
  check (starts_on < term2_starts_on and term2_starts_on < ends_on),
  exclude using gist ((daterange(starts_on,ends_on,'[]')) with &&)
);

create table subjects (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  name text not null,
  short_name text not null,
  graded_numerically boolean not null default true,  -- false: descriptive grades (grade 1, electives)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_id, name)
);

create table classes (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  school_year_id uuid not null references school_years(id) on delete restrict,
  grade_level smallint not null check (grade_level between 1 and 8),
  label text not null,                       -- 'IV-3'
  program_id uuid references programs(id) on delete restrict,
  shift shift_kind,
  class_teacher_id uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_id, school_year_id, label),
  unique (school_id, school_year_id, id)
);

-- Only the director confirmation function can grant access for the current assignment.
create table app.class_health_confirmations (
  class_id uuid primary key references classes(id) on delete cascade,
  school_id uuid not null references schools(id) on delete restrict,
  school_year_id uuid not null references school_years(id) on delete restrict,
  teacher_id uuid not null references users(id) on delete restrict,
  confirmed_by uuid not null references users(id) on delete restrict,
  confirmed_at timestamptz not null default clock_timestamp(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table students (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  program_id uuid references programs(id) on delete restrict,
  school_id uuid not null references schools(id) on delete restrict,   -- records are kept, never cascaded away
  user_id uuid references users(id) on delete set null,           -- optional student login
  first_name text not null,
  last_name text not null,
  photo_path text,                           -- storage key, private bucket
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table student_identifiers (
  student_id uuid primary key references students(id) on delete restrict,
  job text not null unique check (length(btrim(job))>0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table student_private (
  student_id uuid not null references students(id) on delete restrict,
  school_id uuid not null references schools(id) on delete restrict,
  birth_date date,
  birth_place text,
  address text,
  class_teacher_notes text,
  iop_level smallint check (iop_level between 1 and 3),
  primary key (school_id,student_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table enrollments (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  reason text not null default 'new' check (reason in ('new','transfer','repeat')),
  status text not null default 'active' check (status in ('active','left','completed')),
  school_id uuid not null references schools(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  class_id uuid not null references classes(id) on delete restrict,
  roll_no smallint,
  enrolled_on date not null,
  left_on date,
  left_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (left_on is null or left_on >= enrolled_on),
  exclude using gist (student_id with =, daterange(enrolled_on, coalesce(left_on, 'infinity'), '[]') with &&)
);

create table student_transfers (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  destination_school_id uuid not null references schools(id) on delete restrict,
  destination_class_id uuid not null,
  transfer_date date not null,
  proposed_by uuid not null references users(id) on delete restrict,
  accepted_by uuid references users(id) on delete restrict,
  accepted_at timestamptz,
  closed_by uuid references users(id) on delete restrict,
  closed_at timestamptz,
  closed_action text check (closed_action in ('withdrawn','rejected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (school_id<>destination_school_id),
  check (accepted_by is distinct from proposed_by),
  check ((accepted_at is null)=(accepted_by is null)),
  check (num_nonnulls(closed_by,closed_at,closed_action) in (0,3)),
  check (accepted_at is null or closed_at is null)
);
create table guardians (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  access_enabled boolean not null default true,
  school_id uuid not null references schools(id) on delete cascade,
  student_id uuid not null references students(id) on delete cascade,
  user_id uuid references users(id) on delete set null,   -- null until the invite is accepted
  invite_email text not null,
  relation text not null default 'parent' check (relation in ('mother','father','guardian','parent')),
  invited_at timestamptz,
  accepted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  invite_token_hash bytea unique check (octet_length(invite_token_hash)=32),
  invite_expires_at timestamptz,
  check ((invite_token_hash is null)=(invite_expires_at is null)),
  check (invite_token_hash is null or (accepted_at is null and user_id is null)),
  unique (school_id, student_id, invite_email)
);

create table class_groups (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  class_id uuid not null references classes(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (class_id, name)
);

create table class_group_members (
  group_id uuid not null references class_groups(id) on delete cascade,
  student_id uuid not null references students(id) on delete cascade,
  school_id uuid not null references schools(id) on delete cascade,
  primary key (group_id, student_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table teaching_assignments (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  class_id uuid not null references classes(id) on delete cascade,
  subject_id uuid not null references subjects(id) on delete restrict,
  teacher_id uuid not null references users(id) on delete restrict,
  group_id uuid references class_groups(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- An unbounded range represents a whole class (or an unspecified shift).
create type app.group_range as range (subtype=uuid);
create type app.shift_range as range (subtype=shift_kind);

create table timetable_slots (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  class_id uuid not null references classes(id) on delete cascade,
  assignment_id uuid not null references teaching_assignments(id) on delete cascade,
  teacher_id uuid not null references users(id) on delete restrict,
  group_id uuid references class_groups(id) on delete restrict,
  weekday smallint not null check (weekday between 1 and 6),
  period_no smallint not null check (period_no between 0 and 12),
  shift shift_kind,
  valid_from date not null,
  valid_to date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (valid_to is null or valid_to>=valid_from),
  exclude using gist (class_id with =,weekday with =,period_no with =,
    (app.shift_range(shift,shift,'[]')) with &&,(app.group_range(group_id,group_id,'[]')) with &&,
    (daterange(valid_from,valid_to,'[]')) with &&),
  exclude using gist (teacher_id with =,weekday with =,period_no with =,
    (app.shift_range(shift,shift,'[]')) with &&,(daterange(valid_from,valid_to,'[]')) with &&)
);

create table lessons (
  id uuid not null default pg_catalog.gen_random_uuid(),
  school_year_id uuid not null references school_years(id) on delete restrict,
  school_id uuid not null references schools(id) on delete restrict,
  assignment_id uuid not null,
  class_id uuid not null,
  group_id uuid references class_groups(id) on delete restrict,
  teacher_id uuid not null,   -- the "signature"
  lesson_date date not null,
  period_no smallint not null check (period_no between 0 and 12),
  is_block boolean not null default false,
  shift shift_kind,
  topic text not null check (length(trim(topic)) > 0),
  lesson_ordinal int,                              -- running number of the lesson in the subject
  monitors uuid[] not null default '{}',
  deleted_at timestamptz,
  deleted_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (school_year_id, id),
  unique (school_id, school_year_id, id),
  check (not is_block or period_no < 12),
  check ((deleted_at is null)=(deleted_by is null))
) partition by list (school_year_id);

create table absences (
  id uuid not null default pg_catalog.gen_random_uuid(),
  school_year_id uuid not null references school_years(id) on delete restrict,
  school_id uuid not null references schools(id) on delete restrict,
  lesson_id uuid not null,
  student_id uuid not null references students(id) on delete restrict,
  status absence_status not null default 'unresolved',
  decided_by uuid references users(id) on delete restrict,
  decided_at timestamptz,
  decision_note text,
  deleted_at timestamptz,
  deleted_by uuid references users(id) on delete restrict,
  check ((deleted_at is null)=(deleted_by is null)),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_year_id, lesson_id, student_id),
  unique (school_id, school_year_id, id),
  foreign key (school_id, school_year_id, lesson_id) references lessons(school_id, school_year_id, id) on delete restrict,
  check ((status = 'unresolved') = (decided_at is null)),
  check ((decided_at is null) = (decided_by is null)),
  primary key (school_year_id, id)
) partition by list (school_year_id);

create table grades (
  id uuid not null default pg_catalog.gen_random_uuid(),
  school_year_id uuid not null references school_years(id) on delete restrict,
  school_id uuid not null references schools(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  class_id uuid not null,
  subject_id uuid not null references subjects(id) on delete restrict,
  teacher_id uuid not null references users(id) on delete restrict,
  value smallint check (value between 1 and 5),
  descriptive text,                                -- for non-numeric subjects
  kind grade_kind not null,
  graded_on date not null,
  note text,
  corrects_grade_id uuid,
  deleted_at timestamptz,
  deleted_by uuid references users(id) on delete set null,
  delete_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((value is not null) <> (descriptive is not null)),
  check (descriptive is null or length(btrim(descriptive)) > 0),
  check (corrects_grade_id is distinct from id),
  check ((deleted_at is null)=(deleted_by is null)),
  primary key (school_year_id, id),
  unique (school_id, school_year_id, id)
) partition by list (school_year_id);

create table final_grades (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  class_id uuid not null references classes(id) on delete restrict,
  subject_id uuid not null references subjects(id) on delete restrict,
  term term_no not null,
  council_session_id uuid,
  required_council_status council_status generated always as
    (case when final_value is not null or final_descriptive is not null then 'closed'::council_status end) stored,
  proposed_value smallint check (proposed_value between 1 and 5),
  proposed_descriptive text,
  proposed_by uuid references users(id) on delete set null,
  proposed_at timestamptz not null default statement_timestamp(),
  final_value smallint check (final_value between 1 and 5),
  final_descriptive text,
  confirmed_by uuid references users(id) on delete set null,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, class_id, subject_id, term),
  check (num_nonnulls(final_value, final_descriptive) <= 1),
  check (num_nonnulls(proposed_value, proposed_descriptive)=1),
  check (proposed_by is not null and proposed_at is not null),
  check (final_descriptive is null or length(btrim(final_descriptive)) > 0),
  check (proposed_descriptive is null or length(btrim(proposed_descriptive)) > 0),
  check ((required_council_status is not null) =
         (council_session_id is not null and confirmed_at is not null and confirmed_by is not null)),
  check (required_council_status is not null or num_nonnulls(council_session_id, confirmed_at, confirmed_by) = 0)
);

create table behaviour_grades (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  class_id uuid not null references classes(id) on delete restrict,
  term term_no not null,
  value smallint not null check (value between 1 and 5),   -- 5 = примерно ... 1 = незадовољавајуће
  note text,
  decided_by uuid not null references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, class_id, term)
);

create table activities (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  class_id uuid not null references classes(id) on delete restrict,
  subject_id uuid references subjects(id) on delete restrict,
  teacher_id uuid not null references users(id) on delete restrict,
  kind activity_kind not null,
  happened_on date not null,
  note text not null check (length(trim(note)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table written_tests (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  class_id uuid not null references classes(id) on delete restrict,
  subject_id uuid not null references subjects(id) on delete restrict,
  teacher_id uuid not null references users(id) on delete restrict,
  test_date date not null,
  kind text not null check (kind in ('written_assignment','test','quiz')),
  note text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table textbooks (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  class_id uuid not null references classes(id) on delete cascade,
  subject_id uuid not null references subjects(id) on delete cascade,
  title text not null, authors text, publisher text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table minutes (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  class_id uuid not null references classes(id) on delete restrict,
  kind minutes_kind not null,
  held_on date not null,
  body text not null,
  author_id uuid not null references users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table trips (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  class_id uuid not null references classes(id) on delete restrict,
  happened_on date not null, destination text not null, note text,
  author_id uuid not null references users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table inspection_remarks (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  class_id uuid not null references classes(id) on delete restrict,
  author_id uuid not null references users(id) on delete restrict,
  body text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table notifications (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  student_id uuid references students(id) on delete cascade,
  kind text not null check (kind in ('grade','absence','absence_decided','test_scheduled','final_grade','message','class_teacher_changed')),
  payload jsonb not null default '{}',       -- subject name, date; never the national id
  dedupe_key text not null,                   -- e.g. 'grade:<grade_id>' -> idempotent fan-out
  read_at timestamptz,
  emailed_at timestamptz,
  pushed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, dedupe_key),
  updated_at timestamptz not null default now()
);

create table notification_prefs (
  user_id uuid primary key references users(id) on delete cascade,
  email_mode text not null default 'daily' check (email_mode in ('off','instant','daily')),
  push_enabled boolean not null default true,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table push_subscriptions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null, auth text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index on memberships (user_id);
create index on classes (school_id);
create index on classes (class_teacher_id);
create index on students (school_id, last_name, first_name);
create index on students (user_id);
create index on enrollments (class_id);
create index on enrollments (student_id);
create index on guardians (user_id);
create index on guardians (school_id);
create index on class_group_members (student_id);
create unique index on teaching_assignments (class_id, subject_id, teacher_id, group_id) nulls not distinct;
create index on teaching_assignments (teacher_id);
create index on teaching_assignments (subject_id);
create index on timetable_slots (class_id, weekday, period_no);
create index on timetable_slots (assignment_id);
create index on lessons (assignment_id, lesson_date);
create index on absences (student_id, status);
create index on absences (school_id, status);
create index on grades (student_id, subject_id, graded_on);
create index on grades (class_id, subject_id);
create index on grades (school_year_id,corrects_grade_id);
create index on final_grades (class_id, term);
create index on activities (student_id);
create index on written_tests (class_id, test_date);
create index on textbooks (class_id);
create index on minutes (class_id, kind, held_on);
create index on trips (class_id);
create index on inspection_remarks (class_id);
create index on notifications (user_id, created_at desc);
create index on notifications (emailed_at) where emailed_at is null;
create index on push_subscriptions (user_id);
create unique index one_current_year on school_years (is_current) where is_current;
create index on lessons (school_id, class_id, lesson_date);
create unique index one_correction_per_grade on grades (school_year_id, corrects_grade_id)
  where corrects_grade_id is not null and deleted_at is null;

-- Curriculum and calendar.
create table codebook_versions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  codebook text not null,
  version text not null,
  published_on date not null,
  entries jsonb not null check (jsonb_typeof(entries) in ('object','array')),
  unique (codebook, version),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table curriculum_items (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  program_id uuid not null references programs(id) on delete restrict,
  codebook_version_id uuid references codebook_versions(id) on delete restrict,
  subject_id uuid not null references subjects(id) on delete restrict,
  grade_level smallint not null check (grade_level between 1 and 8),
  weekly_hours numeric(4,1) not null check (weekly_hours > 0),
  elective boolean not null default false,
  unique (program_id, grade_level, subject_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table calendar_days (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_year_id uuid not null references school_years(id) on delete cascade,
  school_id uuid references schools(id) on delete cascade, -- null is the national calendar
  day date not null,
  kind text not null check (kind in ('school','holiday','saturday_as')),
  follows_weekday smallint check (follows_weekday between 1 and 5),
  check ((kind = 'saturday_as') = (follows_weekday is not null)),
  unique nulls not distinct (school_year_id, school_id, day),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table descriptive_assessments (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  class_id uuid not null references classes(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  subject_id uuid not null references subjects(id) on delete restrict,
  author_id uuid not null references users(id) on delete restrict,
  term term_no not null,
  assessment text not null check (length(btrim(assessment)) > 0),
  assessment_date date not null default current_date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table class_council_sessions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  class_id uuid not null references classes(id) on delete restrict,
  term term_no not null,
  held_on date not null,
  status council_status not null default 'open',
  decisions jsonb not null default '[]' check (jsonb_typeof(decisions) = 'array'),
  minutes text,
  closed_by uuid references users(id) on delete restrict,
  closed_at timestamptz,
  check ((status = 'closed') = (closed_at is not null and closed_by is not null)),
  check ((closed_at is null) = (closed_by is null)),
  unique (school_id, class_id, term, id, status),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table final_grades add foreign key
  (school_id, class_id, term, council_session_id, required_council_status)
  references class_council_sessions (school_id, class_id, term, id, status) on delete restrict deferrable initially deferred;

alter table behaviour_grades add column council_session_id uuid not null,
  add column required_council_status council_status generated always as ('closed'::council_status) stored,
  add foreign key (school_id, class_id, term, council_session_id, required_council_status)
  references class_council_sessions (school_id, class_id, term, id, status) on delete restrict deferrable initially deferred;

create table disciplinary_cases (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  class_id uuid not null references classes(id) on delete restrict,
  opened_by uuid not null references users(id) on delete restrict,
  offence_type text not null check (offence_type in ('minor','serious')),
  opened_at timestamptz not null default now(),
  status text not null default 'open' check (status in ('open','decided','appealed','closed')),
  decision text,
  measure text,
  executed_at timestamptz,
  appeal text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table disciplinary_steps (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  case_id uuid not null references disciplinary_cases(id) on delete restrict,
  recorded_by uuid not null references users(id) on delete restrict,
  kind text not null check (kind in ('notice','hearing','decision','appeal','execution','note')),
  happened_at timestamptz not null,
  notes text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table humanitarian_work (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  case_id uuid not null references disciplinary_cases(id) on delete restrict,
  description text not null,
  hours numeric(5,2) not null check (hours > 0),
  done_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table exam_periods (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  school_year_id uuid not null references school_years(id) on delete restrict,
  kind text not null check (kind in ('makeup','class','final','matura')),
  term text not null check (term in ('june','august','other')),
  starts_on date not null,
  ends_on date not null check (ends_on >= starts_on),
  status text not null default 'planned' check (status in ('planned','open','closed','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table exam_commission_members (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  period_id uuid not null references exam_periods(id) on delete restrict,
  user_id uuid not null references users(id) on delete restrict,
  duty text not null check (duty in ('chair','member','examiner')),
  unique (period_id, user_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table exam_registrations (
  school_id uuid not null references schools(id) on delete restrict,
  period_id uuid not null references exam_periods(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  primary key (school_id, period_id, student_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table exam_results (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  period_id uuid not null,
  student_id uuid not null references students(id) on delete restrict,
  subject_id uuid not null references subjects(id) on delete restrict,
  grade smallint check (grade between 1 and 5),
  passed boolean not null,
  check (grade is null or passed=(grade>1)),
  unique (period_id, student_id, subject_id),
  foreign key (school_id, period_id, student_id)
    references exam_registrations (school_id, period_id, student_id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table document_serials (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  school_year_id uuid not null references school_years(id) on delete restrict,
  form_type form_kind not null,
  serial_no bigint generated always as identity check (serial_no > 0),
  unique (form_type, school_year_id, serial_no),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public_documents (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  document_serial_id uuid not null unique references document_serials(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  issued_by uuid not null references users(id) on delete restrict,
  issued_at timestamptz not null default now(),
  status text not null default 'issued' check (status in ('issued','cancelled')),
  cancels_id uuid unique references public_documents(id) on delete restrict,
  check (cancels_id is distinct from id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table change_requests (
  id uuid not null default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  school_year_id uuid not null references school_years(id) on delete restrict,
  grade_id uuid,
  lesson_id uuid,
  absence_id uuid,
  action text not null check (action in ('correct','delete')),
  requested_by uuid not null references users(id) on delete restrict,
  reason text not null,
  approver_id uuid references users(id) on delete restrict,
  status text not null default 'pending' check (status in ('pending','forwarded','approved','rejected','applied')),
  decided_at timestamptz,
  check (approver_id<>requested_by),
  check (num_nonnulls(grade_id, lesson_id, absence_id) = 1),
  check ((status in ('approved','rejected','applied')) = (decided_at is not null and approver_id is not null)),
  foreign key (school_id, school_year_id, grade_id) references grades(school_id, school_year_id, id) on delete restrict,
  foreign key (school_id, school_year_id, lesson_id) references lessons(school_id, school_year_id, id) on delete restrict,
  foreign key (school_id, school_year_id, absence_id) references absences(school_id, school_year_id, id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (school_year_id,id)
) partition by list (school_year_id);

create table staff_members (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  user_id uuid not null references users(id) on delete restrict,
  roles member_role[] not null default '{}', -- descriptive; memberships grant access
  workload numeric(5,2) check (workload between 0 and 100),
  starts_on date not null,
  ends_on date check (ends_on >= starts_on),
  unique (school_id, user_id, starts_on),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table homework (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  assignment_id uuid not null references teaching_assignments(id) on delete cascade,
  given_on date not null,
  due_on date check (due_on >= given_on),
  body text not null check (length(btrim(body)) > 0),
  attachments text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table message_threads (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  student_id uuid not null references students(id) on delete restrict,
  staff_user_id uuid not null references users(id) on delete restrict,
  parent_user_id uuid not null references users(id) on delete restrict,
  closed_at timestamptz,
  unique (school_id, student_id, staff_user_id, parent_user_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table messages (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  thread_id uuid not null references message_threads(id) on delete restrict,
  sender_id uuid not null references users(id) on delete restrict,
  body text not null check (length(btrim(body)) between 1 and 10000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table app.health_keys (
  school_id uuid not null references schools(id) on delete restrict,
  key_id uuid not null default pg_catalog.gen_random_uuid(),
  public_key bytea not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (school_id,key_id)
);
create unique index on app.health_keys(school_id) where active;

create table justification_requests (
  id uuid not null default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  school_year_id uuid not null references school_years(id) on delete restrict,
  absence_id uuid not null,
  requested_by uuid not null references users(id) on delete restrict,
  reason text check (reason in ('medical','family','school_activity','other')),
  health_reason_ciphertext bytea,
  key_id uuid,
  foreign key (school_id,key_id) references app.health_keys(school_id,key_id) on delete restrict,
  check ((key_id is null)=(health_reason_ciphertext is null)),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  decided_by uuid references users(id) on delete restrict,
  decided_at timestamptz,
  check (reason is not null or health_reason_ciphertext is not null),
  check ((status = 'pending') = (decided_by is null and decided_at is null)),
  check ((decided_by is null) = (decided_at is null)),
  foreign key (school_id, school_year_id, absence_id) references absences(school_id, school_year_id, id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (school_year_id,id)
) partition by list (school_year_id);
create unique index one_pending_justification on justification_requests (school_year_id, absence_id)
  where status = 'pending';

-- Authentication and offline operation receipts.
create table devices (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_id uuid not null references users(id) on delete restrict,
  public_key bytea not null check (octet_length(public_key) > 0),
  label text,
  revoked_at timestamptz,
  unique (user_id, id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table app.device_state (
  device_id uuid primary key references devices(id) on delete cascade,
  last_client_seq bigint not null default 0 check (last_client_seq >= 0),
  last_seen_at timestamptz,
  -- Advance after the entire online batch, so receipts in one batch share a baseline.
  last_online_sync_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table sessions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_id uuid not null references users(id) on delete restrict,
  device_id uuid not null,
  ip_hash bytea,
  plane text not null check (plane in ('staff','parent')),
  token_hash bytea not null unique check (octet_length(token_hash)=32),
  expires_at timestamptz not null,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  foreign key (user_id, device_id) references devices(user_id, id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (isfinite(created_at) and isfinite(expires_at) and expires_at > created_at
    and expires_at <= created_at + case plane when 'staff' then interval '8 hours' else interval '720 hours' end)
);

create table webauthn_credentials (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_id uuid not null references users(id) on delete restrict,
  credential_id bytea not null unique,
  public_key bytea not null,
  sign_count bigint not null default 0 check (sign_count >= 0),
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table totp_secrets (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_id uuid not null references users(id) on delete restrict,
  secret_ciphertext bytea not null,
  enabled_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index on totp_secrets (user_id) where revoked_at is null;

create function app.prevent_unrevocation() returns trigger language plpgsql
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise check_violation using message = 'A revocation timestamp is immutable';
  end if;
  return new;
end $$;

do $$
declare
  tab text;
begin
  foreach tab in array array['devices','sessions','webauthn_credentials','totp_secrets'] loop
    execute format('create trigger prevent_unrevocation before update of revoked_at on %I
      for each row execute function app.prevent_unrevocation()',tab);
  end loop;
end $$;

create table login_events (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_id uuid references users(id) on delete restrict,
  device_id uuid references devices(id) on delete restrict,
  method text not null check (method in ('passkey','totp','recovery','eid','refresh')),
  status text not null check (status in ('success','failure','step_up_required')),
  ip_hash bytea,
  country_code text check (country_code ~ '^[A-Z]{2}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The global receipt key complements the year-local uniqueness of the envelope.
create index on login_events(user_id,created_at desc,id);

create table app.sync_operation_keys (
  op_id uuid primary key,
  school_year_id uuid not null references school_years(id) on delete restrict,
  device_id uuid not null references devices(id) on delete restrict,
  client_seq bigint not null check (client_seq > 0),
  unique (device_id, client_seq),
  unique (op_id, school_year_id, device_id, client_seq),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table sync_envelopes (
  op_id uuid not null,
  school_year_id uuid not null references school_years(id) on delete restrict,
  school_id uuid not null references schools(id) on delete restrict,
  device_id uuid not null references devices(id) on delete restrict,
  client_seq bigint not null check (client_seq > 0),
  signature bytea not null check (octet_length(signature) > 0),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  client_time timestamptz not null,
  received_at timestamptz not null,
  effective_at timestamptz not null check (effective_at <= received_at),
  session_id uuid not null references sessions(id) on delete restrict,
  received_xid xid8 not null default pg_current_xact_id(),
  applied_at timestamptz,
  status text not null default 'received' check (status in ('received','applied','conflict','rejected')),
  conflict_reason text,
  primary key (school_year_id, op_id),
  foreign key (op_id, school_year_id, device_id, client_seq)
    references app.sync_operation_keys (op_id, school_year_id, device_id, client_seq) on delete restrict,
  check ((status = 'applied') = (applied_at is not null)),
  check ((status in ('conflict','rejected')) = (conflict_reason is not null)),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
) partition by list (school_year_id);

create table jisp_exports (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid not null references schools(id) on delete restrict,
  school_year_id uuid not null references school_years(id) on delete restrict,
  batch_id uuid not null default pg_catalog.gen_random_uuid(),
  entity text not null,
  status text not null default 'pending' check (status in ('pending','sent','accepted','failed')),
  response jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Staff and parent chains have separate school/year heads. Credential chains are per user.
create table app.audit_message_key (
  singleton boolean primary key default true check (singleton),
  key bytea not null default gen_random_bytes(32),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
insert into app.audit_message_key default values;

create table app.audit_heads (
  stream_kind text not null check (stream_kind in ('staff','parent','user')),
  stream_id uuid not null,
  -- The all-zero UUID is the stream for events without an assigned year.
  year_key uuid not null,
  last_id bigint,
  hash bytea not null check (octet_length(hash)=32),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (stream_kind,stream_id,year_key)
);

-- Capture verified identity at mutation time, then serialize chain appends at commit.
create table app.audit_pending (
  id bigint generated always as identity primary key,
  backend_pid integer not null default pg_backend_pid(),
  stream_kind text not null,
  stream_id uuid not null,
  school_id uuid,
  school_year_id uuid,
  actor_id uuid,
  session_id uuid,
  device_id uuid,
  operation_id uuid,
  table_name text not null,
  row_id uuid,
  action text not null,
  payload jsonb,
  payload_hash bytea not null,
  at timestamptz not null default clock_timestamp(),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);
create index on app.audit_pending(backend_pid);

create table audit_log (
  id bigint generated always as identity,
  school_year_id uuid references school_years(id) on delete restrict,
  school_id uuid references schools(id) on delete restrict,
  stream_kind text not null default 'staff' check (stream_kind in ('staff','parent','user')),
  stream_id uuid not null,
  check (case when stream_kind='user' then school_id is null and school_year_id is null
    else school_id is not null and stream_id=school_id end),
  actor_id uuid references users(id) on delete restrict,
  session_id uuid references sessions(id) on delete restrict,
  device_id uuid references devices(id) on delete restrict,
  operation_id uuid,
  table_name text not null,
  row_id uuid,
  action text not null check (action in ('insert','update','delete')),
  hash_version smallint not null default 2,
  payload jsonb,
  payload_hash bytea not null check (octet_length(payload_hash)=32),
  at timestamptz not null default clock_timestamp(),
  prev_hash bytea not null check (octet_length(prev_hash) = 32),
  hash bytea not null check (octet_length(hash) = 32),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique nulls not distinct (school_year_id, id)
) partition by list (school_year_id);
create table audit_log_unassigned partition of audit_log (check (school_year_id is null)) default;
create index on audit_log (stream_kind,stream_id,id);
create index on audit_log (school_id, school_year_id, id);
create index on audit_log (school_id, at desc);
create index on audit_log (table_name, row_id);

create table audit_anchors (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  school_id uuid references schools(id) on delete restrict,
  school_year_id uuid references school_years(id) on delete restrict,
  stream_kind text not null default 'staff' check (stream_kind in ('staff','parent','user')),
  stream_id uuid not null,
  check (case when stream_kind='user' then school_id is null and school_year_id is null
    else school_id is not null and stream_id=school_id end),
  audit_id bigint not null,
  hash bytea not null check (octet_length(hash) = 32),
  signature bytea not null check (octet_length(signature) > 0),
  signing_key_id text not null,
  published_at timestamptz,
  publication_uri text,
  unique (stream_kind,stream_id,audit_id,created_at),
  check ((published_at is null)=(publication_uri is null)),
  check (published_at is null or isfinite(published_at)),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index on audit_anchors (stream_kind,stream_id,school_year_id,published_at desc);

create table student_subject_summary (
  school_id uuid not null references schools(id) on delete restrict,
  school_year_id uuid not null references school_years(id) on delete restrict,
  class_id uuid not null,
  student_id uuid not null references students(id) on delete restrict,
  subject_id uuid not null references subjects(id) on delete restrict,
  grade_count bigint not null check (grade_count >= 0),
  numeric_grade_count bigint not null check (numeric_grade_count between 0 and grade_count),
  average numeric(3,2) check (average between 1 and 5),
  primary key (school_year_id, student_id, class_id, subject_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Tenant keys keep a local row from linking to another school's class, subject, or workflow.
-- Pupil UUIDs are national identities. Enrollment establishes a pupil's link to a school.
do $$
declare
  parent_table regclass;
  relationship record;
begin
  foreach parent_table in array array['classes','subjects','teaching_assignments','class_groups',
      'disciplinary_cases','exam_periods','document_serials','public_documents','message_threads']::regclass[] loop
    execute format('alter table %s add unique (school_id, id)', parent_table);
  end loop;
  for relationship in
    select c.conrelid::regclass as child_table, c.confrelid::regclass as parent_table,
      c.conname, a.attname, case c.confdeltype when 'c' then 'cascade' else 'restrict' end as delete_action
    from pg_constraint c
    join pg_attribute a on a.attrelid=c.conrelid and a.attnum=c.conkey[1]
    where c.contype='f' and c.conparentid=0 and cardinality(c.conkey)=1
      and c.confrelid in ('classes'::regclass,'subjects'::regclass,'teaching_assignments'::regclass,
        'class_groups'::regclass,'disciplinary_cases'::regclass,'exam_periods'::regclass,
        'document_serials'::regclass,'public_documents'::regclass,'message_threads'::regclass)
  loop
    execute format('alter table %s drop constraint %I, add foreign key (school_id, %I)
                    references %s (school_id, id) on delete %s',
                    relationship.child_table, relationship.conname, relationship.attname,
                    relationship.parent_table, relationship.delete_action);
  end loop;
end $$;

alter table lessons add foreign key (school_id, school_year_id, class_id)
  references classes(school_id, school_year_id, id) on delete restrict;
alter table grades add foreign key (school_id, school_year_id, class_id)
  references classes(school_id, school_year_id, id) on delete restrict;
alter table student_subject_summary add foreign key (school_id, school_year_id, class_id)
  references classes(school_id, school_year_id, id) on delete restrict;

alter table class_groups add unique (school_id, class_id, id);
alter table teaching_assignments add foreign key (school_id, class_id, group_id)
  references class_groups(school_id, class_id, id) on delete restrict;
alter table teaching_assignments add unique (school_id, class_id, teacher_id, id);
alter table teaching_assignments add unique (school_id, class_id, id);
alter table lessons add foreign key (school_id, class_id, teacher_id, assignment_id)
  references teaching_assignments(school_id, class_id, teacher_id, id) on delete restrict;
alter table timetable_slots add foreign key (school_id, class_id, assignment_id)
  references teaching_assignments(school_id, class_id, id) on delete cascade;

-- Index each foreign key where a full index with the same leading columns is absent.
do $$
declare
  fk record;
begin
  for fk in
    select c.conrelid::regclass as relation, c.conkey,
      (select string_agg(quote_ident(a.attname), ', ' order by k.ordinality)
       from unnest(c.conkey) with ordinality as k(attnum, ordinality)
       join pg_attribute a on a.attrelid=c.conrelid and a.attnum=k.attnum) as columns
    from pg_constraint c join pg_class t on t.oid=c.conrelid
    join pg_namespace n on n.oid=t.relnamespace
    where c.contype='f' and c.conparentid=0 and n.nspname in ('public','app') and not t.relispartition
    order by c.conrelid, cardinality(c.conkey) desc
  loop
    if not exists (
      select from pg_index i where i.indrelid=fk.relation and i.indisvalid and i.indpred is null
        and (i.indkey::smallint[])[0:cardinality(fk.conkey)-1]=fk.conkey
    ) then
      execute format('create index on %s (%s)', fk.relation, fk.columns);
    end if;
  end loop;
end $$;

-- Rebind detached children to the archived leaves before detaching their targets.
create function app.retarget_archive_fks(p_table regclass,p_year uuid) returns void language plpgsql
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  fk record;
  suffix text := '_y'||replace(p_year::text,'-','');
begin
  for fk in
    select c.conname,p.relname as parent_name,
      (select string_agg(quote_ident(a.attname),', ' order by k.ord)
       from unnest(c.conkey) with ordinality k(attnum,ord)
       join pg_attribute a on a.attrelid=c.conrelid and a.attnum=k.attnum) as child_cols,
      (select string_agg(quote_ident(a.attname),', ' order by k.ord)
       from unnest(c.confkey) with ordinality k(attnum,ord)
       join pg_attribute a on a.attrelid=c.confrelid and a.attnum=k.attnum) as parent_cols
    from pg_constraint c join pg_class p on p.oid=c.confrelid
    where c.conrelid=p_table and c.contype='f' and c.conparentid=0
      and c.confrelid in ('grades'::regclass,'absences'::regclass,'lessons'::regclass)
  loop
    execute format('alter table %s drop constraint %I, add constraint %I
      foreign key (%s) references public.%I (%s) on delete restrict',
      p_table,fk.conname,fk.conname,fk.child_cols,fk.parent_name||suffix,fk.parent_cols);
  end loop;
end $$;

create function app.detach_year_partitions(p_year uuid) returns void language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  parent_table text;
  leaf text;
  suffix text := '_y'||replace(p_year::text,'-','');
begin
  perform from school_years where id=p_year and not is_current and locked_at is not null for update;
  if not found then raise check_violation using message = 'Lock the year before archiving'; end if;
  foreach parent_table in array array['justification_requests','change_requests','absences','grades',
    'lessons','sync_envelopes','audit_log'] loop
    leaf := parent_table||suffix;
    execute format('alter table public.%I detach partition public.%I',parent_table,leaf);
    perform app.retarget_archive_fks(format('public.%I',leaf)::regclass,p_year);
  end loop;
end $$;

alter table student_transfers add foreign key (destination_school_id,destination_class_id)
  references classes(school_id,id) on delete restrict;
create index on student_transfers (destination_school_id,destination_class_id);

create function app.set_updated_at() returns trigger language plpgsql
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;

create function app.create_year_partitions(year_id uuid) returns void language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  parent_table text;
  partition_table text;
begin
  perform from school_years where id=year_id for no key update;
  if not found then
    raise foreign_key_violation using message = 'Unknown school year';
  end if;
  foreach parent_table in array array['lessons','absences','grades','sync_envelopes','change_requests','justification_requests','audit_log'] loop
    partition_table := parent_table || '_y' || replace(year_id::text, '-', '');
    if to_regclass(format('public.%I', partition_table)) is null then
      execute format('create table public.%I partition of public.%I for values in (%L)',
                     partition_table, parent_table, year_id);
      execute format('alter table public.%I enable row level security', partition_table);
      if parent_table = 'lessons' then
        -- PostgreSQL 17 supports exclusion on the leaf. The year fixes the destination leaf.
        execute format('alter table public.%I add exclude using gist
          (school_id with =, class_id with =,
           (app.group_range(group_id,group_id,%L)) with &&,
           (app.shift_range(shift,shift,%L)) with &&,
           lesson_date with =, (int4range(period_no, period_no + case when is_block then 2 else 1 end)) with &&)
           where (deleted_at is null)', partition_table,'[]','[]');
        execute format('alter table public.%I add exclude using gist
          (teacher_id with =,lesson_date with =,(app.shift_range(shift,shift,%L)) with &&,
           (int4range(period_no, period_no + case when is_block then 2 else 1 end)) with &&)
           where (deleted_at is null)', partition_table,'[]');
      elsif parent_table='grades' then
        -- A correction never crosses the year boundary. A leaf-local FK survives detach.
        execute format('alter table public.%I add foreign key (school_year_id,corrects_grade_id)
          references public.%I (school_year_id,id) on delete restrict',partition_table,partition_table);
      end if;
    end if;
  end loop;
end $$;

create function app.require_writable_year(p_year uuid) returns void language plpgsql
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if p_year is not null then
    if (select locked_at from school_years where id=p_year for share) is not null then
      raise read_only_sql_transaction using message = 'School year is read-only';
    end if;
  end if;
end $$;

create function app.check_year_write() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if tg_op='DELETE' then
    perform app.require_writable_year(old.school_year_id);
    return old;
  end if;
  if tg_op='UPDATE' and old.school_year_id is distinct from new.school_year_id then
    raise check_violation using message = 'A register row cannot move between years';
  end if;
  perform app.require_writable_year(new.school_year_id);
  return new;
end $$;

do $$
declare
  tab text;
begin
  foreach tab in array array['lessons','absences','grades','sync_envelopes','change_requests','justification_requests'] loop
    execute format('create trigger a_year_write before insert or update or delete on %I
      for each row execute function app.check_year_write()',tab);
  end loop;
end $$;

create table app.request_signing_key (
  singleton boolean primary key default true check (singleton),
  key bytea not null default gen_random_bytes(32),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
insert into app.request_signing_key default values;

create function app.request_role() returns name language sql stable
set search_path = pg_catalog, public, app, pg_temp as $$
  select coalesce(nullif(current_setting('role'),'none'),session_user)::name
$$;

-- Use epoch seconds to keep the binding independent of session formatting.
create function app.request_transaction() returns jsonb language sql stable
set search_path = pg_catalog, public, app, pg_temp as $$
  select jsonb_build_array(pg_backend_pid(),extract(epoch from transaction_timestamp()),app.request_generation())
$$;

create function app.set_request_context(p_user uuid, p_session uuid, p_device uuid,
  p_operation uuid, p_role name, p_expiry timestamptz, p_school uuid default null) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  context text := jsonb_build_array(app.request_transaction(),session_user,p_role,
    p_user,p_session,p_device,p_operation,extract(epoch from p_expiry),p_school)::text;
begin
  perform app.bind_request_actor(p_user);
  perform set_config('app.request_context',context,true);
  perform set_config('app.request_mac',encode(hmac(convert_to(context,'UTF8'),key,'sha256'),'hex'),true)
    from app.request_signing_key;
end $$;

create function app.request_context() returns jsonb language plpgsql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  raw_context text := current_setting('app.request_context',true);
  mac text := current_setting('app.request_mac',true);
  valid_mac boolean;
  context jsonb;
begin
  if coalesce(raw_context,'') = '' or length(raw_context)>1024 or length(mac) is distinct from 64 then
    return null;
  end if;
  select hmac(convert_to(mac,'UTF8'),key,'sha256') =
    hmac(convert_to(encode(hmac(convert_to(raw_context,'UTF8'),key,'sha256'),'hex'),'UTF8'),key,'sha256')
    into valid_mac from app.request_signing_key;
  if valid_mac is distinct from true then return null; end if;
  context := raw_context::jsonb;
  if (context->0,context->>1,context->>2)
     is distinct from (app.request_transaction(),session_user::text,app.request_role()::text)
     or (context->>7)::numeric <= extract(epoch from statement_timestamp()) then
    return null;
  end if;
  return context;
end $$;

create function app.authenticated_session(p_session uuid,p_token text,p_plane text)
returns sessions language plpgsql stable set search_path = pg_catalog, public, app, pg_temp as $$
declare
  authenticated sessions%rowtype;
begin
  select s.* into authenticated
  from sessions s join devices d on d.id=s.device_id
  where s.id=p_session and s.token_hash=sha256(convert_to(p_token,'UTF8'))
    and s.plane=p_plane and s.revoked_at is null and d.revoked_at is null
    and s.expires_at>statement_timestamp();
  if not found then
    raise invalid_authorization_specification using message = 'Invalid or expired request credentials';
  end if;
  return authenticated;
end $$;

create function app.begin_credential_request(p_session uuid,p_token text,p_plane text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  authenticated sessions%rowtype := app.authenticated_session(p_session,p_token,p_plane);
begin
  perform app.set_request_context(authenticated.user_id,authenticated.id,authenticated.device_id,
    null,'svc_auth',authenticated.expires_at);
end $$;

-- The trusted auth service uses this path after sign-in when the device has no session yet.
create function app.open_device_session(p_user uuid,p_device uuid,p_key bytea,p_label text,
  p_session uuid,p_token_hash bytea,p_plane text,p_expires_at timestamptz,p_ip_hash bytea default null)
returns void language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  perform app.set_request_context(p_user,p_session,p_device,null,'svc_auth',p_expires_at);
  insert into devices(id,user_id,public_key,label) values(p_device,p_user,p_key,p_label);
  insert into sessions(id,user_id,device_id,plane,token_hash,expires_at,ip_hash)
  values(p_session,p_user,p_device,p_plane,p_token_hash,p_expires_at,p_ip_hash);
end $$;

create function app.begin_request(p_session uuid, p_token text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  request_role name := app.request_role();
  authenticated sessions%rowtype;
begin
  if session_user<>request_role or request_role not in ('api_staff','api_parent') then
    raise invalid_authorization_specification using message = 'Use the request entry point for this login';
  end if;
  authenticated := app.authenticated_session(p_session,p_token,
    case request_role when 'api_staff' then 'staff' else 'parent' end);
  perform app.set_request_context(authenticated.user_id,authenticated.id,authenticated.device_id,
    null,request_role,authenticated.expires_at);
end $$;

create function app.current_user() returns uuid language plpgsql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  return (app.request_context()->>3)::uuid;
end $$;

create function app.current_roles() returns member_role[] language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select coalesce(array_agg(distinct role), '{}'::member_role[])
  from memberships where active and user_id=app.current_user()
$$;

create function app.has_role(p_school uuid, variadic p_roles member_role[]) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from memberships m where m.user_id=app.current_user() and m.active
    and m.school_id is not distinct from p_school and m.region_id is null and m.role=any(p_roles))
$$;

create function app.grade_mode(p_class uuid, p_subject uuid) returns boolean language sql
set search_path = pg_catalog, public, app, pg_temp as $$
  select (c.grade_level<>1 or school.level<>'primary') and s.graded_numerically
  from classes c join schools school on school.id=c.school_id
  join subjects s on s.school_id=c.school_id where c.id=p_class and s.id=p_subject
  for share of c,s,school
$$;

create function app.prevent_assessment_mode_change() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if tg_argv[0]='class' then
    if (new.grade_level=1) is distinct from (old.grade_level=1)
      and exists (select from schools where id=old.school_id and level='primary') and exists (
      select from subjects s where s.school_id=old.school_id and s.graded_numerically
        and (exists (select from grades g where g.class_id=old.id and g.subject_id=s.id)
          or exists (select from descriptive_assessments d where d.class_id=old.id and d.subject_id=s.id)
          or exists (select from final_grades f where f.class_id=old.id and f.subject_id=s.id))
    ) then
      raise check_violation using message = 'Changing class level would invalidate recorded assessments';
    end if;
  elsif new.graded_numerically is distinct from old.graded_numerically and exists (
    select from classes c join schools school on school.id=c.school_id
    where c.school_id=old.school_id and (c.grade_level<>1 or school.level<>'primary')
      and (exists (select from grades g where g.class_id=c.id and g.subject_id=old.id)
        or exists (select from descriptive_assessments d where d.class_id=c.id and d.subject_id=old.id)
        or exists (select from final_grades f where f.class_id=c.id and f.subject_id=old.id))
  ) then
    raise check_violation using message = 'Changing the subject mode would invalidate recorded assessments';
  end if;
  return new;
end $$;

create trigger retain_class_grade_mode before update of grade_level on classes
for each row execute function app.prevent_assessment_mode_change('class');
create trigger retain_subject_grade_mode before update of graded_numerically on subjects
for each row execute function app.prevent_assessment_mode_change('subject');

create function app.check_register_row() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  numeric_mode boolean;
  effective_on date;
  lesson_row lessons%rowtype;
  previous grades%rowtype;
begin
  if tg_argv[0]<>'lesson' then
    perform from students where id=new.student_id for share;
  end if;
  case tg_argv[0]
    when 'lesson' then
      if not exists (select from teaching_assignments t where t.id=new.assignment_id
                       and t.group_id is not distinct from new.group_id) then
        raise foreign_key_violation using message = 'Lesson group must match its teaching assignment';
      end if;
      if not exists (select from school_years y where y.id=new.school_year_id
                        and new.lesson_date between y.starts_on and y.ends_on) then
        raise check_violation using message = 'Lesson date falls outside the school year';
      end if;
      return new;
    when 'absence' then
      select * into lesson_row from lessons l where l.id=new.lesson_id
        and l.school_year_id=new.school_year_id and l.school_id=new.school_id;
      if not found then
        raise foreign_key_violation using message = 'Absence must use a lesson in the same school and year';
      end if;
      if not exists (select from enrollments e where e.student_id=new.student_id and e.class_id=lesson_row.class_id
          and lesson_row.lesson_date between e.enrolled_on and coalesce(e.left_on, 'infinity'))
        or (lesson_row.group_id is not null and not exists (
          select from class_group_members g where g.group_id=lesson_row.group_id and g.student_id=new.student_id
        )) then
        raise check_violation using message = 'Pupil was not enrolled for this lesson';
      end if;
      return new;
    when 'grade' then
      effective_on := new.graded_on;
      if not exists (select from school_years y where y.id=new.school_year_id
                        and effective_on between y.starts_on and y.ends_on) then
        raise check_violation using message = 'Grade date falls outside the school year';
      end if;
      if tg_op='UPDATE' and new.corrects_grade_id is distinct from old.corrects_grade_id then
        raise check_violation using message = 'A grade correction link is immutable';
      end if;
      if new.corrects_grade_id is not null and tg_op='INSERT' then
        select * into previous from grades g where g.school_year_id=new.school_year_id
          and g.id=new.corrects_grade_id for share;
        if not found or (previous.school_id, previous.class_id, previous.student_id, previous.subject_id)
           is distinct from (new.school_id, new.class_id, new.student_id, new.subject_id)
           or previous.deleted_at is not null then
          raise check_violation using message = 'Grade is not eligible for correction';
        end if;
      end if;
    when 'descriptive' then
      effective_on := new.assessment_date;
    when 'activity' then
      effective_on := new.happened_on;
    when 'final','behaviour' then
      if new.council_session_id is not null then
        select held_on into effective_on from class_council_sessions where id=new.council_session_id;
      end if;
      if tg_argv[0]='final' then
        effective_on := greatest(effective_on,(new.proposed_at at time zone 'Europe/Belgrade')::date);
      end if;
  end case;

  if not exists (select from enrollments e where e.student_id=new.student_id and e.class_id=new.class_id
    and (effective_on is null or effective_on between e.enrolled_on and coalesce(e.left_on, 'infinity'))) then
    raise check_violation using message = 'Pupil was not enrolled in this class';
  end if;

  numeric_mode := app.grade_mode(new.class_id, new.subject_id);
  if tg_argv[0]='grade' then
    if numeric_mode is distinct from (new.value is not null) then
      raise check_violation using message = 'Grade must match the class and subject assessment mode';
    end if;
  elsif tg_argv[0]='descriptive' then
    if numeric_mode is distinct from false then
      raise check_violation using message = 'This class and subject use numeric assessment';
    end if;
  elsif tg_argv[0]='final' then
    if (new.proposed_value is not null or new.proposed_descriptive is not null) and
       numeric_mode is distinct from (new.proposed_value is not null) then
      raise check_violation using message = 'Proposed grade must match the assessment mode';
    end if;
    if (new.final_value is not null or new.final_descriptive is not null) and
       numeric_mode is distinct from (new.final_value is not null) then
      raise check_violation using message = 'Final grade must match the assessment mode';
    end if;
  end if;
  return new;
end $$;
create trigger check_lesson before insert or update on lessons
  for each row execute function app.check_register_row('lesson');
create trigger check_absence before insert or update of lesson_id, student_id, school_id, school_year_id on absences
  for each row execute function app.check_register_row('absence');
create trigger check_grade before insert or update on grades
  for each row execute function app.check_register_row('grade');
create trigger check_final before insert or update on final_grades
  for each row execute function app.check_register_row('final');
create trigger check_descriptive before insert or update on descriptive_assessments
  for each row execute function app.check_register_row('descriptive');
create trigger check_activity before insert or update on activities
  for each row execute function app.check_register_row('activity');
create trigger check_behaviour before insert or update on behaviour_grades
  for each row execute function app.check_register_row('behaviour');

-- A tenant may link a pupil whose home or enrollment is in that tenant.
create function app.check_pupil_scope() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp set timezone = 'Europe/Belgrade' as $$
begin
  if tg_table_name='class_group_members' then
    if not exists (select from class_groups g join enrollments e on e.class_id=g.class_id and e.school_id=g.school_id
      where g.id=new.group_id and g.school_id=new.school_id and e.student_id=new.student_id
        and e.status='active' and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')) then
      raise check_violation using message = 'Group membership requires active enrollment in the same class';
    end if;
  elsif tg_argv[0]='exam' then
    if not exists (select from exam_periods p join classes c on c.school_year_id=p.school_year_id
       and c.school_id=p.school_id join enrollments e on e.class_id=c.id
       where p.id=new.period_id and p.school_id=new.school_id and e.student_id=new.student_id) then
      raise check_violation using message = 'Exam registration needs an enrollment in this school year';
    end if;
  elsif not exists (select from students s where s.id=new.student_id and s.school_id=new.school_id)
    and not exists (select from enrollments e where e.student_id=new.student_id and e.school_id=new.school_id) then
    raise check_violation using message = 'Pupil has no record in this school';
  end if;
  return new;
end $$;

do $$
declare
  tab text;
begin
  foreach tab in array array['student_private','guardians','class_group_members',
    'message_threads','public_documents','disciplinary_cases'] loop
    execute format('create trigger pupil_scope before insert or update of student_id,school_id on %I
      for each row execute function app.check_pupil_scope(%L)',tab,'school');
  end loop;
end $$;
create trigger pupil_scope before insert or update on exam_registrations
for each row execute function app.check_pupil_scope('exam');

create function app.authenticated_sync_session(p_session uuid,p_token text)
returns sessions language plpgsql set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise invalid_transaction_state using message = 'Sync requires READ COMMITTED to observe session revocation';
  end if;
  return app.authenticated_session(p_session,p_token,'staff');
end $$;

-- Accept authenticated, signature-verified envelopes. The sync service verifies the
-- ECDSA signature and applies the operation in the same transaction as its outcome.
create function app.ingest_sync_envelope(
  p_school uuid, p_year uuid, p_op uuid, p_device uuid, p_seq bigint,
  p_signature bytea, p_payload jsonb, p_client_time timestamptz, p_session uuid, p_token text
) returns sync_envelopes language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  authenticated sessions%rowtype := app.authenticated_sync_session(p_session,p_token);
  state app.device_state%rowtype;
  existing sync_envelopes%rowtype;
  prior_year uuid;
  received timestamptz := clock_timestamp();
  effective timestamptz;
begin
  -- Hold the year row before device state. Terminal committed replays need only read it.
  perform from school_years where id=p_year for share;
  if authenticated.device_id is distinct from p_device then
    raise invalid_authorization_specification using message = 'Session does not belong to the sync device';
  end if;
  perform from devices where id=p_device and revoked_at is null for share;
  if not found then
    raise invalid_authorization_specification using message = 'Unknown or revoked sync device';
  end if;
  if not exists (select from memberships m where m.user_id=authenticated.user_id and m.school_id=p_school
    and m.active and m.role in ('teacher','class_teacher','coordinator','director','pedagogue','secretary')) then
    raise insufficient_privilege using message = 'Device has no staff membership in this school';
  end if;

  insert into app.device_state(device_id) values(p_device) on conflict do nothing;
  select * into state from app.device_state where device_id=p_device for update;
  perform app.authenticated_sync_session(p_session,p_token);

  select school_year_id into prior_year from app.sync_operation_keys where op_id=p_op;
  if found then
    select * into existing from sync_envelopes where school_year_id=prior_year and op_id=p_op;
    if not found or (existing.school_id, existing.school_year_id, existing.device_id, existing.client_seq,
        existing.signature, existing.payload, existing.client_time)
        is distinct from (p_school, p_year, p_device, p_seq, p_signature, p_payload, p_client_time) then
      raise unique_violation using message = 'Operation ID was already used for a different envelope';
    end if;
    return existing;
  end if;

  perform app.require_writable_year(p_year);
  if p_seq is distinct from state.last_client_seq + 1 then
    raise check_violation using message = 'Expected the next contiguous client sequence';
  end if;
  insert into app.sync_operation_keys (op_id, school_year_id, device_id, client_seq)
  values (p_op, p_year, p_device, p_seq);
  effective := case when state.last_online_sync_at is not null
                    and p_client_time between greatest(state.last_online_sync_at,received - interval '72 hours')
                    and least(state.last_online_sync_at + interval '72 hours', received)
                    then p_client_time else received end;
  insert into sync_envelopes (school_id, school_year_id, op_id, device_id, client_seq, signature, payload,
    client_time, received_at, effective_at, session_id)
  values (p_school, p_year, p_op, p_device, p_seq, p_signature, p_payload, p_client_time, received, effective,p_session)
  returning * into existing;
  update app.device_state set last_client_seq=p_seq,last_seen_at=received where device_id=p_device;
  return existing;
end $$;

create function app.require_sync_outcome() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if exists (select from sync_envelopes where (school_year_id,op_id)=(new.school_year_id,new.op_id)
    and status='received') then
    raise check_violation using message = 'A committed sync receipt needs a terminal outcome';
  end if;
  return null;
end $$;
create constraint trigger terminal_sync after insert on sync_envelopes
deferrable initially deferred for each row execute function app.require_sync_outcome();

create function app.finish_sync_operation(p_year uuid,p_operation uuid,p_status text,p_reason text default null)
returns void language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if p_status is null or p_status not in ('applied','conflict','rejected') then
    raise invalid_parameter_value using message = 'Invalid terminal sync outcome';
  end if;
  update sync_envelopes set status=p_status,conflict_reason=p_reason,
    applied_at=case when p_status='applied' then clock_timestamp() end
  where school_year_id=p_year and op_id=p_operation and status='received'
    and received_xid=pg_current_xact_id_if_assigned();
  if not found then raise check_violation using message = 'No unsettled receipt in this transaction'; end if;
end $$;

create function app.complete_device_sync(p_device uuid,p_session uuid,p_token text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  authenticated sessions%rowtype := app.authenticated_sync_session(p_session,p_token);
begin
  if authenticated.device_id is distinct from p_device then
    raise invalid_authorization_specification using message = 'Session does not belong to the sync device';
  end if;
  perform from devices where id=p_device and revoked_at is null for share;
  if not found then
    raise invalid_authorization_specification using message = 'Unknown or revoked sync device';
  end if;
  insert into app.device_state(device_id,last_online_sync_at) values (p_device,clock_timestamp())
  on conflict (device_id) do update set last_online_sync_at=excluded.last_online_sync_at;
end $$;

create function app.begin_sync_operation(p_year uuid,p_operation uuid,p_session uuid,p_token text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  authenticated sessions%rowtype := app.authenticated_sync_session(p_session,p_token);
  school uuid;
begin
  select e.school_id into school from sync_envelopes e
  where e.school_year_id=p_year and e.op_id=p_operation and e.status='received'
    and e.received_xid=pg_current_xact_id_if_assigned()
    and e.session_id=p_session and e.device_id=authenticated.device_id;
  if not found then
    raise invalid_authorization_specification using message = 'No verified receipt for this session in this transaction';
  end if;
  perform app.set_request_context(authenticated.user_id,authenticated.id,authenticated.device_id,
    p_operation,'api_staff',least(authenticated.expires_at,statement_timestamp()+interval '30 seconds'),school);
end $$;

-- Use the same versioned bytes for the initial verification and jobs-side ECDSA re-check.
create function app.sync_signature_message(p_school uuid,p_year uuid,p_operation uuid,p_device uuid,
  p_seq bigint,p_client_time timestamptz,p_payload jsonb) returns bytea
language sql stable set search_path = pg_catalog, public, app, pg_temp as $$
  select convert_to(jsonb_build_array(1,p_school,p_year,p_operation,p_device,p_seq,
    extract(epoch from p_client_time),p_payload)::text,'UTF8')
$$;

create index on sync_envelopes (received_at,school_year_id,op_id) where status<>'received';

-- Jobs enumerate committed receipts independently of the sync service.
create view app.sync_signature_queue as
select school_year_id,op_id,received_at from sync_envelopes where status<>'received';

create function app.sync_signature_material(p_year uuid,p_operation uuid)
returns table (signed_digest bytea, signature bytea, public_key bytea)
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select sha256(app.sync_signature_message(e.school_id,e.school_year_id,e.op_id,e.device_id,
    e.client_seq,e.client_time,e.payload)),e.signature,d.public_key
  from sync_envelopes e join devices d on d.id=e.device_id
  where e.school_year_id=p_year and e.op_id=p_operation and e.status<>'received'
$$;

-- Also protects owner-executed workflows and cascades reached through the staff role.
create function app.enforce_sync_scope() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  context jsonb := app.request_context();
  scope uuid := (context->>8)::uuid;
  school_field text := tg_argv[0];
begin
  if scope is null or not exists (
    select from app.sync_operation_keys k join sync_envelopes e using (school_year_id,op_id)
    join sessions s on s.id=e.session_id join devices d on d.id=e.device_id
    where k.op_id=(context->>6)::uuid and e.status='received'
      and e.received_xid=pg_current_xact_id_if_assigned()
      and s.revoked_at is null and d.revoked_at is null and s.expires_at>statement_timestamp()
  ) or (tg_op<>'INSERT' and (to_jsonb(old)->>school_field)::uuid is distinct from scope) or
     (tg_op<>'DELETE' and (to_jsonb(new)->>school_field)::uuid is distinct from scope) then
    raise insufficient_privilege using message = 'Sync writes must stay in the envelope school';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;

create function app.audit_hash(row_data audit_log) returns bytea language sql stable
set search_path = pg_catalog, public, app, pg_temp as $$
  select case row_data.hash_version when 2 then
    sha256(row_data.prev_hash || convert_to(jsonb_build_array(
      row_data.hash_version,row_data.id,row_data.stream_kind,row_data.stream_id,
      row_data.school_id,row_data.school_year_id,row_data.actor_id,row_data.session_id,
      row_data.device_id,row_data.operation_id,row_data.table_name,row_data.row_id,
      row_data.action,extract(epoch from row_data.at),encode(row_data.payload_hash,'hex'))::text,'UTF8'))
    end
$$;

create function app.set_audit_hash() returns trigger language plpgsql
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  new.hash := app.audit_hash(new);
  return new;
end $$;
create trigger audit_hash before insert on audit_log for each row execute function app.set_audit_hash();

create function app.flush_audit() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  item app.audit_pending%rowtype;
  year_key_value uuid;
  genesis constant bytea := decode(repeat('00',32),'hex');
  previous bytea;
  tip bytea;
  tip_id bigint;
begin
  -- Pending rows are drained before commit, or discarded on rollback.
  -- Each backend can have only one transaction with pending rows.
  for item in
    with pending as (delete from app.audit_pending where backend_pid=new.backend_pid returning *)
    select * from pending order by stream_kind,stream_id,school_year_id nulls first,id
  loop
    year_key_value := coalesce(item.school_year_id,'00000000-0000-0000-0000-000000000000');
    insert into app.audit_heads(stream_kind,stream_id,year_key,hash)
    values (item.stream_kind,item.stream_id,year_key_value,genesis)
    on conflict (stream_kind,stream_id,year_key) do nothing;
    select h.hash into previous from app.audit_heads h
    where (h.stream_kind,h.stream_id,h.year_key)=(item.stream_kind,item.stream_id,year_key_value) for update;
    insert into audit_log (stream_kind,stream_id,school_id,school_year_id,actor_id,session_id,device_id,operation_id,
      table_name,row_id,action,payload,payload_hash,at,prev_hash)
    values (item.stream_kind,item.stream_id,item.school_id,item.school_year_id,item.actor_id,
      item.session_id,item.device_id,item.operation_id,item.table_name,item.row_id,item.action,
      item.payload,item.payload_hash,item.at,previous)
    returning id,hash into tip_id,tip;
    update app.audit_heads set last_id=tip_id,hash=tip
    where (stream_kind,stream_id,year_key)=(item.stream_kind,item.stream_id,year_key_value);
  end loop;
  return null;
end $$;
create constraint trigger flush_audit after insert on app.audit_pending
deferrable initially deferred for each row execute function app.flush_audit();

create function app.write_audit() returns trigger language plpgsql security definer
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
    'secret_ciphertext','token_hash','ip_hash','invite_token_hash','credential_id','public_key'];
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

create function app.audit_leaf(p_year uuid) returns regclass language sql stable
set search_path = pg_catalog, public, app, pg_temp as $$
  select case when p_year is null then 'audit_log_unassigned'::regclass
    else to_regclass('public.audit_log_y'||replace(p_year::text,'-','')) end
$$;

create function app.verify_audit_chain(p_scope uuid,p_year uuid,p_stream text default 'staff')
returns boolean language plpgsql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  row_data audit_log%rowtype;
  expected bytea := decode(repeat('00',32),'hex');
  last_id bigint;
  head app.audit_heads%rowtype;
  audit_leaf regclass := app.audit_leaf(p_year);
  anchors_match boolean;
begin
  if audit_leaf is null then return false; end if;
  select * into head from app.audit_heads
  where stream_kind=p_stream and stream_id=p_scope
    and year_key=coalesce(p_year,'00000000-0000-0000-0000-000000000000');
  if not found or not exists (
    select from audit_anchors a
    where a.stream_kind=p_stream and a.stream_id=p_scope and a.school_year_id is not distinct from p_year
      and a.published_at between statement_timestamp()-interval '24 hours' and statement_timestamp()
  ) then return false; end if;

  for row_data in execute format(
    'select (jsonb_populate_record(null::public.audit_log,to_jsonb(l))).*
      from %s l where stream_kind=$1 and stream_id=$2 order by id',audit_leaf) using p_stream,p_scope loop
    if row_data.prev_hash is distinct from expected or row_data.hash is distinct from app.audit_hash(row_data)
      or (row_data.payload is not null and row_data.payload_hash <>
        sha256(convert_to(row_data.payload::text,'UTF8'))) then
      return false;
    end if;
    expected := row_data.hash;
    last_id := row_data.id;
  end loop;
  execute format('select not exists (
    select from audit_anchors a
    where a.stream_kind=$1 and a.stream_id=$2 and a.school_year_id is not distinct from $3 and not exists (
      select from %s l where l.stream_kind=$1 and l.stream_id=$2 and l.id=a.audit_id and l.hash=a.hash))',audit_leaf)
    into anchors_match using p_stream,p_scope,p_year;
  return head.last_id is not distinct from last_id and head.hash is not distinct from expected and anchors_match;
end $$;

create function app.validate_audit_anchor() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  audit_leaf regclass := app.audit_leaf(new.school_year_id);
  matches boolean;
begin
  if audit_leaf is not null then
    execute format('select exists (select from %s where stream_kind=$1 and stream_id=$2 and id=$3 and hash=$4)',
      audit_leaf) into matches using new.stream_kind,new.stream_id,new.audit_id,new.hash;
  end if;
  if matches is distinct from true then
    raise check_violation using message = 'Audit anchor must match its stored chain entry';
  end if;
  if new.published_at>clock_timestamp() then
    raise check_violation using message = 'Publication must have already occurred';
  end if;
  if tg_op='UPDATE' and old.published_at is not null and
     (new.published_at,new.publication_uri) is distinct from (old.published_at,old.publication_uri) then
    raise check_violation using message = 'Published anchors are immutable';
  end if;
  return new;
end $$;
create trigger validate_audit_anchor before insert or update on audit_anchors
  for each row execute function app.validate_audit_anchor();

create function app.refresh_student_subject(
  p_school uuid, p_year uuid, p_class uuid, p_student uuid, p_subject uuid
) returns void language sql
set search_path = pg_catalog, public, app, pg_temp as $$
  with recursive superseded(id) as (
    select g.corrects_grade_id from grades g join schools s on s.id=g.school_id
    where g.school_year_id=p_year and g.school_id=p_school and g.class_id=p_class
      and g.student_id=p_student and g.subject_id=p_subject and not s.corrected_grade_counts
      and g.deleted_at is null and g.corrects_grade_id is not null
    union
    select g.corrects_grade_id from superseded x join grades g on (g.school_year_id,g.id)=(p_year,x.id)
    where g.corrects_grade_id is not null
  )
  insert into student_subject_summary
    (school_id,school_year_id,class_id,student_id,subject_id,grade_count,numeric_grade_count,average)
  select p_school,p_year,p_class,p_student,p_subject,count(*),count(g.value),round(avg(g.value),2)
  from grades g join schools s on s.id=g.school_id
  where g.school_id=p_school and g.school_year_id=p_year and g.class_id=p_class
    and g.student_id=p_student and g.subject_id=p_subject and g.deleted_at is null
    and not exists (select from superseded x where x.id=g.id)
  on conflict (school_year_id,student_id,class_id,subject_id) do update
    set grade_count=excluded.grade_count, numeric_grade_count=excluded.numeric_grade_count, average=excluded.average
$$;

create function app.refresh_grade_summary() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if tg_op<>'DELETE' then
    insert into student_subject_summary(school_id,school_year_id,class_id,student_id,subject_id,grade_count,numeric_grade_count)
    values (new.school_id,new.school_year_id,new.class_id,new.student_id,new.subject_id,0,0)
    on conflict do nothing;
    perform from student_subject_summary s where (s.school_year_id,s.class_id,s.student_id,s.subject_id)=
      (new.school_year_id,new.class_id,new.student_id,new.subject_id) for update;
  end if;
  if tg_op='DELETE' then
    perform from student_subject_summary s where (s.school_year_id,s.class_id,s.student_id,s.subject_id)=
      (old.school_year_id,old.class_id,old.student_id,old.subject_id) for update;
  end if;
  if tg_op<>'INSERT' and (tg_op='DELETE' or
      (old.school_year_id,old.class_id,old.student_id,old.subject_id) is distinct from
      (new.school_year_id,new.class_id,new.student_id,new.subject_id)) then
    perform app.refresh_student_subject(old.school_id,old.school_year_id,old.class_id,old.student_id,old.subject_id);
  end if;
  if tg_op<>'DELETE' then
    perform app.refresh_student_subject(new.school_id,new.school_year_id,new.class_id,new.student_id,new.subject_id);
  end if;
  return null;
end $$;
create trigger z_refresh_summary after insert or update or delete on grades
for each row execute function app.refresh_grade_summary();

create function app.refresh_school_summaries() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  subject_summary student_subject_summary%rowtype;
begin
  for subject_summary in select * from student_subject_summary where school_id=new.id loop
    perform app.refresh_student_subject(subject_summary.school_id,subject_summary.school_year_id,
      subject_summary.class_id,subject_summary.student_id,subject_summary.subject_id);
  end loop;
  return null;
end $$;
create trigger z_refresh_school_summaries after update of corrected_grade_counts on schools
for each row when (new.corrected_grade_counts is distinct from old.corrected_grade_counts)
execute function app.refresh_school_summaries();

create function app.assign_timetable_slot() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  select t.teacher_id,t.group_id into new.teacher_id,new.group_id from teaching_assignments t
  where (t.school_id,t.class_id,t.id)=(new.school_id,new.class_id,new.assignment_id) for share;
  if not found then raise foreign_key_violation using message = 'Unknown timetable assignment'; end if;
  return new;
end $$;
create trigger timetable_assignment before insert or update on timetable_slots
for each row execute function app.assign_timetable_slot();

create function app.enforce_staff_assignment() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  assigned uuid;
  previous uuid;
begin
  if tg_table_name='classes' then
    assigned := new.class_teacher_id;
    if tg_op='UPDATE' then previous := old.class_teacher_id; end if;
    if assigned is not distinct from previous then return new; end if;
    if assigned is not null and not exists (select from memberships m where
        (m.school_id,m.user_id,m.role)=(new.school_id,assigned,'class_teacher'::member_role) and m.active) then
      raise check_violation using message = 'A class teacher requires an active school membership';
    end if;
  else
    assigned := new.teacher_id;
    if tg_op='UPDATE' then
      if (new.teacher_id,new.class_id,new.subject_id,new.group_id) is not distinct from
         (old.teacher_id,old.class_id,old.subject_id,old.group_id) then return new; end if;
      if exists (select from timetable_slots where assignment_id=old.id)
        or exists (select from lessons where assignment_id=old.id) then
        raise check_violation using message = 'A scheduled teaching assignment is immutable';
      end if;
    end if;
  end if;
  if assigned=app.current_user() then
    raise insufficient_privilege using message = 'Staff cannot assign themselves';
  end if;
  return new;
end $$;
create trigger prevent_self_class_assignment before insert or update of class_teacher_id on classes
for each row execute function app.enforce_staff_assignment();
create trigger prevent_self_teaching_assignment before insert or update on teaching_assignments
for each row execute function app.enforce_staff_assignment();

create function app.notify_class_teacher_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  previous uuid;
begin
  if tg_op='UPDATE' then previous := old.class_teacher_id; end if;
  if previous is not distinct from new.class_teacher_id then return null; end if;
  delete from app.class_health_confirmations where class_id=new.id;
  insert into notifications(school_id,user_id,kind,payload,dedupe_key)
  select new.school_id,recipient,'class_teacher_changed',
    jsonb_build_object('class_id',new.id,'previous',previous,'assigned',new.class_teacher_id),
    'class_teacher_changed:'||pg_catalog.gen_random_uuid()
  from (select previous as recipient union select new.class_teacher_id
    union select m.user_id from memberships m where m.school_id=new.school_id and m.active and m.role='director') x
  where recipient is not null;
  return null;
end $$;
create trigger notify_class_teacher_change after insert or update of class_teacher_id on classes
for each row execute function app.notify_class_teacher_change();

create function app.check_exam_period() returns trigger
language plpgsql set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if tg_op='UPDATE' and new.status is distinct from old.status and
     (old.status,new.status) not in (('planned','open'),('planned','cancelled'),('open','closed'),('open','cancelled')) then
    raise check_violation using message = 'Invalid exam period transition';
  end if;
  return new;
end $$;
create trigger exam_period_transition before update of status on exam_periods
for each row execute function app.check_exam_period();

create function app.check_exam_result() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if not exists (select from exam_registrations r where
    (r.school_id,r.period_id,r.student_id)=(new.school_id,new.period_id,new.student_id)) then
    raise foreign_key_violation using message = 'Exam result requires a registration';
  end if;
  if not exists (select from exam_periods p where p.id=new.period_id and p.school_id=new.school_id
      and p.status='open' for share) then
    raise check_violation using message = 'Exam results require an open exam period';
  end if;
  return new;
end $$;
create trigger exam_result_period before insert or update on exam_results
for each row execute function app.check_exam_result();

create function app.check_public_document() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if tg_op='UPDATE' then
    if old.status<>'issued' or new.status<>'cancelled' then
      raise check_violation using message = 'Document cancellation is final';
    end if;
    return new;
  end if;
  if new.status<>'issued' then raise check_violation using message = 'Documents must be issued first'; end if;
  if app.current_user() is not null then
    new.issued_by := app.current_user();
    new.issued_at := statement_timestamp();
  end if;
  if new.cancels_id is not null then
    if not exists (select from public_documents d join document_serials old_serial on old_serial.id=d.document_serial_id
      join document_serials new_serial on new_serial.id=new.document_serial_id
      where d.id=new.cancels_id and d.school_id=new.school_id and d.student_id=new.student_id
        and old_serial.form_type=new_serial.form_type and d.status='issued') then
      raise check_violation using message = 'Replacement requires an issued document for the same pupil and form';
    end if;
    update public_documents set status='cancelled' where id=new.cancels_id and status='issued';
    if not found then raise check_violation using message = 'Document already cancelled'; end if;
  end if;
  return new;
end $$;
create trigger document_lifecycle before insert or update on public_documents
for each row execute function app.check_public_document();

create function app.written_tests_limit() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  week_start date := date_trunc('week', new.test_date::timestamp)::date;
begin
  perform pg_advisory_xact_lock(hashtextextended('written:' || new.class_id::text || ':' || week_start::text, 0));
  if (select count(*) from written_tests w where w.class_id=new.class_id and w.id<>new.id
      and w.test_date>=week_start and w.test_date<week_start+7) >= 3 then
    raise check_violation using message = 'Class already has three written tests that week';
  end if;
  return new;
end $$;
create unique index on written_tests (class_id, test_date);
create trigger written_tests_limit before insert or update on written_tests
  for each row execute function app.written_tests_limit();

create function app.notify_guardians() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  insert into notifications (school_id, user_id, student_id, kind, payload, dedupe_key)
  select new.school_id, recipient.user_id, new.student_id, tg_argv[0],
    jsonb_build_object('row_id', new.id, 'school_year_id', new.school_year_id),
    tg_argv[0] || ':' || new.school_year_id || ':' || new.id
  from (select g.user_id from guardians g join memberships m using (school_id,user_id)
        where g.student_id=new.student_id and g.school_id=new.school_id
          and g.accepted_at is not null and g.access_enabled and m.role='guardian' and m.active
        union
        select s.user_id from students s join memberships m on m.user_id=s.user_id and m.school_id=new.school_id
        where s.id=new.student_id and m.role='student' and m.active) recipient
  on conflict (user_id, dedupe_key) do nothing;
  return null;
end $$;
create trigger z_notify_grade after insert on grades for each row execute function app.notify_guardians('grade');
create trigger z_notify_absence after insert on absences for each row execute function app.notify_guardians('absence');

-- Authorization helpers query memberships and relationships without recursing into RLS.
create function app.is_staff(p_school uuid) returns boolean language sql stable
set search_path = pg_catalog, public, app, pg_temp as $$
  select app.has_role(p_school,'teacher','class_teacher','pedagogue','secretary','coordinator','director')
$$;

create function app.is_school_admin(p_school uuid) returns boolean language sql stable
set search_path = pg_catalog, public, app, pg_temp as $$
  select app.has_role(p_school,'coordinator','director')
$$;

create function app.is_registrar(p_school uuid) returns boolean language sql stable
set search_path = pg_catalog, public, app, pg_temp as $$
  select app.has_role(p_school,'secretary','coordinator','director')
$$;

create function app.is_staff_anywhere() returns boolean language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from memberships m where m.user_id=app.current_user() and m.active and m.school_id is not null
    and m.role in ('teacher','class_teacher','pedagogue','secretary','coordinator','director'))
$$;

create function app.is_class_teacher(p_class uuid) returns boolean language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from classes c where c.id=p_class and c.class_teacher_id=app.current_user()
    and app.has_role(c.school_id,'class_teacher'))
$$;

create function app.teaches(p_class uuid, p_subject uuid) returns boolean language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from teaching_assignments t where t.class_id=p_class
    and (p_subject is null or t.subject_id=p_subject)
    and t.teacher_id=app.current_user() and app.has_role(t.school_id,'teacher','class_teacher'))
$$;

create function app.owns_assignment(p_assignment uuid) returns boolean language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from teaching_assignments t where t.id=p_assignment
    and t.teacher_id=app.current_user() and app.has_role(t.school_id,'teacher','class_teacher'))
$$;

create function app.my_school_ids(p_roles member_role[]) returns setof uuid
language plpgsql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  actor uuid := app.current_user();
begin
  return query select distinct m.school_id from memberships m
    where m.user_id=actor and m.active and m.school_id is not null and m.role=any(p_roles);
end $$;

create function app.readable_staff_membership_ids() returns setof uuid
language plpgsql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  actor uuid := app.current_user();
begin
  return query
    with scope as (
      select m.school_id,bool_or(m.role in ('secretary','coordinator','director')) as registrar
      from memberships m where m.user_id=actor and m.active and m.school_id is not null
        and m.role in ('teacher','class_teacher','pedagogue','secretary','coordinator','director')
      group by m.school_id
    )
    select m.id from scope join memberships m on m.school_id=scope.school_id
    where scope.registrar or m.user_id=actor;
end $$;

create function app.my_class_teacher_ids() returns setof uuid
language plpgsql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  actor uuid := app.current_user();
begin
  return query select c.id from classes c join memberships m
    on m.school_id=c.school_id and m.user_id=c.class_teacher_id
    where c.class_teacher_id=actor and m.active and m.role='class_teacher';
end $$;

create function app.my_assignments() returns table (assignment_id uuid,class_id uuid,subject_id uuid,group_id uuid)
language plpgsql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  actor uuid := app.current_user();
begin
  return query select t.id,t.class_id,t.subject_id,t.group_id from teaching_assignments t
    where t.teacher_id=actor and exists (
      select from memberships m where m.school_id=t.school_id and m.user_id=t.teacher_id
        and m.active and m.role in ('teacher','class_teacher'));
end $$;

create function app.my_group_pupils() returns table (class_id uuid,subject_id uuid,student_id uuid)
language plpgsql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  return query select t.class_id,t.subject_id,g.student_id from app.my_assignments() t
    join class_group_members g on g.group_id=t.group_id;
end $$;

create function app.teaches_pupil(p_class uuid,p_subject uuid,p_student uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from app.my_assignments() t where t.class_id=p_class
    and (p_subject is null or t.subject_id=p_subject)
    and (t.group_id is null or exists (select from class_group_members g
      where g.group_id=t.group_id and g.student_id=p_student)))
$$;

create function app.readable_pupils() returns table (school_id uuid,student_id uuid)
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp set timezone = 'Europe/Belgrade' as $$
  select e.school_id,e.student_id from enrollments e
  where e.status='active' and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
    and (e.school_id in (select app.my_school_ids(array['pedagogue','secretary','coordinator','director']::member_role[]))
      or e.class_id in (select app.my_class_teacher_ids())
      or exists (select from app.my_assignments() t where t.class_id=e.class_id and
        (t.group_id is null or exists (select from class_group_members g
          where g.group_id=t.group_id and g.student_id=e.student_id))))
$$;

create function app.is_pupil_class_teacher(p_school uuid,p_student uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp set timezone = 'Europe/Belgrade' as $$
  select exists (select from enrollments e where (e.school_id,e.student_id)=(p_school,p_student)
    and e.status='active' and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
    and app.is_class_teacher(e.class_id))
$$;

create function app.class_teacher_notes(p_school uuid,p_student uuid) returns text
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select p.class_teacher_notes from student_private p where (p.school_id,p.student_id)=(p_school,p_student)
    and app.is_pupil_class_teacher(p_school,p_student)
$$;

create function app.set_class_teacher_notes(p_school uuid,p_student uuid,p_notes text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if not app.is_pupil_class_teacher(p_school,p_student) then
    raise insufficient_privilege using message = 'Private notes require the pupil class teacher';
  end if;
  insert into student_private(school_id,student_id,class_teacher_notes) values (p_school,p_student,p_notes)
  on conflict (school_id,student_id) do update set class_teacher_notes=excluded.class_teacher_notes;
end $$;

create function app.can_enroll_here(p_school uuid,p_student uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select app.is_registrar(p_school) and exists (select from students where id=p_student and school_id=p_school)
$$;

create function app.propose_student_transfer(p_student uuid,p_class uuid,p_date date) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp set timezone = 'Europe/Belgrade' as $$
declare
  source students%rowtype;
  destination classes%rowtype;
  proposal uuid;
begin
  select * into source from students where id=p_student;
  select * into destination from classes where id=p_class;
  if source.id is null or destination.id is null or source.school_id=destination.school_id
     or not app.is_registrar(source.school_id) then
    raise insufficient_privilege using message = 'A transfer requires the source school registrar and a destination class';
  end if;
  if p_date is null or p_date>current_date or not exists (
    select from school_years where id=destination.school_year_id and p_date between starts_on and ends_on
  ) then raise check_violation using message = 'Transfer date must be in the destination school year'; end if;
  if not exists (
    select from enrollments e where (e.school_id,e.student_id)=(source.school_id,source.id)
      and e.status='active' and e.enrolled_on<p_date and (e.left_on is null or e.left_on>=p_date)
  ) then raise check_violation using message = 'No active source enrollment for transfer'; end if;
  insert into student_transfers(school_id,student_id,destination_school_id,destination_class_id,transfer_date,proposed_by)
  values(source.school_id,p_student,destination.school_id,p_class,p_date,app.current_user()) returning id into proposal;
  return proposal;
end $$;

-- The caller sees the pupil's identity and source class only while they can act on the proposal.
create function app.pending_student_transfer(p_transfer uuid)
returns table (first_name text,last_name text,source_class_label text,source_grade_level smallint)
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select s.first_name,s.last_name,source_class.label,source_class.grade_level
  from student_transfers t join students s on (s.id,s.school_id)=(t.student_id,t.school_id)
  join lateral (
    select c.label,c.grade_level from enrollments e join classes c on c.id=e.class_id
    where (e.school_id,e.student_id)=(t.school_id,t.student_id)
      and e.status='active' and e.enrolled_on<t.transfer_date and (e.left_on is null or e.left_on>=t.transfer_date)
  ) source_class on true
  where t.id=p_transfer and t.accepted_at is null and t.closed_at is null
    and t.created_at+interval '720 hours'>statement_timestamp() and app.is_registrar(t.destination_school_id)
$$;

create function app.close_student_transfer(p_transfer uuid,p_action text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  proposal student_transfers%rowtype;
begin
  if p_action is null or p_action not in ('withdrawn','rejected') then
    raise invalid_parameter_value using message = 'Use withdrawn or rejected';
  end if;
  select * into proposal from student_transfers where id=p_transfer for update;
  if not found or not app.is_registrar(case p_action when 'withdrawn' then proposal.school_id
                                       else proposal.destination_school_id end) then
    raise insufficient_privilege using message = 'Only the registrar on the acting side may close this proposal';
  end if;
  if proposal.accepted_at is not null or proposal.closed_at is not null
     or proposal.created_at+interval '720 hours'<=clock_timestamp() then
    raise check_violation using message = 'The transfer is no longer pending';
  end if;
  update student_transfers set closed_action=p_action,closed_by=app.current_user(),closed_at=clock_timestamp()
  where id=p_transfer;
end $$;

create function app.accept_student_transfer(p_transfer uuid) returns void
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
    raise check_violation using message = 'Source register has entries on or after the transfer date';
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

create function app.issue_guardian_invite(p_school uuid,p_student uuid,p_email text,p_relation text,p_hash bytea)
returns uuid language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  invite uuid;
  issued timestamptz := clock_timestamp();
begin
  if not app.is_registrar(p_school) then
    raise insufficient_privilege using message = 'Guardian invites require a school registrar';
  end if;
  perform from students where id=p_student and school_id=p_school for share;
  if not found then raise check_violation using message = 'Pupil must belong to the inviting school'; end if;
  if p_hash is null or octet_length(p_hash)<>32 or coalesce(btrim(p_email),'')='' then
    raise invalid_parameter_value using message = 'A delivery address and SHA-256 token hash are required';
  end if;
  insert into guardians(school_id,student_id,invite_email,relation,invited_at,invite_token_hash,invite_expires_at)
  values(p_school,p_student,lower(btrim(p_email)),p_relation,issued,p_hash,issued+interval '72 hours')
  on conflict (school_id,student_id,invite_email) do update set invited_at=excluded.invited_at,
    invite_token_hash=excluded.invite_token_hash,invite_expires_at=excluded.invite_expires_at,relation=excluded.relation
  where guardians.school_id=excluded.school_id and guardians.accepted_at is null and guardians.user_id is null
  returning id into invite;
  if not found then raise check_violation using message = 'This guardian association cannot be invited again'; end if;
  return invite;
end $$;

create function app.accept_guardian_invite(p_token text,p_session uuid,p_session_token text,p_verified_email text)
returns uuid language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  authenticated sessions%rowtype := app.authenticated_session(p_session,p_session_token,'parent');
  invite guardians%rowtype;
  token_hash bytea := sha256(convert_to(p_token,'UTF8'));
begin
  select * into invite from guardians where invite_token_hash=token_hash
    and user_id is null and accepted_at is null and access_enabled and invite_expires_at>clock_timestamp()
    and invite_email=lower(btrim(p_verified_email));
  if not found then
    raise invalid_authorization_specification using message = 'Invalid or expired guardian invite';
  end if;
  -- Match the issuer's lock order. Serialize with transfers before consuming the token.
  perform from students where id=invite.student_id and school_id=invite.school_id for share;
  if not found then
    raise invalid_authorization_specification using message = 'Invalid or expired guardian invite';
  end if;
  select g.* into invite from guardians g where g.id=invite.id and g.invite_token_hash=token_hash
    and g.user_id is null and g.accepted_at is null and g.access_enabled for update;
  if not found or invite.invite_expires_at<=clock_timestamp() then
    raise invalid_authorization_specification using message = 'Invalid or expired guardian invite';
  end if;
  perform app.set_request_context(authenticated.user_id,authenticated.id,authenticated.device_id,
    null,'svc_auth',authenticated.expires_at);
  insert into memberships(school_id,user_id,role) values(invite.school_id,authenticated.user_id,'guardian')
  on conflict (school_id,region_id,user_id,role) do nothing;
  if not app.has_role(invite.school_id,'guardian') then
    raise insufficient_privilege using message = 'Guardian membership has been disabled';
  end if;
  update guardians set user_id=authenticated.user_id,accepted_at=clock_timestamp(),
    invite_token_hash=null,invite_expires_at=null where id=invite.id;
  return invite.id;
end $$;

create function app.is_guardian_of(p_student uuid, p_school uuid) returns boolean language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from guardians g where g.student_id=p_student and g.user_id=app.current_user()
    and (p_school is null or g.school_id=p_school)
    and g.accepted_at is not null and g.access_enabled
    and app.has_role(g.school_id,'guardian'))
$$;

create function app.parent_pupils() returns table (school_id uuid,student_id uuid)
language plpgsql stable security definer rows 4 set search_path = pg_catalog, public, app, pg_temp as $$
declare
  actor uuid := app.current_user();
begin
  return query
    select g.school_id,g.student_id from guardians g
    join memberships m on m.user_id=g.user_id and m.school_id=g.school_id and m.active and m.role='guardian'
    where g.user_id=actor and g.accepted_at is not null and g.access_enabled
    union
    select m.school_id,s.id from students s join memberships m on m.user_id=s.user_id and m.active and m.role='student'
    where s.user_id=actor and (m.school_id=s.school_id or exists (
      select from enrollments e where e.student_id=s.id and e.school_id=m.school_id));
end $$;

create function app.within_edit_window(p_school uuid, p_created timestamptz) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select coalesce((
      select e.effective_at from app.sync_operation_keys k
      join sync_envelopes e on e.school_year_id=k.school_year_id and e.op_id=k.op_id
      join devices d on d.id=e.device_id
      where k.op_id=(app.request_context()->>6)::uuid and e.school_id=p_school
        and e.received_xid=pg_current_xact_id_if_assigned() and e.status='received'
        and d.id=(app.request_context()->>5)::uuid and d.revoked_at is null and e.effective_at>=p_created
    ), statement_timestamp()) <= p_created + make_interval(mins => s.edit_window_minutes)
  from schools s where s.id=p_school
$$;

create function app.approved_change(p_school uuid,p_year uuid,p_kind text,p_row uuid,p_action text)
returns boolean language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from change_requests r where r.school_id=p_school and r.school_year_id=p_year
    and case p_kind when 'lesson' then r.lesson_id when 'grade' then r.grade_id when 'absence' then r.absence_id end=p_row
    and r.status='approved' and r.action=p_action and r.requested_by=app.current_user()
    and r.decided_at>statement_timestamp()-interval '7 days')
$$;

create function app.consume_change(p_school uuid,p_year uuid,p_kind text,p_row uuid,p_action text)
returns void language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  update change_requests r set status='applied'
  where r.school_year_id=p_year and r.id=(
    select c.id from change_requests c where c.school_year_id=p_year and c.school_id=p_school
      and case p_kind when 'lesson' then c.lesson_id when 'grade' then c.grade_id when 'absence' then c.absence_id end=p_row
      and c.status='approved' and c.action=p_action and c.requested_by=app.current_user()
      and c.decided_at>statement_timestamp()-interval '7 days'
    order by c.decided_at,c.id limit 1 for update
  ) and r.status='approved';
  if not found then
    raise insufficient_privilege using message = 'A current, unused approval for this action is required';
  end if;
end $$;

create function app.enforce_register_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  actor uuid := app.current_user();
  changes text;
begin
  if actor is null then return new; end if;
  changes := case when new.deleted_at is not null then 'delete' else 'correct' end;
  if tg_argv[0]='absence' then
    if changes='correct' then
      if not app.can_justify(old.school_id,old.school_year_id,old.id,false) then
        raise insufficient_privilege using message = 'An absence decision requires the class teacher';
      end if;
      if old.deleted_at is not null or old.status<>'unresolved' or new.status='unresolved' then
        raise check_violation using message = 'An absence can only be decided once';
      end if;
      new.decided_by := actor;
      new.decided_at := statement_timestamp();
      return new;
    end if;
  elsif tg_argv[0]='lesson' then
    if new.lesson_date is distinct from old.lesson_date then
      raise check_violation using message = 'A recorded lesson date is immutable';
    end if;
  end if;
  if old.deleted_at is not null then
    raise check_violation using message = 'A deleted register entry is immutable';
  end if;
  if changes='delete' then
    if new.deleted_by is distinct from actor or
      (to_jsonb(new)-array['deleted_at','deleted_by','delete_reason','updated_at']) is distinct from
      (to_jsonb(old)-array['deleted_at','deleted_by','delete_reason','updated_at']) then
      raise check_violation using message = 'Deletion must be signed by the actor and change only deletion fields';
    end if;
    new.deleted_at := statement_timestamp();
  elsif new.deleted_by is not null then
    raise check_violation using message = 'Deletion fields require a deletion';
  end if;
  return new;
end $$;

create function app.consume_register_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  owner_in_window boolean;
begin
  if app.current_user() is null or (tg_argv[0]='absence' and new.deleted_at is null) then return null; end if;
  if tg_argv[0]='absence' then
    select app.owns_assignment(l.assignment_id) and old.status='unresolved'
      and app.within_edit_window(old.school_id,l.created_at)
    into owner_in_window from lessons l where l.school_year_id=old.school_year_id and l.id=old.lesson_id;
  elsif tg_argv[0]='lesson' then
    owner_in_window := old.teacher_id=app.current_user() and app.owns_assignment(old.assignment_id)
      and app.within_edit_window(old.school_id,old.created_at);
  else
    owner_in_window := old.teacher_id=app.current_user() and app.teaches_pupil(old.class_id,old.subject_id,old.student_id)
      and app.within_edit_window(old.school_id,old.created_at);
  end if;
  if owner_in_window is distinct from true then
    perform app.consume_change(old.school_id,old.school_year_id,tg_argv[0],old.id,
      case when new.deleted_at is not null then 'delete' else 'correct' end);
  end if;
  return null;
end $$;

create trigger b_lesson_change before update on lessons
  for each row execute function app.enforce_register_change('lesson');
create trigger b_grade_delete before update on grades
  for each row execute function app.enforce_register_change('grade');
create trigger b_absence_change before update on absences
  for each row execute function app.enforce_register_change('absence');
create trigger b_lesson_approval after update on lessons
  for each row execute function app.consume_register_change('lesson');
create trigger b_grade_approval after update on grades
  for each row execute function app.consume_register_change('grade');
create trigger b_absence_approval after update on absences
  for each row execute function app.consume_register_change('absence');

create function app.consume_grade_correction() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if app.current_user() is not null and new.corrects_grade_id is not null and not exists (
    select from grades g where (g.school_year_id,g.id)=(new.school_year_id,new.corrects_grade_id)
      and g.teacher_id=app.current_user() and app.within_edit_window(g.school_id,g.created_at)
  ) then
    perform app.consume_change(new.school_id,new.school_year_id,'grade',new.corrects_grade_id,'correct');
  end if;
  return null;
end $$;
create trigger b_grade_correction after insert on grades
  for each row execute function app.consume_grade_correction();

create function app.change_request_transition() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if new.status in ('approved','rejected') and old.status in ('pending','forwarded') then
    new.decided_at := statement_timestamp();
  elsif (old.status,new.status) not in (('pending','forwarded'),('approved','applied')) then
    raise check_violation using message = 'Invalid change request transition';
  end if;
  return new;
end $$;
create trigger b_change_transition before update on change_requests
  for each row execute function app.change_request_transition();

create function app.can_correct_grade(p_year uuid,p_grade uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from grades g where g.school_year_id=p_year and g.id=p_grade
    and ((g.teacher_id=app.current_user() and app.within_edit_window(g.school_id,g.created_at))
      or app.approved_change(g.school_id,g.school_year_id,'grade',g.id,'correct')))
$$;

create function app.can_see_thread(p_thread uuid,p_parent boolean,p_write boolean) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select app.request_role()=(case when p_parent then 'api_parent' else 'api_staff' end)::name
    and exists (select from message_threads t where t.id=p_thread and (not p_write or t.closed_at is null)
    and case when p_parent then
      t.parent_user_id=app.current_user() and app.is_guardian_of(t.student_id,t.school_id)
    else t.staff_user_id=app.current_user() and app.is_staff(t.school_id)
      and (not p_write or exists (select from app.readable_pupils() p
        where (p.school_id,p.student_id)=(t.school_id,t.student_id))) end)
$$;

create function app.can_justify(p_school uuid,p_year uuid,p_absence uuid,p_parent boolean) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select app.request_role()=(case when p_parent then 'api_parent' else 'api_staff' end)::name
    and exists (select from absences a join lessons l on l.school_id=a.school_id
    and l.school_year_id=a.school_year_id and l.id=a.lesson_id
    where a.school_id=p_school and a.school_year_id=p_year and a.id=p_absence and a.deleted_at is null
      and case when p_parent then
        a.status='unresolved' and l.deleted_at is null and app.is_guardian_of(a.student_id,a.school_id)
      else app.is_class_teacher(l.class_id) end)
$$;

alter table messages alter column sender_id set default app.current_user();
alter table justification_requests alter column requested_by set default app.current_user();

create function app.justification_public_key(p_school uuid,p_year uuid,p_absence uuid)
returns table (key_id uuid,public_key bytea)
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select k.key_id,k.public_key from app.health_keys k where k.school_id=p_school and k.active
    and app.can_justify(p_school,p_year,p_absence,true)
$$;

create function app.validate_health_ciphertext() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
declare
  recipient text;
begin
  if new.health_reason_ciphertext is not null then
    select pgp_key_id(k.public_key) into recipient from app.health_keys k
    where (k.school_id,k.key_id)=(new.school_id,new.key_id) and k.active for share;
    if recipient is null or octet_length(new.health_reason_ciphertext) not between 1 and 16384
       or pgp_key_id(new.health_reason_ciphertext) is distinct from recipient then
      raise check_violation using message = 'Health ciphertext must use the active school OpenPGP recipient';
    end if;
  end if;
  return new;
end $$;
create trigger validate_health_ciphertext before insert on justification_requests
for each row execute function app.validate_health_ciphertext();

create function app.confirm_class_teacher_health_access(p_class uuid,p_teacher uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  assigned classes%rowtype;
  actor uuid := app.current_user();
begin
  select * into assigned from classes where id=p_class for update;
  if not found or session_user<>'api_staff' or not app.has_role(assigned.school_id,'director') or actor=p_teacher then
    raise insufficient_privilege using message = 'A school director must confirm another person as class teacher';
  end if;
  if p_teacher is null or p_teacher is distinct from assigned.class_teacher_id then
    raise check_violation using message = 'Class teacher assignment has changed';
  end if;
  insert into app.class_health_confirmations(class_id,school_id,school_year_id,teacher_id,confirmed_by)
  values(assigned.id,assigned.school_id,assigned.school_year_id,p_teacher,actor)
  on conflict (class_id) do nothing;
end $$;

create function app.justification_health_ciphertext(p_year uuid,p_request uuid,p_key uuid)
returns bytea language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select j.health_reason_ciphertext from justification_requests j
  join absences a on (a.school_year_id,a.id)=(j.school_year_id,j.absence_id)
  join lessons l on (l.school_year_id,l.id)=(a.school_year_id,a.lesson_id)
  join app.class_health_confirmations c on c.class_id=l.class_id
  where j.school_year_id=p_year and j.id=p_request and j.key_id=p_key
    and session_user='api_staff' and c.teacher_id=app.current_user()
    and app.can_justify(j.school_id,j.school_year_id,j.absence_id,false)
$$;

create function app.decide_justification() returns trigger language plpgsql security definer
set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if old.status<>'pending' or new.status='pending' then
    raise check_violation using message = 'A justification request can only be decided once';
  end if;
  if app.current_user() is not null then
    new.decided_by := app.current_user();
    new.decided_at := statement_timestamp();
  end if;
  if new.status='approved' then
    update absences set status='justified',decided_by=new.decided_by,decided_at=new.decided_at
    where (school_year_id,id)=(new.school_year_id,new.absence_id)
      and status='unresolved' and deleted_at is null;
    if not found then
      raise check_violation using message = 'Only an unresolved absence can be justified';
    end if;
  end if;
  return new;
end $$;
create trigger b_justify_decision before update on justification_requests
for each row execute function app.decide_justification();

create function app.check_council_state() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
begin
  if tg_table_name='class_council_sessions' then
    if tg_op='DELETE' then
      perform app.require_writable_year((select school_year_id from classes where id=old.class_id));
    else
      perform app.require_writable_year((select school_year_id from classes where id=new.class_id));
    end if;
    if (tg_op='INSERT' and new.status<>'open')
       or (tg_op<>'INSERT' and old.status='closed') then
      raise check_violation using message = 'Council must start open and is immutable after closure';
    end if;
    if tg_op='DELETE' then return old; end if;
  else
    if tg_table_name='final_grades' then
      if (tg_op<>'INSERT' and old.confirmed_at is not null)
        or (tg_op='INSERT' and new.confirmed_at is not null) then
        raise check_violation using message = 'Only an existing proposal can be finalized, once';
      end if;
      if tg_op='DELETE' then return old; end if;
      if tg_op='UPDATE' and (new.proposed_by,new.proposed_at,new.proposed_value,new.proposed_descriptive)
        is distinct from (old.proposed_by,old.proposed_at,old.proposed_value,old.proposed_descriptive) then
        raise check_violation using message = 'The teacher proposal is immutable';
      end if;
    elsif tg_op<>'INSERT' then
      raise check_violation using message = 'A recorded behaviour grade is immutable';
    end if;
    perform app.require_writable_year((select school_year_id from classes where id=new.class_id));
    if new.council_session_id is not null and not exists (
      select from class_council_sessions c where c.id=new.council_session_id
        and (c.school_id,c.class_id,c.term)=(new.school_id,new.class_id,new.term)
        and c.status='open' for share
    ) then raise foreign_key_violation using message = 'Finals and behaviour grades must be staged in an open council'; end if;
  end if;
  return new;
end $$;
create trigger b_council_state before insert or update or delete on class_council_sessions
for each row execute function app.check_council_state();
create trigger b_final_state before insert or update or delete on final_grades
for each row execute function app.check_council_state();
create trigger b_behaviour_state before insert or update or delete on behaviour_grades
for each row execute function app.check_council_state();

create function app.close_council(p_council uuid,p_finals jsonb,p_behaviour jsonb default '[]')
returns void language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  council class_council_sessions%rowtype;
  entry record;
  actor uuid := app.current_user();
begin
  perform app.require_writable_year((select c.school_year_id from classes c
    join class_council_sessions council_row on council_row.class_id=c.id where council_row.id=p_council));
  select * into council from class_council_sessions where id=p_council for update;
  if not found or council.status<>'open' or
    not (app.is_class_teacher(council.class_id) or app.has_role(council.school_id,'director')) then
    raise insufficient_privilege using message = 'An authorized staff member must close an open council';
  end if;
  for entry in select * from jsonb_to_recordset(p_finals) as e(proposal_id uuid,value smallint,descriptive text)
    order by proposal_id loop
    if num_nonnulls(entry.value,entry.descriptive)<>1 then
      raise check_violation using message = 'Each final requires one grade value';
    end if;
    update final_grades set final_value=entry.value,final_descriptive=entry.descriptive,
      council_session_id=p_council,confirmed_by=actor,confirmed_at=statement_timestamp()
    where id=entry.proposal_id and (school_id,class_id,term)=(council.school_id,council.class_id,council.term)
      and confirmed_at is null;
    if not found then raise check_violation using message = 'A final requires an unused teacher proposal for this council'; end if;
  end loop;
  insert into behaviour_grades(school_id,student_id,class_id,term,value,note,decided_by,council_session_id)
  select council.school_id,e.student_id,council.class_id,council.term,e.value,e.note,actor,p_council
  from jsonb_to_recordset(p_behaviour) as e(student_id uuid,value smallint,note text)
  join enrollments n on n.student_id=e.student_id and n.class_id=council.class_id;
  if (select count(*) from behaviour_grades where council_session_id=p_council)<>jsonb_array_length(p_behaviour) then
    raise check_violation using message = 'Behaviour grades require pupils enrolled in the council class';
  end if;
  update class_council_sessions set status='closed',closed_by=actor,closed_at=statement_timestamp()
  where id=p_council;
end $$;

create function app.can_read_region(p_region uuid) returns boolean language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from memberships m where m.region_id=p_region and m.user_id=app.current_user()
    and m.active and m.role='region')
$$;

create function app.can_inspect_school(p_school uuid) returns boolean language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from schools where id=p_school and app.can_read_region(region_id))
$$;
alter table inspection_remarks alter column author_id set default app.current_user();

-- RLS defaults to deny. Direct access to a partition also defaults to deny.
-- Internal ledgers, credential secrets and national reference writes are owner-only.
do $$
declare
  t record;
begin
  for t in select n.nspname, c.relname, c.relispartition from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where c.relkind in ('r','p') and n.nspname in ('public','app') loop
    execute format('alter table %I.%I enable row level security',t.nspname,t.relname);
    if not t.relispartition and t.relname<>'audit_log' then
      execute format('create trigger set_updated_at before update on %I.%I
        for each row execute function app.set_updated_at()',t.nspname,t.relname);
    end if;
    if not t.relispartition and t.nspname='public' and t.relname not in (
      'audit_log','audit_anchors','sync_envelopes') then
      execute format('create trigger a_sync_scope before insert or update or delete on public.%I
        for each row when (session_user = %L and current_setting(%L) = %L)
        execute function app.enforce_sync_scope(%L)',t.relname,'svc_sync','role','api_staff',
        case when t.relname='schools' then 'id' else 'school_id' end);
    end if;
    if not t.relispartition and t.nspname='public' and t.relname not in (
      'audit_log','audit_anchors','student_subject_summary','notifications','notification_prefs','push_subscriptions',
      'sync_envelopes','devices','sessions','users','login_events','webauthn_credentials','totp_secrets','jisp_exports') then
      execute format('create trigger m_audit after insert or update or delete on public.%I
        for each row execute function app.write_audit(%L)',t.relname,t.relname);
    end if;
  end loop;
end $$;

create trigger m_audit after insert or delete on app.class_health_confirmations
for each row execute function app.write_audit('class_health_confirmations');

create trigger audit_user_rename after update of first_name,last_name on users
for each row when ((old.first_name,old.last_name) is distinct from (new.first_name,new.last_name))
execute function app.write_audit('users');

create trigger audit_device_enrollment after insert or update of revoked_at on devices
for each row execute function app.write_audit('devices');
create trigger audit_passkey_enrollment after insert or update of revoked_at on webauthn_credentials
for each row execute function app.write_audit('webauthn_credentials');
create trigger audit_totp_enrollment after insert or update of secret_ciphertext,enabled_at,revoked_at on totp_secrets
for each row execute function app.write_audit('totp_secrets');

create policy staff_school on schools for select to api_staff using (app.is_staff(id));
create policy admin_school on schools for update to api_staff using (app.is_school_admin(id));
create policy staff_years on school_years for select to api_staff using (app.is_staff_anywhere());
create policy staff_programs on programs for select to api_staff using (app.is_staff_anywhere());
create policy staff_codebooks on codebook_versions for select to api_staff using (app.is_staff_anywhere());
create policy staff_calendar on calendar_days for select to api_staff
  using ((school_id is null and app.is_staff_anywhere()) or app.is_staff(school_id));
create policy local_calendar_write on calendar_days for all to api_staff using (app.is_school_admin(school_id));

create function app.staff_directory() returns setof uuid language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select distinct m.user_id from memberships m where m.active
    and m.role in ('teacher','class_teacher','pedagogue','secretary','coordinator','director')
    and m.school_id in (select app.my_school_ids(
      array['teacher','class_teacher','pedagogue','secretary','coordinator','director']::member_role[]))
$$;
create function app.own_phone() returns text language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp as $$
  select phone from users where id=(select app.current_user())
$$;
create policy users_read on users for select to api_staff using (id in (select app.staff_directory()));
create policy own_user_update on users for update to api_staff using (id=app.current_user() and app.is_staff_anywhere());
create policy memberships_read on memberships for select to api_staff
  using (id=any(array(select app.readable_staff_membership_ids())));
create policy memberships_insert on memberships for insert to api_staff with check (
  user_id<>app.current_user() and app.is_school_admin(school_id)
    and role in ('teacher','class_teacher','student','guardian'));
create policy memberships_update on memberships for update to api_staff using (
  user_id<>app.current_user() and app.is_school_admin(school_id)
    and role in ('teacher','class_teacher','student','guardian'));
create policy memberships_delete on memberships for delete to api_staff using (
  user_id<>app.current_user() and app.is_school_admin(school_id)
    and role in ('teacher','class_teacher','student','guardian'));
create policy pupils_read on students for select to api_staff using (
  id in (select p.student_id from app.readable_pupils() p));
create policy pupils_insert on students for insert to api_staff with check (app.is_registrar(school_id));
create policy pupils_update on students for update to api_staff using (app.is_registrar(school_id));
create policy private_read on student_private for select to api_staff using (
  (school_id,student_id) in (select * from app.readable_pupils())
  and (app.is_registrar(school_id) or app.has_role(school_id,'pedagogue') or app.is_pupil_class_teacher(school_id,student_id)));
create policy private_insert on student_private for insert to api_staff with check (
  app.is_registrar(school_id) and (school_id,student_id) in (select * from app.readable_pupils()));
create policy private_update on student_private for update to api_staff using (app.is_registrar(school_id));
create policy identifiers_read on student_identifiers for select to api_staff using (
  student_id in (select p.student_id from app.readable_pupils() p
    where app.is_registrar(p.school_id) or app.has_role(p.school_id,'pedagogue')));
create policy identifiers_insert on student_identifiers for insert to api_staff with check (
  student_id in (select p.student_id from app.readable_pupils() p where app.is_registrar(p.school_id)));
create policy enrollments_insert on enrollments for insert to api_staff with check (
  app.is_registrar(school_id) and app.can_enroll_here(school_id,student_id));
create policy enrollments_update on enrollments for update to api_staff using (app.is_registrar(school_id));


do $$
declare
  tab text;
begin
  foreach tab in array array['subjects','classes','class_groups','class_group_members',
    'teaching_assignments','timetable_slots','curriculum_items','staff_members','written_tests','textbooks',
    'trips','inspection_remarks','lessons','exam_periods',
    'exam_commission_members','homework'] loop
    execute format($policy$create policy staff_read on %I for select to api_staff using (
      school_id=any(array(select app.my_school_ids(array['teacher','class_teacher','pedagogue','secretary','coordinator','director']::member_role[]))))$policy$,tab);
  end loop;
  foreach tab in array array['subjects','classes','class_groups','class_group_members','teaching_assignments',
    'timetable_slots','curriculum_items','staff_members','textbooks'] loop
    execute format('create policy admin_insert on %I for insert to api_staff with check (app.is_school_admin(school_id))',tab);
    execute format('create policy admin_update on %I for update to api_staff using (app.is_school_admin(school_id))',tab);
    execute format('create policy admin_delete on %I for delete to api_staff using (app.is_school_admin(school_id))',tab);
  end loop;
  foreach tab in array array['guardians','exam_registrations','document_serials','public_documents','jisp_exports'] loop
    execute format($policy$create policy registrar_access on %I for all to api_staff using (
      school_id=any(array(select app.my_school_ids(array['secretary','coordinator','director']::member_role[]))))$policy$,tab);
  end loop;
  foreach tab in array array['exam_periods','exam_commission_members'] loop
    execute format('create policy registrar_insert on %I for insert to api_staff with check (app.is_registrar(school_id))',tab);
    execute format('create policy registrar_update on %I for update to api_staff using (app.is_registrar(school_id))',tab);
    execute format('create policy registrar_delete on %I for delete to api_staff using (app.is_registrar(school_id))',tab);
  end loop;
end $$;

create policy trip_insert on trips for insert to api_staff with check (
  app.is_class_teacher(class_id) or app.is_school_admin(school_id));
create policy trip_update on trips for update to api_staff using (
  app.is_class_teacher(class_id) or app.is_school_admin(school_id));
create policy trip_delete on trips for delete to api_staff using (
  app.is_class_teacher(class_id) or app.is_school_admin(school_id));

create policy transfer_registrar_read on student_transfers for select to api_staff using (
  array[school_id,destination_school_id] &&
    array(select app.my_school_ids(array['secretary','coordinator','director']::member_role[])));
create policy region_remark_read on inspection_remarks for select to api_staff
  using (app.can_inspect_school(school_id));
create policy region_remark_insert on inspection_remarks for insert to api_staff
  with check (app.can_inspect_school(school_id) and author_id=app.current_user());

create policy enrollment_read on enrollments for select to api_staff using (
  (school_id,student_id) in (select * from app.readable_pupils())
  or app.is_registrar(school_id));
create policy absence_read on absences for select to api_staff using (
  school_id in (select app.my_school_ids(array['director','coordinator','pedagogue','secretary']::member_role[]))
  or (school_year_id,lesson_id) in (select l.school_year_id,l.id from lessons l
    where l.class_id in (select app.my_class_teacher_ids())
      or l.assignment_id in (select a.assignment_id from app.my_assignments() a)));
create policy behaviour_read on behaviour_grades for select to api_staff using (
  class_id in (select app.my_class_teacher_ids())
  or school_id in (select app.my_school_ids(array['director','coordinator','pedagogue']::member_role[])));
create policy minutes_read on minutes for select to api_staff using (
  class_id in (select app.my_class_teacher_ids()) or app.has_role(school_id,'director','pedagogue'));
create policy minutes_write on minutes for all to api_staff using (app.is_class_teacher(class_id));
create policy activity_read on activities for select to api_staff using (
  app.is_class_teacher(class_id) or app.teaches_pupil(class_id,subject_id,student_id)
    or app.has_role(school_id,'director','coordinator','pedagogue'));
create policy exam_registration_read on exam_registrations for select to api_staff using (
  (school_id,student_id) in (select * from app.readable_pupils())
  or app.has_role(school_id,'pedagogue') or exists (
    select from exam_commission_members m where (m.school_id,m.period_id)=(exam_registrations.school_id,exam_registrations.period_id)
      and m.user_id=app.current_user() and app.is_staff(m.school_id)));
create policy exam_result_read on exam_results for select to api_staff using (
  app.is_registrar(school_id) or app.has_role(school_id,'pedagogue') or exists (
    select from enrollments e join classes c on c.id=e.class_id join exam_periods p on p.school_year_id=c.school_year_id
    where e.student_id=exam_results.student_id and e.school_id=exam_results.school_id
      and p.id=exam_results.period_id and p.school_id=exam_results.school_id
      and (app.is_class_teacher(e.class_id) or app.teaches_pupil(e.class_id,exam_results.subject_id,e.student_id))));
create policy exam_result_insert on exam_results for insert to api_staff with check (
  app.has_role(school_id,'director') or (app.is_staff(school_id) and exists (
    select from exam_commission_members m where m.school_id=exam_results.school_id
      and m.period_id=exam_results.period_id and m.user_id=app.current_user()
      and m.duty in ('chair','examiner'))));

create policy own_lesson_insert on lessons for insert to api_staff with check (
  teacher_id=app.current_user() and app.owns_assignment(assignment_id));
create policy own_lesson_update on lessons for update to api_staff using (
  deleted_at is null and teacher_id=app.current_user() and app.owns_assignment(assignment_id)
    and app.within_edit_window(school_id,created_at))
  with check (deleted_by is null or deleted_by=app.current_user());
create policy approved_lesson_correction on lessons for update to api_staff
  using (deleted_at is null and app.approved_change(school_id,school_year_id,'lesson',id,'correct'))
  with check (deleted_at is null and deleted_by is null);
create policy approved_lesson_delete on lessons for update to api_staff
  using (deleted_at is null and app.approved_change(school_id,school_year_id,'lesson',id,'delete'))
  with check (deleted_at is not null and deleted_by=app.current_user());

create policy own_lesson_absence_insert on absences for insert to api_staff with check (
  status='unresolved' and exists (select from lessons l where l.id=lesson_id
    and l.school_year_id=absences.school_year_id and l.school_id=absences.school_id
    and app.owns_assignment(l.assignment_id) and app.within_edit_window(l.school_id,l.created_at)));
create policy class_teacher_absence_update on absences for update to api_staff
  using (status='unresolved' and deleted_at is null and app.can_justify(school_id,school_year_id,id,false))
  with check (status<>'unresolved' and deleted_at is null and decided_by=app.current_user());
create policy absence_soft_delete on absences for update to api_staff using (
  deleted_at is null and ((status='unresolved' and exists (select from lessons l where l.id=lesson_id
    and l.school_year_id=absences.school_year_id and l.school_id=absences.school_id
    and app.owns_assignment(l.assignment_id) and app.within_edit_window(l.school_id,l.created_at)))
    or app.approved_change(school_id,school_year_id,'absence',id,'delete')))
  with check (deleted_at is not null and deleted_by=app.current_user());

-- The school and class scopes are small for staff. Init plans compute the arrays once.
create policy grade_read on grades for select to api_staff using (
  school_id=any(array(select app.my_school_ids(array['pedagogue','coordinator','director']::member_role[])))
  or class_id=any(array(select app.my_class_teacher_ids()))
  or (class_id,subject_id) in (select a.class_id,a.subject_id from app.my_assignments() a where a.group_id is null)
  or (class_id,subject_id,student_id) in (select * from app.my_group_pupils()));
create policy grade_write on grades for insert to api_staff with check (
  teacher_id=app.current_user() and app.teaches_pupil(class_id,subject_id,student_id) and deleted_at is null
  and (corrects_grade_id is null or app.can_correct_grade(school_year_id,corrects_grade_id)));
create policy grade_soft_delete on grades for update to api_staff using (
  deleted_at is null and ((teacher_id=app.current_user() and app.teaches_pupil(class_id,subject_id,student_id)
    and app.within_edit_window(school_id,created_at)) or app.approved_change(school_id,school_year_id,'grade',id,'delete')))
  with check (deleted_at is not null and deleted_by=app.current_user());
create policy summary_read on student_subject_summary for select to api_staff
  using (school_id in (select app.my_school_ids(array['pedagogue','coordinator','director']::member_role[]))
  or class_id in (select app.my_class_teacher_ids())
  or (class_id,subject_id) in (select a.class_id,a.subject_id from app.my_assignments() a where a.group_id is null)
  or (class_id,subject_id,student_id) in (select * from app.my_group_pupils()));

create policy descriptive_read on descriptive_assessments for select to api_staff
  using (school_id in (select app.my_school_ids(array['pedagogue','coordinator','director']::member_role[]))
  or class_id in (select app.my_class_teacher_ids())
  or (class_id,subject_id) in (select a.class_id,a.subject_id from app.my_assignments() a where a.group_id is null)
  or (class_id,subject_id,student_id) in (select * from app.my_group_pupils()));
create policy descriptive_insert on descriptive_assessments for insert to api_staff
  with check (author_id=app.current_user() and app.teaches_pupil(class_id,subject_id,student_id));
create policy final_read on final_grades for select to api_staff
  using (school_id in (select app.my_school_ids(array['pedagogue','coordinator','director']::member_role[]))
  or class_id in (select app.my_class_teacher_ids())
  or (class_id,subject_id) in (select a.class_id,a.subject_id from app.my_assignments() a where a.group_id is null)
  or (class_id,subject_id,student_id) in (select * from app.my_group_pupils()) or app.has_role(school_id,'secretary'));
create policy final_proposal_insert on final_grades for insert to api_staff
  with check (proposed_by=app.current_user() and app.teaches_pupil(class_id,subject_id,student_id)
    and required_council_status is null);

create policy council_read on class_council_sessions for select to api_staff
  using (app.teaches(class_id,null) or app.is_class_teacher(class_id) or app.is_registrar(school_id)
    or app.has_role(school_id,'pedagogue'));
create policy council_insert on class_council_sessions for insert to api_staff
  with check (status='open' and (app.is_class_teacher(class_id) or app.has_role(school_id,'director')));
create policy council_edit on class_council_sessions for update to api_staff
  using (status='open' and (app.is_class_teacher(class_id) or app.has_role(school_id,'director')))
  with check (status='open' and (app.is_class_teacher(class_id) or app.has_role(school_id,'director')));

create policy own_activity on activities for insert to api_staff
  with check (teacher_id=app.current_user() and (app.teaches_pupil(class_id,subject_id,student_id) or app.is_class_teacher(class_id)));
create policy own_test_insert on written_tests for insert to api_staff with check (
  teacher_id=app.current_user() and app.teaches(class_id,subject_id));
create policy own_test_update on written_tests for update to api_staff using (
  teacher_id=app.current_user() and app.teaches(class_id,subject_id));
create policy own_test_delete on written_tests for delete to api_staff using (
  teacher_id=app.current_user() and app.teaches(class_id,subject_id));
create policy own_homework_insert on homework for insert to api_staff with check (
  app.owns_assignment(assignment_id));
create policy own_homework_update on homework for update to api_staff using (
  app.owns_assignment(assignment_id));
create policy own_homework_delete on homework for delete to api_staff using (
  app.owns_assignment(assignment_id));

create policy discipline_read on disciplinary_cases for select to api_staff
  using (app.is_class_teacher(class_id) or app.has_role(school_id,'director','pedagogue'));
create policy discipline_open on disciplinary_cases for insert to api_staff
  with check (app.is_class_teacher(class_id) and opened_by=app.current_user() and status='open'
    and decision is null and measure is null);
create policy discipline_decide on disciplinary_cases for update to api_staff
  using (app.has_role(school_id,'director'));
create policy discipline_steps_read on disciplinary_steps for select to api_staff
  using (exists (select from disciplinary_cases c where c.id=case_id));
create policy discipline_steps_add on disciplinary_steps for insert to api_staff
  with check (recorded_by=app.current_user() and exists (select from disciplinary_cases c where c.id=case_id));
create policy humanitarian_read on humanitarian_work for select to api_staff
  using (exists (select from disciplinary_cases c where c.id=case_id));
create policy humanitarian_write on humanitarian_work for all to api_staff
  using (exists (select from disciplinary_cases c where c.id=case_id and
    (app.is_class_teacher(c.class_id) or app.has_role(c.school_id,'director','pedagogue'))));

create policy change_request_read on change_requests for select to api_staff
  using (app.is_staff(school_id) and (requested_by=app.current_user() or app.is_school_admin(school_id)));
create policy change_request_add on change_requests for insert to api_staff
  with check (app.is_staff(school_id) and requested_by=app.current_user() and status='pending');
create policy change_request_forward on change_requests for update to api_staff
  using (status='pending' and app.has_role(school_id,'coordinator')) with check (status='forwarded' and app.has_role(school_id,'coordinator'));
create policy change_request_decide on change_requests for update to api_staff
  using (status in ('pending','forwarded') and requested_by<>app.current_user() and app.has_role(school_id,'director'))
  with check (status in ('approved','rejected') and approver_id=app.current_user() and requested_by<>app.current_user()
    and app.has_role(school_id,'director'));

create function app.allowed_thread_guardian(p_school uuid,p_student uuid,p_parent uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app, pg_temp as $$
  select exists (select from app.readable_pupils() p where (p.school_id,p.student_id)=(p_school,p_student))
    and exists (select from guardians g join memberships m on m.user_id=g.user_id and m.school_id=g.school_id
    where g.school_id=p_school and g.student_id=p_student and g.user_id=p_parent
      and g.accepted_at is not null and g.access_enabled and m.active and m.role='guardian')
$$;

create policy thread_staff_read on message_threads for select to api_staff using (app.can_see_thread(id,false,false));
create policy thread_staff_insert on message_threads for insert to api_staff
  with check (staff_user_id=app.current_user() and app.is_staff(school_id) and closed_at is null
    and (school_id,student_id) in (select * from app.readable_pupils())
    and app.allowed_thread_guardian(school_id,student_id,parent_user_id));
create policy thread_staff_close on message_threads for update to api_staff
  using (app.can_see_thread(id,false,false));
create policy message_staff_read on messages for select to api_staff using (app.can_see_thread(thread_id,false,false));
create policy message_staff_send on messages for insert to api_staff
  with check (sender_id=app.current_user() and app.can_see_thread(thread_id,false,true));
create policy message_parent_send on messages for insert to api_parent
  with check (sender_id=app.current_user() and app.can_see_thread(thread_id,true,true));
create policy justification_parent_add on justification_requests for insert to api_parent
  with check (requested_by=app.current_user() and status='pending'
    and app.can_justify(school_id,school_year_id,absence_id,true));
create policy justification_class_teacher_read on justification_requests for select to api_staff
  using (app.can_justify(school_id,school_year_id,absence_id,false));
create policy justification_class_teacher_decide on justification_requests for update to api_staff
  using (status='pending' and app.can_justify(school_id,school_year_id,absence_id,false))
  with check (status<>'pending' and decided_by=app.current_user()
    and app.can_justify(school_id,school_year_id,absence_id,false));

create policy own_notifications on notifications for select to api_staff
  using (user_id=app.current_user() and app.is_staff(school_id));
create policy read_notification on notifications for update to api_staff
  using (user_id=app.current_user() and app.is_staff(school_id));
create policy own_preferences on notification_prefs for all to api_staff
  using (user_id=app.current_user() and app.is_staff_anywhere());
create policy own_subscription on push_subscriptions for all to api_staff
  using (user_id=app.current_user() and app.is_staff_anywhere());

create policy director_audit on audit_log for select to api_staff
  using (school_id=any(array(select app.my_school_ids(array['director']::member_role[]))));
create policy director_anchors on audit_anchors for select to api_staff using (app.has_role(school_id,'director'));
create policy own_device_read on devices for select to api_staff
  using (user_id=app.current_user() and app.is_staff_anywhere());
create policy own_session_read on sessions for select to api_staff
  using (user_id=app.current_user() and plane='staff' and app.is_staff_anywhere());
create policy own_auth_event_read on login_events for select to api_staff
  using (user_id=app.current_user() and app.is_staff_anywhere());
create policy own_credential_read on webauthn_credentials for select to api_staff
  using (user_id=app.current_user() and app.is_staff_anywhere());
create policy own_receipt_read on sync_envelopes for select to api_staff using (
  app.is_staff(school_id) and exists (select from devices d where d.id=device_id and d.user_id=app.current_user()));

do $$
declare
  tab text;
begin
  foreach tab in array array['users','devices','sessions','login_events','webauthn_credentials','totp_secrets','memberships'] loop
    execute format('create policy auth_access on %I for all to svc_auth using (true)',tab);
  end loop;
  foreach tab in array array['notifications','notification_prefs','push_subscriptions','jisp_exports','audit_anchors'] loop
    execute format('create policy jobs_access on %I for all to svc_jobs using (true)',tab);
  end loop;
end $$;
create policy sync_receipts on sync_envelopes for select to svc_sync using (true);
create policy sync_device_read on devices for select to svc_sync using (true);

create view app.audit_tips as
select case when stream_kind<>'user' then stream_id end as school_id,
  nullif(year_key,'00000000-0000-0000-0000-000000000000') as school_year_id,
  stream_kind,stream_id,last_id as audit_id,hash from app.audit_heads where last_id is not null;

-- Parent views are owner-executed and enforce relationship checks themselves.
-- Views expose explicit fields, so new columns cannot widen the parent API.
create view parent_students with (security_barrier=true) as
select id,first_name,last_name from students
where id in (select p.student_id from app.parent_pupils() p);

create view parent_grades with (security_barrier=true) as
select g.id,g.school_id,g.school_year_id,g.class_id,g.student_id,g.subject_id,g.value,g.descriptive,
  g.kind,g.graded_on,g.corrects_grade_id
from app.parent_pupils() p join grades g using (school_id,student_id) where g.deleted_at is null;

create view parent_subject_summary with (security_barrier=true) as
select s.school_id,s.school_year_id,s.class_id,s.student_id,s.subject_id,sub.name as subject_name,
  s.grade_count,s.numeric_grade_count,s.average
from app.parent_pupils() p join student_subject_summary s using (school_id,student_id)
join subjects sub on sub.id=s.subject_id where s.grade_count>0;

create view parent_absences with (security_barrier=true) as
select a.id,a.school_id,a.school_year_id,l.class_id,a.student_id,l.lesson_date,l.period_no,a.status
from app.parent_pupils() p join absences a using (school_id,student_id)
join lessons l on l.school_year_id=a.school_year_id and l.id=a.lesson_id
where l.deleted_at is null and a.deleted_at is null;

create view parent_final_grades with (security_barrier=true) as
select f.id,f.school_id,f.class_id,f.student_id,f.subject_id,f.term,f.final_value,f.final_descriptive,f.confirmed_at
from app.parent_pupils() p join final_grades f using (school_id,student_id)
where f.required_council_status='closed';

create view parent_justification_requests with (security_barrier=true) as
select j.id,j.school_id,j.school_year_id,j.absence_id,j.status,j.created_at,j.decided_at
from justification_requests j join absences a on a.school_year_id=j.school_year_id and a.id=j.absence_id
where j.requested_by=app.current_user() and app.is_guardian_of(a.student_id,a.school_id);

create view parent_message_threads with (security_barrier=true) as
select id, school_id, student_id, staff_user_id, closed_at
from message_threads where app.can_see_thread(id,true,false);

create view parent_messages with (security_barrier=true) as
select id, school_id, thread_id, sender_id, body, created_at
from messages where app.can_see_thread(thread_id,true,false);

create view parent_notifications with (security_barrier=true) as
select id, school_id, student_id, kind, created_at, read_at
from notifications where user_id=app.current_user()
  and (school_id,student_id) in (select * from app.parent_pupils());

create view subject_averages with (security_invoker=true) as
select school_id, student_id, class_id, subject_id, average, numeric_grade_count as grade_count
from student_subject_summary where numeric_grade_count>0;

create view absence_totals with (security_invoker=true) as
select a.school_id,a.student_id,l.class_id,
  count(*) filter (where a.status='justified') as justified,
  count(*) filter (where a.status='unjustified') as unjustified,
  count(*) filter (where a.status='unresolved') as unresolved
from absences a join lessons l on l.school_year_id=a.school_year_id and l.id=a.lesson_id and l.deleted_at is null
where a.deleted_at is null
group by a.school_id,a.student_id,l.class_id;

create view region_statistics with (security_barrier=true) as
select r.id as region_id,r.name as region_name,
  (select count(*) from schools s where s.region_id=r.id) as school_count,
  (select count(*) from students p join schools s on s.id=p.school_id where s.region_id=r.id) as student_count
from regions r where app.can_read_region(r.id);

create view national_statistics with (security_barrier=true) as
select (select count(*) from regions) as region_count,
  (select count(*) from schools) as school_count,
  (select count(*) from students) as student_count
where app.has_role(null,'ministry');

-- Privileges complement RLS. Parent access to base tables consists of the two narrow inserts.
grant select on parent_students,parent_grades,parent_subject_summary,parent_absences,parent_final_grades,
  parent_justification_requests,parent_message_threads,parent_messages,parent_notifications to api_parent;
grant insert (school_id,school_year_id,absence_id,reason,key_id,health_reason_ciphertext) on justification_requests to api_parent;
grant insert (school_id,thread_id,body) on messages to api_parent;

grant select on schools,school_years,programs,codebook_versions,calendar_days,memberships,
  students,student_identifiers,subjects,classes,enrollments,student_transfers,class_groups,class_group_members,
  teaching_assignments,timetable_slots,curriculum_items,staff_members,written_tests,textbooks,minutes,trips,
  inspection_remarks,lessons,absences,activities,behaviour_grades,exam_periods,exam_commission_members,
  exam_registrations,exam_results,homework,grades,student_subject_summary,descriptive_assessments,
  final_grades,class_council_sessions,disciplinary_cases,disciplinary_steps,humanitarian_work,
  change_requests,document_serials,public_documents,jisp_exports,message_threads,messages,notifications,
  notification_prefs,push_subscriptions,audit_log,audit_anchors,devices,login_events,webauthn_credentials,
  sync_envelopes,subject_averages,absence_totals,region_statistics,national_statistics to api_staff;
grant select (id,school_id,school_year_id,absence_id,requested_by,reason,key_id,status,decided_by,decided_at,created_at,updated_at)
  on justification_requests to api_staff;

grant update (name,city,timezone,edit_window_minutes,corrected_grade_counts) on schools to api_staff;
grant select (id,first_name,last_name,locale,created_at,updated_at) on users to api_staff;
grant select (id,user_id,device_id,plane,expires_at,last_seen_at,revoked_at,created_at,updated_at) on sessions to api_staff;
grant update (first_name,last_name,phone,locale) on users to api_staff;
grant update (active) on memberships to api_staff;
grant update (day,kind,follows_weekday) on calendar_days to api_staff;
grant update (name,short_name,graded_numerically) on subjects to api_staff;
grant update (grade_level,label,program_id,shift,class_teacher_id) on classes to api_staff;
grant update (name) on class_groups to api_staff;
grant update (subject_id,teacher_id,group_id) on teaching_assignments to api_staff;
grant update (assignment_id,weekday,period_no,shift,valid_from,valid_to) on timetable_slots to api_staff;
grant update (program_id,codebook_version_id,subject_id,grade_level,weekly_hours,elective) on curriculum_items to api_staff;
grant update (roles,workload,starts_on,ends_on) on staff_members to api_staff;
grant update (title,authors,publisher) on textbooks to api_staff;
grant select (id,access_enabled,school_id,student_id,user_id,invite_email,relation,invited_at,
  accepted_at,invite_expires_at,created_at,updated_at) on guardians to api_staff;
grant update (access_enabled,relation) on guardians to api_staff;
grant update (kind,term,starts_on,ends_on,status) on exam_periods to api_staff;
grant update (duty) on exam_commission_members to api_staff;
grant update (kind,held_on,body) on minutes to api_staff;
grant update (happened_on,destination,note) on trips to api_staff;
grant update (test_date,kind,note) on written_tests to api_staff;
grant update (given_on,due_on,body,attachments) on homework to api_staff;
grant update (description,hours,done_at) on humanitarian_work to api_staff;
grant update (email_mode,push_enabled) on notification_prefs to api_staff;
grant update (endpoint,p256dh,auth) on push_subscriptions to api_staff;
grant insert (id,school_id,class_id,body) on inspection_remarks to api_staff;
grant update (program_id,first_name,last_name,photo_path) on students to api_staff;
grant update (class_id,status,roll_no,enrolled_on,left_on,left_reason) on enrollments to api_staff;
grant select (school_id,student_id,birth_date,birth_place,address,iop_level,created_at,updated_at)
  on student_private to api_staff;
grant insert (school_id,student_id,birth_date,birth_place,address,iop_level) on student_private to api_staff;
grant update (birth_date,birth_place,address,iop_level) on student_private to api_staff;
grant update (status,response) on jisp_exports to api_staff;
grant insert (id,school_id,school_year_id,form_type) on document_serials to api_staff;
grant insert (id,school_id,document_serial_id,student_id,cancels_id) on public_documents to api_staff;
grant update (held_on,decisions,minutes) on class_council_sessions to api_staff;
grant update (status) on public_documents to api_staff;
grant insert (id,school_year_id,school_id,assignment_id,class_id,group_id,teacher_id,lesson_date,period_no,
  is_block,shift,topic,lesson_ordinal,monitors) on lessons to api_staff;
grant update (lesson_date,period_no,is_block,shift,topic,lesson_ordinal,monitors,deleted_at,deleted_by)
  on lessons to api_staff;
grant insert (id,school_year_id,school_id,lesson_id,student_id) on absences to api_staff;
grant update (status,decided_by,decided_at,decision_note) on absences to api_staff;
grant update (deleted_at,deleted_by) on absences to api_staff;
grant insert (id,school_year_id,school_id,student_id,class_id,subject_id,teacher_id,value,descriptive,
  kind,graded_on,note,corrects_grade_id) on grades to api_staff;
grant update (deleted_at,deleted_by,delete_reason) on grades to api_staff;
grant insert (id,school_id,student_id,class_id,subject_id,term,proposed_value,proposed_descriptive,proposed_by)
  on final_grades to api_staff;
grant insert (school_id,thread_id,body) on messages to api_staff;
grant update (status,decision,measure,executed_at,appeal) on disciplinary_cases to api_staff;
grant update (status,approver_id,decided_at) on change_requests to api_staff;
grant update (closed_at) on message_threads to api_staff;
grant update (status,decided_by,decided_at) on justification_requests to api_staff;
grant update (read_at) on notifications to api_staff;

grant select on users,devices,sessions,login_events,webauthn_credentials,totp_secrets,memberships to svc_auth;
grant insert (id,user_id,device_id,ip_hash,plane,token_hash,expires_at,last_seen_at) on sessions to svc_auth;
grant insert (id,user_id,public_key,label) on devices to svc_auth;
grant update (revoked_at) on devices to svc_auth;
grant update (last_seen_at,revoked_at) on sessions to svc_auth;
grant update (sign_count,revoked_at) on webauthn_credentials to svc_auth;
grant update (secret_ciphertext,enabled_at,revoked_at) on totp_secrets to svc_auth;
grant select on devices,sync_envelopes to svc_sync;
grant select on notifications,notification_prefs,push_subscriptions,jisp_exports,audit_anchors,app.audit_tips,app.sync_signature_queue to svc_jobs;
grant insert (school_id,school_year_id,stream_kind,stream_id,audit_id,hash,signature,signing_key_id,
  published_at,publication_uri) on audit_anchors to svc_jobs;
grant update (emailed_at,pushed_at) on notifications to svc_jobs;
grant update (status,response) on jisp_exports to svc_jobs;
grant update (published_at,publication_uri) on audit_anchors to svc_jobs;

-- A table-level INSERT also authorizes explicit locks. Grant writable columns only.
do $$
declare
  tab regclass;
  columns text;
begin
  foreach tab in array array['memberships','calendar_days','subjects','classes','class_groups',
    'class_group_members','teaching_assignments','timetable_slots','curriculum_items','staff_members',
    'textbooks','exam_periods','exam_commission_members','exam_registrations','minutes','trips',
    'written_tests','homework','humanitarian_work','notification_prefs','push_subscriptions',
    'students','student_identifiers','enrollments','exam_results','jisp_exports','class_council_sessions',
    'descriptive_assessments','activities','disciplinary_cases','disciplinary_steps','change_requests',
    'message_threads']::regclass[] loop
    select string_agg(quote_ident(attname),',' order by attnum) into columns
    from pg_attribute where attrelid=tab and attnum>0 and not attisdropped
      and attgenerated='' and attidentity='' and attname not in ('created_at','updated_at');
    execute format('grant insert (%s) on %s to api_staff',columns,tab);
  end loop;
end $$;
grant insert (id,first_name,last_name,phone,locale) on users to svc_auth;
grant insert (id,user_id,method,status,ip_hash,device_id,country_code) on login_events to svc_auth;
grant insert (id,user_id,credential_id,public_key,sign_count) on webauthn_credentials to svc_auth;
grant insert (user_id,secret_ciphertext,enabled_at) on totp_secrets to svc_auth;

create function app.delete_staff_record(p_table text,p_id uuid,p_related_id uuid default null)
returns boolean language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  key_column text := 'id';
  affected bigint;
begin
  case p_table
    when 'class_group_members' then
      delete from class_group_members where group_id=p_id and student_id=p_related_id;
    when 'exam_registrations' then
      delete from exam_registrations where period_id=p_id and student_id=p_related_id;
    when 'calendar_days','subjects','classes','class_groups','teaching_assignments','timetable_slots',
        'curriculum_items','staff_members','textbooks','guardians','exam_periods','exam_commission_members',
        'minutes','trips','written_tests','homework','humanitarian_work','notification_prefs','push_subscriptions' then
      if p_table='notification_prefs' then key_column := 'user_id'; end if;
      execute format('delete from public.%I where %I=$1',p_table,key_column) using p_id;
    else
      raise invalid_parameter_value using message = 'Unsupported staff record type';
  end case;
  get diagnostics affected = row_count;
  return affected>0;
end $$;

grant execute on function app.begin_request(uuid,text),app.current_user(),app.current_roles(),
  app.is_guardian_of(uuid,uuid),app.parent_pupils(),
  app.can_see_thread(uuid,boolean,boolean),app.can_justify(uuid,uuid,uuid,boolean) to api_parent,api_staff;
grant execute on function app.has_role(uuid,member_role[]),app.is_staff(uuid),app.is_school_admin(uuid),
  app.is_registrar(uuid),app.is_staff_anywhere(),app.is_class_teacher(uuid),app.teaches(uuid,uuid),
  app.owns_assignment(uuid),app.within_edit_window(uuid,timestamptz),
  app.my_school_ids(member_role[]),app.readable_staff_membership_ids(),app.my_class_teacher_ids(),app.my_assignments(),app.my_group_pupils(),
  app.teaches_pupil(uuid,uuid,uuid),app.readable_pupils(),app.can_enroll_here(uuid,uuid),
  app.is_pupil_class_teacher(uuid,uuid),app.class_teacher_notes(uuid,uuid),app.set_class_teacher_notes(uuid,uuid,text),
  app.propose_student_transfer(uuid,uuid,date),app.accept_student_transfer(uuid),
  app.close_student_transfer(uuid,text),app.pending_student_transfer(uuid),
  app.issue_guardian_invite(uuid,uuid,text,text,bytea),app.close_council(uuid,jsonb,jsonb),app.staff_directory(),app.own_phone(),
  app.allowed_thread_guardian(uuid,uuid,uuid),
  app.approved_change(uuid,uuid,text,uuid,text),app.can_correct_grade(uuid,uuid),
  app.justification_health_ciphertext(uuid,uuid,uuid),app.confirm_class_teacher_health_access(uuid,uuid),
  app.can_read_region(uuid),app.can_inspect_school(uuid) to api_staff;
grant execute on function app.ingest_sync_envelope(uuid,uuid,uuid,uuid,bigint,bytea,jsonb,timestamptz,uuid,text),
  app.begin_sync_operation(uuid,uuid,uuid,text),app.finish_sync_operation(uuid,uuid,text,text),
  app.complete_device_sync(uuid,uuid,text) to svc_sync;
grant execute on function app.sync_signature_message(uuid,uuid,uuid,uuid,bigint,timestamptz,jsonb) to svc_sync;
grant execute on function app.sync_signature_material(uuid,uuid) to svc_jobs;
grant execute on function app.justification_public_key(uuid,uuid,uuid) to api_parent;
grant execute on function app.accept_guardian_invite(text,uuid,text,text),
  app.begin_credential_request(uuid,text,text),
  app.open_device_session(uuid,uuid,bytea,text,uuid,bytea,text,timestamptz,bytea) to svc_auth;
grant execute on function app.verify_audit_chain(uuid,uuid,text) to svc_jobs;

reset role;
grant delete on calendar_days,subjects,classes,class_groups,class_group_members,teaching_assignments,
  timetable_slots,curriculum_items,staff_members,textbooks,guardians,exam_periods,exam_commission_members,
  exam_registrations,minutes,trips,written_tests,homework,humanitarian_work,notification_prefs,
  push_subscriptions to register_delete;
alter function app.delete_staff_record(text,uuid,uuid) owner to register_delete;
grant execute on function app.delete_staff_record(text,uuid,uuid) to api_staff;
commit;
