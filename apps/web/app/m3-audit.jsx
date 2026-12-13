'use client';
import { useState } from 'react';
import { CalendarInput,Note,ResourceStatus,useResource } from './m2-shared.jsx';
import { officeUrl,useOfficeAction } from './m3-office.jsx';

const objects = {lessons:'Часови',grades:'Оцене',absences:'Изостанци',change_requests:'Захтеви за измену',subjects:'Предмети',
  classes:'Одељења',staff_members:'Запослени',class_groups:'Групе',teaching_assignments:'Задужења',timetable_versions:'Распоред',
  calendar_days:'Календар',inspection_remarks:'Преглед дневника',inspection_replies:'Одговори школе',support_notes:'Стручна служба',
  session_rollbacks:'Враћање промена',enrollments:'Упис ученика',students:'Ученици',guardians:'Старатељи'};
const actions={insert:'Додато',update:'Измењено',delete:'Уклоњено'};
const fields={value:'Вредност',status:'Стање',action:'Радња',period_no:'Час',lesson_date:'Датум часа',graded_on:'Датум оцене',shift:'Смена',
  grade_level:'Разред',label:'Ознака',kind:'Врста',day:'Дан',follows_weekday:'Распоред за дан',weekday:'Дан у недељи',room:'Учионица',
  workload:'Норма',starts_on:'Почетак',ends_on:'Крај',operation_count:'Број промена',created_at:'Време уписа',
  deleted_at:'Време брисања',approved_at:'Време одобрења',version:'Верзија',graded_numerically:'Бројчане оцене',
  short_name:'Скраћени назив',is_block:'Блок час'};
const labels={morning:'Пре подне',afternoon:'После подне',true:'Да',false:'Не',school:'Настава',holiday:'Без наставе',
  saturday_as:'Радна субота',pending:'На чекању',approved:'Одобрено',rejected:'Одбијено',unresolved:'Нерешено',
  justified:'Оправдано',unjustified:'Неоправдано'};
const label=value=>value==null?'—':labels[String(value)]??String(value);
function at(value) {
  return new Intl.DateTimeFormat('sr-Latn',{timeZone:'Europe/Belgrade',dateStyle:'short',timeStyle:'short'}).format(new Date(value));
}
function actor(row) {
  return row.first_name?[row.first_name,row.last_name].join(' '):'Систем / други налог';
}

function DiffView({t,payload}) {
  const [before,after]=payload??[];
  const keys=Array.from(new Set([...Object.keys(before??{}),...Object.keys(after??{})]))
    .filter(key=>before?.[key]!==after?.[key]&&fields[key]);
  if (!keys.length) return <p>{t('Нема доступних детаља ове измене.')}</p>;
  return <table className="office-table audit-diff">
    <thead><tr>{['Поље','Пре','После'].map(title=><th key={title} scope="col">{t(title)}</th>)}</tr></thead>
    <tbody>{keys.map(key=><tr key={key}><th scope="row">{t(fields[key])}</th>
      <td data-label={t('Пре')}><del>{t(label(before?.[key]))}</del></td>
      <td data-label={t('После')}><ins>{t(label(after?.[key]))}</ins></td></tr>)}</tbody>
  </table>;
}

function saveCsv(t,rows) {
  const escape=value=>{
    const text=String(value??'');
    return '"'+(/^[\s]*[=+@-]/u.test(text)?"'":'')+text.replaceAll('"','""')+'"';
  };
  const columns=[['Време','Налог','Уређај','Радња','Запис','Пријава'],...rows.map(row=>[
    at(row.at),actor(row),row.device_id??'',actions[row.action],objects[row.table_name]??'Други запис',row.session_id??'',
  ])];
  const file=new Blob(['\uFEFF'+columns.map(row=>row.map(value=>escape(t(value))).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
  const url=URL.createObjectURL(file);
  const link=document.createElement('a');
  link.href=url;link.download='dnevnik3-audit.csv';link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function AuditOffice({t,scope,school}) {
  const [filter,setFilter]=useState({});
  const [request,setRequest]=useState('');
  const [approval,setApproval]=useState('');
  const resource=useResource('staff',officeUrl('audit',scope,filter));
  const action=useOfficeAction(scope,resource.reload);
  const match=resource.data;
  return <>
    <form className="panel stack" onSubmit={event=>{
      event.preventDefault();
      setFilter(Object.fromEntries(Array.from(new FormData(event.currentTarget)).filter(([,value])=>value)));
    }}>
      <div className="form-row">
        <label>{t('Врста записа')}<select name="type"><option value="">{t('Сви записи')}</option>
          {Object.entries(objects).slice(0,15).map(([id,title])=><option key={id} value={id}>{t(title)}</option>)}</select></label>
        <CalendarInput t={t} name="from" label="Од датума" required={false}/>
        <CalendarInput t={t} name="to" label="До датума" required={false}/>
      </div>
      <div className="form-row">
        <label>{t('Ознака пријаве')}<input name="session" maxLength={36} defaultValue={filter.session??''}/></label>
        <label>{t('Ознака налога')}<input name="actor" maxLength={36} defaultValue={filter.actor??''}/></label>
        <label>{t('Ознака одељења')}<input name="class" maxLength={36}/></label>
      </div>
      <div className="actions"><button className="primary">{t('Примени филтере')}</button>
        <button type="button" disabled={!match?.rows.length} onClick={()=>saveCsv(t,match.rows)}>{t('Преузми приказане редове као CSV')}</button></div>
    </form>
    <ResourceStatus t={t} resource={resource}/>
    {match && <>
      <section className="panel stack">
        <p>{t(match.status.staff?'Школски траг је проверен.':'Школски траг нема потврђену проверу.')}</p>
        {!match.rows.length && <p>{t('Нема записа за изабране филтере.')}</p>}
        <ul className="m2-list">{match.rows.map(row=><li key={row.id} className="stack">
          <div className="split"><strong>{t(objects[row.table_name]??'Други запис')} · {t(actions[row.action])}</strong>
            <time dateTime={row.at}>{at(row.at)}</time></div>
          <div>{t(actor(row))}{row.device_id&&' · '+t('Уређај')+' '+row.device_id.slice(0,8)}</div>
          <details><summary>{t('Детаљи измене')}</summary><DiffView t={t} payload={row.payload}/></details>
          {row.session_id && <div className="actions">
            <button type="button" onClick={()=>setFilter(Object.fromEntries(Object.entries({...filter,session:row.session_id}).filter(([key])=>key!=='before')))}>{t('Измене из ове пријаве')}</button>
            {school.director && row.stream_kind==='staff'&&<button type="button" onClick={()=>setRequest(row.session_id)}>
              {t('Затражи враћање промена')}</button>}
          </div>}
        </li>)}</ul>
        <div className="actions">
          {filter.before&&<button onClick={()=>setFilter(Object.fromEntries(Object.entries(filter).filter(([key])=>key!=='before')))}>{t('Најновије измене')}</button>}
          {match.cursor&&<button onClick={()=>setFilter({...filter,before:match.cursor})}>{t('Старије измене')}</button>}
        </div>
      </section>
      {request&&<form className="panel stack" onSubmit={async event=>{
        event.preventDefault();
        if (await action.send('rollback',{session:request,reason:new FormData(event.currentTarget).get('note')})) setRequest('');
      }}>
        <h2>{t('Захтев за враћање промена')}</h2>
        <p>{t('Координатор потврђује враћање промена из ове пријаве. Пријава мора бити опозвана.')}</p>
        <Note t={t} label="Разлог" required/>
        <div className="actions"><button className="primary" disabled={action.busy}>{t('Пошаљи захтев')}</button>
          <button type="button" onClick={()=>setRequest('')}>{t('Одустани')}</button></div>
      </form>}
      <section className="panel stack">
        <h2>{t('Захтеви за враћање промена')}</h2>
        {!match.rollbacks.length&&<p>{t('Нема захтева.')}</p>}
        {match.rollbacks.map(row=><div key={row.id} className="split">
          <span>{at(row.requested_at)} · {row.session_id.slice(0,8)} · {t(row.approved_at?'Промене враћене':'На чекању')}
            {row.approved_at&&' · '+row.operation_count}</span>
          {school.coordinator&&!row.own&&!row.approved_at&&(approval===row.id?
            <div className="actions"><button className="primary" disabled={action.busy} onClick={async ()=>{
              if (await action.send('rollback/approve',{request:row.id})) setApproval('');
            }}>{t('Потврди враћање')}</button><button onClick={()=>setApproval('')}>{t('Одустани')}</button></div>:
            <button onClick={()=>setApproval(row.id)}>{t('Одобри враћање')}</button>)}
        </div>)}
      </section>
    </>}
    {action.status&&<p role="status">{t(action.status)}</p>}
  </>;
}
