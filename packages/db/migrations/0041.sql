begin;
set local role migrator;

-- A zero complement is suppressed for a pupil subset. Its zero-valued
-- counterpart remains publishable except when only 1–4 pupils are in scope.
create function app.oversight_hidden(metric text,value bigint,support bigint,population bigint)
returns boolean language sql immutable as $$
  select case metric
    when 'pupils' then value between 1 and 4
    when 'under_minimum' then value between 1 and 4
      or (population-value between 1 and 4) or (value>0 and value=population)
    when 'unjustified' then value>0 and (support<5 or population-support between 0 and 4)
    when 'pending_exams' then value>0 and (support<5 or population-support between 0 and 4)
    else false
  end
$$;

create function app.oversight_round(metric text,value bigint) returns bigint language sql immutable as $$
  select case when metric in ('pupils','under_minimum') then ((value+2)/5)*5 else value end
$$;

create function app.oversight_metrics(raw jsonb) returns table(key text,value bigint,support bigint)
language sql immutable set search_path=pg_catalog,public,app,pg_temp as $$
  select m.key,coalesce((raw->>m.key)::bigint,0),coalesce((raw->>m.support)::bigint,0)
  from (values
    ('pupils','pupils'),('logged',null),('planned',null),('under_minimum','under_minimum'),
    ('unjustified','absence_pupils'),('closed',null),('classes',null),('pending_exams','exam_pupils'),('open_remarks',null)
  ) m(key,support)
$$;

create function app.publish_oversight(raw jsonb,tile boolean default false) returns jsonb
language sql immutable set search_path=pg_catalog,public,app,pg_temp as $$
  select jsonb_object_agg(key,case when (tile and key in ('pupils','under_minimum') and value>=5) or
    not app.oversight_hidden(key,value,support,coalesce((raw->>'pupils')::bigint,0))
    then app.oversight_round(key,value) end)
  from app.oversight_metrics(raw)
$$;

create or replace function app.regional_overview(p_region uuid,p_year uuid,p_term term_no,p_level school_level,p_city text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.can_read_region(p_region) then raise insufficient_privilege; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'level',s.level,'city',s.city,
        'structural_zero',coalesce(d.pupils,0)=0)
      ||app.publish_oversight(jsonb_build_object(
        'pupils',d.pupils,'under_minimum',d.under_minimum,'logged',d.logged,'planned',d.planned,
        'closed',d.closed,'classes',d.classes,'open_remarks',d.open_remarks,'unjustified',d.unjustified,
        'pending_exams',d.pending_exams,'absence_pupils',cardinality(d.absence_ids),'exam_pupils',cardinality(d.exam_ids)))
      order by s.name,s.id),'[]')
    from schools s left join app.school_oversight_daily d
      on (d.year_id,d.term,d.school_id)=(p_year,p_term,s.id)
    where s.region_id=p_region and (p_level is null or s.level=p_level) and (p_city is null or s.city=p_city));
end $$;

create function app.regional_oversight_tiles(p_region uuid,p_year uuid,p_term term_no)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare raw jsonb;
declare updated timestamptz;
begin
  if not app.can_read_region(p_region) then raise insufficient_privilege; end if;
  select metrics,refreshed_at into raw,updated from app.region_oversight
    where (region_id,year_id,term)=(p_region,p_year,p_term);
  return jsonb_build_object('total',app.publish_oversight(raw,true),
    'small_tiles',array(select key from app.oversight_metrics(raw)
      where value<5 and app.oversight_hidden(key,value,support,coalesce((raw->>'pupils')::bigint,0))),
    'structural_zero',coalesce((raw->>'pupils')::bigint,0)=0,'refreshed_at',updated);
end $$;
revoke all on function app.regional_oversight_tiles(uuid,uuid,term_no) from public;
grant execute on function app.regional_oversight_tiles(uuid,uuid,term_no) to api_staff;

create or replace function app.national_overview(p_year uuid,p_term term_no) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.has_role(null,'ministry') then raise insufficient_privilege; end if;
  return (
    with cells as (
      select r.id,r.name,m.key,m.value,m.support,coalesce((o.metrics->>'pupils')::bigint,0) as pupils,
        o.refreshed_at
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
        and not (max(hidden_count)=1 and max(candidates)=0) then app.oversight_round(key,sum(value)::bigint) end as value,
        sum(value)<5 and app.oversight_hidden(key,sum(value)::bigint,sum(support)::bigint,sum(pupils)::bigint) as small
      from ranked group by key
    )
    select jsonb_build_object('regions',coalesce((select jsonb_agg(to_jsonb(r) order by name,id) from per_region r),'[]'),
      'total',coalesce((select jsonb_object_agg(key,value) from national),'{}'),
      'small_tiles',array(select key from national where small),
      'structural_zero',not exists(select from cells where pupils>0),
      'refreshed_at',(select min(refreshed_at) from cells where pupils>0))
  );
end $$;

drop function app.hide_pupil_cell(bigint,bigint,bigint);
drop function app.calculate_school_oversight(uuid,term_no,uuid);
commit;
