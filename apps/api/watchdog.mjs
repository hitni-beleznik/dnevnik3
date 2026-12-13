import { pool } from './db.mjs';

const pools = [pool(process.env.WATCH_PRIMARY, 1), pool(process.env.WATCH_STANDBY, 1)];
const roles = ['api_staff', 'api_parent', 'svc_auth', 'svc_sync', 'svc_jobs'];

async function scan(db) {
  const { rows } = await db.query(`
    select pid, pg_terminate_backend(pid, 1000) as terminated
    from pg_stat_activity a
    where a.backend_type='client backend' and a.usename=any($1)
      and ((a.state like 'idle in transaction%' and clock_timestamp()-a.state_change>interval '30 seconds')
        or (clock_timestamp()-a.xact_start > case a.usename
          when 'svc_sync' then interval '60 seconds' when 'svc_jobs' then interval '120 seconds'
          else interval '45 seconds' end
          and exists(select from pg_locks l where l.pid=a.pid and l.granted)))`, [roles]);
  if (rows.some(row => row.terminated)) console.warn('runtime_transaction_terminated');
}

let nextRotationCheck = 0;
while (true) {
  if (Date.now() >= nextRotationCheck) {
    try {
      await pools[0].query('select app.rotate_request_signing_key(false)');
      nextRotationCheck = Date.now() + 3600000;
    } catch { console.error('request_key_rotation_check_failed'); }
  }
  await Promise.all(pools.map(db => scan(db).catch(() => console.error('watchdog_scan_failed'))));
  await new Promise(resolve => setTimeout(resolve, 3000));
}
