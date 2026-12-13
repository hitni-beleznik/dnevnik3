'use client';
import { useState } from 'react';
import { name,displayDate } from './components.jsx';
import { CalendarInput,ResourceStatus,useResource } from './m2-shared.jsx';
import { ActionStatus,Select,Table,officeUrl,useOfficeAction } from './m3-office.jsx';
import { submit } from './m4-register.jsx';

const kinds={makeup:'Поправни испит',class:'Разредни испит',final:'Завршни испит',matura:'Матура'};
const terms={june:'Јунски рок',august:'Августовски рок',other:'Други рок'};
const statuses={planned:'У припреми',open:'Отворен',closed:'Закључен',cancelled:'Отказан'};
const duties={chair:'Председник',examiner:'Испитивач',member:'Члан'};
const steps=['Рок','Комисија','Пријаве','Резултати','Записник'];

function ProcedureStepper({t,period,commission,entries}) {
  const hasResults=entries.length>0&&entries.every(row=>row.passed!==null);
  const completed=period.status==='closed'?5:period.status==='planned'?1:hasResults?4:entries.length?3:2;
  return <ol className="procedure" aria-label={t('Кораци испитног поступка')}>
    {steps.map((label,index)=>{
      const state=period.status==='cancelled'?'Отказано':index<completed?'Завршено':index===completed?'У току':'На чекању';
      return <li key={label} aria-current={index===completed&&period.status!=='cancelled'?'step':undefined}>
        <strong>{t(label)}</strong><small>{t(state)}</small>
        {index===1&&commission.length>0&&<small>{commission.length} / 3</small>}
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
      {picked?<button onClick={()=>setPicked('')}>{t('Списак рокова')}</button>:
        <button aria-expanded={adding} onClick={()=>setAdding(!adding)}>{t('Нови испитни рок')}</button>}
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
    {picked&&details&&<ExamDetail t={t} data={resource.data} action={action}/>}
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
      {annual&&<label>{t('Програм и правила за ову годину')}<input name="format" maxLength={160} required/></label>}
    </div>
    <button className="primary" disabled={action.busy}>{t('Сачувај рок')}</button>
  </form>;
}

function ExamDetail({t,data,action}) {
  const {selected:period,commission,staff,entries,candidates}=data;
  const [registration,setRegistration]=useState('');
  const send=(op,fields={})=>action.send('exams',{period:period.id,action:op,...fields});
  const annual=['final','matura'].includes(period.kind);
  return <>
    <section className="panel stack">
      <h2>{t(kinds[period.kind])} · {t(terms[period.term])}</h2>
      <p>{displayDate(period.starts_on)} – {displayDate(period.ends_on)} · {t(statuses[period.status])}</p>
      {period.recording_format&&<p>{t(period.recording_format)} · {t('Верификовати')}</p>}
      <ProcedureStepper t={t} period={period} commission={commission} entries={entries}/>
    </section>
    <section className="panel stack">
      <h2>{t('Испитна комисија')}</h2>
      <Table t={t} headers={['Члан комисије','Улога']} rows={commission.map(row=>[name(row),duties[row.duty]])}/>
      {period.status==='planned'&&<>
        <form className="m4-fields" onSubmit={submit(async ({user,duty},target)=>{
          if (await send('commission',{user,duty})) target.reset();
        })}>
          <Select t={t} name="user" label="Запослени" items={staff.map(row=>[row.id,name(row)])} wrap/>
          <Select t={t} name="duty" label="Улога" items={Object.entries(duties)}/>
          <button disabled={action.busy}>{t('Упиши члана')}</button>
        </form>
        <div className="actions">
          <button className="primary" disabled={action.busy||commission.length<3||!commission.some(row=>row.duty==='chair')}
            onClick={()=>send('open')}>{t('Отвори пријаве')}</button>
          <button disabled={action.busy} onClick={()=>send('cancel')}>{t('Откажи рок')}</button>
        </div>
      </>}
    </section>
    {['open','closed'].includes(period.status)&&<section className="panel stack">
      <h2>{t('Пријаве и резултати')}</h2>
      {period.status==='open'&&candidates.length>0&&<form className="stack" onSubmit={submit(async ()=>{
        const row=candidates.find(item=>item.student_id+' '+item.subject_id===registration);
        if (row&&await send('register',{student:row.student_id,subject:row.subject_id})) setRegistration('');
      })}>
        <Select t={t} name="candidate" label="Ученик и предмет" value={registration} onChange={event=>setRegistration(event.target.value)}
          items={candidates.map(row=>[row.student_id+' '+row.subject_id,name(row)+' · '+row.class_label+' · '+row.subject])} wrap/>
        <button disabled={action.busy}>{t('Пријави ученика')}</button>
      </form>}
      {period.status==='open'&&!candidates.length&&<p>{t('Нема нових кандидата за пријаву.')}</p>}
      <Table t={t} headers={['Ученик','Одељење','Предмет','Резултат']} rows={entries.map(row=>[
        row.first_name?name(row):'Ученик',row.class_label,row.subject,row.passed===null?
          <form className="stack" onSubmit={submit(({value,passed})=>{
            const grade=Number(value);
            return send('result',{student:row.student_id,subject:row.subject_id,
              ...(annual?{points:grade,passed:passed==='yes'}:{grade,passed:grade>1})});
          })}>
            <label>{t(annual?'Бодови':'Оцена')}<input name="value" type="number" min={annual?0:1} max={annual?100:5}
              step={annual ? 0.01 : 1} required/></label>
            {annual&&<Select t={t} label="Исход" name="passed" items={[[ 'yes','Положио'],['no','Није положио']]}/>}
            <button disabled={action.busy}>{t('Упиши резултат')}</button>
          </form>:String(row.grade??row.points)+' · '+t(row.passed?'Положио':'Није положио')])}/>
      {period.status==='open'&&<div className="actions">
        <button className="primary" disabled={action.busy||!entries.length||entries.some(row=>row.passed===null)}
          onClick={()=>send('close')}>{t('Закључи записник')}</button>
        {entries.every(row=>row.passed===null)&&<button disabled={action.busy} onClick={()=>send('cancel')}>{t('Откажи рок')}</button>}
      </div>}
    </section>}
  </>;
}
