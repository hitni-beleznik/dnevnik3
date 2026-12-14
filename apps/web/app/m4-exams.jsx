'use client';
import { useState } from 'react';
import { name,displayDate } from './components.jsx';
import { today } from './date-field.jsx';
import { CalendarInput,DemoTextNotice,Note,ResourceStatus,useResource } from './m2-shared.jsx';
import { ActionStatus,Select,Table,officeUrl,useOfficeAction } from './m3-office.jsx';
import { submit } from './m4-register.jsx';

const kinds={makeup:'Поправни испит',class:'Разредни испит',final:'Завршни испит',matura:'Матура'};
const terms={june:'Јунски рок',august:'Августовски рок',other:'Други рок'};
const statuses={planned:'У припреми',open:'Отворен',closed:'Закључен',cancelled:'Отказан'};
const duties={chair:'Председник',examiner:'Испитивач',member:'Члан'};
const steps=['Рок','Комисија','Пријаве','Резултати','Записник'];

function ProcedureStepper({t,period,commission,entries}) {
  const hasResults=entries.length>0&&entries.every(row=>row.confirmations>=2);
  const completed=period.status==='closed'?5:period.status==='planned'?1:hasResults?4:entries.length?3:2;
  return <ol className="procedure" aria-label={t('Кораци испитног поступка')}>
    {steps.map((label,index)=>{
      const state=period.status==='cancelled'?'Отказано':index<completed?'Завршено':index===completed?'У току':'На чекању';
      return <li key={label} aria-current={index===completed&&period.status!=='cancelled'?'step':undefined}>
        <strong>{t(label)}</strong><small>{t(state)}</small>
        {index===1&&commission.length>0&&<small>{commission.length}</small>}
      </li>;
    })}
  </ol>;
}

export function Exams({t,scope,year,annual=false}) {
  const [picked,setPicked]=useState('');
  const [adding,setAdding]=useState(false);
  const resource=useResource('staff',officeUrl('exams',scope,picked?{period:picked}:{}));
  const action=useOfficeAction(scope,resource.reload);
  const periods=resource.data?.periods.filter(row=>['final','matura'].includes(row.kind)===annual);
  const details=resource.data?.selected;
  return <div className="stack m4-page">
    {annual&&<p className="notice">{t('Државна матура је предложена за школску 2028/29. Правила: верификовати.')}</p>}
    <div className="actions">
      {picked?<button onClick={()=>{action.setStatus('');setPicked('');}}>{t('Списак рокова')}</button>:
        resource.data?.manage&&<button aria-expanded={adding} onClick={()=>setAdding(!adding)}>{t('Нови испитни рок')}</button>}
    </div>
    <ActionStatus t={t} action={action}/>
    <ResourceStatus t={t} resource={resource}/>
    {adding&&!picked&&<NewExam t={t} year={year} annual={annual} action={action} onCreated={id=>{setAdding(false);setPicked(id);}}/>}
    {!picked&&periods&&<div className="panel stack">
      <h2>{t('Испитни рокови')}</h2>
      <Table t={t} headers={['Испит','Рок','Трајање','Статус']} rows={periods.map(row=>[
        <button key={row.id} onClick={()=>setPicked(row.id)}>{t(kinds[row.kind])}</button>,terms[row.term],
        displayDate(row.starts_on)+' – '+displayDate(row.ends_on),statuses[row.status]])}/>
    </div>}
    {picked&&details&&<ExamDetail key={picked} t={t} data={resource.data} action={action} scope={scope}/>}
  </div>;
}

function NewExam({t,year,annual,action,onCreated}) {
  const [period]=useState(()=>crypto.randomUUID());
  const [kind,setKind]=useState(annual?'final':'makeup');
  return <form className="panel stack" onSubmit={submit(async form=>{
    if (await action.send('exams',{period,action:'create',kind,term:form.term,starts:form.starts,ends:form.ends,
      format:form.format||undefined})) onCreated(period);
  })}>
    <h2>{t('Подаци о року')}</h2>
    <div className="m4-fields">
      <Select t={t} label="Врста испита" name="kind" value={kind} onChange={event=>setKind(event.target.value)}
        items={(annual?['final','matura']:['makeup','class']).map(id=>[id,kinds[id]])}/>
      <Select t={t} label="Испитни рок" name="term" items={Object.entries(terms).filter(([id])=>id!=='other'||kind!=='makeup')}/>
      <CalendarInput t={t} label="Почетак рока" name="starts" min={year.starts_on}/>
      <CalendarInput t={t} label="Крај рока" name="ends" min={year.starts_on}/>
      {annual&&<label>{t('Програм и правила за ову годину')}<input name="format" maxLength={160} required/><DemoTextNotice t={t}/></label>}
    </div>
    <button className="primary" disabled={action.busy}>{t('Сачувај рок')}</button>
  </form>;
}

function ExamDetail({t,data,action,scope}) {
  const {selected:period,commission,staff,entries,manage,member,chair,director,changes}=data;
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(0);
  const filtered=useResource('staff',search||page?officeUrl('exams',scope,{period:period.id,search,page}):null,
    {revision:entries.length});
  const options=search||page?filtered.data:data;
  const candidates=options?.candidates??[];
  const [registration,setRegistration]=useState('');
  const [correcting,setCorrecting]=useState('');
  const [cancelling,setCancelling]=useState(false);
  const send=(op,fields={})=>action.send('exams',{period:period.id,action:op,...fields});
  const annual=['final','matura'].includes(period.kind);
  const started=period.starts_on<=today();
  const open=period.status==='open';
  const closed=period.status==='closed';
  return <>
    <section className="panel stack">
      <h2>{t(kinds[period.kind])} · {t(terms[period.term])}</h2>
      <p>{displayDate(period.starts_on)} – {displayDate(period.ends_on)} · {t(statuses[period.status])}</p>
      {period.cancel_reason&&<p>{t(period.cancel_reason)}</p>}
      {period.recording_format&&<p>{t(period.recording_format)} · {t('Верификовати')}</p>}
      <ProcedureStepper t={t} period={period} commission={commission} entries={entries}/>
    </section>
    <section className="panel stack">
      <h2>{t('Испитна комисија')}</h2>
      <Table t={t} headers={['Члан комисије','Улога','Радње']} rows={commission.map(row=>[name(row),duties[row.duty],
        manage&&period.status==='planned'&&<button disabled={action.busy} onClick={()=>send('remove_commission',{user:row.user_id})}>
          {t('Уклони члана')} · {t(name(row))}</button>])}/>
      {manage&&period.status==='planned'&&<>
        <form className="m4-fields" onSubmit={submit(async ({user,duty},target)=>{
          if (await send('commission',{user,duty})) target.reset();
        })}>
          <Select t={t} name="user" label="Запослени" items={staff.map(row=>[row.id,name(row)])} wrap/>
          <Select t={t} name="duty" label="Улога" items={Object.entries(duties)}/>
          <button disabled={action.busy}>{t('Упиши члана')}</button>
        </form>
        <button className="primary" disabled={action.busy||commission.length<3||
          !['chair','examiner'].every(duty=>commission.some(row=>row.duty===duty))}
          onClick={()=>send('open')}>{t('Отвори пријаве')}</button>
      </>}
    </section>
    {(open||closed)&&<section className="panel stack">
      <h2>{t('Пријаве и резултати')}</h2>
      {open&&manage&&<>
        <label>{t('Име, одељење или предмет')}<input type="search" value={search} maxLength={120}
          onChange={event=>{setRegistration('');setPage(0);setSearch(event.target.value);}}/></label>
        {candidates.length>0?<form className="stack" onSubmit={submit(async ()=>{
          const row=candidates.find(item=>item.student_id+' '+item.subject_id===registration);
          if (row&&await send('register',{student:row.student_id,subject:row.subject_id})) setRegistration('');
        })}>
          <Select t={t} name="candidate" label="Ученик и предмет" value={registration} onChange={event=>setRegistration(event.target.value)}
            items={candidates.map(row=>[row.student_id+' '+row.subject_id,name(row)+' · '+row.class_label+' · '+row.subject])} wrap/>
          <button disabled={action.busy}>{t('Пријави ученика')}</button>
        </form>:options?<p>{t('Нема нових кандидата за пријаву.')}</p>:<ResourceStatus t={t} resource={filtered}/>}
        <div className="actions">
          {page>0&&<button onClick={()=>{setRegistration('');setPage(page-1);}}>{t('Претходна страна')}</button>}
          {options?.more&&<button onClick={()=>{setRegistration('');setPage(page+1);}}>{t('Следећа страна')}</button>}
        </div>
      </>}
      <Table t={t} headers={['Ученик','Одељење','Предмет','Резултат']} rows={entries.map(row=>{
        const target={student:row.student_id,subject:row.subject_id};
        const key=row.student_id+row.subject_id;
        return [name(row),row.class_label,row.subject,row.passed===null?
          open&&started&&member?<ResultForm t={t} annual={annual} busy={action.busy}
            onSave={fields=>send('result',{...target,...fields})}/>:'—':
          <div className="stack">
            <p>{row.grade??row.points} · {t(row.passed?'Положио':'Није положио')}</p>
            {open&&<p>{t('Потврде комисије')} · {row.confirmations} / 2</p>}
            {open&&started&&member&&!row.confirmed&&<button disabled={action.busy}
              onClick={()=>send('confirm',{...target,version:row.version})}>{t('Потврди резултат')}</button>}
            {director&&(correcting===key?<ResultForm t={t} annual={annual} row={row} busy={action.busy}
              onSave={async fields=>{
                if (await send('request_correction',{...target,...fields,request:crypto.randomUUID()})) setCorrecting('');
              }}/>:<button onClick={()=>setCorrecting(key)}>{t('Затражи исправку резултата')}</button>)}
          </div>];
      })}/>
      {open&&started&&chair&&<>
        {period.ends_on>today()&&<p>{t('Рок још траје. Проверите да ли су унети сви резултати.')}</p>}
        <button className="primary" disabled={action.busy||!entries.length||entries.some(row=>row.confirmations<2)}
          onClick={()=>send('close')}>{t('Закључи записник')}</button>
      </>}
      {changes.length>0&&<ul className="m2-list">{changes.map(change=>{
        const target=entries.find(row=>row.student_id===change.details.student&&row.subject_id===change.details.subject);
        return <li key={change.id}>
          <strong>{t(change.action==='request_cancel'?'Захтев за отказивање рока':'Захтев за исправку резултата')}</strong>
          <p>{t(change.details.reason)}</p>
          {target&&<p>{t(name(target))} · {t(target.subject)} · {target.grade??target.points} → {change.details.grade??change.details.points}</p>}
          {change.canApprove&&<button disabled={action.busy} onClick={()=>send('approve_change',{request:change.id})}>{t('Одобри захтев')}</button>}
        </li>;
      })}</ul>}
    </section>}
    {(manage&&(period.status==='planned'||open)||director&&closed)&&
      <section className="panel stack">
        {cancelling?<form className="stack" onSubmit={submit(async ({reason})=>{
          if (await send(closed?'request_cancel':'cancel',{reason,...(closed?{request:crypto.randomUUID()}:{})})) setCancelling(false);
        })}>
          <Note t={t} name="reason" label="Разлог отказивања" maxLength={300} required/>
          <button disabled={action.busy}>{t(closed?'Пошаљи захтев за отказивање':'Потврди отказивање')}</button>
        </form>:<button onClick={()=>setCancelling(true)}>{t(closed?'Затражи отказивање рока':'Откажи рок')}</button>}
      </section>}
  </>;
}

function ResultForm({t,annual,row,busy,onSave}) {
  return <form className="stack" onSubmit={submit(({value,passed,reason})=>{
    const mark=Number(value);
    return onSave(annual?{points:mark,passed:passed==='yes',reason}:{grade:mark,passed:mark>1,reason});
  })}>
    <label>{t(annual?'Бодови':'Оцена')}<input name="value" type="number" min={annual?0:1} max={annual?100:5}
      step={annual?0.01:1} defaultValue={row?.grade??row?.points} required/></label>
    {annual&&<Select t={t} label="Исход" name="passed" items={[[ 'yes','Положио'],['no','Није положио']]}/>}
    {row&&<Note t={t} name="reason" label="Разлог исправке" maxLength={300} required/>}
    <button disabled={busy}>{t(row?'Пошаљи захтев за исправку':'Упиши резултат')}</button>
  </form>;
}
