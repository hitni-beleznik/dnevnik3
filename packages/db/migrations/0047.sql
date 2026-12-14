begin;
set local role migrator;

create table app.demo_write_budget (
  minute timestamptz not null,
  source bytea not null,
  used integer not null,
  primary key (minute,source)
);
alter table app.demo_write_budget enable row level security;

create function app.charge_public_demo_writes(p_source bytea,p_count integer) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare bucket timestamptz:=date_trunc('minute',clock_timestamp());
begin
  if p_count not between 1 and 25 or octet_length(p_source) is distinct from 32 then
    raise invalid_parameter_value;
  end if;
  -- The global counter serializes reservations and always precedes the source.
  insert into app.demo_write_budget values(bucket,''::bytea,p_count)
  on conflict (minute,source) do update set used=app.demo_write_budget.used+excluded.used
    where app.demo_write_budget.used+excluded.used<=600;
  if not found then raise exception 'demo_write_limit'; end if;
  insert into app.demo_write_budget values(bucket,p_source,p_count)
  on conflict (minute,source) do update set used=app.demo_write_budget.used+excluded.used
    where app.demo_write_budget.used+excluded.used<=60;
  if not found then raise exception 'demo_write_limit'; end if;
  delete from app.demo_write_budget where minute<bucket-interval '2 minutes';
end $$;

revoke all on function app.charge_public_demo_writes(bytea,integer) from public;
grant execute on function app.charge_public_demo_writes(bytea,integer) to api_parent,api_staff,svc_sync;

commit;
