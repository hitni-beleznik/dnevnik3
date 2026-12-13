import { createHash } from 'node:crypto';
import { readdir,readFile,writeFile } from 'node:fs/promises';

const root = new URL('../apps/web/out/',import.meta.url);
const assets = ['/','/mark.svg','/icon-192.png','/icon-512.png','/maskable.png','/favicon.ico','/manifest.webmanifest'];
for (const file of await readdir(new URL('_next/static/',root),{ recursive:true })) {
  if (/\.(css|js)$/.test(file)) assets.push('/_next/static/' + file);
}
for (const font of await readdir(new URL('fonts/',root))) {
  if (font.endsWith('.woff2')) assets.push('/fonts/' + font);
}
assets.sort();
const version = createHash('sha256');
for (const asset of assets) version.update(await readFile(new URL(asset === '/' ? 'index.html' : asset.slice(1),root)));
const body = await readFile(new URL('sw-template.js',root),'utf8');
await writeFile(new URL('sw.js',root),
  'const CACHE = "register-' + version.digest('hex').slice(0,20) + '";\nconst ASSETS = ' + JSON.stringify(assets) + ';\n' + body);
