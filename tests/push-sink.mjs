import { createServer } from 'node:http';
import { createECDH,createPublicKey,randomBytes,randomUUID,verify } from 'node:crypto';
import { createClient } from '../apps/worker/node_modules/redis/dist/index.js';
import ece from '../apps/worker/node_modules/http_ece/ece.js';

const redis = createClient({ url:'redis://valkey:6379' });
await redis.connect();
const subscriptions = new Map();
const target = 'http://push-sink:8080';

async function verifyVapid(value) {
  const match = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(value ?? '');
  if (!match) return false;
  const [header,data,sig] = match[1].split('.');
  const { publicKey } = JSON.parse(await redis.get('push:vapid'));
  const point = Buffer.from(match[2],'base64url');
  if (publicKey !== match[2] || point.length !== 65) return false;
  const key = createPublicKey({ format:'jwk',key:{ kty:'EC',crv:'P-256',
    x:point.subarray(1,33).toString('base64url'),y:point.subarray(33).toString('base64url') } });
  const jwt = JSON.parse(Buffer.from(data,'base64url'));
  return jwt.aud===target && jwt.exp>Date.now()/1000 && verify('sha256',Buffer.from(header+'.'+data),
    { key,dsaEncoding:'ieee-p1363' },Buffer.from(sig,'base64url'));
}

createServer(async (req,res) => {
  const path = new URL(req.url,target).pathname;
  const reply = (status,body) => res.writeHead(status,{ 'content-type':'application/json' }).end(JSON.stringify(body));
  if (req.method==='POST' && path==='/__test/push/subscribe') {
    const id = randomUUID();
    const key = createECDH('prime256v1');
    const publicKey = key.generateKeys().toString('base64url');
    const auth = randomBytes(16).toString('base64url');
    subscriptions.set(id,{ key,auth,messages:[] });
    return reply(200,{ id,endpoint:target+'/deliver/'+id,keys:{ p256dh:publicKey,auth } });
  }
  const subscription = subscriptions.get(path.split('/').at(-1));
  if (!subscription) return reply(404,{ error:'unavailable' });
  if (req.method==='GET' && path.startsWith('/__test/push/')) return reply(200,subscription.messages);
  if (req.method==='POST' && path.startsWith('/deliver/')) {
    try {
      if (!await verifyVapid(req.headers.authorization) || req.headers['content-encoding']!=='aes128gcm') return reply(401,{});
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const content = ece.decrypt(Buffer.concat(chunks),{ version:'aes128gcm',privateKey:subscription.key,authSecret:subscription.auth });
      const message = JSON.parse(content);
      if (!subscription.messages.some(item=>item.id===message.id)) subscription.messages.push(message);
      return reply(201,{ delivered:true });
    } catch { return reply(400,{ error:'invalid_push' }); }
  }
  return reply(404,{ error:'unavailable' });
}).listen(8080,'0.0.0.0');
