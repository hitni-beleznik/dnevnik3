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
  const cookie = sessionCookie(plane);
  function authenticate(request) {
    const value = request.headers.cookie?.split(';').map(part => part.trim())
      .find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1);
    const [session, secret, ...rest] = value?.split('.') ?? [];
    if (!z.uuid().safeParse(session).success || !token.safeParse(secret).success || rest.length) {
      throw new Failure(401, 'session_required');
    }
    return [session, secret];
  }
  async function rate(request, name, account, limit, seconds = 60) {
    const identifiers = ['source:' + request.ip];
    if (account) identifiers.push('account:' + account);
    for (const id of identifiers) {
      const key = 'rate:' + plane + ':' + name + ':' + hash(id).toString('hex');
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
  }
  const replayBudget = z.coerce.number().int().min(0).parse(process.env.STANDBY_REPLAY_BUDGET_BYTES ?? 1048576);
  async function standby(client) {
    // When idle, a replication keepalive advances the receive pointer without
    // changing the timestamp of the last replayed transaction.
    const { rows: [state] } = await client.query('select app.standby_current($1) as current', [replayBudget]);
    if (!state.current) throw new Failure(503, 'standby_not_current');
  }
  async function run(request, work, { write = false, credential = false } = {}) {
    const keys = authenticate(request);
    await rate(request, 'request', keys[0], 300);
    const useStandby = plane === 'parent' && !write;
    const pool = credential ? (useStandby ? db.authStandby : db.auth) : (useStandby ? db.standby : db.main);
    return transaction(pool, async client => {
      if (useStandby) await standby(client);
      if (credential) await client.query('select app.begin_credential_request($1,$2,$3)', [...keys, plane]);
      else await client.query('select app.begin_request($1,$2)', keys);
      if (plane === 'staff' && !credential) {
        const { rows: [permission] } = await client.query('select app.is_staff_anywhere() as allowed');
        if (!permission.allowed) throw new Failure(403, 'staff_required');
      }
      return work(client, keys);
    }, !write);
  }
  function setCookie(reply, session, secret, seconds) {
    const value = seconds ? session + '.' + secret : '';
    reply.header('set-cookie', cookie + '=' + value +
      '; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=' + seconds);
  }
  return { authenticate, rate, run, setCookie, standby };
}
