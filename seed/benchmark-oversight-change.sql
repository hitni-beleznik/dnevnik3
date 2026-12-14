\set ON_ERROR_STOP on
-- PERF-R1. A fixed-size class/day supplies the source facts at either
-- fixture scale. Only the cached inputs for that class grow with the term.
-- The bulk fixture builds these tables after its initial ANALYZE. Bring
-- their estimates up to date before timing a steady-state worker refresh.
analyze app.oversight_class_days,app.oversight_classes,app.oversight_people,
  app.school_oversight_daily,app.oversight_dirty;
begin;
select pg_advisory_xact_lock(hashtextextended('oversight-refresh',0));
do $$
declare grade_row grades;
declare lesson_row lessons;
declare absence_row absences;
declare school uuid:=app.demo_id(21001);
declare class uuid:=app.demo_id(100101);
declare year uuid:=app.demo_id(3);
declare started timestamptz;
declare elapsed double precision;
declare samples double precision[];
declare median_ms double precision;
declare worst double precision;
declare rounds int:=8;
declare metric text;
declare dirty_count int;
declare sibling_revision xid;
declare current_revision xid;
declare first_logged bigint;
begin
  if exists(select from app.oversight_dirty) then raise exception 'Fixture rollup has not drained'; end if;
  select * into strict grade_row from grades where (school_year_id,class_id)=(year,class) order by graded_on,id limit 1;
  select * into strict lesson_row from lessons where (school_year_id,class_id)=(year,class) order by lesson_date,id limit 1;
  select a.* into strict absence_row from absences a join lessons l
    on (l.school_year_id,l.id)=(a.school_year_id,a.lesson_id)
    where (l.school_year_id,l.class_id)=(year,class) order by l.lesson_date,a.id limit 1;

  select xmin into strict sibling_revision from app.oversight_classes
    where (year_id,school_id,term,class_id)=(year,school,'1',app.demo_id(100102));
  select logged into strict first_logged from app.school_oversight_daily
    where (year_id,school_id,term)=(year,school,'1');

  foreach metric in array array['grade','lesson','absence'] loop
    samples:='{}';
    for attempt in 1..rounds loop
      -- The mutation itself is outside the refresh budget. Toggle fields that
      -- change the cached input, including a change to the absence supporters.
      if metric='grade' then
        update grades set deleted_at=case when attempt%2=1 then now() end,
          deleted_by=case when attempt%2=1 then grade_row.teacher_id end
          where (school_year_id,id)=(year,grade_row.id);
      elsif metric='lesson' then
        update lessons set deleted_at=case when attempt%2=1 then now() end,
          deleted_by=case when attempt%2=1 then lesson_row.teacher_id end
          where (school_year_id,id)=(year,lesson_row.id);
      else
        update absences set status=case when attempt%2=1 then 'justified'::absence_status else 'unjustified'::absence_status end
          where (school_year_id,id)=(year,absence_row.id);
      end if;
      select count(*) into dirty_count from
        (select distinct school_id,year_id,class_id,day from app.oversight_dirty
          where school_id=school and class_id=class and day is not null) d;
      if dirty_count<>1 then raise exception 'Expected one dirty class/day for %; got %',metric,dirty_count; end if;
      started:=clock_timestamp();
      if app.refresh_oversight(1)<>1 then raise exception 'Expected exactly one school refresh'; end if;
      elapsed:=extract(epoch from clock_timestamp()-started)*1000;
      select xmin into strict current_revision from app.oversight_classes
        where (year_id,school_id,term,class_id)=(year,school,'1',app.demo_id(100102));
      if current_revision<>sibling_revision then raise exception 'An unaffected class was recomputed'; end if;
      if metric='lesson' and (select logged from app.school_oversight_daily
        where (year_id,school_id,term)=(year,school,'1'))<>first_logged-attempt%2 then
        raise exception 'The lesson change did not reach the school total';
      end if;
      if attempt>1 then samples:=array_append(samples,elapsed); end if;
      raise notice 'PERF-R1 % change %: % ms',metric,attempt,round(elapsed::numeric,2);
    end loop;
    select percentile_cont(0.5) within group(order by ms),max(ms) into median_ms,worst from unnest(samples) ms;
    raise notice 'PERF-R1 % warm median % ms, max % ms',metric,round(median_ms::numeric,2),round(worst::numeric,2);
    if median_ms>50 or worst>100 then
      raise exception 'PERF-R1 % refresh budget exceeded: median % ms, max % ms',metric,median_ms,worst;
    end if;
  end loop;
end $$;
rollback;
