begin;
set local role migrator;

-- Share a slot across schools and API instances. Reject contention before
-- building records or taking document locks that the active export may need.
create function app.acquire_heavy_export_slot() returns void
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not pg_try_advisory_xact_lock(hashtextextended('dnevnik3-heavy-export',0)) then
    raise lock_not_available using message='bulk_export_busy';
  end if;
end $$;

revoke all on function app.acquire_heavy_export_slot() from public;
grant execute on function app.acquire_heavy_export_slot() to api_staff;

-- A stable function cannot acquire a lock. Keep the existing record and
-- batch logic, inserting the guard after its permission and input checks.
alter function app.jisp_live_register(uuid,uuid) volatile;
alter function app.jisp_archive(uuid,uuid) volatile;

do $$
declare
  target regprocedure;
  anchor text;
  definition text;
begin
  for target,anchor in values
    ('app.jisp_live_register(uuid,uuid)'::regprocedure,'  return query'),
    ('app.jisp_archive(uuid,uuid)'::regprocedure,'  return query'),
    ('app.issue_class_documents(uuid,uuid,uuid,uuid,form_kind,term_no,text,boolean)'::regprocedure,
      '  perform pg_advisory_xact_lock(hashtextextended(''document-batch:''||p_batch,0));')
  loop
    definition:=pg_get_functiondef(target);
    if strpos(definition,anchor)=0 then
      raise exception 'Missing bulk export guard insertion point for %',target;
    end if;
    execute replace(definition,anchor,'  perform app.acquire_heavy_export_slot();'||E'\n'||anchor);
  end loop;
end $$;

commit;
