'use client';
import { useState } from 'react';
import { api } from './client.mjs';
import { displayDate,name } from './components.jsx';
import { absenceLabels,Note,reasons,ResourceStatus,Screen,useResource } from './m2-shared.jsx';

export function AbsenceQueue({ t,entry,revision,outbox,write,onBack }) {
  const resource = useResource('staff','/classes/'+entry.class_id+'/absence-queue',{ revision });
  const [detail,setDetail] = useState();
  const [status,setStatus] = useState('');
  const [busy,setBusy] = useState(false);

  async function reveal(row) {
    setStatus('');
    setDetail(undefined);
    try {
      const result = await api('staff','/justifications/'+row.school_year_id+'/'+row.request_id+'/health/'+row.key_id);
      setDetail({ id:row.id,text:result.detail });
    } catch { setStatus('Здравствено образложење тренутно није доступно.'); }
  }

  return <Screen t={t} title="Правдање изостанака" context={entry.label} onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {status && <p className="notice" role="status">{t(status)}</p>}
    <section className="panel stack">
      {!resource.data?.some(row=>row.status==='unresolved') && resource.data && <p>{t('Нема нерешених изостанака.')}</p>}
      <ul className="m2-list">{resource.data?.map(row=>{
        const pending = outbox.some(op=>op.status==='pending' && op.payload.type==='absence_decision' && op.payload.absence===row.id);
        return <li key={row.id}>
          <div className="split"><strong>{t(name(row))}</strong>
            <span className={'badge '+(row.status==='justified'?'good':row.status==='unjustified'?'bad':'warn')}>
              {t(pending?'Чека слање':absenceLabels[row.status])}</span></div>
          <p>{displayDate(row.lesson_date)} · {row.period_no}. {t('час')}</p>
          {row.request_id && <p>{t('Захтев родитеља')} · {t(reasons[row.reason]??'Здравствени разлог')}</p>}
          {row.key_id && (detail?.id===row.id ? <>
            <blockquote className="m2-text">{t(detail.text)}</blockquote>
            <button type="button" onClick={()=>setDetail(undefined)}>{t('Сакриј образложење')}</button>
          </> : <button type="button" onClick={()=>reveal(row)}>{t('Прикажи здравствено образложење')}</button>)}
          {row.status==='unresolved' && !pending && <div className="actions">{['justified','unjustified'].map(decision=>
            <button key={decision} className={decision==='justified'?'primary':undefined} disabled={busy} onClick={async ()=>{
              setBusy(true);
              try {
                await write({ type:'absence_decision',absence:row.id,request:row.request_id??undefined,decision });
                setDetail(undefined);
              } finally { setBusy(false); }
            }}>{t(decision==='justified'?'Оправдај':'Означи као неоправдано')}</button>)}</div>}
        </li>;
      })}</ul>
    </section>
  </Screen>;
}

export function ParentJustifications({ t,student,absences,onBack }) {
  const resource = useResource('parent','/children/'+student+'/justifications');
  const [selected,setSelected] = useState('');
  const [status,setStatus] = useState('');
  const [sent,setSent] = useState([]);
  const [busy,setBusy] = useState(false);
  async function submit(event,absence) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      await api('parent','/justifications',{ method:'POST',body:{ school:absence.school_id,year:absence.school_year_id,absence:absence.id,
        reason:form.get('reason'),healthDetail:form.get('health')?.trim()||undefined } });
      setSent(prior=>[...prior,absence.id]);
      setSelected('');
      setStatus('Образложење је послато разредном старешини.');
      resource.reload();
    } catch (error) {
      setStatus(error.message==='health_key_unavailable'?
        'Школа још нема кључ за заштиту здравственог образложења. Обратите се разредном старешини.' :
        'Образложење није послато. Проверите везу и покушајте поново.');
    } finally { setBusy(false); }
  }
  return <Screen t={t} title="Образложења изостанака" onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {status && <p className="notice" role="status">{t(status)}</p>}
    <section className="panel stack">
      {!absences.length && <p>{t('Нема уписаних изостанака.')}</p>}
      <ul className="m2-list">{absences.map(absence=>{
        const waiting = sent.includes(absence.id)||resource.data?.some(row=>row.absence_id===absence.id && row.status==='pending');
        return <li key={absence.id}>
          <div className="split"><strong>{displayDate(absence.lesson_date)} · {absence.period_no}. {t('час')}</strong>
            <span className={'badge '+(absence.status==='justified'?'good':absence.status==='unjustified'?'bad':'warn')}>
              {t(absence.status==='unresolved' && waiting?'Послато на проверу':absenceLabels[absence.status])}</span></div>
          {absence.status==='unresolved' && !waiting && (selected===absence.id ?
            <JustificationForm t={t} busy={busy} onSubmit={event=>submit(event,absence)} cancel={()=>setSelected('')}/> :
            <button onClick={()=>setSelected(absence.id)}>{t('Пошаљи оправдање')}</button>)}
        </li>;
      })}</ul>
    </section>
  </Screen>;
}

function JustificationForm({ t,busy,onSubmit,cancel }) {
  const [reason,setReason] = useState('family');
  return <form className="stack" onSubmit={onSubmit}>
    <label>{t('Разлог изостанка')}<select name="reason" value={reason} onChange={event=>setReason(event.target.value)}>
      {Object.entries(reasons).map(([key,label])=><option key={key} value={key}>{t(label)}</option>)}
    </select></label>
    {reason==='medical' && <>
      <p className="muted">{t('Унесите само оно што је потребно да се одлучи о изостанку. Текст је доступан разредном старешини.')}</p>
      <Note t={t} name="health" label="Здравствено образложење"/>
    </>}
    <div className="actions"><button className="primary" disabled={busy}>{t('Пошаљи образложење')}</button>
      <button type="button" disabled={busy} onClick={cancel}>{t('Откажи')}</button></div>
  </form>;
}
