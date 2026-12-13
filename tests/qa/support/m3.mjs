// Helpers for the M3 QA specs (review round 1): the school office (coordinator, director,
// pedagogue, regional inspector). API-level cases use sessions made in the database, UI cases
// sign in with a virtual authenticator, the same way the M1 and M2 specs do.
import { createHmac,randomUUID } from 'node:crypto';
import { expect,origin,sql,sqlMany,one,compose,REGION,YEAR,startStaffApi,authenticator,staffSignIn,setupLink } from './qa.mjs';
import { apiSession,call } from './m2.mjs';

export const scopeOf = data => ({ school:data.school,year:YEAR });

/** Calls under /school-office as one session, with the school and year filled in. */
export function office(request,who,scope) {
  return {
    post:(path,input = {},actor = who) => call(request,actor,'POST','/school-office/' + path,{ ...scope,...input }),
    get:(path,query = {},actor = who) => call(request,actor,'GET','/school-office/' + path + '?' + new URLSearchParams({ ...scope,...query })),
  };
}

/** One CSV file through the import route. `confirm:false` is the preview. */
export const upload = (request,who,scope,kind,csv,confirm = true) =>
  call(request,who,'POST','/school-office/setup',{ ...scope,kind,csv,confirm });

/** The same call with a long client timeout and the time it took, for files of real size. */
export async function timedUpload(request,who,scope,kind,csv,confirm = true,timeout = 120000) {
  const started = Date.now();
  try {
    const response = await request.fetch(origin + '/api/v1/school-office/setup',{ method:'POST',failOnStatusCode:false,timeout,
      headers:{ cookie:who.cookie,origin,'content-type':'application/json' },data:JSON.stringify({ ...scope,kind,csv,confirm }) });
    let body;
    try { body = await response.json(); } catch { body = undefined; }
    return { status:response.status(),body,ms:Date.now()-started };
  } catch (error) {
    return { status:0,error:String(error).slice(0,120),ms:Date.now()-started };
  }
}

/** A staff member with one more role in an existing school, with a live API session. */
export function seedRole(school,role,name = ['Мира','Саветић']) {
  const id = randomUUID();
  sqlMany([
    ['insert into users(id,first_name,last_name) values($1,$2,$3)',[id,...name]],
    ['insert into memberships(user_id,school_id,role) values($1,$2,$3)',[id,school,role]],
  ]);
  return { ...apiSession(id),id };
}

/** A regional inspector of the demo region, or of a new region that has no schools. */
export function seedRegional({ outsider = false } = {}) {
  const id = randomUUID();
  const region = outsider ? randomUUID() : REGION;
  sqlMany([
    ...(outsider ? [["insert into regions(id,name) values($1,'Друга управа '||$1::uuid::text)",[region]]] : []),
    ["insert into users(id,first_name,last_name) values($1,'Горан','Надзорић')",[id]],
    ["insert into memberships(user_id,region_id,role) values($1,$2,'region')",[id,region]],
  ]);
  return { ...apiSession(id),id };
}

/** A verified e-mail address for a seeded account that has none (coordinator, director, colleague). */
export function giveAddress(user,prefix = 'qa-osoblje') {
  const email = prefix + '-' + randomUUID().slice(0,8) + '@example.invalid';
  sql('insert into app.verified_addresses(user_id,email) values($1,$2)',[user,email]);
  return email;
}

/** RFC 6238 code for a base32 seed, as an authenticator app shows it. */
export function totp(seed,offset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = Array.from(seed,letter => alphabet.indexOf(letter).toString(2).padStart(5,'0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte,2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000) + offset));
  const signature = createHmac('sha1',key).update(counter).digest();
  return String((signature.readUInt32BE(signature[19]&15)&0x7fffffff)%1000000).padStart(6,'0');
}

/** A request without a session cookie (sign-in routes) or with one. Returns { status, body }. */
export async function rawPost(request,path,body,who) {
  const response = await request.fetch(origin + '/api/v1' + path,{ method:'POST',failOnStatusCode:false,
    headers:{ origin,'content-type':'application/json',...(who ? { cookie:who.cookie } : {}) },data:JSON.stringify(body) });
  let parsed;
  try { parsed = await response.json(); } catch { parsed = undefined; }
  return { status:response.status(),body:parsed };
}

/** True while the staff API container is running. */
export const staffApiUp = () => compose('ps','--status','running','--services').split('\n').includes('api-staff');

/** Brings the staff API back after a case that may have stopped it. Safe to call when it is up. */
export function reviveStaffApi() {
  compose('up','-d','--no-build','--no-deps','api-staff');
  startStaffApi();
}

/** The rollback of one session: the director asks, the audit chain verifies, the coordinator approves. */
export async function rollbackSession(request,{ director,coordinator,scope },session,reason = 'Потврђено преузимање налога') {
  const desk = office(request,director,scope);
  const asked = await desk.post('rollback',{ session,reason });
  if (asked.status !== 200) return { asked };
  await expect.poll(async () => (await desk.get('audit')).body.status.staff,{ timeout:30000 }).toBe(true);
  const approved = await desk.post('rollback/approve',{ request:asked.body.id },coordinator);
  return { asked,approved };
}

export const logout = (request,who) => call(request,who,'DELETE','/me/sessions',{ mode:'self' });

/** Signs a staff account in on a new page of a new browser context (second person in a flow). */
export async function secondPerson(browser,guard,info,user) {
  const { viewport,userAgent,deviceScaleFactor,isMobile,hasTouch } = info.project.use;
  const context = await browser.newContext({ viewport,userAgent,deviceScaleFactor,isMobile,hasTouch,locale:'sr-RS',timezoneId:'Europe/Belgrade' });
  guard.watchContext(context);
  const page = await context.newPage();
  await authenticator(context,page);
  await staffSignIn(page,setupLink(user));
  return { context,page };
}

export const button = (page,name) => page.getByRole('button',{ name,exact:true });

/** From the staff home: Управа школе → one tile. */
export async function openOffice(page,tile,heading = tile) {
  await button(page,'Управа школе').click();
  await expect(page.getByRole('heading',{ name:'Управа школе',exact:true })).toBeVisible();
  if (!tile) return;
  await button(page,tile).click();
  await expect(page.getByRole('heading',{ name:heading,exact:true })).toBeVisible();
  await expect(page.getByText('Учитавање…',{ exact:true })).toHaveCount(0);
}

export const mailCount = (school,kind) =>
  one('select count(*)::int as count from jobs.mail_outbox where school_id=$1 and kind=$2',[school,kind]).count;

// The same measurements as the M2 visual sweep (tests/qa/m2-visual.spec.mjs).
/** Measures the current screen. Returns a list of { kind, ... }. */
export const measureScreen = page => page.evaluate(() => {
  const issues = [];
  const shown = element => { const box = element.getBoundingClientRect(); const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
  const pen = document.createElement('canvas').getContext('2d');
  const coarse = matchMedia('(pointer: coarse)').matches;
  for (const element of document.querySelectorAll('select')) {
    if (!shown(element)) continue;
    const style = getComputedStyle(element);
    pen.font = [style.fontStyle,style.fontWeight,style.fontSize,style.fontFamily].join(' ');
    const room = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
    const chosen = element.selectedOptions[0]?.textContent ?? '';
    const longest = [...element.options].map(option => option.textContent).sort((a,b) => pen.measureText(b).width - pen.measureText(a).width)[0] ?? '';
    const name = element.getAttribute('aria-label') || element.closest('label')?.firstChild?.textContent || element.name;
    if (pen.measureText(chosen).width > room + 1) issues.push({ kind:'select-clipped',where:name,text:chosen,needs:Math.round(pen.measureText(chosen).width),room:Math.round(room) });
    else if (pen.measureText(longest).width > room + 1) issues.push({ kind:'select-option-would-clip',where:name,text:longest,needs:Math.round(pen.measureText(longest).width),room:Math.round(room) });
  }
  for (const element of document.querySelectorAll('button,.badge,th,td,h1,h2,h3,summary,a,strong,small,p,label,span')) {
    if (!shown(element) || !element.clientWidth) continue;
    const style = getComputedStyle(element);
    if ((style.overflowX !== 'visible' || style.textOverflow === 'ellipsis') && element.scrollWidth > element.clientWidth + 1 && !element.matches('.table-scroll')) {
      issues.push({ kind:'text-clipped',where:element.tagName.toLowerCase(),text:element.textContent.trim().slice(0,70) });
    }
  }
  const width = document.documentElement.clientWidth;
  for (const element of document.querySelectorAll('main *')) {
    if (!shown(element) || element.closest('.table-scroll')) continue;
    const box = element.getBoundingClientRect();
    if (box.right > width + 1 || box.left < -1) issues.push({ kind:'beyond-viewport',where:element.tagName.toLowerCase(),text:(element.textContent || '').trim().slice(0,50),right:Math.round(box.right),width });
  }
  if (coarse) for (const element of document.querySelectorAll('button,select,summary,a,textarea,input:not([type=checkbox]):not([type=radio])')) {
    if (!shown(element)) continue;
    const box = element.getBoundingClientRect();
    if (box.height < 43.5 || box.width < 43.5) issues.push({ kind:'small-target',text:(element.getAttribute('aria-label') || element.textContent || element.name || element.type || '').trim().slice(0,40),w:Math.round(box.width),h:Math.round(box.height) });
  }
  for (const scroller of document.querySelectorAll('.table-scroll')) {
    if (shown(scroller) && scroller.scrollWidth > scroller.clientWidth + 1) issues.push({ kind:'table-scrolls-sideways',columns:scroller.querySelectorAll('thead th').length,needs:scroller.scrollWidth,room:scroller.clientWidth });
  }
  const text = document.body.innerText;
  for (const raw of text.match(/\b(undefined|NaN|\[object Object\]|null|Invalid Date)\b/g) ?? []) issues.push({ kind:'raw-value',text:raw });
  for (const raw of text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []) issues.push({ kind:'raw-value',text:raw });
  for (const raw of text.match(/[\wА-Яа-яЂ-џ]*-[0-9a-f]{6}\b/g) ?? []) if (/[a-f]/.test(raw) && /\d/.test(raw)) issues.push({ kind:'test-id',text:raw });
  const overflow = document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth;
  if (overflow > 1) issues.push({ kind:'page-scrolls-sideways',by:overflow });
  return issues;
});

export const cyrillicLeft = page => page.evaluate(() => document.body.innerText.split('\n').map(line => line.trim())
  .filter(line => /[Ѐ-ӿ]/.test(line) && line !== 'Ћир'));

