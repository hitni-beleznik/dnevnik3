'use client';
import { useId, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';

export const today = () => new Intl.DateTimeFormat('sv-SE',{ timeZone:'Europe/Belgrade' }).format(new Date());
export const displayDate = value => value ? value.slice(0,10).split('-').reverse().join('.') + '.' : '—';

const iso = date => date.toISOString().slice(0,10);
const monthStart = value => new Date(value.slice(0,7) + '-01T00:00:00Z');
const monthAt = (date, offset) => new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+offset,1));
const monthLabel = new Intl.DateTimeFormat('sr-Cyrl',{ month:'long',year:'numeric',timeZone:'UTC' });

export function DateField({ t,onDate }) {
  const [value,setValue] = useState(today);
  const [month,setMonth] = useState(() => monthStart(value));
  const [open,setOpen] = useState(false);
  const button = useRef(null);
  const id = useId();
  const label = t('Датум *');
  const firstDay = (month.getUTCDay()+6)%7;
  const days = monthAt(month,1);
  days.setUTCDate(0);

  function update(date) {
    setValue(date);
    onDate?.(date);
  }

  function close(date) {
    if (date) update(date);
    setOpen(false);
    button.current?.focus();
  }

  return <div className="date-field" lang="sr" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.stopPropagation(); close(); }
  }}>
    <span id={id}>{label}</span>
    <div className="date-mobile">
      <span aria-hidden="true">{displayDate(value)}<CalendarDays size={17}/></span>
      <input type="date" lang="sr" aria-labelledby={id} value={value}
        onChange={event => { if (event.target.value) update(event.target.value); }}/>
    </div>
    <input type="hidden" name="date" value={value}/>
    <button className="date-desktop" ref={button} type="button" aria-labelledby={id + ' ' + id + '-value'}
      aria-expanded={open} aria-controls={open ? id + '-calendar' : undefined}
      onClick={() => { setMonth(monthStart(value)); setOpen(!open); }}>
      <span id={id + '-value'}>{displayDate(value)}</span><CalendarDays size={17}/>
    </button>
    {open && <div className="calendar" role="group" id={id + '-calendar'} aria-labelledby={id + '-month'}>
      <div className="split">
        <button type="button" aria-label={t('Претходни месец')} onClick={() => setMonth(monthAt(month,-1))}><ChevronLeft size={16}/></button>
        <strong id={id + '-month'} aria-live="polite">{t(monthLabel.format(month))}</strong>
        <button type="button" aria-label={t('Следећи месец')} onClick={() => setMonth(monthAt(month,1))}><ChevronRight size={16}/></button>
      </div>
      <div className="calendar-days">
        {['По','Ут','Ср','Че','Пе','Су','Не'].map(day => <small key={day}>{t(day)}</small>)}
        {Array.from({ length:firstDay },(_,i) => <span key={'blank'+i}/>)}
        {Array.from({ length:days.getUTCDate() },(_,index) => {
          const key = iso(new Date(Date.UTC(month.getUTCFullYear(),month.getUTCMonth(),index+1)));
          return <button type="button" key={key} aria-label={displayDate(key)} aria-pressed={key===value}
            aria-current={key===today() ? 'date' : undefined} onClick={() => close(key)}>{index+1}</button>;
        })}
      </div>
      <button type="button" onClick={() => close(today())}>{t('Данас')}</button>
    </div>}
  </div>;
}
