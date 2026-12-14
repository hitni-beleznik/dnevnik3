import { ArrowUpRight,BookOpen } from 'lucide-react';

const roles = [
  ['teacher','Наставник'],
  ['class_teacher','Разредни старешина'],
  ['director','Директор'],
  ['secretary','Секретар'],
  ['parent','Родитељ'],
  ['region','Школска управа'],
  ['ministry','Министарство'],
];

export function DemoPicker({t,latin,plane,origins,busy,signIn}) {
  const parentLink = origins.parent + '/?plane=parent&demo=parent' + (latin?'&script=latin':'');
  const staffLink = origins.staff + '/' + (latin?'?script=latin':'');
  return <section className="panel login demo-login">
    <div className="icon-tile"><BookOpen size={25}/></div>
    <h1>{t('Пробај као')}</h1>
    <p className="muted">{t('Ово није званични систем. Сви подаци су измишљени. Пробни дневник се враћа на почетно стање сваког сата, укључујући 03:00.')}</p>
    <div className="demo-roles">
      {roles.filter(([role])=>plane==='staff'||role==='parent').map(([role,label]) =>
        role==='parent'&&plane==='staff'
          ? <a className="demo-role" key={role} href={parentLink}>{t(label)}<ArrowUpRight size={16} aria-hidden="true"/></a>
          : <button className="demo-role" key={role} disabled={busy} onClick={()=>signIn(role)}>{t(label)}</button>)}
    </div>
    {plane==='parent' && <a href={staffLink}>{t('Остале улоге')}</a>}
  </section>;
}
