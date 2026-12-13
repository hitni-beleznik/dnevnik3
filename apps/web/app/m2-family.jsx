'use client';
import { useState } from 'react';
import { displayDate } from './components.jsx';
import { behaviourLabels,ResourceStatus,Screen,termLabel,useResource } from './m2-shared.jsx';

export function FamilyRecords({ t,student,onBack }) {
  const resource = useResource('parent','/children/'+student+'/schoolwork');
  const data = resource.data;
  const [weekday,setWeekday] = useState(1);
  const days = ['Понедељак','Уторак','Среда','Четвртак','Петак','Субота','Недеља'];
  return <Screen t={t} title="Школске обавезе и закључне оцене" onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {data && <>
      {data.revising?.map(term=><p className="notice" role="status" key={term}>
        {t(termLabel(term))} · {t('Закључне оцене се преиспитују.')}
      </p>)}
      <div className="parent-grid">
        <section className="panel stack">
          <h2>{t('Закључне оцене')}</h2>
          {!data.finals.length && !data.finalHistory?.length && <p>{t('Још нема закључних оцена.')}</p>}
          <ul className="m2-list">{data.finals.map(row=><li key={row.id}><strong>{t(row.subject)}</strong>
            <p>{row.final_value??t(row.final_descriptive)} · {t(termLabel(row.term))}</p>
            {data.finalHistory?.filter(item=>item.exam&&item.class_id===row.class_id&&item.subject_id===row.subject_id&&item.term===row.term)
              .map(item=><p key={item.class_id+item.subject_id}>{t('Оцена са испита')} · {t('Одлука већа')}: {t(item.council_value)}</p>)}
          </li>)}
          {data.finalHistory?.filter(row=>!row.exam).map(row=><li key={row.class_id+row.subject_id+row.term}>
            <strong>{t(row.subject)}</strong><p>{t(row.council_value)} · {t(termLabel(row.term))}</p>
          </li>)}</ul>
        </section>
        <section className="panel stack">
          <h2>{t('Владање')}</h2>
          {!data.behaviour.length && <p>{t('Још нема закључне оцене из владања.')}</p>}
          <ul className="m2-list">{data.behaviour.map(row=><li key={row.term}><strong>{t(termLabel(row.term))}</strong>
            <p>{row.value!=null ? row.value+' · '+t(behaviourLabels[row.value-1]) : t(row.descriptive)}</p>
          </li>)}</ul>
        </section>
      </div>
      <div className="parent-grid">{[['test','Заказане провере','Нема заказаних провера.'],['homework','Домаћи задаци','Нема задатих домаћих.']].map(([type,title,empty])=>{
        const rows = data.work.filter(row=>row.type===type);
        return <section className="panel stack" key={type}>
          <h2>{t(title)}</h2>
          {!rows.length && <p>{t(empty)}</p>}
          <ul className="m2-list">{rows.map(row=><li key={row.id}>
            <strong>{t(row.subject)}</strong> · {displayDate(row.date)}
            <p>{t(row.note)}</p>{row.due_on&&<small>{t('Рок')} {displayDate(row.due_on)}</small>}
          </li>)}</ul>
        </section>;
      })}</div>
      {!!data.consultations?.length&&<section className="panel stack">
        <h2>{t('Термини за разговор')}</h2>
        <ul className="m2-list">{data.consultations.map(row=><li key={row.first_name+row.last_name+row.availability}>
          {t(row.first_name+' '+row.last_name)} · {t(row.availability)}</li>)}</ul>
      </section>}
      <section className="panel stack">
        <h2>{t('Распоред часова')}</h2>
        <div className="actions" role="group" aria-label={t('Дани у распореду')}>
          {days.map((label,index)=><button type="button" key={label} aria-pressed={weekday===index+1}
            onClick={()=>setWeekday(index+1)}>{t(label)}</button>)}
        </div>
        {!data.timetable.some(row=>row.weekday===weekday) && <p>{t('Нема часова у распореду за овај дан.')}</p>}
        <ul className="m2-list">{data.timetable.filter(row=>row.weekday===weekday).map(row=><li key={row.id}>
          {row.period_no}. {t('час')} · <strong>{t(row.subject)}</strong>
          {row.shift&&<p>{t(row.shift==='morning'?'Пре подне':'После подне')}</p>}
        </li>)}</ul>
      </section>
    </>}
  </Screen>;
}
