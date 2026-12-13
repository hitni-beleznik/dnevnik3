import { demoBuild } from '../../packages/domain/build-mode.mjs';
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

export async function documentHtml(row) {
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
  const watermarks = [demoBuild?'ДЕМО':'',row.cancelled_at?'ПОНИШТЕНО':row.duplicate_of?'ДУПЛИКАТ':''].filter(Boolean);
  return `<!doctype html><html lang="sr-${row.script}"><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none';font-src data:;style-src 'unsafe-inline'">
      <title>${title}</title><style>${await fontCss}
      @page{size:A4;margin:20mm 21mm}
      body{font-family:latin,latin-ext,cyrillic,sans-serif;font-size:12pt;color:#1c2330;overflow-wrap:anywhere}
      header{border-bottom:1px solid #5b6270;padding-bottom:7mm;margin-bottom:8mm}
      header p{margin:0}h1{font-size:23pt;margin:5mm 0 0}
      dl{display:grid;grid-template-columns:45mm 1fr;gap:2mm;margin:0 0 9mm}dd{margin:0}
      table{border-collapse:collapse;width:100%;table-layout:fixed}td,th{border-bottom:1px solid #ccc;padding:2mm;text-align:left}
      th:first-child{width:55%}tr{break-inside:avoid}
      .watermark{position:fixed;inset:-12mm -12mm;display:grid;grid-template-columns:repeat(4,1fr);
        grid-template-rows:repeat(11,1fr);align-items:center;text-align:center;z-index:5;pointer-events:none;
        color:#843232;opacity:.48;font-size:19pt;font-weight:800}
      .watermark span{transform:rotate(-30deg)}
      .watermark .state{display:block;font-size:11pt}
      .marked-value{position:relative}
      .marked-value::after{content:attr(data-mark);position:absolute;inset:50% auto auto 2mm;z-index:5;
        transform:translateY(-50%) rotate(-24deg);pointer-events:none;color:#843232;opacity:.48;font-size:15pt;font-weight:800}
      .notice{font-size:10pt;border-top:1px solid #ddd;padding-top:4mm;margin-top:8mm}
      </style></head><body>
      ${watermarks.length?'<div class="watermark">'+Array.from({length:44},()=>'<span>'+
        watermarks.map((mark,index)=>index?'<small class="state">'+t(mark)+'</small>':t(mark)).join('')+'</span>').join('')+'</div>':''}
      <header><p>${t(content.school)} · ${t(content.city)}</p><h1>${title}</h1></header>
      <dl>${fields.filter(([,value])=>value).map(([label,value])=>{
        const marked=demoBuild&&['Ученик','Серијски број'].includes(label);
        return '<dt>'+t(label)+'</dt><dd'+(marked?' class="marked-value" data-mark="'+t('ДЕМО')+'"':'')+'>'+t(value)+'</dd>';
      }).join('')}</dl>
      ${content.grades?'<table><thead><tr><th>'+t('Предмет')+'</th><th>'+t('Закључна оцена')+
        '</th></tr></thead><tbody>'+content.grades.map(row=>'<tr><td>'+t(row.subject)+'</td><td>'+t(row.grade)+'</td></tr>').join('')+'</tbody></table>':''}
      ${content.form==='diploma'?'<p>'+t('Диплома је преглед основних података. Правила издавања: верификовати.')+'</p>':''}
      ${row.cancel_reason?'<p>'+t('Разлог поништавања')+' · '+t(row.cancel_reason)+'</p>':''}
      <p class="notice">${t('Садржај за службени образац')}${demoBuild?' · '+t('ДЕМО'):''}</p>
      </body></html>`;
}

async function render(row) {
  const response = await fetch('http://renderer:8080/render',{
    method:'POST',headers:{'content-type':'text/html; charset=utf-8'},body:await documentHtml(row),
    signal:AbortSignal.timeout(24000),redirect:'error',
  });
  const length=Number(response.headers.get('content-length'));
  if (!response.ok || response.headers.get('content-type')!=='application/pdf' || !Number.isSafeInteger(length) || length<=0 || length>4*1024*1024) {
    await response.body?.cancel();
    throw new Error('document_render_failed');
  }
  const pdf=Buffer.from(await response.arrayBuffer());
  if (pdf.subarray(0,5).toString()!=='%PDF-') throw new Error('document_render_failed');
  return pdf;
}

export function documentTasks(db) {
  return async () => {
    const {rows}=await db.query('select * from app.document_render_queue order by next_attempt,id limit 4');
    for (const row of rows) {
      let pdf;
      try { pdf=await render(row); }
      catch { console.warn('document_render_failed'); }
      await db.query('select app.save_document_pdf($1,$2,$3)',[row.id,row.cancelled_at,pdf ?? null]);
    }
  };
}
