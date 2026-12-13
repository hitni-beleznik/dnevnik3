'use client';
import { useState } from 'react';
import { displayDate,name } from './components.jsx';
import { Note,ResourceStatus,Screen,useResource } from './m2-shared.jsx';

const steps = { notice:'Покретање поступка',hearing:'Саслушање',decision:'Одлука',execution:'Извршење',appeal:'Жалба',note:'Белешка' };

export function Discipline({ t,entry,pupils,revision,outbox,write,onBack }) {
  const resource = useResource('staff','/discipline',{ revision });
  const [busy,setBusy] = useState(false);
  const [open,setOpen] = useState();
  const cases = (resource.data?.cases ?? []).filter(row=>!entry||row.class_id===entry.class_id);
  async function add(event,caseRow) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const note = data.get('note');
    const type = open.type;
    const fields = type==='discipline_open' ? { classId:entry.class_id,student:data.get('student'),offence:data.get('offence') } :
      { caseId:caseRow.id };
    if (type==='discipline_decision') Object.assign(fields,{ measure:data.get('measure'),
      work:data.get('work')?.trim()||undefined,hours:data.get('hours')?Number(data.get('hours')):undefined });
    setBusy(true);
    try {
      const scope = caseRow ? { id:caseRow.class_id,school:caseRow.school_id,year:caseRow.school_year_id } : entry;
      if (await write({ type,note,...fields },scope)) setOpen(undefined);
    } finally { setBusy(false); }
  }
  return <Screen t={t} title="Васпитно-дисциплински поступци" context={entry?.label} onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {entry?.class_teacher && (open?.type==='discipline_open' ?
      <form className="panel stack" onSubmit={add}>
        <h2>{t('Нови поступак')}</h2>
        <label>{t('Ученик')}<select name="student" required defaultValue="">
          <option value="">{t('Изабери ученика')}</option>{pupils.map(pupil=><option value={pupil.id} key={pupil.id}>{t(name(pupil))}</option>)}
        </select></label>
        <label>{t('Врста повреде')}<select name="offence">
          <option value="minor">{t('Лакша повреда')}</option><option value="serious">{t('Тежа повреда')}</option></select></label>
        <Note t={t} label="Опис догађаја" required/>
        <Buttons t={t} busy={busy} cancel={()=>setOpen(undefined)} label="Покрени поступак"/>
      </form> : <div className="actions"><button className="primary" onClick={()=>setOpen({ type:'discipline_open' })}>{t('Нови поступак')}</button></div>)}
    {!cases.length && resource.data && <p className="panel">{t('Нема евидентираних поступака.')}</p>}
    {cases.map(row=>{
      const history = resource.data.steps.filter(step=>step.case_id===row.id);
      const hasHearing = history.some(step=>step.kind==='hearing');
      const pending = outbox.some(op=>op.status==='pending' && op.payload.caseId===row.id);
      const commands = [];
      if (row.status==='open' && !hasHearing && (row.class_teacher||row.director)) commands.push(['discipline_hearing','Упиши саслушање']);
      if (row.status==='open' && hasHearing && row.director) commands.push(['discipline_decision','Донеси одлуку']);
      if (row.status==='decided' && (row.class_teacher||row.director)) commands.push(['discipline_execution','Евидентирај извршење']);
      return <section className="panel stack" key={row.id}>
        <div className="split"><h2>{t(name(row))} · {row.label}</h2><span className="badge accent">
          {t(pending?'Чека слање':{ open:'Отворен',decided:'Одлучено',closed:'Извршен',appealed:'У жалби' }[row.status])}</span></div>
        <p>{t(row.offence_type==='serious'?'Тежа повреда':'Лакша повреда')}</p>
        <ol className="m2-list">{history.map(step=><li key={step.id}><strong>{t(steps[step.kind])} · {displayDate(step.happened_at)}</strong>
          <p>{t(step.notes)}</p></li>)}</ol>
        {row.measure && <p><strong>{t('Мера')}</strong> · {t(row.measure)}</p>}
        {resource.data.work.filter(item=>item.case_id===row.id).map(item=><div key={item.id}>
          <h3>{t('Друштвено-користан или хуманитарни рад')}</h3>
          <p>{t(item.description)} · {Number(item.hours)} {t('сати')}</p>{item.done_at && <p>{t('Завршен')} · {displayDate(item.done_at)}</p>}
        </div>)}
        {open?.id===row.id ? <form className="stack" onSubmit={event=>add(event,row)}>
          <h3>{t(commands.find(([type])=>type===open.type)?.[1]??'Нови корак')}</h3>
          <Note t={t} label="Запис" required/>
          {open.type==='discipline_decision' && <>
            <Note t={t} name="measure" label="Васпитна мера" required/>
            <Note t={t} name="work" label="Опис хуманитарног рада"/>
            <label>{t('Број сати рада')}<input type="number" step=".25" min=".25" max="100" name="hours"/></label>
          </>}
          <Buttons t={t} busy={busy} cancel={()=>setOpen(undefined)} label="Сачувај корак"/>
        </form> : <div className="actions">{commands.map(([type,label])=>
          <button key={type} onClick={()=>setOpen({ id:row.id,type })} disabled={pending}>{t(label)}</button>)}</div>}
      </section>;
    })}
  </Screen>;
}

function Buttons({ t,busy,cancel,label }) {
  return <div className="actions">
    <button className="primary" disabled={busy}>{t(label)}</button><button type="button" onClick={cancel}>{t('Откажи')}</button>
  </div>;
}

export function ChangeRequests({ t,revision,write,onBack }) {
  const resource = useResource('staff','/change-requests',{ revision });
  const [busy,setBusy] = useState(false);
  const status = { pending:'На чекању',forwarded:'Прослеђен',approved:'Одобрен',rejected:'Одбијен' };
  return <Screen t={t} title="Захтеви за измену" onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    <section className="panel">
      {resource.data?.length===0 && <p>{t('Нема захтева за измену.')}</p>}
      <ul className="m2-list">{resource.data?.map(row=><li key={row.id}>
        <div className="split"><strong>{t(row.action==='delete'?'Захтев за брисање':'Захтев за исправку')}</strong>
          <span className="badge accent">{t(status[row.status])}</span></div>
        <p>{t(row.reason)}</p>
        {row.own && row.status==='approved' && <p>{t('Отворите оцену у именику да бисте применили одобрење.')}</p>}
        <div className="actions">{(row.own?[]:row.status==='pending' && row.coordinator?['forwarded']:
          row.status==='forwarded' && row.director?['approved','rejected']:[]).map(decision=>
          <button key={decision} disabled={busy} onClick={async ()=>{
            setBusy(true);
            try {
              await write({ type:'change_decision',request:row.id,status:decision },
                { id:row.id,school:row.school_id,year:row.school_year_id });
            } finally { setBusy(false); }
          }}>{t({ forwarded:'Проследи директору',approved:'Одобри',rejected:'Одбиј' }[decision])}</button>)}</div>
      </li>)}</ul>
    </section>
  </Screen>;
}
