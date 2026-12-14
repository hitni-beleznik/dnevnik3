\set ON_ERROR_STOP on
begin;
set local app.audit_oversight='on';
select setseed(0.173);

do $$
declare
  vals bigint[];
  caps bigint[];
  marked boolean[];
  lows bigint[];
  highs bigint[];
  d record;
  inferred record;
  n integer;
  hidden_count integer;
  hidden_sum bigint;
  amount bigint;
  published_tile bigint;
  metric text;
  candidate_min bigint;
  candidate_max bigint;
  tested integer:=0;
begin
  if not app.oversight_column_unsafe(array[null,null]::bigint[],array[1,1]::bigint[],
      array[4,4]::bigint[],10) then
    raise exception 'auditor failed to detect a pinned cell';
  end if;
  if not app.oversight_column_unsafe(array[5,null,null]::bigint[],array[0,1,1]::bigint[],
      array[12,4,4]::bigint[],5) then
    raise exception 'auditor failed to detect the lower rounding edge';
  end if;

  for sample in 1..384 loop
    n:=2+floor(random()*7);
    metric:=(array['pupils','under_minimum','unjustified','pending_exams'])[1+sample%4];
    select array_agg(v order by i),array_agg(v+floor(random()*8)::bigint order by i),
      array_agg(v between 1 and 4 order by i),sum(v)
    into vals,caps,marked,amount
    from (select i,case when i=1 then 1+sample%4 else floor(random()*15)::bigint end v
      from generate_series(1,n) i) cases;
    published_tile:=app.oversight_round(metric,amount);

    select * into d from app.publish_oversight_column(metric,vals,marked,caps,published_tile,true);
    select count(*) filter(where d.shown[i] is null),
      coalesce(sum(vals[i]) filter(where d.shown[i] is null),0),
      array_agg(case when marked[i] then 1 when d.shown[i] is null then 5 else 0 end order by i),
      array_agg(case when marked[i] then least(4,caps[i]) else caps[i] end order by i)
    into hidden_count,hidden_sum,lows,highs from generate_series(1,n) i;

    if d.total is not null and (hidden_count<2 or hidden_sum<5) then
      raise exception 'invalid secondary suppression in sample %',sample;
    end if;
    if exists(select from generate_series(1,n) i where marked[i] and d.shown[i] is not null) then
      raise exception 'released a primary suppression in sample %',sample;
    end if;

    -- Enumerate attainable integer sums independently of the interval
    -- implementation. UNION collapses assignments with equal running sums.
    for inferred in select * from app.oversight_inferences(d.shown,lows,highs,d.total) loop
      with recursive possible(i,subtotal,observed) as (
        select 0,0::bigint,null::bigint
        union
        select p.i+1,p.subtotal+g,case when p.i+1=inferred.cell then g else p.observed end
        from possible p cross join lateral generate_series(
          case when d.shown[p.i+1] is null then lows[p.i+1]
            when d.shown[p.i+1]=0 then 0 else greatest(5,d.shown[p.i+1]-2) end,
          case when d.shown[p.i+1] is null then highs[p.i+1]
            when d.shown[p.i+1]=0 then 0 else least(highs[p.i+1],d.shown[p.i+1]+2) end
        ) g where p.i<n
      )
      select min(observed),max(observed) into candidate_min,candidate_max
      from possible where i=n and (d.total is null or subtotal between d.total-2 and d.total+2);
      if (inferred.lo,inferred.hi) is distinct from (candidate_min,candidate_max) then
        raise exception 'incorrect feasible bounds in sample %',sample;
      end if;
      if d.total is not null and inferred.lo>=1 and inferred.hi<=4 and
          (lows[inferred.cell]<>1 or highs[inferred.cell]<>4 or inferred.hi-inferred.lo<3) then
        raise exception 'narrowed a protected count in sample %',sample;
      end if;
    end loop;
    tested:=tested+1;
  end loop;
  raise notice 'Oversight suppression audit: % randomized tables checked',tested;
end $$;

-- Exercise the same column publisher used by the regional UI and CSV,
-- including the unfiltered data that fixes every filtered projection.
select count(*) as belgrade_regional_tables_checked
from regions r cross join (values('1'::term_no),('2'::term_no)) t(term)
where (select count(*) from app.regional_disclosure(r.id,app.demo_id(3),t.term))>0;
select app.set_request_context(app.demo_id(29990),null,null,null,app.request_role(),now()+interval '1 minute');
select count(*) as belgrade_ministry_tables_checked
from (values('1'::term_no),('2'::term_no)) t(term)
where jsonb_array_length(app.national_overview(app.demo_id(3),t.term)->'regions')>0;

rollback;

begin;
set local app.audit_oversight='on';

-- A person with both roles can see the third region's tile. With 4, 4
-- and 5 pupils, a national total of 15 and the regional tile of 5
-- leave only 2–4 as possible values for either hidden region.
do $$
declare
  y uuid:=app.demo_id(990001);
  viewer uuid:=app.demo_id(990002);
  known_region uuid:=app.demo_id(990005);
  regional_total jsonb;
  national jsonb;
begin
  insert into school_years(id,label,starts_on,term2_starts_on,ends_on)
    values(y,'Провера откривања','2040-09-01','2041-01-15','2041-08-31');
  insert into users(id,first_name,last_name) values(viewer,'Пример','Проверовић');
  insert into regions(id,name)
    select app.demo_id(990002+i),'Провера области '||i from generate_series(1,3) i;
  insert into memberships(user_id,role,region_id)
    values(viewer,'ministry',null),(viewer,'region',known_region);
  insert into schools(id,region_id,name)
    select app.demo_id(990005+i),app.demo_id(990002+i),'Провера школе '||i from generate_series(1,3) i;
  insert into app.school_oversight_daily(school_id,year_id,term,day,pupils,logged,planned,
      under_minimum,unjustified,closed,classes,pending_exams,open_remarks,region_id,refreshed_at)
    select app.demo_id(990005+i),y,'1',current_date,case when i=3 then 5 else 4 end,0,0,0,0,0,1,0,0,
      app.demo_id(990002+i),now() from generate_series(1,3) i;
  insert into app.region_oversight(region_id,year_id,term,metrics)
    select region_id,y,'1',jsonb_build_object('pupils',pupils)
    from app.school_oversight_daily where year_id=y;

  perform app.set_request_context(viewer,null,null,null,app.request_role(),now()+interval '1 minute');
  regional_total:=app.regional_oversight_tiles(known_region,y,'1')->'total'->'pupils';
  national:=app.national_overview(y,'1');
  if regional_total is distinct from '5'::jsonb or national->'total'->'pupils' is distinct from 'null'::jsonb then
    raise exception 'combined regional and Ministry publication can narrow a protected cell';
  end if;
end $$;
rollback;
