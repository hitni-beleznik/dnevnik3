'use client';
import { api } from './client.mjs';
import { useState } from 'react';
import { displayDate,name } from './components.jsx';
import { Note,ResourceStatus,Screen,useResource } from './m2-shared.jsx';

const steps = { notice:'Покретање поступка',hearing:'Саслушање',decision:'Одлука',execution:'Извршење',appeal:'Жалба',note:'Белешка' };

export function Discipline({ t,entry,pupils,revision,outbox,write,onBack }) {
  const resource = useResource('staff','/discipline',{ revision });
  const [busy,setBusy] = useState(false);
  const [open,setOpen] = useState();
  const [student,setStudent] = useState('');
  const cases = (resource.data?.cases ?? []).filter(row=>!entry||row.class_id===entry.class_id);
  for (const op of outbox.filter(op=>op.status==='pending' && op.payload.type==='discipline_open' &&
    op.payload.classId===entry?.class_id && !cases.some(row=>row.id===op.id))) {
    const pupil = pupils.find(item=>item.id===op.payload.student);
    if (pupil) cases.unshift({ ...pupil,id:op.id,student_id:pupil.id,label:entry.label,offence_type:op.payload.offence,pending:true });
  }
  const pendingPupils = new Set(cases.filter(row=>row.pending).map(row=>row.student_id));
  const chosen = pupils.find(pupil=>pupil.id===student);
  async function add(event,caseRow) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const note = data.get('note');
    const type = open.type;
    const fields = type==='discipline_open' ? { classId:entry.class_id,student:data.get('student'),offence:data.get('offence') } :
      { caseId:caseRow.id };
    if (type==='discipline_decision') Object.assign(fields,{ measure:data.get('measure'),
      work:data.get('work')?.trim()||undefined,minutes:data.get('hours')?Number(data.get('hours')) * 60:undefined });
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
        <label>{t('Ученик')}<select className="discipline-students" name="student" required value={student}
          onChange={event=>setStudent(event.target.value)}>
          <option value="">{t('Изабери ученика')}</option>{pupils.filter(pupil=>!pendingPupils.has(pupil.id)).map(pupil=><option value={pupil.id} key={pupil.id}>{t(name(pupil))}</option>)}
        </select></label>
        {chosen && <p className="discipline-student-name">{t(name(chosen))}</p>}
        <label>{t('Врста повреде')}<select name="offence">
          <option value="minor">{t('Лакша повреда')}</option><option value="serious">{t('Тежа повреда')}</option></select></label>
        <Note t={t} label="Опис догађаја" required/>
        <Buttons t={t} busy={busy} cancel={()=>setOpen(undefined)} label="Покрени поступак"/>
      </form> : <div className="actions"><button className="primary" onClick={()=>{ setStudent('');setOpen({ type:'discipline_open' }); }}>{t('Нови поступак')}</button></div>)}
    {!cases.length && resource.data && <p className="panel">{t('Нема евидентираних поступака.')}</p>}
    {cases.map(row=>{
      const history = (resource.data?.steps ?? []).filter(step=>step.case_id===row.id);
      const hasHearing = history.some(step=>step.kind==='hearing');
      const pending = row.pending || outbox.some(op=>op.status==='pending' && op.payload.caseId===row.id);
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
        {(resource.data?.work ?? []).filter(item=>item.case_id===row.id).map(item=><div key={item.id}>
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
  const [confirm,setConfirm]=useState();
  const [notice,setNotice]=useState('');
  const status = { pending:'На чекању',forwarded:'Прослеђен',approved:'Одобрен',rejected:'Одбијен',expired:'Истекао',applied:'Примењен' };
  return <Screen t={t} title="Захтеви за измену" onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    <section className="panel">
      {resource.data?.length===0 && <p>{t('Нема захтева за измену.')}</p>}
      <ul className="m2-list">{resource.data?.map(row=><li key={row.id}>
        <div className="split"><strong>{t(row.action==='delete'?'Захтев за брисање':'Захтев за исправку')}</strong>
          <span className="badge accent">{t(status[row.status])}</span></div>
        <p>{[row.class_label,row.pupil,row.subject,row.day&&displayDate(row.day)].filter(Boolean).map(t).join(' · ')}</p>
        <p>{t(row.requester)} · {displayDate(row.created_at.slice(0,10))}</p>
        <p>{t(row.reason)}</p>
        {row.own && row.status==='approved' && <p>{t('Отворите оцену у именику да бисте применили одобрење.')}</p>}
        <div className="actions">{(row.own||row.can_expire?[]:row.status==='pending' && row.coordinator?['forwarded']:
          row.status==='forwarded' && row.director?['approved','rejected']:[]).map(decision=>
          <button key={decision} disabled={busy} onClick={async ()=>{
            setBusy(true);
            try {
              await write({ type:'change_decision',request:row.id,status:decision },
                { id:row.id,school:row.school_id,year:row.school_year_id });
            } finally { setBusy(false); }
          }}>{t({ forwarded:'Проследи директору',approved:'Одобри',rejected:'Одбиј' }[decision])}</button>)}
          {row.can_expire&&(row.director||row.coordinator)&&<button disabled={busy} onClick={()=>setConfirm(row)}>{t('Затвори истекли захтев')}</button>}
        </div>
      </li>)}</ul>
      {confirm&&<div className="stack"><p>{t('Потврдите затварање истеклог захтева.')}</p>
        <div className="actions"><button disabled={busy} onClick={async ()=>{
          setBusy(true);
          try {
            await api('staff','/school-office/expire-request',{method:'POST',body:{id:confirm.id,school:confirm.school_id,year:confirm.school_year_id}});
            setConfirm(undefined);resource.reload();
          } catch {setNotice('Промена није сачувана. Покушајте поново.');} finally {setBusy(false);}
        }}>{t('Потврди')}</button><button onClick={()=>setConfirm(undefined)}>{t('Одустани')}</button></div>
      </div>}
      {notice&&<p role="status">{t(notice)}</p>}
    </section>
  </Screen>;
}

export function CouncilAdministration({ t,revision,outbox,write,onBack }) {
  const resource = useResource('staff','/council-administration',{ revision });
  const [busy,setBusy] = useState(false);
  const [editing,setEditing] = useState();
  async function submit(row,payload) {
    setBusy(true);
    try {
      if (await write(payload,{ id:row.id,school:row.school_id,year:row.school_year_id })) setEditing(undefined);
    } finally { setBusy(false); }
  }
  return <Screen t={t} title="Управљање полугодиштима" onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data && <>
      <section className="panel stack">
        <h2>{t('Правила оцењивања')}</h2>
        <p>{t(resource.data.settings.count_short_checks
          ? 'Кратке провере се рачунају у дневно и недељно ограничење.'
          : 'Кратке провере се не рачунају у дневно и недељно ограничење.')} · {t('верификовати по правилнику')}</p>
        <p>{t('Разреди основне школе са описном оценом из владања')} · {resource.data.settings.descriptive_primary_behaviour_grades.join(', ')||'—'}
          {' · '}{t('верификовати по правилнику')}</p>
      </section>
      <section className="panel stack">
        <h2>{t('Поновно отварање полугодишта')}</h2>
        {!resource.data.councils.length && <p>{t('Нема закључених полугодишта.')}</p>}
        <ul className="m2-list">{resource.data.councils.map(row=>{
          const pending = outbox.some(op=>['pending','applied'].includes(op.status) &&
            (op.payload.type==='council_reopen_request' && op.payload.council===row.id && !row.request_id
            || op.payload.type==='council_reopen_approve' && op.payload.request===row.request_id && !row.approved_at));
          return <li key={row.id}>
            <h3>{row.label} · {t(row.term==='1'?'Прво полугодиште':'Друго полугодиште')}</h3>
            <p>{t('Рок за поновно отварање')} · {displayDate(row.deadline)}</p>
            {row.reason && <p>{t(row.reason)}</p>}
            {row.approved_at ? <p className="badge good">{t('Полугодиште је поново отворено.')}</p> :
              (row.request_id || pending) && <p className="badge warn">{t(pending?'Чека слање':'Чека одобрење координатора')}</p>}
            {row.can_request && !pending && (editing===row.id ?
              <form className="stack" onSubmit={event=>{
                event.preventDefault();
                submit(row,{ type:'council_reopen_request',council:row.id,reason:new FormData(event.currentTarget).get('note') });
              }}>
                <Note t={t} label="Разлог поновног отварања" required/>
                <Buttons t={t} busy={busy} cancel={()=>setEditing(undefined)} label="Пошаљи захтев"/>
              </form> : <button disabled={busy} onClick={()=>setEditing(row.id)}>{t('Затражи поновно отварање')}</button>)}
            {row.can_approve && !pending && <button className="primary" disabled={busy} onClick={()=>{
              if (confirm(t('Поново отворити полугодиште за '+row.label+'? Родитељи ће добити обавештење да се оцене преиспитују.'))) {
                submit(row,{ type:'council_reopen_approve',request:row.request_id });
              }
            }}>{t('Одобри поновно отварање')}</button>}
          </li>;
        })}</ul>
      </section>
    </>}
  </Screen>;
}
