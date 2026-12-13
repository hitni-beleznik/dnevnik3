'use client';
import { useCallback,useEffect,useRef,useState } from 'react';
import { Bell,BookOpen,Check,CloudOff,KeyRound,LogOut,RefreshCw,Shield,Smartphone } from 'lucide-react';
import { translate } from '../../../packages/domain/serbian.mjs';
import { api,login,subscribeToPush,sync } from './client.mjs';
import { db,operations,queue,save,saved } from './local.mjs';
import { AbsenceList,Back,displayDate,GradeDialog,GradeTimeline,Lesson,name,OfflineNotice,Overview,RecordsTabs,Roster } from './components.jsx';

const identity = text => text;
const messages = {
  offline_grant_expired:'Истекла је дозвола за рад без интернета. Пријавите се кад се веза врати.',
  session_required:'Пријава је истекла. Пријавите се поново да бисте послали сачуване уносе.',
  session_or_invite_invalid:'Веза за пријаву је истекла или је већ искоришћена.',
  sign_in_failed:'Пријава није успела. Проверите приступни кључ или везу за подешавање.',
  rate_limited:'Сачекајте минут пре новог покушаја.',
  push_endpoint_unavailable:'Овај прегледач тренутно не може да прима обавештења.',
};

function useText() {
  const [latin,setLatin] = useState(false);
  useEffect(() => { setLatin(localStorage.getItem('dnevnik-script') === 'latin'); },[]);
  useEffect(() => {
    document.documentElement.lang = latin ? 'sr-Latn' : 'sr';
    document.querySelector('#demo-ribbon').textContent = latin ? 'DEMO · Izmišljeni podaci' : 'DEMO · Измишљени подаци';
  },[latin]);
  return [latin ? translate : identity,latin,() => setLatin(previous => {
    localStorage.setItem('dnevnik-script',previous ? 'cyrillic' : 'latin');
    return !previous;
  })];
}

export default function Register() {
  const [t,latin,toggleScript] = useText();
  const [plane,setPlane] = useState('staff');
  const [origins,setOrigins] = useState({});
  const [link,setLink] = useState('');
  const [ready,setReady] = useState(false);
  const [account,setAccount] = useState();
  const [snapshot,setSnapshot] = useState();
  const [view,setView] = useState('home');
  const [selected,setSelected] = useState();
  const [student,setStudent] = useState();
  const [card,setCard] = useState();
  const [offline,setOffline] = useState(false);
  const [outbox,setOutbox] = useState([]);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  const [savedLesson,setSavedLesson] = useState('');
  const syncFlight = useRef(false);
  const assignment = snapshot?.assignments.find(entry => entry.id === selected);
  const pupils = snapshot?.rosters.find(entry => entry.assignment === selected)?.pupils ?? [];
  const waiting = outbox.filter(op => op.status === 'pending').length;
  const conflicts = outbox.filter(op => op.status === 'conflict' || op.status === 'rejected').length;

  useEffect(() => {
    let active = true;
    const url = new URL(location.href);
    const current = url.searchParams.get('plane') === 'parent' ? 'parent' : 'staff';
    function readLink() {
      const fragment = new URLSearchParams(location.hash.slice(1));
      const key = fragment.get(current === 'staff' ? 'setup' : 'invite');
      if (key) history.replaceState(null,'',location.pathname+location.search);
      return key;
    }
    let key = readLink();
    function onFragment() {
      const incoming = readLink();
      if (incoming) {
        key = incoming;
        setAccount(undefined);
        setLink(incoming);
        setMessage('');
        setReady(true);
      } else if (location.hash==='#security') {
        setView('security');
      }
    }
    window.addEventListener('hashchange',onFragment);
    if (location.hash==='#security') setView('security');
    fetch('/plane-config.json').then(response => response.json()).then(config => {
      if (active) setOrigins(config);
    }).catch(() => {});
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    async function boot() {
      setPlane(current);
      setLink(key ?? '');
      setOffline(!navigator.onLine);
      if (!key) {
        const previous = await saved('account:' + current);
        if (!active || key) return;
        setAccount(previous);
        if (previous && current === 'staff') {
          setSnapshot(await saved('snapshot:' + previous.user));
          setOutbox(await operations(previous.device));
        }
      }
      if (active) setReady(true);
    }
    boot().catch(() => {
      if (active) { setReady(true); setMessage('Складиште на уређају није доступно.'); }
    });
    return () => {
      active = false;
      window.removeEventListener('hashchange',onFragment);
    };
  },[]);

  const refresh = useCallback(async () => {
    if (!account || plane !== 'staff' || syncFlight.current) return;
    if (!navigator.onLine) { setOffline(true); return; }
    syncFlight.current = true;
    try {
      setSnapshot(await sync(account));
      setOffline(false);
    } catch (error) {
      setOffline(error.status !== 401 && error.status !== 403 && error.status !== 409);
      if (error.message === 'invalid_signature') {
        setMessage('Потпис уноса није прихваћен. Уноси су и даље сачувани на уређају.');
      } else if (error.status === 401) {
        setAccount(undefined);
        await db.state.delete('account:staff');
        setMessage(messages.session_required);
      } else if (error.status === 409) {
        setMessage('Редослед уноса не одговара серверу. Проверите стање синхронизације.');
      }
    } finally {
      setOutbox(await operations(account.device));
      syncFlight.current = false;
    }
  },[account,plane]);

  useEffect(() => {
    const unavailable = () => setOffline(true);
    window.addEventListener('offline',unavailable);
    window.addEventListener('online',refresh);
    const retry = setInterval(refresh,3500);
    refresh();
    return () => {
      window.removeEventListener('offline',unavailable);
      window.removeEventListener('online',refresh);
      clearInterval(retry);
    };
  },[refresh]);

  async function signIn() {
    setBusy(true);
    setMessage('');
    try {
      const current = await login(plane,plane === 'staff' && link ? link : undefined,plane === 'parent' && link ? link : undefined);
      setLink('');
      setView(location.hash==='#security'?'security':'home');
      if (plane === 'staff') {
        setSnapshot(await saved('snapshot:' + current.user));
        setOutbox(await operations(current.device));
      }
      setAccount(current);
    } catch (error) {
      setMessage(messages[error.message] || 'Пријава није довршена. Покушајте поново.');
    } finally { setBusy(false); }
  }

  async function write(payload) {
    setMessage('');
    try {
      const id = await queue(account,assignment,payload);
      setOutbox(await operations(account.device));
      refresh();
      return id;
    } catch (error) {
      setMessage(messages[error.message] || 'Унос није сачуван. Покушајте поново.');
      return false;
    }
  }

  async function selectStudent(person) {
    setStudent(person);
    setCard(await saved('card:' + account.user + ':' + person.id));
    setView('student');
    try {
      const detail = await api(plane,'/students/' + person.id + '/card');
      setCard(detail);
      await save('card:' + account.user + ':' + person.id,detail);
    } catch {
      // The cached card remains available during an outage.
    }
  }

  async function logout() {
    try {
      await api(plane,'/me/sessions',{ method:'DELETE',body:{ mode:'self' } });
      await db.state.delete('account:' + plane);
      setAccount(undefined);
      setMessage('');
      setView('home');
    } catch { setMessage('Одјава није успела. Покушајте када се веза врати.'); }
  }

  const lessonStatus = outbox.find(op=>op.id===savedLesson)?.status;
  const notice = message || (view==='home' && lessonStatus==='applied' ? 'Час је уписан.' :
    view==='home' && lessonStatus==='pending' ? 'Сачувано на уређају. Послаће се чим се врати мрежа.' : '');
  const pendingStudentGrades = student && outbox.filter(op => op.payload.type === 'grade' && op.payload.student === student.id && op.assignment === assignment?.id
    && op.status !== 'conflict' && op.status !== 'rejected' && !card?.grades.some(grade => grade.id === op.id))
    .map(op => ({ id:op.id,value:op.payload.value,kind:op.payload.kind,graded_on:op.payload.date,
      subject:assignment?.subject,pending:op.status === 'pending' }));

  return <>
    <header className="top"><div className="top-inner">
      <button className="brand plain" onClick={()=>setView('home')}><img src="/mark.svg" alt="" width="34" height="34"/>
        <span>{t('Разредник')}</span></button>
      {account && plane==='staff' && <span className="school">{t(snapshot?.assignments[0]?.school_name || 'Школски регистар')}</span>}
      <nav aria-label={t('Подешавања')}>
        {account && plane==='staff' && <button className={'sync badge ' + (conflicts?'bad':waiting||offline?'warn':'good')}
          aria-label={t('Синхронизација')} onClick={()=>setView('sync')}>
          {offline ? <CloudOff size={17}/> : waiting ? <RefreshCw size={17}/> : <Check size={17}/>}
          <span>{conflicts ? conflicts + ' ' + t('за проверу') : waiting ? waiting + ' ' + t('на чекању') : offline ? t('Без везе') : t('Усклађено')}</span>
        </button>}
        <button className="plain script" onClick={toggleScript} aria-label={latin?'Ћирилица':'Latinica'}>{latin?'Ћир':'Lat'}</button>
        {account && <button className="plain square" aria-label={t('Безбедност')} onClick={()=>setView('security')}><Shield size={20}/></button>}
      </nav>
    </div></header>
    <main className={account?'shell':'shell login-shell'}>
      {notice && <div className="notice" role="status">{t(notice)}</div>}
      {!ready ? <p className="muted">{t('Учитавање…')}</p> : !account ?
        <section className="panel login">
          <div className="icon-tile"><KeyRound size={25}/></div>
          <p className="context">{t(plane==='staff'?'За наставнике':'За родитеље')}</p>
          <h1>{t(link ? (plane==='staff'?'Подесите приступ':'Прихватите позив') : 'Пријава')}</h1>
          <p className="muted">{t(link && plane==='staff' ? 'Овај уређај ће бити ваш кључ. Без лозинке.' : 'Пријавите се кључем на овом уређају')}</p>
          <button className="primary" disabled={busy} onClick={signIn}><KeyRound size={18}/>{t(busy?'Пријава је у току…':'Пријави ме')}</button>
          <a href={plane==='staff'?(origins.parent || '') + '/?plane=parent':(origins.staff || '') + '/'}>{t(plane==='staff'?'Пријава за родитеље':'Пријава за наставнике')}</a>
        </section> : <>
          {offline && plane==='staff' && <OfflineNotice t={t} serverDown={typeof navigator !== 'undefined' && navigator.onLine}/>}
          {view==='security' ? <Security t={t} plane={plane} onBack={()=>setView('home')} logout={logout} onClosed={async text => {
              await db.state.delete('account:' + plane);
              if (plane==='parent') await db.state.delete('key:parent');
              setAccount(undefined); setView('home'); setMessage(text);
            }}/> :
            plane==='parent' ? <Parent t={t} account={account} onExpired={() => {
              db.state.delete('account:parent');
              setAccount(undefined);
              setMessage(messages.session_required);
            }}/> :
            view==='sync' ? <SyncPanel t={t} outbox={outbox} onBack={()=>setView('home')} refresh={refresh}/> :
            !snapshot ? <p className="muted">{t('Преузимање одељења…')}</p> :
            view==='lesson' && assignment ? <Lesson t={t} entry={assignment} pupils={pupils} onBack={()=>setView('home')}
              onSave={async payload => { const id = await write(payload); if (id) { setSavedLesson(id); setView('home'); } }}/> :
            view==='roster' && assignment ? <Roster t={t} entry={assignment} pupils={pupils} onStudent={selectStudent}
              onBack={()=>setView('home')}/> :
            view==='student' && assignment && student ? <>
              <Back t={t} onClick={()=>setView('roster')}/>
              <div className="heading student-header"><div>
                <p className="context">{assignment.label} · {t(assignment.subject)}</p><h1>{t(name(student))}</h1></div>
                <GradeDialog t={t} entry={assignment} student={student} onSave={write}/>
              </div>
              <RecordsTabs t={t} grades={[...pendingStudentGrades,...(card?.grades ?? [])]} absences={card?.absences ?? []}/>
            </> : <Overview t={t} assignments={snapshot.assignments}
              onSelect={(entry,next)=>{ setSelected(entry.id); setView(next); }}/>
          }
        </>}
    </main>
  </>;
}

function SyncPanel({ t,outbox,onBack,refresh }) {
  const counts = ['pending','applied','conflict','rejected'].map(status => outbox.filter(op=>op.status===status).length);
  return <>
    <Back t={t} onClick={onBack}/>
    <div className="heading"><h1>{t('Синхронизација')}</h1><button onClick={refresh}><RefreshCw size={17}/>{t('Понови')}</button></div>
    <div className="panel sync-stats">{['На чекању','Послато','Сукоб','Одбијено'].map((label,index)=>
      <div key={label}><strong>{counts[index]}</strong><span>{t(label)}</span></div>)}</div>
    <div className="panel">
      <h2>{t('Уноси са овог уређаја')}</h2>
      {!outbox.length ? <p className="muted">{t('Нема уноса за синхронизацију.')}</p> :
        <ul className="timeline always">{outbox.toReversed().slice(0,40).map(op => <li key={op.id}>
          <BookOpen size={19}/><div><strong>{t(op.payload.type==='lesson'?op.payload.topic:'Оцена '+op.payload.value)}</strong>
            <small>{displayDate(op.payload.date)}{op.reason && ' · ' + t(op.reason==='slot_taken'?
              'Овај час је већ уписан. Погледајте шта да задржите.':'Проверите податке и поново унесите запис.')}</small></div>
          <span className={'badge '+(op.status==='applied'?'good':op.status==='pending'?'warn':'bad')}>
            {t({ pending:'Чека слање',applied:'Послато',conflict:'Сукоб',rejected:'Одбијено' }[op.status])}</span>
        </li>)}</ul>}
    </div>
  </>;
}

function Security({ t,plane,onBack,logout,onClosed }) {
  const [sessions,setSessions] = useState([]);
  const [devices,setDevices] = useState([]);
  const [alerts,setAlerts] = useState([]);
  const [status,setStatus] = useState('');
  const refresh = useCallback(async () => {
    try {
      const [list,hardware,notices] = await Promise.all([api(plane,'/me/sessions'),api(plane,'/me/devices'),
        plane==='staff' ? api(plane,'/notifications') : Promise.resolve([])]);
      setSessions(list); setDevices(hardware); setAlerts(notices.filter(item=>['login_alert','security_incident','transfer_guardian_disabled','class_teacher_changed'].includes(item.kind)));
    } catch { setStatus('Подаци о пријавама тренутно нису доступни.'); }
  },[plane]);
  useEffect(()=>{ refresh(); },[refresh]);

  async function revoke(path,body) {
    try {
      await api(plane,path,{ method:'DELETE',body });
      setStatus(body.mode==='others'?'Остале пријаве су опозване.':'Приступ је опозван.');
      await refresh();
    } catch { setStatus('Опозив није извршен. Покушајте поново.'); }
  }
  async function closeAccess(incident) {
    if (!window.confirm(t(incident ? 'Одјавити све уређаје и опозвати приступне кључеве?' :
      'Уклонити родитељски налог? Школски записи детета остају сачувани.'))) return;
    try {
      await api(plane,incident ? '/me/security-incident' : '/me/account',{ method:incident ? 'POST' : 'DELETE' });
      await onClosed(incident ?
        (plane==='staff' ? 'Све пријаве су опозване. Затражите нову везу од координатора.' :
          'Све пријаве су опозване. Затражите нови позив школе.') : 'Родитељски налог је уклоњен.');
    } catch { setStatus('Промена није сачувана. Покушајте поново.'); }
  }
  return <>
    <Back t={t} onClick={onBack}/>
    <div className="heading"><div><p className="context"><Shield size={16}/> {t('Приступ налогу')}</p><h1>{t('Безбедност')}</h1></div>
      <button onClick={logout}><LogOut size={17}/>{t('Одјави се')}</button></div>
    {status && <div className="notice" role="status">{t(status)}</div>}
    <section className="panel">
      <div className="split"><div><h2>{t('Пријаве')}</h2><p className="muted">{t('Неко се управо пријавио на ваш налог. Ако то нисте ви, притисните „Нисам ја“.')}</p></div>
        <button className="danger" onClick={()=>closeAccess(true)}>{t('Нисам ја')}</button></div>
      <ul className="timeline always">{sessions.map(session=><li key={session.id}><Smartphone size={20}/>
        <div><strong>{t(session.label ?? 'Уређај')}</strong><small>{displayDate(session.created_at)}</small></div>
        <span className={'badge ' + (session.revoked_at?'bad':session.current?'good':'accent')}>
          {t(session.revoked_at?'Опозвана':session.current?'Ова пријава':'Друга пријава')}</span>
      </li>)}</ul>
    </section>
    <section className="panel"><h2>{t('Уређаји')}</h2><ul className="timeline always">
      {devices.map(device=><li key={device.id}><Smartphone size={20}/><div>{t(device.label || 'Уређај')}</div>
        {device.current ? <span className="badge good">{t('Овај уређај')}</span> : device.revoked_at ?
          <span className="badge bad">{t('Опозван')}</span> :
          <button onClick={()=>revoke('/me/devices',{ id:device.id })}>{t('Опозови')}</button>}</li>)}</ul></section>
    {plane==='staff' && <section className="panel"><h2>{t('Упозорења о пријави')}</h2>
      <button onClick={async () => {
        try {
          setStatus(await subscribeToPush(plane) ? 'Обавештења су укључена.' : 'Дозволите обавештења у прегледачу.');
        } catch { setStatus('Обавештења тренутно нису доступна.'); }
      }}>{t('Укључи обавештења о пријави')}</button></section>}
    {plane==='parent' && <section className="panel"><h2>{t('Родитељски налог')}</h2>
      <button className="danger" onClick={()=>closeAccess(false)}>{t('Уклони мој налог')}</button></section>}
    {alerts.length > 0 && <section className="panel"><h2>{t('Упозорења')}</h2>
      <ul className="timeline always">{alerts.map((alert,index)=><li key={index}><Bell size={18}/>
        <div>{t({
          login_alert:'Пријава са новог уређаја',
          security_incident:'Пријављен је безбедносни догађај. Проверите приступ налогу.',
          transfer_guardian_disabled:'Приликом премештаја утврђен је онемогућен приступ старатеља.',
          class_teacher_changed:'Промењен је разредни старешина.',
        }[alert.kind])}</div><small>{displayDate(alert.created_at)}</small></li>)}</ul></section>}
  </>;
}

function Parent({ t,account,onExpired }) {
  const [children,setChildren] = useState([]);
  const [selected,setSelected] = useState('');
  const [grades,setGrades] = useState([]);
  const [absences,setAbsences] = useState([]);
  const [view,setView] = useState('summary');
  const [status,setStatus] = useState('');
  const [push,setPush] = useState('');
  const [prefs,setPrefs] = useState({ email_mode:'off',push_enabled:true });
  const retries = useRef(0);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const pupils = await api('parent','/children');
        if (active) { setChildren(pupils); setSelected(value=>value || pupils[0]?.id || ''); setStatus(''); }
        retries.current = 0;
      } catch (error) {
        if (!active) return;
        if (error.status === 401 && ++retries.current >= 4) onExpired();
        else setStatus('Подаци се освежавају. Покушајте за тренутак.');
      }
    }
    load();
    const timer = setInterval(load,3500);
    return () => { active = false; clearInterval(timer); };
  // The account changes only when a new session opens.
  },[account]);

  useEffect(() => {
    if (!selected) return;
    let active = true;
    setGrades([]); setAbsences([]);
    async function load() {
      try {
        const [marked,missing] = await Promise.all([api('parent','/children/'+selected+'/grades'),api('parent','/children/'+selected+'/absences')]);
        if (active) { setGrades(marked); setAbsences(missing); }
      } catch { if (active) setStatus('Подаци се освежавају. Покушајте за тренутак.'); }
    }
    load();
    const timer = setInterval(load,3500);
    return () => { active = false; clearInterval(timer); };
  },[selected]);

  useEffect(() => { api('parent','/notification-prefs').then(setPrefs).catch(()=>{}); },[account]);

  async function updatePrefs(next) {
    const result = await api('parent','/notification-prefs',{ method:'PUT',body:next });
    setPrefs(result);
  }

  async function subscribe() {
    try {
      if (!await subscribeToPush('parent')) {
        setPush('У подешавањима прегледача можете да дозволите обавештења.');
        return;
      }
      await updatePrefs({ ...prefs,push_enabled:true });
      setPush('Обавештења су укључена.');
    } catch { setPush('Обавештења нису укључена. Проверите подешавања прегледача.'); }
  }

  const child = children.find(person=>person.id===selected);
  const subjects = [...new Set(grades.map(grade=>grade.subject_name || 'Предмет'))];
  return <>
    <div className="heading"><div><p className="context">{t('Родитељски приступ')}</p><h1>{child?t(name(child)):t('Моја деца')}</h1></div></div>
    {status && <div className="notice" role="status">{t(status)}</div>}
    {children.length>1 && <div className="actions">{children.map(person=><button key={person.id}
      aria-pressed={selected===person.id} onClick={()=>{ setSelected(person.id); setView('summary'); }}>{t(name(person))}</button>)}</div>}
    {!child && !status && <div className="panel">{t('Школа још није повезала ваш налог са дететом.')}</div>}
    {child && <>
      {view==='summary' ? <div className="parent-grid">
        <section className="panel"><div className="split"><h2>{t('Нове оцене')}</h2><button onClick={()=>setView('subjects')}>{t('Све оцене')}</button></div>
          {!grades.length && !absences.length ? <p>{t('Још нема оцена ни изостанака.')}</p> : <GradeTimeline t={t} grades={grades.slice(0,5)}/>}</section>
        <section className="panel"><h2>{t('Изостанци')}</h2><AbsenceList t={t} absences={absences}/></section>
      </div> : <>
        <Back t={t} onClick={()=>setView(view==='subjects'?'summary':'subjects')}/>
        {view==='subjects' ? <section className="panel"><h2>{t('Предмети')}</h2><ul className="timeline always">
          {subjects.map(subject=><li key={subject}><BookOpen size={20}/><button className="plain"
            onClick={()=>setView(subject)}>{t(subject)}</button><div>{grades.find(grade=>grade.subject_name===subject)?.average ?? '—'}</div></li>)}
        </ul></section> : <section className="panel"><h2>{t(view)}</h2>
          <GradeTimeline t={t} grades={grades.filter(grade=>(grade.subject_name || 'Предмет')===view)}/></section>}
      </>}
      <section className="panel push"><div className="icon-tile"><Bell size={22}/></div>
        <div><h2>{t('Обавештења')}</h2><p className="muted">{t('Примајте обавештења о новим оценама и изостанцима.')}</p>
          {push && <p role="status">{t(push)}</p>}</div>
        <div className="stack">
          <button onClick={subscribe}>{t('Укључи обавештења')}</button>
          <label className="check"><input type="checkbox" checked={prefs.email_mode==='daily'}
            onChange={event => updatePrefs({ ...prefs,email_mode:event.target.checked ? 'daily' : 'off' }).catch(() =>
              setPush('Подешавање е-поште није сачувано.'))}/>{t('Дневни преглед е-поштом')}</label>
        </div></section>
    </>}
  </>;
}
