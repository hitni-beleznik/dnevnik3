'use client';
import { useState } from 'react';
import { api } from './client.mjs';
import { name,displayDate } from './components.jsx';
import { Note,ResourceStatus,useResource } from './m2-shared.jsx';

export function StudentData({t,pupil}) {
  const resource=useResource('staff','/students/'+pupil.id+'/details');
  return <><ResourceStatus t={t} resource={resource}/>
    {resource.data&&<PupilDetails t={t} pupil={pupil} data={resource.data} reload={resource.reload} inCard/>}</>;
}

export function PupilDetails({t,pupil,data,reload,inCard=false}) {
  const [status,setStatus]=useState('');
  const [busy,setBusy]=useState(false);
  const [version,setVersion]=useState(0);
  if (!data) return null;
  const ContactTitle=inCard?'h2':'h3';
  async function send(path,body) {
    setBusy(true);setStatus('');
    try {
      await api('staff','/students/'+path,{method:'POST',body:{...body,student:pupil.id}});
      setStatus('Сачувано.');
      setVersion(value=>value+1);
      reload();
    } catch {setStatus('Промена није сачувана. Проверите податке и покушајте поново.');}
    finally {setBusy(false);}
  }
  async function upload(event) {
    event.preventDefault();
    const file=new FormData(event.currentTarget).get('photo');
    if (!file?.size || file.size>512*1024 || !['image/jpeg','image/png','image/webp'].includes(file.type)) {
      setStatus('Изаберите JPEG, PNG или WebP до 512 КБ.');
      return;
    }
    const reader=new FileReader();
    reader.addEventListener('load',()=>send('photo',{image:reader.result.split(',')[1]}),{once:true});
    reader.addEventListener('error',()=>setStatus('Слика није учитана.'),{once:true});
    reader.readAsDataURL(file);
  }
  return <div className="stack pupil-details">
    {data.photo&&<img width="96" height="96" className="pupil-photo" alt={t(name(pupil))}
      src={'/api/v1/students/'+pupil.id+'/photo?v='+version}/>}
    {data.birth_date&&<p>{t('Датум рођења')} · {displayDate(data.birth_date)}</p>}
    {data.address&&<p>{t('Адреса')} · {t(data.address)}</p>}
    {data.contacts.length>0&&<div><ContactTitle>{t('Контакти старатеља')}</ContactTitle><ul className="m2-list">{data.contacts.map(contact=>
      <li key={contact.email}>{t(contact.name)} · {contact.email}</li>)}</ul></div>}
    {!data.photo&&!data.birth_date&&!data.address&&!data.contacts.length&&!data.notes&&<p>{t('Нема додатних података за приказ.')}</p>}
    {data.edit_photo&&<form className="stack" onSubmit={upload}>
      <label>{t('Фотографија ученика')}<input name="photo" type="file" accept="image/jpeg,image/png,image/webp" required/></label>
      <div className="actions">
        <button disabled={busy}>{t('Сачувај фотографију')}</button>
        {data.photo&&<button type="button" disabled={busy} onClick={()=>send('photo/remove',{})}>{t('Уклони фотографију')}</button>}
      </div>
    </form>}
    {data.edit_notes&&<form className="stack" onSubmit={event=>{
      event.preventDefault();send('notes',{notes:new FormData(event.currentTarget).get('notes')});
    }}>
      <Note t={t} label="Приватна белешка разредног старешине" name="notes" defaultValue={data.notes??''}/>
      <button disabled={busy}>{t('Сачувај белешку')}</button>
    </form>}
    {status&&<p role="status">{t(status)}</p>}
  </div>;
}
