begin;
set local role migrator;

create index enrollments_active_school_date_idx
  on enrollments(school_id,enrolled_on) where status='active';
create index enrollments_active_class_date_idx
  on enrollments(class_id,enrolled_on) where status='active';

-- Start from the caller's schools and classes. A correlated lookup keeps
-- each enrollment scan scoped even when PostgreSQL overestimates the size
-- of the permission sets returned by the helper functions.
create or replace function app.readable_pupils() returns table (school_id uuid,student_id uuid)
language sql stable security definer
set search_path = pg_catalog, public, app, pg_temp set timezone = 'Europe/Belgrade' as $$
  with readable as (
    select e.id,e.school_id,e.student_id
    from app.my_school_ids(array['pedagogue','secretary','coordinator','director']::member_role[]) s(id)
    cross join lateral (
      select e.id,e.school_id,e.student_id from enrollments e
      where e.school_id=s.id and e.status='active'
        and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
      offset 0
    ) e
    union
    select e.id,e.school_id,e.student_id
    from app.my_class_teacher_ids() c(id)
    cross join lateral (
      select e.id,e.school_id,e.student_id from enrollments e
      where e.class_id=c.id and e.status='active'
        and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
      offset 0
    ) e
    union
    select e.id,e.school_id,e.student_id
    from app.my_assignments() t
    cross join lateral (
      select e.id,e.school_id,e.student_id from enrollments e
      where e.class_id=t.class_id and e.status='active'
        and current_date between e.enrolled_on and coalesce(e.left_on,'infinity')
        and (t.group_id is null or exists (
          select from class_group_members g where (g.group_id,g.student_id)=(t.group_id,e.student_id)
            and current_date between coalesce(g.starts_on,'-infinity') and coalesce(g.ends_on,'infinity')
        ))
      offset 0
    ) e
  )
  select r.school_id,r.student_id from readable r
$$;

commit;
