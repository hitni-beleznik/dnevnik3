import { createServer } from 'node:http';
import { chromium } from 'playwright-core';

const maxHtml = 1024 * 1024;
let browser;
let busy = false;

async function render(html) {
  if (!browser?.isConnected()) {
    browser = await chromium.launch({
      executablePath:'/usr/bin/chromium',
      chromiumSandbox:true,
      timeout:8000,
      env:{PATH:process.env.PATH,HOME:'/tmp',XDG_CONFIG_HOME:'/tmp/chromium-config',XDG_CACHE_HOME:'/tmp/chromium-cache'},
    });
  }
  const context = await browser.newContext({offline:true,javaScriptEnabled:false,serviceWorkers:'block'});
  try {
    await context.route('**/*',route=>route.abort());
    const page = await context.newPage();
    await page.setContent(html,{timeout:5000,waitUntil:'load'});
    return await page.pdf({preferCSSPageSize:true,printBackground:true,timeout:8000});
  } finally { await context.close(); }
}

createServer({requestTimeout:30000,headersTimeout:5000},async (req,res)=>{
  if (req.method!=='POST' || req.url!=='/render') {
    res.writeHead(404).end();
    return;
  }
  const length = Number(req.headers['content-length']);
  if (req.headers['content-type']!=='text/html; charset=utf-8' ||
      !Number.isSafeInteger(length) || length<=0 || length>maxHtml) {
    res.writeHead(400).end();
    return;
  }
  if (busy) {
    res.writeHead(429).end();
    return;
  }
  busy=true;
  try {
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const pdf=await render(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200,{'content-type':'application/pdf','content-length':pdf.length,'cache-control':'no-store'}).end(pdf);
  } catch {
    console.warn('document_render_failed');
    res.writeHead(503).end();
  } finally { busy=false; }
}).listen(8080,'0.0.0.0');
