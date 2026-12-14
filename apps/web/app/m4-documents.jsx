'use client';
import { useContext,useState } from 'react';
import { forms } from '../../../packages/domain/documents.mjs';
import { name,displayDate } from './components.jsx';
import { useResource,ResourceStatus,Note,PublicDemoContext } from './m2-shared.jsx';
import { ActionStatus,Select,Table,officeUrl,useOfficeAction } from './m3-office.jsx';
import { submit } from './m4-register.jsx';

function DocumentPreview({t,preview}) {
  const {content,demo}=preview;
  return <article className="document-preview stack" aria-label={t('Преглед документа')}>
    <div className="document-watermarks"><span>{t('НАЦРТ')}</span>{demo&&<span>{t('ДЕМО')}</span>}</div>
    <p>{t(content.school)} · {t(content.city)}</p>
    <h2>{t(forms[content.form])}</h2>
    <dl className="m4-data">
      <dt>{t('Ученик')}</dt><dd>{t(content.name)}</dd>
      <dt>{t('Школска година')}</dt><dd>{t(content.year)}</dd>
      <dt>{t('Одељење')}</dt><dd>{content.classLabel}</dd>
      {content.job&&<><dt>{t('ЈОБ')}</dt><dd>{content.job}</dd></>}
      {content.grades&&<><dt>{t('Полугодиште')}</dt><dd>{content.term}</dd></>}
      <dt>{t('Датум уписа')}</dt><dd>{displayDate(content.enrolledOn)}</dd>
    </dl>
    {content.grades&&<Table t={t} headers={['Предмет','Закључна оцена']} rows={content.grades.map(row=>[row.subject,row.grade])}/>}
    {content.pendingGrades&&<p className="notice">{t('Ученик има недовољну оцену, неоцењен предмет или испит који још траје. Проверите пре издавања.')}</p>}
    {content.form==='diploma'&&<p>{t('Диплома је преглед основних података. Правила издавања: верификовати.')}</p>}
    <p className="muted">{t('Садржај за службени образац')}</p>
  </article>;
}

export function Documents({t,scope,school,latin}) {
  const publicDemo=useContext(PublicDemoContext);
  const [search,setSearch]=useState('');
  const [selection,setSelection]=useState(null);
  const [form,setForm]=useState('');
  const [confirm,setConfirm]=useState(null);
  const [cancel,setCancel]=useState(null);
  const [batch,setBatch]=useState(null);
  const [batchForm,setBatchForm]=useState('');
  const resource=useResource('staff',officeUrl('documents',scope,{search}));
  const preview=useResource('staff',selection?officeUrl('documents/preview',scope,selection):null);
  const action=useOfficeAction(scope,resource.reload);
  const issue=(input,id,duplicate)=>action.send('documents/issue',{...input,id,script:latin?'latn':'cyrl',duplicate});
  const requestConfirmation=(input,duplicate)=>setConfirm({input,duplicate,id:crypto.randomUUID()});
  return <div className="stack m4-page">
    <ActionStatus t={t} action={action}/>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data&&<section className="panel stack">
      <h2>{t('Припрема документа')}</h2>
      <form className="actions" onSubmit={submit(({filter})=>{action.setStatus('');setSearch(filter.trim());})}>
        <label>{t('Име, одељење или ЈОБ')}<input name="filter" type="search" maxLength={120}/></label>
        <button>{t('Претражи')}</button>
      </form>
      <form className="m4-fields" onSubmit={submit(input=>{action.setStatus('');setSelection(input);setConfirm(null);preview.reload();})}>
        <Select t={t} name="student" label="Ученик" items={resource.data.pupils.map(row=>[row.id,name(row)+' · '+row.class_label])} wrap/>
        <Select t={t} name="form" label="Врста документа" value={form} onChange={event=>setForm(event.target.value)} items={Object.entries(forms).filter(([id])=>id!=='diploma'||school.level!=='primary')}/>
        {(!form||['report_card','certificate'].includes(form))&&
          <Select t={t} name="term" label="Полугодиште" items={[[ '1','Прво полугодиште'],['2','Друго полугодиште']]}/>}
        <button className="primary">{t('Прикажи нацрт')}</button>
      </form>
    </section>}
    {!publicDemo&&school.secretary&&resource.data?.classes?.length>0&&<section className="panel stack">
      <h2>{t('Исправе за цело одељење')}</h2>
      <form className="m4-fields" onSubmit={submit(input=>{action.setStatus('');setBatch({...input,id:crypto.randomUUID()});})}>
        <Select t={t} name="class" label="Одељење за исправе" items={resource.data.classes.map(row=>[row.id,row.label])} wrap/>
        <Select t={t} name="form" label="Врста исправе за одељење" value={batchForm}
          onChange={event=>setBatchForm(event.target.value)} items={Object.entries(forms).filter(([id])=>id!=='diploma')}/>
        {batchForm&&batchForm!=='attestation'&&<Select t={t} name="term" label="Полугодиште за одељење"
          items={batchForm==='certificate'?[['2','Друго полугодиште']]:[['1','Прво полугодиште'],['2','Друго полугодиште']]}/>}
        <button>{t('Припреми издавање')}</button>
      </form>
      {batch&&<div className="actions">
        <p>{t(forms[batch.form])} · {t('Издаје се посебна исправа за сваког ученика коме је потребна.')}</p>
        <button className="primary" disabled={action.busy} onClick={async ()=>{
          const result=await action.send('documents/issue/class',{...batch,script:latin?'latn':'cyrl'});
          if (result) {
            action.setStatus('Издате исправе · '+result.issued);
            setBatch(null);
          }
        }}>{t('Издај исправе')}</button>
        <button disabled={action.busy} onClick={()=>setBatch(null)}>{t('Одустани')}</button>
      </div>}
    </section>}
    {selection&&<>
      {preview.error?<p role="status">{t('Нацрт није доступан. Проверите упис и закључено полугодиште.')}</p>:
        <ResourceStatus t={t} resource={preview}/>}
      {preview.data&&<>
        <DocumentPreview t={t} preview={preview.data}/>
        {school.secretary&&selection.form!=='diploma'&&!confirm&&<div className="actions"><button className="primary"
          onClick={()=>requestConfirmation(selection)}>{t('Издај документ')}</button></div>}
      </>}
    </>}
    {confirm&&<section className="panel stack">
      <h2>{t(confirm.duplicate?'Издавање дупликата':'Издавање документа')}</h2>
      <p>{t(forms[confirm.input.form])} · {t('Серијски број се додељује при издавању.')}</p>
      <div className="actions">
        <button className="primary" disabled={action.busy} onClick={async ()=>{
          if (await issue(confirm.input,confirm.id,confirm.duplicate)) {setConfirm(null);setSelection(null);}
        }}>{t('Потврди издавање')}</button>
        <button onClick={()=>setConfirm(null)}>{t('Одустани')}</button>
      </div>
    </section>}
    {resource.data&&<section className="panel stack">
      <div className="split"><h2>{t('Дневник издатих докумената')}</h2><button onClick={resource.reload}>{t('Освежи дневник')}</button></div>
      <Table t={t} headers={['Серијски број','Ученик и документ','Издавање','Радње']} rows={resource.data.documents.map(row=>[
        row.serial_no,<div key={row.id}><strong>{t(row.name)}</strong><p>{t(forms[row.form_type])}</p></div>,
        <div key={row.id}><p>{displayDate(row.issued_at)} · {t(row.issuer)}</p>
          <p>{t(row.status==='cancelled'?'Поништен':row.duplicate_of?'Дупликат':'Издат')}{row.original_number&&' · '+t('Оригинал бр.')+' '+row.original_number}</p>
          {row.cancel_reason&&<p>{t(row.cancel_reason)}</p>}</div>,
        <div key={row.id} className="stack">
          {row.ready?<a className="document-download" href={'/api/v1'+officeUrl('documents/pdf',scope,{id:row.id})}
            aria-label={t('Преузми PDF')+' · '+row.serial_no}>{t('Преузми PDF')}</a>:
            <span>{t(row.failed?'PDF није направљен.':'PDF се припрема.')}</span>}
          {!publicDemo&&row.failed&&<button disabled={action.busy} onClick={()=>action.send('documents/retry',{id:row.id})}>
            {t('Поново направи PDF')}</button>}
          {row.status==='issued'&&school.secretary&&!row.duplicate_of&&!confirm&&<button
            onClick={()=>requestConfirmation({student:row.student_id,form:row.form_type,term:row.term??undefined},row.id)}>{t('Издај дупликат')}</button>}
          {!publicDemo&&row.status==='issued'&&school.director&&(cancel===row.id?
            <form className="stack" onSubmit={submit(async ({reason})=>{
              if (await action.send('documents/cancel',{id:row.id,reason})) setCancel(null);
            })}>
              <Note t={t} label="Разлог поништавања" name="reason" required/>
              <button disabled={action.busy}>{t('Потврди поништавање')}</button>
            </form>:<button onClick={()=>setCancel(row.id)}>{t('Поништи документ')}</button>)}
        </div>])}/>
      {resource.data.importedDocuments?.length>0&&<>
        <h3>{t('Документи издати у другој школи')}</h3>
        <Table t={t} headers={['Серијски број','Ученик','Документ','Датум','Стање']}
          rows={resource.data.importedDocuments.map(row=>[
            row.serial_no,row.name,forms[row.form_type],displayDate(row.issued_at),row.status==='cancelled'?'Поништен':'Издат',
          ])}/>
      </>}
    </section>}
  </div>;
}
