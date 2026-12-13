begin;
set local role migrator;

alter table totp_secrets add column fallback_hash bytea unique check(octet_length(fallback_hash)=32);
grant insert(fallback_hash) on totp_secrets to svc_auth;

do $$
declare definition text;
begin
  select pg_get_functiondef('app.write_audit()'::regprocedure) into definition;
  execute replace(definition,'''secret_ciphertext'',''token_hash''','''secret_ciphertext'',''fallback_hash'',''token_hash''');
end $$;

commit;
