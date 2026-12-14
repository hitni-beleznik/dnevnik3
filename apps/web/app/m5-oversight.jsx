'use client';
import { useEffect,useState } from 'react';
import { codebook } from '../../../packages/domain/codebook.mjs';
import { api } from './client.mjs';
import { DiffView } from './m3-audit.jsx';
import { Select,Table,textDate } from './m3-office.jsx';
import { ResourceStatus,Screen,termLabel,useResource } from './m2-shared.jsx';

const regionTitle='Преглед школске управе';
const ministryTitle='Преглед Министарства';
const metrics={
  pupils:'Ученици',logged:'Уписани часови',planned:'Планирани часови',under_minimum:'Ученици са премало оцена',
  unjustified:'Неоправдани изостанци',closed:'Закључена одељења',classes:'Одељења',
  pending_exams:'Испити на чекању',open_remarks:'Примедбе без одговора',
};
const levels=[['primary','Основна'],['secondary','Средња'],['other','Друга']];
const local=(path,filters)=>'/oversight'+path+'?'+new URLSearchParams(filters);
const sensitive=new Set(['pupils','under_minimum','unjustified','pending_exams']);
const hiddenReason='Мање од 5 ученика, или скоро сви у малој групи; скривено ради заштите приватности';
const formatted=(row,key,t)=>row.structural_zero&&row[key]===0&&sensitive.has(key)
  ? '—' : row[key]==null?<span title={t(hiddenReason)}>{t('скривено')}</span>
  : new Intl.NumberFormat('sr-RS').format(row[key]);

function usePendingAge(resource) {
  const pending = Boolean(resource.data?.pending_since);
  const {reload} = resource;
  useEffect(()=>{
    if (!pending) return;
    const refresh = setInterval(reload,15000);
    return ()=>clearInterval(refresh);
  },[pending,reload]);
}

function Disclosure({t,updated}) {
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    const clock=setInterval(()=>setNow(Date.now()),30000);
    return ()=>clearInterval(clock);
  },[]);
  const minutes=updated?Math.max(0,Math.floor((now-Date.parse(updated))/60000)):null;
  return <div className="muted">
    <p>{t('Бројеви ученика, изостанака и испита заокружени на 5 ради заштите приватности')}</p>
    <p>{t(hiddenReason)}</p>
    {minutes!==null&&
      <p>{t('Ажурирано пре')} {minutes} {t('мин')}</p>}
  </div>;
}

function Tiles({t,values}) {
  return <dl className="m5-tiles">{Object.entries(metrics).map(([key,label])=><div className="panel" key={key}>
    <dt>{t(label)}</dt><dd>{formatted(values,key,t)}</dd>
  </div>)}</dl>;
}

export function Oversight({t,view,navigate,onBack,context,school,latin}) {
  const ministry=view!=='region';
  const [regionChoice,setRegion]=useState('');
  const [yearChoice,setYear]=useState('');
  const [term,setTerm]=useState('1');
  const info=useResource('staff','/oversight');
  const years=info.data?.years??[];
  const regions=info.data?.regions??[];
  const region=regions.find(r=>r.id===regionChoice)??regions[0];
  const year=years.find(y=>y.id===yearChoice)?.id??years.find(y=>y.current)?.id??years[0]?.id;
  const title={region:regionTitle,national:ministryTitle,'national-calendar':'Државни календар',
    codebooks:'Шифарници','school-codebooks':'Усвајање шифарника'}[view];
  return <Screen className="m4-page m5-oversight" t={t} onBack={onBack} title={title} context={view==='region'?region?.name:school?.name}>
    <ResourceStatus t={t} resource={info}/>
    {year && <section className="panel stack">
      <div className="form-row">
        {view==='region'&&regions.length>1&&<Select t={t} label="Школска управа" items={regions.map(r=>[r.id,r.name])}
          value={region.id} onChange={event=>setRegion(event.target.value)} wrap/>}
        <Select t={t} label="Школска година" items={years.map(y=>[y.id,y.label])} value={year}
          onChange={event=>setYear(event.target.value)} wrap/>
        {['national','region'].includes(view)&&<Select t={t} label="Полугодиште"
          items={['1','2'].map(n=>[n,termLabel(n)])} value={term} onChange={event=>setTerm(event.target.value)} wrap/>}
      </div>
      {view==='national'&&<div className="actions">
        <button onClick={()=>navigate({view:'codebooks'})}>{t('Шифарници')}</button>
        <button onClick={()=>navigate({view:'national-calendar'})}>{t('Државни календар')}</button>
      </div>}
    </section>}
    {year&&view==='region'&&region&&<Region key={region.id+year+term} t={t} region={region.id} period={{year,term}} latin={latin}/>}
    {year&&view==='national'&&info.data?.ministry&&<National key={year+term} t={t} period={{year,term}}/>}
    {year&&view==='national-calendar'&&info.data?.ministry&&<NationalCalendar t={t} year={year}/>}
    {year&&view==='codebooks'&&info.data?.ministry&&<Codebooks key={year} t={t} year={year} ministry={ministry}/>}
    {year&&view==='school-codebooks'&&context.school&&<Codebooks key={year+context.school} t={t} year={year} school={context.school}/>}
  </Screen>;
}

function Region({t,region,period,latin}) {
  const [level,setLevel]=useState('');
  const [city,setCity]=useState('');
  const [selected,setSelected]=useState('');
  const [page,setPage]=useState(0);
  const path='/region/'+region;
  const directory=useResource('staff',local(path,period));
  usePendingAge(directory);
  const cities=[...new Set(directory.data?.schools.map(row=>row.city).filter(Boolean))].sort();
  const filters={...period,...(level&&{level}),...(city&&{city})};
  const schools=(directory.data?.schools??[]).filter(row=>(!level||level===row.level)&&(!city||city===row.city));
  const school=schools.find(row=>row.id===selected);
  const detail=useResource('staff',school?local(path+'/school/'+school.id,period):null);
  const pageSize=25;
  const total={...directory.data?.total,structural_zero:directory.data?.structural_zero};
  return <>
    <ResourceStatus t={t} resource={directory}/>
    {directory.data&&<>
      <div className="panel form-row">
        <Select t={t} label="Врста школе" items={levels} value={level} onChange={event=>{setLevel(event.target.value);setPage(0);}} optional wrap/>
        <Select t={t} label="Општина" items={cities.map(city=>[city,city])} value={city} onChange={event=>{setCity(event.target.value);setPage(0);}} optional wrap/>
        <a className="document-download" href={'/api/v1'+local(path,{...filters,format:'csv',script:latin?'latn':'cyrl'})}>{t('Преузми CSV')}</a>
      </div>
      <Disclosure t={t} updated={directory.data.pending_since}/>
      <Tiles t={t} values={school?{
        ...school,logged:Math.round(school.logged/5)*5,planned:Math.round(school.planned/5)*5,
      }:total}/>
      {school&&<section className="panel stack">
        <h2>{t(school.name)}</h2>
        <button onClick={()=>setSelected('')}>{t('Све школе')}</button>
        <h3>{t('Примедбе на прегледу дневника')}</h3>
        <ResourceStatus t={t} resource={detail}/>
        {detail.data&&<Table t={t} headers={['Датум','Стање']} rows={detail.data.remarks.map(r=>[
          textDate(r.created_day),t(r.replied?'Одговорено':'Чека одговор')])}/>}
      </section>}
      {!school&&<>
        <Table t={t} headers={['Школа','Општина',...Object.values(metrics)]}
          rows={schools.slice(page*pageSize,(page+1)*pageSize).map(row=>[
            <button key={row.id} onClick={()=>setSelected(row.id)}>{t(row.name)}</button>,
            row.city??'—',...Object.keys(metrics).map(key=>formatted(row,key,t))])}/>
        {schools.length>pageSize&&<div className="actions">
          <button disabled={page===0} onClick={()=>setPage(page-1)}>{t('Претходна страна')}</button>
          <span>{page*pageSize+1}–{Math.min(schools.length,(page+1)*pageSize)} / {schools.length}</span>
          <button disabled={(page+1)*pageSize>=schools.length} onClick={()=>setPage(page+1)}>{t('Следећа страна')}</button>
        </div>}
      </>}
    </>}
  </>;
}

function National({t,period}) {
  const resource=useResource('staff',local('/national',period));
  usePendingAge(resource);
  return <>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data&&<>
      <Disclosure t={t} updated={resource.data.pending_since}/>
      <Tiles t={t} values={{...resource.data.total,structural_zero:resource.data.structural_zero}}/>
      <Table t={t} headers={['Школска управа',...Object.values(metrics)]} rows={resource.data.regions.map(row=>[
        t(row.name),...Object.keys(metrics).map(key=>formatted({...row.metrics,structural_zero:row.structural_zero},key,t))])}/>
    </>}
  </>;
}

function NationalCalendar({t,year}) {
  const resource=useResource('staff',local('/calendar',{year}));
  const kinds={school:'Наставни дан',holiday:'Ненаставни дан',saturday_as:'Радна субота'};
  return <><ResourceStatus t={t} resource={resource}/>
    {resource.data&&<Table t={t} headers={['Датум','Врста дана','Редни број дана у недељи']}
      rows={resource.data.map(row=>[textDate(row.day),t(kinds[row.kind]),row.follows_weekday??'—'])}/>}
  </>;
}

const starter={
  subjects:[{code:'MAT',name:'Математика',numeric:true}],
  profiles:[{code:'OSN',name:'Основна школа',level:'primary',duration:8}],
  curricula:[{subject:'MAT',profile:'OSN',grade:4,weeklyHours:1,minimumGrades:2}],
  gradeTypes:[{code:'ORAL',name:'Усмено'}],
  behaviourScales:[{code:'OSN',name:'Владање',values:['Незадовољавајуће','Задовољавајуће','Добро','Врло добро','Примерно']}],
};
const catalogs={subjects:'Предмети',profiles:'Профили',curricula:'Наставни план',gradeTypes:'Врсте оцена',behaviourScales:'Скале владања'};
const codebookErrors={
  codebook_year_begun:'Школска година је већ почела.',
  codebook_label_taken:'Верзија са овом ознаком већ постоји.',
  codebook_wrong_year:'Ова верзија не припада изабраној школској години.',
};
const editorFields={
  code:'Шифра',name:'Назив',numeric:'Бројчано оцењивање',profile:'Профил',grade:'Разред',
  level:'Врста школе',duration:'Трајање у годинама',values:'Вредности',
  subject:'Предмет',weeklyHours:'Часова недељно',minimumGrades:'Најмањи број оцена',action:'Радње',
};

function jsonFieldPosition(raw,wanted) {
  const tokens=raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+/gu);
  let token=tokens.next().value;
  const advance=()=>{token=tokens.next().value;};
  let position=0;
  function scan(path) {
    if (path.every((part,index)=>part===wanted[index])) position=token.index;
    const type=token[0];
    advance();
    if (type==='{'||type==='[') {
      let index=0;
      const end=type==='{'?'}':']';
      while (token[0]!==end) {
        const part=type==='{'?JSON.parse(token[0]):index++;
        if (type==='{') {advance();advance();}
        scan([...path,part]);
        if (token[0]===',') advance();
      }
      advance();
    }
  }
  scan([]);
  return position;
}

const editableCatalogs=[
  ['subjects',['code','name','numeric'],{code:'',name:'',numeric:true},'Додај предмет'],
  ['profiles',['code','name','level','duration'],{code:'',name:'',level:'primary',duration:8},'Додај профил'],
  ['curricula',['profile','grade','subject','weeklyHours','minimumGrades'],
    {profile:'',grade:1,subject:'',weeklyHours:1,minimumGrades:2},'Додај ред наставног плана'],
  ['gradeTypes',['code','name'],{code:'',name:''},'Додај врсту оцене'],
  ['behaviourScales',['code','name','values'],{code:'',name:'',values:['']},'Додај скалу владања'],
];

function CatalogTables({t,entries,update}) {
  const [focus,setFocus]=useState(null);
  function edit(key,index,field,value) {
    update({...entries,[key]:entries[key].map((row,position)=>position===index?{...row,[field]:value}:row)});
  }
  function changeRows(key,rows,index) {
    setFocus({key,index});
    update({...entries,[key]:rows});
  }
  function input(key,index,field) {
    const row=entries[key][index];
    const label=t(catalogs[key])+' '+(index+1)+' · '+t(editorFields[field]);
    const autofocus=focus?.key===key&&focus?.index===index&&['code','profile'].includes(field);
    if (field==='numeric') return <input aria-label={label} type="checkbox" checked={row[field]}
      onChange={event=>edit(key,index,field,event.target.checked)}/>;
    if (field==='profile'||field==='subject') {
      const options=entries[field==='profile'?'profiles':'subjects'];
      return <select aria-label={label} value={row[field]} ref={element=>{
        if (element&&autofocus) {element.focus();setFocus(null);}
      }} onChange={event=>edit(key,index,field,event.target.value)}>
        <option value="">{t('Изаберите')}</option>
        {options.map((item,position)=><option key={position} value={item.code}>{item.code} · {t(item.name)}</option>)}
      </select>;
    }
    if (field==='level') return <select aria-label={label} value={row.level}
      onChange={event=>edit(key,index,field,event.target.value)}>
      {levels.map(([value,name])=><option key={value} value={value}>{t(name)}</option>)}
    </select>;
    if (field==='values') return <div className="stack">
      {row.values.map((value,position)=><div className="form-row" key={position}>
        <input aria-label={label+' '+(position+1)} value={value} maxLength={120} onChange={event=>
          edit(key,index,field,row.values.map((prior,i)=>i===position?event.target.value:prior))}/>
        <button type="button" disabled={row.values.length===1} aria-label={t('Уклони вредност')+' '+(position+1)}
          onClick={()=>edit(key,index,field,row.values.filter((_,i)=>i!==position))}>{t('Уклони')}</button>
      </div>)}
      <button type="button" disabled={row.values.length>=20}
        onClick={()=>edit(key,index,field,[...row.values,''])}>{t('Додај вредност')}</button>
    </div>;
    const number=['grade','duration','weeklyHours','minimumGrades'].includes(field);
    return <input aria-label={label} type={number?'number':'text'} min={number?1:undefined}
      step={field==='weeklyHours'?'any':number?1:undefined} value={row[field]??''}
      ref={element=>{if (element&&autofocus) {element.focus();setFocus(null);}}}
      onChange={event=>edit(key,index,field,number&&event.target.value!==''?Number(event.target.value):
        field==='minimumGrades'?undefined:event.target.value)}/>;
  }
  return editableCatalogs.map(([key,fields,empty,addLabel])=>
    <section key={key} className="stack">
      <h2>{t(catalogs[key])}</h2>
      <Table t={t} headers={[...fields.map(field=>editorFields[field]),editorFields.action]}
        rows={entries[key].map((_row,index)=>[...fields.map(field=>input(key,index,field)),
          <button type="button" aria-label={t('Уклони ред')+' · '+t(catalogs[key])+' '+(index+1)}
            onClick={()=>changeRows(key,entries[key].filter((_,position)=>position!==index),Math.max(0,index-1))}>{t('Уклони')}</button>])}/>
      <div><button type="button" ref={element=>{
        if (element && focus?.key===key && entries[key].length===0) {element.focus();setFocus(null);}
      }} onClick={()=>changeRows(key,[...entries[key],empty],entries[key].length)}>
        {t(addLabel)}</button></div>
    </section>);
}

const renderEntry=(row,t)=>row.weeklyHours!==undefined
  ? [row.profile,row.grade,row.subject,row.weeklyHours+' '+t('часова недељно'),row.minimumGrades===undefined?t('Према броју часова'):row.minimumGrades+' '+t('оцена')].join(' · ')
  : [row.code,t(row.name),...(row.values??[]).map(t)].join(' · ');

function Codebooks({t,year,ministry,school}) {
  const resource=useResource('staff',local('/codebooks',{year,...(school&&{school})}));
  const versions=resource.data?.versions??[];
  const [choice,choose]=useState('');
  const [table,setTable]=useState(starter);
  const [issue,setIssue]=useState(null);
  const [raw,setRaw]=useState(JSON.stringify(starter,null,2));
  const [name,setName]=useState('');
  const [draft,setDraft]=useState(null);
  const [status,setStatus]=useState('');
  const [busy,setBusy]=useState(false);
  const [comparison,setComparison]=useState(false);
  const version=versions.find(row=>row.id===choice)??versions[0];
  const content=draft??version?.entries;
  const prior=draft?version:versions[versions.indexOf(version)+1];

  function preview(event) {
    event.preventDefault();
    const source=event.nativeEvent.submitter?.value==='json'?raw:JSON.stringify(table,null,2);
    setDraft(null);
    setIssue(null);
    setStatus('');
    let entries;
    try {entries=JSON.parse(source);}
    catch (error) {
      const offset=Number(error.message.match(/position (\d+)/u)?.[1]??source.length);
      setIssue({line:source.slice(0,offset).split('\n').length,field:'JSON'});
      return;
    }
    const parsed=codebook.safeParse(entries);
    if (!parsed.success) {
      const first=parsed.error.issues[0];
      const path=first.code==='unrecognized_keys'?[...first.path,first.keys[0]]:first.path;
      const offset=jsonFieldPosition(source,path);
      setIssue({line:source.slice(0,offset).split('\n').length,field:path.join('.')||'JSON'});
      return;
    }
    setRaw(JSON.stringify(parsed.data,null,2));
    setTable(parsed.data);
    setDraft(parsed.data);
  }

  async function submit(adopt) {
    setBusy(true);
    setStatus('');
    try {
      const path=adopt?'/codebooks/adopt':'/codebooks';
      const body=adopt?{year,school,version:version.id}:{year,version:name,entries:draft};
      const response=await api('staff','/oversight'+path,{method:'POST',body});
      choose(response.id);
      setDraft(null);
      resource.reload();
      setStatus(adopt?'Шифарник је усвојен.':'Шифарник је објављен.');
    } catch (error) {
      setStatus(codebookErrors[error.message]??'Проверите запис и покушајте поново.');
    } finally {setBusy(false);}
  }
  return <>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data&&<section className="panel stack">
      {versions.length>0?<Select t={t} label="Објављена верзија" items={versions.map(row=>[row.id,row.version])} value={version?.id}
        onChange={event=>{choose(event.target.value);setDraft(null);}} wrap/>:<p>{t('Нема објављених верзија.')}</p>}
      {resource.data.adopted&&<p>{t('Усвојена верзија')} · {versions.find(row=>row.id===resource.data.adopted)?.version}</p>}
      {school&&version&&(!resource.data.adopted||resource.data.future&&version.id!==resource.data.adopted)&&<button disabled={busy} onClick={()=>submit(true)}>{t('Усвоји верзију')}</button>}
      {ministry&&<form className="stack" onSubmit={preview}>
        <label>{t('Ознака нове верзије')}<input value={name} onChange={event=>{setName(event.target.value);setDraft(null);}} required maxLength={40}/></label>
        <CatalogTables t={t} entries={table} update={value=>{setTable(value);setDraft(null);setIssue(null);}}/>
        <details className="stack">
          <summary>{t('Увоз шифарника (JSON)')}</summary>
          <label>{t('Садржај шифарника (JSON)')}<textarea value={raw} onChange={event=>{setRaw(event.target.value);setDraft(null);}}
            rows={9} maxLength={115000}/></label>
          <button formNoValidate value="json">{t('Учитај JSON')}</button>
        </details>
        <div className="actions">
          {version&&<button type="button" onClick={()=>{setTable(version.entries);setRaw(JSON.stringify(version.entries,null,2));setDraft(null);}}>{t('Копирај верзију у образац')}</button>}
          <button>{t('Прегледај верзију')}</button>
          {draft&&<button className="primary" type="button" disabled={busy||!name.trim()} onClick={()=>submit(false)}>{t('Објави верзију')}</button>}
        </div>
      </form>}
      {status&&<p role="status">{t(status)}</p>}
      {issue&&<p role="status">{t('Неисправан запис. Ред')} {issue.line} · {t('поље')} {issue.field}</p>}
      {content&&<>
        {prior&&<label className="check"><input type="checkbox" checked={comparison}
          onChange={event=>setComparison(event.target.checked)}/>{t('Прикажи разлике')} · {prior.version}</label>}
        {Object.entries(catalogs).map(([key,label])=>{
          const byKey=rows=>Object.fromEntries(rows.map(row=>[
            row.code??[row.profile,row.grade,row.subject].join(' · '),renderEntry(row,t),
          ]));
          const next=byKey(content[key]);
          const previous=prior?byKey(prior.entries[key]):{};
          const labels=Object.fromEntries([...Object.keys(previous),...Object.keys(next)].map(code=>[code,code]));
          return <section className="stack" key={key}><h2>{t(label)}</h2>
            {comparison&&prior?<DiffView t={t} payload={[previous,next]} fieldLabels={labels}/>:
              <Table t={t} headers={['Запис']} rows={Object.values(next).map(row=>[row])}/>}</section>;
        })}
      </>}
    </section>}
  </>;
}
