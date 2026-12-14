'use client';
import { JispExchange } from './m5-jisp.jsx';
import { csvEncodings,decodeCsv } from '../../../packages/domain/csv-encoding.mjs';
import { useState } from 'react';
import { api } from './client.mjs';
import { name,displayDate } from './components.jsx';
import { CalendarInput,Note,ResourceStatus,Screen,useResource,withDays } from './m2-shared.jsx';
import { PupilRegister } from './m4-register.jsx';
import { Exams } from './m4-exams.jsx';
import { Documents } from './m4-documents.jsx';
import { AuditOffice } from './m3-audit.jsx';

const root = '/school-office';
const metrics = { lessons:'Неуписани часови',grades:'Ученици са недовољно оцена',absences:'Неоправдани изостанци',requests:'Захтеви на чекању' };
const titles = { jisp:'ЈИСП размена',setup:'Увоз школских података',staff:'Регистар запослених',groups:'Групе',calendar:'Школски календар',
  timetable:'Распоред часова',dashboard:'Преглед рада школе',inspection:'Преглед дневника',support:'Стручна служба',audit:'Траг измена',
  register:'Матична књига',exams:'Испити',annual:'Завршни испит и матура',documents:'Јавне исправе',keys:'Безбедносни кључеви управе' };
const errors = { csv_header:'Проверите ред са називима колона.',csv_format:'Проверите наводнике и зарезе у датотеци.',
  csv_limit:'У једној датотеци може бити највише 500 редова.',register_rule:'Проверите датуме и могуће преклапање записа.',
  register_job_exists:'ЈОБ већ припада постојећем упису. Проверите ЈОБ и име ученика.',
  register_job_transfer:'Ученик са овим ЈОБ-ом је уписан у другој школи. Потребан је захтев за прелазак.',
  register_roll_taken:'Редни број је већ додељен у овом одељењу.',
  transfer_source_entries:'У старој школи постоје уписи на дан преласка или касније.',
  hardware_request_expired:'Захтев је истекао. Потребан је нови захтев.',
  hardware_address_required:'Налог мора имати потврђену адресу е-поште.',
  import_queue_full:'Сачекајте да се заврши претходни увоз.',
  csv_encoding:'Изаберите кодирање датотеке.',import_unavailable:'Увоз није завршен. Покушајте поново.',
  timetable_empty:'Додајте бар један термин пре прве објаве.',
  recovery_requires_setup:'За овај налог прво пошаљите везу за подешавање.',
  calendar_term_locked:'Рок за закључивање је отворен или је веће закључено.',
  calendar_recorded_lessons:'За овај дан већ постоје уписани часови.',
  calendar_invalid_window:'Предлог би оставио полугодиште без важећег рока за закључивање.',
  calendar_proposal_stale:'Календар је у међувремену измењен.',
  first_setup_unavailable:'Прво подешавање није доступно за овај налог.',
  rollback_report_required:'Потребна је пријава преузимања налога.',
  rollback_audit_unverified:'Траг измена мора бити проверен пре враћања.',
  rollback_unavailable:'Ниједна промена не може да се врати.',
  bulk_export_busy:'Обрада регистра или исправа је у току. Покушајте поново за тренутак.',
  demo_document_queue_full:'Ред за израду исправа је пун. Покушајте поново када се обраде захтеви.',
  demo_restricted:'Ова радња није доступна у пробном дневнику.',
  invalid_input:'Проверите унете податке.',record_unavailable:'Запис није доступан.',school_role_required:'Немате приступ овој радњи.' };
export const officeUrl = (page,scope,filters={})=>root+'/'+page+'?'+new URLSearchParams({...scope,...filters});
export const textDate = value=>value?displayDate(value.slice(0,10)):'—';

const actionMessages={
  setup:'Увоз чека на обраду.',
  'rollback/approve':'Промене из пријаве су враћене.',
  access:'Упутство је припремљено за слање.',
};

export function useOfficeAction(scope,reload) {
  const [busy,setBusy] = useState(false);
  const [status,setStatus] = useState('');
  async function send(path,body) {
    setBusy(true);setStatus('');
    try {
      const result = await api('staff',root+'/'+path,{method:'POST',body:{...scope,...body}});
      setStatus(result.action==='proposed'?'Предлог чека одобрење директора.':actionMessages[path]??'Сачувано.');
      reload?.();
      return result;
    } catch (error) {
      setStatus(errors[error.message] || 'Промена није сачувана. Покушајте поново.');
    } finally {setBusy(false);}
  }
  return { send,busy,status,setStatus };
}

const historicalViews=new Set(['jisp','register','exams','annual','documents']);
const Annual=props=><Exams {...props} annual/>;
const access = school => ({
  jisp:school.secretary,
  register:school.secretary||school.coordinator||school.director,exams:school.secretary||school.director||school.commission,
  annual:school.secretary||school.director||school.commission,documents:school.secretary||school.director,
  keys:school.region||school.coordinator,
  dashboard:school.director,setup:school.coordinator,staff:school.coordinator||school.director||school.secretary,
  groups:school.coordinator||school.director,calendar:school.coordinator||school.director,timetable:school.coordinator||school.director,
  inspection:school.region||school.coordinator||school.director||school.pedagogue,support:school.pedagogue,audit:school.coordinator||school.director,
});

export function SchoolOffice({t,view,navigate,onBack,context,resource,latin}) {
  const {school:selected,year:selectedYear,setSchool}=context;
  const school=resource.data?.schools.find(item=>item.id===selected) ?? resource.data?.schools[0];
  const page=view.slice('office-'.length);
  const year=historicalViews.has(page)?resource.data?.years.find(row=>row.id===selectedYear)??resource.data?.year:resource.data?.year;
  const scope={school:school?.id,year:year?.id};
  const allowed=school?access(school):{};
  const props={t,scope,year,school,latin,go:page=>navigate({view:['changes','council-admin'].includes(page)?page:'office-'+page})};
  const sections={jisp:JispExchange,setup:Setup,staff:Staff,groups:Groups,calendar:Calendar,timetable:Timetable,dashboard:Dashboard,
    inspection:Inspection,support:Support,audit:AuditOffice,register:PupilRegister,exams:Exams,annual:Annual,documents:Documents,keys:HardwareOffice};
  const Content=sections[page];
  return <Screen t={t} title={allowed[page]?titles[page]:'Управа школе'} context={school?.name}
    onBack={onBack}>
    <ResourceStatus t={t} resource={resource}/>
    {view==='office'&&(school?.coordinator||school?.director)&&<div className="actions">
      <button onClick={()=>navigate({view:'school-codebooks'})}>{t('Усвајање шифарника')}</button>
    </div>}
    {resource.data && !school && <p>{t('Немате приступ управи школе.')}</p>}
    {resource.data?.schools.length>1 && <label>{t('Школа')}<select value={school.id} onChange={event=>setSchool(event.target.value)}>
      {resource.data.schools.map(row=><option key={row.id} value={row.id}>{t(row.name)}</option>)}
    </select></label>}
    {school && year && (Content && allowed[page]?<Content key={school.id+year.id+page} {...props}/>:
      <div className="assignment-grid">{Object.entries(titles).filter(([item])=>allowed[item]).map(([item,title])=>
        <button className="panel office-tile" key={item} onClick={()=>props.go(item)}>{t(title)}</button>)}</div>)}
  </Screen>;
}

export function ActionStatus({t,action}) {
  return action.status && <p role="status">{t(action.status)}</p>;
}
export function Select({t,label,name,items,value,onChange,optional=false,wrap=false}) {
  const [picked,setPicked]=useState('');
  const placeholder=t(optional?'—':'Изаберите');
  const select=<select aria-label={t(label)} name={name} value={value} onChange={event=>{
    if (wrap) setPicked(event.target.value);
    onChange?.(event);
  }} required={!optional}>
    <option value="">{placeholder}</option>
    {items.map(([id,text])=><option key={id} value={id}>{t(text)}</option>)}
  </select>;
  const selected=wrap?items.find(([id])=>String(id)===(value??picked))?.[1]:null;
  return <label>{t(label)}{wrap?<span className="wrapped-select">
    <span aria-hidden="true">{selected?t(selected):placeholder}</span>{select}
  </span>:select}</label>;
}
export function Table({t,headers,rows,empty='Нема записа.'}) {
  if (!rows.length) return <p>{t(empty)}</p>;
  return <table className="office-table"><thead><tr>{headers.map(header=><th key={header} scope="col">{t(header)}</th>)}</tr></thead>
    <tbody>{rows.map((row,index)=><tr key={index}>{row.map((cell,column)=><td key={column} data-label={t(headers[column])}>
      {typeof cell==='string'?t(cell):cell}</td>)}</tr>)}</tbody></table>;
}

const csvKinds = {
  classes:['Одељења','label,grade,shift,profile'],subjects:['Предмети из шифарника','code'],
  staff:['Запослени','first,last,email,workload'],pupils:['Ученици','first,last,class,roll'],
  guardians:['Родитељи и старатељи','first,last,class,email'],groups:['Групе','class,name'],
  members:['Чланови група','class,group,first,last,from,to'],assignments:['Задужења наставника','class,subject,teacher,group'],
  timetable:['Распоред','class,subject,teacher,group,weekday,period,shift,room,from,to'],calendar:['Календар','date,kind,weekday'],
};
const reportLabels = { proposed:'Предлог чека одобрење директора',calendar_term_locked:errors.calendar_term_locked,
  calendar_recorded_lessons:errors.calendar_recorded_lessons,create:'Нови запис',update:'Измена',renew:'Обнова позива',unchanged:'Већ уписано',invalid_input:'Неисправна вредност',
  register_roll_taken:errors.register_roll_taken,timetable_conflict:'Преклапање у распореду',register_rule:'Проверите ограничења записа',record_conflict:'Подаци се разликују од постојећег записа',
  ambiguous_match:'Пронађено је више особа или записа',codebook_code:'Шифра није у шифарнику',codebook_profile_unavailable:'Профил није у усвојеном шифарнику',class_unavailable:'Одељење није пронађено',
  group_unavailable:'Група није пронађена',student_unavailable:'Ученик није пронађен',teacher_unavailable:'Наставник није пронађен',
  assignment_unavailable:'Задужење није пронађено',subject_unavailable:'Предмет није пронађен' };

function Setup({t,scope}) {
  const resource=useResource('staff',officeUrl('setup',scope));
  const action=useOfficeAction(scope);
  const [kind,setKind]=useState('classes');
  const [file,setFile]=useState();
  const [content,setContent]=useState('');
  const [report,setReport]=useState();
  const [encoding,setEncoding]=useState('');
  const [detected,setDetected]=useState('');
  const [busy,setBusy]=useState(false);
  async function submit(csv,confirm=false) {
    setBusy(true);
    setReport(undefined);
    try {
      const queued=await action.send('setup',{kind,csv,confirm});
      if (!queued) return;
      const deadline=Date.now()+60000;
      let state;
      while (Date.now()<deadline) {
        const job=await api('staff',officeUrl('setup/result',scope,{id:queued.id}));
        if (job.result) {
          if (job.result.error) throw new Error(job.result.error);
          setReport(job.result);
          action.setStatus('');
          return;
        }
        if (job.state!==state) {
          state=job.state;
          action.setStatus(state==='queued'?'Увоз чека на обраду.':confirm?'Подаци се уписују.':'Подаци се проверавају.');
        }
        await new Promise(resolve=>setTimeout(resolve,300));
      }
      throw new Error('import_unavailable');
    } catch (error) {
      action.setStatus(errors[error.message] || errors.import_unavailable);
    } finally {setBusy(false);}
  }
  async function preview(event) {
    event.preventDefault();
    if (!file || file.size>120000) { action.setStatus('Изаберите мању CSV датотеку.'); return; }
    let decoded;
    try { decoded=decodeCsv(new Uint8Array(await file.arrayBuffer()),encoding || undefined); }
    catch { action.setStatus(errors.csv_encoding); return; }
    setContent(decoded.csv);
    setDetected(decoded.encoding);
    await submit(decoded.csv);
  }
  return <>
    <ResourceStatus t={t} resource={resource}/>
    <form className="panel stack" onSubmit={preview}>
      <label>{t('Врста података')}<select value={kind} disabled={busy} onChange={event=>{setKind(event.target.value);setReport(undefined);}}>
        {Object.entries(csvKinds).map(([key,[title]])=><option key={key} value={key}>{t(title)}</option>)}
      </select></label>
      <p>{t('Први ред датотеке')} <code>{csvKinds[kind][1]}</code></p>
      <a download={kind+'.csv'} href={'data:text/csv;charset=utf-8,'+encodeURIComponent(csvKinds[kind][1]+'\n')}>{t('Преузми образац')}</a>
      {kind==='subjects' && <ul>{resource.data?.codebook.map(row=><li key={row.code}>{row.code} · {t(row.name)}</li>)}</ul>}
      <label>{t('CSV датотека')}<input type="file" accept=".csv,text/csv" required disabled={busy} onChange={event=>{
        setFile(event.target.files[0]);setReport(undefined);
      }}/></label>
      <label>{t('Кодирање')}<select value={encoding} disabled={busy} onChange={event=>{
        setEncoding(event.target.value);setReport(undefined);
      }}><option value="">{t('Аутоматски')}</option>
        {csvEncodings.map(value=><option key={value} value={value}>{value.toUpperCase()}</option>)}
      </select></label>
      {['pupils','guardians','members'].includes(kind) && <p>{t('Додатне колоне за разликовање ученика')} <code>job, birth_date</code></p>}
      {kind==='guardians' && <p>{t('Додатне колоне за име старатеља')} <code>guardian_first, guardian_last</code></p>}
      <button className="primary" disabled={busy}>{t('Прегледај увоз')}</button>
    </form>
    <ActionStatus t={t} action={action}/>
    {report && <section className="panel stack">
      <h2>{t(report.committed?'Извештај о увозу':'Преглед увоза')}</h2>
      <p>{t('Кодирање')} · {detected.toUpperCase()}</p>
      <Table t={t} headers={['Ред','Вредности','Исход']} rows={report.rows.map(row=>[row.line,
        Object.entries(row.values).map(([field,value])=><div key={field}>{field} · {['email','teacher','job'].includes(field)?value:t(value)}</div>),
        <span className={row.error?'import-error':undefined}>{t(reportLabels[row.error||row.action]||'Проверите ред')}
          {row.fields?.length?' · '+row.fields.join(', '):''}</span>])}/>
      {report.committed?<p role="status">{t('Број сачуваних редова')} · {report.applied}</p>:
        report.rows.some(row=>row.error)?<p>{t('Исправите означене редове и поново учитајте датотеку.')}</p>:
          <><p>{t(kind==='guardians'?'Потврдом се позиви припремају за слање.':'Потврдите упис ових редова.')}</p>
            <button className="primary" disabled={busy} onClick={()=>submit(content,true)}>{t('Потврди увоз')}</button></>}
    </section>}
  </>;
}

const roleLabels = { teacher:'Наставник',class_teacher:'Разредни старешина',pedagogue:'Стручна служба',secretary:'Секретар',
  coordinator:'Координатор',director:'Директор' };
function Staff({t,scope,school}) {
  const resource=useResource('staff',officeUrl('staff',scope));
  const hardware=useResource('staff',(school.director||school.coordinator)?officeUrl('hardware-requests',scope):null);
  const action=useOfficeAction(scope,()=>{resource.reload();hardware.reload();});
  const [user,setUser]=useState('');
  const [accessRequest,setAccessRequest]=useState();
  const [setupLink,setSetupLink]=useState();
  const data=resource.data;
  const people=data?.staff.map(row=>[row.id,name(row)])??[];
  const teacherOptions=data?.staff.filter(row=>row.roles.includes('teacher')).map(row=>[row.id,name(row)])??[];
  return <>
    <ResourceStatus t={t} resource={resource}/>
    {data && <section className="panel">
      <Table t={t} headers={['Име и презиме','Улоге','Норма']} rows={data.staff.map(row=>[
        name(row),row.roles.map(role=>roleLabels[role]).join(', '),row.workload===null?'—':Number(row.workload)+' %'])}/>
    </section>}
    {data && school.coordinator && <>
      <form className="panel stack" onSubmit={event=>{
        event.preventDefault();const form=new FormData(event.currentTarget);
        action.send('staff',{user,workload:Number(form.get('workload'))});
      }}>
        <h2>{t('Промена норме')}</h2>
        <Select t={t} name="user" label="Запослени" value={user} onChange={event=>setUser(event.target.value)} items={people}/>
        <label>{t('Норма у процентима')}<input name="workload" type="number" min="0" max="100" step="0.01"
          key={user} defaultValue={data.staff.find(row=>row.id===user)?.workload ?? ''} required/></label>
        <button disabled={action.busy}>{t('Сачувај норму')}</button>
      </form>
      <form className="panel stack" onSubmit={event=>{
        event.preventDefault();const form=new FormData(event.currentTarget);
        action.send('class-teacher',{ class:form.get('class'),user:form.get('user'),confirm:false });
      }}>
        <h2>{t('Постави разредног старешину')}</h2>
        <Select t={t} name="class" label="Одељење" items={data.classes.map(row=>[row.id,row.label])}/>
        <Select t={t} name="user" label="Наставник" items={teacherOptions}/>
        <p>{t('Директор посебно потврђује приступ здравственим подацима.')}</p>
        <button disabled={action.busy}>{t('Постави старешину')}</button>
      </form>
      <form className="panel stack" onSubmit={event=>{
        event.preventDefault();const form=new FormData(event.currentTarget);
        setAccessRequest({user:form.get('user'),action:form.get('action')});
      }}>
        <h2>{t('Приступни кључеви и опоравак налога')}</h2>
        <Select t={t} name="user" label="Запослени" items={people}/>
        <Select t={t} name="action" label="Радња" items={[['first_setup','Пошаљи везу за прво подешавање'],['print_setup','Одштампај везу за прво подешавање'],['hardware','Издај безбедносни кључ'],['recovery','Опоравак после губитка уређаја']]}/>
        <button disabled={action.busy}>{t('Припреми упутство')}</button>
        {accessRequest && <div className="stack">
          <p>{t(accessRequest.action==='recovery'?'Опоравак одјављује запосленог и поништава старе кључеве.':
            'Запослени ће добити везу за подешавање кључа.')}</p>
          <div className="actions"><button type="button" className="primary" disabled={action.busy} onClick={async ()=>{
            setSetupLink(undefined);
            const result=await action.send('access',accessRequest);
            if (result) {setSetupLink(result.link);setAccessRequest(undefined);}
          }}>{t('Потврди')}</button><button type="button" onClick={()=>setAccessRequest(undefined)}>{t('Одустани')}</button></div>
        </div>}
        {setupLink && <section className="setup-print stack">
          <p>{t('Веза за прво подешавање')}</p>
          <a href={setupLink}>{setupLink}</a>
          <button type="button" onClick={()=>window.print()}>{t('Штампај')}</button>
        </section>}
      </form>
    </>}
    {data && (school.director||school.coordinator) && <section className="panel stack">
      <h2>{t('Безбедносни кључеви управе')}</h2>
      {school.director&&<form className="stack" onSubmit={event=>{
        event.preventDefault();
        action.send('hardware-requests',{user:new FormData(event.currentTarget).get('user')});
      }}>
        <Select t={t} name="user" label="Налог управе" items={data.staff.filter(row=>row.roles.some(
          role=>['director','coordinator','secretary','pedagogue'].includes(role))).map(row=>[row.id,name(row)])}/>
        <button disabled={action.busy}>{t('Предложи издавање кључа')}</button>
      </form>}
      {hardware.data?.map(row=><div key={row.id} className="split">
        <span>{t(people.find(([id])=>id===row.user_id)?.[1]??'Налог управе')}</span>
        {row.can_approve?<button disabled={action.busy} onClick={()=>action.send('hardware-requests/approve',{request:row.id})}>
          {t('Одобри издавање кључа')}</button>:<span>{t('Чека координатора или школску управу')}</span>}
      </div>)}
      {school.director&&<><h2>{t('Приступ здравственим подацима')}</h2>
      <Table t={t} headers={['Одељење','Разредни старешина','Потврда']} rows={data.classes.filter(row=>row.class_teacher_id).map(row=>[
        row.label,people.find(([id])=>id===row.class_teacher_id)?.[1]??'—',row.confirmed?t('Потврђено'):
          <button disabled={action.busy} onClick={()=>action.send('class-teacher',{class:row.id,user:row.class_teacher_id,confirm:true})}>
            {t('Потврди приступ')} · {row.label}</button>])}/></>}
    </section>}
    <ActionStatus t={t} action={action}/>
  </>;
}

function Groups({t,scope,school,year}) {
  const resource=useResource('staff',officeUrl('groups',scope));
  const action=useOfficeAction(scope,resource.reload);
  const [classId,setClass]=useState('');
  const [groupId,setGroup]=useState('');
  const [pupil,setPupil]=useState('');
  const data=resource.data;
  const groups=data?.groups.filter(row=>row.class_id===classId)??[];
  const people=data?.pupils.filter(row=>row.class_id===classId)??[];
  const member=data?.members.find(row=>row.group_id===groupId && row.student_id===pupil);
  return <>
    <ResourceStatus t={t} resource={resource}/>
    {data && <section className="panel stack">
      <Select t={t} label="Одељење" value={classId} onChange={event=>{setClass(event.target.value);setGroup('');setPupil('');}}
        items={data.classes.map(row=>[row.id,row.label])}/>
      {classId && <Select t={t} wrap label="Група" value={groupId} onChange={event=>setGroup(event.target.value)}
        items={groups.map(row=>[row.id,row.name])} optional/>}
      {school.coordinator && classId && <form className="stack" key={groupId} onSubmit={async event=>{
        event.preventDefault();
        const result=await action.send('groups',{class:classId,id:groupId||undefined,name:new FormData(event.currentTarget).get('name')});
        if (result) setGroup(result.id);
      }}>
        <label>{t('Назив групе')}<input name="name" required maxLength={80} defaultValue={groups.find(row=>row.id===groupId)?.name}/></label>
        <button disabled={action.busy}>{t(groupId?'Сачувај назив':'Додај групу')}</button>
      </form>}
      {groupId && <>
        <Table t={t} headers={['Ученик','Од','До']} rows={data.members.filter(row=>row.group_id===groupId).map(row=>[
          people.find(person=>person.id===row.student_id)?name(people.find(person=>person.id===row.student_id)):'—',
          textDate(row.starts_on),textDate(row.ends_on)])}/>
        {school.coordinator && <form className="stack" onSubmit={event=>{
          event.preventDefault();const form=new FormData(event.currentTarget);
          action.send('group-members',{group:groupId,student:pupil,from:form.get('from'),to:form.get('to')||undefined});
        }}>
          <Select t={t} label="Ученик" value={pupil} onChange={event=>setPupil(event.target.value)}
            items={people.map(row=>[row.id,name(row)])}/>
          <div className="form-row" key={pupil+groupId}>
            <CalendarInput t={t} name="from" label="Члан од" defaultValue={member?.starts_on??year.starts_on}/>
            <CalendarInput t={t} name="to" label="Члан до" required={false} defaultValue={member?.ends_on??''}/>
          </div>
          <button disabled={action.busy}>{t('Сачувај чланство')}</button>
        </form>}
      </>}
    </section>}
    <ActionStatus t={t} action={action}/>
  </>;
}

const weekdays=['Понедељак','Уторак','Среда','Четвртак','Петак','Субота','Недеља'];
const dayKinds={school:'Настава',holiday:'Без наставе',saturday_as:'Радна субота'};
function Calendar({t,scope,school,year}) {
  const resource=useResource('staff',officeUrl('calendar',scope));
  const proposals=useResource('staff',officeUrl('calendar/proposals',scope));
  const action=useOfficeAction(scope,()=>{resource.reload();proposals.reload();});
  const [day,setDay]=useState(()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Belgrade'}).format(new Date()));
  const [kind,setKind]=useState('school');
  const data=resource.data;
  const month=day.slice(0,7);
  const first=month+'-01';
  const date=new Date(first+'T12:00Z');
  const offset=(date.getUTCDay()+6)%7;
  const dates=Array.from({length:42},(_,index)=>withDays(first,index-offset));
  const changeDay=value=>{setDay(value);setKind(data?.find(row=>row.day===value)?.kind??'school');};
  function keyboard(event,value) {
    const movement={ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7}[event.key];
    if (!movement) return;
    event.preventDefault();
    const next=withDays(value,movement);
    changeDay(next);
    requestAnimationFrame(()=>document.getElementById('calendar-'+next)?.focus());
  }
  const monthTitle=new Intl.DateTimeFormat('sr-Cyrl',{month:'long',year:'numeric',timeZone:'UTC'}).format(date);
  return <>
    <ResourceStatus t={t} resource={resource}/>
    {data && <section className="panel stack">
      <div className="split"><button aria-label={t('Претходни месец')} onClick={()=>changeDay(withDays(first,-1))}>‹</button>
        <h2>{t(monthTitle)}</h2><button aria-label={t('Следећи месец')} onClick={()=>changeDay(withDays(first,32).slice(0,7)+'-01')}>›</button></div>
      <table className="school-calendar" aria-label={t('Календар')}>
        <thead><tr>{weekdays.map(item=><th scope="col" key={item} aria-label={t(item)}>{t(item).slice(0,2)}</th>)}</tr></thead>
        <tbody>{Array.from({length:6},(_,week)=><tr key={week}>{dates.slice(week*7,week*7+7).map(value=>{
          const row=data.find(item=>item.day===value);
          return <td key={value}><button type="button" id={'calendar-'+value} tabIndex={value===day?0:-1}
            aria-pressed={value===day} className={row?.local?'accent':undefined}
            aria-label={t([textDate(value),row&&dayKinds[row.kind],row&&(row.local?'Школска измена':'Национални календар')].filter(Boolean).join(' · '))}
            onKeyDown={event=>keyboard(event,value)} onClick={()=>changeDay(value)}>{Number(value.slice(-2))}{row?.local?' •':''}</button></td>;
        })}</tr>)}</tbody>
      </table>
      <p>{textDate(day)} · {t(data.find(row=>row.day===day)?.local?'Школска измена':'Национални календар')}</p>
      {school.coordinator && <form className="stack" onSubmit={event=>{
        event.preventDefault();const form=new FormData(event.currentTarget);
        action.send('calendar',{date:day,kind,weekday:kind==='saturday_as'?Number(form.get('weekday')):undefined});
      }}>
        <CalendarInput t={t} value={day} min={year.starts_on} max={year.ends_on} onChange={event=>{if (event.target.value) changeDay(event.target.value);}}/>
        <Select t={t} label="Врста дана" value={kind} onChange={event=>setKind(event.target.value)} items={Object.entries(dayKinds)}/>
        {kind==='saturday_as' && <Select t={t} name="weekday" label="Распоред за дан" items={weekdays.slice(0,5).map((text,index)=>[index+1,text])}/>}
        <div className="actions"><button className="primary" disabled={action.busy}>{t('Сачувај измену')}</button>
          {data.some(row=>row.day===day&&row.local)&&<button type="button" disabled={action.busy}
            onClick={()=>action.send('calendar/remove',{date:day})}>{t('Врати национални календар')}</button>}</div>
      </form>}
    </section>}
    {proposals.data?.length>0 && <section className="panel stack">
      <h2>{t('Предлози за измену календара')}</h2>
      <Table t={t} headers={['Датум','Врста дана','Предложени рок','Одобрење']} rows={proposals.data.map(row=>[
        textDate(row.day),dayKinds[row.kind]??'Врати национални календар',
        <div>{row.old_first!==row.new_first && <p>{t('Почетак наставе')} · {textDate(row.new_first)}</p>}
          <p>{textDate(row.new_opens)} – {textDate(row.new_closes)}</p></div>,
        school.director && !row.own?<button onClick={()=>action.send('calendar/approve',{id:row.id})} disabled={action.busy}>
          {t('Одобри измену')} · {textDate(row.day)}</button>:t('Чека одобрење'),
      ])}/>
    </section>}
    <ActionStatus t={t} action={action}/>
  </>;
}

const shifts={morning:'Смена А',afternoon:'Смена Б'};
function Timetable({t,scope,school,year}) {
  const resource=useResource('staff',officeUrl('timetable',scope));
  const action=useOfficeAction(scope,resource.reload);
  const [dimension,setDimension]=useState('class_id');
  const [filter,setFilter]=useState('');
  const [shift,setShift]=useState('morning');
  const [weekday,setWeekday]=useState(1);
  const [edit,setEdit]=useState();
  const [publish,setPublish]=useState(false);
  const [active,setActive]=useState([1,1]);
  const data=resource.data;
  if (!data) return <ResourceStatus t={t} resource={resource}/>;
  const map=new Map(data.assignments.map(row=>[row.id,row]));
  const options=dimension==='room'?data.slots.filter(row=>row.room).map(row=>[row.room,row.room]):
    data.assignments.map(row=>[row[dimension],dimension==='class_id'?row.label:name(row)]);
  const filters=Array.from(new Map(options));
  const option=filters.some(([id])=>id===filter)?filter:filters[0]?.[0];
  const visible=data.slots.filter(row=>(row.shift===shift||!row.shift) && (!option ||
    (dimension==='room'?row.room:map.get(row.assignment_id)?.[dimension])===option));
  const cells=new Map();
  for (const row of visible) {
    const key=row.weekday+':'+row.period_no;
    cells.set(key,[...(cells.get(key)??[]),row]);
  }
  function keyboard(event,day,period) {
    const delta={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
    if (!delta) return;
    event.preventDefault();
    const next=[Math.min(6,Math.max(1,day+delta[0])),Math.min(12,Math.max(0,period+delta[1]))];
    setActive(next);
    requestAnimationFrame(()=>document.getElementById('slot-'+next.join('-'))?.focus());
  }
  const assignmentText=row=>[row.label,row.subject,name(row),row.group_name].filter(Boolean).join(' · ');
  function slotText(slot) {
    const row=map.get(slot.assignment_id);
    return row?[row.short_name,row.first_name[0]+'. '+row.last_name,row.group_name,slot.room].filter(Boolean).join(' · '):'—';
  }
  return <>
    <ResourceStatus t={t} resource={resource}/>
    <section className="panel stack">
      <div className="form-row">
        <Select t={t} label="Приказ" value={dimension} onChange={event=>{setDimension(event.target.value);setFilter('');}}
          items={Object.entries({class_id:'По одељењу',teacher_id:'По наставнику',room:'По учионици'})}/>
        {filters.length>0&&<Select t={t} wrap label="Избор приказа" value={option} items={filters} onChange={event=>setFilter(event.target.value)}/>}
        <Select t={t} label="Смена" value={shift} items={Object.entries(shifts)} onChange={event=>setShift(event.target.value)}/>
      </div>
      <p>{t('Последња објављена верзија')} · {data.version||'—'}</p>
      <table className="timetable-grid" aria-label={t('Недељни распоред')}>
        <thead><tr><th scope="col">{t('Час')}</th>{weekdays.slice(0,6).map(day=><th scope="col" key={day}>{t(day)}</th>)}</tr></thead>
        <tbody>{Array.from({length:13},(_,period)=><tr key={period}><th scope="row">{period}</th>{weekdays.slice(0,6).map((day,index)=>{
          const dayNo=index+1;
          const slots=cells.get(dayNo+':'+period)??[];
          const title=slots.map(slotText).join(' / ')||'Слободно';
          return <td key={day}>{school.coordinator?<button id={'slot-'+dayNo+'-'+period}
            tabIndex={active[0]===dayNo&&active[1]===period?0:-1}
            onKeyDown={event=>keyboard(event,dayNo,period)} onClick={()=>setEdit({weekday:dayNo,period_no:period})}
            aria-label={t(day)+' · '+t('Час')+' '+period+' · '+t(title)}>{t(title)}</button>:t(title)}</td>;
        })}</tr>)}</tbody>
      </table>
      <div className="timetable-day stack">
        <Select t={t} label="Дан" value={weekday} items={weekdays.slice(0,6).map((day,index)=>[index+1,day])}
          onChange={event=>setWeekday(Number(event.target.value))}/>
        <Table t={t} headers={['Час','Распоред','Измене']} rows={Array.from({length:13},(_,period)=>[
          period,(cells.get(weekday+':'+period)??[]).map(slotText).join(' / ')||'—',
          school.coordinator?<button onClick={()=>setEdit({weekday,period_no:period})}>{t('Уреди')} · {period}</button>:'—',
        ])}/>
      </div>
      {school.coordinator && <div className="actions">
        <button onClick={()=>setEdit({weekday,period_no:1})}>{t('Додај термин')}</button>
        <button onClick={()=>setPublish(true)}>{t('Објави распоред')}</button>
      </div>}
      {publish && <div className="stack"><p>{t('Ова верзија распореда ће бити видљива породицама.')}</p>
        <div className="actions"><button className="primary" disabled={action.busy} onClick={async ()=>{
          if (await action.send('timetable/publish',{})) setPublish(false);
        }}>{t('Потврди објаву')}</button><button onClick={()=>setPublish(false)}>{t('Одустани')}</button></div></div>}
    </section>
    {edit && <form className="panel stack" key={edit.id??edit.weekday+':'+edit.period_no} onSubmit={async event=>{
      event.preventDefault();const form=new FormData(event.currentTarget);
      if (await action.send('timetable',{id:edit.id,assignment:form.get('assignment'),weekday:Number(form.get('weekday')),
        period:Number(form.get('period')),shift,room:form.get('room').trim()||undefined,
        from:form.get('from'),to:form.get('to')||undefined})) setEdit(undefined);
    }}>
      <h2>{t(edit.id?'Измена термина':'Нови термин')}</h2>
      {!edit.id && (cells.get(edit.weekday+':'+edit.period_no)??[]).map(row=><button type="button" key={row.id}
        onClick={()=>setEdit(row)}>{t('Уреди')} · {t(slotText(row))}</button>)}
      <Select t={t} wrap label="Задужење" name="assignment" items={data.assignments.map(row=>[row.id,assignmentText(row)])}
        value={edit.assignment_id} onChange={event=>setEdit({...edit,assignment_id:event.target.value})}/>
      <div className="form-row">
        <label>{t('Дан')}<select name="weekday" defaultValue={edit.weekday}>{weekdays.slice(0,6).map((day,index)=>
          <option key={day} value={index+1}>{t(day)}</option>)}</select></label>
        <label>{t('Час')}<input type="number" min="0" max="12" name="period" required defaultValue={edit.period_no}/></label>
        <label>{t('Учионица')}<input name="room" maxLength={80} defaultValue={edit.room??''}/></label>
      </div>
      <div className="form-row">
        <CalendarInput t={t} name="from" label="Важи од" min={year.starts_on} max={year.ends_on} defaultValue={edit.valid_from??year.starts_on}/>
        <CalendarInput t={t} name="to" label="Важи до" min={year.starts_on} max={year.ends_on} required={false} defaultValue={edit.valid_to??''}/>
      </div>
      <div className="actions"><button className="primary" disabled={action.busy}>{t('Сачувај термин')}</button>
        {edit.id&&<button type="button" disabled={action.busy} onClick={async ()=>{
          if (await action.send('timetable/remove',{id:edit.id})) setEdit(undefined);
        }}>{t('Уклони термин')}</button>}
        <button type="button" onClick={()=>setEdit(undefined)}>{t('Одустани')}</button></div>
    </form>}
    <ActionStatus t={t} action={action}/>
  </>;
}

const dashboardColumns={
  lessons:['Одељење','Предмет','Датум','Час'],grades:['Одељење','Предмет','Ученик','Број оцена','Најмање'],
  absences:['Одељење','Ученик','Датум','Час'],requests:['Захтев','Поднет'],
};
function HardwareOffice({t,scope}) {
  const resource=useResource('staff',officeUrl('hardware-requests',scope));
  const action=useOfficeAction(scope,resource.reload);
  return <section className="panel stack"><ResourceStatus t={t} resource={resource}/>
    <ActionStatus t={t} action={action}/>
    {resource.data?.length===0&&<p>{t('Нема захтева за одобрење.')}</p>}
    {resource.data?.map(row=><div key={row.id} className="split"><span>{t(row.label||'Налог управе')}</span>
      {row.can_approve?<button disabled={action.busy} onClick={()=>action.send('hardware-requests/approve',{request:row.id})}>
        {t('Одобри издавање кључа')}</button>:<span>{t('Потребан је други одобравалац.')}</span>}</div>)}
  </section>;
}

function Dashboard({t,scope,go}) {
  const [metric,setMetric]=useState('');
  const totals=useResource('staff',officeUrl('dashboard',scope));
  const details=useResource('staff',metric&&metric!=='teachers'?officeUrl('dashboard',scope,{metric}):null);
  const teachers=useResource('staff',metric==='teachers'?officeUrl('teacher-summary',scope):null);
  const detailRows=details.data?.map(row=>{
    if (metric==='lessons') return [row.label,row.subject,textDate(row.day),row.period_no];
    if (metric==='grades') return [row.label,row.subject,name(row),row.total,row.required];
    if (metric==='absences') return [row.label,name(row),textDate(row.day),row.period_no];
    return [row.kind==='council'?'Поновно отварање полугодишта':row.action==='delete'?'Брисање записа':'Исправка записа',textDate(row.created_at)];
  })??[];
  return <>
    <ResourceStatus t={t} resource={totals}/>
    {totals.data&&<div className="assignment-grid">{Object.entries(metrics).map(([key,title])=>
      <button key={key} className="panel office-tile" aria-pressed={metric===key} onClick={()=>setMetric(key)}>
        <strong>{totals.data[key]>1000?'1000+':totals.data[key]}</strong>{t(title)}</button>)}
      <button className="panel office-tile" aria-pressed={metric==='teachers'} onClick={()=>setMetric('teachers')}>{t('Преглед свих наставника')}</button></div>}
    {metric==='teachers'&&<section className="panel stack"><h2>{t('Преглед свих наставника')}</h2>
      <ResourceStatus t={t} resource={teachers}/>
      {teachers.data&&<Table t={t} headers={['Наставник','Задужења','Одељења','Уписани часови']}
        rows={teachers.data.map(row=>[name(row),row.assignments,row.classes,row.lessons])}/>}
    </section>}
    {metric&&metric!=='teachers'&&<section className="panel stack"><h2>{t(metrics[metric])}</h2><ResourceStatus t={t} resource={details}/>
      {details.data?.length===1000 && <p>{t('Списак приказује највише 1000 записа.')}</p>}
      {details.data&&<Table t={t} headers={dashboardColumns[metric]} rows={detailRows}/>}
      {metric==='requests'&&<div className="actions"><button onClick={()=>go('changes')}>{t('Захтеви за измену')}</button>
        <button onClick={()=>go('council-admin')}>{t('Управљање полугодиштима')}</button></div>}
    </section>}
  </>;
}

function Inspection({t,scope,school}) {
  const resource=useResource('staff',officeUrl('inspection',scope));
  const action=useOfficeAction(scope,resource.reload);
  const [reply,setReply]=useState('');
  return <>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data&&school.region&&<form className="panel stack" onSubmit={async event=>{
      event.preventDefault();const target=event.currentTarget,form=new FormData(target);
      if (await action.send('inspection',{class:form.get('class'),note:form.get('note')})) target.reset();
    }}>
      <h2>{t('Нова напомена са прегледа')}</h2>
      <Select t={t} name="class" label="Одељење" items={resource.data.classes.map(row=>[row.id,row.label])}/>
      <Note t={t} required/>
      <button className="primary" disabled={action.busy}>{t('Упиши напомену')}</button>
    </form>}
    {resource.data?.remarks.length===0&&<p>{t('Нема напомена са прегледа.')}</p>}
    {resource.data?.remarks.map(row=><article className="panel stack" key={row.id}>
      <h2>{row.label} · {textDate(row.created_at)}</h2><p>{t(row.body)}</p>
      {row.replies.map(item=><p key={item.id}><strong>{t('Одговор школе')} · {textDate(item.created_at)}</strong><br/>{t(item.body)}</p>)}
      {(school.coordinator||school.director||school.pedagogue) && (reply===row.id?<form className="stack" onSubmit={async event=>{
        event.preventDefault();if (await action.send('inspection/reply',{remark:row.id,note:new FormData(event.currentTarget).get('note')})) setReply('');
      }}><Note t={t} label="Одговор" required/><button className="primary" disabled={action.busy}>{t('Пошаљи одговор')}</button></form>:
        <button onClick={()=>setReply(row.id)}>{t('Одговори')}</button>)}
    </article>)}
    <ActionStatus t={t} action={action}/>
  </>;
}

function Support({t,scope}) {
  const students=useResource('staff',officeUrl('support',scope));
  const [pupil,setPupil]=useState('');
  const notes=useResource('staff',pupil?officeUrl('support/notes',scope,{student:pupil}):null);
  const action=useOfficeAction(scope,()=>{students.reload();notes.reload();});
  const data=students.data;
  const person=data?.find(row=>row.id===pupil);
  return <>
    <ResourceStatus t={t} resource={students}/>
    {data && <section className="panel stack">
      <Select t={t} wrap label="Ученици" value={pupil} onChange={event=>setPupil(event.target.value)}
        items={data.map(row=>[row.id,[name(row),row.label,row.flagged?'За праћење':null].filter(Boolean).join(' · ')])}/>
      {person&&<p>{t(name(person))} · {t('Ниво ИОП-а')} {person.iop_level??'—'}</p>}
    </section>}
    {person&&<section className="panel stack">
      <h2>{t('Поверљиве белешке')}</h2><ResourceStatus t={t} resource={notes}/>
      {notes.data&&<Table t={t} headers={['Датум','Белешка']} rows={notes.data.map(row=>[textDate(row.created_at),row.body])}/>}
      <form className="stack" key={pupil} onSubmit={async event=>{
        event.preventDefault();const target=event.currentTarget,form=new FormData(target);
        if (await action.send('support',{student:pupil,flagged:form.has('flagged'),note:form.get('note')})) target.reset();
      }}>
        <Note t={t} label="Нова поверљива белешка" required/>
        <label className="check"><input type="checkbox" name="flagged" defaultChecked={person.flagged}/>{t('Потребно праћење')}</label>
        <button className="primary" disabled={action.busy}>{t('Сачувај белешку')}</button>
      </form>
    </section>}
    <ActionStatus t={t} action={action}/>
  </>;
}
