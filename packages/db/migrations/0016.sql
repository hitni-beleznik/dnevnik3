begin;
set local role migrator;

-- Only an imported invitation can provision a new parent identity. The random,
-- single-recipient link proves access to that address. Existing accounts keep
-- their credentials and must authenticate before redeeming another invitation.
alter table guardians add column import_signup boolean not null default false;
create function app.mark_imported_guardian(p_school uuid,p_invite uuid,p_hash bytea) returns void
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
begin
  if not app.has_role(p_school,'coordinator') then raise insufficient_privilege; end if;
  update guardians set import_signup=true where school_id=p_school and id=p_invite
    and invite_token_hash=p_hash and accepted_at is null and user_id is null;
  if not found then raise check_violation; end if;
end $$;

create function app.claim_imported_guardian(p_hash bytea) returns uuid
language plpgsql security definer set search_path=pg_catalog,public,app,pg_temp as $$
declare address text;
declare account uuid;
begin
  select invite_email into address from guardians
    where invite_token_hash=p_hash and import_signup and invite_expires_at>statement_timestamp()
      and access_enabled and accepted_at is null and user_id is null for update;
  if not found then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended(address,821));
  select user_id into account from app.verified_addresses where email=address;
  if found then return account; end if;
  insert into users(first_name,last_name) values ('Родитељ','Демо налог') returning id into account;
  insert into app.verified_addresses(user_id,email) values(account,address);
  return account;
end $$;
revoke all on function app.mark_imported_guardian(uuid,uuid,bytea),app.claim_imported_guardian(bytea) from public;
grant execute on function app.mark_imported_guardian(uuid,uuid,bytea) to api_staff;
grant execute on function app.claim_imported_guardian(bytea) to svc_auth;

commit;
