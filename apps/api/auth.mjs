import { body,noInput } from './routes.mjs';
import { generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { z } from 'zod';
import { uuid } from '../../packages/domain/write.mjs';
import { rawToDer } from '../../packages/sync/signature.mjs';
import { Failure, hash, randomToken, token } from './request.mjs';
import { transaction } from './db.mjs';

const publicKeyInput = z.base64url().max(200);
const verifyInput = z.object({
  attempt: uuid,
  response: z.object({ id: z.base64url().max(2048) }).passthrough(),
  device: uuid, publicKey: publicKeyInput,
  deviceProof: z.base64url().length(86),
  label: z.string().trim().min(1).max(80),
});
const optionsInput = z.strictObject({ link:token.optional(),invite:token.optional(),shared:z.boolean().default(false) });
const assertionInput = verifyInput.extend({ invite:token.optional() });
const sessionInput = z.strictObject({ mode:z.enum(['others','self','one']),id:uuid.optional() });
const deviceInput = z.strictObject({ id:uuid });
const grantInput = z.strictObject({ device:uuid,publicKey:publicKeyInput });
const empty = body(z.strictObject({}).default({}));
const signInFailed = () => new Failure(401, 'sign_in_failed');

export function deviceKey(bytes) {
  try {
    const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1') return key;
  } catch {
    // Invalid SPKI is an ordinary authentication failure.
  }
  throw signInFailed();
}

export function authRoutes(app, prefix, { security, plane, origin, redis, db }) {
  const rpID = new URL(origin).hostname;
  const seconds = plane === 'staff' ? 8 * 3600 : 30 * 86400;
  const grantKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  app.post(prefix + '/auth/passkey/options', body(optionsInput), async request => {
    const { link, invite } = request.body;
    let { shared } = request.body;
    let hardware = false;
    await security.publicRate(request, 'passkey_options', link || invite, 60);
    if ((invite && plane !== 'parent') || (link && invite)) throw signInFailed();
    let user;
    let mode = 'authentication';
    if (link || invite) {
      const account = await transaction(db.auth, async client => {
        if (link) {
          const { rows } = await client.query(`
            select l.user_id,l.hardware from app.passkey_setups l where token_hash=$1 and expires_at>now() and used_at is null
            and ($2='staff' or exists(select from memberships m where m.user_id=l.user_id and m.active and m.role='student'))`,
            [hash(link),plane]);
          return rows[0];
        }
        const { rows } = await client.query('select coalesce(app.guardian_invite_account($1),app.claim_imported_guardian($1)) as user_id',
          [hash(invite)]);
        return rows[0];
      }, !invite);
      user = account?.user_id;
      hardware = account?.hardware ?? false;
      shared ||= hardware;
      if (!user) throw signInFailed();
      const { rowCount } = await db.auth.query('select id from webauthn_credentials where user_id=$1 and revoked_at is null limit 1', [user]);
      if (link || !rowCount) mode = 'registration';
    }
    const display = mode === 'registration' ? (await db.auth.query('select app.passkey_display_name($1,$2) as name',
      [user,invite ? hash(invite) : null])).rows[0].name : null;
    const options = mode === 'registration'
      ? await generateRegistrationOptions({
          rpID, rpName: 'Дневник3', userName: display, userDisplayName: display,
          userID: new TextEncoder().encode(user), attestationType: 'none',
          authenticatorSelection: { residentKey: 'required', userVerification: 'required',
            ...(shared ? { authenticatorAttachment:'cross-platform' } : {}) },
          supportedAlgorithmIDs: [-7, -257],
        })
      : await generateAuthenticationOptions({ rpID, userVerification: 'required' });
    if (shared && mode === 'registration') options.hints = hardware ? ['security-key'] : ['hybrid','security-key'];
    const attempt = randomUUID();
    await redis.set('challenge:' + attempt, JSON.stringify({
      plane, mode, user, shared, challenge: options.challenge,
      linkHash: link ? hash(link).toString('hex') : undefined,
      // The exact token is sent again by its holder. Store only its digest.
      inviteHash: invite ? hash(invite).toString('hex') : undefined,
    }), { EX: 180 });
    return { attempt, mode, options,...(hardware?{hardware:true}:{}) };
  });

  app.post(prefix + '/auth/passkey/verify', body(assertionInput), async (request, reply) => {
    const input = request.body;
    await security.publicRate(request, 'passkey_verify', input.response.id, 40);
    const record = JSON.parse(await redis.getDel('challenge:' + input.attempt));
    if (!record || record.plane !== plane || (input.invite ? hash(input.invite).toString('hex') : undefined) !== record.inviteHash) {
      throw signInFailed();
    }
    if (input.invite) await security.rate('invite:account', record.user, 20);
    const keyBytes = Buffer.from(input.publicKey, 'base64url');
    if (!verify('sha256', Buffer.from(record.challenge), deviceKey(keyBytes),
      rawToDer(Buffer.from(input.deviceProof, 'base64url')))) throw signInFailed();

    const lifetime = record.shared ? 7200 : seconds;
    const session = randomUUID();
    const secret = randomToken();
    const result = await transaction(db.auth, async client => {
      let user = record.user;
      let registration;
      if (record.mode === 'registration') {
        await client.query('select app.lock_account($1)',[user]);
        registration = await verifyRegistrationResponse({
          response: input.response, expectedChallenge: record.challenge,
          expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        }).catch(() => { throw signInFailed(); });
        if (!registration.verified) throw signInFailed();
      } else {
        const credentialId = Buffer.from(input.response.id,'base64url');
        const { rows:[owner] } = await client.query('select user_id from webauthn_credentials where credential_id=$1',[credentialId]);
        if (!owner) throw signInFailed();
        await client.query('select app.lock_account($1)',[owner.user_id]);
        const { rows: [credential] } = await client.query(`
          select id,user_id,public_key,sign_count from webauthn_credentials
          where credential_id=$1 and revoked_at is null for update`, [credentialId]);
        if (!credential || (user && user !== credential.user_id)) throw signInFailed();
        user = credential.user_id;
        const assertion = await verifyAuthenticationResponse({
          response: input.response, expectedChallenge: record.challenge, expectedOrigin: origin,
          expectedRPID: rpID, requireUserVerification: true, credential: {
            id: input.response.id, publicKey: new Uint8Array(credential.public_key), counter: Number(credential.sign_count),
          },
        }).catch(() => { throw signInFailed(); });
        if (!assertion.verified) throw signInFailed();
        await client.query('update webauthn_credentials set sign_count=$1 where id=$2',
          [assertion.authenticationInfo.newCounter, credential.id]);
      }
      const roles = plane === 'staff' ? ['teacher','class_teacher','coordinator','secretary','pedagogue','director','region','ministry'] : ['guardian','student'];
      const { rows:memberships } = await client.query('select role from memberships where user_id=$1 and active and role=any($2::member_role[])',
        [user, roles]);
      if (!memberships.length && (plane !== 'parent' || !input.invite)) throw signInFailed();
      if (record.linkHash) {
        const used = await client.query(`
          update app.passkey_setups set used_at=now() where token_hash=$1 and user_id=$2 and used_at is null and expires_at>now()`,
          [Buffer.from(record.linkHash, 'hex'), user]);
        if (!used.rowCount) throw signInFailed();
      }

      const { rows: [existing] } = await client.query('select user_id,public_key,revoked_at from devices where id=$1 for update', [input.device]);
      // Leave headroom for database clock granularity and the lifetime constraint.
      const expiresAt = new Date(Date.now() + (lifetime - 30) * 1000);
      if (existing) {
        if (existing.user_id !== user || !existing.public_key.equals(keyBytes)) throw signInFailed();
        if (existing.revoked_at) {
          if (!record.linkHash) throw new Failure(401,'device_revoked');
          await client.query('select app.restore_setup_device($1,$2,$3,$4,$5)',
            [user,input.device,keyBytes,session,expiresAt]);
        }
        await client.query(`insert into sessions(id,user_id,device_id,plane,token_hash,expires_at,ip_hash)
          values($1,$2,$3,$4,$5,$6,$7)`, [session,user,input.device,plane,hash(secret),expiresAt,hash(request.ip)]);
      } else {
        await client.query('select app.open_device_session($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [user,input.device,keyBytes,input.label,session,hash(secret),plane,expiresAt,hash(request.ip)]);
      }
      await client.query('select app.begin_credential_request($1,$2,$3)', [session,secret,plane]);
      if (record.shared) await client.query('update sessions set shared=true where id=$1',[session]);
      if (plane === 'staff') await client.query('update sessions set passkey_authenticated=true where id=$1',[session]);
      if (registration) {
        const credential = registration.registrationInfo.credential;
        await client.query('insert into webauthn_credentials(user_id,credential_id,public_key,sign_count) values($1,$2,$3,$4)',
          [user,Buffer.from(credential.id,'base64url'),Buffer.from(credential.publicKey),credential.counter]);
      }
      if (input.invite) {
        const { rows: [address] } = await client.query('select email from app.verified_addresses where user_id=$1', [user]);
        if (!address) throw signInFailed();
        const { rows: [{ accepted }] } = await client.query('select app.accept_guardian_invite($1,$2,$3,$4) as accepted',
          [input.invite,session,secret,address.email]);
        await client.query('select app.queue_recent_guardian_notifications($1)', [accepted]);
      }
      await client.query('insert into login_events(user_id,device_id,method,status,ip_hash) values($1,$2,$3,$4,$5)',
        [user,input.device,'passkey','success',hash(request.ip)]);
      if (plane === 'staff') await client.query('select app.queue_login_alert($1)', [session]);
      const learner = plane==='parent' && !input.invite && !memberships.some(row=>row.role==='guardian');
      return { user, session, device: input.device, newDevice: !existing, expiresAt,...(learner?{ learner:true }:{}) };
    });
    if (plane === 'parent') {
      // Let the first reads see the new session and guardian link together.
      const deadline = performance.now() + 2500;
      try {
        do {
          const { rows:[{ present }] } = await db.authStandby.query(
            'select exists(select from sessions where id=$1) as present',[session]);
          if (present) break;
          await new Promise(resolve => setTimeout(resolve,50));
        } while (performance.now() < deadline);
      } catch {
        // The committed session remains usable when standby reads recover.
      }
    }
    if (record.shared) {
      await redis.multi().set('shared:' + session,'1',{ EX:lifetime })
        .set('active:' + session,'1',{ EX:600 }).exec();
    }
    security.setCookie(reply, session, secret, lifetime - 30);
    return record.shared ? { ...result,shared:true } : result;
  });

  app.post(prefix + '/me/activity',empty,request => security.run(request,async (_client,[session]) => {
    await redis.expire('active:' + session,600);
    return { active:true };
  },{ credential:true }));

  app.get(prefix + '/me/sessions', noInput, request => security.run(request, async (client, [session]) => {
    const { rows } = await client.query(`
      select s.id,s.device_id,d.label,s.created_at,s.expires_at,s.revoked_at,s.id=$1 as current
      from sessions s join devices d on d.id=s.device_id
      where s.user_id=(select user_id from sessions where id=$1) and s.plane=$2
      order by s.created_at desc limit 100`, [session,plane]);
    return rows;
  }, { credential: true }));

  app.get(prefix + '/me/devices', noInput, request => security.run(request, async (client, [session]) => {
    const { rows } = await client.query(`
      select d.id,d.label,d.created_at,d.revoked_at,d.id=s.device_id as current from devices d
      join sessions s on s.user_id=d.user_id where s.id=$1 order by d.created_at desc limit 100`, [session]);
    return rows;
  }, { credential: true }));

  app.post(prefix + '/me/security-incident', empty, async (request,reply) => {
    await security.run(request, (client,keys) => client.query('select app.report_suspicious_login($1,$2,$3)',[...keys,plane]),
      { credential:true,write:true });
    security.setCookie(reply, null, null, 0);
    return { revoked:true };
  });

  if (plane === 'parent') app.delete(prefix + '/me/account', empty, async (request,reply) => {
    await security.run(request, (client,keys) => client.query('select app.remove_parent_account($1,$2)',keys),
      { credential:true,write:true });
    security.setCookie(reply, null, null, 0);
    return { removed:true };
  });

  app.delete(prefix + '/me/sessions', body(sessionInput), (request, reply) => security.run(request, async (client, [session]) => {
    const { mode, id } = request.body;
    if (mode === 'one' && !id) throw new Failure(400, 'invalid_input');
    await client.query(`
      update sessions set revoked_at=now() where user_id=(select user_id from sessions where id=$1)
      and plane=$2 and revoked_at is null
      and (($3='others' and id<>$1) or ($3='self' and id=$1) or ($3='one' and id=$4))`, [session,plane,mode,id]);
    if (mode === 'self' || id === session) security.setCookie(reply, null, null, 0);
    return { revoked: true };
  }, { credential: true, write: true }));

  app.delete(prefix + '/me/devices', body(deviceInput), request => security.run(request, async (client, [session]) => {
    const { id } = request.body;
    await client.query(`
      update devices set revoked_at=now() where id=$2 and revoked_at is null
        and user_id=(select user_id from sessions where id=$1)`, [session,id]);
    return { revoked: true };
  }, { credential: true, write: true }));

  if (plane === 'staff') app.post(prefix + '/devices', body(grantInput), request => security.run(request, async (client, [session, secret]) => {
    const input = request.body;
    const { rows: [device] } = await client.query(`
      select d.id,d.user_id from sessions s join devices d on d.id=s.device_id
      where s.id=$1 and d.id=$2 and d.public_key=$3 and d.revoked_at is null`,
      [session,input.device,Buffer.from(input.publicKey,'base64url')]);
    if (!device) throw signInFailed();
    await db.sync.query('select app.initialize_device_sync($1,$2,$3)', [device.id,session,secret]);
    if (await redis.exists('shared:' + session)) return { shared:true };
    const issued = Date.now();
    const grant = JSON.stringify({ device:device.id,user:device.user_id,issued,expires:issued + 7 * 86400000 });
    return { grant, signature: sign('sha256', Buffer.from(grant), { key: grantKeys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
      publicKey: grantKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
  }, { credential: true, write: true }));
}
