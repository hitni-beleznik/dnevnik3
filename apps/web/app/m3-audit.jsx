'use client';
import { useEffect,useState } from 'react';
import { CalendarInput,Note,ResourceStatus,useResource } from './m2-shared.jsx';
import { api } from './client.mjs';
import { officeUrl,useOfficeAction } from './m3-office.jsx';

const objects = {lessons:'Часови',grades:'Оцене',absences:'Изостанци',change_requests:'Захтеви за измену',subjects:'Предмети',
  classes:'Одељења',staff_members:'Запослени',class_groups:'Групе',teaching_assignments:'Задужења',timetable_versions:'Распоред',
  calendar_days:'Календар',inspection_remarks:'Преглед дневника',inspection_replies:'Одговори школе',support_notes:'Стручна служба',
  session_rollbacks:'Враћање промена',timetable_drafts:'Нацрт распореда',calendar_proposals:'Предлози календара',enrollments:'Упис ученика',students:'Ученици',guardians:'Старатељи'};
const actions={insert:'Додато',update:'Измењено',delete:'Уклоњено'};
const fields={value:'Вредност',status:'Стање',action:'Радња',period_no:'Час',lesson_date:'Датум часа',graded_on:'Датум оцене',shift:'Смена',
  grade_level:'Разред',label:'Ознака',kind:'Врста',day:'Дан',follows_weekday:'Распоред за дан',weekday:'Дан у недељи',room:'Учионица',
  workload:'Норма',starts_on:'Почетак',ends_on:'Крај',operation_count:'Број промена',created_at:'Време уписа',
  deleted_at:'Време брисања',approved_at:'Време одобрења',version:'Верзија',graded_numerically:'Бројчане оцене',
  short_name:'Скраћени назив',is_block:'Блок час'};
const labels={morning:'Пре подне',afternoon:'После подне',true:'Да',false:'Не',school:'Настава',holiday:'Без наставе',
  saturday_as:'Радна субота',pending:'На чекању',approved:'Одобрено',rejected:'Одбијено',unresolved:'Нерешено',
  justified:'Оправдано',unjustified:'Неоправдано'};
const label=(value,key)=>value==null?'—':
  key.endsWith('_at') && Number.isFinite(Date.parse(value))?at(value):labels[String(value)]??String(value);
const rollbackStatus={ready:'Може да се врати',changed:'Запис је накнадно измењен',closed:'Полугодиште је закључено',
  manual:'Запис захтева ручну проверу',dependency:'Други запис зависи од ове промене',
  withdrawn:'Запис је већ повучен',restored:'Запис је враћен',unselected:'Запис није изабран'};

function at(value) {
  return new Intl.DateTimeFormat('sr-Latn',{timeZone:'Europe/Belgrade',dateStyle:'short',timeStyle:'short'}).format(new Date(value));
}
function actor(row) {
  return row.first_name?[row.first_name,row.last_name].join(' '):'Систем / други налог';
}

export function DiffView({t,payload,fieldLabels=fields,display=label}) {
  const [before,after]=payload??[];
  const keys=Array.from(new Set([...Object.keys(before??{}),...Object.keys(after??{})]))
    .filter(key=>before?.[key]!==after?.[key]&&Object.hasOwn(fieldLabels,key));
  if (!keys.length) return <p>{t('Нема доступних детаља ове измене.')}</p>;
  return <table className="office-table audit-diff">
    <thead><tr>{['Поље','Пре','После'].map(title=><th key={title} scope="col">{t(title)}</th>)}</tr></thead>
    <tbody>{keys.map(key=><tr key={key}><th scope="row">{t(fieldLabels[key])}</th>
      <td data-label={t('Пре')}><del>{t(display(before?.[key],key))}</del></td>
      <td data-label={t('После')}><ins>{t(display(after?.[key],key))}</ins></td></tr>)}</tbody>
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
  const [plan,setPlan]=useState();
  const [selected,setSelected]=useState([]);
  const [session,setSession]=useState('');
  const [selectedActor,setSelectedActor]=useState('');
  const [selectedClass,setSelectedClass]=useState('');
  async function showPlan(id) {
    setApproval(id);
    setPlan(undefined);
    try {
      const items=await api('staff',officeUrl('rollback/plan',scope,{request:id}));
      setPlan(items);
      setSelected(items.filter(item=>item.status==='ready').map(item=>item.id));
    } catch {setPlan([]);}
  }
  const resource=useResource('staff',officeUrl('audit',scope,filter));
  const action=useOfficeAction(scope,resource.reload);
  const match=resource.data;
  const [facets,setFacets]=useState({classes:[],people:[]});
  useEffect(()=>{
    if (match) setFacets({classes:match.classes,people:match.people});
  },[match]);
  const needsAnchor=match?.status.staff===false;
  const reload=resource.reload;
  useEffect(()=>{
    if (!needsAnchor) return;
    const interval=setInterval(reload,1800);
    const stop=setTimeout(()=>clearInterval(interval),20000);
    return ()=>{clearInterval(interval);clearTimeout(stop);};
  },[needsAnchor,reload]);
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
        <label>{t('Ознака пријаве')}<input name="session" maxLength={36} value={session} onChange={event=>setSession(event.target.value)}/></label>
        <label>{t('Налог')}<select name="actor" value={selectedActor} onChange={event=>setSelectedActor(event.target.value)}><option value="">{t('Сви налози')}</option>
          {facets.people.map(person=><option key={person.id} value={person.id}>{t(actor(person))}</option>)}</select></label>
        <label>{t('Одељење')}<select name="class" value={selectedClass} onChange={event=>setSelectedClass(event.target.value)}><option value="">{t('Сва одељења')}</option>
          {facets.classes.map(room=><option key={room.id} value={room.id}>{t(room.label)}</option>)}</select></label>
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
          <div>{[row.class_label,row.pupil,row.subject].filter(Boolean).map(t).join(' · ')}</div>
          <div>{t(actor(row))}{row.device_id&&' · '+t('Уређај')+' '+row.device_id.slice(0,8)}</div>
          <details><summary>{t('Детаљи измене')}</summary><DiffView t={t} payload={row.payload}/></details>
          {row.session_id && <div className="actions">
            <button type="button" onClick={()=>{setSession(row.session_id);const {before,...rest}=filter;setFilter({...rest,session:row.session_id});}}>{t('Измене из ове пријаве')}</button>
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
        const form=new FormData(event.currentTarget);
        if (await action.send('rollback',{session:request,reason:form.get('note'),reported:form.has('reported')})) setRequest('');
      }}>
        <h2>{t('Захтев за враћање промена')}</h2>
        <p>{t('Координатор потврђује враћање промена из ове пријаве. Пријава мора бити опозвана.')}</p>
        <Note t={t} label="Разлог" required/>
        <label className="check"><input type="checkbox" name="reported"/>{t('Власник налога је пријавио преузимање ове пријаве.')}</label>
        <div className="actions"><button className="primary" disabled={action.busy}>{t('Пошаљи захтев')}</button>
          <button type="button" onClick={()=>setRequest('')}>{t('Одустани')}</button></div>
      </form>}
      <section className="panel stack">
        <h2>{t('Захтеви за враћање промена')}</h2>
        {!match.rollbacks.length&&<p>{t('Нема захтева.')}</p>}
        {match.rollbacks.map(row=><article key={row.id} className="stack">
          <span>{at(row.requested_at)} · {row.session_id.slice(0,8)} · {t(row.approved_at?'Промене враћене':'На чекању')}
            {row.approved_at&&' · '+row.operation_count}</span>
          <p>{t(row.reason)}</p>
          {approval===row.id && <>
            {!plan && <p>{t('Преузимање плана…')}</p>}
            {plan?.map(item=><div key={item.id} className="stack">
              {item.status==='ready'?<label className="check"><input type="checkbox" checked={selected.includes(item.id)} onChange={event=>
                setSelected(event.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id))}/>
                {t(objects[item.table]??'Други запис')} · {t(rollbackStatus[item.status])}</label>:
                <strong>{t(objects[item.table]??'Други запис')} · {t(rollbackStatus[item.status])}</strong>}
              {item.payload && <DiffView t={t} payload={item.payload}/>}
            </div>)}
            {plan?.length===0 && <p>{t('План враћања није доступан.')}</p>}
            <div className="actions">
              {!row.approved_at && school.coordinator&&!row.own && <button className="primary" disabled={action.busy||!selected.length}
                onClick={async ()=>{
                  if (await action.send('rollback/approve',{request:row.id,items:selected})) await showPlan(row.id);
                }}>{t('Потврди враћање')}</button>}
              <button onClick={()=>setApproval('')}>{t('Затвори план')}</button>
            </div>
          </>}
          {approval!==row.id && <button onClick={()=>showPlan(row.id)}>
            {t(school.coordinator&&!row.own&&!row.approved_at?'Одобри враћање':'Прегледај план')}</button>}
        </article>)}
      </section>
    </>}
    {action.status&&<p role="status">{t(action.status)}</p>}
  </>;
}
