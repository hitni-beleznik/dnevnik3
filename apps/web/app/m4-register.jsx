'use client';
import { useContext,useState } from 'react';
import { name,displayDate } from './components.jsx';
import { today } from './date-field.jsx';
import { CalendarInput,Note,PublicDemoContext,ResourceStatus,useResource } from './m2-shared.jsx';
import { ActionStatus,Select,Table,officeUrl,useOfficeAction } from './m3-office.jsx';
import { PupilDetails } from './m4-card.jsx';

const states = {active:'Уписан',left:'Исписан',completed:'Завршио школовање',pending:'Чека сагласност',
  withdrawn:'Повучен',rejected:'Одбијен',accepted:'Прихваћен',expired:'Истекао'};
export const submit = handler => event => {
  event.preventDefault();
  const target=event.currentTarget;
  return handler(Object.fromEntries(new FormData(target)),target);
};

export function PupilRegister({t,scope,school,year}) {
  const publicDemo=useContext(PublicDemoContext);
  const [search,setSearch]=useState('');
  const [mode,setMode]=useState('');
  const [pupil,setPupil]=useState(null);
  const register=useResource('staff',officeUrl('register',scope,{search}));
  const details=useResource('staff',pupil?officeUrl('register/pupil',scope,{student:pupil.id}):null);
  const action=useOfficeAction(scope,()=>{register.reload();details.reload();});
  const data=register.data;
  const changeMode=value=>{action.setStatus('');setMode(value);};
  const open=(person)=>{setPupil(person);changeMode('details');};
  return <div className="stack m4-page">
    <div className="actions">
      {!publicDemo&&school.secretary&&<button aria-pressed={mode==='enrol'} onClick={()=>changeMode(mode==='enrol'?'':'enrol')}>{t('Упиши ученика')}</button>}
      <button aria-pressed={mode==='transfers'} onClick={()=>changeMode(mode==='transfers'?'':'transfers')}>{t('Преласци између школа')}</button>
      {mode&&<button onClick={()=>{setPupil(null);changeMode('');}}>{t('Списак ученика')}</button>}
    </div>
    <ActionStatus t={t} action={action}/>
    <ResourceStatus t={t} resource={register}/>
    {data && mode==='enrol'&&<Enrol t={t} year={year} classes={data.classes} action={action}
      onEnrol={(id,form)=>open({id,first_name:form.first,last_name:form.last,status:'active'})}/>}
    {data && mode==='transfers'&&<section className="panel stack">
      <h2>{t('Захтеви за прелазак')}</h2>
      {!data.transfers.length&&<p>{t('Нема захтева за прелазак.')}</p>}
      <ul className="m2-list">{data.transfers.map(row=><li key={row.id}>
        <strong>{row.first_name?t(name(row)):t('Захтев за прелазак')}</strong>
        <p>{t(row.direction==='in'?'Из школе':'У школу')} · {t(row.other_school)} · {row.source_label}{row.source_label&&row.class_label?' → ':''}{row.class_label}</p>
        <p>{displayDate(row.transfer_date)} · {t(states[row.status])}</p>
        {row.status==='pending'&&<p>{t('Важи до')} · {displayDate(row.expires_at)}</p>}
        {!publicDemo&&school.secretary&&row.status==='pending'&&<div className="actions">
          {row.direction==='in'&&!row.own&&(row.class_label?<button className="primary" disabled={action.busy}
            onClick={()=>action.send('register/transfer/decision',{transfer:row.id,action:'accept'})}>{t('Прихвати')}</button>:
            <form className="actions" onSubmit={submit(({room})=>action.send('register/transfer/decision',
              {transfer:row.id,action:'accept',class:room}))}>
              <Select t={t} name="room" label="Одељење пријема" items={data.classes.map(item=>[item.id,item.label])} wrap/>
              <button className="primary" disabled={action.busy}>{t('Прихвати')}</button>
            </form>)}
          <button disabled={action.busy} onClick={()=>action.send('register/transfer/decision',
            {transfer:row.id,action:row.direction==='in'?'rejected':'withdrawn'})}>
            {t(row.direction==='in'?'Одбиј':'Повуци захтев')}</button>
        </div>}
      </li>)}</ul>
    </section>}
    {mode==='details'&&pupil&&<section className="panel stack">
      <h2>{t(name(pupil))}</h2>
      <ResourceStatus t={t} resource={details}/>
      {details.data&&<>
        {pupil.job&&<p>{t('ЈОБ')} · {pupil.job}</p>}
        <PupilDetails t={t} pupil={pupil} data={details.data.details} reload={details.reload}/>
        <h3>{t('Историја школовања')}</h3>
        <Table t={t} headers={['Школа','Школска година','Одељење','Статус','Упис','Одлазак']}
          rows={details.data.history.map(row=>[row.school_name,row.year_label,row.class_label,states[row.status],
            displayDate(row.enrolled_on),displayDate(row.left_on)])}/>
        {details.data.finals?.length>0&&<>
          <h3>{t('Закључне оцене')}</h3>
          <Table t={t} headers={['Предмет','Полугодиште','Одлука већа','Важећа оцена']}
            rows={details.data.finals.map(row=>[row.subject,row.term,row.council_value,
              row.exam ? row.effective_value+' · '+t('Оцена са испита') : row.effective_value])}/>
        </>}
        {details.data.marks.length>0&&<>
          <h3>{t('Оцене из претходне школе')}</h3>
          <Table t={t} headers={['Школа','Предмет','Оцена','Датум']} rows={details.data.marks.map(row=>[
            row.school_name,row.subject,row.value??row.descriptive,displayDate(row.graded_on)])}/>
        </>}
        {!publicDemo&&school.secretary&&details.data.history[0]?.status==='active'&&details.data.details&&
          <PupilMovement t={t} scope={scope} pupil={pupil} year={year} action={action}/>}
      </>}
    </section>}
    {!mode&&<section className="panel stack">
      <form className="actions" onSubmit={submit(({filter})=>setSearch(filter.trim()))}>
        <label>{t('Име, одељење или ЈОБ')}<input name="filter" type="search" defaultValue={search} maxLength={120}/></label>
        <button>{t('Претражи')}</button>
      </form>
      {data&&<Table t={t} headers={['Ученик','ЈОБ','Одељење','Статус']} rows={data.pupils.map(row=>[
        <button className="pupil-link" type="button" onClick={()=>open(row)}>{t(name(row))}</button>,
        row.job??'—',row.class_label,states[row.status]])}/>}
      {data?.pupils.length===100&&<p>{t('Приказано је до 100 уписа. Сузите претрагу.')}</p>}
    </section>}
  </div>;
}

function Enrol({t,year,classes,action,onEnrol}) {
  const [id]=useState(()=>crypto.randomUUID());
  return <form className="panel stack" onSubmit={submit(async form=>{
    const result=await action.send('register/enrol',{id,first:form.first,last:form.last,job:form.job.toUpperCase(),
      class:form.class,date:form.date,roll:form.roll?Number(form.roll):undefined,birth:form.birth||undefined,
      address:form.address||undefined});
    if (result) onEnrol(result.id,form);
  })}>
    <h2>{t('Нови упис')}</h2>
    <div className="m4-fields">
      <label>{t('Име')}<input name="first" maxLength={120} required autoComplete="off"/></label>
      <label>{t('Презиме')}<input name="last" maxLength={120} required autoComplete="off"/></label>
      <label>{t('ЈОБ')}<input name="job" minLength={16} maxLength={16} pattern="[A-Za-z0-9]{16}" required autoComplete="off"/></label>
      <Select t={t} name="class" label="Одељење" items={classes.map(row=>[row.id,row.label])} wrap/>
      <CalendarInput t={t} name="date" label="Датум уписа" min={year.starts_on} max={today()} defaultValue={today()}/>
      <label>{t('Редни број')}<input name="roll" type="number" min={1} max={999}/></label>
      <CalendarInput t={t} name="birth" label="Датум рођења" max={today()} required={false}/>
      <label>{t('Адреса')}<input name="address" maxLength={300} autoComplete="off"/></label>
    </div>
    <button className="primary" disabled={action.busy}>{t('Сачувај упис')}</button>
  </form>;
}

function PupilMovement({t,scope,pupil,year,action}) {
  const [mode,setMode]=useState('');
  const [destination,setDestination]=useState('');
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(0);
  const schools=useResource('staff',mode==='transfer'?officeUrl('register/destinations',scope,{search,page}):null);
  function searchSchools(event) {
    setSearch(event.target.value);
    setPage(0);
    setDestination('');
  }
  function showPage(offset) {
    setPage(page+offset);
    setDestination('');
  }
  return <>
    <div className="actions">
      <button aria-expanded={mode==='transfer'} onClick={()=>setMode(mode==='transfer'?'':'transfer')}>{t('Предложи прелазак')}</button>
      <button aria-expanded={mode==='leave'} onClick={()=>setMode(mode==='leave'?'':'leave')}>{t('Одлазак из школе')}</button>
    </div>
    {mode==='transfer'&&<form className="stack" onSubmit={submit(async ({date})=>{
      if (await action.send('register/transfer',{student:pupil.id,destination,date})) setMode('');
    })}>
      <ResourceStatus t={t} resource={schools}/>
      <label>{t('Назив, општина или шифра школе')}
        <input type="search" value={search} onChange={searchSchools} maxLength={120}/>
      </label>
      <Select t={t} name="school" label="Школа пријема" items={(schools.data?.schools??[]).map(row=>[
        row.school,[row.school_name,row.city].filter(Boolean).join(' · ')])}
        value={destination} onChange={event=>setDestination(event.target.value)} wrap/>
      <div className="actions">
        {page>0&&<button type="button" onClick={()=>showPage(-1)}>{t('Претходна страна')}</button>}
        {schools.data?.more&&<button type="button" onClick={()=>showPage(1)}>{t('Следећа страна')}</button>}
      </div>
      <CalendarInput t={t} label="Датум преласка" min={year.starts_on} max={today()} defaultValue={today()}/>
      <button className="primary" disabled={!destination||action.busy}>{t('Пошаљи захтев')}</button>
    </form>}
    {mode==='leave'&&<form className="stack" onSubmit={submit(async ({date,status,reason})=>{
      if (await action.send('register/leave',{student:pupil.id,date,status,reason})) setMode('');
    })}>
      <Select t={t} name="status" label="Статус уписа" items={['left','completed'].map(id=>[id,states[id]])}/>
      <CalendarInput t={t} label="Датум одласка" min={year.starts_on} max={today()} defaultValue={today()}/>
      <Note t={t} label="Разлог одласка" name="reason" maxLength={300} required/>
      <button className="primary" disabled={action.busy}>{t('Потврди одлазак')}</button>
    </form>}
  </>;
}
