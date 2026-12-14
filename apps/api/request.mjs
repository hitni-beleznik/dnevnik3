import { sessionCookie } from '../../packages/domain/headers.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { transaction } from './db.mjs';

export const hash = value => createHash('sha256').update(value, 'utf8').digest();
export const randomToken = () => randomBytes(32).toString('hex');
export const token = z.string().regex(/^[0-9a-f]{64}$/);

export class Failure extends Error {
  constructor(status, code) {
    super(code);
    this.statusCode = status;
    this.publicCode = code;
  }
}

export function security({ plane, redis, db }) {
  const demo = process.env.D3_PUBLIC_DEMO === '1';
  const cookie = sessionCookie(plane,demo);
  const sessionToken = demo ? z.string().regex(/^demo-[0-9a-f]{64}$/) : token;
  function authenticate(request) {
    const value = request.headers.cookie?.split(';').map(part => part.trim())
      .find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1);
    const [session, secret, ...rest] = value?.split('.') ?? [];
    if (!z.uuid().safeParse(session).success || !sessionToken.safeParse(secret).success || rest.length) {
      throw new Failure(401, 'session_required');
    }
    const expected = request.headers['x-dnevnik3-session'];
    if (expected !== undefined && expected !== session) throw new Failure(401,'session_required');
    return [session, secret];
  }
  async function rate(name, identifier, limit, seconds = 60) {
    const key = 'rate:' + plane + ':' + name + ':' + hash(identifier).toString('hex');
    let count;
    try {
      count = await redis.eval(
        'local n=redis.call("INCR",KEYS[1]); if n==1 then redis.call("EXPIRE",KEYS[1],ARGV[1]); end; return n',
        { keys: [key], arguments: [String(seconds)] });
    } catch {
      throw new Failure(503, 'rate_service_unavailable');
    }
    if (count === limit + 1) console.warn(JSON.stringify({ event: 'rate_limit', plane, action: name }));
    if (count > limit) throw new Failure(429, 'rate_limited');
  }
  async function publicRate(request, name, identifier, limit) {
    // The proxy may see an entire school as one source. Keep a coarse ceiling
    // for anonymous traffic and apply the tighter limit to a credential or link.
    await rate(name + ':source', request.ip, 3000);
    if (identifier) await rate(name + ':credential', identifier, limit);
  }
  async function sessionRate(keys) {
    const active = await redis.exists('active:' + keys[0]);
    if (!active) {
      const idle = await db.auth.query(
        'update sessions set revoked_at=now() where id=$1 and token_hash=$2 and shared and revoked_at is null returning id',
        [keys[0],hash(keys[1])]);
      if (idle.rowCount) throw new Failure(401,'session_required');
    }
    await rate('request:session', keys.join('.'), 300);
  }
  async function identityRate({ user_id,device_id }) {
    await Promise.all([
      // Public visitors share the synthetic identity, but each has a different device.
      ...(demo ? [] : [rate('request:account', user_id, 300)]),
      rate('request:device', device_id, 300),
    ]);
  }
  const replayBudget = z.coerce.number().int().min(0).parse(process.env.STANDBY_REPLAY_BUDGET_BYTES ?? 1048576);
  async function standby(client) {
    // When idle, a replication keepalive advances the receive pointer without
    // changing the timestamp of the last replayed transaction.
    const { rows: [state] } = await client.query('select app.standby_current($1) as current', [replayBudget]);
    if (!state.current) throw new Failure(503, 'standby_not_current');
  }
  async function run(request, work, { write = false, credential = false, budget, isolated = false } = {}) {
    const keys = authenticate(request);
    await sessionRate(keys);
    const primary = isolated ? db.importRequests : credential ? db.auth : db.main;
    const replica = credential ? db.authStandby : db.standby;
    const begin = client => credential
      ? client.query('select app.begin_credential_request($1,$2,$3)', [...keys,plane])
      : client.query('select app.begin_request($1,$2)', keys);
    const identity = async client => (await client.query(
      'select app.current_user() as user_id,app.request_device() as device_id')).rows[0];
    const pupils = async client => (await client.query(
      `select school_id,student_id,app.is_guardian_of(student_id,school_id) as guardian
        from app.parent_pupils() order by school_id,student_id`)).rows;
    if (plane === 'parent' && !write) {
      const current = await transaction(primary, async client => {
        await begin(client);
        return { identity:await identity(client), pupils:credential ? null : await pupils(client) };
      },true,true);
      await identityRate(current.identity);
      let reading = false;
      try {
        return await transaction(replica, async client => {
          if (credential) await standby(db.standby);
          else await standby(client);
          await begin(client);
          // Check both snapshots before using any replica view. Revocations
          // take effect immediately even if unrelated WAL is still replaying.
          if (!credential && JSON.stringify(current.pupils) !== JSON.stringify(await pupils(client))) {
            throw new Failure(503,'standby_not_current');
          }
          reading = true;
          return work(client,keys,'standby');
        },true,true);
      } catch (error) {
        if (reading && !['08000','08003','08006','57P01','57P02','57P03','ECONNRESET','EPIPE','40001'].includes(error.code)) throw error;
      }
      return transaction(primary,async client => {
        await begin(client);
        return work(client,keys,'primary');
      },true);
    }
    return transaction(primary, async client => {
      if (budget) {
        await client.query("select set_config('statement_timeout',$1,true),set_config('transaction_timeout',$1,true)",[String(budget)]);
      }
      await begin(client);
      await identityRate(await identity(client));
      if (plane === 'staff' && !credential) {
        const { rows: [permission] } = await client.query('select app.is_staff_anywhere() as allowed');
        if (!permission.allowed && !(await client.query("select app.has_regional_office() or app.has_role(null,'ministry') as allowed")).rows[0].allowed) throw new Failure(403, 'staff_required');
      }
      return work(client, keys, 'primary');
    }, !write);
  }
  function setCookie(reply, session, secret, seconds) {
    const value = seconds ? session + '.' + secret : '';
    reply.header('set-cookie', cookie + '=' + value +
      '; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=' + seconds);
  }
  return { authenticate, publicRate, rate, sessionRate, identityRate, run, setCookie, standby };
}
