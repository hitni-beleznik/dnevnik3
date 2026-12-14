'use client';
import { useCallback,useEffect,useRef,useState } from 'react';
import { liveQuery } from 'dexie';
import { Bell,BookOpen,Check,CloudOff,KeyRound,LogOut,RefreshCw,Shield,Smartphone } from 'lucide-react';
import { translate } from '../../../packages/domain/serbian.mjs';
import { fallbackLogin,api,bindStaffSession,currentPush,demoLogin,disablePush,finishEid,login,renewGrant,sharedWrite,startEid,subscribeToPush,sync,unlinkEid } from './client.mjs';
import { db,forgetAccount,operations,queue,save,saved } from './local.mjs';
import { useNavigation } from './navigation.jsx';
import { AbsenceList,Back,displayDate,GradeDialog,GradeTimeline,Lesson,name,OfflineNotice,Overview,RecordsTabs,Roster } from './components.jsx';

import { AbsenceQueue,ParentJustifications } from './m2-attendance.jsx';
import { ChangeRequests,CouncilAdministration,Discipline } from './m2-discipline.jsx';
import { FamilyRecords } from './m2-family.jsx';
import { ClassReport,Homework,LessonLog,Tests } from './m2-lessons.jsx';
import { Activities,Assessments,Council,GradeHistory,TermGrades } from './m2-marks.jsx';
import { Messages,QuietHours,useResource } from './m2-shared.jsx';
import { FallbackForm,FallbackSetup } from './m3-totp.jsx';
import { ClassOffice,Consultations,ChildNotifications } from './m3-class.jsx';
import { StudentData } from './m4-card.jsx';
import { SchoolContext } from './m4-context.jsx';
import { Oversight } from './m5-oversight.jsx';
import { DemoPicker } from './public-demo.jsx';
import { PublicDemoContext } from './m2-shared.jsx';
import { SchoolOffice } from './m3-office.jsx';

const identity = text => text;
function councilError(reason) {
  const [code,start,end] = (reason ?? '').split(':');
  if (code==='council_window') return 'Полугодиште се закључује од '+displayDate(start)+' до '+displayDate(end);
  if (code==='council_reopen_until') return 'Полугодиште се може поново отворити до '+displayDate(start);
  if (code==='council_calendar_missing') return 'У школском календару још нема последњег наставног дана за ово полугодиште.';
}
const messages = {
  offline_grant_expired:'Истекла је дозвола за рад без интернета. Пријавите се кад се веза врати.',
  session_required:'Пријава је истекла. Пријавите се поново да бисте послали сачуване уносе.',
  session_or_invite_invalid:'Веза за пријаву је истекла или је већ искоришћена.',
  device_revoked:'Овај уређај је опозван. Затражите нову везу за подешавање од координатора.',
  sign_in_failed:'Пријава није успела. Проверите приступни кључ или везу за подешавање.',
  rate_limited:'Сачекајте минут пре новог покушаја.',
  push_endpoint_unavailable:'Овај прегледач тренутно не може да прима обавештења.',
};

function useText() {
  const [latin,setLatin] = useState(false);
  useEffect(() => { setLatin(localStorage.getItem('dnevnik-script') === 'latin'); },[]);
  useEffect(() => {
    document.title = latin ? 'Dnevnik3' : 'Дневник3';
    document.documentElement.lang = latin ? 'sr-Latn' : 'sr';
  },[latin]);
  return [latin ? translate : identity,latin,(persist = true) => setLatin(previous => {
    if (persist) localStorage.setItem('dnevnik-script',previous ? 'cyrillic' : 'latin');
    return !previous;
  }),setLatin];
}

export default function Register() {
  const [t,latin,toggleScript,setLatin] = useText();
  const [shared,setShared] = useState(false);
  const [plane,setPlane] = useState('staff');
  const [origins,setOrigins] = useState({});
  const [link,setLink] = useState('');
  const [learnerSetup,setLearnerSetup] = useState(false);
  const [ready,setReady] = useState(false);
  const [account,setActiveAccount] = useState();
  const activeAccount = useRef();
  const signingOut = useRef(false);
  const setAccount = useCallback(next => {
    activeAccount.current = next;
    bindStaffSession(next?.session);
    setActiveAccount(next);
  },[]);
  const [snapshot,setSnapshot] = useState();
  const { route,navigate,back } = useNavigation();
  const { view,selected,studentId,grade } = route;
  const goHome = () => navigate({ view:'home' },{ replace:true,reset:true });
  const [card,setCard] = useState();
  const [offline,setOffline] = useState(false);
  const [outbox,setOutbox] = useState([]);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  const [savedEntry,setSavedEntry] = useState('');
  const syncFlight = useRef(false);
  const officeResource=useResource('staff',account&&plane==='staff'&&snapshot?.office?'/school-office':null);
  const oversight=useResource('staff',account&&plane==='staff'?'/oversight':null);
  const eid=useResource('staff',ready&&!origins.publicDemo&&plane==='staff'?'/auth/eid':null);
  const [schoolChoice,setSchoolChoice]=useState('');
  const [yearChoice,setYearChoice]=useState('');
  const [classChoice,setClassChoice]=useState('');
  const [subjectChoice,setSubject]=useState('');
  const assignments=snapshot?.assignments??[];
  const inOffice=view==='office'||view.startsWith('office-');
  const allSchools=[...new Map([...assignments.map(entry=>[entry.school,{id:entry.school,name:entry.school_name}]),
    ...(officeResource.data?.schools??[]).map(row=>[row.id,row])]).values()];
  const schools=inOffice?(officeResource.data?.schools??[]):allSchools;
  const years=officeResource.data?.years??[...new Map(assignments.map(entry=>[entry.year,{id:entry.year,label:entry.year_label}])).values()];
  const selectedSchool=schools.find(row=>row.id===schoolChoice)?.id??schools[0]?.id;
  const selectedYear=years.find(row=>row.id===yearChoice)?.id??officeResource.data?.year?.id??years[0]?.id;
  const schoolAssignments=assignments.filter(row=>row.school===selectedSchool&&row.year===selectedYear);
  const classes=[...new Map(schoolAssignments.map(row=>[row.class_id,{id:row.class_id,label:row.label}])).values()];
  const selectedClass=classes.some(row=>row.id===classChoice)?classChoice:'';
  const subjects=[...new Map(schoolAssignments.filter(row=>!selectedClass||row.class_id===selectedClass)
    .map(row=>[row.subject_id,{id:row.subject_id,label:row.subject}])).values()];
  function setClass(id) {setClassChoice(id);setSubject('');}
  const context={school:selectedSchool,year:selectedYear,classId:selectedClass,
    subject:subjects.some(row=>row.id===subjectChoice)?subjectChoice:'',
    setSchool:id=>{setSchoolChoice(id);setClass('');},setYear:id=>{setYearChoice(id);setClass('');},setClass,setSubject};
  const assignment = assignments.find(entry => entry.id === selected);
  const pupils = snapshot?.rosters.find(entry => entry.assignment === selected)?.pupils ?? [];
  const revision = outbox.filter(op=>op.status==='applied').length + ':' + savedEntry;
  const waiting = outbox.filter(op => op.status === 'pending').length;
  const conflicts = outbox.filter(op => op.status === 'conflict' || op.status === 'rejected').length;
  const student = pupils.find(person => person.id === studentId);
  const syncLabel = conflicts ? conflicts + ' ' + t('за проверу') :
    waiting ? waiting + ' ' + t('на чекању') : offline ? t('Без везе') : t('Усклађено');

  useEffect(() => {
    let active = true;
    const url = new URL(location.href);
    const current = url.searchParams.get('plane') === 'parent' ? 'parent' : 'staff';
    function readLink() {
      const fragment = new URLSearchParams(location.hash.slice(1));
      const setup = fragment.get('setup');
      const key = current === 'staff' ? setup : setup ?? fragment.get('invite');
      if (current === 'parent' && setup) setLearnerSetup(true);
      if (key) history.replaceState(history.state,'',location.pathname+location.search);
      return key;
    }
    let key = readLink();
    function onFragment() {
      const incoming = readLink();
      if (incoming) {
        key = incoming;
        setAccount(undefined);
        setSnapshot(undefined);
        setOutbox([]);
        setSavedEntry('');
        goHome();
        setLink(incoming);
        setMessage('');
        setReady(true);
      } else if (location.hash==='#security') {
        navigate({ view:'security' });
      }
    }
    window.addEventListener('hashchange',onFragment);
    navigate({ view:location.hash==='#security'?'security':'home' },{ replace:true,reset:true });
    async function boot() {
      const config = await fetch('/plane-config.json',{signal:AbortSignal.timeout(2500)}).then(response=>response.json()).catch(()=>({}));
      if (!active) return;
      setOrigins(config);
      setPlane(current);
      if (config.publicDemo) {
        if (url.searchParams.get('script') === 'latin') {
          setLatin(true);
          localStorage.setItem('dnevnik-script','latin');
        }
        goHome();
        if (current === 'parent' && url.searchParams.get('demo') === 'parent') {
          history.replaceState(history.state,'','/?plane=parent');
          await signInDemo('parent',current);
        }
        if (active) setReady(true);
        return;
      }
      setLink(key ?? '');
      setOffline(!navigator.onLine);
      if (!key) {
        const previous = await saved('account:' + current);
        if (!active || key) return;
        setAccount(previous);
        if (previous) navigator.serviceWorker?.register('/sw.js').catch(() => {});
        if (previous && current === 'staff') {
          setSnapshot(await saved('snapshot:' + previous.user));
          setOutbox(await operations(previous.device));
        }
      }
      if (active && current==='staff' && url.searchParams.get('eid')==='1') {
        history.replaceState(history.state,'','/');
        try {
          const result=await finishEid(url.searchParams.get('code'),url.searchParams.get('state'));
          if (result.linked) {
            navigate({view:'security'},{replace:true});
            setMessage('еИД је повезан са налогом.');
          } else {
            setSnapshot(undefined);
            setAccount(result);
          }
        } catch {setMessage('еИД пријава није довршена. Покушајте поново.');}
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

  useEffect(() => {
    if (plane !== 'staff') return;
    if (!account || account.shared) return;
    const subscription = liveQuery(() => saved('account:staff')).subscribe({
      next(current) {
        if (!current || current.user === account.user || activeAccount.current !== account) return;
        setAccount(undefined);
        setSnapshot(undefined);
        setOutbox([]);
        setSavedEntry('');
        goHome();
        setMessage('На овом прегледачу је пријављен други наставник. Пријавите се поново.');
      },
    });
    return () => subscription.unsubscribe();
  },[account,plane]);

  const refresh = useCallback(async () => {
    if (!account || plane !== 'staff' || syncFlight.current || signingOut.current) return;
    if (!navigator.onLine) { setOffline(true); return; }
    syncFlight.current = true;
    try {
      const next = await sync(account);
      if (activeAccount.current === account) { setSnapshot(next); setOffline(false); }
    } catch (error) {
      if (activeAccount.current !== account) return;
      setOffline(error.status !== 401 && error.status !== 403 && error.status !== 409);
      if (error.message === 'invalid_signature') {
        setMessage('Потпис уноса није прихваћен. Уноси су и даље сачувани на уређају.');
      } else if (error.status === 401) {
        setAccount(undefined);
        if (!account.shared) await forgetAccount('staff',account.session);
        setSnapshot(undefined);
        setCard(undefined);
        setOutbox([]);
        setMessage(messages.session_required);
      } else if (error.status === 409) {
        setMessage('Редослед уноса не одговара серверу. Проверите стање синхронизације.');
      }
    } finally {
      const pending = account.shared ? [] : await operations(account.device);
      if (activeAccount.current === account) setOutbox(pending);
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

  useEffect(() => {
    if (!account || account.demo) return;
    let active = true;
    api(plane,'/me/preferences').then(prefs => { if (active) setLatin(prefs.locale === 'sr-Latn'); }).catch(() => {});
    return () => { active = false; };
  },[account,plane,setLatin]);

  useEffect(() => {
    if (!account?.shared || account.demo) return;
    let timer;
    let last = Date.now();
    const expire = () => {
      setAccount(undefined);
      setSnapshot(undefined);
      setCard(undefined);
      setOutbox([]);
      goHome();
      setMessage('Одјављени сте због неактивности.');
      api(plane,'/me/sessions',{ method:'DELETE',body:{ mode:'self' } }).catch(() => {});
    };
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(expire,600000);
      if (Date.now() - last >= 30000) {
        last = Date.now();
        api(plane,'/me/activity',{ method:'POST' }).catch(error => { if (error.status === 401) expire(); });
      }
    };
    const events = ['keydown','pointerdown','wheel'];
    events.forEach(event => window.addEventListener(event,reset,{ passive:true }));
    reset();
    return () => { clearTimeout(timer); events.forEach(event => window.removeEventListener(event,reset)); };
  },[account,plane,setAccount]);

  useEffect(() => {
    document.querySelector('#demo-ribbon').textContent = t(account?.demo
      ? 'DEMO · Измишљени подаци · Пријава до 60 минута'
      : 'DEMO · Измишљени подаци');
  },[account?.demo,t]);

  useEffect(() => {
    if (!account?.demo) return;
    const timer = setTimeout(() => {
      setAccount(undefined);
      setSnapshot(undefined);
      setCard(undefined);
      setMessage(messages.session_required);
      goHome();
    },Math.max(0,Date.parse(account.expiresAt)-Date.now()));
    return () => clearTimeout(timer);
  },[account,setAccount]);

  async function signInDemo(role,current=plane) {
    setBusy(true);
    setMessage('');
    try {
      const next = await demoLogin(current,role);
      setSnapshot(undefined);
      setCard(undefined);
      setSavedEntry('');
      goHome();
      setAccount(next);
    } catch (error) {
      setMessage(messages[error.message] || 'Пробна пријава није довршена. Покушајте поново.');
    } finally { setBusy(false); }
  }

  async function changeScript() {
    toggleScript(origins.publicDemo || (!shared && !account?.shared));
    if (!account || account.demo) return;
    try {
      await api(plane,'/me/locale',{ method:'POST',body:{ locale:latin ? 'sr-Cyrl' : 'sr-Latn' } });
    } catch { setMessage('Писмо за е-пошту није сачувано. Покушајте поново.'); }
  }

  async function signIn(fallback,code) {
    setBusy(true);
    setMessage('');
    try {
      const current = fallback ? await fallbackLogin(fallback,code) : await login(plane,(plane === 'staff' || learnerSetup) && link ? link : undefined,
        plane === 'parent' && !learnerSetup && link ? link : undefined,shared);
      setLink('');
      navigate({ view:location.hash==='#security'?'security':'home' },{ replace:true,reset:true });
      if (plane === 'staff' && !current.shared) {
        setSnapshot(await saved('snapshot:' + current.user));
        setOutbox(await operations(current.device));
      }
      setAccount(current);
    } catch (error) {
      setMessage(messages[error.message] || 'Пријава није довршена. Покушајте поново.');
    } finally { setBusy(false); }
  }

  async function write(payload,scope = assignment) {
    setMessage('');
    try {
      if (account.shared) {
        const result = await sharedWrite(account,scope,payload);
        if (result.status !== 'applied') {
          setMessage(councilError(result.reason) ?? 'Унос није прихваћен. Проверите податке.');
          return false;
        }
        setSavedEntry(result.id);
        if (payload.type==='lesson') setMessage('Час је уписан.');
        refresh();
        return result.id;
      }
      const start = performance.now();
      const absenceNames = payload.absences && Object.fromEntries(pupils
        .filter(pupil => payload.absences.includes(pupil.id)).map(pupil => [pupil.id,name(pupil)]));
      const enqueue = () => queue(account,scope,payload,absenceNames);
      const id = await enqueue().catch(async error => {
        if (error.message !== 'offline_grant_expired' || !navigator.onLine || offline) throw error;
        await renewGrant(account);
        return enqueue();
      });
      if (payload.type==='lesson') performance.measure('dnevnik3:lesson-local-save',{ start });
      if (activeAccount.current !== account) return false;
      setSavedEntry(id);
      setOutbox(await operations(account.device));
      refresh();
      return id;
    } catch (error) {
      setMessage(messages[error.message] || 'Унос није сачуван. Покушајте поново.');
      return false;
    }
  }

  useEffect(() => {
    if (!account || !studentId) return;
    let active = true;
    const key = 'card:' + account.user + ':' + studentId;
    setCard(undefined);
    async function load() {
      const cached = account.shared ? undefined : await saved(key);
      if (!active) return;
      setCard(cached);
      try {
        const detail = await api(plane,'/students/' + studentId + '/card');
        if (active) setCard(detail);
        if (!account.shared) await save(key,detail);
      } catch {
        // The cached card remains available during an outage.
      }
    }
    load();
    return () => { active = false; };
  },[account,plane,studentId,outbox.filter(op=>op.status==='applied').length,savedEntry]);

  async function logout() {
    if (signingOut.current) return;
    signingOut.current = true;
    try {
      await api(plane,'/me/sessions',{ method:'DELETE',body:{ mode:'self' } });
      setAccount(undefined);
      if (!account.shared) await forgetAccount(plane,account.session);
      setSnapshot(undefined);
      setOutbox([]);
      setMessage('');
      goHome();
    } catch { setMessage('Одјава није успела. Покушајте када се веза врати.'); }
    finally { signingOut.current = false; }
  }

  const savedOp = outbox.find(op=>op.id===savedEntry) ??
    outbox.findLast(op => ['conflict','rejected'].includes(op.status) || op.skippedAbsences?.length);
  const lessonStatus = savedOp?.status;
  const unaccepted = savedOp && ['conflict','rejected'].includes(savedOp.status);
  const notice = message || (unaccepted && councilError(savedOp.reason)) || (unaccepted ? (savedOp.payload.type === 'lesson' ?
    'Час није уписан. Проверите стање у одељку Синхронизација.' : savedOp.payload.type === 'grade' ?
    'Оцена није уписана. Проверите стање у одељку Синхронизација.' :
    'Унос није прихваћен. Проверите стање у одељку Синхронизација.') :
    savedOp?.skippedAbsences?.length ? 'Час је уписан. Неки изостанци нису уписани. Проверите стање синхронизације.' :
    view==='home' && lessonStatus==='applied' ? 'Час је уписан.' :
    view==='home' && lessonStatus==='pending' ? 'Сачувано на уређају. Послаће се чим се врати мрежа.' : '');
  const pendingStudentGrades = student && outbox.filter(op => op.payload.type === 'grade' && op.payload.student === student.id && op.assignment === assignment?.id
    && op.status !== 'conflict' && op.status !== 'rejected' && !card?.grades.some(grade => grade.id === op.id))
    .map(op => ({ id:op.id,value:op.payload.value,kind:op.payload.kind,graded_on:op.payload.date,
      subject:assignment?.subject,pending:op.status === 'pending' }));

  const homeBack = () => back({ view:'home' });
  const cardBack = () => back({ view:'student',selected,studentId });
  const go = next => navigate({ view:next,selected,studentId });
  const screen = { t,entry:assignment,pupils,revision,outbox,write,go,onBack:homeBack,
    cache:path=>account?.shared?undefined:'register:'+account?.user+':'+path };

  return <>
    <header className="top"><div className="top-inner">
      <button className="brand plain" onClick={()=>navigate({ view:'home' })}><img src="/mark.svg" alt="" width="34" height="34"/>
        <span>{t('Дневник3')}</span></button>
      {account && plane==='staff' && !['region','national','national-calendar','codebooks'].includes(view) && <SchoolContext key={account.session} t={t} context={context}
        schools={schools} years={years} classes={classes} subjects={subjects} onChange={()=>{if (!view.startsWith('office')) goHome();}}/>}
      <nav aria-label={t('Подешавања')}>
        {account && plane==='staff' && <button className={'sync badge ' + (conflicts?'bad':waiting||offline?'warn':'good')}
          aria-label={t('Синхронизација') + ': ' + syncLabel} onClick={()=>navigate({ view:'sync' })}>
          {offline ? <CloudOff size={17}/> : waiting ? <RefreshCw size={17}/> : <Check size={17}/>}
          <span>{syncLabel}</span>
        </button>}
        <button className="plain script" onClick={changeScript} aria-label={latin?'Ћирилица':'Latinica'}>{latin?'Ћир':'Lat'}</button>
        {account && !account.demo && <button className="plain square" aria-label={t('Безбедност')} onClick={()=>navigate({ view:'security' })}><Shield size={20}/></button>}
        {account?.demo && <button className="plain square" aria-label={t('Одјави ме')} onClick={logout}><LogOut size={20}/></button>}
      </nav>
    </div></header>
    <PublicDemoContext.Provider value={Boolean(account?.demo)}>
    <main className={account?'shell':'shell login-shell'}>
      {notice && <div className="notice" role="status">{t(notice)}</div>}
      {!ready ? <p className="muted">{t('Учитавање…')}</p> : !account ?
        origins.publicDemo ? <DemoPicker t={t} latin={latin} plane={plane} origins={origins} busy={busy} signIn={signInDemo}/> :
        <section className="panel login">
          <div className="icon-tile"><KeyRound size={25}/></div>
          <p className="context">{t(plane==='staff'?'За наставнике':'За родитеље и ученике')}</p>
          <h1>{t(link ? ((plane==='staff'||learnerSetup)?'Подесите приступ':'Прихватите позив') : 'Пријава')}</h1>
          <p className="muted">{t(link && plane==='staff' ? 'Овај уређај ће бити ваш кључ. Без лозинке.' : 'Пријавите се кључем на овом уређају')}</p>
          <label className="check"><input type="checkbox" checked={shared} onChange={event=>setShared(event.target.checked)}/>{t('Дељени рачунар')}</label>
          {shared && <><p className="muted">{t('Пријава траје до два сата. После десет минута без активности бићете одјављени.')}</p>
            {link && <p>{t('За нови приступни кључ користите телефон или безбедносни кључ.')}</p>}</>}
          <button className="primary" disabled={busy} onClick={()=>signIn()}><KeyRound size={18}/>{t(busy?'Пријава је у току…':'Пријави ме')}</button>
          {eid.data?.enabled&&!link&&<button disabled={busy} onClick={()=>startEid('login')
            .catch(()=>setMessage('еИД пријава није доступна.'))}>{t('Пријави ме преко еИД')}</button>}
          {plane==='staff'&&!link&&<FallbackForm t={t} busy={busy} onSignIn={signIn}/>}
          <details className="sign-in-help"><summary>{t('Телефон без Google услуга')}</summary>
            <p>{t('У подешавањима телефона изаберите управљач приступним кључевима, на пример Proton Pass. Затим се вратите овде и изаберите кључ или сачувајте нови.')}</p>
          </details>
          <details className="sign-in-help"><summary>{t('Приступни кључеви у Google Password Manager-у')}</summary>
            <p>{t('Ако Google Password Manager прикаже „Your passkeys aren’t unlocked”, опција „Reset passkeys” брише приступне кључеве сачуване на том Google налогу. Изаберите је само ако тамо немате друге кључеве.')}</p>
            <p>{t('Ако већ имате кључеве, у подешавањима Android телефона отворите Лозинке, приступни кључеви и налози → Жељена услуга и изаберите Proton Pass или Bitwarden.')}</p>
          </details>
          <a href={plane==='staff'?(origins.parent || '') + '/?plane=parent':(origins.staff || '') + '/'}>{t(plane==='staff'?'Пријава за родитеље':'Пријава за наставнике')}</a>
        </section> : <>
          {offline && plane==='staff' && (account.shared ? <div className="notice" role="status">{t(account.demo?'За упис у пробни дневник потребна је веза.':'На дељеном рачунару је за упис потребна веза.')}</div> :
            <OfflineNotice t={t} serverDown={typeof navigator !== 'undefined' && navigator.onLine}/>)}
          {view==='security' && !account.demo ? <Security t={t} plane={plane} account={account} eid={eid.data?.enabled} onBack={()=>back({ view:'home' })} logout={logout} onClosed={async text => {
              if (!account.shared) {
                await db.state.delete('account:' + plane);
                if (plane==='parent') await db.state.delete('key:parent');
              }
              setAccount(undefined); goHome(); setMessage(text);
            }}/> :
            plane==='parent' ? <Parent key={account.session} t={t} account={account} route={route} navigate={navigate} back={back} onExpired={() => {
              if (!account.shared) db.state.delete('account:parent');
              setAccount(undefined);
              goHome();
              setMessage('Пријава је истекла. Пријавите се поново.');
            }}/> :
            view==='sync' ? <SyncPanel t={t} outbox={outbox} onBack={()=>back({ view:'home' })} refresh={refresh} dismiss={async id => {
              const item = await db.outbox.get(id);
              if (item?.device === account.device && ['conflict','rejected'].includes(item.status)) {
                await db.outbox.delete(id);
                setOutbox(await operations(account.device));
              }
            }}/> :
            ['region','national','national-calendar','codebooks','school-codebooks'].includes(view) ?
              <Oversight key={view} t={t} latin={latin} view={view} navigate={navigate} onBack={homeBack} context={context}
                school={allSchools.find(item=>item.id===context.school)}/> :
            (view==='office'||view.startsWith('office-')) ? <SchoolOffice t={t} view={view} navigate={navigate} onBack={homeBack} context={context} resource={officeResource} latin={latin}/> :
            view==='consultations' ? <Consultations t={t} onBack={homeBack}/> :
            assignment && view==='class-office' ? <ClassOffice {...screen}/> :
            view==='changes' ? <ChangeRequests {...screen}/> :
            view==='council-admin' ? <CouncilAdministration {...screen}/> :
            view==='discipline' ? <Discipline {...screen}/> :
            !snapshot ? <p className="muted">{t('Преузимање одељења…')}</p> :
            assignment && view==='log' ? <LessonLog {...screen}/> :
            assignment && view==='tests' ? <Tests {...screen}/> :
            assignment && view==='homework' ? <Homework {...screen}/> :
            assignment && view==='report' ? <ClassReport {...screen}/> :
            assignment && view==='absences' ? <AbsenceQueue {...screen}/> :
            assignment && view==='term' ? <TermGrades {...screen}/> :
            assignment && view==='council' ? <Council {...screen}/> :
            assignment && student && view==='descriptive' ? <Assessments {...screen} student={student}
              records={card?.assessments??[]} onBack={cardBack}/> :
            assignment && student && view==='activities' ? <Activities {...screen} student={student}
              records={card?.activities??[]} onBack={cardBack}/> :
            assignment && student && view==='messages' ? <Messages t={t} plane={plane} student={student.id} onBack={cardBack}/> :
            view==='lesson' && assignment ? <Lesson t={t} entry={assignment} pupils={pupils} onBack={()=>back({ view:'home' })}
              onMonitorSave={async pupils=>{
                await api('staff','/class-office/monitors',{method:'POST',body:{class:assignment.class_id,pupils}});
                await refresh();
              }} onSave={async payload => { if (await write(payload)) homeBack(); }}/> :
            view==='roster' && assignment ? <Roster t={t} entry={assignment} pupils={pupils} onStudent={person=>navigate({ view:'student',selected,studentId:person.id })}
              onBack={()=>back({ view:'home' })}/> :
            view==='student' && assignment && student ? <>
              <Back t={t} onClick={()=>back({ view:'roster',selected })}/>
              <div className="heading student-header"><div>
                <p className="context">{assignment.label} · {t(assignment.subject)}</p><h1>{t(name(student))}</h1></div>
                {assignment.numeric_grades ? <GradeDialog t={t} entry={assignment} student={student} onSave={write} open={Boolean(grade)}
                  onOpenChange={open=>open ? navigate({ ...route,grade:true }) : back({ ...route,grade:false })}/> :
                  <button className="primary" onClick={()=>go('descriptive')}>{t('Описно оцењивање')}</button>}
              </div>
              <div className="actions">
                <button onClick={()=>go('activities')}>{t('Активности')}</button>
                <button onClick={()=>go('messages')}>{t('Поруке')}</button>
              </div>
              <RecordsTabs t={t} grades={[...pendingStudentGrades,...(card?.grades ?? []).filter(row=>!row.deleted_at)]} absences={card?.absences ?? []} studentData={<StudentData key={student.id} t={t} pupil={student}/>}/>
              <GradeHistory {...screen} grades={card?.grades??[]}/>
            </> : <Overview t={t} admin={snapshot.admin} office={snapshot.office} assignments={schoolAssignments.filter(row=>(!context.classId||row.class_id===context.classId)&&(!context.subject||row.subject_id===context.subject))} rosters={snapshot.rosters}
              oversight={oversight.data} onStaffView={next=>navigate({ view:next })}
              onSelect={(entry,next)=>navigate({ view:next,selected:entry.id })}/>
          }
        </>}
    </main>
    </PublicDemoContext.Provider>
  </>;
}

function SyncPanel({ t,outbox,onBack,refresh,dismiss }) {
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
          <BookOpen size={19}/><div><strong>{t(op.payload.type==='lesson'?op.payload.topic:op.payload.type==='grade'?'Оцена '+op.payload.value:'Унос у дневник')}</strong>
            <small>{displayDate(op.payload.date)}{op.reason && ' · ' + t({
              slot_taken:'Овај час је већ уписан. Погледајте шта да задржите.',
              future_date:'Датум уноса не може бити у будућности.',
            }[op.reason] ?? 'Проверите податке и поново унесите запис.')}</small>
            {op.skippedAbsences?.length > 0 && <small>{t('Неуписани изостанци')} · {op.skippedAbsences
              .map(id => t(op.absenceNames?.[id] ?? 'Ученик више није у одељењу')).join(', ')}</small>}</div>
          <span className={'badge '+(op.status==='applied'?'good':op.status==='pending'?'warn':'bad')}>
            {t({ pending:'Чека слање',applied:'Послато',conflict:'Сукоб',rejected:'Одбијено' }[op.status])}</span>
          {['conflict','rejected'].includes(op.status) && <button onClick={()=>dismiss(op.id)}>{t('Уклони унос')}</button>}
        </li>)}</ul>}
    </div>
  </>;
}

function usePush(plane,account,enabled = true,enable) {
  const [subscribed,setSubscribed] = useState(false);
  const [busy,setBusy] = useState(true);
  const [notice,setNotice] = useState('');
  useEffect(() => {
    let active = true;
    setBusy(true);
    currentPush(plane).then(value => {
      if (active) setSubscribed(value);
    }).catch(() => {
      if (active) setNotice('Обавештења тренутно нису доступна.');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  },[plane,account]);

  const on = subscribed && enabled;
  async function toggle() {
    setBusy(true);
    setNotice('');
    try {
      if (on) {
        await disablePush(plane);
        setSubscribed(false);
        setNotice('Обавештења су искључена.');
      } else if (await subscribeToPush(plane)) {
        await enable?.();
        setSubscribed(true);
        setNotice('Обавештења су укључена.');
      } else {
        setNotice('У подешавањима прегледача можете да дозволите обавештења.');
      }
    } catch { setNotice('Подешавање обавештења није сачувано. Покушајте поново.'); }
    finally { setBusy(false); }
  }
  return { on,busy,toggle,notice,setNotice };
}

const belgradeTime = new Intl.DateTimeFormat('sv-SE',{
  timeZone:'Europe/Belgrade',dateStyle:'short',timeStyle:'short',
});
function displayTimestamp(value) {
  const [date,time] = belgradeTime.format(new Date(value)).split(' ');
  return displayDate(date) + ' · ' + time;
}

function Security({ t,plane,account,onBack,logout,onClosed,eid }) {
  const [sessions,setSessions] = useState([]);
  const [devices,setDevices] = useState([]);
  const [alerts,setAlerts] = useState([]);
  const [eidLink,setEidLink] = useState(null);
  const [unlinking,setUnlinking] = useState(false);
  const [status,setStatus] = useState('');
  const push = usePush(plane,account.session,!account.shared);
  const refresh = useCallback(async () => {
    try {
      const [list,hardware,notices,link] = await Promise.all([api(plane,'/me/sessions'),api(plane,'/me/devices'),
        plane==='staff' ? api(plane,'/notifications') : Promise.resolve([]),
        eid ? api('staff','/auth/eid/link') : Promise.resolve(null)]);
      setEidLink(link);
      setSessions(list); setDevices(hardware); setAlerts(notices.filter(item=>['login_alert','eid_linked','security_incident','transfer_guardian_disabled','class_teacher_changed'].includes(item.kind)));
    } catch { setStatus('Подаци о пријавама тренутно нису доступни.'); }
  },[plane,eid]);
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
      <div className="split"><div><h2>{t('Пријаве')}</h2><p className="muted">{t('Ако не препознајете неку пријаву, притисните „Нисам ја“.')}</p></div>
        <button className="danger" onClick={()=>closeAccess(true)}>{t('Нисам ја')}</button></div>
      <ul className="timeline always">{sessions.map(session=><li key={session.id}><Smartphone size={20}/>
        <div><strong>{t(session.label ?? 'Уређај')}</strong><small>{displayTimestamp(session.created_at)}</small></div>
        <span className={'badge ' + (session.revoked_at?'bad':session.current?'good':'accent')}>
          {t(session.revoked_at?'Опозвана':session.current?'Ова пријава':'Друга пријава')}</span>
      </li>)}</ul>
    </section>
    <section className="panel"><h2>{t('Уређаји')}</h2><ul className="timeline always">
      {devices.map(device=><li key={device.id}><Smartphone size={20}/><div>{t(device.label || 'Уређај')}</div>
        {device.current ? <span className="badge good">{t('Овај уређај')}</span> : device.revoked_at ?
          <span className="badge bad">{t('Опозван')}</span> :
          <button onClick={()=>revoke('/me/devices',{ id:device.id })}>{t('Опозови')}</button>}</li>)}</ul></section>
    {plane==='staff' && !account.shared && <section className="panel"><h2>{t('Упозорења о пријави')}</h2>
      {push.notice && <p role="status">{t(push.notice)}</p>}
      <button disabled={push.busy} onClick={push.toggle}>
        {t(push.on ? 'Искључи обавештења о пријави' : 'Укључи обавештења о пријави')}</button></section>}
    {eid&&!account.shared&&<section className="panel stack"><h2>{t('Електронски идентитет')}</h2>
      {eidLink?.linked_at ? <>
        <p>{t('еИД повезан')} · {displayTimestamp(eidLink.linked_at)}</p>
        <button disabled={unlinking} onClick={async ()=>{
          setUnlinking(true);
          try { setEidLink(await unlinkEid());setStatus('еИД је уклоњен.');await refresh(); }
          catch { setStatus('Потврдите уклањање еИД приступним кључем.'); }
          finally { setUnlinking(false); }
        }}>{t('Уклони еИД')}</button>
      </> : <button onClick={()=>startEid('link').catch(()=>setStatus('За повезивање еИД пријавите се приступним кључем.'))}>
        {t('Повежи еИД са налогом')}</button>}
    </section>}
    {plane==='staff'&&!account.shared&&<FallbackSetup t={t}/>}
    <QuietHours t={t} plane={plane}/>
    {plane==='parent' && !account.learner && <section className="panel"><h2>{t('Родитељски налог')}</h2>
      <button className="danger" onClick={()=>closeAccess(false)}>{t('Уклони мој налог')}</button></section>}
    {alerts.length > 0 && <section className="panel"><h2>{t('Упозорења')}</h2>
      <ul className="timeline always">{alerts.map((alert,index)=><li key={index}><Bell size={18}/>
        <div>{t({
          login_alert:'Пријава са новог уређаја',
          eid_linked:'еИД повезан',
          security_incident:'Пријављен је безбедносни догађај. Проверите приступ налогу.',
          transfer_guardian_disabled:'Приликом премештаја утврђен је онемогућен приступ старатеља.',
          class_teacher_changed:'Промењен је разредни старешина.',
        }[alert.kind])}</div><small>{displayTimestamp(alert.created_at)}</small></li>)}</ul></section>}
  </>;
}

function Parent({ t,account,route,navigate,back,onExpired }) {
  const [children,setChildren] = useState([]);
  const [selected,setSelected] = useState('');
  const [grades,setGrades] = useState([]);
  const [absences,setAbsences] = useState([]);
  const view = route.parentView ?? 'summary';
  const [status,setStatus] = useState('');
  const [prefs,setPrefs] = useState({ email_mode:'off',push_enabled:true });
  const [emailBusy,setEmailBusy] = useState(false);
  const retries = useRef(0);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const pupils = await api('parent','/children');
        if (active) { setChildren(pupils); setSelected(value=>pupils.find(pupil => pupil.id === value)?.id ?? pupils[0]?.id ?? ''); setStatus(''); }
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
      } catch (error) {
        if (!active) return;
        if (error.status === 404) { setGrades([]); setAbsences([]); }
        else setStatus('Подаци се освежавају. Покушајте за тренутак.');
      }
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

  const push = usePush('parent',account.session,prefs.push_enabled,
    () => prefs.push_enabled ? undefined : updatePrefs({ ...prefs,push_enabled:true }));

  async function changeDigest(checked) {
    setEmailBusy(true);
    push.setNotice('');
    try { await updatePrefs({ ...prefs,email_mode:checked ? 'daily' : 'off' }); }
    catch { push.setNotice('Подешавање е-поште није сачувано.'); }
    finally { setEmailBusy(false); }
  }

  const child = children.find(person=>person.id===selected);
  const subjects = [...new Set(grades.map(grade=>grade.subject_name || 'Предмет'))];
  return <>
    <div className="heading"><div>
      <p className="context">{t(account.learner?'Ученички приступ':'Родитељски приступ')}</p>
      <h1>{child?t(name(child)):t('Моја деца')}</h1>
      {child?.school_name&&<p className="muted">{t(child.school_name)}</p>}
    </div></div>
    {status && <div className="notice" role="status">{t(status)}</div>}
    {children.length>1 && <div className="actions">{children.map(person=><button key={person.id}
      aria-pressed={selected===person.id} onClick={()=>{ setSelected(person.id); navigate({ view:'home' },{ replace:true }); }}>{t(name(person))}</button>)}</div>}
    {!child && !status && <div className="panel">{t('Школа још није повезала ваш налог са дететом.')}</div>}
    {child && <>
      {view==='justifications' ? <ParentJustifications key={child.id} t={t} student={child.id} absences={absences}
        onBack={()=>back({ view:'home' })}/> :
      view==='schoolwork' ? <FamilyRecords t={t} student={child.id} onBack={()=>back({ view:'home' })}/> :
      view==='messages' ? <Messages key={child.id} t={t} plane="parent" student={child.id} onBack={()=>back({ view:'home' })}/> :
      view==='summary' ? <>
        <div className="actions">
          {!account.learner && <button onClick={()=>navigate({ view:'home',parentView:'justifications' })}>{t('Образложења изостанака')}</button>}
          <button onClick={()=>navigate({ view:'home',parentView:'schoolwork' })}>{t('Школске обавезе')}</button>
          {!account.learner && <button onClick={()=>navigate({ view:'home',parentView:'messages' })}>{t('Поруке')}</button>}
        </div> <div className="parent-grid">
        <section className="panel"><div className="split"><h2>{t('Нове оцене')}</h2><button onClick={()=>navigate({ view:'home',parentView:'subjects' })}>{t('Све оцене')}</button></div>
          {!grades.length && !absences.length ? <p>{t('Још нема оцена ни изостанака.')}</p> : <GradeTimeline t={t} grades={grades.slice(0,5)}/>}</section>
        <section className="panel"><h2>{t('Изостанци')}</h2><AbsenceList t={t} absences={absences}/></section>
      </div></> : <>
        <Back t={t} onClick={()=>back({ view:'home',parentView:view==='subjects'?'summary':'subjects' })}/>
        {view==='subjects' ? <section className="panel"><h2>{t('Предмети')}</h2><ul className="timeline always">
          {subjects.map(subject=><li key={subject}><BookOpen size={20}/><button className="plain"
            onClick={()=>navigate({ view:'home',parentView:subject })}>{t(subject)}</button><div>{grades.find(grade=>grade.subject_name===subject)?.average ?? '—'}</div></li>)}
        </ul></section> : <section className="panel"><h2>{t(view)}</h2>
          <GradeTimeline t={t} grades={grades.filter(grade=>(grade.subject_name || 'Предмет')===view)}/>
          {grades.some(grade=>grade.subject_name===view&&grade.note)&&<div className="stack">
            <h3>{t('Напомене наставника')}</h3>
            <ul className="m2-list">{grades.filter(grade=>grade.subject_name===view&&grade.note).map(grade=>
              <li key={grade.id}><strong>{displayDate(grade.graded_on)}</strong><p>{t(grade.note)}</p></li>)}</ul>
          </div>}</section>}
      </>}
      {!account.shared && !account.learner && <section className="panel push"><div className="icon-tile"><Bell size={22}/></div>
        <div><h2>{t('Обавештења')}</h2><p className="muted">{t('Примајте обавештења о новим оценама и изостанцима.')}</p>
          {(emailBusy || push.notice) && <p role="status">{t(emailBusy ? 'Чување подешавања е-поште…' : push.notice)}</p>}</div>
        <div className="stack">
          <button disabled={push.busy || emailBusy} onClick={push.toggle}>{t(push.on ? 'Искључи обавештења' : 'Укључи обавештења')}</button>
          <label className="check"><input type="checkbox" checked={prefs.email_mode==='daily'} disabled={emailBusy || push.busy}
            onChange={event => changeDigest(event.target.checked)}/>{t('Дневни преглед е-поштом')}</label>
          <ChildNotifications key={child.id} t={t} child={child}/>
        </div></section>}
    </>}
  </>;
}
