import { createServer,request as upstreamRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { apiCsp, securityHeaders, sessionCookie } from '../packages/domain/headers.mjs';
import { requestPath, staticFile } from './static.mjs';
import { readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const root = await realpath(fileURLToPath(new URL('../apps/web/out/',import.meta.url)));
const index = await readFile(await staticFile(root, '/'),'utf8');
const hashes = [...index.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
  .filter(match => match[1]).map(match => "'sha256-" + createHash('sha256').update(match[1]).digest('base64') + "'");
const csp = [
  "default-src 'none'", "script-src 'self' " + hashes.join(' '),
  "style-src 'self'", "style-src-attr 'unsafe-inline'", "connect-src 'self'",
  "img-src 'self' data:", "font-src 'self'", "manifest-src 'self'", "worker-src 'self'",
  "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');
const types = { js:'text/javascript',css:'text/css',html:'text/html; charset=utf-8',svg:'image/svg+xml',
  webmanifest:'application/manifest+json',png:'image/png',txt:'text/plain',woff2:'font/woff2',ico:'image/x-icon' };

function proxy(req,res,hostname,path) {
  const headers = { host:hostname };
  for (const name of ['origin','content-type','content-length']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  if (hostname === 'api-staff' || hostname === 'api-parent') {
    const cookieName = sessionCookie(hostname.slice(4)) + '=';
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
  for (const [name,value] of Object.entries(securityHeaders)) res.setHeader(name,value);
  res.setHeader('content-security-policy',apiCsp);
  const path = requestPath(req.url);
  if (!path) return res.writeHead(404).end();
  if (process.env.DEMO_TEST_PUSH === '1' && path.startsWith('/__test/push/')) return proxy(req,res,'push-sink',req.url);
  if (path === '/api/v1' || path.startsWith('/api/v1/')) return proxy(req,res,'api-staff',req.url);
  if (path === '/papi/v1' || path.startsWith('/papi/v1/')) return proxy(req,res,'api-parent',req.url);
  if (!['GET','HEAD'].includes(req.method)) return res.writeHead(404).end();
  try {
    const file = path === '/' ? 'index.html' : path.slice(1);
    const data = await readFile(await staticFile(root,path));
    res.writeHead(200,{
      'content-type':types[file.split('.').pop()] || 'application/octet-stream',
      'content-security-policy':csp,
      'cache-control':file.startsWith('_next/static/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404).end();
  }
}).listen(3000,'0.0.0.0');
