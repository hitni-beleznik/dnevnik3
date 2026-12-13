begin;
set local role migrator;

alter table app.session_rollbacks add column result jsonb;
create index audit_row_history on audit_log(school_id,school_year_id,table_name,row_id,id desc);
create trigger audit_timetable_draft after insert or update or delete on app.timetable_drafts
  for each row execute function app.write_audit('timetable_drafts');

create function app.rollback_table(p_table text) returns regclass
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  select case when p_table in ('lessons','grades','absences','calendar_days','staff_members','class_groups',
    'class_group_members','classes','subjects','teaching_assignments','timetable_slots','students','enrollments',
    'student_private','memberships','guardians','inspection_replies','justification_requests')
    then to_regclass('public.'||p_table)
    when p_table='timetable_drafts' then 'app.timetable_drafts'::regclass
    end
$$;

create function app.rollback_key(p_table text,p_row jsonb) returns jsonb
language sql immutable set search_path=pg_catalog,public,app,pg_temp as $$
  select jsonb_build_object('school_id',p_row->'school_id') ||
    case p_table
    when 'class_group_members' then jsonb_build_object('group_id',p_row->'group_id','student_id',p_row->'student_id')
    when 'student_private' then jsonb_build_object('student_id',p_row->'student_id')
    else jsonb_build_object('id',p_row->'id') end ||
    case when p_row ? 'school_year_id' then jsonb_build_object('school_year_id',p_row->'school_year_id') else '{}'::jsonb end
$$;

create function app.rollback_clean(p_row jsonb) returns jsonb language sql immutable
set search_path=pg_catalog,public,app,pg_temp as $$
  select nullif(p_row,'null'::jsonb)-array['updated_at','class_teacher_notes','health_reason_ciphertext',
    'secret_ciphertext','token_hash','ip_hash','invite_token_hash','credential_id','public_key']
$$;

create function app.rollback_items(p_school uuid,p_year uuid,p_session uuid)
returns table(item_id bigint,table_name text,row_id uuid,item_key jsonb,first_id bigint,before_row jsonb,after_row jsonb)
language sql stable set search_path=pg_catalog,public,app,pg_temp as $$
  with entries as (
    select a.*, app.rollback_key(a.table_name,coalesce(nullif(a.payload->1,'null'),a.payload->0)) as item_key
    from audit_log a where (a.school_id,a.school_year_id,a.session_id)=(p_school,p_year,p_session)
      and a.stream_kind='staff'
  )
  select max(e.id),e.table_name,e.row_id,e.item_key,min(e.id),
    app.rollback_clean((array_agg(e.payload->0 order by e.id))[1]),
    app.rollback_clean((array_agg(e.payload->1 order by e.id desc))[1])
  from entries e group by e.table_name,e.row_id,e.item_key,e.row_id,
    -- Entries without a usable record identifier still appear in the plan.
    case when e.row_id is null or e.payload is null then e.id end
  order by max(e.id) desc
$$;

create function app.rollback_is_closed(p_year uuid,p_table text,p_before jsonb,p_after jsonb,p_lock boolean)
returns boolean language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare scope record;
begin
  for scope in
    select * from app.register_row_term(p_table,p_before) where p_table in ('grades','lessons','absences')
    union
    select * from app.register_row_term(p_table,p_after) where p_table in ('grades','lessons','absences')
    union
    select c.id,case when (coalesce(p_after,p_before)->>'day')::date<y.term2_starts_on then '1'::term_no else '2'::term_no end
    from classes c join school_years y on y.id=c.school_year_id where p_table='calendar_days'
      and (c.school_id,c.school_year_id)=((coalesce(p_after,p_before)->>'school_id')::uuid,p_year)
    union
    select c.id,co.term from classes c join class_council_sessions co on co.class_id=c.id
    where p_table in ('classes','class_groups','teaching_assignments','enrollments','timetable_slots','timetable_drafts')
      and (c.school_id,c.school_year_id,c.id)=((coalesce(p_after,p_before)->>'school_id')::uuid,p_year,
        (coalesce(p_after,p_before)->>case when p_table='classes' then 'id' else 'class_id' end)::uuid)
    order by 1,2
  loop
    if p_lock then perform app.lock_class_term(scope.class_id,scope.term); end if;
    if exists(select from class_council_sessions co where (co.class_id,co.term)=(scope.class_id,scope.term) and co.status='closed')
      then return true; end if;
  end loop;
  return false;
end $$;

create function app.rollback_item_state(p_school uuid,p_year uuid,p_session uuid,p_item record,p_lock boolean)
returns text language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare target regclass:=app.rollback_table(p_item.table_name);
declare predicate text;
declare current_row jsonb;
begin
  if p_item.table_name='guardians' and p_item.before_row is not null then return 'manual'; end if;
  if p_item.table_name='memberships' and coalesce(p_item.after_row,p_item.before_row)->>'role' not in ('teacher','class_teacher')
    then return 'manual'; end if;
  if target is null or p_item.item_key is null or (p_item.before_row is null and p_item.after_row is null) then return 'manual'; end if;
  if app.rollback_is_closed(p_year,p_item.table_name,p_item.before_row,p_item.after_row,p_lock) then return 'closed'; end if;
  select string_agg(format('t.%1$I=k.%1$I',field),' and ') into predicate from jsonb_object_keys(p_item.item_key) as k(field);
  execute format('select app.rollback_clean(to_jsonb(t)) from %1$s t,jsonb_populate_record(null::%1$s,$1) k where %2$s %3$s',
    target,predicate,case when p_lock then 'for update of t' else '' end)
    into current_row using p_item.item_key;
  if current_row is distinct from p_item.after_row or exists (
    select from audit_log a where (a.school_id,a.school_year_id,a.table_name,a.row_id)=
      (p_school,p_year,p_item.table_name,p_item.row_id)
    and a.id>p_item.first_id and a.session_id is distinct from p_session
    and app.rollback_key(a.table_name,coalesce(nullif(a.payload->1,'null'),a.payload->0))=p_item.item_key
  ) then return 'changed'; end if;
  if p_item.before_row is null and p_item.after_row->>'deleted_at' is not null then return 'withdrawn'; end if;
  if p_item.before_row is null and exists (
    select from (
      select 'absences' as tab,a.id from absences a
      where p_item.table_name='lessons' and (a.school_id,a.school_year_id,a.lesson_id)=(p_school,p_year,p_item.row_id)
        and a.deleted_at is null
      union all
      select 'grades',g.id from grades g
      where p_item.table_name='grades' and (g.school_id,g.school_year_id,g.corrects_grade_id)=(p_school,p_year,p_item.row_id)
        and g.deleted_at is null
    ) dependent
    where not exists(
      select from audit_log created where (created.school_id,created.school_year_id,created.session_id,created.table_name,created.row_id,created.action)=
        (p_school,p_year,p_session,dependent.tab,dependent.id,'insert')
      and not exists(select from audit_log later where (later.school_id,later.school_year_id,later.table_name,later.row_id)=
        (p_school,p_year,dependent.tab,dependent.id) and later.id>created.id and later.session_id is distinct from p_session)
    )
  ) then return 'dependency'; end if;
  return 'ready';
end $$;

create function app.rollback_plan(p_school uuid,p_year uuid,p_request uuid)
returns jsonb language plpgsql stable security definer
set search_path=pg_catalog,public,app,pg_temp set timezone='UTC' set datestyle='ISO, YMD' as $$
declare request app.session_rollbacks%rowtype;
begin
  if not app.is_school_admin(p_school) then raise insufficient_privilege; end if;
  select * into request from app.session_rollbacks where (school_id,school_year_id,id)=(p_school,p_year,p_request);
  if not found then raise insufficient_privilege; end if;

  return coalesce((select jsonb_agg(jsonb_build_object('id',i.item_id::text,'table',i.table_name,
    'status',case when request.approved_at is null then app.rollback_item_state(p_school,p_year,request.session_id,i,false)
      else coalesce((select entry->>'status' from jsonb_array_elements(request.result) entry
        where entry->>'id'=i.item_id::text),'manual') end,
    'payload',jsonb_build_array(i.after_row,i.before_row)) order by i.item_id desc)
    from app.rollback_items(p_school,p_year,request.session_id) i),'[]'::jsonb);
end $$;

-- Cascaded updates/deletes can erase legitimate later work. Require those
-- dependent records to be explicitly compensated before deleting the parent.
create function app.rollback_has_dependents(p_table regclass,p_row jsonb) returns boolean
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare fk record;
declare dependent boolean;
begin
  for fk in
    select c.conrelid::regclass as relation,
      string_agg(format('d.%I=k.%I',child.attname,parent.attname),' and ') as predicate
    from pg_constraint c
    cross join lateral unnest(c.conkey,c.confkey) cols(child_col,parent_col)
    join pg_attribute child on (child.attrelid,child.attnum)=(c.conrelid,cols.child_col)
    join pg_attribute parent on (parent.attrelid,parent.attnum)=(c.confrelid,cols.parent_col)
    where c.contype='f' and c.confrelid=p_table and c.confdeltype in ('c','n','d') and c.conparentid=0
    group by c.oid,c.conrelid
  loop
    execute format('select exists(select from %s d,jsonb_populate_record(null::%s,$1) k where %s)',
      fk.relation,p_table,fk.predicate) into dependent using p_row;
    if dependent then return true; end if;
  end loop;
  return false;
end $$;

create function app.compensate_rollback_item(p_school uuid,p_year uuid,p_item record) returns void
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare target regclass:=app.rollback_table(p_item.table_name);
declare record_type text:=case p_item.table_name when 'lessons' then 'lesson' when 'grades' then 'grade' when 'absences' then 'absence' end;
declare predicate text;
declare cols text;
declare vals text;
begin
  select string_agg(format('t.%1$I=k.%1$I',field),' and ') into predicate from jsonb_object_keys(p_item.item_key) as k(field);
  if record_type is not null or p_item.table_name='justification_requests' then
    insert into app.rollback_register_step values(pg_current_xact_id(),p_school,p_year,coalesce(record_type,'justification'),p_item.row_id,app.current_user());
  end if;
  if p_item.before_row is null then
    if record_type is not null then
      if record_type='lesson' and exists(select from absences where (school_year_id,lesson_id)=(p_year,p_item.row_id) and deleted_at is null)
        or record_type='grade' and exists(select from grades where (school_year_id,corrects_grade_id)=(p_year,p_item.row_id) and deleted_at is null)
      then raise foreign_key_violation; end if;
      execute format('update %1$s t set deleted_at=statement_timestamp(),deleted_by=app.current_user()%2$s
        from jsonb_populate_record(null::%1$s,$1) k where %3$s',target,
        case when record_type='grade' then ',delete_reason=''Враћање промена из пријаве''' else '' end,predicate)
        using p_item.item_key;
    else
      if app.rollback_has_dependents(target,p_item.after_row) then raise foreign_key_violation; end if;
      execute format('delete from %1$s t using jsonb_populate_record(null::%1$s,$1) k where %2$s',target,predicate) using p_item.item_key;
    end if;
  else
    select string_agg(quote_ident(a.attname),',' order by a.attnum),
      string_agg(format('v.%I',a.attname),',' order by a.attnum) into cols,vals
      from pg_attribute a where a.attrelid=target and a.attnum>0 and not a.attisdropped
      and a.attgenerated='' and a.attidentity='' and p_item.before_row ? a.attname
      and (p_item.after_row is null or p_item.before_row->a.attname is distinct from p_item.after_row->a.attname);
    if p_item.after_row is null then
      execute format('insert into %1$s(%2$s) select %3$s from jsonb_populate_record(null::%1$s,$1) v',target,cols,vals)
        using p_item.before_row;
    elsif cols is not null then
      execute format('update %1$s t set (%2$s)=(select %3$s) from jsonb_populate_record(null::%1$s,$1) v,
        jsonb_populate_record(null::%1$s,$2) k where %4$s',target,cols,vals,predicate)
        using p_item.before_row,p_item.item_key;
    end if;
  end if;
  if record_type is not null or p_item.table_name='justification_requests' then delete from app.rollback_register_step where xid=pg_current_xact_id(); end if;
end $$;

drop function app.approve_session_rollback(uuid,uuid,uuid);
create function app.approve_session_rollback(p_school uuid,p_year uuid,p_request uuid,p_items bigint[] default null) returns int
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp set timezone='UTC' set datestyle='ISO, YMD' as $$
declare request app.session_rollbacks%rowtype;
declare item record;
declare state text;
declare applied int:=0;
declare report jsonb:='[]';
declare timetable_changed boolean:=false;
begin
  perform app.lock_school_setup(p_school);
  perform app.require_writable_year(p_year);
  select * into request from app.session_rollbacks where (school_id,school_year_id,id)=(p_school,p_year,p_request) for update;
  if not found or request.requested_by=app.current_user() then raise insufficient_privilege; end if;
  if request.approved_at is not null then return request.operation_count; end if;
  if not app.verify_audit_chain(p_school,p_year,'staff') then raise check_violation using message='rollback_audit_unverified'; end if;
  for item in select * from app.rollback_items(p_school,p_year,request.session_id) loop
    state:=app.rollback_item_state(p_school,p_year,request.session_id,item,true);
    if state='ready' and (p_items is null or item.item_id=any(p_items)) then
      begin
        perform app.compensate_rollback_item(p_school,p_year,item);
        applied:=applied+1;
        timetable_changed:=timetable_changed or item.table_name='timetable_slots';
        state:='restored';
      exception when integrity_constraint_violation or insufficient_privilege then
        state:='dependency';
      end;
    elsif state='ready' then state:='unselected';
    end if;
    report:=report||jsonb_build_array(jsonb_build_object('id',item.item_id::text,'table',item.table_name,
      'status',state,'payload',jsonb_build_array(item.after_row,item.before_row)));
  end loop;
  if applied=0 then raise check_violation using message='rollback_unavailable'; end if;
  if timetable_changed then
    insert into app.timetable_versions(school_id,school_year_id,version,slots,publisher)
    select p_school,p_year,coalesce((select max(v.version) from app.timetable_versions v
      where (v.school_id,v.school_year_id)=(p_school,p_year)),0)+1,
      coalesce(jsonb_agg(to_jsonb(t) order by t.id),'[]'),app.current_user()
    from timetable_slots t join classes c on c.id=t.class_id
    where (t.school_id,c.school_year_id)=(p_school,p_year);
  end if;
  -- Persist only outcome identifiers and statuses. Read diffs from the immutable trail.
  update app.session_rollbacks set approved_by=app.current_user(),approved_at=statement_timestamp(),operation_count=applied,
    result=(select jsonb_agg(entry-'payload') from jsonb_array_elements(report) entry) where id=p_request;
  return applied;
end $$;

create or replace function app.enforce_register_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app, pg_temp as $$
declare
  actor uuid := app.current_user();
  changes text;
begin
  if actor is null or app.is_rollback_step(old.school_id,old.school_year_id,tg_argv[0],old.id)
    then return new; end if;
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

create or replace function app.decide_justification() returns trigger language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if app.is_rollback_step(old.school_id,old.school_year_id,'justification',old.id) then return new; end if;
  if old.status<>'pending' or new.status not in ('approved','rejected') then
    raise check_violation using message='A justification request can only be decided once';
  end if;
  if app.current_user() is not null then
    new.decided_by := app.current_user();
    new.decided_at := statement_timestamp();
  end if;
  update absences set status=case new.status when 'approved' then 'justified'::absence_status else 'unjustified'::absence_status end,
    decided_by=new.decided_by,decided_at=new.decided_at
    where (school_year_id,id)=(new.school_year_id,new.absence_id)
    and status='unresolved' and deleted_at is null;
  if not found then raise check_violation using message='Only an unresolved absence can be decided'; end if;
  return new;
end $$;

create function app.request_reported_rollback(p_school uuid,p_year uuid,p_session uuid,p_reason text,p_reported boolean)
returns uuid language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'director') then raise insufficient_privilege; end if;
  if not p_reported and not exists(select from sessions s join app.security_incidents i
    on i.user_id=s.user_id and i.school_id=p_school and i.created_at>=s.created_at where s.id=p_session)
    then raise check_violation using message='rollback_report_required'; end if;
  return app.request_session_rollback(p_school,p_year,p_session,p_reason);
end $$;

revoke execute on function app.request_session_rollback(uuid,uuid,uuid,text) from api_staff;
revoke all on function app.rollback_table(text),app.rollback_key(text,jsonb),app.rollback_clean(jsonb),
  app.rollback_items(uuid,uuid,uuid),app.rollback_is_closed(uuid,text,jsonb,jsonb,boolean),
  app.rollback_item_state(uuid,uuid,uuid,record,boolean),app.rollback_plan(uuid,uuid,uuid),
  app.rollback_has_dependents(regclass,jsonb),app.compensate_rollback_item(uuid,uuid,record),
  app.approve_session_rollback(uuid,uuid,uuid,bigint[]),app.request_reported_rollback(uuid,uuid,uuid,text,boolean) from public;
grant execute on function app.rollback_plan(uuid,uuid,uuid),app.approve_session_rollback(uuid,uuid,uuid,bigint[]),
  app.request_reported_rollback(uuid,uuid,uuid,text,boolean) to api_staff;
commit;
