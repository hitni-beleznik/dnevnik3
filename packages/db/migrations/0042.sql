begin;
set local role migrator;

alter table app.oversight_dirty add column queued_at timestamptz not null default clock_timestamp();

create function app.oversight_pending_since(p_year uuid,p_region uuid) returns timestamptz
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select min(q.queued_at) from app.oversight_dirty q left join schools s on s.id=q.school_id
  where q.year_id=p_year and (p_region is null or s.region_id=p_region or exists (
    select from app.school_oversight_daily d
    where (d.year_id,d.school_id,d.region_id)=(q.year_id,q.school_id,p_region)
  ))
$$;

create or replace function app.oversight_hidden(metric text,value bigint,support bigint,population bigint)
returns boolean language sql immutable as $$
  select case metric
    when 'pupils' then value between 1 and 4
    when 'under_minimum' then value between 1 and 4
      or (population between 1 and 9 and population-value between 0 and 4)
    when 'unjustified' then value>0 and (support<5 or (population<10 and population-support between 0 and 4))
    when 'pending_exams' then value>0 and (support<5 or (population<10 and population-support between 0 and 4))
    else false
  end
$$;

create or replace function app.oversight_round(metric text,value bigint) returns bigint language sql immutable as $$
  select case when metric in ('pupils','under_minimum','unjustified','pending_exams','logged','planned')
    then ((value+2)/5)*5 else value end
$$;

-- Choose secondary cells before filtering the list, so an export or filter
-- cannot expose a cell withheld in the unfiltered answer.
create function app.regional_disclosure(p_region uuid,p_year uuid,p_term term_no)
returns table(id uuid,name text,level school_level,city text,pupils bigint,key text,
  published bigint,unpaired boolean)
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  with cells as (
    select s.id,s.name,s.level,s.city,coalesce(d.pupils,0) as pupils,m.key,m.value,
      app.oversight_hidden(m.key,m.value,m.support,coalesce(d.pupils,0)) as hidden
    from schools s left join app.school_oversight_daily d
      on (d.year_id,d.term,d.school_id)=(p_year,p_term,s.id)
    cross join lateral app.oversight_metrics(jsonb_build_object(
      'pupils',d.pupils,'under_minimum',d.under_minimum,'logged',d.logged,'planned',d.planned,
      'closed',d.closed,'classes',d.classes,'open_remarks',d.open_remarks,'unjustified',d.unjustified,
      'pending_exams',d.pending_exams,'absence_pupils',cardinality(d.absence_ids),'exam_pupils',cardinality(d.exam_ids))) m
    where s.region_id=p_region
  ), ranked as (
    select *, count(*) filter(where hidden) over(partition by key)=1
        and key in ('unjustified','pending_exams') as needs_partner,
      count(*) filter(where not hidden and pupils>=5 and value>0) over(partition by key) as candidates,
      row_number() over(partition by key order by (hidden or pupils<5 or value=0),pupils,id) as secondary_rank
    from cells
  )
  select id,name,level,city,pupils,key,
    case when hidden or (needs_partner and candidates>0 and secondary_rank=1) then null
      when key in ('logged','planned') then value
      else app.oversight_round(key,value) end,
    needs_partner and candidates=0
  from ranked
$$;

create or replace function app.regional_overview(p_region uuid,p_year uuid,p_term term_no,p_level school_level,p_city text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.can_read_region(p_region) then raise insufficient_privilege; end if;
  return (select coalesce(jsonb_agg(row_data order by name,id),'[]') from (
    select id,name,jsonb_build_object('id',id,'name',name,'level',level,'city',city,'structural_zero',pupils=0)
      ||jsonb_object_agg(key,published) as row_data
    from app.regional_disclosure(p_region,p_year,p_term)
    where (p_level is null or level=p_level) and (p_city is null or city=p_city)
    group by id,name,level,city,pupils
  ) grouped);
end $$;

create or replace function app.regional_oversight_tiles(p_region uuid,p_year uuid,p_term term_no)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
declare raw jsonb;
declare withheld jsonb;
begin
  if not app.can_read_region(p_region) then raise insufficient_privilege; end if;
  select metrics into raw from app.region_oversight where (region_id,year_id,term)=(p_region,p_year,p_term);
  select coalesce(jsonb_object_agg(key,null::bigint),'{}') into withheld
  from (select distinct key from app.regional_disclosure(p_region,p_year,p_term) where unpaired) keys;
  return jsonb_build_object('total',app.publish_oversight(raw)||withheld,
    'structural_zero',coalesce((raw->>'pupils')::bigint,0)=0,
    'pending_since',app.oversight_pending_since(p_year,p_region));
end $$;

revoke all on function app.regional_disclosure(uuid,uuid,term_no),app.oversight_pending_since(uuid,uuid) from public;

create or replace function app.national_overview(p_year uuid,p_term term_no) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.has_role(null,'ministry') then raise insufficient_privilege; end if;
  return (
    with cells as (
      select r.id,r.name,m.key,m.value,m.support,coalesce((o.metrics->>'pupils')::bigint,0) as pupils
      from regions r left join app.region_oversight o on (o.region_id,o.year_id,o.term)=(r.id,p_year,p_term)
      cross join lateral app.oversight_metrics(o.metrics) m
    ), marked as (
      select *,app.oversight_hidden(key,value,support,pupils) as hidden from cells
    ), ranked as (
      select *,count(*) filter(where hidden) over(partition by key) as hidden_count,
        count(*) filter(where not hidden and pupils>=5) over(partition by key) as candidates,
        row_number() over(partition by key order by (hidden or pupils<5),pupils,id) as secondary_rank
      from marked
    ), per_region as (
      select id,name,pupils=0 as structural_zero,jsonb_object_agg(key,
        case when not hidden and not (hidden_count=1 and candidates>0 and secondary_rank=1)
        then app.oversight_round(key,value) end) as metrics
      from ranked group by id,name,pupils
    ), national as (
      select key,case when not app.oversight_hidden(key,sum(value)::bigint,sum(support)::bigint,sum(pupils)::bigint)
        and not (max(hidden_count)=1 and max(candidates)=0) then app.oversight_round(key,sum(value)::bigint) end as value
      from ranked group by key
    )
    select jsonb_build_object('regions',coalesce((select jsonb_agg(to_jsonb(r) order by name,id) from per_region r),'[]'),
      'total',coalesce((select jsonb_object_agg(key,value) from national),'{}'),
      'structural_zero',not exists(select from cells where pupils>0),
      'pending_since',app.oversight_pending_since(p_year,null))
  );
end $$;

commit;
