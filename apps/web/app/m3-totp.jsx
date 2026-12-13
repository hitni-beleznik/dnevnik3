'use client';
import { useState } from 'react';
import { api } from './client.mjs';
import { ResourceStatus,useResource } from './m2-shared.jsx';

export function FallbackForm({t,busy,onSignIn}) {
  return <details>
    <summary>{t('Резервна пријава')}</summary>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      const form=new FormData(event.currentTarget);
      onSignIn(form.get('fallback').trim().toLowerCase(),form.get('code'));
    }}>
      <label>{t('Резервни код')}<input name="fallback" required maxLength={64} autoComplete="off" spellCheck={false}/></label>
      <label>{t('Код из апликације')}<input name="code" required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code"/></label>
      <button disabled={busy}>{t('Пријави ме резервним кодом')}</button>
    </form>
  </details>;
}
export function FallbackSetup({t}) {
  const resource=useResource('staff','/me/totp');
  const [setup,setSetup]=useState();
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  async function prepare() {
    setBusy(true);setNotice('');
    try {setSetup(await api('staff','/me/totp/prepare',{method:'POST',body:{}}));}
    catch {setNotice('Пријавите се приступним кључем и одмах отворите безбедност да подесите резервну пријаву.');}
    finally {setBusy(false);}
  }
  async function confirm(event) {
    event.preventDefault();setBusy(true);
    try {
      await api('staff','/me/totp/confirm',{method:'POST',body:{code:new FormData(event.currentTarget).get('code')}});
      resource.reload();setNotice('Резервна пријава је подешена.');setSetup(undefined);
    } catch {setSetup(undefined);setNotice('Код није прихваћен. Започните подешавање поново.');}
    finally {setBusy(false);}
  }
  return <section className="panel stack">
    <h2>{t('Резервна пријава')}</h2>
    <ResourceStatus t={t} resource={resource}/>
    {resource.data&&<p>{t(resource.data.enabled?'Резервна пријава је подешена.':'Можете подесити једнократну пријаву резервним кодом.')}</p>}
    {!setup&&<button disabled={busy} onClick={prepare}>{t('Подеси резервну пријаву')}</button>}
    {setup&&<form className="stack" onSubmit={confirm}>
      <label>{t('Кључ за апликацију за кодове')}<input value={setup.seed} readOnly/></label>
      <label>{t('Резервни код за једну пријаву')}<input value={setup.fallback} readOnly/></label>
      <p>{t('Сачувајте резервни код одвојено од апликације за кодове.')}</p>
      <label>{t('Код из апликације')}<input name="code" required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code"/></label>
      <div className="actions"><button className="primary" disabled={busy}>{t('Потврди подешавање')}</button>
        <button type="button" onClick={()=>setSetup(undefined)}>{t('Одустани')}</button></div>
    </form>}
    {notice&&<p role="status">{t(notice)}</p>}
  </section>;
}
