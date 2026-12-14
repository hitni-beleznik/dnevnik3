begin;
set local role migrator;

-- A link belongs to the account, not to the lifetime of the linking session.
drop trigger unlink_eid_on_revocation on sessions;
drop function app.unlink_eid_on_revocation();

-- Identify all eID devices, including old ones superseded before 0038.
create or replace function app.unlink_account_eid() returns void language plpgsql security definer
set search_path=pg_catalog,public,app,pg_temp as $$
declare context jsonb:=app.request_context();
declare actor uuid:=app.current_user();
declare request_session uuid:=(context->>4)::uuid;
declare event jsonb:='{"event":"eid_unlinked"}';
begin
  if actor is null then raise insufficient_privilege; end if;
  perform app.lock_account(actor);
  if not app.eid_passkey_session(request_session) then raise insufficient_privilege; end if;
  delete from app.eid_links where user_id=actor;
  if not found then return; end if;
  update sessions s set revoked_at=now() from devices d
    where s.user_id=actor and s.device_id=d.id and s.revoked_at is null
      and (d.eid_provider is not null or exists(select from login_events e where e.device_id=d.id and e.method='eid'));
  insert into app.audit_pending(stream_kind,stream_id,actor_id,session_id,device_id,table_name,row_id,action,payload,payload_hash)
  values('user',actor,actor,request_session,(context->>5)::uuid,'eid_links',actor,'delete',event,sha256(convert_to(event::text,'UTF8')));
end $$;

-- Account-wide alerts have no school scope. Keep their policy tied to the
-- recipient and the active oversight role, including in the Security screen.
alter table notifications alter column school_id drop not null;
alter table notifications add check (school_id is not null or (kind='login_alert' and student_id is null));
alter policy own_notifications on notifications
  using (user_id=app.current_user() and (app.is_staff(school_id)
    or (school_id is null and (app.has_regional_office() or app.has_role(null,'ministry')))));
alter policy read_notification on notifications
  using (user_id=app.current_user() and (app.is_staff(school_id)
    or (school_id is null and (app.has_regional_office() or app.has_role(null,'ministry')))));

alter policy own_preferences on notification_prefs
  using (user_id=app.current_user() and
    (app.is_staff_anywhere() or app.has_regional_office() or app.has_role(null,'ministry')));
alter policy own_subscription on push_subscriptions
  using (user_id=app.current_user() and
    (app.is_staff_anywhere() or app.has_regional_office() or app.has_role(null,'ministry')));

alter table jobs.mail_outbox alter column school_id drop not null;
alter table jobs.mail_outbox add check (school_id is not null or kind='login');
-- A single quota bucket for oversight alerts, without a synthetic school.
alter table jobs.mail_quota drop constraint mail_quota_pkey;
alter table jobs.mail_quota alter column school_id drop not null;
alter table jobs.mail_quota add unique nulls not distinct(school_id);

create or replace function app.queue_login_alert(p_session uuid) returns void
language sql security definer set search_path=pg_catalog,public,app,pg_temp as $$
  with destinations as (
    select distinct school_id,user_id from memberships
    where user_id=app.current_user() and active and role not in ('guardian','student')
      and app.request_context()->>4=p_session::text
  ), push_alert as (
    insert into notifications(school_id,user_id,kind,dedupe_key)
    select school_id,user_id,'login_alert','login:'||p_session||':'||coalesce(school_id::text,'account')
    from destinations on conflict do nothing
  )
  insert into jobs.mail_outbox(school_id,recipient,kind,dedupe)
  select m.school_id,v.email,'login','login:'||p_session||':'||coalesce(m.school_id::text,'account')
  from destinations m join app.verified_addresses v using(user_id)
  on conflict do nothing
$$;

commit;
