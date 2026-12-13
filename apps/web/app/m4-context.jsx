'use client';
import { useState } from 'react';
import { Select } from './m3-office.jsx';

export function SchoolContext({t,context,schools,years,classes,subjects,onChange}) {
  const [open,setOpen]=useState(false);
  if (!schools.length) return <span className="school">{t('Школски регистар')}</span>;
  const selected=schools.find(row=>row.id===context.school);
  return <div className="school-context">
    <button className="plain context-button" aria-expanded={open} title={t(selected?.name??'Школа')} aria-label={t('Школа, година и одељење')}
      onClick={()=>setOpen(!open)}><span>{t(selected?.name??'Школа')}</span></button>
    {open&&<div className="panel stack context-options">
      <strong className="context-school-name">{t(selected?.name??'Школа')}</strong>
      <Select t={t} name="school-context" label="Школа" items={schools.map(row=>[row.id,row.name])}
        value={context.school??''} onChange={event=>{context.setSchool(event.target.value);onChange();}} wrap/>
      <Select t={t} name="year-context" label="Школска година" items={years.map(row=>[row.id,row.label])}
        value={context.year??''} onChange={event=>{context.setYear(event.target.value);onChange();}} wrap/>
      {classes.length>0&&<Select t={t} name="class-context" label="Одељење" items={classes.map(row=>[row.id,row.label])}
        optional value={context.classId??''} onChange={event=>{context.setClass(event.target.value);onChange();}} wrap/>}
      {subjects.length>1&&<Select t={t} name="subject-context" label="Предмет" items={subjects.map(row=>[row.id,row.label])}
        optional value={context.subject??''} onChange={event=>{context.setSubject(event.target.value);onChange();}} wrap/>}
      <button onClick={()=>setOpen(false)}>{t('Затвори избор')}</button>
    </div>}
  </div>;
}
