import { createServer,request as upstreamRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const root = new URL('../apps/web/out/',import.meta.url);
const index = await readFile(new URL('index.html',root),'utf8');
const hashes = [...index.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
  .filter(match => match[1]).map(match => "'sha256-" + createHash('sha256').update(match[1]).digest('base64') + "'");
const csp = [
  "default-src 'none'", "script-src 'self' " + hashes.join(' '),
  "style-src 'self'", "style-src-attr 'unsafe-inline'", "connect-src 'self'",
  "img-src 'self' data:", "font-src 'self'", "manifest-src 'self'", "worker-src 'self'",
  "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');
const types = { js:'text/javascript',css:'text/css',html:'text/html; charset=utf-8',svg:'image/svg+xml',
  webmanifest:'application/manifest+json',png:'image/png',txt:'text/plain',woff2:'font/woff2' };

function proxy(req,res,hostname,path) {
  const headers = { host:hostname };
  for (const name of ['origin','content-type','content-length']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  if (hostname === 'api-staff' || hostname === 'api-parent') {
    const cookieName = 'dnevnik_' + hostname.slice(4) + '=';
    const cookie = req.headers.cookie?.split(';').map(value=>value.trim()).find(value=>value.startsWith(cookieName));
    if (cookie) headers.cookie = cookie;
  }
  headers['x-forwarded-for'] = req.socket.remoteAddress;
  const outgoing = upstreamRequest({ hostname,port:8080,path,method:req.method,headers,timeout:14000 },incoming => {
    res.writeHead(incoming.statusCode,incoming.headers);
    incoming.pipe(res);
  });
  outgoing.on('timeout',() => outgoing.destroy());
  outgoing.on('error',() => {
    if (res.headersSent) return res.destroy();
    res.writeHead(503,{ 'content-type':'application/json','cache-control':'no-store' });
    res.end('{"error":"service_unavailable"}');
  });
  req.on('aborted',() => outgoing.destroy());
  req.pipe(outgoing);
}

createServer(async (req,res) => {
  const url = new URL(req.url,'http://localhost');
  const path = url.pathname;
  if (process.env.DEMO_TEST_PUSH === '1' && path.startsWith('/__test/push/')) return proxy(req,res,'push-sink',req.url);
  if (path === '/api/v1' || path.startsWith('/api/v1/')) return proxy(req,res,'api-staff',req.url);
  if (path === '/papi/v1' || path.startsWith('/papi/v1/')) return proxy(req,res,'api-parent',req.url);
  const ops = path.match(/^\/(staff|parent)\/(healthz|readyz|metrics)$/);
  if (ops) return proxy(req,res,'api-' + ops[1],'/' + ops[2]);
  if (['/healthz','/readyz','/metrics'].includes(path)) return proxy(req,res,'api-staff',path);
  if (!['GET','HEAD'].includes(req.method) || !/^\/[A-Za-z0-9/_.-]*$/.test(path) || path.includes('..')) {
    res.writeHead(404).end();
    return;
  }
  try {
    const file = path === '/' ? 'index.html' : path.slice(1);
    const data = await readFile(new URL(file,root));
    res.writeHead(200,{
      'content-type':types[file.split('.').pop()] || 'application/octet-stream',
      'content-security-policy':csp,
      'cache-control':file.startsWith('_next/static/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'referrer-policy':'no-referrer',
      'x-content-type-options':'nosniff',
      'permissions-policy':'camera=(), microphone=(), geolocation=()',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404).end();
  }
}).listen(3000,'0.0.0.0');
