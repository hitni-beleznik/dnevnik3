'use client';
import { useState } from 'react';
import { useResource } from './m2-shared.jsx';
import { api } from './client.mjs';

const bulkHelp='Обрада регистра или исправа је у току. Покушајте поново за тренутак.';

const outcomes={
  ready:'Провера је завршена. Можете да увезете записе.',
  imported:'Записи су увезени у регистар школе.',
  already_imported:'Ова размена је већ сачувана.',
  target_not_empty:'Изабрана година већ има уписе или сачувану размену.',
  year_mismatch:'Школска година у датотеци се не поклапа са изабраном годином.',
  invalid_rows:'Проверите означене редове.',
};
const issues={job_in_use:'ЈОБ је већ уписан',class_conflict:'Одељење има други разред',duplicate_roll:'Редни број је већ уписан',
  codebook_profile_unavailable:'Профил није у шифарнику',subject_conflict:'Предмет има другу шифру',
  unsupported_serial:'Неисправан серијски број',invalid_row:'Неисправан запис',missing_line_feed:'Недостаје крај реда',duplicate_pupil:'Поновљен ученик',
  duplicate_document:'Поновљен документ',invalid_enrolment_period:'Неисправан период уписа',
  invalid_final:'Неисправна закључна оцена',missing_reference:'Недостаје повезани запис'};
export function JispExchange({t,scope}) {
  const [file,setFile]=useState(null);
  const [bundle,setBundle]=useState(null);
  const [status,setStatus]=useState('');
  const [result,setResult]=useState(null);
  const [blockers,setBlockers]=useState([]);
  const [busy,setBusy]=useState(false);
  const [showArchive,setShowArchive]=useState(false);
  const path='/school-office/jisp';

  async function send(dryRun) {
    setBusy(true);
    setStatus('');
    setResult(null);
    try {
      if (!file||file.size>64*1024*1024-512) throw new Error('jisp_too_large');
      const value=bundle??JSON.parse(await file.text());
      const report=await api('staff',path,{method:'POST',body:{...scope,dryRun,bundle:value}});
      setBundle(value);
      setResult(report);
      if (report.outcome==='imported') setShowArchive(true);
    } catch (error) {
      setStatus({
        jisp_signature:'Потпис датотеке није важећи.',
        jisp_version:'Ова верзија формата није подржана.',
        jisp_too_large:'Датотека је превелика за увоз.',
      }[error.message]??'Датотека није учитана. Проверите је и покушајте поново.');
    } finally {setBusy(false);}
  }
  async function download(archive=false) {
    setBusy(true);
    setStatus('');
    setBlockers([]);
    try {
      const data=await api('staff',path+'?'+new URLSearchParams({...scope,...(archive&&{view:'archive-file'})}));
      const url=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:'application/json'}));
      const link=document.createElement('a');
      link.href=url;
      link.download=archive?'dnevnik-jisp-arhiva.json':'dnevnik-jisp-v1.json';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    } catch (error) {
      setBlockers(error.data?.pupils??[]);
      setStatus({
        bulk_export_busy:bulkHelp,
        jisp_signing_unavailable:'Кључ за потписивање извоза није подешен.',
        jisp_invalid_register:'Проверите да ли сви ученици имају ЈОБ и да ли су записи потпуни.',
      }[error.message]??'Извоз није завршен.');
    } finally {setBusy(false);}
  }
  return <section className="panel stack">
    <button disabled={busy} onClick={()=>download()}>{t('Преузми потписану размену')}</button>
    <form className="stack" onSubmit={event=>{event.preventDefault();send(true);}}>
      <label>{t('Датотека за увоз')}<input type="file" accept=".json,application/json" required disabled={busy}
        onChange={event=>{setFile(event.target.files[0]);setBundle(null);setResult(null);setStatus('');}}/></label>
      <div className="actions">
        <button disabled={!file||busy}>{t('Провери датотеку')}</button>
        {result?.outcome==='ready'&&<button className="primary" type="button" disabled={busy} onClick={()=>send(false)}>
          {t('Увези у регистар')}</button>}
      </div>
    </form>
    {(status||result)&&<p role="status">{t(status||outcomes[result.outcome])}</p>}
    <button aria-expanded={showArchive} onClick={()=>setShowArchive(!showArchive)}>{t('Увезени регистар')}</button>
    {showArchive&&<ArchivedRegister t={t} path={path+'?'+new URLSearchParams({...scope,view:'archive'})}
      revision={result?.outcome} download={()=>download(true)}/>}
    {blockers.length>0&&<ul>{blockers.map((row,index)=><li key={row.id+'-'+index}>
      {t(row.class)} · {t('Редни број')} {row.roll??'—'} · {row.id}</li>)}</ul>}
    {!!result?.errors.length&&<ul>{result.errors.map(({row,code},index)=><li key={row+'-'+index}>
      {t('Ред')} {row} · {t(issues[code]??'Неисправан запис')}</li>)}</ul>}
  </section>;
}

const views={
  pupil:'Ученици и ЈОБ',enrolment:'Уписи',final:'Закључне оцене',document:'Издате јавне исправе',
};
const forms={report_card:'Ђачка књижица',certificate:'Сведочанство',attestation:'Уверење',diploma:'Диплома'};
const states={active:'Активан',left:'Исписан',completed:'Завршио',issued:'Издата',cancelled:'Поништена'};

function ArchivedRegister({t,path,revision,download}) {
  const resource=useResource('staff',path,{revision});
  const [type,setType]=useState('pupil');
  const [page,setPage]=useState(0);
  if (resource.error) return <p role="status">{t('Увезени регистар тренутно није доступан.')}</p>;
  if (!resource.data) return <p role="status">{t('Учитавање…')}</p>;
  if (!resource.data.source) return <p role="status">{t('Нема увезеног регистра за ову годину.')}</p>;
  const records=resource.data.records;
  const pupils=new Map(records.filter(row=>row.type==='pupil').map(row=>[row.id,row.firstName+' '+row.lastName]));
  const filtered=records.filter(row=>row.type===type);
  const limit=25;
  return <section className="stack">
    <h2>{t('Увезени регистар')} · {t(resource.data.year)}</h2>
    <div><button onClick={download}>{t('Преузми архивирану размену')}</button></div>
    <label>{t('Врста записа')}<select value={type} onChange={event=>{setType(event.target.value);setPage(0);}}>
      {Object.entries(views).map(([key,label])=><option key={key} value={key}>{t(label)}</option>)}
    </select></label>
    {!filtered.length?<p>{t('Нема записа.')}</p>:<ul className="m2-list">
      {filtered.slice(page*limit,(page+1)*limit).map((row,index)=><li key={page+'-'+index}>
        <strong>{t(pupils.get(row.pupil??row.id)??'—')}</strong>
        <span>{type==='pupil'?row.job:type==='enrolment'?
          [t(row.class),row.from,row.to,t(states[row.status])].filter(Boolean).join(' · '):type==='final'?
          [t(row.subject),row.term,row.value??t(row.description)].join(' · '):
          [t(forms[row.form]),row.serial,t(states[row.status])].join(' · ')}</span>
      </li>)}
    </ul>}
    {filtered.length>limit&&<div className="actions">
      <button disabled={page===0} onClick={()=>setPage(page-1)}>{t('Претходна страна')}</button>
      <span>{page*limit+1}–{Math.min(filtered.length,(page+1)*limit)} / {filtered.length}</span>
      <button disabled={(page+1)*limit>=filtered.length} onClick={()=>setPage(page+1)}>{t('Следећа страна')}</button>
    </div>}
  </section>;
}
