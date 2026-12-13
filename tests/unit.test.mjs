import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCsv } from '../packages/domain/csv-encoding.mjs';
import { translate } from '../packages/domain/serbian.mjs';
import { payload } from '../packages/domain/write.mjs';
import { signatureMessage, rawToDer, base64url } from '../packages/sync/signature.mjs';
import { createPublicKey, verify } from 'node:crypto';

test('Serbian transliteration respects title and uppercase digraphs', () => {
  assert.equal(translate('Љиљана ЊЕГОШ Џак'), 'Ljiljana NJEGOŠ Džak');
});

test('accepts numeric grades up to five and rejects out-of-range values', () => {
  const grade = { type: 'grade', assignment: '60000000-0000-4000-8000-000000000001',
    student: '60000000-0000-4000-8000-000000000002', date: '2026-12-14', kind: 'oral', value: 5 };
  assert.equal(payload.safeParse(grade).success, true);
  assert.equal(payload.safeParse({ ...grade, value: 6 }).success, false);
  assert.equal(payload.safeParse({ ...grade, date: '2026-02-31' }).success, false);
});

test('JSONB sorts keys by encoded length then byte order and preserves epoch scale', () => {
  assert.equal(signatureMessage({ school: 's', year: 'y', id: 'o', device: 'd', seq: 1,
    time: 231, payload: { zzz: 'ћ', zz: [1, true], a: 'x' } }),
  '[1, "s", "y", "o", "d", 1, 231.000000, {"a": "x", "zz": [1, true], "zzz": "ћ"}]');
});

test('WebCrypto P-256 signatures verify as DER and reject an altered message', async () => {
  const device = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const key = createPublicKey({ key: Buffer.from(await crypto.subtle.exportKey('spki', device.publicKey)), format: 'der', type: 'spki' });
  const raw = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, device.privateKey, Buffer.from('lesson'));
  assert.equal(base64url(raw).length, 86);
  assert.equal(verify('sha256', Buffer.from('lesson'), key, rawToDer(new Uint8Array(raw))), true);
  assert.equal(verify('sha256', Buffer.from('grade'), key, rawToDer(new Uint8Array(raw))), false);
});

test('OpenPGP health details round-trip and oversized decrypted output is refused', async () => {
  const pgp = await import('../apps/api/node_modules/openpgp/dist/node/openpgp.mjs');
  const { encryptHealth,decryptHealth } = await import('../apps/api/health.mjs');
  const { publicKey,privateKey } = await pgp.generateKey({
    type:'rsa',rsaBits:2048,userIDs:[{ name:'Synthetic school key' }],format:'armored',
  });
  const receiver = await pgp.readKey({ armoredKey:publicKey });
  const binary = receiver.write();
  const detail = 'Лекарски преглед';
  const encrypted = await encryptHealth(detail,binary);
  assert.equal(encrypted.includes(Buffer.from(detail)),false);
  assert.equal(await decryptHealth(encrypted,privateKey),detail);
  const oversized = await pgp.encrypt({
    message:await pgp.createMessage({ text:'A'.repeat(17000) }),encryptionKeys:receiver,format:'binary',
    config:{ preferredCompressionAlgorithm:pgp.enums.compression.zlib },
  });
  await assert.rejects(() => decryptHealth(oversized,privateKey),/health_reason/);
});

test('omitted optional fields have the same signature bytes before and after JSON transport', () => {
  const operation = { school:'s',year:'y',id:'o',device:'d',seq:7,time:42,payload:{ value:4,note:undefined } };
  assert.equal(signatureMessage(operation),signatureMessage(JSON.parse(JSON.stringify(operation))));
});

test('operation text is cleaned before a client can sign it', () => {
  const operation = { type:'lesson',assignment:'60000000-0000-4000-8000-000000000001',
    date:'2026-12-14',period:1,block:false,absences:[],topic:'  Увод'+String.fromCharCode(0,7)+'  ' };
  assert.equal(payload.parse(operation).topic,'Увод');
  assert.equal(payload.safeParse({ ...operation,topic:String.fromCharCode(0) }).success,false);
});

test('API registration fails when an input schema is missing', async () => {
  const { default:Fastify } = await import('../apps/api/node_modules/fastify/fastify.js');
  const { enforceRouteSchemas,noInput } = await import('../apps/api/routes.mjs');
  const app = Fastify({ exposeHeadRoutes:false });
  enforceRouteSchemas(app);
  app.get('/readyz',noInput,()=>({ ok:true }));
  assert.throws(()=>app.post('/missing',()=>({ ok:true })),/Missing input schema/);
  assert.throws(()=>app.get('/:id',noInput,()=>({ ok:true })),/Missing input schema/);
  await app.close();
});

test('decodes Serbian CSV exports in UTF-8, Windows-1250, Windows-1251 and CP852', () => {
  const cases = [
    ['utf-8',Buffer.from('Ђорђе'),'Ђорђе'],
    ['utf-8',Buffer.from('\ufeffЂорђе'),'Ђорђе'],
    ['windows-1250',Buffer.from([0xd0,0x6f,0x72,0xf0,0x65]),'Đorđe'],
    ['windows-1251',Buffer.from([0x80,0xee,0xf0,0x90,0xe5]),'Ђорђе'],
    ['cp852',Buffer.from([0xd1,0x6f,0x72,0xd0,0x65]),'Đorđe'],
  ];
  for (const [encoding,bytes,csv] of cases) assert.deepEqual(decodeCsv(bytes),{csv,encoding});
});

test('production rejects public demo mode while the default is off',async () => {
  const { assertRuntimeMode } = await import('../packages/domain/test-switches.mjs');
  assert.doesNotThrow(() => assertRuntimeMode({},false));
  assert.doesNotThrow(() => assertRuntimeMode({ D3_PUBLIC_DEMO:'0' },false));
  assert.doesNotThrow(() => assertRuntimeMode({ D3_PUBLIC_DEMO:'1' },true));
  assert.throws(() => assertRuntimeMode({ D3_PUBLIC_DEMO:'1' },false),/D3_PUBLIC_DEMO/);
});
