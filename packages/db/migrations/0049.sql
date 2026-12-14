begin;
set local role migrator;

create function app.acquire_heavy_export_slot(p_school uuid) returns void
language plpgsql set search_path=pg_catalog,public,app,pg_temp as $$
declare deadline timestamptz:=clock_timestamp()+interval '9 seconds';
begin
  -- A school cannot queue for a global slot while it already owns one.
  loop
    exit when pg_try_advisory_xact_lock(hashtextextended('dnevnik3-heavy-export-school:'||p_school,0));
    if clock_timestamp()>=deadline then raise lock_not_available using message='bulk_export_busy'; end if;
    perform pg_sleep(0.05);
  end loop;
  loop
    for slot in 1..2 loop
      if pg_try_advisory_xact_lock(hashtextextended('dnevnik3-heavy-export-slot:'||slot,0)) then return; end if;
    end loop;
    if clock_timestamp()>=deadline then raise lock_not_available using message='bulk_export_busy'; end if;
    perform pg_sleep(0.05);
  end loop;
end $$;

revoke all on function app.acquire_heavy_export_slot(uuid) from public;

do $$
declare target regprocedure;
declare definition text;
begin
  for target in values
    ('app.jisp_live_register(uuid,uuid)'::regprocedure),
    ('app.jisp_archive(uuid,uuid)'::regprocedure),
    ('app.issue_class_documents(uuid,uuid,uuid,uuid,form_kind,term_no,text,boolean)'::regprocedure)
  loop
    definition:=pg_get_functiondef(target);
    if strpos(definition,'perform app.acquire_heavy_export_slot();')=0 then
      raise exception 'Missing export admission point for %',target;
    end if;
    execute replace(definition,'perform app.acquire_heavy_export_slot();','perform app.acquire_heavy_export_slot(p_school);');
  end loop;
end $$;

drop function app.acquire_heavy_export_slot();
commit;
