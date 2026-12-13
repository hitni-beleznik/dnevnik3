\set ON_ERROR_STOP on
\timing on
select count(*) schools from schools where region_id=app.demo_id(20001);
select count(*) pupils from students s join schools sch on sch.id=s.school_id where sch.region_id=app.demo_id(20001);

select encode(gen_random_bytes(32),'hex') as region_token,encode(gen_random_bytes(32),'hex') as ministry_token \gset
insert into devices(id,user_id,public_key,label)
values(app.demo_id(29991),app.demo_id(29989),decode('01','hex'),'Мерење'),
      (app.demo_id(29992),app.demo_id(29990),decode('01','hex'),'Мерење') on conflict do nothing;
insert into sessions(id,user_id,device_id,plane,token_hash,expires_at)
values(app.demo_id(29993),app.demo_id(29989),app.demo_id(29991),'staff',sha256(convert_to(:'region_token','UTF8')),now()+interval '15 minutes'),
      (app.demo_id(29994),app.demo_id(29990),app.demo_id(29992),'staff',sha256(convert_to(:'ministry_token','UTF8')),now()+interval '15 minutes')
on conflict(id) do update set expires_at=excluded.expires_at,token_hash=excluded.token_hash;

-- Reconnect for each cold sample. The timeout covers the first aggregate
-- query and its execution plan. The sample also checks the rollups exist.
\connect postgres postgres
set session authorization api_staff;
begin;
select app.begin_request('60000000-0000-4000-8000-000000029993',:'region_token');
set local statement_timeout='500ms';
select $$select jsonb_array_length(app.regional_overview('60000000-0000-4000-8000-000000020001',
  '60000000-0000-4000-8000-000000000003','1',null,null)) as region_schools$$ from generate_series(1,8)
\gexec
commit;

\connect postgres postgres
set session authorization api_staff;
begin;
select app.begin_request('60000000-0000-4000-8000-000000029994',:'ministry_token');
set local statement_timeout='500ms';
select $$select jsonb_array_length(app.national_overview('60000000-0000-4000-8000-000000000003','1')->'regions')
  as national_regions$$ from generate_series(1,8)
\gexec
commit;
