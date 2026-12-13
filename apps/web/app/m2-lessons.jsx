'use client';
import { useState } from 'react';
import { LockKeyhole } from 'lucide-react';
import { displayDate,today } from './date-field.jsx';
import { name } from './components.jsx';
import { CalendarInput,mondayOf,Note,ResourceStatus,Screen,useResource,withDays } from './m2-shared.jsx';

const days = ['Понедељак','Уторак','Среда','Четвртак','Петак','Субота','Недеља'];
const testKinds = { written_assignment:'Писмени задатак',test:'Контролни задатак',quiz:'Кратка провера' };

export function LessonLog({ t,entry,cache,revision,outbox,go,onBack }) {
  const [day,setDay] = useState(today);
  const monday = mondayOf(day);
  const path = '/classes/'+entry.class_id+'/lessons?monday='+monday;
  const resource = useResource('staff',path,{ cacheKey:cache(path),revision });
  const records = (resource.data ?? []).filter(row=>row.lesson_date === day);
  for (const op of outbox.filter(op=>op.assignment === entry.id && op.status==='pending' &&
    op.payload.type==='lesson' && op.payload.date===day && !records.some(row=>row.id===op.id))) {
    records.push({ id:op.id,period_no:op.payload.period,topic:op.payload.topic,subject:entry.subject,
      absent_count:op.payload.absences.length,shift:entry.shift??op.payload.shift,group_name:entry.group_name,pending:true });
  }
  return <Screen t={t} onBack={onBack} title="Дневник рада" context={entry.label}>
    <div className="actions">
      <button className="primary" onClick={()=>go('lesson')}>{t('Упиши час')}</button>
      <button onClick={()=>go('tests')}>{t('Писмени задаци')}</button>
    </div>
    <section className="panel stack">
      <div className="actions">
        <button onClick={()=>setDay(withDays(day,-7))}>{t('Претходна недеља')}</button>
        <button onClick={()=>setDay(today())}>{t('Данас')}</button>
        <button onClick={()=>setDay(withDays(day,7))}>{t('Следећа недеља')}</button>
      </div>
      <CalendarInput t={t} label="Изабери дан" value={day} onChange={event=>event.target.value && setDay(event.target.value)}/>
      <div className="actions day-strip" role="group" aria-label={t('Дани у недељи')}>
        {days.map((label,index)=>{
          const date = withDays(monday,index);
          return <button key={date} aria-pressed={date===day}
            onClick={()=>setDay(date)}>{t(label)} {displayDate(date)}</button>;
        })}
      </div>
      <ResourceStatus t={t} resource={resource}/>
      {!records.length && resource.data && <p>{t('За овај дан нема уписаних часова.')}</p>}
      <ul className="m2-list">{records.map(row=><li key={row.id}>
        <div className="split"><strong>{row.period_no}. {t('час')} · {t(row.subject)}</strong>
          {row.locked && <span className="badge accent"><LockKeyhole size={15}/>{t('Закључан')}</span>}
          {row.pending && <span className="badge warn">{t('Чека слање')}</span>}</div>
        <p>{t(row.topic)}</p>
        <small>{[row.first_name && name(row),row.group_name,row.shift==='morning' ? 'Пре подне' : row.shift==='afternoon' ? 'После подне' : '',
          'Одсутно '+row.absent_count].filter(Boolean).map(t).join(' · ')}</small>
      </li>)}</ul>
    </section>
  </Screen>;
}

function projectedTests(base,outbox,entry) {
  const records = new Map((base ?? []).map(row=>[row.id,row]));
  for (const op of outbox.filter(op=>op.assignment===entry.id && op.status==='pending')) {
    const data = op.payload;
    if (data.type === 'test_delete') records.delete(data.test);
    if (['test_create','test_update'].includes(data.type)) {
      const id = data.test ?? op.id;
      records.set(id,{ ...records.get(id),id,assignment_id:entry.id,subject:entry.subject,own:true,
        test_date:data.date,kind:data.kind,note:data.note,pending:true });
    }
  }
  return [...records.values()].sort((a,b)=>a.test_date.localeCompare(b.test_date));
}

export function Tests({ t,entry,pupils,cache,revision,outbox,write,onBack }) {
  const path = '/classes/'+entry.class_id+'/tests';
  const resource = useResource('staff',path,{ cacheKey:cache(path),revision });
  const [edit,setEdit] = useState();
  const [bulk,setBulk] = useState();
  const [month,setMonth] = useState(today().slice(0,7));
  const tests = projectedTests(resource.data,outbox,entry);
  const own = row=>row.own && (row.assignment_id===entry.id || !row.assignment_id && !entry.group_name && row.subject===entry.subject);
  const batched = row => row.graded || outbox.some(op=>op.payload.type==='bulk_grades' && op.payload.test===row.id &&
    ['pending','applied'].includes(op.status));

  async function deleteTest(test) {
    if (confirm(t('Да ли желите да избришете заказану проверу?'))) {
      await write({ type:'test_delete',assignment:entry.id,test });
      resource.reload();
    }
  }
  return <Screen t={t} title="Писмени задаци" context={entry.label} onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {bulk ? <Bulk t={t} pupils={pupils} exam={bulk} cancel={()=>setBulk(undefined)} submit={async entries => {
      if (await write({ type:'bulk_grades',assignment:entry.id,test:bulk.id,entries })) setBulk(undefined);
    }}/> : <>
      {!edit ? <div className="actions"><button className="primary" onClick={()=>setEdit({ test_date:today() })}>{t('Закажи проверу')}</button></div> :
        <TestForm t={t} test={edit} tests={tests} cancel={()=>setEdit(undefined)} submit={async fields=>{
          if (await write({ type:edit.id?'test_update':'test_create',assignment:entry.id,...fields,...(edit.id?{ test:edit.id }:{}) })) {
            setMonth(fields.date.slice(0,7));
            setEdit(undefined);
          }
        }}/>}
      <section className="panel stack">
        <label>{t('Месец')}<input type="month" value={month} onChange={event=>event.target.value && setMonth(event.target.value)}/></label>
        {!tests.some(row=>row.test_date.startsWith(month)) && resource.data && <p>{t('Нема заказаних провера овог месеца.')}</p>}
        <ul className="m2-list">{tests.filter(row=>row.test_date.startsWith(month)).map(row=><li key={row.id}>
          <div className="split"><strong>{displayDate(row.test_date)} · {t(row.subject)}</strong>
            <span className="badge accent">{t(testKinds[row.kind])}</span></div>
          <p>{t(row.note)}</p>{row.pending && <small>{t('Чека слање')}</small>}
          {own(row) && <div className="actions">
            {entry.numeric_grades && row.test_date <= today() && !batched(row) &&
              <button onClick={()=>{ setEdit(undefined);setBulk(row); }}>{t('Унеси оцене')}</button>}
            {batched(row) ? <span className="badge good">{t('Оцене су унете')}</span> : <>
              <button onClick={()=>setEdit(row)}>{t('Измени проверу')}</button>
              <button onClick={()=>deleteTest(row.id)}>{t('Избриши проверу')}</button>
            </>}
          </div>}
        </li>)}</ul>
      </section>
    </>}
  </Screen>;
}

function TestForm({ t,test,tests,cancel,submit }) {
  const [date,setDate] = useState(test.test_date);
  const [busy,setBusy] = useState(false);
  const monday = mondayOf(date);
  const scheduled = tests.filter(row=>row.id!==test.id);
  const used = scheduled.some(row=>row.test_date===date);
  const count = scheduled.filter(row=>mondayOf(row.test_date)===monday).length;
  return <form className="panel stack" onSubmit={async event=>{
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    try { await submit({ date,kind:data.get('kind'),note:data.get('note') }); }
    finally { setBusy(false); }
  }}>
    <h2>{t(test.id?'Измена провере':'Нова провера')}</h2>
    <CalendarInput t={t} value={date} onChange={event=>event.target.value && setDate(event.target.value)}/>
    <label>{t('Врста провере')}<select name="kind" defaultValue={test.kind}>
      {Object.entries(testKinds).map(([key,label])=><option key={key} value={key}>{t(label)}</option>)}
    </select></label>
    <Note t={t} label="Градиво" defaultValue={test.note} required/>
    {used && <p className="notice error" role="status">{t('Тог дана већ има заказана провера.')}</p>}
    {count>=2 && <p className="notice" role="status">{t(count>=3 ? 'У овој недељи већ су заказане три провере.' :
      'Ово је трећа провера у недељи.')}</p>}
    <div className="actions"><button className="primary" disabled={busy||used||count>=3}>{t('Сачувај проверу')}</button>
      <button type="button" onClick={cancel}>{t('Откажи')}</button></div>
  </form>;
}

function Bulk({ t,pupils,exam,cancel,submit }) {
  const [count,setCount] = useState(0);
  const [busy,setBusy] = useState(false);
  return <form className="panel stack" onChange={event=>setCount([...new FormData(event.currentTarget).values()].filter(Boolean).length)}
    onSubmit={async event=>{
      event.preventDefault();
      const entries = [...new FormData(event.currentTarget)].filter(([,value])=>value).map(([student,value])=>({ student,value:Number(value) }));
      setBusy(true);
      try { await submit(entries); }
      finally { setBusy(false); }
    }}>
    <h2>{t('Оцене са провере')} · {displayDate(exam.test_date)}</h2>
    <p>{t(exam.note)}</p>
    <div className="table-scroll"><table>
      <thead><tr><th scope="col">{t('Ученик')}</th><th scope="col">{t('Оцена')}</th></tr></thead>
      <tbody>{pupils.map(pupil=><tr key={pupil.id}>
        <th scope="row">{t(name(pupil))}</th>
        <td><input inputMode="numeric" pattern="[1-5]" maxLength={1} name={pupil.id} aria-label={t('Оцена')+' · '+t(name(pupil))}/></td>
      </tr>)}</tbody>
    </table></div>
    <p role="status">{t('Попуњено')} {count} / {pupils.length}</p>
    <div className="actions"><button className="primary" disabled={!count||busy}>{t('Сачувај оцене')}</button>
      <button type="button" onClick={cancel}>{t('Откажи')}</button></div>
  </form>;
}

export function Homework({ t,entry,cache,revision,write,outbox,onBack }) {
  const path = '/assignments/'+entry.id+'/homework';
  const resource = useResource('staff',path,{ cacheKey:cache(path),revision });
  const [busy,setBusy] = useState(false);
  const local = outbox.filter(op=>op.assignment===entry.id && op.status==='pending' && op.payload.type==='homework')
    .map(op=>({ id:op.id,given_on:op.payload.date,due_on:op.payload.due,body:op.payload.note,pending:true }));
  return <Screen t={t} title="Домаћи задаци" context={entry.label+' · '+entry.subject} onBack={onBack}>
    <form className="panel stack" onSubmit={async event=>{
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      setBusy(true);
      try {
        if (await write({ type:'homework',assignment:entry.id,date:data.get('date'),due:data.get('due')||undefined,note:data.get('note') })) form.reset();
      } finally { setBusy(false); }
    }}>
      <h2>{t('Задај домаћи')}</h2>
      <div className="form-row">
        <CalendarInput t={t} defaultValue={today()}/>
        <CalendarInput t={t} label="Рок" name="due" required={false}/>
      </div>
      <Note t={t} label="Задатак" required/>
      <div className="actions"><button className="primary" disabled={busy}>{t('Сачувај домаћи')}</button></div>
    </form>
    <section className="panel">
      <h2>{t('Задати домаћи')}</h2>
      <ResourceStatus t={t} resource={resource}/>
      {resource.data?.length===0 && !local.length && <p>{t('Још нема задатих домаћих.')}</p>}
      <ul className="m2-list">{[...local,...(resource.data??[])].map(row=><li key={row.id}><strong>{displayDate(row.given_on)}</strong>
        {row.pending && <small>{t('Чека слање')}</small>}
        <p>{t(row.body)}</p>{row.due_on && <small>{t('Рок')} {displayDate(row.due_on)}</small>}
      </li>)}</ul>
    </section>
  </Screen>;
}

export function ClassReport({ t,entry,cache,revision,onBack }) {
  const [term,setTerm] = useState(()=>today()<entry.term2_starts_on?'1':'2');
  const path = '/classes/'+entry.class_id+'/report?term='+term;
  const resource = useResource('staff',path,{ cacheKey:cache(path),revision });
  return <Screen t={t} title="Извештај о часовима" context={entry.label} onBack={onBack}>
    <div className="actions" role="group" aria-label={t('Полугодиште')}>
      <button aria-pressed={term==='1'} onClick={()=>setTerm('1')}>{t('Прво полугодиште')}</button>
      <button aria-pressed={term==='2'} onClick={()=>setTerm('2')}>{t('Друго полугодиште')}</button>
    </div>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data?.length===0 && <p className="panel">{t('Нема предмета у извештају.')}</p>}
    {!!resource.data?.length && <div className="panel table-scroll"><table>
      <thead><tr>{['Предмет','Наставник','Уписа','Часова'].map(title=><th key={title} scope="col">{t(title)}</th>)}</tr></thead>
      <tbody>{resource.data.map((row,index)=><tr key={index}><th scope="row">{t(row.subject)}{row.group_name && ' · '+t(row.group_name)}</th>
        <td>{t(name(row))}</td><td>{row.lessons}</td><td>{row.periods}</td></tr>)}</tbody>
    </table></div>}
  </Screen>;
}
