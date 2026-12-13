import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import { translate } from '../../packages/domain/serbian.mjs';
import { forms } from '../../packages/domain/documents.mjs';

const escape = text => String(text ?? '').replace(/[&<>"']/g,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;',
})[char]);

const fontCss = Promise.all(['cyrillic','latin-ext','latin'].map(async subset=>{
  const font = await readFile(new URL('../web/public/fonts/noto-sans-'+subset+'-wght-normal.woff2',import.meta.url));
  return "@font-face{font-family:"+subset+";src:url(data:font/woff2;base64,"+font.toString('base64')+") format('woff2');font-weight:100 900}";
})).then(css=>css.join('\n'));

async function render(browser,row) {
  const {content}=row;
  const t = value => escape(row.script==='latn'?translate(String(value ?? '')):value);
  const title = t(forms[content.form]);
  const date = value => value ? new Intl.DateTimeFormat('sr-Latn-RS',{dateStyle:'medium',timeZone:'Europe/Belgrade'}).format(new Date(value)) : '';
  const fields = [
    ['Ученик',content.name],['Школска година',content.year],['Одељење',content.classLabel],
    ['ЈОБ',content.job],['Датум уписа',date(content.enrolledOn)],
    ['Серијски број',row.serial_no],['Издато',date(row.issued_at)],['Издао',row.issuer],
  ];
  if (content.grades) fields.splice(3,0,['Полугодиште',content.term]);
  const watermarks = [row.demo?'ДЕМО':'',row.cancelled_at?'ПОНИШТЕНО':row.duplicate_of?'ДУПЛИКАТ':''].filter(Boolean);
  const context = await browser.newContext({offline:true,javaScriptEnabled:false,serviceWorkers:'block'});
  try {
    await context.route('**/*',route=>route.abort());
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html lang="sr-${row.script}"><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none';font-src data:;style-src 'unsafe-inline'">
      <title>${title}</title><style>${await fontCss}
      @page{size:A4;margin:20mm 21mm}
      body{font-family:latin,latin-ext,cyrillic,sans-serif;font-size:12pt;color:#1c2330;overflow-wrap:anywhere}
      header{border-bottom:1px solid #5b6270;padding-bottom:7mm;margin-bottom:8mm}
      header p{margin:0}h1{font-size:23pt;margin:5mm 0 0}
      dl{display:grid;grid-template-columns:45mm 1fr;gap:2mm;margin:0 0 9mm}dd{margin:0}
      table{border-collapse:collapse;width:100%;table-layout:fixed}td,th{border-bottom:1px solid #ccc;padding:2mm;text-align:left}
      th:first-child{width:55%}tr{break-inside:avoid}
      .watermark{position:fixed;inset:42% 0 auto;color:#983b3b;opacity:.22;text-align:center;
        font-size:42pt;font-weight:800;transform:rotate(-25deg);z-index:5;pointer-events:none}
      .notice{font-size:10pt;border-top:1px solid #ddd;padding-top:4mm;margin-top:8mm}
      </style></head><body>
      ${watermarks.length?'<div class="watermark">'+watermarks.map(t).join('<br>')+'</div>':''}
      <header><p>${t(content.school)} · ${t(content.city)}</p><h1>${title}</h1></header>
      <dl>${fields.filter(([,value])=>value).map(([label,value])=>'<dt>'+t(label)+'</dt><dd>'+t(value)+'</dd>').join('')}</dl>
      ${content.grades?'<table><thead><tr><th>'+t('Предмет')+'</th><th>'+t('Закључна оцена')+
        '</th></tr></thead><tbody>'+content.grades.map(row=>'<tr><td>'+t(row.subject)+'</td><td>'+t(row.grade)+'</td></tr>').join('')+'</tbody></table>':''}
      ${content.form==='diploma'?'<p>'+t('Диплома је преглед основних података. Правила издавања: верификовати.')+'</p>':''}
      ${row.cancel_reason?'<p>'+t('Разлог поништавања')+' · '+t(row.cancel_reason)+'</p>':''}
      <p class="notice">${t('Садржај за службени образац')}</p>
      </body></html>`,{timeout:8000,waitUntil:'load'});
    return await page.pdf({preferCSSPageSize:true,printBackground:true,timeout:10000});
  } finally { await context.close(); }
}

export function documentTasks(db) {
  return async () => {
    const {rows}=await db.query('select * from app.document_render_queue order by next_attempt,id limit 4');
    if (!rows.length) return;
    let browser;
    try {
      browser=await chromium.launch({
        executablePath:'/usr/bin/chromium',timeout:12000,
        env:{PATH:process.env.PATH,XDG_CONFIG_HOME:'/tmp/chromium-config',XDG_CACHE_HOME:'/tmp/chromium-cache'},
      });
      for (const row of rows) {
        let pdf;
        try { pdf=await render(browser,row); }
        catch { console.warn('document_render_failed'); }
        await db.query('select app.save_document_pdf($1,$2,$3)',[row.id,row.cancelled_at,pdf ?? null]);
      }
    } catch (error) {
      if (browser) throw error;
      for (const row of rows) await db.query('select app.save_document_pdf($1,$2,null)',[row.id,row.cancelled_at]);
      console.warn('document_browser_unavailable');
    } finally { await browser?.close(); }
  };
}
