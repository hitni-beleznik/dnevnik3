begin;
set local role migrator;

-- In each published column a cell participates in one additive constraint.
-- Filters only project the already published rows, without a new subtotal.
-- Subtracting the other cells' bounds gives the exact feasible interval for
-- integer counts in that column. The screen does not publish row sums of
-- different measures, which would add constraints between columns.
create function app.oversight_inferences(shown bigint[], lows bigint[], highs bigint[], tile bigint)
returns table(cell integer,lo bigint,hi bigint)
language sql immutable set search_path=pg_catalog,public,app,pg_temp as $$
  with bounds as (
    select i, case when shown[i] is null then lows[i] when shown[i]=0 then 0
      else greatest(5,shown[i]-2) end as lb,
      case when shown[i] is null then highs[i] when shown[i]=0 then 0
      else least(highs[i],shown[i]+2) end as ub
    from generate_subscripts(shown,1) i
  ), sums as (
    select *,sum(lb) over() as lower_sum,sum(ub) over() as upper_sum from bounds
  )
  select i,
    case when tile is null then lb else greatest(lb,tile-2-(upper_sum-ub))::bigint end,
    case when tile is null then ub else least(ub,tile+2-(lower_sum-lb))::bigint end
  from sums where shown[i] is null
$$;

create function app.oversight_column_unsafe(shown bigint[], lows bigint[], highs bigint[], tile bigint)
returns boolean language sql immutable set search_path=pg_catalog,public,app,pg_temp as $$
  select exists(
    select from app.oversight_inferences(shown,lows,highs,tile) r
    where r.lo>r.hi
      or (tile is not null and r.lo>=1 and r.hi<=4 and
          (lows[r.cell]<>1 or highs[r.cell]<>4 or r.hi-r.lo<3))
  )
$$;

create function app.publish_oversight_column(metric text, vals bigint[], marked boolean[], caps bigint[],
  tile bigint, allow_partner boolean, other_view_visible boolean[] default null)
returns table(shown bigint[],total bigint)
language plpgsql stable set search_path=pg_catalog,public,app,pg_temp as $$
declare
  lows bigint[];
  highs bigint[];
  n integer;
  amount bigint;
  partner integer;
begin
  select array_agg(case when marked[i] then null else app.oversight_round(metric,vals[i]) end order by i),
    array_agg(case when marked[i] and vals[i] between 1 and 4 then 1 else 0 end order by i),
    array_agg(case when marked[i] and vals[i] between 1 and 4 then least(caps[i],4) else caps[i] end order by i),
    count(*) filter(where marked[i]),coalesce(sum(vals[i]) filter(where marked[i]),0)
  into shown,lows,highs,n,amount from generate_subscripts(vals,1) i;

  total:=tile;
  if total is not null and n>0 and (n<2 or amount<5) then
    if allow_partner then
      select i into partner from generate_subscripts(vals,1) i
        where not marked[i] and vals[i]>=5 and not coalesce(other_view_visible[i],false)
        order by vals[i],i limit 1;
    end if;
    if partner is not null then
      shown[partner]:=null;
      lows[partner]:=5;
      n:=n+1;
      amount:=amount+vals[partner];
    end if;
    if n<2 or amount<5 then total:=null; end if;
  end if;
  -- When suppression meets the count rule, an unsafe total is the only
  -- part that needs to be withheld. Keep the remaining cells published.
  if total is not null and n>0 and app.oversight_column_unsafe(shown,lows,highs,total) then total:=null; end if;
  if current_setting('app.audit_oversight',true)='on' and
    (app.oversight_column_unsafe(shown,lows,highs,total)
      or (total is not null and n>0 and (n<2 or amount<5))) then
    raise exception 'unsafe oversight release for %',metric;
  end if;
  return next;
end $$;

revoke all on function app.oversight_inferences(bigint[],bigint[],bigint[],bigint),
  app.oversight_column_unsafe(bigint[],bigint[],bigint[],bigint),
  app.publish_oversight_column(text,bigint[],boolean[],bigint[],bigint,boolean,boolean[]) from public;

create or replace function app.regional_disclosure(p_region uuid,p_year uuid,p_term term_no)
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
  ), columns as (
    select c.key,array_agg(c.id order by c.id) as ids,array_agg(c.value order by c.id) as vals,
      array_agg(c.hidden order by c.id) as marked,
      array_agg(case when c.key='under_minimum' then c.pupils else 1000000000000 end order by c.id) as caps,
      c.key<>'under_minimum' or coalesce(bool_or(c.value between 1 and 4 and c.hidden),false) as partners
    from cells c group by c.key
  ), released as materialized (
    select col.key,flat.id,flat.published,
      d.total is null as unpaired
    from columns col
    left join app.region_oversight r on (r.region_id,r.year_id,r.term)=(p_region,p_year,p_term)
    cross join lateral app.publish_oversight_column(col.key,col.vals,col.marked,col.caps,
      (app.publish_oversight(r.metrics)->>col.key)::bigint,col.partners) d
    cross join lateral unnest(col.ids,d.shown) flat(id,published)
  )
  select c.id,c.name,c.level,c.city,c.pupils,c.key,
    case when c.key in ('logged','planned') then c.value else d.published end,d.unpaired
  from cells c join released d using(id,key)
$$;

create or replace function app.national_overview(p_year uuid,p_term term_no) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,app,pg_temp set jit=off as $$
begin
  if not app.has_role(null,'ministry') then raise insufficient_privilege; end if;
  return (
    with accessible as materialized (
      select id from regions where app.can_read_region(id)
    ), local_withheld as materialized (
      select distinct r.id,d.key from accessible r
      cross join lateral app.regional_disclosure(r.id,p_year,p_term) d
      where d.unpaired and d.pupils>0
    ), cells as (
      select r.id,r.name,m.key,m.value,m.support,coalesce((o.metrics->>'pupils')::bigint,0) as pupils,
        w.id is not null as withheld,a.id is not null and w.id is null as visible_elsewhere
      from regions r left join accessible a using(id)
      left join app.region_oversight o on (o.region_id,o.year_id,o.term)=(r.id,p_year,p_term)
      cross join lateral app.oversight_metrics(o.metrics) m
      left join local_withheld w on (w.id,w.key)=(r.id,m.key)
    ), columns as (
      select c.key,array_agg(c.id order by c.id) ids,array_agg(c.value order by c.id) vals,
        array_agg(c.withheld or app.oversight_hidden(c.key,c.value,c.support,c.pupils) order by c.id) marked,
        array_agg(c.visible_elsewhere order by c.id) visible_elsewhere,
        array_agg(case when c.key='under_minimum' then c.pupils else 1000000000000 end order by c.id) caps,
        case when not bool_or(c.withheld) and not app.oversight_hidden(c.key,sum(c.value)::bigint,sum(c.support)::bigint,sum(c.pupils)::bigint)
          then app.oversight_round(c.key,sum(c.value)::bigint) end as tile
      from cells c group by c.key
    ), release as materialized (
      select col.key,col.ids,d.shown,d.total from columns col
      -- A suppression cannot protect another region if the same viewer
      -- can recover that value from their own regional tile.
      cross join lateral app.publish_oversight_column(col.key,col.vals,col.marked,col.caps,
        col.tile,true,col.visible_elsewhere) d
    ), per_region as (
      select c.id,c.name,c.pupils=0 as structural_zero,jsonb_object_agg(c.key,flat.published) metrics
      from release d cross join lateral unnest(d.ids,d.shown) flat(id,published)
      join cells c on (c.id,c.key)=(flat.id,d.key) group by c.id,c.name,c.pupils
    )
    select jsonb_build_object('regions',coalesce((select jsonb_agg(to_jsonb(r) order by name,id) from per_region r),'[]'),
      'total',coalesce((select jsonb_object_agg(key,total) from release),'{}'),
      'structural_zero',not exists(select from cells where pupils>0),
      'pending_since',app.oversight_pending_since(p_year,null))
  );
end $$;

commit;
