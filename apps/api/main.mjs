import { assertRuntimeMode } from '../../packages/domain/test-switches.mjs';
import { enforceRouteSchemas,noInput } from './routes.mjs';
import { planeOrigin } from '../../packages/domain/deployment.mjs';
import { apiBodyLimit, apiCsp, securityHeaders } from '../../packages/domain/headers.mjs';
import Fastify from 'fastify';
import { createClient } from 'redis';
import { ZodError } from 'zod';
import { totpRoutes } from './m3-totp.mjs';
import { requireDemoDecision } from './demo-policy.mjs';
import { publicDemoRoutes } from './public-demo.mjs';
import { authRoutes } from './auth.mjs';
import { pool } from './db.mjs';
import { parentRoutes,pushRoutes } from './parent.mjs';
import { Failure, security as createSecurity } from './request.mjs';
import { staffRoutes } from './staff.mjs';
import { messageRoutes } from './messaging.mjs';
import { photoRoutes } from './m4-card.mjs';
import { registerOfficeRoutes } from './m4-office.mjs';
import { eidRoutes } from './m5-eid.mjs';
import { jispRoutes } from './m5-jisp.mjs';
import { oversightRoutes } from './m5-oversight.mjs';
import { syncRoutes } from './sync.mjs';

assertRuntimeMode();

const publicDemo = process.env.D3_PUBLIC_DEMO === '1';
const plane = process.env.PLANE;
if (!['staff','parent'].includes(plane)) throw new Error('PLANE must be staff or parent');
const origin = planeOrigin(plane);
const prefix = plane === 'staff' ? '/api/v1' : '/papi/v1';
const db = {
  auth:pool(process.env.AUTH_DB),
  main:pool(plane === 'staff' ? process.env.STAFF_DB : process.env.PARENT_DB),
  ...(plane === 'staff' ? { sync:pool(process.env.SYNC_DB),importRequests:pool(process.env.STAFF_DB,2) } : { standby:pool(process.env.STANDBY_DB),authStandby:pool(process.env.AUTH_STANDBY_DB,3) }),
};
const redis = createClient({ url:process.env.REDIS_URL, disableOfflineQueue:true });
redis.on('error', () => console.error('rate_service_connection_error'));
await redis.connect();

const app = Fastify({
  logger:{ redact:[
    'req.headers.cookie','req.headers.authorization','res.headers["set-cookie"]',
    'req.body','res.body','token','invite','setup','email','first_name','last_name','healthDetail',
  ] },
  disableRequestLogging:true, exposeHeadRoutes:false,bodyLimit:apiBodyLimit,trustProxy:publicDemo ? process.env.D3_DEMO_WEB_IP || false : 1,
});
enforceRouteSchemas(app);
app.addHook('onRoute',route=>{
  if (route.url.startsWith(prefix+'/')) requireDemoDecision(route.method,route.url.slice(prefix.length));
});
const security = createSecurity({ plane,redis,db,origin });
const config = { plane,redis,db,origin,security };
const counts = new Map();

app.addHook('onRequest', async (request,reply) => {
  reply.headers({ ...securityHeaders,'content-security-policy':apiCsp,'cache-control':'no-store' });
  if (publicDemo) reply.header('x-robots-tag','noindex, nofollow');
  if (['POST','PUT','PATCH','DELETE'].includes(request.method) && request.headers.origin !== origin) {
    throw new Failure(403,'origin_denied');
  }
});
app.addHook('onResponse', async (_request,reply) => {
  counts.set(reply.statusCode,(counts.get(reply.statusCode) || 0)+1);
});
app.setErrorHandler((error,request,reply) => {
  if (error instanceof Failure) return reply.code(error.statusCode).send({ error:error.publicCode });
  if (error instanceof ZodError) return reply.code(400).send({ error:'invalid_input' });
  if (error.code === '28000') {
    console.warn(JSON.stringify({ event:'authentication_failed',plane }));
    return reply.code(401).send({ error:'session_or_invite_invalid' });
  }
  if (error.code === 'P0001' && error.message === 'demo_write_limit') return reply.code(429).send({error:'rate_limited'});
  if (error.code === '42501') return reply.code(403).send({ error:'permission_denied' });
  if (error.code==='55P03' && error.message==='bulk_export_busy') {
    return reply.header('retry-after','1').code(503).send({ error:'bulk_export_busy' });
  }
  if (error.code==='23514' && /^(calendar|rollback|recovery|timetable|codebook)_[a-z_]+$/.test(error.message))
    return reply.code(409).send({error:error.message});
  if (error.code==='23514' && ['register_job_exists','register_job_transfer','register_roll_taken','transfer_source_entries','hardware_address_required','hardware_request_expired'].includes(error.message))
    return reply.code(409).send({error:error.message});
  if (error.code==='23514' && error.message==='demo_document_queue_full') return reply.code(429).send({error:error.message});
  if (['23505','23503','23514','23P01'].includes(error.code)) return reply.code(409).send({ error:'register_rule' });
  if ([400,413,415].includes(error.statusCode)) return reply.code(error.statusCode).send({ error:'invalid_input' });
  console.error(JSON.stringify({ event:'request_failed',plane,code:error.code ?? 'unknown',route:request.routeOptions?.url }));
  return reply.code(503).send({ error:'service_unavailable' });
});
if (publicDemo) publicDemoRoutes(app,prefix,config);

app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error:'route_unavailable' }));
app.get('/healthz', noInput, async () => ({ status:'ok',plane }));
app.get('/readyz', noInput, async () => {
  await Promise.all(Object.values(db).map(connection => connection.query('select 1')));
  await redis.ping();
  if (db.standby) await security.standby(db.standby);
  return { status:'ready',plane };
});
app.get('/metrics',noInput,async (_request,reply) => {
  const values = ['# TYPE dnevnik3_http_responses_total counter'];
  for (const [status,count] of counts) values.push(`dnevnik3_http_responses_total{plane="${plane}",status="${status}"} ${count}`);
  if (plane==='staff') {
    const { rows } = await db.main.query('select * from app.dead_letter_counts()');
    values.push('# TYPE dnevnik3_jobs_dead_letter_total counter');
    for (const {task,total} of rows) values.push(`dnevnik3_jobs_dead_letter_total{task=${JSON.stringify(task)}} ${total}`);
  }
  return reply.type('text/plain').send(values.join('\n')+'\n');
});

authRoutes(app,prefix,config);
totpRoutes(app,prefix,config);
pushRoutes(app,prefix,config);
messageRoutes(app,prefix,config);
photoRoutes(app,prefix,config);
if (plane === 'staff') {
  staffRoutes(app,prefix,config);
  registerOfficeRoutes(app,prefix,config);
  eidRoutes(app,prefix,config);
  jispRoutes(app,prefix,config);
  oversightRoutes(app,prefix,config);
  syncRoutes(app,prefix,config);
} else {
  parentRoutes(app,prefix,config);
}

await app.listen({ host:'0.0.0.0',port:8080 });
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,async () => {
  await app.close();
  await Promise.all(Object.values(db).map(connection => connection.end()));
  await redis.quit();
});
