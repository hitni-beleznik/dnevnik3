'use client';
import { createContext,useContext,useId,useCallback,useEffect,useState } from 'react';
import { api } from './client.mjs';
import { save,saved } from './local.mjs';
import { Back,displayDate } from './components.jsx';

export const termLabel = term => term === '1' ? 'Прво полугодиште' : 'Друго полугодиште';
export const withDays = (date,days) => new Date(Date.parse(date+'T12:00:00Z')+days*86400000).toISOString().slice(0,10);
export const mondayOf = date => withDays(date,-((new Date(date+'T12:00:00Z').getUTCDay()+6)%7));
export const behaviourLabels = ['Незадовољавајуће','Задовољавајуће','Добро','Врло добро','Примерно'];
export const absenceLabels = { unresolved:'Нерешено',justified:'Оправдано',unjustified:'Неоправдано' };
export const reasons = { medical:'Здравствени разлог',family:'Породични разлог',school_activity:'Школска активност',other:'Други разлог' };

export function useResource(plane,path,{ cacheKey,revision } = {}) {
  const [stamp,setStamp] = useState(0);
  const [result,setResult] = useState({ path:null,data:undefined,error:false });
  const reload = useCallback(()=>setStamp(value=>value+1),[]);
  useEffect(() => {
    if (!path) return;
    let active = true;
    if (cacheKey) saved(cacheKey).then(data => {
      if (active && data !== undefined) setResult(prior => prior.path === path && prior.data !== undefined
        ? prior : { path,data,error:false });
    }).catch(()=>{});
    api(plane,path).then(data => {
      if (active) setResult({ path,data,error:false });
      if (cacheKey) save(cacheKey,data).catch(()=>{});
    }).catch(()=> {
      if (active) setResult(prior => ({
        path,data:prior.path === path ? prior.data : undefined,error:true,
      }));
    });
    return () => { active = false; };
  },[plane,path,stamp,cacheKey,revision]);
  return { data:result.path === path ? result.data : undefined,error:result.path === path && result.error,reload };
}

export function Screen({ t,onBack,context,title,children,className }) {
  return <section className={['stack m2-screen',className].filter(Boolean).join(' ')}>
    <Back t={t} onClick={onBack}/>
    <div className="heading"><div>{context && <p className="context">{t(context)}</p>}<h1>{t(title)}</h1></div></div>
    {children}
  </section>;
}

export function ResourceStatus({ t,resource }) {
  if (resource.error) return <p className="notice" role="status">{t(resource.data === undefined
    ? 'Подаци тренутно нису доступни.' : 'Приказани су последњи преузети подаци.')} <button onClick={resource.reload}>{t('Освежи')}</button></p>;
  if (resource.data === undefined) return <p role="status">{t('Учитавање…')}</p>;
}

export const PublicDemoContext = createContext(false);

export function DemoTextNotice({t,id}) {
  const demo = useContext(PublicDemoContext);
  return demo&&<small id={id} className="muted">{t('Унети текст се у пробном дневнику замењује примером.')}</small>;
}

export function Note({ t,label = 'Напомена',name = 'note',required = false,defaultValue,maxLength = 2000 }) {
  const id=useId();
  const demo=useContext(PublicDemoContext);
  const field=<label>{t(label)}<textarea name={name} defaultValue={defaultValue} maxLength={maxLength} rows={3} required={required}
    aria-describedby={demo?id:undefined}/></label>;
  return demo?<div>{field}<DemoTextNotice t={t} id={id}/></div>:field;
}

export function CalendarInput({ t,label = 'Датум',name = 'date',value,onChange,defaultValue,required = true,min,max }) {
  return <label>{t(label)}<input type="date" name={name} value={value} onChange={onChange}
    defaultValue={defaultValue} min={min} max={max} required={required}/></label>;
}

export function QuietHours({ t,plane }) {
  const resource = useResource(plane,'/me/preferences');
  const [status,setStatus] = useState('');
  const [busy,setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      await api(plane,'/me/quiet-hours',{ method:'POST',body:{ start:form.get('start')||null,end:form.get('end')||null } });
      setStatus('Тихи сати су сачувани.');
    } catch { setStatus('Унесите два различита времена или оставите оба празна.'); }
    finally { setBusy(false); }
  }
  return <section className="panel stack">
    <h2>{t('Тихи сати')}</h2>
    <p>{t('Обавештења сачекају крај тихих сати. Време је по Београду.')}</p>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data && <form className="stack" onSubmit={submit}>
      <div className="form-row">
        <label>{t('Од')}<input type="time" name="start" defaultValue={resource.data.start ?? ''}/></label>
        <label>{t('До')}<input type="time" name="end" defaultValue={resource.data.end ?? ''}/></label>
      </div>
      <div className="actions"><button disabled={busy}>{t('Сачувај тихе сате')}</button></div>
    </form>}
    {status && <p role="status">{t(status)}</p>}
  </section>;
}

export function Messages({ t,plane,student,onBack }) {
  const contacts = useResource(plane,'/students/'+student+'/messages');
  const [selected,setSelected] = useState(null);
  const thread = contacts.data?.threads.find(item=>item.id===selected?.id) ?? selected;
  const conversation = useResource(plane,thread ? '/message-threads/'+thread.id : null);
  const [status,setStatus] = useState('');
  const [busy,setBusy] = useState(false);
  useEffect(() => {
    if (!selected) return;
    const interval = setInterval(conversation.reload,5000);
    return () => clearInterval(interval);
  },[selected,conversation.reload]);
  async function select(contact) {
    const thread = contacts.data.threads.find(item=>item.recipient===contact.recipient && item.school_id===contact.school_id);
    setStatus('');
    setBusy(true);
    try {
      const row = thread ?? await api(plane,'/message-threads',{ method:'POST',body:{
        student,school:contact.school_id,recipient:contact.recipient,
      } });
      setSelected({...row,recipient:contact.recipient,school_id:contact.school_id});
      if (!thread) contacts.reload();
    } catch { setStatus('Разговор тренутно није доступан.'); }
    finally { setBusy(false); }
  }
  async function send(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const text = new FormData(form).get('text');
    setBusy(true);
    try {
      if (!navigator.onLine) throw new Error('offline');
      await api(plane,'/messages',{ method:'POST',body:{ thread:selected.id,text } });
      form.reset();
      conversation.reload();
      setStatus('Порука је послата.');
    } catch { setStatus('Порука није послата. Покушајте поново.'); }
    finally { setBusy(false); }
  }
  const available = contacts.data?.contacts ?? [];
  return <Screen t={t} title="Поруке" onBack={onBack}>
    <ResourceStatus t={t} resource={contacts}/>
    <section className="panel stack">
      <h2>{t('Разговори')}</h2>
      {!available.length && contacts.data && <p>{t('За овог ученика нема доступних саговорника.')}</p>}
      <div className="actions">{available.map(contact=><button type="button" disabled={busy} key={contact.school_id+contact.recipient}
        aria-pressed={thread?.recipient===contact.recipient && thread?.school_id===contact.school_id}
        onClick={()=>select(contact)}>{t(contact.display_name)}</button>)}</div>
    </section>
    {selected && <section className="panel stack">
      <ResourceStatus t={t} resource={conversation}/>
      {conversation.data && !conversation.data.length && <p>{t('Још нема порука. Започните разговор.')}</p>}
      <ul className="m2-list">{conversation.data?.map(item=><li key={item.id}>
        <strong>{t(item.own ? 'Ви' : 'Саговорник')}</strong> · {displayDate(item.created_at)}<p className="m2-text">{t(item.body)}</p>
      </li>)}</ul>
      {thread?.closed_at ? <p>{t('Разговор је затворен.')}</p> : <form className="stack" key={selected.id} onSubmit={send}>
        <Note t={t} label="Порука" name="text" maxLength={10000} required/>
        <div className="actions"><button className="primary" disabled={busy}>{t('Пошаљи поруку')}</button></div>
      </form>}
    </section>}
    {status && <p role="status" className="notice">{t(status)}</p>}
  </Screen>;
}
