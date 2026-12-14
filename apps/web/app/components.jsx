'use client';
import { DemoTextNotice } from './m2-shared.jsx';
import { useEffect,useId,useRef,useState } from 'react';
import { ArrowLeft,BookOpen,CalendarDays,Check,ChevronRight,ClipboardList,CloudOff,Plus,Users } from 'lucide-react';
import * as Tabs from '@radix-ui/react-tabs';

export const name = pupil => pupil.first_name + ' ' + pupil.last_name;
import { MinimumWarning } from './m2-minimum.jsx';
import { useResource } from './m2-shared.jsx';
import { DateField, displayDate, today } from './date-field.jsx';
export { displayDate };
const statuses = { unresolved:'Нерешено',justified:'Оправдано',unjustified:'Неоправдано' };
const kinds = { oral:'Усмено',written:'Писмено',test:'Тест',homework:'Домаћи',activity:'Активност',other:'Остало' };

export function Back({ t,onClick }) {
  return <button type="button" className="back" onClick={onClick}><ArrowLeft size={17}/>{t('Назад')}</button>;
}

export function Overview({ t,assignments,rosters,admin,office,oversight,onSelect,onStaffView }) {
  return <>
    <div className="heading"><div><p className="context"><CalendarDays size={16}/> {displayDate(today())}</p>
      <h1>{t('Моја одељења')}</h1></div></div>
    {!assignments.length && <div className="panel">{t(office?'Послови школе су у одељку Управа школе.':'Још немате одељења. Координатор школе вас додаје.')}</div>}
    <div className="actions">
      {oversight?.regions.length>0&&<button onClick={()=>onStaffView('region')}>{t('Преглед школске управе')}</button>}
      {oversight?.ministry&&<button onClick={()=>onStaffView('national')}>{t('Преглед Министарства')}</button>}
      {office&&<button onClick={()=>onStaffView('office')}>{t('Управа школе')}</button>}
      {assignments.length>0&&<button onClick={()=>onStaffView('consultations')}>{t('Термини за разговор')}</button>}
      <button onClick={()=>onStaffView('discipline')}>{t('Дисциплински поступци')}</button>
      <button onClick={()=>onStaffView('changes')}>{t('Захтеви за измену')}</button>
      {admin && <button onClick={()=>onStaffView('council-admin')}>{t('Управљање полугодиштима')}</button>}
    </div>
    <div className="assignment-grid">{assignments.map(entry => <section key={entry.id} className="panel class-card">
      <div className="class-top"><div className="icon-tile"><BookOpen size={22}/></div>
      {entry.class_teacher && <span className="badge accent">{t('Разредни старешина')}</span>}</div>
      <h2>{entry.label}</h2><p>{t(entry.subject)}{entry.group_name && ' · '+t(entry.group_name)}</p>
      <MinimumWarning t={t} entry={entry} pupils={rosters.find(row=>row.assignment===entry.id)?.pupils??[]}/>
      <div className="actions">
        <button className="primary" onClick={() => onSelect(entry,'lesson')}><Plus size={17}/>{t('Упиши час')}</button>
        <button onClick={() => onSelect(entry,'roster')}><Users size={17}/>{t('Именик')}</button>
        <button onClick={() => onSelect(entry,'log')}><BookOpen size={17}/>{t('Дневник')}</button>
      </div>
      <details className="class-more"><summary>{t('Одељење и предмет')}</summary>
        <div className="actions">
          <button onClick={()=>onSelect(entry,'tests')}>{t('Писмени задаци')}</button>
          <button onClick={()=>onSelect(entry,'homework')}>{t('Домаћи задаци')}</button>
          <button onClick={()=>onSelect(entry,'report')}>{t('Извештај о часовима')}</button>
          <button onClick={()=>onSelect(entry,'term')}>{t('Предлози закључних оцена')}</button>
          {entry.class_teacher && <>
            <button onClick={()=>onSelect(entry,'absences')}>{t('Правдање изостанака')}</button>
            <button onClick={()=>onSelect(entry,'class-office')}>{t('Записници и кретање ученика')}</button>
            <button onClick={()=>onSelect(entry,'council')}>{t('Одељењско веће')}</button>
            <button onClick={()=>onSelect(entry,'discipline')}>{t('Поступци у одељењу')}</button>
          </>}
        </div>
      </details>
    </section>)}</div>
  </>;
}

export function Lesson({ t,pupils,entry,onSave,onBack,onMonitorSave }) {
  const [absences,setAbsences] = useState([]);
  const [focused,setFocused] = useState(0);
  const [period,setPeriod] = useState(1);
  const [block,setBlock] = useState(false);
  const [busy,setBusy] = useState(false);
  const [topic,setTopic] = useState('');
  const [date,setDate] = useState(today);
  const [overridden,setOverridden] = useState(null);
  const [monitorStatus,setMonitorStatus]=useState('');
  const previous=useResource('staff',date?'/class-office/previous/'+entry.id+'?date='+date:null);
  const alphabetical = [...pupils].sort((a,b)=>(a.last_name+' '+a.first_name).localeCompare(b.last_name+' '+b.first_name,'sr'));
  const schoolWeek = day => Math.floor((Date.parse(day)+3*86400000)/(7*86400000));
  const firstMonitor = alphabetical.length ? (2*Math.max(0,schoolWeek(date)-schoolWeek(entry.starts_on??date))) % alphabetical.length : 0;
  const monitors = overridden ?? entry.monitor_override ?? alphabetical.slice(firstMonitor).concat(alphabetical.slice(0,firstMonitor)).slice(0,2).map(pupil=>pupil.id);
  async function submit(event) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    try { await onSave({ type:'lesson',assignment:entry.id,date:data.get('date'),period,block,topic,absences,monitors:monitors.filter(id=>pupils.some(pupil=>pupil.id===id)),shift:data.get('shift')??undefined }); }
    finally { setBusy(false); }
  }
  function toggle(id) {
    setAbsences(prior => prior.includes(id) ? prior.filter(key => key !== id) : [...prior,id]);
  }
  return <form onSubmit={submit} className="stack" onKeyDown={event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.currentTarget.requestSubmit(); }
  }}>
    <Back t={t} onClick={onBack}/>
    <div className="heading"><div><p className="context">{entry.label} · {t(entry.subject)}{entry.group_name && ' · '+t(entry.group_name)}</p><h1>{t('Нови час')}</h1></div></div>
    <div className="panel stack">
      <div className="form-row">
        <DateField t={t} onDate={value=>{ setDate(value);setOverridden(null); }}/>
        <label>{t('Час *')}<input type="number" min="0" max={block ? '11':'12'} name="period" required value={period}
          onChange={event => setPeriod(event.currentTarget.value === '' ? '' : Number(event.currentTarget.value))}/></label>
        {entry.shift==null && <label>{t('Смена *')}<select name="shift" required>
          <option value="morning">{t('Пре подне')}</option><option value="afternoon">{t('После подне')}</option>
        </select></label>}
        <label className="check"><input type="checkbox" checked={block} onChange={event => setBlock(event.target.checked)}/>{t('Блок час')}</label>
      </div>
      <label>{t('Наставна јединица *')}<textarea required maxLength={300} rows={3}
        value={topic} onChange={event => setTopic(event.target.value)} />
        <small className="counter">{topic.length}/300</small></label>
      {previous.data?.topic && <details><summary>{t('Претходни час')}</summary><p>{t(previous.data.topic)}</p>
        <button type="button" onClick={()=>setTopic(previous.data.topic)}>{t('Употреби претходну наставну јединицу')}</button>
      </details>}
      {!!pupils.length && <details>
        <summary>{t('Редари')} · {monitors.filter(id=>pupils.some(pupil=>pupil.id===id)).map(id=>t(name(pupils.find(pupil=>pupil.id===id)))).join(', ') || '—'}</summary>
        <div className="form-row">{[0,1].map(index=><label key={index}>{t(index===0?'Први редар':'Други редар')}
          <select value={monitors[index]??''} onChange={event=>{
            const next = [...monitors];
            next[index] = event.target.value;
            setOverridden(next);
          }}>
            <option value="">{t('Без редара')}</option>
            {alphabetical.map(pupil=><option disabled={pupil.id===monitors[1-index]} key={pupil.id} value={pupil.id}>{t(name(pupil))}</option>)}
          </select></label>)}</div>
        {entry.class_teacher&&onMonitorSave&&<button type="button" disabled={busy} onClick={async ()=>{
          setBusy(true);
          try {
            await onMonitorSave(monitors.filter(id=>pupils.some(pupil=>pupil.id===id)));
            setMonitorStatus('Редари су сачувани за одељење.');
          } catch {setMonitorStatus('Промена није сачувана. Покушајте поново.');}
          finally {setBusy(false);}
        }}>{t('Сачувај редаре за одељење')}</button>}
        {monitorStatus&&<p role="status">{t(monitorStatus)}</p>}
      </details>}
    </div>
    <section className="panel">
      <div className="split"><div><h2>{t('Изостанци')}</h2><p className="muted" aria-live="polite">
        {t('Одсутно')}: {absences.length} / {pupils.length}</p></div>
        <button type="button" onClick={() => setAbsences([])}>{t('Сви присутни')}</button>
      </div>
      <div className="pupils" role="group" aria-label={t('Изостанци')} onKeyDown={event => {
        if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) return;
        const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
        const current = buttons.indexOf(event.target);
        if (current < 0) return;
        const columns = getComputedStyle(event.currentTarget).gridTemplateColumns.split(' ').length;
        const offset = { ArrowLeft:-1,ArrowRight:1,ArrowUp:-columns,ArrowDown:columns }[event.key];
        event.preventDefault();
        if (event.key === 'ArrowLeft' && current % columns === 0) return;
        if (event.key === 'ArrowRight' && current % columns === columns-1) return;
        buttons[current+offset]?.focus();
      }}>{pupils.map((pupil,index) => {
        const absent = absences.includes(pupil.id);
        return <button type="button" role="checkbox" aria-checked={absent} className={absent?'absent':''}
          tabIndex={index===focused ? 0 : -1} onFocus={() => setFocused(index)}
          onClick={() => toggle(pupil.id)} key={pupil.id}>
          <span className="roll">{pupil.roll_no}</span><span>{t(name(pupil))}
          {absent && <small>{t('Одсутан/на')}</small>}</span>{absent && <Check size={16}/>}
        </button>;
      })}</div>
    </section>
    <div className="actions"><button type="submit" className="primary" disabled={busy || !topic.trim()}>{t('Сачувај час')}</button></div>
  </form>;
}

export function Roster({ t,pupils,entry,onStudent,onBack }) {
  const [search,setSearch] = useState('');
  const [sort,setSort] = useState('roll');
  const filtered = pupils.filter(person =>
    t(name(person)).toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  if (sort === 'name') filtered.sort((a,b) => t(a.last_name).localeCompare(t(b.last_name),'sr'));
  return <>
    <Back t={t} onClick={onBack}/>
    <div className="heading"><div><p className="context">{entry.label} · {t(entry.subject)}</p><h1>{t('Именик')}</h1></div></div>
    <section className="panel">
      <div className="form-row">
        <label>{t('Претрага ученика')}<input value={search} onChange={event=>setSearch(event.target.value)} /></label>
        <label>{t('Сортирај по')}<select value={sort} onChange={event=>setSort(event.target.value)}>
          <option value="roll">{t('Редном броју')}</option><option value="name">{t('Презимену')}</option>
        </select></label>
      </div>
      {!filtered.length ? <p>{t('Нема резултата.')}</p> : <div className="table-scroll"><table>
        <thead><tr><th scope="col">#</th><th scope="col">{t('Ученик')}</th><th scope="col">{t('Просек')}</th>
          <th scope="col">{t('Оцене')}</th><th scope="col">{t('Нерешени изостанци')}</th><th scope="col">{t('Последња оцена')}</th></tr></thead>
        <tbody>{filtered.map(person => <tr key={person.id}><td>{person.roll_no}</td>
          <td><button className="plain table-person" onClick={()=>onStudent(person)}>{t(name(person))}<ChevronRight size={15}/></button></td>
          <td>{person.average ?? '—'}</td><td>{person.grade_count ?? 0}</td><td>{person.unresolved}</td>
          <td>{displayDate(person.last_grade)}</td></tr>)}</tbody>
      </table></div>}
    </section>
  </>;
}

export function GradeTimeline({ t,grades }) {
  if (!grades.length) return <p className="muted">{t('Нема уписаних оцена.')}</p>;
  const subjects = [...new Set(grades.map(grade => grade.subject || grade.subject_name || 'Предмет'))];
  const months = [9,10,11,12,1,2,3,4,5,6,7,8];
  const monthLabels = ['IX','X','XI','XII','I','II','III','IV','V','VI','VII','VIII'];
  const chip = grade => <abbr key={grade.id} className={'grade grade-' + grade.value + (grades.some(row=>row.corrects_grade_id===grade.id)?' superseded-mark':'')}
    title={t(kinds[grade.kind] || 'Оцена') + ', ' + displayDate(grade.graded_on)}
    aria-label={t('Оцена') + ' ' + (grade.value ?? t(grade.descriptive)) + ', ' + t(kinds[grade.kind] || 'Оцена') + ', ' + displayDate(grade.graded_on)}>{grade.value ?? t(grade.descriptive)}{grade.pending && ' *'}</abbr>;
  return <>
    <div className="table-scroll grade-grid"><table aria-label={t('Оцене по месецима')}>
      <thead><tr><th scope="col">{t('Предмет')}</th>{monthLabels.map(month => <th scope="col" key={month}>{month}</th>)}</tr></thead>
      <tbody>{subjects.map(subject => <tr key={subject}><th scope="row">{t(subject)}</th>
        {months.map(month => <td key={month}>{grades.filter(grade =>
          (grade.subject || grade.subject_name || 'Предмет') === subject && Number(grade.graded_on.slice(5,7)) === month).map(chip)}</td>)}</tr>)}</tbody>
    </table></div>
    <ul className="timeline">{grades.map(grade => <li key={grade.id}>{chip(grade)}
      <div><strong>{t(grade.subject || grade.subject_name || 'Оцена')}</strong>
        <small>{t(kinds[grade.kind] || 'Оцена')} · {displayDate(grade.graded_on)}</small></div>
    </li>)}</ul>
  </>;
}

export function AbsenceList({ t,absences }) {
  return absences.length ? <ul className="timeline always">{absences.map(absence => <li key={absence.id}>
    <CalendarDays size={20}/><div><strong>{displayDate(absence.lesson_date)}</strong>
      <small>{absence.period_no}. {t('час')}</small></div>
    <span className={'badge ' + (absence.status==='justified'?'good':absence.status==='unjustified'?'bad':'warn')}>
      {t(statuses[absence.status])}</span>
  </li>)}</ul> : <p className="muted">{t('Нема уписаних изостанака.')}</p>;
}

export function GradeDialog({ t,entry,student,onSave,open,onOpenChange }) {
  const [value,setValue] = useState(0);
  const [busy,setBusy] = useState(false);
  const dialog = useRef(null);
  const trigger = useRef(null);
  const label = useId();
  useEffect(() => {
    const element = dialog.current;
    if (open && !element.open) {
      setValue(0);
      element.showModal();
    } else if (!open && element.open) {
      element.close();
      trigger.current?.focus();
    }
  },[open]);

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      if (await onSave({ type:'grade',assignment:entry.id,student:student.id,date:form.get('date'),kind:form.get('kind'),
        value,note:form.get('note') || undefined })) onOpenChange(false);
    } finally { setBusy(false); }
  }
  return <>
    <button className="primary" type="button" ref={trigger} onClick={()=>onOpenChange(true)}>
      <Plus size={18}/>{t('Додај оцену')}</button>
    <dialog className="dialog" ref={dialog} aria-labelledby={label} aria-describedby={label+'-details'}
      onCancel={event => { event.preventDefault(); if (!busy) onOpenChange(false); }}
      onClick={event => {
        if (busy || event.target !== event.currentTarget) return;
        const { left,right,top,bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onOpenChange(false);
      }}>
      <h2 id={label}>{t('Нова оцена')}</h2>
      <p id={label+'-details'}>{t(name(student))} · {t(entry.subject)}</p>
      {open && <form className="stack" onSubmit={submit} onKeyDown={event => {
        if (/^[1-5]$/.test(event.key) && event.target.type === 'radio') setValue(Number(event.key));
      }}>
        <fieldset><legend>{t('Оцена *')}</legend><div className="picker">
          {[1,2,3,4,5].map(number => <label key={number} className={'pick grade-' + number}>
            <input type="radio" name="value" value={number} checked={value===number} required onChange={()=>setValue(number)} />
            <span>{number}</span></label>)}
        </div></fieldset>
        <div className="form-row"><label>{t('Врста *')}<select name="kind">{Object.entries(kinds).map(([key,label]) =>
          <option key={key} value={key}>{t(label)}</option>)}</select></label>
          <DateField t={t}/></div>
        <label>{t('Напомена')}<textarea name="note" maxLength={300}/></label>
        <DemoTextNotice t={t}/>
        <div className="actions"><button type="submit" className="primary" disabled={busy || !value}>{t('Сачувај оцену')}</button>
          <button type="button" disabled={busy} onClick={()=>onOpenChange(false)}>{t('Откажи')}</button></div>
      </form>}
    </dialog>
  </>;
}

export function RecordsTabs({ t, grades, absences, studentData }) {
  return <Tabs.Root defaultValue="grades" className="panel records">
    <Tabs.List className="tabs" aria-label={t('Евиденција ученика')}>
      <Tabs.Trigger value="grades"><ClipboardList size={17}/>{t('Оцене')}</Tabs.Trigger>
      {studentData&&<Tabs.Trigger value="data"><Users size={17}/>{t('Подаци')}</Tabs.Trigger>}
      <Tabs.Trigger value="absences"><CalendarDays size={17}/>{t('Изостанци')}</Tabs.Trigger>
    </Tabs.List>
    <Tabs.Content value="grades"><GradeTimeline t={t} grades={grades}/></Tabs.Content>
    {studentData&&<Tabs.Content value="data">{studentData}</Tabs.Content>}
    <Tabs.Content value="absences"><AbsenceList t={t} absences={absences}/></Tabs.Content>
  </Tabs.Root>;
}

export function OfflineNotice({ t, serverDown }) {
  return <div className="notice" role="status"><CloudOff size={20}/>
    <span>{t(serverDown ? 'Сервер тренутно не ради. Ви можете да наставите, све се чува на уређају. Стање: status.dnevnik3.rs' : 'Нема везе. Можете да наставите са радом.')}</span></div>;
}
