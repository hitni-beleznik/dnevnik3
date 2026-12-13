'use client';
import { useState } from 'react';
import { api } from './client.mjs';
import { displayDate,name } from './components.jsx';
import { CalendarInput,Note,ResourceStatus,Screen,useResource } from './m2-shared.jsx';

const kinds={parent_meeting:'Родитељски састанак',project:'Пројекат'};
const movements={active:'Активан',left:'Исписан',completed:'Завршио',new:'Нови упис',transfer:'Прелазак',repeat:'Понављање'};
const events={grade:'Оцене',absence:'Изостанци',message:'Поруке',test_scheduled:'Писмени задаци',final_grade:'Закључне оцене',term_results_revising:'Поновно отварање полугодишта'};
const saved='Сачувано.';
const failed='Промена није сачувана. Покушајте поново.';

export function ClassOffice({t,entry,onBack}) {
  const resource=useResource('staff','/class-office/'+entry.class_id);
  const [notice,setNotice]=useState('');
  const [pending,setPending]=useState();
  const [busy,setBusy]=useState(false);
  async function submit(event) {
    event.preventDefault();const target=event.currentTarget,form=new FormData(target);
    const input={class:entry.class_id,kind:form.get('kind'),date:form.get('date'),note:form.get('note')};
    const payload={...input,id:pending&&JSON.stringify(input)===pending.signature?pending.id:crypto.randomUUID()};
    setPending({id:payload.id,signature:JSON.stringify(input)});
    setBusy(true);
    try {
      await api('staff','/class-office/minutes',{method:'POST',body:payload});
      target.reset();setPending(undefined);setNotice(saved);resource.reload();
    } catch {setNotice(failed);} finally {setBusy(false);}
  }
  function exportRows() {
    const rows=[['Име и презиме','Упис','Испис','Стање','Разлог'],...(resource.data?.movement??[]).map(row=>[
      name(row),row.enrolled_on,row.left_on??'',movements[row.status],movements[row.reason],
    ])];
    const csv=rows.map(row=>row.map(cell=>{
      const text=t(cell);
      return '"'+(/^[\s]*[=+@-]/u.test(text)?"'":'')+text.replaceAll('"','""')+'"';
    }).join(',')).join('\r\n');
    const blob=URL.createObjectURL(new Blob(['\uFEFF'+csv],{type:'text/csv;charset=utf-8'}));
    const link=document.createElement('a');link.href=blob;link.download='dnevnik3-movement.csv';link.click();
    setTimeout(()=>URL.revokeObjectURL(blob),1000);
  }
  return <Screen t={t} title="Записници и кретање ученика" context={entry.label} onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data&&<>
      <section className="panel stack">
        <h2>{t('Записници')}</h2>
        <ul className="m2-list">{resource.data.minutes.map(row=><li key={row.id}><strong>{t(kinds[row.kind])} · {displayDate(row.held_on)}</strong>
          <p>{t(row.body)}</p></li>)}</ul>
        <form className="stack" onSubmit={submit}>
          <label>{t('Врста записника')}<select name="kind">{Object.entries(kinds).map(([id,title])=><option key={id} value={id}>{t(title)}</option>)}</select></label>
          <CalendarInput t={t} defaultValue={new Date().toISOString().slice(0,10)} min={entry.starts_on} max={entry.ends_on}/>
          <Note t={t} label="Текст записника" maxLength={4000} required/>
          <button className="primary" disabled={busy}>{t('Сачувај записник')}</button>
        </form>
        {notice&&<p role="status">{t(notice)}</p>}
      </section>
      <section className="panel stack">
        <div className="split"><h2>{t('Кретање ученика')}</h2><button onClick={exportRows}>{t('Преузми CSV')}</button></div>
        <table className="office-table"><thead><tr>{['Ученик','Упис','Испис','Стање'].map(title=><th key={title} scope="col">{t(title)}</th>)}</tr></thead>
          <tbody>{resource.data.movement.map(row=><tr key={row.id}><td>{t(name(row))}</td><td>{displayDate(row.enrolled_on)}</td>
            <td>{row.left_on?displayDate(row.left_on):'—'}</td><td>{t(movements[row.status])} · {t(movements[row.reason])}</td></tr>)}</tbody>
        </table>
      </section>
    </>}
  </Screen>;
}

function ConsultationForm({t,row}) {
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  return <form className="panel stack" onSubmit={async event=>{
    event.preventDefault();const availability=new FormData(event.currentTarget).get('availability');
    setBusy(true);
    try {await api('staff','/class-office/consultations',{method:'POST',body:{school:row.id,availability}});setNotice(saved);}
    catch {setNotice(failed);} finally {setBusy(false);}
  }}>
    <h2>{t(row.name)}</h2>
    <label>{t('Термин за разговор са родитељима')}<input name="availability" maxLength={200} required defaultValue={row.availability??''}/></label>
    <button className="primary" disabled={busy}>{t('Сачувај термин')}</button>
    {notice&&<p role="status">{t(notice)}</p>}
  </form>;
}
export function Consultations({t,onBack}) {
  const resource=useResource('staff','/class-office/consultations');
  return <Screen t={t} title="Термини за разговор" onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data?.map(row=><ConsultationForm t={t} key={row.id} row={row}/>)}
  </Screen>;
}

export function ChildNotifications({t,child}) {
  const resource=useResource('parent','/children/'+child.id+'/notification-prefs');
  const [overrides,setOverrides]=useState({});
  const [busy,setBusy]=useState(false);
  const [status,setStatus]=useState('');
  async function toggle(kind,key,checked) {
    const row=overrides[kind]??resource.data.find(row=>row.kind===kind)??{push_enabled:true,digest_enabled:true};
    const next={student:child.id,kind,push_enabled:row.push_enabled,digest_enabled:row.digest_enabled,[key]:checked};
    setBusy(true);
    try {
      await api('parent','/child-notification-prefs',{method:'PUT',body:next});
      setOverrides(prior=>({...prior,[kind]:next}));setStatus(saved);
    } catch {setStatus(failed);} finally {setBusy(false);}
  }
  return <details>
    <summary>{t('Подешавања за дете')} · {t(name(child))}</summary>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data&&Object.entries(events).map(([kind,title])=>{
      const row=overrides[kind]??resource.data.find(row=>row.kind===kind);
      return <fieldset key={kind}><legend>{t(title)}</legend>
        {[['push_enabled','На уређају'],['digest_enabled','У дневном прегледу']].map(([key,text])=><label key={key} className="check">
          <input type="checkbox" checked={row?.[key]??true} disabled={busy} onChange={event=>toggle(kind,key,event.target.checked)}/>
          {t(text)}</label>)}
      </fieldset>;
    })}
    {status&&<p role="status">{t(status)}</p>}
  </details>;
}
