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

-- Check disclosure on every generated school through the same function as
-- the regional view. The HTTP benchmark owns timing and warm-up policy.
do $$
declare expected integer;
declare published integer;
begin
  select count(*) into expected from schools
    where id between app.demo_id(21001) and app.demo_id(21297);
  select count(*) into published
    from regions r cross join lateral app.regional_disclosure(r.id,app.demo_id(3),'1') c
    where c.id between app.demo_id(21001) and app.demo_id(21297)
      and c.key='under_minimum' and c.published>0;
  if expected not in (2,297) or published<>expected then
    raise exception 'Expected % numeric school cells, got %',expected,published;
  end if;
  raise notice 'Numeric under-minimum cells: % / % synthetic schools',published,expected;
end
$$;
