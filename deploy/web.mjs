import { assertRuntimeMode } from '../packages/domain/test-switches.mjs';
import { createServer,request as upstreamRequest } from 'node:http';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { apiBodyLimit, jispBodyLimit, photoBodyLimit, apiCsp, securityHeaders, sessionCookie } from '../packages/domain/headers.mjs';
import { requestPath, staticFile } from './static.mjs';
import { readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';

assertRuntimeMode();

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
const staffOrigin = new URL(process.env.PUBLIC_ORIGIN || 'http://localhost:3000');
const parentOrigin = new URL(process.env.PARENT_ORIGIN || staffOrigin);
const publicDemo = process.env.D3_PUBLIC_DEMO === '1';
const demoProxy = process.env.D3_DEMO_PROXY_IP;
if (publicDemo && demoProxy && !isIP(demoProxy)) throw new Error('D3_DEMO_PROXY_IP must be an IP address');
const splitHosts = staffOrigin.host !== parentOrigin.host;
if (staffOrigin.protocol==='https:' && staffOrigin.hostname===parentOrigin.hostname) {
  throw new Error('Configured HTTPS planes require separate hostnames');
}
const types = { js:'text/javascript',css:'text/css',html:'text/html; charset=utf-8',svg:'image/svg+xml',
  webmanifest:'application/manifest+json',png:'image/png',txt:'text/plain',woff2:'font/woff2',ico:'image/x-icon' };

function proxy(req,res,hostname,path) {
  const headers = { host:hostname };
  for (const name of ['origin','content-type','content-length','x-dnevnik3-session','x-dnevnik3-script']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  if (hostname === 'api-staff' || hostname === 'api-parent') {
    const sessionName = sessionCookie(hostname.slice(4),publicDemo) + '=';
    const names = path==='/api/v1/auth/eid/finish' ? [sessionName,'__Host-dnevnik3-eid='] : [sessionName];
    const cookies = req.headers.cookie?.split(';').map(value=>value.trim())
      .filter(value=>names.some(name=>value.startsWith(name)));
    if (cookies?.length) headers.cookie = cookies.join('; ');
  }
  if (hostname==='eid-mock') {
    const cookie=req.headers.cookie?.split(';').map(value=>value.trim()).find(value=>value.startsWith('d3-eid-mock='));
    if (cookie) headers.cookie=cookie;
  }
  const peer = req.socket.remoteAddress;
  // A local reverse proxy must overwrite the forwarding header with the client IP.
  // Ignore client-supplied forwarding headers on direct connections.
  const forwarded = publicDemo && demoProxy === peer ? req.headers['x-forwarded-for'] : undefined;
  headers['x-forwarded-for'] = isIP(forwarded ?? '') ? forwarded : peer;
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

// Leave enough time for clients to reuse an idle connection after a slow
// operation. A short idle timeout races the next request if the client has
// not yet processed the peer closing the socket.
createServer({ keepAliveTimeout: 30_000 },async (req,res) => {
  if (publicDemo) res.setHeader('X-Robots-Tag','noindex, nofollow');
  for (const [name,value] of Object.entries(securityHeaders)) res.setHeader(name,value);
  res.setHeader('content-security-policy',apiCsp);
  const path = requestPath(req.url);
  if (publicDemo && path==='/robots.txt' && ['GET','HEAD'].includes(req.method)) {
    res.writeHead(200,{'content-type':'text/plain; charset=utf-8'});
    return res.end('User-agent: *\nDisallow: /\n');
  }
  if (!path) return res.writeHead(404).end();
  if (!publicDemo && process.env.DEMO_TEST_PUSH === '1' && path.startsWith('/__test/push/')) return proxy(req,res,'push-sink',req.url);
  if (!publicDemo && process.env.DEMO_TEST_EID==='1'&&process.env.DEMO_TEST_PUSH==='1'&&path==='/__test/eid/authorize')
    return proxy(req,res,'eid-mock',req.url);
  const host = req.headers.host;
  if (splitHosts && host===parentOrigin.host && path==='/' && req.method==='GET') {
    const address = new URL(req.url,parentOrigin);
    if (address.searchParams.get('plane')!=='parent') {
      address.searchParams.set('plane','parent');
      return res.writeHead(302,{ location:'/' + address.search,'cache-control':'no-store' }).end();
    }
  }
  if (path === '/plane-config.json' && req.method === 'GET') {
    res.writeHead(200,{ 'content-type':'application/json','cache-control':'no-store' });
    return res.end(JSON.stringify({ staff:staffOrigin.origin,parent:parentOrigin.origin, ...(publicDemo ? {publicDemo} : {}) }));
  }
  for (const [prefix,plane,origin] of [['/api/v1','staff',staffOrigin],['/papi/v1','parent',parentOrigin]]) {
    if (path !== prefix && !path.startsWith(prefix + '/')) continue;
    if (splitHosts && host !== origin.host) return res.writeHead(404).end();
    const limit = req.method==='POST' && path==='/api/v1/students/photo'?photoBodyLimit:
      req.method==='POST' && path==='/api/v1/school-office/jisp'?jispBodyLimit:apiBodyLimit;
    if (Number(req.headers['content-length'])>limit) {
      // Reject declared oversize bodies before opening an upstream stream.
      req.resume();
      return res.writeHead(413,{'content-type':'application/json','cache-control':'no-store'})
        .end('{"error":"invalid_input"}');
    }
    return proxy(req,res,'api-' + plane,req.url);
  }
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
