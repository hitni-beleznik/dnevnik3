'use client';
import { useState } from 'react';
import { displayDate,today } from './date-field.jsx';
import { currentTerm,MinimumWarning } from './m2-minimum.jsx';
import { name } from './components.jsx';
import { behaviourLabels,CalendarInput,DemoTextNotice,Note,ResourceStatus,Screen,termLabel,useResource } from './m2-shared.jsx';

const outcomes = {
  understands:'Разуме појмове',applies:'Примењује научено',explains:'Образлаже поступак',
  works_independently:'Ради самостално',
};
const templates = ['Самостално примењује научено.','Примењује научено уз подршку.',
  'Потребно је да још увежба поступак.'];
const kinds = { oral:'Усмено',written:'Писмено',test:'Тест',homework:'Домаћи',activity:'Активност',other:'Остало' };
const activityKinds = { praise:'Похвала',remark:'Напомена',note:'Запажање' };
const gradeChoices = [1,2,3,4,5];

export function GradeHistory({ t,grades,entry,write,outbox }) {
  const [edit,setEdit] = useState();
  const [busy,setBusy] = useState(false);
  const current = new Map(grades.filter(row=>row.class_id===entry.class_id && row.subject_id===entry.subject_id)
    .map(row=>[row.id,row]));
  for (const op of outbox.filter(op=>op.assignment===entry.id && ['pending','applied'].includes(op.status))) {
    const data = op.payload;
    if (data.type==='grade' && data.corrects && current.has(data.corrects) && !current.has(op.id)) {
      current.set(op.id,{ ...current.get(data.corrects),id:op.id,value:data.value,note:data.note,corrects_grade_id:data.corrects,
        deleted_at:null,delete_reason:null,pending:true });
    }
    if (data.type==='grade_delete' && current.has(data.grade) && !current.get(data.grade).deleted_at) {
      current.set(data.grade,{ ...current.get(data.grade),deleted_at:'queued',delete_reason:data.reason });
    }
  }
  const ownGrades = [...current.values()];
  const linked = new Map(ownGrades.map(row=>[row.id,row]));
  function root(row) {
    while (linked.has(row.corrects_grade_id)) row = linked.get(row.corrects_grade_id);
    return row.id;
  }
  const chains = new Map();
  ownGrades.sort((a,b)=>a.created_at?.localeCompare(b.created_at??'9999')??1).forEach(row=> {
    const key = root(row);
    chains.set(key,[...(chains.get(key) ?? []),row]);
  });
  async function submit(event,record,action) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const payload = action==='delete' ? { type:'grade_delete',assignment:entry.id,grade:record.id,reason:data.get('note') } :
      action==='correct' ? { type:'grade',assignment:entry.id,student:edit.student,corrects:record.id,
        value:Number(data.get('value')),kind:record.kind,date:record.graded_on,note:data.get('note') } :
      { type:'change_request',record:record.id,recordType:'grade',action:action==='request_correct'?'correct':'delete',reason:data.get('note') };
    setBusy(true);
    try { if (await write(payload)) setEdit(undefined); }
    finally { setBusy(false); }
  }
  if (!ownGrades.length) return null;
  return <section className="panel stack">
    <h2>{t('Историја оцена')}</h2>
    {[...chains.values()].reverse().map(chain=><ol className="m2-list correction-chain" key={chain[0].id}>
      {chain.map(record=>{
        const superseded = chain.some(row=>row.corrects_grade_id===record.id && !row.deleted_at);
        return <li key={record.id}>
          <div className="split"><strong className={superseded || record.deleted_at ? 'superseded-mark' : undefined}>
            {record.value ?? t(record.descriptive)} · {t(kinds[record.kind])} · {displayDate(record.graded_on)}</strong>
            <span className="badge accent">{t(record.deleted_at?'Обрисана':superseded?'Исправљена':record.corrects_grade_id?'Исправка':'Првобитна')}</span></div>
          {record.note && <p>{t(record.note)}</p>}
          {record.delete_reason && <p>{t(record.delete_reason)}</p>}
          {record.own && !record.pending && !superseded && !record.deleted_at && record.value != null &&
            (edit?.id===record.id ? <form className="stack" onSubmit={event=>submit(event,record,edit.action)}>
              <h3>{t({ correct:'Исправка оцене',delete:'Брисање оцене',request_correct:'Захтев за исправку',request_delete:'Захтев за брисање' }[edit.action])}</h3>
              {edit.action==='correct' && <label>{t('Исправљена оцена')}<select name="value" defaultValue={record.value}>
                {gradeChoices.map(value=><option key={value}>{value}</option>)}
              </select></label>}
              <Note t={t} label={edit.action==='correct'?'Напомена':'Разлог'} required={edit.action!=='correct'}
                maxLength={edit.action==='correct'?300:500}/>
              {edit.action==='delete' && <p>{t('Оцена ће бити означена као обрисана. Запис остаје у историји.')}</p>}
              <div className="actions">
                <button className={edit.action==='delete'?'danger':'primary'} disabled={busy}>
                  {t(edit.action==='delete'?'Потврди брисање':edit.action==='correct'?'Сачувај исправку':'Пошаљи захтев')}</button>
                <button type="button" onClick={()=>setEdit(undefined)}>{t('Откажи')}</button>
              </div>
            </form> : <div className="actions">
              <button onClick={()=>setEdit({ id:record.id,student:record.student_id,action:record.can_correct?'correct':'request_correct' })}>
                {t(record.can_correct?'Исправи оцену':'Тражи исправку')}</button>
              <button onClick={()=>setEdit({ id:record.id,action:record.can_delete?'delete':'request_delete' })}>
                {t(record.can_delete?'Избриши оцену':'Тражи брисање')}</button>
            </div>)}
        </li>;
      })}
    </ol>)}
  </section>;
}

export function Assessments({ t,entry,student,records,outbox,write,onBack }) {
  const [draft,setDraft] = useState();
  const local = new Map(records.filter(row=>row.subject_id===entry.subject_id && row.class_id===entry.class_id).map(row=>[row.id,row]));
  for (const op of outbox.filter(op=>op.status==='pending' && op.assignment===entry.id &&
    op.payload.type==='descriptive' && op.payload.student===student.id)) {
    const { date,note,outcomes,state,draft } = op.payload;
    local.set(draft??op.id,{ id:draft??op.id,assessment:note,assessment_date:date,outcomes,state,pending:true });
  }
  const [version,setVersion] = useState(0);
  return <Screen t={t} title="Описно оцењивање" context={name(student)+' · '+entry.subject} onBack={onBack}>
    <AssessmentForm key={(draft?.id??'new')+version} t={t} draft={draft} submit={async form=>{
      if (await write({ type:'descriptive',assignment:entry.id,student:student.id,term:form.date<entry.term2_starts_on?1:2,
        draft:draft?.id,...form })) {
        setDraft(undefined);
        setVersion(value=>value+1);
      }
    }}/>
    <section className="panel stack">
      <h2>{t('Уписане процене')}</h2>
      {!local.size && <p>{t('Још нема описних процена за овај предмет.')}</p>}
      <ul className="m2-list">{[...local.values()].map(row=><li key={row.id}>
        <div className="split"><strong>{displayDate(row.assessment_date)}</strong>
          <span className={'badge '+(row.state==='draft'?'warn':'good')}>{t(row.state==='draft'?'Нацрт':'Завршено')}</span></div>
        <p>{t(row.assessment)}</p>
        <small>{row.outcomes?.map(key=>t(outcomes[key])).join(' · ')}</small>
        {row.pending && <small>{t('Чека слање')}</small>}
        {row.state==='draft' && <button onClick={()=>setDraft(row)}>{t('Настави нацрт')}</button>}
      </li>)}</ul>
    </section>
  </Screen>;
}

function AssessmentForm({ t,draft,submit }) {
  const [note,setNote] = useState(draft?.assessment??'');
  const [busy,setBusy] = useState(false);
  return <form className="panel stack" onSubmit={async event=>{
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    try { await submit({ date:data.get('date'),state:event.nativeEvent.submitter.value,note,outcomes:data.getAll('outcome') }); }
    finally { setBusy(false); }
  }}>
    <h2>{t(draft?'Измена нацрта':'Нова описна процена')}</h2>
    <CalendarInput t={t} defaultValue={draft?.assessment_date??today()} max={today()}/>
    <fieldset><legend>{t('Исходи')}</legend>{Object.entries(outcomes).map(([key,label])=><label className="check" key={key}>
      <input type="checkbox" name="outcome" value={key} defaultChecked={draft?.outcomes?.includes(key)}/>{t(label)}</label>)}</fieldset>
    <label>{t('Користи предложени текст')}<select value="" onChange={event=>setNote(event.target.value)}>
      <option value="">{t('Изабери текст')}</option>
      {templates.map(text=><option value={text} key={text}>{t(text)}</option>)}
    </select></label>
    <label>{t('Процена')}<textarea required rows={4} maxLength={2000} value={note} onChange={event=>setNote(event.target.value)}/></label>
    <DemoTextNotice t={t}/>
    <div className="actions">
      <button value="draft" disabled={busy}>{t('Сачувај нацрт')}</button>
      <button value="final" className="primary" disabled={busy}>{t('Заврши процену')}</button>
    </div>
  </form>;
}

export function Activities({ t,entry,student,records,outbox,write,onBack }) {
  const [busy,setBusy] = useState(false);
  const pending = outbox.filter(op=>op.assignment===entry.id && op.status==='pending' && op.payload.type==='activity' && op.payload.student===student.id)
    .map(op=>({ id:op.id,kind:op.payload.kind,happened_on:op.payload.date,note:op.payload.note }));
  return <Screen t={t} title="Активности" context={name(student)} onBack={onBack}>
    <form className="panel stack" onSubmit={async event=>{
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      setBusy(true);
      try {
        if (await write({ type:'activity',assignment:entry.id,student:student.id,kind:data.get('kind'),
          date:data.get('date'),note:data.get('note') })) form.reset();
      } finally { setBusy(false); }
    }}>
      <h2>{t('Нова активност')}</h2>
      <div className="form-row">
        <CalendarInput t={t} defaultValue={today()} max={today()}/>
        <label>{t('Врста активности')}<select name="kind">{Object.entries(activityKinds).map(([key,label])=>
          <option value={key} key={key}>{t(label)}</option>)}</select></label>
      </div>
      <Note t={t} required/>
      <div className="actions"><button className="primary" disabled={busy}>{t('Сачувај активност')}</button></div>
    </form>
    <section className="panel"><h2>{t('Уписане активности')}</h2>
      {!records.length && !pending.length && <p>{t('Још нема уписаних активности.')}</p>}
      <ul className="m2-list">{[...pending,...records].map(row=><li key={row.id}>
        <strong>{t(activityKinds[row.kind])} · {displayDate(row.happened_on)}</strong><p>{t(row.note)}</p>
      </li>)}</ul>
    </section>
  </Screen>;
}

export function TermGrades({ t,entry,pupils,cache,revision,outbox,write,onBack }) {
  const [term,setTerm] = useState(()=>currentTerm(entry));
  const [editing,setEditing] = useState();
  const path = '/classes/'+entry.class_id+'/term?term='+term;
  const resource = useResource('staff',path,{ cacheKey:cache(path),revision });
  const proposals = new Map((resource.data?.entries??[]).filter(row=>row.subject_id===entry.subject_id).map(row=>[row.student_id,row]));
  for (const op of outbox.filter(op=>op.assignment===entry.id && op.status==='pending' &&
    ['proposal','proposal_update'].includes(op.payload.type) && op.payload.term===Number(term))) {
    proposals.set(op.payload.student,{ proposed_value:op.payload.value,proposed_descriptive:op.payload.descriptive,pending:true });
  }
  return <Screen t={t} title="Предлози закључних оцена" context={entry.label+' · '+entry.subject} onBack={onBack}>
    <TermPicker t={t} term={term} setTerm={value=>{ setEditing(undefined);setTerm(value); }}/>
    <MinimumWarning t={t} entry={entry} pupils={pupils}/>
    <ResourceStatus t={t} resource={resource}/>
    <section className="panel">
      <ul className="m2-list">{pupils.map(pupil=>{
        const proposal = proposals.get(pupil.id);
        const closed = resource.data?.council?.status==='closed';
        const upcoming = term==='2' && today()<entry.term2_starts_on;
        return <li key={pupil.id}>
          <strong>{t(name(pupil))}</strong>
          {term===currentTerm(entry) && entry.numeric_grades && <p className="muted">{t('Оцене у полугодишту')} {pupil.term_grade_count} / {entry.grade_minimum}</p>}
          {proposal?.exam && <p>{t('Оцена са испита')} · {proposal.final_value}</p>}
          {proposal && !proposal.exam && <p>{t('Предлог')} · {proposal.proposed_value ?? t(proposal.proposed_descriptive)}
            {(proposal.final_value||proposal.final_descriptive) && <>
              {' → '}{proposal.final_value ?? t(proposal.final_descriptive)}</>}</p>}
          {closed && !proposal && <p>{t('Полугодиште је закључено.')}</p>}
          {upcoming && !proposal && <p>{t('Предлози се уносе од')} {displayDate(entry.term2_starts_on)}</p>}
          {!closed && !upcoming && (!proposal || editing===pupil.id) &&
            <Proposal key={term} t={t} numeric={entry.numeric_grades} pupil={pupil} proposal={proposal}
              cancel={()=>setEditing(undefined)} save={async fields=>{
                const id = await write({ type:proposal?'proposal_update':'proposal',assignment:entry.id,student:pupil.id,term:Number(term),...fields });
                if (id) setEditing(undefined);
              }}/>}
          {!closed && !upcoming && proposal?.own && editing!==pupil.id &&
            <button onClick={()=>setEditing(pupil.id)}>{t('Измени предлог')}</button>}
        </li>;
      })}</ul>
    </section>
  </Screen>;
}

function Proposal({ t,numeric,pupil,proposal,save,cancel }) {
  const [busy,setBusy] = useState(false);
  return <form className="form-row" onSubmit={async event=>{
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    try { await save(numeric?{ value:Number(data.get('mark')) }:{ descriptive:data.get('mark') }); }
    finally { setBusy(false); }
  }}>
    <label>{t('Предложена оцена')+' · '+t(name(pupil))}
      {numeric ? <select name="mark" required defaultValue={proposal?.proposed_value??''}><option value="">{t('Изабери оцену')}</option>
        {gradeChoices.map(value=><option key={value}>{value}</option>)}</select> : <input name="mark" required maxLength={2000} defaultValue={proposal?.proposed_descriptive}/>}
    </label><button disabled={busy}>{t(proposal?'Сачувај предлог':'Упиши предлог')}</button>
    {proposal && <button type="button" onClick={cancel}>{t('Откажи')}</button>}
  </form>;
}

function TermPicker({ t,term,setTerm }) {
  return <div className="actions" role="group" aria-label={t('Полугодиште')}>
    {['1','2'].map(value=><button type="button" key={value} aria-pressed={term===value}
      onClick={()=>setTerm(value)}>{t(termLabel(value))}</button>)}
  </div>;
}

export function Council({ t,entry,cache,revision,outbox,write,onBack }) {
  const [term,setTerm] = useState(()=>currentTerm(entry));
  const [unrated,setUnrated] = useState({});
  const [busy,setBusy] = useState(false);
  const path = '/classes/'+entry.class_id+'/term?term='+term;
  const resource = useResource('staff',path,{ cacheKey:cache(path),revision });
  const data = resource.data;
  const sessionOp = outbox.findLast(op=>op.school===entry.school && op.payload.type==='council_open' &&
    op.payload.classId===entry.class_id && op.payload.term===Number(term) && ['pending','applied'].includes(op.status));
  const council = data?.council ?? (sessionOp ? { id:sessionOp.id,held_on:sessionOp.payload.date,status:'open' } : undefined);
  const closeQueued = outbox.some(op=>op.payload.type==='council_close' && op.payload.council===council?.id &&
    ['pending','applied'].includes(op.status));
  const keyOf = row => row.student_id+':'+row.subject_id;
  const marked = unrated[council?.id]??[];
  const closedUnrated = council?.unrated??[];
  const missing = data?.expected?.filter(expected=>!marked.includes(keyOf(expected)) && !data.entries.some(row=>
    row.student_id===expected.student_id && row.subject_id===expected.subject_id)) ?? [];
  const window = data?.window;
  const canClose = window?.can_close && today()>=window.opens_on && today()<=window.closes_on;
  const descriptive = data?.descriptive;

  async function close(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const label = term==='1'?'прво полугодиште':'друго полугодиште';
    if (!canClose || !confirm(t('Закључити '+label+' за '+entry.label+'? После тога уноси за ово полугодиште остају закључани.'))) return;
    const finals = data.entries.filter(proposal=>fields.has('final:'+proposal.id)).map(proposal=>{
      const mark = fields.get('final:'+proposal.id);
      return { proposal_id:proposal.id,...(proposal.proposed_value==null?{ descriptive:mark }:{ value:Number(mark) }) };
    });
    const unrated = data.expected.filter(row=>marked.includes(keyOf(row)));
    const behaviour = data.pupils.map(pupil=>{
      const mark = fields.get('behaviour:'+pupil.id);
      return { student_id:pupil.id,...(descriptive?{ descriptive:mark }:{ value:Number(mark) }) };
    });
    setBusy(true);
    try { await write({ type:'council_close',council:council.id,finals,unrated,behaviour,minutes:fields.get('minutes') }); }
    finally { setBusy(false); }
  }
  return <Screen t={t} title="Одељењско веће" context={entry.label} onBack={onBack}>
    <TermPicker t={t} term={term} setTerm={setTerm}/>
    <ResourceStatus t={t} resource={resource}/>
    {data?.pupils && <section className="panel stack">
      {!canClose && council?.status!=='closed' && <p className="notice" role="status">{window?.opens_on
        ? t('Полугодиште се закључује од')+' '+displayDate(window.opens_on)+' '+t('до')+' '+displayDate(window.closes_on)
        : t('У школском календару још нема последњег наставног дана за ово полугодиште.')}</p>}
      {!council && <div className="actions"><button className="primary" disabled={busy||!canClose} onClick={async ()=>{
        setBusy(true);
        try { await write({ type:'council_open',classId:entry.class_id,term:Number(term),date:today() }); }
        finally { setBusy(false); }
      }}>{t('Отвори седницу')}</button></div>}
      {council?.status==='closed' && <><p className="badge good">{t('Полугодиште је закључено.')}</p><p>{t(council.minutes)}</p></>}
      {closeQueued && council?.status!=='closed' && <p className="notice" role="status">{t('Закључење чека слање.')}</p>}
      {!!missing.length && <p className="notice">{t('Недостају предлози оцена')} · {missing.length}</p>}
      <form className="stack" key={term+'-'+council?.status} onSubmit={close}>
        <div className="council-pupils">{data.pupils.map(pupil=><section className="stack council-pupil" key={pupil.id}>
          <div className="council-pupil-header">
            <h2>{t(name(pupil))}</h2>
            <div className="council-behaviour">
              {pupil.measure && <p><small>{t('Васпитна мера')} · {t(pupil.measure)}</small></p>}
              <label>{t('Владање')}
                {council?.status==='closed' ? <strong>{pupil.value == null ? t(pupil.descriptive??'—') :
                  pupil.value+' · '+t(behaviourLabels[pupil.value-1])}</strong> :
                  descriptive ? <input aria-label={t('Владање')+' · '+t(name(pupil))} name={'behaviour:'+pupil.id} maxLength={2000} required/> :
                    <select aria-label={t('Владање')+' · '+t(name(pupil))} name={'behaviour:'+pupil.id} required defaultValue="">
                      <option value="">{t('Изабери оцену')}</option>
                      {gradeChoices.map(value=><option value={value} key={value}>{value} · {t(behaviourLabels[value-1])}</option>)}
                    </select>}
              </label>
            </div>
          </div>
          <div className="council-subjects">{data.subjects.map(subject=>{
            const proposal = data.entries.find(row=>row.student_id===pupil.id && row.subject_id===subject.id);
            const required = data.expected.some(row=>row.student_id===pupil.id && row.subject_id===subject.id);
            if (!proposal && !required) return null;
            const key = keyOf({student_id:pupil.id,subject_id:subject.id});
            const wasUnrated = closedUnrated.some(row=>keyOf(row)===key);
            const isUnrated = marked.includes(key);
            const label = t('Закључна оцена')+' · '+t(name(pupil))+' · '+t(subject.name);
            return <div key={subject.id} className="council-subject stack">
              <strong>{t(subject.name)}</strong>
              {council?.status==='open'&&term==='2'&&required&&data.allowUnrated&&subject.graded_numerically&&
                <label><input type="checkbox" checked={isUnrated} onChange={event=>{
                  const checked=event.target.checked;
                  setUnrated(prior=>({...prior,[council.id]:checked?[...marked,key]:marked.filter(value=>value!==key)}));
                }}/>{t('Неоцењен')} · {t(name(pupil))} · {t(subject.name)}</label>}
              {(isUnrated||wasUnrated)?<span>{t('Неоцењен')}
                {proposal?.exam&&' · '+t('Оцена са испита')+' '+proposal.final_value}</span> :
                !proposal ? <small>{t('Недостаје предложена оцена')}</small> :
                council?.status==='closed' ? <span>{proposal.final_value ?? t(proposal.final_descriptive??'—')}
                  {proposal.exam&&' · '+t('Одлука већа')+' '+proposal.council_value}</span> : <>
                  <small>{t('Предлог')} · {proposal.proposed_value ?? t(proposal.proposed_descriptive)}</small>
                  {proposal.proposed_value == null ? <input aria-label={label} name={'final:'+proposal.id} required defaultValue={proposal.proposed_descriptive} maxLength={2000}/> :
                    <select aria-label={label} name={'final:'+proposal.id} defaultValue={proposal.proposed_value}>
                      {gradeChoices.map(value=><option key={value}>{value}</option>)}</select>}
                </>}
            </div>;
          })}</div>
        </section>)}</div>
        {council?.status==='open' && !closeQueued && <>
          <Note t={t} name="minutes" label="Записник" required/>
          <div className="actions"><button className="primary" disabled={busy||!canClose||missing.length>0}>{t('Закључи полугодиште')}</button></div>
        </>}
      </form>
    </section>}
  </Screen>;
}
